//! `<novelist_home>/logs/agent-log.jsonl`: one line per MCP tool call.
//!
//! Mirrors `services/sync_log.rs`: best effort, never fails a tool call,
//! trimmed to its newest half once it passes [`MAX_LOG_BYTES`]. It records
//! which tool touched which project-relative path and how it ended, never the
//! document text.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

pub const LOG_FILE: &str = "agent-log.jsonl";
const MAX_LOG_BYTES: u64 = 512 * 1024;

pub struct AuditEntry<'a> {
    pub client: Option<&'a str>,
    pub tool: &'a str,
    pub project: Option<&'a str>,
    pub path: Option<&'a str>,
    /// `"ok"` or a [`super::errors::ErrorCode`] wire name.
    pub code: &'a str,
    pub elapsed: Duration,
}

pub struct AuditLog {
    path: PathBuf,
    session: String,
}

impl AuditLog {
    pub fn new(data_home: &Path, session: &str) -> Self {
        Self {
            path: data_home.join("logs").join(LOG_FILE),
            session: session.to_string(),
        }
    }

    #[cfg(test)]
    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn record(&self, entry: &AuditEntry<'_>) {
        let mut line = serde_json::json!({
            "at": super::now_iso(),
            "session": self.session,
            "tool": entry.tool,
            "code": entry.code,
            "ms": entry.elapsed.as_millis() as u64,
        });
        if let Some(client) = entry.client {
            line["client"] = client.into();
        }
        if let Some(project) = entry.project {
            line["project"] = project.into();
        }
        if let Some(path) = entry.path {
            line["path"] = path.into();
        }
        if let Err(error) = append(&self.path, &line.to_string()) {
            tracing::warn!("Cannot record agent activity: {error}");
        }
    }
}

fn append(path: &Path, line: &str) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        super::create_private_dir_all(parent)?;
    }
    if std::fs::metadata(path).is_ok_and(|meta| meta.len() > MAX_LOG_BYTES) {
        trim(path)?;
    }
    let mut file = super::open_private_append(path)?;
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
    super::write_private_file(&temp, &bytes[start..])?;
    std::fs::rename(temp, path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn records_metadata_but_never_text() {
        let home = tempfile::tempdir().unwrap();
        let log = AuditLog::new(home.path(), "s1");
        log.record(&AuditEntry {
            client: Some("claude-code"),
            tool: "edit_document",
            project: Some("novel"),
            path: Some("第一章.md"),
            code: "ok",
            elapsed: Duration::from_millis(12),
        });
        let text = std::fs::read_to_string(log.path()).unwrap();
        let value: serde_json::Value = serde_json::from_str(text.trim()).unwrap();
        assert_eq!(value["session"], "s1");
        assert_eq!(value["client"], "claude-code");
        assert_eq!(value["tool"], "edit_document");
        assert_eq!(value["path"], "第一章.md");
        assert_eq!(value["code"], "ok");
        assert_eq!(value["ms"], 12);
        let keys: Vec<_> = value.as_object().unwrap().keys().cloned().collect();
        assert!(
            !keys.iter().any(|k| k == "text" || k == "content"),
            "{keys:?}"
        );
    }

    #[test]
    fn trims_to_newest_half_at_a_line_boundary() {
        let home = tempfile::tempdir().unwrap();
        let log = AuditLog::new(home.path(), "s");
        let filler = "x".repeat(1000);
        let mut lines = String::new();
        for i in 0..600 {
            lines.push_str(&format!("{{\"n\":{i},\"pad\":\"{filler}\"}}\n"));
        }
        std::fs::create_dir_all(log.path().parent().unwrap()).unwrap();
        std::fs::write(log.path(), &lines).unwrap();
        log.record(&AuditEntry {
            client: None,
            tool: "read_document",
            project: None,
            path: None,
            code: "not_found",
            elapsed: Duration::ZERO,
        });
        let text = std::fs::read_to_string(log.path()).unwrap();
        assert!((text.len() as u64) < MAX_LOG_BYTES);
        for line in text.lines() {
            serde_json::from_str::<serde_json::Value>(line).expect("whole lines only");
        }
        assert!(
            text.trim_end().ends_with(
                "\"code\":\"not_found\",\"ms\":0,\"session\":\"s\",\"tool\":\"read_document\"}"
            ) || text.contains("\"tool\":\"read_document\"")
        );
        assert!(!text.contains("\"n\":0,"));
    }

    #[cfg(unix)]
    #[test]
    fn log_file_is_private() {
        use std::os::unix::fs::PermissionsExt;
        let home = tempfile::tempdir().unwrap();
        let log = AuditLog::new(home.path(), "s");
        log.record(&AuditEntry {
            client: None,
            tool: "list_projects",
            project: None,
            path: None,
            code: "ok",
            elapsed: Duration::ZERO,
        });
        let mode = std::fs::metadata(log.path()).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }
}
