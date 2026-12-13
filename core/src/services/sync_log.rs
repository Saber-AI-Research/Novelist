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
use std::time::Duration;

pub(crate) const LOG_FILE: &str = "sync-log.jsonl";
const MAX_LOG_BYTES: u64 = 512 * 1024;
const MAX_ERRORS: usize = 5;
const MAX_ERROR_CHARS: usize = 400;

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
    let (ok, up, down, conflicts, errors) = match result {
        Ok(status) => (
            status.errors.is_empty() && status.conflicts.is_empty() && !status.in_progress,
            status.files_uploaded,
            status.files_downloaded,
            status.conflicts.len(),
            status.errors.clone(),
        ),
        Err(error) => (false, 0, 0, 0, vec![error.to_string()]),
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
        "errors": errors,
    });
    let Ok(dir) = sync_dir_for_project(project_dir) else {
        return;
    };
    if let Err(error) = append(&dir.join(LOG_FILE), &line.to_string()) {
        tracing::warn!("Cannot record sync history: {error}");
    }
}

fn append(path: &Path, line: &str) -> std::io::Result<()> {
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
    let temp = path.with_extension("jsonl.tmp");
    std::fs::write(&temp, &bytes[start..])?;
    std::fs::rename(temp, path)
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
}
