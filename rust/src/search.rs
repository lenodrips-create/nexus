//! Fast, parallel, read-only project search and directory walking.
//! Never follows symlinks (so a search can't escape the project root) and
//! skips binary files, oversized files and common build/vendor directories.

use regex::{Regex, RegexBuilder};
use serde::Deserialize;
use serde_json::{json, Value};
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::{Instant, UNIX_EPOCH};

pub const IGNORED_DIRS: &[&str] = &[
    ".git", "node_modules", "target", "dist", "build", ".venv", "venv", "__pycache__", ".next",
    ".cache", ".idea", ".vscode", "coverage", ".tox", ".mypy_cache", ".pytest_cache", "Pods",
    "DerivedData", ".build", ".gradle", "vendor", ".nexus",
];

#[derive(Debug, Deserialize)]
pub struct SearchParams {
    pub root: String,
    pub pattern: String,
    #[serde(default)]
    pub regex: bool,
    #[serde(default)]
    pub case_insensitive: bool,
    #[serde(default = "default_max_results")]
    pub max_results: usize,
    #[serde(default = "default_max_file_bytes")]
    pub max_file_bytes: u64,
    #[serde(default)]
    pub extensions: Vec<String>,
    #[serde(default)]
    pub include_hidden: bool,
}

#[derive(Debug, Deserialize)]
pub struct WalkParams {
    pub root: String,
    #[serde(default = "default_max_files")]
    pub max_files: usize,
    #[serde(default)]
    pub include_hidden: bool,
}

fn default_max_results() -> usize {
    200
}
fn default_max_file_bytes() -> u64 {
    2 * 1024 * 1024
}
fn default_max_files() -> usize {
    20_000
}

pub struct FileEntry {
    pub path: PathBuf,
    pub size: u64,
    pub mtime: u64,
}

/// Iterative directory walk. Symlinks are never followed.
pub fn walk(root: &Path, include_hidden: bool, max_files: usize) -> (Vec<FileEntry>, bool) {
    let mut out = Vec::new();
    let mut stack = vec![root.to_path_buf()];
    let mut truncated = false;
    while let Some(dir) = stack.pop() {
        let rd = match fs::read_dir(&dir) {
            Ok(r) => r,
            Err(_) => continue,
        };
        let mut entries: Vec<_> = rd.flatten().collect();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            let name = e.file_name();
            let name = name.to_string_lossy();
            let ft = match e.file_type() {
                Ok(t) => t,
                Err(_) => continue,
            };
            if ft.is_symlink() {
                continue;
            }
            if ft.is_dir() {
                if IGNORED_DIRS.contains(&name.as_ref()) || (!include_hidden && name.starts_with('.')) {
                    continue;
                }
                stack.push(e.path());
            } else if ft.is_file() {
                if !include_hidden && name.starts_with('.') && name != ".gitignore" && name != ".env.example" {
                    continue;
                }
                if out.len() >= max_files {
                    truncated = true;
                    return (out, truncated);
                }
                let md = e.metadata().ok();
                out.push(FileEntry {
                    path: e.path(),
                    size: md.as_ref().map(|m| m.len()).unwrap_or(0),
                    mtime: md
                        .and_then(|m| m.modified().ok())
                        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
                        .map(|d| d.as_secs())
                        .unwrap_or(0),
                });
            }
        }
    }
    (out, truncated)
}

fn rel(root: &Path, p: &Path) -> String {
    p.strip_prefix(root).unwrap_or(p).to_string_lossy().into_owned()
}

pub fn walk_json(p: WalkParams) -> Result<Value, String> {
    let root = PathBuf::from(&p.root);
    if !root.is_dir() {
        return Err(format!("not a directory: {}", p.root));
    }
    let t = Instant::now();
    let (files, truncated) = walk(&root, p.include_hidden, p.max_files);
    let list: Vec<Value> = files
        .iter()
        .map(|f| json!({ "path": rel(&root, &f.path), "size": f.size, "mtime": f.mtime }))
        .collect();
    Ok(json!({ "files": list, "truncated": truncated, "elapsed_ms": t.elapsed().as_millis() as u64 }))
}

fn build_matcher(p: &SearchParams) -> Result<Regex, String> {
    let src = if p.regex { p.pattern.clone() } else { regex::escape(&p.pattern) };
    RegexBuilder::new(&src)
        .case_insensitive(p.case_insensitive)
        .size_limit(10 * 1024 * 1024)
        .build()
        .map_err(|e| format!("invalid pattern: {e}"))
}

fn is_binary(head: &[u8]) -> bool {
    head.iter().take(8192).any(|b| *b == 0)
}

pub fn search(p: SearchParams) -> Result<Value, String> {
    if p.pattern.is_empty() {
        return Err("pattern must not be empty".into());
    }
    let root = PathBuf::from(&p.root);
    if !root.is_dir() {
        return Err(format!("not a directory: {}", p.root));
    }
    let re = build_matcher(&p)?;
    let t = Instant::now();
    let (files, _) = walk(&root, p.include_hidden, 200_000);
    let exts: Vec<String> = p.extensions.iter().map(|e| e.trim_start_matches('.').to_lowercase()).collect();
    let files: Vec<&FileEntry> = files
        .iter()
        .filter(|f| f.size <= p.max_file_bytes)
        .filter(|f| {
            exts.is_empty()
                || f.path
                    .extension()
                    .map(|e| exts.contains(&e.to_string_lossy().to_lowercase()))
                    .unwrap_or(false)
        })
        .collect();

    let results: Mutex<Vec<(String, usize, String)>> = Mutex::new(Vec::new());
    let found = AtomicUsize::new(0);
    let scanned = AtomicUsize::new(0);
    let stop = AtomicBool::new(false);
    let next = AtomicUsize::new(0);
    let workers = thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(1, 8);
    // Collect a little more than requested, then sort, so output is deterministic.
    let cap = p.max_results.saturating_mul(4).max(p.max_results);

    thread::scope(|s| {
        for _ in 0..workers {
            s.spawn(|| loop {
                if stop.load(Ordering::Relaxed) {
                    break;
                }
                let i = next.fetch_add(1, Ordering::Relaxed);
                if i >= files.len() {
                    break;
                }
                let f = files[i];
                let mut bytes = Vec::with_capacity(f.size as usize);
                let ok = fs::File::open(&f.path).and_then(|mut h| h.read_to_end(&mut bytes)).is_ok();
                if !ok || is_binary(&bytes) {
                    continue;
                }
                scanned.fetch_add(1, Ordering::Relaxed);
                let text = String::from_utf8_lossy(&bytes);
                let mut local = Vec::new();
                for (ln, line) in text.lines().enumerate() {
                    if re.is_match(line) {
                        let mut snippet: String = line.trim().chars().take(240).collect();
                        if line.trim().chars().count() > 240 {
                            snippet.push('…');
                        }
                        local.push((rel(&root, &f.path), ln + 1, snippet));
                    }
                }
                if !local.is_empty() {
                    let total = found.fetch_add(local.len(), Ordering::Relaxed) + local.len();
                    results.lock().unwrap().extend(local);
                    if total >= cap {
                        stop.store(true, Ordering::Relaxed);
                    }
                }
            });
        }
    });

    let mut r = results.into_inner().unwrap();
    r.sort();
    let truncated = r.len() > p.max_results || stop.load(Ordering::Relaxed);
    r.truncate(p.max_results);
    let matches: Vec<Value> = r.into_iter().map(|(path, line, text)| json!({ "path": path, "line": line, "text": text })).collect();
    Ok(json!({
        "matches": matches,
        "files_scanned": scanned.load(Ordering::Relaxed),
        "truncated": truncated,
        "elapsed_ms": t.elapsed().as_millis() as u64
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn tmpdir(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("nexus-search-{}-{}", name, std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(d.join("src")).unwrap();
        fs::create_dir_all(d.join("node_modules/pkg")).unwrap();
        fs::File::create(d.join("src/a.ts")).unwrap().write_all(b"const x = 1;\n// TODO fix\nfunction Foo() {}\n").unwrap();
        fs::File::create(d.join("src/b.py")).unwrap().write_all(b"def foo():\n    return 'todo'\n").unwrap();
        fs::File::create(d.join("node_modules/pkg/i.js")).unwrap().write_all(b"TODO ignored\n").unwrap();
        fs::File::create(d.join("bin.dat")).unwrap().write_all(b"TODO\0\0binary").unwrap();
        d
    }

    fn params(root: &Path, pat: &str) -> SearchParams {
        SearchParams {
            root: root.to_string_lossy().into(),
            pattern: pat.into(),
            regex: false,
            case_insensitive: false,
            max_results: 50,
            max_file_bytes: 1 << 20,
            extensions: vec![],
            include_hidden: false,
        }
    }

    #[test]
    fn literal_search_skips_ignored_and_binary() {
        let d = tmpdir("lit");
        let r = search(params(&d, "TODO")).unwrap();
        let m = r["matches"].as_array().unwrap();
        assert_eq!(m.len(), 1);
        assert_eq!(m[0]["path"], "src/a.ts");
        assert_eq!(m[0]["line"], 2);
    }

    #[test]
    fn case_insensitive_and_extension_filter() {
        let d = tmpdir("ci");
        let mut p = params(&d, "todo");
        p.case_insensitive = true;
        p.extensions = vec!["py".into()];
        let r = search(p).unwrap();
        let m = r["matches"].as_array().unwrap();
        assert_eq!(m.len(), 1);
        assert_eq!(m[0]["path"], "src/b.py");
    }

    #[test]
    fn regex_search_and_invalid_regex() {
        let d = tmpdir("re");
        let mut p = params(&d, r"function\s+\w+");
        p.regex = true;
        assert_eq!(search(p).unwrap()["matches"].as_array().unwrap().len(), 1);
        let mut bad = params(&d, "(unclosed");
        bad.regex = true;
        assert!(search(bad).is_err());
    }

    #[test]
    fn literal_patterns_are_escaped() {
        let d = tmpdir("esc");
        let r = search(params(&d, "Foo()")).unwrap();
        assert_eq!(r["matches"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn walk_lists_files() {
        let d = tmpdir("walk");
        let r = walk_json(WalkParams { root: d.to_string_lossy().into(), max_files: 100, include_hidden: false }).unwrap();
        let files: Vec<String> = r["files"].as_array().unwrap().iter().map(|f| f["path"].as_str().unwrap().to_string()).collect();
        assert!(files.contains(&"src/a.ts".to_string()));
        assert!(!files.iter().any(|f| f.contains("node_modules")));
    }
}
