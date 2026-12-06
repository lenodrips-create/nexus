//! nexus-core — the Rust performance core of Nexus AI.
//!
//! Default mode (`nexus-core` or `nexus-core serve`) speaks newline-delimited
//! JSON on stdin/stdout (see proto.rs and docs/PROTOCOL.md). One-shot
//! subcommands exist for diagnostics: `--version`, `stats`, `search <root> <pattern>`.

mod procman;
mod proto;
mod search;
mod sysstat;

use procman::{ProcManager, SpawnSpec};
use proto::{err, ok, Outbox};
use serde_json::{json, Value};
use std::io::{self, BufRead, Write};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

const VERSION: &str = env!("CARGO_PKG_VERSION");

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(|s| s.as_str()) {
        None | Some("serve") => serve(&args),
        Some("--version") | Some("-V") => println!("nexus-core {VERSION}"),
        Some("stats") => {
            let mut s = sysstat::Stats::new();
            s.snapshot(&[]);
            thread::sleep(Duration::from_millis(250));
            println!("{}", s.snapshot(&[std::process::id() as i32]));
        }
        Some("search") if args.len() >= 3 => {
            let p = search::SearchParams {
                root: args[1].clone(),
                pattern: args[2].clone(),
                regex: false,
                case_insensitive: true,
                max_results: 100,
                max_file_bytes: 2 * 1024 * 1024,
                extensions: vec![],
                include_hidden: false,
            };
            match search::search(p) {
                Ok(v) => println!("{v}"),
                Err(e) => {
                    eprintln!("nexus-core: {e}");
                    std::process::exit(2);
                }
            }
        }
        Some(other) => {
            eprintln!("nexus-core: unknown command '{other}'. Usage: nexus-core [serve [--max-concurrency N] | stats | search <root> <pattern> | --version]");
            std::process::exit(2);
        }
    }
}

fn arg_value(args: &[String], name: &str) -> Option<String> {
    args.iter().position(|a| a == name).and_then(|i| args.get(i + 1).cloned())
}

fn serve(args: &[String]) {
    let max = arg_value(args, "--max-concurrency")
        .and_then(|v| v.parse::<usize>().ok())
        .unwrap_or(4);

    let (tx, rx) = mpsc::channel::<Value>();
    let writer = thread::spawn(move || {
        let stdout = io::stdout();
        let mut lock = stdout.lock();
        for msg in rx {
            if writeln!(lock, "{msg}").is_err() || lock.flush().is_err() {
                break;
            }
        }
    });

    let out = Outbox(tx);
    let pm = ProcManager::new(out.clone(), max);
    let stats = Arc::new(Mutex::new(sysstat::Stats::new()));
    out.emit("ready", json!({ "version": VERSION, "pid": std::process::id(), "max_concurrency": max }));

    let stdin = io::stdin();
    for line in stdin.lock().lines() {
        let line = match line {
            Ok(l) => l,
            Err(_) => break,
        };
        if line.trim().is_empty() {
            continue;
        }
        let req = match proto::parse_request(&line) {
            Ok(r) => r,
            Err(e) => {
                out.send(err(&Value::Null, e));
                continue;
            }
        };
        let id = req.id.clone();
        match req.method.as_str() {
            "ping" => out.send(ok(&id, json!({ "version": VERSION, "pid": std::process::id() }))),
            "spawn" => match serde_json::from_value::<SpawnSpec>(req.params) {
                Ok(spec) => {
                    let job_id = spec.job_id.clone();
                    match pm.submit(spec) {
                        Ok(queued) => out.send(ok(&id, json!({ "job_id": job_id, "queued": queued }))),
                        Err(e) => out.send(err(&id, e)),
                    }
                }
                Err(e) => out.send(err(&id, format!("invalid spawn params: {e}"))),
            },
            "cancel" => {
                let job = req.params.get("job_id").and_then(|v| v.as_str()).unwrap_or("");
                out.send(ok(&id, json!({ "cancelled": pm.cancel(job) })));
            }
            "cancel_all" => out.send(ok(&id, json!({ "cancelled": pm.cancel_all() }))),
            "set_concurrency" => {
                let n = req.params.get("max").and_then(|v| v.as_u64()).unwrap_or(1) as usize;
                pm.set_concurrency(n);
                out.send(ok(&id, json!({ "max_concurrency": n.max(1) })));
            }
            "jobs" => out.send(ok(&id, pm.list())),
            "stats" => {
                let mut pids: Vec<i32> = req
                    .params
                    .get("pids")
                    .and_then(|v| v.as_array())
                    .map(|a| a.iter().filter_map(|x| x.as_i64()).map(|x| x as i32).collect())
                    .unwrap_or_default();
                pids.push(std::process::id() as i32);
                pids.extend(pm.running_pids());
                let snap = stats.lock().unwrap().snapshot(&pids);
                out.send(ok(&id, snap));
            }
            "search" | "walk" => {
                // Potentially slow: run off the request loop so streaming continues.
                let out2 = out.clone();
                let method = req.method.clone();
                let params = req.params;
                thread::spawn(move || {
                    let res = if method == "search" {
                        serde_json::from_value::<search::SearchParams>(params)
                            .map_err(|e| format!("invalid search params: {e}"))
                            .and_then(search::search)
                    } else {
                        serde_json::from_value::<search::WalkParams>(params)
                            .map_err(|e| format!("invalid walk params: {e}"))
                            .and_then(search::walk_json)
                    };
                    match res {
                        Ok(v) => out2.send(ok(&id, v)),
                        Err(e) => out2.send(err(&id, e)),
                    }
                });
            }
            "shutdown" => {
                pm.cancel_all();
                out.send(ok(&id, json!({ "bye": true })));
                break;
            }
            other => out.send(err(&id, format!("unknown method: {other}"))),
        }
    }

    // stdin closed or shutdown requested: make sure no AI CLI process is orphaned.
    pm.cancel_all();
    let deadline = Instant::now() + Duration::from_secs(4);
    while pm.active_count() > 0 && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(50));
    }
    // Give the writer a moment to flush the final exit events, then leave. We don't
    // join it: a stray search thread could otherwise hold its channel open.
    drop(out);
    drop(pm);
    thread::sleep(Duration::from_millis(100));
    drop(writer);
    std::process::exit(0);
}
