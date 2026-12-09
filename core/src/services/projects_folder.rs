//! "Projects folder": one parent directory (e.g. `~/Documents/Writing`) whose
//! direct subfolders are browsed as projects on the Welcome screen and in the
//! Sync settings.
//!
//! The scan is deliberately shallow and bounded so a parent holding hundreds
//! of folders stays fast: one `read_dir` of the parent, and per folder at most
//! [`MAX_CHILDREN_FOR_MTIME`] `stat`s to estimate its last change. Nothing is
//! read recursively, symlinked folders are not followed and hidden folders are
//! skipped.

use crate::commands::library::project_display_name;
use crate::error::AppError;
use serde::Serialize;
use specta::Type;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

/// Parent entries inspected by one scan; more are reported as `truncated`.
pub const MAX_FOLDER_ENTRIES: usize = 2000;
/// Direct children consulted for a folder's "last modified" estimate.
const MAX_CHILDREN_FOR_MTIME: usize = 128;

#[derive(Debug, Clone, Serialize, Type, PartialEq, Eq)]
pub struct FolderProject {
    pub path: String,
    /// `[project].name` from `.novelist/project.toml`, else the folder name.
    pub name: String,
    pub folder_name: String,
    /// The folder holds a `.novelist/` directory, the marker every Novelist
    /// project gets on first open. Plain folders can still be opened.
    pub is_project: bool,
    /// Unix epoch milliseconds: the newest of the folder and its direct
    /// children. Atomic saves rename into the containing folder, so a chapter
    /// saved inside `第一卷/` moves that child folder's time.
    pub modified_at: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Type)]
pub struct FolderProjectList {
    pub parent: String,
    pub projects: Vec<FolderProject>,
    /// The parent held more than [`MAX_FOLDER_ENTRIES`] entries.
    pub truncated: bool,
}

fn millis(time: SystemTime) -> Option<i64> {
    time.duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|age| i64::try_from(age.as_millis()).ok())
}

fn modified_estimate(folder: &Path, own: Option<SystemTime>) -> Option<i64> {
    let mut newest = own;
    if let Ok(children) = std::fs::read_dir(folder) {
        for child in children.flatten().take(MAX_CHILDREN_FOR_MTIME) {
            // `DirEntry::metadata` does not follow symlinks.
            let Some(time) = child.metadata().ok().and_then(|m| m.modified().ok()) else {
                continue;
            };
            if newest.is_none_or(|current| time > current) {
                newest = Some(time);
            }
        }
    }
    newest.and_then(millis)
}

/// Direct subfolders of `parent`, unsorted (the UI sorts).
pub fn scan(parent: &Path) -> Result<FolderProjectList, AppError> {
    scan_with_limit(parent, MAX_FOLDER_ENTRIES)
}

pub(crate) fn scan_with_limit(parent: &Path, limit: usize) -> Result<FolderProjectList, AppError> {
    let metadata = std::fs::metadata(parent)
        .map_err(|_| AppError::FileNotFound(parent.to_string_lossy().into_owned()))?;
    if !metadata.is_dir() {
        return Err(AppError::InvalidInput(format!(
            "Not a folder: {}",
            parent.to_string_lossy()
        )));
    }
    let mut projects = Vec::new();
    let mut truncated = false;
    for (seen, entry) in std::fs::read_dir(parent)?.flatten().enumerate() {
        if seen >= limit {
            truncated = true;
            break;
        }
        // Not followed: a symlinked folder is not listed as a project.
        if !entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            continue;
        }
        let file_name = entry.file_name();
        let Some(folder_name) = file_name.to_str() else {
            continue;
        };
        if folder_name.starts_with('.') {
            continue;
        }
        let path = entry.path();
        let is_project =
            std::fs::symlink_metadata(path.join(".novelist")).is_ok_and(|m| m.is_dir());
        let name = if is_project {
            project_display_name(&path).unwrap_or_else(|| folder_name.to_owned())
        } else {
            folder_name.to_owned()
        };
        let own = entry.metadata().ok().and_then(|m| m.modified().ok());
        projects.push(FolderProject {
            path: path.to_string_lossy().into_owned(),
            name,
            folder_name: folder_name.to_owned(),
            is_project,
            modified_at: modified_estimate(&path, own),
        });
    }
    Ok(FolderProjectList {
        parent: parent.to_string_lossy().into_owned(),
        projects,
        truncated,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    fn by_folder(list: &FolderProjectList, folder: &str) -> FolderProject {
        list.projects
            .iter()
            .find(|p| p.folder_name == folder)
            .cloned()
            .unwrap_or_else(|| panic!("{folder} missing from {:?}", list.projects))
    }

    #[test]
    fn lists_one_level_with_cjk_names_and_project_markers() {
        let root = TempDir::new().unwrap();
        let novel = root.path().join("燕归春事晚");
        fs::create_dir_all(novel.join(".novelist")).unwrap();
        fs::write(
            novel.join(".novelist/project.toml"),
            "[project]\nname = \"燕归春事晚（修订）\"\n",
        )
        .unwrap();
        fs::create_dir_all(novel.join("第一卷/深层/更深")).unwrap();
        let marker_only = root.path().join("牧云人手札");
        fs::create_dir_all(marker_only.join(".novelist")).unwrap();
        fs::create_dir_all(root.path().join("archive")).unwrap();
        fs::create_dir_all(root.path().join(".hidden")).unwrap();
        fs::write(root.path().join("notes.md"), "x").unwrap();

        let list = scan(root.path()).unwrap();
        assert!(!list.truncated);
        assert_eq!(list.projects.len(), 3, "{:?}", list.projects);

        let novel = by_folder(&list, "燕归春事晚");
        assert!(novel.is_project);
        assert_eq!(novel.name, "燕归春事晚（修订）");
        assert!(novel.modified_at.is_some());

        let marker_only = by_folder(&list, "牧云人手札");
        assert!(marker_only.is_project);
        assert_eq!(marker_only.name, "牧云人手札");

        let plain = by_folder(&list, "archive");
        assert!(!plain.is_project);
        assert_eq!(plain.name, "archive");
        // Nested folders are never listed.
        assert!(list.projects.iter().all(|p| p.folder_name != "第一卷"));
    }

    /// Windows needs write access and backup semantics to stamp a directory.
    fn set_dir_modified(dir: &Path, time: SystemTime) {
        #[cfg(windows)]
        let handle = {
            use std::os::windows::fs::OpenOptionsExt;
            fs::OpenOptions::new()
                .write(true)
                .custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_BACKUP_SEMANTICS)
                .open(dir)
                .unwrap()
        };
        #[cfg(not(windows))]
        let handle = fs::File::open(dir).unwrap();
        handle.set_modified(time).unwrap();
    }

    #[test]
    fn a_child_change_moves_the_folder_time_forward() {
        let root = TempDir::new().unwrap();
        let project = root.path().join("p");
        fs::create_dir_all(project.join("vol")).unwrap();
        let old = SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_000_000);
        let newer = SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(2_000_000);
        set_dir_modified(&project, old);
        set_dir_modified(&project.join("vol"), newer);
        let list = scan(root.path()).unwrap();
        assert_eq!(by_folder(&list, "p").modified_at, Some(2_000_000_000));
    }

    #[test]
    fn scan_is_bounded_and_reports_truncation() {
        let root = TempDir::new().unwrap();
        for index in 0..12 {
            fs::create_dir(root.path().join(format!("project-{index}"))).unwrap();
        }
        let list = scan_with_limit(root.path(), 5).unwrap();
        assert!(list.truncated);
        assert!(list.projects.len() <= 5);
        let all = scan_with_limit(root.path(), 100).unwrap();
        assert!(!all.truncated);
        assert_eq!(all.projects.len(), 12);
    }

    #[cfg(unix)]
    #[test]
    fn symlinked_folders_are_not_followed() {
        let root = TempDir::new().unwrap();
        let outside = TempDir::new().unwrap();
        fs::create_dir(outside.path().join(".novelist")).unwrap();
        std::os::unix::fs::symlink(outside.path(), root.path().join("linked")).unwrap();
        assert!(scan(root.path()).unwrap().projects.is_empty());
    }

    #[test]
    fn missing_or_file_parent_is_an_error() {
        let root = TempDir::new().unwrap();
        assert!(scan(&root.path().join("missing")).is_err());
        let file = root.path().join("file.txt");
        fs::write(&file, "x").unwrap();
        assert!(scan(&file).is_err());
    }
}
