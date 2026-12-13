//! The agent change journal: one record per filesystem change an MCP tool
//! made, with the pre-image bytes needed to undo it.
//!
//! Location: `<novelist_home>/agent-journal/<blake3(canonical root)>/`,
//! device-local and outside the project, so it never enters snapshots or
//! sync. It replaces automatic snapshots as the agent safety net because
//! snapshot creation supersedes the user's own snapshots and mirrors them to
//! WebDAV (see `docs/design-docs/mcp-agent-interface.md`).
//!
//! Ordering: a pre-image is written and fsynced *before* the change; if the
//! change fails the pre-image is discarded and no record is written. Records
//! are appended under an exclusive file lock, so several `novelist mcp`
//! processes can share one journal.

use serde::{Deserialize, Serialize};
use std::io::Write;
use std::path::{Path, PathBuf};

pub const MAX_ENTRIES: usize = 500;
pub const MAX_BLOB_BYTES: u64 = 64 * 1024 * 1024;
/// Deleted files larger than this are not kept; restore them from the Trash.
pub const MAX_DELETE_PREIMAGE: u64 = 8 * 1024 * 1024;

const JOURNAL_FILE: &str = "journal.jsonl";
const LOCK_FILE: &str = "journal.lock";
const BLOB_DIR: &str = "blobs";
const ORPHAN_GRACE: std::time::Duration = std::time::Duration::from_secs(600);

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Create,
    Modify,
    Move,
    Delete,
    Mkdir,
    Rmdir,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Create => "create",
            Kind::Modify => "modify",
            Kind::Move => "move",
            Kind::Delete => "delete",
            Kind::Mkdir => "mkdir",
            Kind::Rmdir => "rmdir",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Entry {
    pub id: String,
    pub at: String,
    pub session: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client: Option<String>,
    pub tool: String,
    pub kind: Kind,
    /// Project-relative path the change applied to (the source of a move).
    pub path: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to_path: Option<String>,
    /// Version of the file before the change.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pre_hash: Option<String>,
    /// Version of the file after the change.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub post_hash: Option<String>,
    /// `blobs/<id>` holds the pre-image bytes.
    #[serde(default)]
    pub blob: bool,
    /// The change this one undid, for `revert_agent_change` records.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reverts: Option<String>,
}

pub struct Journal {
    dir: PathBuf,
}

impl Journal {
    pub fn for_project(data_home: &Path, canonical_root: &Path) -> Self {
        let key = canonical_root.to_string_lossy();
        let hash = blake3::hash(key.as_bytes()).to_hex();
        Self {
            dir: data_home.join("agent-journal").join(hash.as_str()),
        }
    }

    #[cfg(test)]
    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// A new, time-ordered change id such as `19a3f2c4b10-7e21`.
    pub fn new_id() -> String {
        let ms = chrono::Utc::now().timestamp_millis().max(0) as u64;
        let mut random = [0u8; 2];
        let _ = getrandom::getrandom(&mut random);
        format!("{ms:x}-{:04x}", u16::from_be_bytes(random))
    }

    fn blob_path(&self, id: &str) -> PathBuf {
        self.dir.join(BLOB_DIR).join(id)
    }

    /// Durably store the pre-image for change `id` before the change runs.
    pub fn stage_blob(&self, id: &str, bytes: &[u8]) -> std::io::Result<()> {
        super::create_private_dir_all(&self.dir.join(BLOB_DIR))?;
        let path = self.blob_path(id);
        let mut file = super::create_private_file(&path)?;
        file.write_all(bytes)?;
        file.sync_all()
    }

    pub fn discard_blob(&self, id: &str) {
        let _ = std::fs::remove_file(self.blob_path(id));
    }

    pub fn blob(&self, id: &str) -> std::io::Result<Vec<u8>> {
        std::fs::read(self.blob_path(id))
    }

    pub fn has_blob(&self, id: &str) -> bool {
        self.blob_path(id).is_file()
    }

    fn lock(&self) -> std::io::Result<std::fs::File> {
        super::create_private_dir_all(&self.dir)?;
        let file = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(self.dir.join(LOCK_FILE))?;
        file.lock()?;
        Ok(file)
    }

    /// Append `entry`, then prune to the retention limits.
    pub fn append(&self, entry: &Entry) -> std::io::Result<()> {
        let _lock = self.lock()?;
        let path = self.dir.join(JOURNAL_FILE);
        let mut file = super::open_private_append(&path)?;
        let mut line = serde_json::to_string(entry).map_err(std::io::Error::other)?;
        line.push('\n');
        file.write_all(line.as_bytes())?;
        file.sync_all()?;
        drop(file);
        self.prune_locked()
    }

    /// All records, oldest first. Unreadable lines are skipped.
    pub fn entries(&self) -> std::io::Result<Vec<Entry>> {
        match std::fs::read_to_string(self.dir.join(JOURNAL_FILE)) {
            Ok(text) => Ok(text
                .lines()
                .filter_map(|line| serde_json::from_str(line).ok())
                .collect()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
            Err(error) => Err(error),
        }
    }

    pub fn find(&self, id: &str) -> std::io::Result<Option<Entry>> {
        Ok(self.entries()?.into_iter().find(|entry| entry.id == id))
    }

    /// Keep the newest [`MAX_ENTRIES`] records whose pre-images total at most
    /// [`MAX_BLOB_BYTES`], and delete pre-images no record refers to.
    fn prune_locked(&self) -> std::io::Result<()> {
        let entries = self.entries()?;
        let mut kept: Vec<&Entry> = Vec::new();
        let mut blob_bytes = 0u64;
        for entry in entries.iter().rev() {
            if kept.len() >= MAX_ENTRIES {
                break;
            }
            let size = if entry.blob {
                std::fs::metadata(self.blob_path(&entry.id)).map_or(0, |meta| meta.len())
            } else {
                0
            };
            if !kept.is_empty() && blob_bytes + size > MAX_BLOB_BYTES {
                break;
            }
            blob_bytes += size;
            kept.push(entry);
        }
        kept.reverse();
        if kept.len() != entries.len() {
            let mut text = String::new();
            for entry in &kept {
                text.push_str(&serde_json::to_string(entry).map_err(std::io::Error::other)?);
                text.push('\n');
            }
            let temp = self.dir.join("journal.jsonl.tmp");
            super::write_private_file(&temp, text.as_bytes())?;
            std::fs::rename(&temp, self.dir.join(JOURNAL_FILE))?;
        }
        let live: std::collections::HashSet<&str> = kept
            .iter()
            .filter(|entry| entry.blob)
            .map(|entry| entry.id.as_str())
            .collect();
        for dropped in &entries[..entries.len() - kept.len()] {
            if dropped.blob && !live.contains(dropped.id.as_str()) {
                let _ = std::fs::remove_file(self.blob_path(&dropped.id));
            }
        }
        // Orphans come from a process that died between staging a pre-image
        // and recording the change. A pre-image staged by a change still in
        // flight (in this or another process) is younger than the grace period.
        if let Ok(blobs) = std::fs::read_dir(self.dir.join(BLOB_DIR)) {
            for blob in blobs.flatten() {
                let name = blob.file_name();
                if live.contains(name.to_string_lossy().as_ref()) {
                    continue;
                }
                let old = blob
                    .metadata()
                    .and_then(|meta| meta.modified())
                    .ok()
                    .and_then(|modified| modified.elapsed().ok())
                    .is_some_and(|age| age > ORPHAN_GRACE);
                if old {
                    let _ = std::fs::remove_file(blob.path());
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(id: &str, kind: Kind, blob: bool) -> Entry {
        Entry {
            id: id.to_string(),
            at: "2026-12-07T00:00:00Z".into(),
            session: "s".into(),
            client: None,
            tool: "edit_document".into(),
            kind,
            path: "a.md".into(),
            to_path: None,
            pre_hash: Some("p".into()),
            post_hash: Some("q".into()),
            blob,
            reverts: None,
        }
    }

    #[test]
    fn ids_are_unique_and_time_ordered() {
        let a = Journal::new_id();
        std::thread::sleep(std::time::Duration::from_millis(2));
        let b = Journal::new_id();
        assert_ne!(a, b);
        assert!(a < b, "{a} < {b}");
    }

    #[test]
    fn appends_and_reads_back_in_order() {
        let home = tempfile::tempdir().unwrap();
        let journal = Journal::for_project(home.path(), Path::new("/books/长夜"));
        journal.stage_blob("01", b"before").unwrap();
        journal.append(&entry("01", Kind::Modify, true)).unwrap();
        journal.append(&entry("02", Kind::Mkdir, false)).unwrap();
        let entries = journal.entries().unwrap();
        assert_eq!(
            entries.iter().map(|e| e.id.as_str()).collect::<Vec<_>>(),
            ["01", "02"]
        );
        assert_eq!(journal.blob("01").unwrap(), b"before");
        assert_eq!(journal.find("02").unwrap().unwrap().kind, Kind::Mkdir);
        assert!(journal.find("03").unwrap().is_none());
    }

    #[test]
    fn journals_are_per_project() {
        let home = tempfile::tempdir().unwrap();
        let a = Journal::for_project(home.path(), Path::new("/books/a"));
        let b = Journal::for_project(home.path(), Path::new("/books/b"));
        a.append(&entry("01", Kind::Mkdir, false)).unwrap();
        assert!(b.entries().unwrap().is_empty());
        assert!(a.dir().starts_with(home.path().join("agent-journal")));
    }

    #[test]
    fn prunes_oldest_entries_and_their_blobs() {
        let home = tempfile::tempdir().unwrap();
        let journal = Journal::for_project(home.path(), Path::new("/p"));
        for i in 0..(MAX_ENTRIES + 3) {
            let id = format!("{i:06}");
            journal.stage_blob(&id, b"x").unwrap();
            journal.append(&entry(&id, Kind::Modify, true)).unwrap();
        }
        let entries = journal.entries().unwrap();
        assert_eq!(entries.len(), MAX_ENTRIES);
        assert_eq!(entries[0].id, "000003");
        assert!(!journal.has_blob("000000"));
        assert!(journal.has_blob("000003"));
    }

    #[test]
    fn prunes_by_total_pre_image_size() {
        let home = tempfile::tempdir().unwrap();
        let journal = Journal::for_project(home.path(), Path::new("/p"));
        let big = vec![b'x'; (MAX_BLOB_BYTES / 2 + 1) as usize];
        for id in ["01", "02", "03"] {
            journal.stage_blob(id, &big).unwrap();
            journal.append(&entry(id, Kind::Modify, true)).unwrap();
        }
        let ids: Vec<String> = journal
            .entries()
            .unwrap()
            .into_iter()
            .map(|e| e.id)
            .collect();
        assert_eq!(ids, ["03"]);
        assert!(!journal.has_blob("01") && !journal.has_blob("02"));
    }

    #[test]
    fn discarded_pre_images_leave_no_trace() {
        let home = tempfile::tempdir().unwrap();
        let journal = Journal::for_project(home.path(), Path::new("/p"));
        journal.stage_blob("01", b"x").unwrap();
        journal.discard_blob("01");
        assert!(!journal.has_blob("01"));
        assert!(journal.entries().unwrap().is_empty());
    }

    #[test]
    fn a_staged_blob_newer_than_every_record_survives_pruning() {
        let home = tempfile::tempdir().unwrap();
        let journal = Journal::for_project(home.path(), Path::new("/p"));
        journal.stage_blob("99", b"in flight").unwrap();
        journal.append(&entry("01", Kind::Mkdir, false)).unwrap();
        assert!(journal.has_blob("99"));
    }

    #[cfg(unix)]
    #[test]
    fn journal_files_are_private() {
        use std::os::unix::fs::PermissionsExt;
        let home = tempfile::tempdir().unwrap();
        let journal = Journal::for_project(home.path(), Path::new("/p"));
        journal.stage_blob("01", b"x").unwrap();
        journal.append(&entry("01", Kind::Modify, true)).unwrap();
        let mode = |path: PathBuf| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(journal.dir().to_path_buf()), 0o700);
        assert_eq!(mode(journal.dir().join(JOURNAL_FILE)), 0o600);
        assert_eq!(mode(journal.dir().join(BLOB_DIR).join("01")), 0o600);
    }
}
