//! Subprocess manager with a bounded-concurrency task queue.
//!
//! Every job runs in its own process group so that cancelling a job also stops
//! anything the AI CLI spawned underneath it. Output is streamed line by line
//! as events; the exit event is emitted only after both output streams have
//! been fully drained, so consumers never see output after `job.exit`.

use crate::proto::Outbox;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Deserialize)]
pub struct SpawnSpec {
    pub job_id: String,
    pub cmd: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub cwd: Option<String>,
    /// When present, the child's environment is replaced by exactly this map.
    #[serde(default)]
    pub env: Option<HashMap<String, String>>,
    #[serde(default)]
    pub stdin: Option<String>,
    /// Hard wall-clock limit. 0 = none.
    #[serde(default)]
    pub timeout_ms: u64,
    /// Emit `job.stalled` after this long without output. 0 = disabled.
    #[serde(default)]
    pub stall_ms: u64,
    /// Kill the job if it stays silent this long. 0 = never.
    #[serde(default)]
    pub stall_kill_ms: u64,
    /// Stop forwarding output after this many bytes (bounded memory). 0 = default 16 MiB.
    #[serde(default)]
    pub max_output_bytes: u64,
}

struct RunningJob {
    pid: i32,
    cancel: Arc<AtomicBool>,
    started: Instant,
    cmd: String,
}

struct Inner {
    max_concurrency: usize,
    running: HashMap<String, RunningJob>,
    queue: VecDeque<SpawnSpec>,
}

pub struct ProcManager {
    inner: Mutex<Inner>,
    out: Outbox,
}

const KILL_GRACE: Duration = Duration::from_millis(2000);
const DEFAULT_MAX_OUTPUT: u64 = 16 * 1024 * 1024;

fn millis_since(origin: Instant) -> u64 {
    origin.elapsed().as_millis() as u64
}

fn signal_group(pid: i32, sig: i32) {
    if pid <= 0 {
        return;
    }
    unsafe {
        // Negative pid targets the whole process group created by process_group(0).
        if libc::kill(-pid, sig) != 0 {
            libc::kill(pid, sig);
        }
    }
}

impl ProcManager {
    pub fn new(out: Outbox, max_concurrency: usize) -> Arc<Self> {
        Arc::new(ProcManager {
            inner: Mutex::new(Inner {
                max_concurrency: max_concurrency.max(1),
                running: HashMap::new(),
                queue: VecDeque::new(),
            }),
            out,
        })
    }

    pub fn set_concurrency(self: &Arc<Self>, n: usize) {
        {
            let mut g = self.inner.lock().unwrap();
            g.max_concurrency = n.max(1);
        }
        self.pump();
    }

    /// Queue a job. Returns Ok(true) if it had to wait in the queue.
    pub fn submit(self: &Arc<Self>, spec: SpawnSpec) -> Result<bool, String> {
        if spec.job_id.is_empty() {
            return Err("job_id is required".into());
        }
        if spec.cmd.is_empty() {
            return Err("cmd is required".into());
        }
        let queued;
        {
            let mut g = self.inner.lock().unwrap();
            if g.running.contains_key(&spec.job_id) || g.queue.iter().any(|q| q.job_id == spec.job_id) {
                return Err(format!("job {} already exists", spec.job_id));
            }
            queued = g.running.len() >= g.max_concurrency;
            g.queue.push_back(spec.clone());
        }
        if queued {
            self.out.emit("job.queued", json!({ "job_id": spec.job_id }));
        }
        self.pump();
        Ok(queued)
    }

    /// Start queued jobs while there is capacity.
    fn pump(self: &Arc<Self>) {
        loop {
            let next = {
                let mut g = self.inner.lock().unwrap();
                if g.running.len() >= g.max_concurrency {
                    None
                } else {
                    g.queue.pop_front()
                }
            };
            match next {
                Some(spec) => self.start(spec),
                None => break,
            }
        }
    }

    pub fn cancel(self: &Arc<Self>, job_id: &str) -> bool {
        let mut g = self.inner.lock().unwrap();
        if let Some(pos) = g.queue.iter().position(|q| q.job_id == job_id) {
            g.queue.remove(pos);
            drop(g);
            self.out.emit(
                "job.exit",
                json!({ "job_id": job_id, "code": null, "signal": null, "cancelled": true,
                        "timed_out": false, "stalled": false, "duration_ms": 0, "truncated": false, "error": null }),
            );
            return true;
        }
        if let Some(job) = g.running.get(job_id) {
            job.cancel.store(true, Ordering::SeqCst);
            return true;
        }
        false
    }

    pub fn cancel_all(self: &Arc<Self>) -> usize {
        let ids: Vec<String> = {
            let g = self.inner.lock().unwrap();
            g.queue.iter().map(|q| q.job_id.clone()).chain(g.running.keys().cloned()).collect()
        };
        let n = ids.len();
        for id in ids {
            self.cancel(&id);
        }
        n
    }

    pub fn running_pids(&self) -> Vec<i32> {
        self.inner.lock().unwrap().running.values().map(|j| j.pid).collect()
    }

    pub fn list(&self) -> Value {
        let g = self.inner.lock().unwrap();
        let running: Vec<Value> = g
            .running
            .iter()
            .map(|(id, j)| json!({ "job_id": id, "pid": j.pid, "cmd": j.cmd, "elapsed_ms": millis_since(j.started) }))
            .collect();
        let queued: Vec<Value> = g.queue.iter().map(|q| json!({ "job_id": q.job_id, "cmd": q.cmd })).collect();
        json!({ "max_concurrency": g.max_concurrency, "running": running, "queued": queued })
    }

    pub fn active_count(&self) -> usize {
        let g = self.inner.lock().unwrap();
        g.running.len() + g.queue.len()
    }

    fn finish(self: &Arc<Self>, job_id: &str) {
        {
            let mut g = self.inner.lock().unwrap();
            g.running.remove(job_id);
        }
        self.pump();
    }

    fn start(self: &Arc<Self>, spec: SpawnSpec) {
        let mut cmd = Command::new(&spec.cmd);
        cmd.args(&spec.args)
            .stdin(if spec.stdin.is_some() { Stdio::piped() } else { Stdio::null() })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .process_group(0);
        if let Some(dir) = &spec.cwd {
            cmd.current_dir(dir);
        }
        if let Some(env) = &spec.env {
            cmd.env_clear();
            cmd.envs(env);
        }

        let started = Instant::now();
        let mut child: Child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                self.out.emit(
                    "job.exit",
                    json!({ "job_id": spec.job_id, "code": null, "signal": null, "cancelled": false,
                            "timed_out": false, "stalled": false, "duration_ms": 0, "truncated": false,
                            "error": format!("failed to start {}: {}", spec.cmd, e) }),
                );
                // Not registered as running; keep the queue moving.
                self.pump();
                return;
            }
        };
        let pid = child.id() as i32;
        let cancel = Arc::new(AtomicBool::new(false));
        {
            let mut g = self.inner.lock().unwrap();
            g.running.insert(
                spec.job_id.clone(),
                RunningJob { pid, cancel: cancel.clone(), started, cmd: spec.cmd.clone() },
            );
        }
        self.out.emit("job.started", json!({ "job_id": spec.job_id, "pid": pid }));

        // Feed stdin on its own thread so a large prompt can never deadlock against output.
        if let (Some(input), Some(mut sin)) = (spec.stdin.clone(), child.stdin.take()) {
            thread::spawn(move || {
                let _ = sin.write_all(input.as_bytes());
                // Dropping closes the pipe, signalling EOF to the child.
            });
        }

        let last_output = Arc::new(AtomicU64::new(0));
        let emitted = Arc::new(AtomicU64::new(0));
        let truncated = Arc::new(AtomicBool::new(false));
        let max_out = if spec.max_output_bytes == 0 { DEFAULT_MAX_OUTPUT } else { spec.max_output_bytes };

        let mut readers = Vec::new();
        for (stream, kind) in [
            (child.stdout.take().map(|s| Box::new(s) as Box<dyn Read + Send>), "job.stdout"),
            (child.stderr.take().map(|s| Box::new(s) as Box<dyn Read + Send>), "job.stderr"),
        ] {
            if let Some(s) = stream {
                let out = self.out.clone();
                let id = spec.job_id.clone();
                let last = last_output.clone();
                let emitted = emitted.clone();
                let truncated = truncated.clone();
                readers.push(thread::spawn(move || {
                    let mut reader = BufReader::with_capacity(64 * 1024, s);
                    let mut buf = Vec::with_capacity(8192);
                    loop {
                        buf.clear();
                        match reader.read_until(b'\n', &mut buf) {
                            Ok(0) => break,
                            Ok(n) => {
                                last.store(millis_since(started), Ordering::SeqCst);
                                let total = emitted.fetch_add(n as u64, Ordering::SeqCst) + n as u64;
                                if total > max_out {
                                    truncated.store(true, Ordering::SeqCst);
                                    continue; // keep draining so the child never blocks on a full pipe
                                }
                                if buf.ends_with(b"\n") {
                                    buf.pop();
                                    if buf.ends_with(b"\r") {
                                        buf.pop();
                                    }
                                }
                                let line = String::from_utf8_lossy(&buf).into_owned();
                                out.emit(kind, json!({ "job_id": id, "line": line }));
                            }
                            Err(_) => break,
                        }
                    }
                }));
            }
        }

        let me = self.clone();
        let spec2 = spec.clone();
        thread::spawn(move || {
            let mut timed_out = false;
            let mut stalled = false;
            let mut stall_reported = false;
            let mut term_sent: Option<Instant> = None;
            let mut killed = false;
            let status = loop {
                match child.try_wait() {
                    Ok(Some(st)) => break Some(st),
                    Ok(None) => {}
                    Err(_) => break None,
                }
                let elapsed = millis_since(started);
                let idle = elapsed.saturating_sub(last_output.load(Ordering::SeqCst));
                let mut want_stop = cancel.load(Ordering::SeqCst);
                if spec2.timeout_ms > 0 && elapsed > spec2.timeout_ms && !want_stop {
                    timed_out = true;
                    want_stop = true;
                }
                if spec2.stall_ms > 0 && idle > spec2.stall_ms && !stall_reported {
                    stall_reported = true;
                    stalled = true;
                    me.out.emit("job.stalled", json!({ "job_id": spec2.job_id, "idle_ms": idle }));
                }
                if spec2.stall_kill_ms > 0 && idle > spec2.stall_kill_ms {
                    stalled = true;
                    want_stop = true;
                }
                if stall_reported && idle < spec2.stall_ms {
                    // Output resumed: allow a later stall to be reported again.
                    stall_reported = false;
                    me.out.emit("job.resumed", json!({ "job_id": spec2.job_id }));
                }
                if want_stop {
                    match term_sent {
                        None => {
                            signal_group(pid, libc::SIGTERM);
                            term_sent = Some(Instant::now());
                        }
                        Some(t) if !killed && t.elapsed() > KILL_GRACE => {
                            signal_group(pid, libc::SIGKILL);
                            killed = true;
                        }
                        _ => {}
                    }
                }
                thread::sleep(Duration::from_millis(50));
            };
            // Make sure nothing in the group outlives the leader once we've decided to stop it.
            if term_sent.is_some() {
                signal_group(pid, libc::SIGKILL);
            }
            for r in readers {
                let _ = r.join();
            }
            let (code, signal) = match status {
                Some(st) => (st.code(), st.signal()),
                None => (None, None),
            };
            me.out.emit(
                "job.exit",
                json!({
                    "job_id": spec2.job_id,
                    "code": code,
                    "signal": signal,
                    "cancelled": cancel.load(Ordering::SeqCst),
                    "timed_out": timed_out,
                    "stalled": stalled,
                    "truncated": truncated.load(Ordering::SeqCst),
                    "duration_ms": millis_since(started),
                    "error": null
                }),
            );
            me.finish(&spec2.job_id);
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::mpsc;

    fn spec(id: &str, script: &str) -> SpawnSpec {
        SpawnSpec {
            job_id: id.into(),
            cmd: "/bin/sh".into(),
            args: vec!["-c".into(), script.into()],
            cwd: None,
            env: None,
            stdin: None,
            timeout_ms: 0,
            stall_ms: 0,
            stall_kill_ms: 0,
            max_output_bytes: 0,
        }
    }

    fn collect_until_exit(rx: &mpsc::Receiver<Value>, id: &str) -> Vec<Value> {
        let mut evs = Vec::new();
        loop {
            let v = rx.recv_timeout(Duration::from_secs(15)).expect("timed out waiting for events");
            let done = v["event"] == "job.exit" && v["data"]["job_id"] == id;
            evs.push(v);
            if done {
                return evs;
            }
        }
    }

    #[test]
    fn streams_lines_then_exits() {
        let (tx, rx) = mpsc::channel();
        let pm = ProcManager::new(Outbox(tx), 2);
        pm.submit(spec("a", "echo one; echo two 1>&2; echo three; exit 3")).unwrap();
        let evs = collect_until_exit(&rx, "a");
        let lines: Vec<String> = evs
            .iter()
            .filter(|v| v["event"] == "job.stdout")
            .map(|v| v["data"]["line"].as_str().unwrap().to_string())
            .collect();
        assert_eq!(lines, vec!["one", "three"]);
        assert!(evs.iter().any(|v| v["event"] == "job.stderr" && v["data"]["line"] == "two"));
        let exit = evs.last().unwrap();
        assert_eq!(exit["data"]["code"], json!(3));
        assert_eq!(exit["data"]["cancelled"], json!(false));
    }

    #[test]
    fn stdin_is_delivered() {
        let (tx, rx) = mpsc::channel();
        let pm = ProcManager::new(Outbox(tx), 1);
        let mut s = spec("b", "cat");
        s.stdin = Some("hello\nworld\n".into());
        pm.submit(s).unwrap();
        let evs = collect_until_exit(&rx, "b");
        let n = evs.iter().filter(|v| v["event"] == "job.stdout").count();
        assert_eq!(n, 2);
    }

    #[test]
    fn timeout_kills_process_group() {
        let (tx, rx) = mpsc::channel();
        let pm = ProcManager::new(Outbox(tx), 1);
        let mut s = spec("c", "sleep 30 & sleep 30; wait");
        s.timeout_ms = 300;
        let t = Instant::now();
        pm.submit(s).unwrap();
        let evs = collect_until_exit(&rx, "c");
        assert!(t.elapsed() < Duration::from_secs(5));
        assert_eq!(evs.last().unwrap()["data"]["timed_out"], json!(true));
    }

    #[test]
    fn cancel_running_job() {
        let (tx, rx) = mpsc::channel();
        let pm = ProcManager::new(Outbox(tx), 1);
        pm.submit(spec("d", "echo started; sleep 30")).unwrap();
        // wait for first line
        loop {
            let v = rx.recv_timeout(Duration::from_secs(5)).unwrap();
            if v["event"] == "job.stdout" {
                break;
            }
        }
        assert!(pm.cancel("d"));
        let evs = collect_until_exit(&rx, "d");
        assert_eq!(evs.last().unwrap()["data"]["cancelled"], json!(true));
    }

    #[test]
    fn queue_respects_concurrency() {
        let (tx, rx) = mpsc::channel();
        let pm = ProcManager::new(Outbox(tx), 1);
        assert_eq!(pm.submit(spec("q1", "sleep 0.3")).unwrap(), false);
        assert_eq!(pm.submit(spec("q2", "true")).unwrap(), true);
        let mut order = Vec::new();
        while order.len() < 2 {
            let v = rx.recv_timeout(Duration::from_secs(10)).unwrap();
            if v["event"] == "job.exit" {
                order.push(v["data"]["job_id"].as_str().unwrap().to_string());
            }
        }
        assert_eq!(order, vec!["q1", "q2"]);
    }

    #[test]
    fn stall_detection_and_kill() {
        let (tx, rx) = mpsc::channel();
        let pm = ProcManager::new(Outbox(tx), 1);
        let mut s = spec("e", "echo hi; sleep 30");
        s.stall_ms = 200;
        s.stall_kill_ms = 600;
        pm.submit(s).unwrap();
        let evs = collect_until_exit(&rx, "e");
        assert!(evs.iter().any(|v| v["event"] == "job.stalled"));
        assert_eq!(evs.last().unwrap()["data"]["stalled"], json!(true));
    }

    #[test]
    fn missing_binary_reports_error() {
        let (tx, rx) = mpsc::channel();
        let pm = ProcManager::new(Outbox(tx), 1);
        let mut s = spec("f", "");
        s.cmd = "/definitely/not/here".into();
        s.args.clear();
        pm.submit(s).unwrap();
        let evs = collect_until_exit(&rx, "f");
        assert!(evs.last().unwrap()["data"]["error"].is_string());
        assert_eq!(pm.active_count(), 0);
    }

    #[test]
    fn output_is_bounded() {
        let (tx, rx) = mpsc::channel();
        let pm = ProcManager::new(Outbox(tx), 1);
        let mut s = spec("g", "i=0; while [ $i -lt 200 ]; do echo xxxxxxxxxx; i=$((i+1)); done");
        s.max_output_bytes = 100;
        pm.submit(s).unwrap();
        let evs = collect_until_exit(&rx, "g");
        let n = evs.iter().filter(|v| v["event"] == "job.stdout").count();
        assert!(n < 20, "got {n} lines");
        assert_eq!(evs.last().unwrap()["data"]["truncated"], json!(true));
    }
}
