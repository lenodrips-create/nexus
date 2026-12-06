//! CPU / memory statistics for the status bar and `nexus status`.
//! Works on both Apple Silicon and Intel macOS (and Linux) via `sysinfo`.

use serde_json::{json, Value};
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, RefreshKind, System, CpuRefreshKind, MemoryRefreshKind};

pub struct Stats {
    sys: System,
}

impl Stats {
    pub fn new() -> Self {
        let sys = System::new_with_specifics(
            RefreshKind::nothing()
                .with_cpu(CpuRefreshKind::nothing().with_cpu_usage())
                .with_memory(MemoryRefreshKind::everything()),
        );
        Stats { sys }
    }

    /// `pids` are processes whose resource usage the caller wants itemised
    /// (typically the Nexus node process plus running AI CLI jobs).
    pub fn snapshot(&mut self, pids: &[i32]) -> Value {
        self.sys.refresh_cpu_usage();
        self.sys.refresh_memory();
        let wanted: Vec<Pid> = pids.iter().filter(|p| **p > 0).map(|p| Pid::from_u32(*p as u32)).collect();
        if !wanted.is_empty() {
            self.sys.refresh_processes_specifics(
                ProcessesToUpdate::Some(&wanted),
                true,
                ProcessRefreshKind::nothing().with_cpu().with_memory(),
            );
        }
        let mut procs = Vec::new();
        let mut rss_total: u64 = 0;
        let mut cpu_total: f32 = 0.0;
        for pid in &wanted {
            if let Some(p) = self.sys.process(*pid) {
                rss_total += p.memory();
                cpu_total += p.cpu_usage();
                procs.push(json!({ "pid": pid.as_u32(), "rss": p.memory(), "cpu": p.cpu_usage() }));
            }
        }
        let load = System::load_average();
        json!({
            "cpu_percent": self.sys.global_cpu_usage(),
            "cpu_count": self.sys.cpus().len(),
            "mem_total": self.sys.total_memory(),
            "mem_used": self.sys.used_memory(),
            "mem_available": self.sys.available_memory(),
            "load_avg": [load.one, load.five, load.fifteen],
            "processes": procs,
            "tracked_rss": rss_total,
            "tracked_cpu": cpu_total,
            "os": System::long_os_version(),
            "kernel": System::kernel_version(),
            "arch": std::env::consts::ARCH,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_has_sane_values() {
        let mut s = Stats::new();
        let v = s.snapshot(&[std::process::id() as i32]);
        assert!(v["mem_total"].as_u64().unwrap() > 0);
        assert!(v["cpu_count"].as_u64().unwrap() >= 1);
        assert_eq!(v["processes"].as_array().unwrap().len(), 1);
    }
}
