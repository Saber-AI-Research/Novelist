//! Portable view preferences (`.novelist/view.json`) and logical file
//! timestamps (`.novelist/file-meta.json`) shared across devices via WebDAV.
//!
//! - Folder-mode projects have no `.novelist/project.toml`; `.novelist/view.json`
//!   carries their synced `sort_mode`, `show_hidden_files` and custom `order`
//!   without converting them into project-mode workspaces.
//! - `.novelist/file-meta.json` preserves author-side `created_at` and
//!   `modified_at` timestamps (Unix epoch ms) across WebDAV/E2EE transfers and
//!   filesystems that lack birth time (`ext4`/`f2fs` on Android).

use crate::error::AppError;
use crate::models::project::ProjectConfig;
use crate::services::project_files::is_project_content_path;
use crate::services::sidecar::atomic_write_bytes;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashSet};
use std::path::{Component, Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use walkdir::WalkDir;

pub const VIEW_SIDECAR_REL: &str = ".novelist/view.json";
pub const FILE_META_SIDECAR_REL: &str = ".novelist/file-meta.json";
pub const PROJECT_TOML_REL: &str = ".novelist/project.toml";

const SCHEMA_VERSION: u32 = 1;
const MAX_SIDECAR_BYTES: u64 = 4 * 1024 * 1024;

fn default_schema_version() -> u32 {
    SCHEMA_VERSION
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct FolderViewConfig {
    #[serde(default = "default_schema_version")]
    pub version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sort_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub show_hidden_files: Option<bool>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub order: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_at: Option<i64>,
}

impl Default for FolderViewConfig {
    fn default() -> Self {
        Self {
            version: SCHEMA_VERSION,
            sort_mode: None,
            show_hidden_files: None,
            order: Vec::new(),
            updated_at: None,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct LogicalFileTimes {
    pub created_at: i64,
    pub modified_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ProjectFileMeta {
    #[serde(default = "default_schema_version")]
    pub version: u32,
    #[serde(default)]
    pub files: BTreeMap<String, LogicalFileTimes>,
}

impl Default for ProjectFileMeta {
    fn default() -> Self {
        Self {
            version: SCHEMA_VERSION,
            files: BTreeMap::new(),
        }
    }
}

pub fn now_epoch_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn system_time_to_ms(time: SystemTime) -> Option<i64> {
    time.duration_since(UNIX_EPOCH)
        .ok()
        .map(|d| d.as_millis() as i64)
}

fn os_times(metadata: &std::fs::Metadata) -> LogicalFileTimes {
    let mtime = metadata.modified().ok().and_then(system_time_to_ms);
    let ctime = metadata.created().ok().and_then(system_time_to_ms);
    let fallback = now_epoch_ms();
    let modified_at = mtime.or(ctime).unwrap_or(fallback);
    let created_at = ctime.unwrap_or(modified_at);
    LogicalFileTimes {
        created_at,
        modified_at,
    }
}

/// Normalize a user-supplied custom order array into clean forward-slash
/// project-relative paths without duplicates or parent-traversal segments.
pub fn normalize_order_list(order: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut out = Vec::with_capacity(order.len());
    for raw in order {
        if let Some(clean) = normalize_rel_string(&raw) {
            if seen.insert(clean.clone()) {
                out.push(clean);
            }
        }
    }
    out
}

pub fn normalize_rel_string(raw: &str) -> Option<String> {
    let replaced = raw.trim().replace('\\', "/");
    let trimmed = replaced.trim_start_matches("./").trim_matches('/');
    if trimmed.is_empty() {
        return None;
    }
    let mut parts = Vec::new();
    for component in Path::new(trimmed).components() {
        match component {
            Component::Normal(seg) => {
                let s = seg.to_str()?;
                if s.is_empty() || s.starts_with('.') {
                    return None;
                }
                parts.push(s);
            }
            _ => return None,
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

pub fn has_real_novelist_dir(dir: &Path) -> bool {
    std::fs::symlink_metadata(dir.join(".novelist"))
        .map(|m| m.file_type().is_dir())
        .unwrap_or(false)
}

/// True when `dir` is a managed project root whose existing files should have
/// their OS timestamps seeded into `.novelist/file-meta.json` on open/sync.
pub fn should_auto_seed_project_root(dir: &Path) -> bool {
    has_real_novelist_dir(dir)
        && (dir.join(".novelist/project.toml").is_file()
            || dir.join(VIEW_SIDECAR_REL).is_file()
            || dir.join(".novelist/sync-name.json").is_file()
            || dir.join(FILE_META_SIDECAR_REL).is_file())
}

/// Walk ancestors of `path` to find an enclosing folder that already has a
/// real (non-symlink) `.novelist` metadata directory. Returns `None` for paths
/// inside `.novelist` itself or outside any managed folder.
pub fn find_enclosing_novelist_root(path: &Path) -> Option<PathBuf> {
    for ancestor in path.ancestors() {
        if ancestor.file_name().is_some_and(|name| name == ".novelist") {
            return None;
        }
    }
    let start = if path.is_dir() { path } else { path.parent()? };
    for ancestor in start.ancestors() {
        if has_real_novelist_dir(ancestor) {
            return Some(ancestor.to_path_buf());
        }
    }
    None
}

/// Convert `target` into a forward-slash path relative to `project_root`,
/// handling macOS `/var` <-> `/private/var` canonicalization differences.
pub fn to_project_rel_path(project_root: &Path, target: &Path) -> Option<String> {
    if let Ok(rel) = target.strip_prefix(project_root) {
        return rel_path_to_forward_slash(rel);
    }
    let canon_root = project_root.canonicalize().ok()?;
    if let Ok(canon_target) = target.canonicalize() {
        if let Ok(rel) = canon_target.strip_prefix(&canon_root) {
            return rel_path_to_forward_slash(rel);
        }
    }
    let parent = target.parent()?.canonicalize().ok()?;
    let rel_parent = parent.strip_prefix(&canon_root).ok()?;
    let joined = rel_parent.join(target.file_name()?);
    rel_path_to_forward_slash(&joined)
}

fn rel_path_to_forward_slash(rel: &Path) -> Option<String> {
    let mut parts = Vec::new();
    for comp in rel.components() {
        match comp {
            Component::CurDir => continue,
            Component::Normal(s) => {
                let text = s.to_str()?;
                if text.starts_with('.') {
                    return None;
                }
                parts.push(text);
            }
            _ => return None,
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

fn read_bounded_json<T: serde::de::DeserializeOwned>(path: &Path) -> Option<T> {
    let meta = std::fs::symlink_metadata(path).ok()?;
    if !meta.is_file() || meta.len() > MAX_SIDECAR_BYTES {
        return None;
    }
    let bytes = std::fs::read(path).ok()?;
    serde_json::from_slice(&bytes).ok()
}

pub fn read_folder_view_sync(project_dir: &Path) -> Option<FolderViewConfig> {
    read_bounded_json(&project_dir.join(VIEW_SIDECAR_REL))
}

pub async fn read_folder_view(project_dir: &Path) -> Option<FolderViewConfig> {
    let dir = project_dir.to_path_buf();
    tokio::task::spawn_blocking(move || read_folder_view_sync(&dir))
        .await
        .ok()
        .flatten()
}

pub fn read_file_meta_sync(project_dir: &Path) -> ProjectFileMeta {
    read_bounded_json(&project_dir.join(FILE_META_SIDECAR_REL)).unwrap_or_default()
}

pub async fn read_file_meta(project_dir: &Path) -> ProjectFileMeta {
    let dir = project_dir.to_path_buf();
    tokio::task::spawn_blocking(move || read_file_meta_sync(&dir))
        .await
        .unwrap_or_default()
}

async fn write_file_meta_locked(
    project_dir: &Path,
    meta: &ProjectFileMeta,
) -> Result<(), AppError> {
    let mut normalized = meta.clone();
    normalized.version = SCHEMA_VERSION;
    let bytes = serde_json::to_vec_pretty(&normalized)?;
    atomic_write_bytes(&project_dir.join(FILE_META_SIDECAR_REL), &bytes).await
}

pub async fn write_folder_view_locked(
    project_dir: &Path,
    sort_mode: Option<String>,
    show_hidden_files: Option<bool>,
    custom_order: Option<Vec<String>>,
) -> Result<(), AppError> {
    let mut view = read_folder_view(project_dir).await.unwrap_or_default();
    view.version = SCHEMA_VERSION;
    if let Some(mode) = sort_mode {
        view.sort_mode = Some(mode);
    }
    if let Some(show) = show_hidden_files {
        view.show_hidden_files = Some(show);
    }
    if let Some(order) = custom_order {
        view.order = normalize_order_list(order);
    }
    view.updated_at = Some(now_epoch_ms());
    let bytes = serde_json::to_vec_pretty(&view)?;
    atomic_write_bytes(&project_dir.join(VIEW_SIDECAR_REL), &bytes).await
}

/// Record a newly created or duplicated file in `.novelist/file-meta.json`
/// when the file lives inside a folder that already has `.novelist/`.
pub async fn record_file_created_or_modified(target: &Path, is_create: bool) {
    let Some(project_root) = find_enclosing_novelist_root(target) else {
        return;
    };
    let Some(rel) = to_project_rel_path(&project_root, target) else {
        return;
    };
    if !is_project_content_path(Path::new(&rel)) {
        return;
    }
    let Ok(_guard) = crate::commands::settings::acquire_project_settings_guard(&project_root).await
    else {
        return;
    };
    let mut meta = read_file_meta(&project_root).await;
    let now = now_epoch_ms();
    if !is_create {
        if let Some(existing) = meta.files.get(&rel) {
            if (now - existing.modified_at).abs() < 10_000 {
                return;
            }
        }
    }
    let disk_times = std::fs::metadata(target).ok().map(|m| os_times(&m));
    let entry = meta.files.entry(rel).or_insert_with(|| {
        if is_create {
            LogicalFileTimes {
                created_at: now,
                modified_at: now,
            }
        } else {
            disk_times.unwrap_or(LogicalFileTimes {
                created_at: now,
                modified_at: now,
            })
        }
    });
    entry.modified_at = now;
    if is_create {
        entry.created_at = now;
    }
    let _ = write_file_meta_locked(&project_root, &meta).await;
}

/// Remove a deleted file or directory subtree from `.novelist/file-meta.json`
/// and any custom order arrays in `.novelist/view.json` / `project.toml`.
pub async fn remove_deleted_path(project_dir: &Path, target: &Path) {
    if !has_real_novelist_dir(project_dir) {
        return;
    }
    let Some(rel) = to_project_rel_path(project_dir, target) else {
        return;
    };
    remove_deleted_rel_path(project_dir, &rel).await;
}

pub async fn remove_deleted_rel_path(project_dir: &Path, rel: &str) {
    if !has_real_novelist_dir(project_dir) {
        return;
    }
    let Some(clean_rel) = normalize_rel_string(rel) else {
        return;
    };
    let Ok(_guard) = crate::commands::settings::acquire_project_settings_guard(project_dir).await
    else {
        return;
    };
    remove_deleted_rel_path_unlocked(project_dir, &clean_rel).await;
}

async fn remove_deleted_rel_path_unlocked(project_dir: &Path, clean_rel: &str) {
    let prefix = format!("{clean_rel}/");
    let meta_path = project_dir.join(FILE_META_SIDECAR_REL);
    if meta_path.is_file() {
        let mut meta = read_file_meta(project_dir).await;
        let before = meta.files.len();
        meta.files
            .retain(|k, _| k != clean_rel && !k.starts_with(&prefix));
        if meta.files.len() != before {
            let _ = write_file_meta_locked(project_dir, &meta).await;
        }
    }

    let toml_path = project_dir.join(".novelist/project.toml");
    if toml_path.is_file() {
        if let Ok(raw) = tokio::fs::read_to_string(&toml_path).await {
            if let Ok(mut cfg) = toml::from_str::<ProjectConfig>(&raw) {
                let before = cfg.outline.order.len();
                cfg.outline
                    .order
                    .retain(|k| k != clean_rel && !k.starts_with(&prefix));
                if cfg.outline.order.len() != before {
                    if let Ok(serialized) = toml::to_string(&cfg) {
                        let _ = atomic_write_bytes(&toml_path, serialized.as_bytes()).await;
                    }
                }
            }
        }
    } else if let Some(mut view) = read_folder_view(project_dir).await {
        let before = view.order.len();
        view.order
            .retain(|k| k != clean_rel && !k.starts_with(&prefix));
        if view.order.len() != before {
            view.updated_at = Some(now_epoch_ms());
            if let Ok(bytes) = serde_json::to_vec_pretty(&view) {
                let _ = atomic_write_bytes(&project_dir.join(VIEW_SIDECAR_REL), &bytes).await;
            }
        }
    }
}

fn remap_rel(entry: &str, old_rel: &str, new_rel: &str) -> Option<String> {
    if entry == old_rel {
        return Some(new_rel.to_owned());
    }
    let prefix = format!("{old_rel}/");
    entry
        .strip_prefix(&prefix)
        .map(|rest| format!("{new_rel}/{rest}"))
}

/// Migrate logical timestamps and custom ordering entries when a file or
/// directory inside `project_dir` is renamed or moved.
pub async fn migrate_renamed_tree(project_dir: &Path, old_path: &Path, new_path: &Path) {
    if !has_real_novelist_dir(project_dir) {
        return;
    }
    let (Some(old_rel), Some(new_rel)) = (
        to_project_rel_path(project_dir, old_path),
        to_project_rel_path(project_dir, new_path),
    ) else {
        return;
    };
    if old_rel == new_rel {
        return;
    }
    let Ok(_guard) = crate::commands::settings::acquire_project_settings_guard(project_dir).await
    else {
        return;
    };

    let meta_path = project_dir.join(FILE_META_SIDECAR_REL);
    if meta_path.is_file() {
        let mut meta = read_file_meta(project_dir).await;
        let keys: Vec<String> = meta
            .files
            .keys()
            .filter(|k| remap_rel(k, &old_rel, &new_rel).is_some())
            .cloned()
            .collect();
        if !keys.is_empty() {
            for k in keys {
                if let (Some(times), Some(mapped)) =
                    (meta.files.remove(&k), remap_rel(&k, &old_rel, &new_rel))
                {
                    meta.files.insert(mapped, times);
                }
            }
            let _ = write_file_meta_locked(project_dir, &meta).await;
        }
    }

    let toml_path = project_dir.join(".novelist/project.toml");
    if toml_path.is_file() {
        if let Ok(raw) = tokio::fs::read_to_string(&toml_path).await {
            if let Ok(mut cfg) = toml::from_str::<ProjectConfig>(&raw) {
                let mut changed = false;
                for item in &mut cfg.outline.order {
                    if let Some(mapped) = remap_rel(item, &old_rel, &new_rel) {
                        *item = mapped;
                        changed = true;
                    }
                }
                if changed {
                    cfg.outline.order = normalize_order_list(cfg.outline.order);
                    if let Ok(serialized) = toml::to_string(&cfg) {
                        let _ = atomic_write_bytes(&toml_path, serialized.as_bytes()).await;
                    }
                }
            }
        }
    } else if let Some(mut view) = read_folder_view(project_dir).await {
        let mut changed = false;
        for item in &mut view.order {
            if let Some(mapped) = remap_rel(item, &old_rel, &new_rel) {
                *item = mapped;
                changed = true;
            }
        }
        if changed {
            view.order = normalize_order_list(view.order);
            view.updated_at = Some(now_epoch_ms());
            if let Ok(bytes) = serde_json::to_vec_pretty(&view) {
                let _ = atomic_write_bytes(&project_dir.join(VIEW_SIDECAR_REL), &bytes).await;
            }
        }
    }
}

/// Seed `.novelist/file-meta.json` from local OS metadata for any existing
/// syncable content files not yet recorded. Never deletes entries (so remote
/// files not yet downloaded are never pruned).
pub async fn seed_missing_project_file_meta(project_dir: &Path) -> Result<bool, AppError> {
    if !has_real_novelist_dir(project_dir) {
        return Ok(false);
    }
    let _guard = crate::commands::settings::acquire_project_settings_guard(project_dir).await?;
    let project = project_dir.to_path_buf();
    let updated =
        tokio::task::spawn_blocking(move || -> Result<Option<ProjectFileMeta>, AppError> {
            let mut meta = read_file_meta_sync(&project);
            let mut changed = false;
            for entry in WalkDir::new(&project)
                .follow_links(false)
                .into_iter()
                .filter_entry(|e| {
                    if e.depth() == 0 {
                        return true;
                    }
                    !e.file_name().to_string_lossy().starts_with('.')
                })
            {
                let Ok(entry) = entry else { continue };
                if !entry.file_type().is_file() {
                    continue;
                }
                let Ok(rel_path) = entry.path().strip_prefix(&project) else {
                    continue;
                };
                let Some(rel) = rel_path_to_forward_slash(rel_path) else {
                    continue;
                };
                if !is_project_content_path(Path::new(&rel)) {
                    continue;
                }
                if let std::collections::btree_map::Entry::Vacant(slot) = meta.files.entry(rel) {
                    if let Ok(fs_meta) = entry.metadata() {
                        slot.insert(os_times(&fs_meta));
                        changed = true;
                    }
                }
            }
            Ok(changed.then_some(meta))
        })
        .await
        .map_err(|e| AppError::Custom(format!("file-meta seed worker failed: {e}")))??;

    if let Some(meta) = updated {
        write_file_meta_locked(project_dir, &meta).await?;
        Ok(true)
    } else {
        Ok(false)
    }
}

/// Best-effort confined OS `mtime` restoration from `.novelist/file-meta.json`
/// scoped to `downloaded_paths` (never walking the whole project tree).
pub(crate) fn apply_file_meta_times_for_paths_confined(
    root: &cap_std::fs::Dir,
    downloaded_paths: &[String],
) {
    if downloaded_paths.is_empty() {
        return;
    }
    let Ok(bytes) = crate::services::webdav::read_confined(root, Path::new(FILE_META_SIDECAR_REL))
    else {
        return;
    };
    if bytes.len() > MAX_SIDECAR_BYTES as usize {
        return;
    }
    let Ok(meta) = serde_json::from_slice::<ProjectFileMeta>(&bytes) else {
        return;
    };
    let mut seen = HashSet::new();
    for rel in downloaded_paths {
        let Some(clean) = normalize_rel_string(rel) else {
            continue;
        };
        if !seen.insert(clean.clone()) {
            continue;
        }
        let Some(times) = meta.files.get(&clean) else {
            continue;
        };
        if times.modified_at <= 0 {
            continue;
        }
        let Ok(parent) = crate::services::webdav::confined_parent(root, Path::new(&clean), false)
        else {
            continue;
        };
        let Some(file_name) = Path::new(&clean).file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let Ok(fs_meta) = parent.symlink_metadata(file_name) else {
            continue;
        };
        if !fs_meta.is_file() {
            continue;
        }
        let desired = UNIX_EPOCH + Duration::from_millis(times.modified_at as u64);
        let needs_update = fs_meta
            .modified()
            .ok()
            .and_then(|t| system_time_to_ms(t.into_std()))
            .map(|cur| (cur - times.modified_at).abs() > 1_000)
            .unwrap_or(true);
        if !needs_update {
            continue;
        }
        let mut opts = cap_std::fs::OpenOptions::new();
        opts.write(true);
        if let Ok(file) = parent.open_with(file_name, &opts) {
            let _ = file.into_std().set_modified(desired);
        }
    }
}

/// Best-effort OS `mtime` restoration from `.novelist/file-meta.json` after
/// WebDAV downloads complete, keeping Finder / external tools aligned.
#[allow(dead_code)]
pub fn apply_file_meta_times_to_disk_sync(project_dir: &Path) {
    let meta_path = project_dir.join(FILE_META_SIDECAR_REL);
    let Some(meta) = read_bounded_json::<ProjectFileMeta>(&meta_path) else {
        return;
    };
    for (rel, times) in &meta.files {
        if times.modified_at <= 0 {
            continue;
        }
        let Some(clean) = normalize_rel_string(rel) else {
            continue;
        };
        let target = project_dir.join(&clean);
        let Ok(fs_meta) = std::fs::symlink_metadata(&target) else {
            continue;
        };
        if !fs_meta.is_file() {
            continue;
        }
        let desired = UNIX_EPOCH + Duration::from_millis(times.modified_at as u64);
        let needs_update = fs_meta
            .modified()
            .ok()
            .and_then(system_time_to_ms)
            .map(|cur| (cur - times.modified_at).abs() > 1_000)
            .unwrap_or(true);
        if !needs_update {
            continue;
        }
        if let Ok(file) = std::fs::OpenOptions::new().write(true).open(&target) {
            let _ = file.set_modified(desired);
        }
    }
}

/// Overlay logical `(mtime, ctime)` onto a `list_directory` entry.
/// For directories, computes `(max(modified_at), min(created_at))` across
/// tracked descendant files in `O(log N + K)` via `BTreeMap::range`.
pub fn resolve_entry_times(
    meta: &ProjectFileMeta,
    rel: &str,
    is_dir: bool,
    os_mtime: Option<i64>,
    os_ctime: Option<i64>,
) -> (Option<i64>, Option<i64>) {
    if !is_dir {
        if let Some(times) = meta.files.get(rel) {
            return (Some(times.modified_at), Some(times.created_at));
        }
        return (os_mtime, os_ctime);
    }
    let prefix = format!("{rel}/");
    let mut max_mod: Option<i64> = None;
    let mut min_cre: Option<i64> = None;
    for (k, times) in meta.files.range(prefix.clone()..) {
        if !k.starts_with(&prefix) {
            break;
        }
        max_mod = Some(max_mod.map_or(times.modified_at, |cur| cur.max(times.modified_at)));
        min_cre = Some(min_cre.map_or(times.created_at, |cur| cur.min(times.created_at)));
    }
    if max_mod.is_some() {
        (max_mod, min_cre)
    } else {
        (os_mtime, os_ctime)
    }
}

/// True when `relative` is one of the structured sidecars reconciled with
/// schema-aware structural merge instead of line-based text diff.
pub fn is_crdt_json_sidecar(relative: &str) -> bool {
    matches!(
        relative,
        VIEW_SIDECAR_REL | FILE_META_SIDECAR_REL | PROJECT_TOML_REL
    )
}

pub fn merge_crdt_sidecar(
    relative: &str,
    base: Option<&[u8]>,
    local: &[u8],
    remote: &[u8],
) -> Option<Vec<u8>> {
    match relative {
        FILE_META_SIDECAR_REL => merge_file_meta_bytes(base, local, remote),
        VIEW_SIDECAR_REL => merge_folder_view_bytes(base, local, remote),
        PROJECT_TOML_REL => merge_project_toml_bytes(base, local, remote),
        _ => None,
    }
}

fn is_absolute_os_path(path: &str) -> bool {
    let bytes = path.as_bytes();
    path.starts_with('/')
        || path.starts_with('\\')
        || (bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':')
}

fn merge_order_string_arrays(
    base: Option<&[String]>,
    local: &[String],
    remote: &[String],
    local_wins_tie: bool,
) -> Vec<String> {
    let base_set: HashSet<&str> = base.into_iter().flatten().map(String::as_str).collect();
    let local_set: HashSet<&str> = local.iter().map(String::as_str).collect();
    let remote_set: HashSet<&str> = remote.iter().map(String::as_str).collect();

    let local_kept: Vec<String> = local
        .iter()
        .filter(|item| !base_set.contains(item.as_str()) || remote_set.contains(item.as_str()))
        .cloned()
        .collect();
    let remote_kept: Vec<String> = remote
        .iter()
        .filter(|item| !base_set.contains(item.as_str()) || local_set.contains(item.as_str()))
        .cloned()
        .collect();

    let (primary, secondary) = if local_wins_tie {
        (local_kept, remote_kept)
    } else {
        (remote_kept, local_kept)
    };
    let mut merged = Vec::with_capacity(primary.len() + secondary.len());
    let mut seen = HashSet::new();
    for item in primary.into_iter().chain(secondary) {
        if !item.trim().is_empty() && seen.insert(item.clone()) {
            merged.push(item);
        }
    }
    normalize_order_list(merged)
}

fn merge_toml_value(
    base: Option<&toml::Value>,
    local: &toml::Value,
    remote: &toml::Value,
    field_path: &str,
    local_wins_tie: bool,
) -> toml::Value {
    if local == remote {
        return local.clone();
    }
    if let (Some(lt), Some(rt)) = (local.as_table(), remote.as_table()) {
        return toml::Value::Table(merge_toml_tables(
            base.and_then(toml::Value::as_table),
            lt,
            rt,
            field_path,
            local_wins_tie,
        ));
    }
    if field_path == "outline.order" {
        if let (Some(la), Some(ra)) = (local.as_array(), remote.as_array()) {
            let l_strs: Option<Vec<String>> =
                la.iter().map(|v| v.as_str().map(str::to_owned)).collect();
            let r_strs: Option<Vec<String>> =
                ra.iter().map(|v| v.as_str().map(str::to_owned)).collect();
            let b_strs: Option<Vec<String>> = base
                .and_then(toml::Value::as_array)
                .and_then(|ba| ba.iter().map(|v| v.as_str().map(str::to_owned)).collect());
            if let (Some(ls), Some(rs)) = (l_strs, r_strs) {
                let merged = merge_order_string_arrays(b_strs.as_deref(), &ls, &rs, local_wins_tie);
                return toml::Value::Array(merged.into_iter().map(toml::Value::String).collect());
            }
        }
    }
    if matches!(
        field_path,
        "new_file.default_dir" | "new_file.last_used_dir"
    ) {
        if let (Some(ls), Some(rs)) = (local.as_str(), remote.as_str()) {
            let l_abs = is_absolute_os_path(ls);
            let r_abs = is_absolute_os_path(rs);
            if l_abs != r_abs {
                return if l_abs { remote.clone() } else { local.clone() };
            }
        }
    }
    if local_wins_tie {
        local.clone()
    } else {
        remote.clone()
    }
}

fn merge_toml_tables(
    base: Option<&toml::Table>,
    local: &toml::Table,
    remote: &toml::Table,
    prefix: &str,
    local_wins_tie: bool,
) -> toml::Table {
    let mut keys: std::collections::BTreeSet<String> =
        local.keys().chain(remote.keys()).cloned().collect();
    if let Some(b) = base {
        keys.extend(b.keys().cloned());
    }
    let mut merged = toml::Table::new();
    for key in keys {
        let field_path = if prefix.is_empty() {
            key.clone()
        } else {
            format!("{prefix}.{key}")
        };
        let b_val = base.and_then(|t| t.get(&key));
        let l_val = local.get(&key);
        let r_val = remote.get(&key);
        let chosen: Option<toml::Value> = match (b_val, l_val, r_val) {
            (_, Some(lv), Some(rv)) if lv == rv => Some(lv.clone()),
            (Some(bv), Some(lv), rr) if lv == bv => rr.cloned(),
            (Some(bv), ll, Some(rv)) if rv == bv => ll.cloned(),
            (bv, Some(lv), Some(rv)) => {
                Some(merge_toml_value(bv, lv, rv, &field_path, local_wins_tie))
            }
            (_, Some(v), None) | (_, None, Some(v)) => {
                if matches!(
                    field_path.as_str(),
                    "new_file.default_dir" | "new_file.last_used_dir"
                ) && v.as_str().is_some_and(is_absolute_os_path)
                {
                    None
                } else {
                    Some(v.clone())
                }
            }
            (_, None, None) => None,
        };
        if let Some(val) = chosen {
            merged.insert(key, val);
        }
    }
    merged
}

pub fn merge_project_toml_bytes(
    base: Option<&[u8]>,
    local: &[u8],
    remote: &[u8],
) -> Option<Vec<u8>> {
    let local_str = std::str::from_utf8(local).ok()?;
    let remote_str = std::str::from_utf8(remote).ok()?;
    let _ = toml::from_str::<ProjectConfig>(local_str).ok()?;
    let _ = toml::from_str::<ProjectConfig>(remote_str).ok()?;
    let local_table: toml::Table = toml::from_str(local_str).ok()?;
    let remote_table: toml::Table = toml::from_str(remote_str).ok()?;
    let base_table: Option<toml::Table> = base
        .and_then(|b| std::str::from_utf8(b).ok())
        .and_then(|s| toml::from_str::<toml::Table>(s).ok());

    let local_canonical = toml::to_string(&local_table).ok()?;
    let remote_canonical = toml::to_string(&remote_table).ok()?;
    let local_wins_tie = local_canonical >= remote_canonical;

    let merged = merge_toml_tables(
        base_table.as_ref(),
        &local_table,
        &remote_table,
        "",
        local_wins_tie,
    );
    let rendered = toml::to_string(&merged).ok()?;
    let _ = toml::from_str::<ProjectConfig>(&rendered).ok()?;
    Some(rendered.into_bytes())
}

pub fn merge_file_meta_bytes(base: Option<&[u8]>, local: &[u8], remote: &[u8]) -> Option<Vec<u8>> {
    let local_meta: ProjectFileMeta = serde_json::from_slice(local).ok()?;
    let remote_meta: ProjectFileMeta = serde_json::from_slice(remote).ok()?;
    let base_meta: Option<ProjectFileMeta> = base.and_then(|b| serde_json::from_slice(b).ok());

    let mut all_keys: std::collections::BTreeSet<String> = local_meta
        .files
        .keys()
        .chain(remote_meta.files.keys())
        .cloned()
        .collect();
    if let Some(b) = &base_meta {
        all_keys.extend(b.files.keys().cloned());
    }

    let mut merged = BTreeMap::new();
    for key in all_keys {
        let l = local_meta.files.get(&key).copied();
        let r = remote_meta.files.get(&key).copied();
        let b = base_meta.as_ref().and_then(|m| m.files.get(&key).copied());

        let chosen = match (b, l, r) {
            // Deleted on one side while unchanged on the other -> propagate delete.
            (Some(base_val), None, Some(rem_val)) if rem_val == base_val => None,
            (Some(base_val), Some(loc_val), None) if loc_val == base_val => None,
            (_, Some(loc_val), Some(rem_val)) => Some(LogicalFileTimes {
                created_at: loc_val.created_at.min(rem_val.created_at),
                modified_at: loc_val.modified_at.max(rem_val.modified_at),
            }),
            (_, Some(loc_val), None) => Some(loc_val),
            (_, None, Some(rem_val)) => Some(rem_val),
            (_, None, None) => None,
        };
        if let Some(times) = chosen {
            merged.insert(key, times);
        }
    }

    serde_json::to_vec_pretty(&ProjectFileMeta {
        version: SCHEMA_VERSION,
        files: merged,
    })
    .ok()
}

pub fn merge_folder_view_bytes(
    base: Option<&[u8]>,
    local: &[u8],
    remote: &[u8],
) -> Option<Vec<u8>> {
    let l: FolderViewConfig = serde_json::from_slice(local).ok()?;
    let r: FolderViewConfig = serde_json::from_slice(remote).ok()?;
    let b: Option<FolderViewConfig> = base.and_then(|bytes| serde_json::from_slice(bytes).ok());

    let local_wins_tie = match (l.updated_at.unwrap_or(0), r.updated_at.unwrap_or(0)) {
        (lt, rt) if lt != rt => lt > rt,
        _ => {
            serde_json::to_string(&l).unwrap_or_default()
                >= serde_json::to_string(&r).unwrap_or_default()
        }
    };

    let pick_opt = |b_val: Option<&String>,
                    l_val: &Option<String>,
                    r_val: &Option<String>|
     -> Option<String> {
        if let Some(base_ref) = b_val {
            let l_changed = l_val.as_ref() != Some(base_ref);
            let r_changed = r_val.as_ref() != Some(base_ref);
            if l_changed && !r_changed {
                return l_val.clone();
            }
            if r_changed && !l_changed {
                return r_val.clone();
            }
        }
        if local_wins_tie {
            l_val.clone().or_else(|| r_val.clone())
        } else {
            r_val.clone().or_else(|| l_val.clone())
        }
    };

    let sort_mode = pick_opt(
        b.as_ref().and_then(|x| x.sort_mode.as_ref()),
        &l.sort_mode,
        &r.sort_mode,
    );

    let show_hidden_files = match &b {
        Some(base_cfg) => {
            let l_changed = l.show_hidden_files != base_cfg.show_hidden_files;
            let r_changed = r.show_hidden_files != base_cfg.show_hidden_files;
            if l_changed && !r_changed {
                l.show_hidden_files
            } else if r_changed && !l_changed {
                r.show_hidden_files
            } else if local_wins_tie {
                l.show_hidden_files.or(r.show_hidden_files)
            } else {
                r.show_hidden_files.or(l.show_hidden_files)
            }
        }
        None => {
            if local_wins_tie {
                l.show_hidden_files.or(r.show_hidden_files)
            } else {
                r.show_hidden_files.or(l.show_hidden_files)
            }
        }
    };

    let (primary_order, secondary_order) = match &b {
        Some(base_cfg) => {
            let l_changed = l.order != base_cfg.order;
            let r_changed = r.order != base_cfg.order;
            if l_changed && !r_changed {
                (&l.order, &r.order)
            } else if r_changed && !l_changed {
                (&r.order, &l.order)
            } else if local_wins_tie {
                (&l.order, &r.order)
            } else {
                (&r.order, &l.order)
            }
        }
        None => {
            if local_wins_tie {
                (&l.order, &r.order)
            } else {
                (&r.order, &l.order)
            }
        }
    };
    let mut merged_order = primary_order.clone();
    for item in secondary_order {
        if !merged_order.contains(item) {
            merged_order.push(item.clone());
        }
    }

    let updated_at = match (l.updated_at, r.updated_at) {
        (Some(lt), Some(rt)) => Some(lt.max(rt)),
        (Some(lt), None) => Some(lt),
        (None, Some(rt)) => Some(rt),
        (None, None) => None,
    };

    serde_json::to_vec_pretty(&FolderViewConfig {
        version: SCHEMA_VERSION,
        sort_mode,
        show_hidden_files,
        order: normalize_order_list(merged_order),
        updated_at,
    })
    .ok()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn crdt_file_meta_merge_commutes_and_propagates_deletes() {
        let mut base = ProjectFileMeta::default();
        base.files.insert(
            "old.md".into(),
            LogicalFileTimes {
                created_at: 100,
                modified_at: 200,
            },
        );
        base.files.insert(
            "shared.md".into(),
            LogicalFileTimes {
                created_at: 150,
                modified_at: 250,
            },
        );

        let mut mac = base.clone();
        mac.files.remove("old.md"); // deleted on Mac
        mac.files.insert(
            "shared.md".into(),
            LogicalFileTimes {
                created_at: 150,
                modified_at: 900,
            },
        );
        mac.files.insert(
            "mac-only.md".into(),
            LogicalFileTimes {
                created_at: 500,
                modified_at: 600,
            },
        );

        let mut phone = base.clone();
        phone.files.insert(
            "shared.md".into(),
            LogicalFileTimes {
                created_at: 120,
                modified_at: 400,
            },
        );
        phone.files.insert(
            "phone-only.md".into(),
            LogicalFileTimes {
                created_at: 700,
                modified_at: 800,
            },
        );

        let b_bytes = serde_json::to_vec(&base).unwrap();
        let m_bytes = serde_json::to_vec(&mac).unwrap();
        let p_bytes = serde_json::to_vec(&phone).unwrap();

        let mp = merge_file_meta_bytes(Some(&b_bytes), &m_bytes, &p_bytes).unwrap();
        let pm = merge_file_meta_bytes(Some(&b_bytes), &p_bytes, &m_bytes).unwrap();
        assert_eq!(mp, pm, "CRDT merge must be commutative and byte-identical");

        let parsed: ProjectFileMeta = serde_json::from_slice(&mp).unwrap();
        assert!(!parsed.files.contains_key("old.md"));
        assert_eq!(
            parsed.files.get("shared.md"),
            Some(&LogicalFileTimes {
                created_at: 120,
                modified_at: 900
            })
        );
        assert!(parsed.files.contains_key("mac-only.md"));
        assert!(parsed.files.contains_key("phone-only.md"));
    }

    #[test]
    fn crdt_folder_view_merge_converges_without_base() {
        let mac = FolderViewConfig {
            version: 1,
            sort_mode: Some("mtime-desc".into()),
            show_hidden_files: Some(false),
            order: vec!["b.md".into(), "a.md".into()],
            updated_at: Some(2_000),
        };
        let phone = FolderViewConfig {
            version: 1,
            sort_mode: Some("numeric-asc".into()),
            show_hidden_files: Some(true),
            order: vec!["c.md".into()],
            updated_at: Some(1_000),
        };
        let m_bytes = serde_json::to_vec(&mac).unwrap();
        let p_bytes = serde_json::to_vec(&phone).unwrap();

        let mp = merge_folder_view_bytes(None, &m_bytes, &p_bytes).unwrap();
        let pm = merge_folder_view_bytes(None, &p_bytes, &m_bytes).unwrap();
        assert_eq!(mp, pm);

        let parsed: FolderViewConfig = serde_json::from_slice(&mp).unwrap();
        assert_eq!(parsed.sort_mode.as_deref(), Some("mtime-desc"));
        assert_eq!(parsed.order, vec!["b.md", "a.md", "c.md"]);
    }

    #[tokio::test]
    async fn seed_and_rename_preserve_logical_times_and_folder_rollup() {
        let dir = TempDir::new().unwrap();
        std::fs::create_dir_all(dir.path().join(".novelist")).unwrap();
        std::fs::create_dir_all(dir.path().join("大纲")).unwrap();
        std::fs::write(dir.path().join("大纲/总纲.md"), "# 总纲").unwrap();

        assert!(seed_missing_project_file_meta(dir.path()).await.unwrap());
        let before = read_file_meta(dir.path()).await;
        let orig = *before.files.get("大纲/总纲.md").unwrap();

        write_folder_view_locked(
            dir.path(),
            Some("custom".into()),
            None,
            Some(vec!["大纲/总纲.md".into()]),
        )
        .await
        .unwrap();

        let new_file = dir.path().join("大纲/终版总纲.md");
        std::fs::rename(dir.path().join("大纲/总纲.md"), &new_file).unwrap();
        migrate_renamed_tree(dir.path(), &dir.path().join("大纲/总纲.md"), &new_file).await;

        let after = read_file_meta(dir.path()).await;
        assert!(!after.files.contains_key("大纲/总纲.md"));
        assert_eq!(after.files.get("大纲/终版总纲.md"), Some(&orig));

        let (dir_mtime, dir_ctime) = resolve_entry_times(&after, "大纲", true, None, None);
        assert_eq!(dir_mtime, Some(orig.modified_at));
        assert_eq!(dir_ctime, Some(orig.created_at));

        let view = read_folder_view(dir.path()).await.unwrap();
        assert_eq!(view.order, vec!["大纲/终版总纲.md"]);
    }

    #[test]
    fn crdt_project_toml_merge_commutes_and_merges_outline_order_and_portable_dirs() {
        let base = br#"
[project]
name = "Book"
type = "novel"
version = "0.1.0"

[outline]
order = ["ch1.md", "ch2.md"]

[writing]
daily_goal = 2000
auto_save_minutes = 5

[new_file]
template = "Ch-{N}"
"#;
        let mac = br#"
[project]
name = "Book"
type = "novel"
version = "0.1.0"

[outline]
order = ["ch2.md", "ch3.md"]

[writing]
daily_goal = 3000
auto_save_minutes = 5

[new_file]
template = "Ch-{N}"
last_used_dir = "/Users/mac/Novelist/Book/chapters"
"#;
        let phone = br#"
[project]
name = "Book"
type = "novel"
version = "0.1.0"

[outline]
order = ["ch1.md", "ch2.md", "ch4.md"]

[writing]
daily_goal = 2000
auto_save_minutes = 5

[new_file]
template = "Scene-{N}"
last_used_dir = "chapters"
"#;
        let ab = merge_project_toml_bytes(Some(base), mac, phone).unwrap();
        let ba = merge_project_toml_bytes(Some(base), phone, mac).unwrap();
        assert_eq!(ab, ba, "TOML 3-way CRDT merge must commute");

        let parsed: ProjectConfig = toml::from_str(std::str::from_utf8(&ab).unwrap()).unwrap();
        assert_eq!(parsed.writing.daily_goal, 3000);
        assert_eq!(parsed.new_file.template.as_deref(), Some("Scene-{N}"));
        assert_eq!(parsed.new_file.last_used_dir.as_deref(), Some("chapters"));
        assert!(!parsed.outline.order.contains(&"ch1.md".to_owned()));
        assert!(parsed.outline.order.contains(&"ch2.md".to_owned()));
        assert!(parsed.outline.order.contains(&"ch3.md".to_owned()));
        assert!(parsed.outline.order.contains(&"ch4.md".to_owned()));
    }

    #[tokio::test]
    async fn record_file_modified_throttles_within_ten_seconds() {
        let dir = TempDir::new().unwrap();
        std::fs::create_dir_all(dir.path().join(".novelist")).unwrap();
        let chapter = dir.path().join("ch1.md");
        std::fs::write(&chapter, "# Ch1").unwrap();

        let recent_ts = now_epoch_ms() - 2_000;
        let mut initial = ProjectFileMeta::default();
        initial.files.insert(
            "ch1.md".into(),
            LogicalFileTimes {
                created_at: recent_ts - 10_000,
                modified_at: recent_ts,
            },
        );
        std::fs::write(
            dir.path().join(FILE_META_SIDECAR_REL),
            serde_json::to_vec_pretty(&initial).unwrap(),
        )
        .unwrap();

        record_file_created_or_modified(&chapter, false).await;
        let after_throttled = read_file_meta(dir.path()).await;
        assert_eq!(after_throttled.files["ch1.md"].modified_at, recent_ts);

        let stale_ts = now_epoch_ms() - 15_000;
        initial.files.get_mut("ch1.md").unwrap().modified_at = stale_ts;
        std::fs::write(
            dir.path().join(FILE_META_SIDECAR_REL),
            serde_json::to_vec_pretty(&initial).unwrap(),
        )
        .unwrap();

        record_file_created_or_modified(&chapter, false).await;
        let after_stale = read_file_meta(dir.path()).await;
        assert!(after_stale.files["ch1.md"].modified_at > stale_ts);
    }
}
