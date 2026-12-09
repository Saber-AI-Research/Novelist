//! Durable per-project sync history (`sync-log.jsonl` next to the sync state).
//!
//! Release builds discard stderr, so before this log a failed background sync
//! left no trace once its toast was dismissed and sync problems could not be
//! counted after the fact. Each line is one JSON record:
//!
//! ```json
//! {"at":"2026-11-30T04:34:16Z","kind":"full","ms":31250,"ok":false,
//!  "up":0,"down":0,"conflicts":0,"errors":["Remote discovery: WebDAV PROPFIND failed: …"]}
//! ```
//!
//! Every whole-project sync is recorded; the editor lane (which runs far more
//! often) is recorded only when it fails. The file is trimmed to its newest
//! half once it exceeds `MAX_LOG_BYTES`. Recording is best effort: it never
//! fails or delays a sync.

use super::sync::{sync_dir_for_project, SyncStatus};
use crate::AppError;
use std::io::Write;
use std::path::Path;
use std::sync::Mutex;
use std::time::Duration;

pub(crate) const LOG_FILE: &str = "sync-log.jsonl";
const MAX_LOG_BYTES: u64 = 512 * 1024;
const MAX_ERRORS: usize = 5;
const MAX_CONFLICT_PATHS: usize = 10;
const MAX_ERROR_CHARS: usize = 400;
static LOG_LOCK: Mutex<()> = Mutex::new(());

#[derive(Clone, Copy)]
pub(crate) enum SyncKind {
    /// Whole-project sync (`sync_now`).
    Full,
    /// Open-document lane (`sync_editor_files`).
    Editor,
}

impl SyncKind {
    fn as_str(self) -> &'static str {
        match self {
            SyncKind::Full => "full",
            SyncKind::Editor => "editor",
        }
    }
}

/// Record one sync run of `project_dir`, if the project syncs at all.
pub(crate) fn record(
    project_dir: &str,
    kind: SyncKind,
    elapsed: Duration,
    result: &Result<SyncStatus, AppError>,
) {
    let enabled = super::sync::read_sync_config(project_dir).is_ok_and(|config| config.enabled);
    if !enabled {
        return;
    }
    let (ok, up, down, conflicts, conflict_paths, errors) = match result {
        Ok(status) => (
            status.errors.is_empty() && status.conflicts.is_empty() && !status.in_progress,
            status.files_uploaded,
            status.files_downloaded,
            status.conflicts.len(),
            status
                .conflicts
                .iter()
                .take(MAX_CONFLICT_PATHS)
                .map(|c| c.chars().take(MAX_ERROR_CHARS).collect::<String>())
                .collect::<Vec<_>>(),
            status.errors.clone(),
        ),
        Err(error) => (false, 0, 0, 0, Vec::new(), vec![error.to_string()]),
    };
    if matches!(kind, SyncKind::Editor) && ok {
        return;
    }
    let errors: Vec<String> = errors
        .into_iter()
        .take(MAX_ERRORS)
        .map(|error| error.chars().take(MAX_ERROR_CHARS).collect())
        .collect();
    let line = serde_json::json!({
        "at": super::sync::now_iso(),
        "kind": kind.as_str(),
        "ms": elapsed.as_millis() as u64,
        "ok": ok,
        "up": up,
        "down": down,
        "conflicts": conflicts,
        "conflict_paths": conflict_paths,
        "errors": errors,
    });
    let Ok(dir) = sync_dir_for_project(project_dir) else {
        return;
    };
    if let Err(error) = append(&dir.join(LOG_FILE), &line.to_string()) {
        tracing::warn!("Cannot record sync history: {error}");
    }
}

/// Record one user conflict-resolution action in `sync-log.jsonl` so conflict
/// backups written to `conflicts/<nanos>/` are always traceable in history.
pub(crate) fn record_resolution(
    project_dir: &str,
    path: &str,
    resolution: &str,
    elapsed: Duration,
    result: &Result<Option<String>, AppError>,
) {
    let (ok, kept_both_path, errors) = match result {
        Ok(kept) => (true, kept.as_deref(), Vec::new()),
        Err(error) => (
            false,
            None,
            vec![error
                .to_string()
                .chars()
                .take(MAX_ERROR_CHARS)
                .collect::<String>()],
        ),
    };
    let line = serde_json::json!({
        "at": super::sync::now_iso(),
        "kind": "resolve",
        "ms": elapsed.as_millis() as u64,
        "ok": ok,
        "path": path.chars().take(MAX_ERROR_CHARS).collect::<String>(),
        "resolution": resolution,
        "kept_both_path": kept_both_path,
        "errors": errors,
    });
    let Ok(dir) = sync_dir_for_project(project_dir) else {
        return;
    };
    if let Err(error) = append(&dir.join(LOG_FILE), &line.to_string()) {
        tracing::warn!("Cannot record sync conflict resolution: {error}");
    }
}

fn append(path: &Path, line: &str) -> std::io::Result<()> {
    let _guard = LOG_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    if std::fs::metadata(path).is_ok_and(|meta| meta.len() > MAX_LOG_BYTES) {
        trim(path)?;
    }
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)?;
    file.write_all(format!("{line}\n").as_bytes())
}

/// Keep the newest half of the log, starting at a line boundary.
fn trim(path: &Path) -> std::io::Result<()> {
    let bytes = std::fs::read(path)?;
    let half = bytes.len() / 2;
    let start = bytes[half..]
        .iter()
        .position(|&b| b == b'\n')
        .map_or(bytes.len(), |at| half + at + 1);
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    temp.write_all(&bytes[start..])?;
    temp.as_file().sync_all()?;
    temp.persist(path).map_err(|e| e.error)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trim_keeps_whole_newest_lines() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(LOG_FILE);
        let lines: Vec<String> = (0..100).map(|i| format!("{{\"n\":{i}}}")).collect();
        std::fs::write(&path, lines.join("\n") + "\n").unwrap();
        trim(&path).unwrap();
        let kept = std::fs::read_to_string(&path).unwrap();
        assert!(kept.ends_with("{\"n\":99}\n"));
        assert!(kept
            .lines()
            .all(|line| line.starts_with("{\"n\":") && line.ends_with('}')));
        assert!(kept.lines().count() < 60);
    }

    #[test]
    fn append_creates_the_log_and_adds_one_line_per_record() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("nested").join(LOG_FILE);
        append(&path, "{\"a\":1}").unwrap();
        append(&path, "{\"a\":2}").unwrap();
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "{\"a\":1}\n{\"a\":2}\n"
        );
    }

    struct SyncDataGuard(Option<std::ffi::OsString>);
    impl SyncDataGuard {
        fn set(dir: &Path) -> Self {
            let old = std::env::var_os("NOVELIST_SYNC_DATA_DIR");
            unsafe {
                std::env::set_var("NOVELIST_SYNC_DATA_DIR", dir);
            }
            Self(old)
        }
    }
    impl Drop for SyncDataGuard {
        fn drop(&mut self) {
            unsafe {
                match self.0.take() {
                    Some(prev) => std::env::set_var("NOVELIST_SYNC_DATA_DIR", prev),
                    None => std::env::remove_var("NOVELIST_SYNC_DATA_DIR"),
                }
            }
        }
    }

    #[test]
    #[serial_test::serial(sync_data_dir)]
    fn record_includes_conflict_paths_and_resolution_entry() {
        let dir = tempfile::tempdir().unwrap();
        let project = dir.path().join("proj");
        std::fs::create_dir_all(project.join(".novelist")).unwrap();
        let data_dir = dir.path().join("data");
        std::fs::create_dir_all(&data_dir).unwrap();
        let _guard = SyncDataGuard::set(&data_dir);
        super::super::sync::save_sync_config_to_disk(
            project.to_str().unwrap(),
            &super::super::sync::SyncConfig {
                enabled: true,
                webdav_url: "https://dav.example/dav".into(),
                remote_directory: "Novelist".into(),
                username: "u".into(),
                password: "p".into(),
                interval_minutes: 5,
                legacy_remote_acknowledged: true,
                cloud_account: false,
            },
        )
        .unwrap();

        let status = SyncStatus {
            last_sync: None,
            files_uploaded: 0,
            files_downloaded: 0,
            errors: vec!["Sync ch1.md: conflict".into()],
            in_progress: false,
            adoptable_project_id: None,
            conflicts: vec!["ch1.md".into()],
        };
        record(
            project.to_str().unwrap(),
            SyncKind::Editor,
            Duration::from_millis(42),
            &Ok(status),
        );
        record_resolution(
            project.to_str().unwrap(),
            "ch1.md",
            "keep_both",
            Duration::from_millis(12),
            &Ok(Some("ch1 (remote).md".into())),
        );
        let log_dir = super::super::sync::sync_dir_for_project(project.to_str().unwrap()).unwrap();
        let content = std::fs::read_to_string(log_dir.join(LOG_FILE)).unwrap();
        let lines: Vec<serde_json::Value> = content
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0]["kind"], "editor");
        assert_eq!(lines[0]["conflict_paths"], serde_json::json!(["ch1.md"]));
        assert_eq!(lines[1]["kind"], "resolve");
        assert_eq!(lines[1]["resolution"], "keep_both");
        assert_eq!(lines[1]["kept_both_path"], "ch1 (remote).md");
    }
}
