use crate::services::cloud;
use crate::services::project_files::is_project_content_path;
use crate::services::webdav::{self, WebDavAuth};
use crate::AppError;
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::ambient_authority;
use cap_std::fs::Dir;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use specta::Type;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex, Weak};
use std::time::SystemTime;

#[derive(Serialize, Deserialize, Clone, Type, Debug)]
pub struct SyncConfig {
    pub enabled: bool,
    pub webdav_url: String,
    /// Relative application folder; old records without it use the endpoint root.
    #[serde(default)]
    pub remote_directory: String,
    pub username: String,
    pub password: String,
    pub interval_minutes: u32,
    /// Explicitly leave an unidentifiable legacy `novelist/{name}` tree untouched.
    #[serde(default)]
    pub legacy_remote_acknowledged: bool,
    /// Credentials come from this device's cloud account (`services::cloud`).
    /// `webdav_url`/`username` then name the account the project was linked
    /// to, and `password` stays empty.
    #[serde(default)]
    pub cloud_account: bool,
}

impl Default for SyncConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            webdav_url: String::new(),
            remote_directory: webdav::DEFAULT_REMOTE_DIRECTORY.into(),
            username: String::new(),
            password: String::new(),
            interval_minutes: 30,
            legacy_remote_acknowledged: false,
            cloud_account: false,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Type, Debug)]
pub struct SyncStatus {
    pub last_sync: Option<String>,
    /// Files whose new content or deletion was propagated to the remote.
    pub files_uploaded: u32,
    /// Files whose new content or deletion was propagated to this project.
    pub files_downloaded: u32,
    pub errors: Vec<String>,
    pub in_progress: bool,
    /// Set when another device already moved this project's legacy
    /// `novelist/{name}` tree into `novelist-sync/{id}`. Joining that namespace
    /// requires an explicit `adopt_sync_identity` call with this ID.
    pub adoptable_project_id: Option<String>,
    /// Files both sides changed since their last common version. Both copies
    /// were left untouched; each needs `resolve_conflict`.
    pub conflicts: Vec<String>,
}

/// Per-file common content established only by a successful transfer or equality.
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct SyncState {
    /// Once set, losing the encryption policy must never downgrade this project
    /// in `encryption_required_for`.
    #[serde(default)]
    pub encryption_required: bool,
    /// Scope (`encryption_scope`: folder URL and user) that synced encrypted.
    #[serde(default)]
    pub encryption_required_for: Option<String>,
    pub last_sync_iso: Option<String>,
    /// Map of relative path -> last known modification time (as seconds since epoch)
    pub file_mod_times: HashMap<String, u64>,
    /// Legacy timestamps are retained, but cannot safely resolve two-sided edits.
    #[serde(default)]
    pub common_hashes: HashMap<String, String>,
    /// Strong remote ETag received together with each common version. A listing
    /// that still reports it proves the remote bytes equal the baseline.
    #[serde(default)]
    pub remote_etags: HashMap<String, String>,
    /// Baselines are meaningful only for this project identity and remote account.
    #[serde(default)]
    pub remote_binding: Option<String>,
}

pub(crate) const LOCAL_IDENTITY_PATH: &str = ".novelist/sync-identity.json";
const IDENTITY_FILE: &str = "sync-identity.json";
pub(crate) const MAX_IDENTITY_BYTES: usize = 1024;
/// Remote collection holding one `{project_id}` namespace per project.
pub(crate) const REMOTE_ROOT: &str = "novelist-sync";
/// Identity cards naming the namespace that continues a legacy
/// `novelist/{name}` tree. Created with `If-None-Match: *`, so exactly one
/// device decides; every other copy must explicitly adopt that identity.
const LEGACY_CLAIMS_DIR: &str = "novelist-sync/legacy-claims";

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
struct SyncIdentity {
    schema_version: u32,
    project_id: String,
}

/// Project IDs are exactly 64 lowercase hexadecimal characters.
pub(crate) fn is_project_id(value: &str) -> bool {
    value.len() == 64
        && value
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

fn parse_identity(bytes: &[u8]) -> Result<SyncIdentity, AppError> {
    if bytes.len() > MAX_IDENTITY_BYTES {
        return Err(AppError::InvalidInput(
            "Sync project identity exceeds its size limit".into(),
        ));
    }
    let identity: SyncIdentity = serde_json::from_slice(bytes).map_err(|_| {
        AppError::InvalidInput("Invalid sync project identity; restore the project's original .novelist/sync-identity.json instead of replacing its ID".into())
    })?;
    if identity.schema_version != 1 || !is_project_id(&identity.project_id) {
        return Err(AppError::InvalidInput(
            "Invalid or unsupported sync project identity".into(),
        ));
    }
    Ok(identity)
}

/// The project ID a remote identity card names.
pub(crate) fn parse_project_id(bytes: &[u8]) -> Result<String, AppError> {
    parse_identity(bytes).map(|identity| identity.project_id)
}

/// The ID in a local project's identity card, if it has one.
pub(crate) fn local_project_id(project: &Path) -> Result<Option<String>, AppError> {
    let root = Dir::open_ambient_dir(project, ambient_authority())?;
    Ok(read_local_identity(&root)?.map(|(identity, _)| identity.project_id))
}

/// The project's sync ID, creating its identity card if it has none yet (an
/// existing card is never replaced). The same ID the first sync would publish.
pub(crate) fn ensure_project_identity(project: &Path) -> Result<String, AppError> {
    let root = Dir::open_ambient_dir(project, ambient_authority())?;
    Ok(project_identity(&root)?.0.project_id)
}

/// Give a new, still empty project copy an existing identity. An existing card
/// is never replaced: a project that already has another ID is rejected.
pub(crate) fn write_project_identity(project: &Path, project_id: &str) -> Result<(), AppError> {
    if !is_project_id(project_id) {
        return Err(AppError::InvalidInput(
            "Invalid or unsupported sync project identity".into(),
        ));
    }
    let identity = SyncIdentity {
        schema_version: 1,
        project_id: project_id.to_owned(),
    };
    let root = Dir::open_ambient_dir(project, ambient_authority())?;
    let parent = webdav::confined_parent(&root, Path::new(LOCAL_IDENTITY_PATH), true)?;
    publish_identity(&parent, &serde_json::to_vec_pretty(&identity)?, false)?;
    match read_local_identity(&root)? {
        Some((stored, _)) if stored == identity => Ok(()),
        _ => Err(AppError::Custom(
            "This folder already has a different sync identity; it was not changed".into(),
        )),
    }
}

fn read_local_identity(root: &Dir) -> Result<Option<(SyncIdentity, Vec<u8>)>, AppError> {
    let parent = match webdav::confined_parent(root, Path::new(LOCAL_IDENTITY_PATH), false) {
        Ok(parent) => parent,
        Err(AppError::Io(error)) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(None)
        }
        Err(error) => return Err(error),
    };
    let mut options = cap_std::fs::OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    let file = match parent.open_with(IDENTITY_FILE, &options) {
        Ok(file) => file,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(error) => return Err(error.into()),
    };
    if !file.metadata()?.is_file() {
        return Err(AppError::InvalidInput(
            "Sync project identity is not a regular file".into(),
        ));
    }
    let mut bytes = Vec::new();
    file.take((MAX_IDENTITY_BYTES + 1) as u64)
        .read_to_end(&mut bytes)?;
    Ok(Some((parse_identity(&bytes)?, bytes)))
}

fn project_identity(root: &Dir) -> Result<(SyncIdentity, Vec<u8>), AppError> {
    if let Some(identity) = read_local_identity(root)? {
        return Ok(identity);
    }
    // tempfile already supplies OS-seeded random names. Hash only that random
    // name, never an absolute project path, so moving/copying the sidecar keeps ID.
    let entropy = tempfile::Builder::new().rand_bytes(32).tempfile()?;
    let identity = SyncIdentity {
        schema_version: 1,
        project_id: hash(entropy.path().file_name().unwrap().as_encoded_bytes()),
    };
    let parent = webdav::confined_parent(root, Path::new(LOCAL_IDENTITY_PATH), true)?;
    publish_identity(&parent, &serde_json::to_vec_pretty(&identity)?, false)?;
    read_local_identity(root)?.ok_or_else(|| {
        AppError::Custom("Sync project identity disappeared while being created".into())
    })
}

static TEMP_COUNTER: AtomicU64 = AtomicU64::new(0);

/// Stage the complete card, fsync it, then publish it in one step, so a crash
/// leaves at most an ignored temporary file, never a partial identity. Creation
/// never replaces an existing card: the hard link fails with `AlreadyExists`.
/// Only an explicit adoption (`replace`) swaps the card, by atomic rename.
fn publish_identity(parent: &Dir, bytes: &[u8], replace: bool) -> Result<(), AppError> {
    let counter = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let temp = format!(".sync-identity-{}-{counter}.tmp", std::process::id());
    let mut options = cap_std::fs::OpenOptions::new();
    options
        .write(true)
        .create_new(true)
        .follow(FollowSymlinks::No);
    let staged = (|| -> Result<(), AppError> {
        let mut file = parent.open_with(&temp, &options)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        Ok(())
    })();
    let result = staged.and_then(|()| {
        if replace {
            return Ok(parent.rename(&temp, parent, IDENTITY_FILE)?);
        }
        match parent.hard_link(&temp, parent, IDENTITY_FILE) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => Ok(()),
            // Filesystems without hard links (FAT/exFAT): rename only while no
            // card exists. Syncs of one project are serialized in-process.
            Err(_) => match parent.symlink_metadata(IDENTITY_FILE) {
                Ok(_) => Ok(()),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    Ok(parent.rename(&temp, parent, IDENTITY_FILE)?)
                }
                Err(error) => Err(error.into()),
            },
        }
    });
    // Already gone after a rename; removes the staged copy otherwise.
    let _ = parent.remove_file(&temp);
    result
}

/// Get the sync data directory for a project: ~/.novelist/sync/{key-hash}/,
/// keyed by the project storage key (path on desktop, library-relative path
/// on mobile, so iOS app-container relocation keeps config and baselines).
pub(crate) fn sync_dir_for_project(project_dir: &str) -> Result<PathBuf, AppError> {
    let key = crate::services::portable::project_storage_key(project_dir);
    let hash = blake3::hash(key.as_bytes()).to_hex();
    let dir = data_root().join("sync").join(&hash[..16]);
    Ok(dir)
}

pub(crate) fn data_root() -> PathBuf {
    // `NOVELIST_SYNC_DATA_DIR` is a test seam (used by unit tests that need
    // per-test isolation and can't rely on `portable::init()` having run).
    // Production code goes through `portable::novelist_home`.
    #[cfg(test)]
    {
        if let Ok(p) = std::env::var("NOVELIST_SYNC_DATA_DIR") {
            if !p.is_empty() {
                return PathBuf::from(p);
            }
        }
    }
    crate::services::portable::novelist_home().to_path_buf()
}

/// Read sync config from disk
pub fn read_sync_config(project_dir: &str) -> Result<SyncConfig, AppError> {
    let dir = sync_dir_for_project(project_dir)?;
    let path = dir.join("config.json");
    if !path.exists() {
        return Ok(SyncConfig::default());
    }
    let data = std::fs::read_to_string(&path)?;
    let mut config: SyncConfig = serde_json::from_str(&data)?;
    let directory = webdav::normalize_remote_directory(&config.remote_directory)?;
    if directory != config.remote_directory {
        config.remote_directory = directory.to_owned();
    }
    Ok(config)
}

/// The WebDAV folder and account an encryption requirement applies to.
fn encryption_scope(config: &SyncConfig) -> Result<String, AppError> {
    let endpoint = webdav::application_url(&config.webdav_url, &config.remote_directory)?;
    Ok(format!("{endpoint}\n{}", config.username))
}

/// The sync config for a transfer. A project that once synced encrypted to
/// this folder and account never falls back to plaintext there: a missing
/// policy stops every transfer. Settings, disabling and unlinking read the
/// config with `read_sync_config`, so such a project can still be changed,
/// turned off, or pointed elsewhere.
pub(crate) fn read_transfer_config(project_dir: &str) -> Result<SyncConfig, AppError> {
    let config = read_sync_config(project_dir)?;
    if !config.enabled {
        return Ok(config);
    }
    let state = read_sync_state(project_dir)?;
    // A requirement recorded before scopes were kept applies to any scope.
    let applies = state.encryption_required
        && state
            .encryption_required_for
            .as_deref()
            .is_none_or(|scope| encryption_scope(&config).is_ok_and(|current| current == scope));
    if applies {
        let endpoint = webdav::application_url(&config.webdav_url, &config.remote_directory)?;
        if crate::services::project_encryption::binding_id(&endpoint, &config.username)?.is_none() {
            return Err(AppError::Custom("This project requires end-to-end encryption; restore its encryption key and policy before syncing".into()));
        }
    }
    Ok(config)
}

/// Save sync config to disk
pub fn save_sync_config_to_disk(project_dir: &str, config: &SyncConfig) -> Result<(), AppError> {
    let directory = webdav::normalize_remote_directory(&config.remote_directory)?;
    let mut normalized;
    let config = if directory != config.remote_directory {
        normalized = config.clone();
        normalized.remote_directory = directory.to_owned();
        &normalized
    } else {
        config
    };
    if !config.webdav_url.is_empty() {
        webdav::remote_url(&config.webdav_url, "")?;
    }
    let dir = sync_dir_for_project(project_dir)?;
    std::fs::create_dir_all(&dir)?;
    let path = dir.join("config.json");
    let data = serde_json::to_string_pretty(config)?;
    atomic_write_state(&path, data.as_bytes())?;
    Ok(())
}

/// Read sync state from disk
fn read_sync_state(project_dir: &str) -> Result<SyncState, AppError> {
    let dir = sync_dir_for_project(project_dir)?;
    let path = dir.join("sync-state.json");
    if !path.exists() {
        return Ok(SyncState::default());
    }
    let data = std::fs::read_to_string(&path)?;
    let state: SyncState = serde_json::from_str(&data)?;
    Ok(state)
}

/// Write sync state to disk
fn write_sync_state(project_dir: &str, state: &SyncState) -> Result<(), AppError> {
    let dir = sync_dir_for_project(project_dir)?;
    std::fs::create_dir_all(&dir)?;
    let path = dir.join("sync-state.json");
    let data = serde_json::to_string_pretty(state)?;
    atomic_write_state(&path, data.as_bytes())?;
    Ok(())
}

/// Last completed sync of a project, if any.
pub(crate) fn last_sync(project_dir: &str) -> Result<Option<String>, AppError> {
    Ok(read_sync_state(project_dir)?.last_sync_iso)
}

fn ignore_missing(result: std::io::Result<()>) -> Result<(), AppError> {
    match result {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => Err(error.into()),
        _ => Ok(()),
    }
}

/// A folder's app-data sync directory (config, baselines, recovery copies),
/// resolved while the folder still exists under that name: its storage key
/// may depend on resolving the path, which fails once the folder is renamed.
pub(crate) struct SyncData(PathBuf);

impl SyncData {
    pub(crate) fn of(project_dir: &str) -> Result<Self, AppError> {
        Ok(Self(sync_dir_for_project(project_dir)?))
    }

    /// Move the config and baselines to the key of `to_project`, replacing
    /// whatever an earlier folder at that path left behind. Both exist after
    /// a completed sync; a missing one is an error, never a silently unlinked
    /// project.
    pub(crate) fn relocate(self, to_project: &str) -> Result<(), AppError> {
        let to = sync_dir_for_project(to_project)?;
        if self.0 == to {
            return Ok(());
        }
        std::fs::create_dir_all(&to)?;
        for name in ["config.json", "sync-state.json"] {
            std::fs::rename(self.0.join(name), to.join(name))?;
        }
        // Merge bases are an optimization: losing them only disables merging.
        let bases = to.join(MERGE_BASES_DIR);
        let _ = std::fs::remove_dir_all(&bases);
        let _ = std::fs::rename(self.0.join(MERGE_BASES_DIR), &bases);
        self.discard()
    }

    /// Forget the sync data of a folder that never became a project.
    pub(crate) fn discard(self) -> Result<(), AppError> {
        ignore_missing(std::fs::remove_dir_all(&self.0))
    }
}

/// Apply `edit` to every stored project sync config; a config is rewritten
/// (atomically) only when `edit` reports a change. Returns how many changed.
fn rewrite_sync_configs(mut edit: impl FnMut(&mut SyncConfig) -> bool) -> Result<u32, AppError> {
    let entries = match std::fs::read_dir(data_root().join("sync")) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(0),
        Err(error) => return Err(error.into()),
    };
    let mut changed = 0;
    for entry in entries {
        let path = entry?.path().join("config.json");
        let Ok(data) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(mut config) = serde_json::from_str::<SyncConfig>(&data) else {
            continue;
        };
        if edit(&mut config) {
            atomic_write_state(&path, serde_json::to_string_pretty(&config)?.as_bytes())?;
            changed += 1;
        }
    }
    Ok(changed)
}

/// Turn sync off for every project linked to the cloud account. Their files,
/// baselines and remote copies stay; returns how many were unlinked.
pub(crate) fn unlink_cloud_projects() -> Result<u32, AppError> {
    rewrite_sync_configs(|config| {
        if !config.cloud_account {
            return false;
        }
        config.cloud_account = false;
        config.enabled = false;
        config.password.clear();
        true
    })
}

/// Pause only this connection's projects. Keep the cloud link, identities,
/// baseline hashes and files so reconnecting continues the same history.
pub(crate) fn pause_cloud_projects(
    endpoint: &str,
    username: &str,
    remote_directory: &str,
) -> Result<u32, AppError> {
    rewrite_sync_configs(|config| {
        if !config.cloud_account
            || config.webdav_url != endpoint
            || config.username != username
            || config.remote_directory != remote_directory
            || !config.enabled
        {
            return false;
        }
        config.enabled = false;
        true
    })
}

/// Move per-project WebDAV passwords out of plaintext configs when an account
/// connects. Projects using exactly that endpoint and user become linked to
/// it (the baseline binding, which covers URL, user and project ID, is
/// unchanged). With `strip_others` (mobile, where no plaintext password may
/// remain), every other stored password is removed and that project's sync
/// turned off until it is linked.
pub(crate) fn adopt_inline_credentials(
    endpoint: &str,
    username: &str,
    remote_directory: &str,
    strip_others: bool,
) -> Result<u32, AppError> {
    rewrite_sync_configs(|config| {
        if config.cloud_account {
            return false;
        }
        if config.webdav_url == endpoint
            && config.username == username
            && config.remote_directory == remote_directory
        {
            config.cloud_account = true;
            config.password.clear();
            return true;
        }
        if strip_others && !config.password.is_empty() {
            config.password.clear();
            config.enabled = false;
            return true;
        }
        false
    })
}

pub(crate) fn atomic_write_state(path: &Path, bytes: &[u8]) -> Result<(), AppError> {
    let parent = path
        .parent()
        .ok_or_else(|| AppError::InvalidInput("Missing sync state parent".into()))?;
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    temp.write_all(bytes)?;
    temp.as_file().sync_all()?;
    temp.persist(path)
        .map_err(|error| AppError::Io(error.error))?;
    Ok(())
}

fn content_directory(relative: &str) -> bool {
    relative == ".novelist"
        || relative.strip_prefix(".novelist/").is_some_and(|rest| {
            matches!(
                rest.split('/').next(),
                Some(
                    "ai" | "chats"
                        | "drafts"
                        | "naming"
                        | "publish"
                        | "publish-assets"
                        | "templates"
                        | "images"
                )
            ) && rest.split('/').all(|part| !part.starts_with('.'))
        })
        || relative.split('/').all(|part| !part.starts_with('.'))
}

/// Returns the syncable files plus content entries skipped because their names
/// cannot be represented remotely (non-UTF-8, control characters).
fn collect_local_files(root: &Dir) -> Result<(BTreeSet<String>, Vec<String>), AppError> {
    fn walk(
        dir: &Dir,
        prefix: &str,
        files: &mut BTreeSet<String>,
        skipped: &mut Vec<String>,
    ) -> Result<(), AppError> {
        for entry in dir.entries()? {
            let entry = entry?;
            let file_name = entry.file_name();
            let display = file_name.to_string_lossy();
            let relative = if prefix.is_empty() {
                display.into_owned()
            } else {
                format!("{prefix}/{display}")
            };
            let kind = entry.file_type()?;
            let content = if kind.is_dir() {
                content_directory(&relative)
            } else if kind.is_file() {
                is_project_content_path(Path::new(&relative))
            } else {
                kind.is_symlink()
                    && (is_project_content_path(Path::new(&relative))
                        || content_directory(&relative))
            };
            // Filter first: non-content names such as macOS `Icon\r` never matter.
            if !content {
                continue;
            }
            let Some(name) = file_name.to_str() else {
                skipped.push(relative);
                continue;
            };
            if webdav::validate_remote_path(&relative).is_err() {
                skipped.push(relative);
                continue;
            }
            if kind.is_symlink() {
                return Err(AppError::PathNotAllowed(format!(
                    "Project sync does not follow symlinks: {relative}"
                )));
            }
            if kind.is_dir() {
                walk(&dir.open_dir_nofollow(name)?, &relative, files, skipped)?;
            } else {
                files.insert(relative);
            }
        }
        Ok(())
    }
    let mut files = BTreeSet::new();
    let mut skipped = Vec::new();
    walk(root, "", &mut files, &mut skipped)?;
    Ok((files, skipped))
}

/// Folder listings requested at once during discovery. Kept low: consumer
/// WebDAV hosts (TeraCloud/InfiniCLOUD) throttle bursts of parallel PROPFINDs
/// by stalling them, and one stalled listing fails the whole discovery.
const DISCOVERY_CONCURRENCY: usize = 4;

/// Remote content files with the strong ETag each listing entry reported.
async fn collect_remote_files(
    client: &Client,
    base_url: &str,
    remote_base: &str,
    auth: &WebDavAuth,
) -> Result<BTreeMap<String, Option<String>>, AppError> {
    let mut files = BTreeMap::new();
    let mut pending = vec![String::new()];
    let mut visited = HashSet::new();
    while !pending.is_empty() {
        let mut batch = Vec::new();
        while batch.len() < DISCOVERY_CONCURRENCY {
            let Some(prefix) = pending.pop() else {
                break;
            };
            if visited.insert(prefix.clone()) {
                batch.push(prefix);
            }
        }
        let results = futures_util::future::join_all(batch.into_iter().map(|prefix| async move {
            let remote = if prefix.is_empty() {
                remote_base.to_owned()
            } else {
                format!("{remote_base}/{prefix}")
            };
            let collection = webdav::remote_url(base_url, &remote)?;
            let entries = webdav::list_remote(client, base_url, &remote, auth).await?;
            Ok::<_, AppError>((prefix, collection, entries))
        }))
        .await;
        for result in results {
            let (prefix, collection, entries) = result?;
            for entry in entries {
                let child = webdav::relative_href(&collection, &entry.href)?;
                if child.is_empty() {
                    continue;
                }
                // Depth:1 responses may only describe this collection's children.
                if child.contains('/') {
                    return Err(AppError::InvalidInput(
                        "WebDAV listing escaped requested depth".into(),
                    ));
                }
                let relative = if prefix.is_empty() {
                    child
                } else {
                    format!("{prefix}/{child}")
                };
                if entry.is_collection && content_directory(&relative) {
                    pending.push(relative);
                } else if !entry.is_collection && is_project_content_path(Path::new(&relative)) {
                    files.insert(relative, entry.etag);
                }
            }
        }
    }
    Ok(files)
}

/// Foreground editor reconciliation takes priority over a full scan without
/// ever discarding it. Every write still happens under the one project lock:
/// a full scan lists the remote without that lock, and between files it
/// checkpoints its baselines, lets a waiting editor request run, then
/// re-reads the state and resumes where it stopped.
#[derive(Default)]
struct EditorPriority {
    /// Editor requests waiting for (or holding) the project lock.
    pending: std::sync::atomic::AtomicUsize,
    wake: tokio::sync::Notify,
    journal: Mutex<MutationJournal>,
}

/// Which files had their content changed (on either side) while a remote
/// listing of the project was outstanding. Strong ETags name byte versions,
/// not mutation generations: a file deleted and re-created with identical
/// bytes may get the same ETag back, so equal baselines cannot prove that a
/// listing taken in between is still current. This journal can.
///
/// Every entry is written under the project lock. It lives only in memory,
/// only while at least one `ListingWatch` exists, and only for the paths
/// actually mutated meanwhile.
#[derive(Default)]
struct MutationJournal {
    generation: u64,
    /// Path -> generation of its latest recorded mutation.
    mutated: HashMap<String, u64>,
    /// Snapshot generation -> number of live watches taken at it.
    watches: BTreeMap<u64, usize>,
}
static EDITOR_PRIORITIES: LazyLock<Mutex<HashMap<PathBuf, Weak<EditorPriority>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));
fn editor_priority(project: &Path) -> Arc<EditorPriority> {
    let mut map = EDITOR_PRIORITIES
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    map.retain(|_, value| value.strong_count() > 0);
    if let Some(value) = map.get(project).and_then(Weak::upgrade) {
        return value;
    }
    let value = Arc::new(EditorPriority::default());
    map.insert(project.to_owned(), Arc::downgrade(&value));
    value
}
impl EditorPriority {
    fn waiting(&self) -> bool {
        self.pending.load(Ordering::SeqCst) > 0
    }

    /// Resolves once an editor request is waiting for the project lock.
    async fn requested(&self) {
        loop {
            let wake = self.wake.notified();
            tokio::pin!(wake);
            wake.as_mut().enable();
            if self.waiting() {
                return;
            }
            wake.await;
        }
    }

    fn journal(&self) -> std::sync::MutexGuard<'_, MutationJournal> {
        self.journal
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Record that `relative` may have changed locally or remotely. Call it
    /// while holding the project lock, for every transfer that wrote or may
    /// have written (including failed ones). Without a live listing there is
    /// nobody to warn, so nothing is kept.
    fn record_mutation(&self, relative: &str) {
        let mut journal = self.journal();
        if journal.watches.is_empty() {
            return;
        }
        journal.generation += 1;
        let generation = journal.generation;
        journal.mutated.insert(relative.to_owned(), generation);
    }
}

/// Held by a full scan from just before its remote listing (taken while
/// holding the project lock) until the scan ends.
struct ListingWatch {
    priority: Arc<EditorPriority>,
    since: u64,
}

impl ListingWatch {
    fn begin(priority: &Arc<EditorPriority>) -> Self {
        let mut journal = priority.journal();
        let since = journal.generation;
        *journal.watches.entry(since).or_default() += 1;
        drop(journal);
        Self {
            priority: priority.clone(),
            since,
        }
    }

    /// `relative` was mutated after the listing began, so its listing entry
    /// (or absence) may be stale even if its baseline looks unchanged.
    fn mutated(&self, relative: &str) -> bool {
        self.priority
            .journal()
            .mutated
            .get(relative)
            .is_some_and(|generation| *generation > self.since)
    }
}

impl Drop for ListingWatch {
    fn drop(&mut self) {
        let mut journal = self.priority.journal();
        if let Some(count) = journal.watches.get_mut(&self.since) {
            *count -= 1;
            if *count == 0 {
                journal.watches.remove(&self.since);
            }
        }
        // Keep only what a remaining (older or newer) watch can still ask for.
        match journal.watches.keys().next().copied() {
            None => journal.mutated.clear(),
            Some(oldest) => journal.mutated.retain(|_, generation| *generation > oldest),
        }
    }
}

/// Whether a reconciliation may have changed the file on either side. Errors
/// count: a failed request may still have been committed by the server.
fn may_have_mutated(result: &Result<(Transfer, Option<Common>), AppError>) -> bool {
    !matches!(result, Ok((Transfer::Unchanged | Transfer::Conflict, _)))
}

struct EditorRequest(Arc<EditorPriority>);
impl EditorRequest {
    fn new(priority: Arc<EditorPriority>) -> Self {
        priority.pending.fetch_add(1, Ordering::SeqCst);
        priority.wake.notify_waiters();
        Self(priority)
    }
}
impl Drop for EditorRequest {
    fn drop(&mut self) {
        self.0.pending.fetch_sub(1, Ordering::SeqCst);
    }
}

/// The project lock held on behalf of an editor request. Fields drop in
/// declaration order: the request stops counting as pending *before* the
/// lock is released, so the full scan that acquires it next never sees a
/// stale request and yields for nothing.
struct EditorLock {
    request: EditorRequest,
    _guard: tokio::sync::OwnedMutexGuard<()>,
}

impl EditorLock {
    fn record_mutation(&self, relative: &str) {
        self.request.0.record_mutation(relative);
    }
}

async fn editor_lock(project: &Path) -> Result<EditorLock, AppError> {
    let request = EditorRequest::new(editor_priority(project));
    let guard = sync_guard(project).await?;
    Ok(EditorLock {
        request,
        _guard: guard,
    })
}

static SYNC_LOCKS: LazyLock<Mutex<HashMap<PathBuf, Weak<tokio::sync::Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

async fn sync_guard(project: &Path) -> Result<tokio::sync::OwnedMutexGuard<()>, AppError> {
    let mutex = {
        let mut locks = SYNC_LOCKS
            .lock()
            .map_err(|_| AppError::Custom("Sync lock poisoned".into()))?;
        locks.retain(|_, lock| lock.strong_count() > 0);
        if let Some(lock) = locks.get(project).and_then(Weak::upgrade) {
            lock
        } else {
            let lock = Arc::new(tokio::sync::Mutex::new(()));
            locks.insert(project.to_path_buf(), Arc::downgrade(&lock));
            lock
        }
    };
    Ok(mutex.lock_owned().await)
}

fn hash(bytes: &[u8]) -> String {
    blake3::hash(bytes).to_hex().to_string()
}

fn optional_local(root: &Dir, relative: &str) -> Result<Option<Vec<u8>>, AppError> {
    match webdav::read_confined(root, Path::new(relative)) {
        Ok(bytes) => Ok(Some(bytes)),
        Err(AppError::Io(error)) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

const LOCAL_FILE_CHANGED_MESSAGE: &str = "Local file changed while syncing";

fn is_local_file_changed(error: &AppError) -> bool {
    matches!(error, AppError::Custom(message) if message == LOCAL_FILE_CHANGED_MESSAGE)
}

fn is_host_transport_error(error: &AppError) -> bool {
    match error {
        AppError::Custom(msg) => {
            msg.contains("operation timed out")
                || msg.contains("client error (Connect)")
                || msg.contains("dns error")
                || msg.contains("Connection refused")
                || msg.contains("Network is unreachable")
                || msg.contains("No route to host")
                || msg.contains("WebDAV PROPFIND failed:")
                || msg.contains("WebDAV GET failed:")
                || msg.contains("WebDAV PUT failed:")
                || msg.contains("WebDAV MKCOL failed:")
                || msg.contains("WebDAV DELETE failed:")
                || msg.contains("WebDAV PROPFIND body failed:")
                || msg.contains("WebDAV GET body failed:")
        }
        _ => false,
    }
}

fn assert_local_unchanged(
    root: &Dir,
    relative: &str,
    expected: Option<&str>,
) -> Result<(), AppError> {
    let actual = optional_local(root, relative)?.as_deref().map(hash);
    if actual.as_deref() != expected {
        let message = if relative == LOCAL_IDENTITY_PATH {
            "Sync project identity changed during sync"
        } else {
            LOCAL_FILE_CHANGED_MESSAGE
        };
        return Err(AppError::Custom(message.into()));
    }
    Ok(())
}

fn file_name_of(relative: &str) -> Result<&str, AppError> {
    Path::new(relative)
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| AppError::InvalidInput("Invalid sync filename".into()))
}

/// Stage and compare before the atomic rename, using a pinned parent capability.
fn commit_download(
    root: &Dir,
    relative: &str,
    bytes: &[u8],
    expected: Option<&str>,
) -> Result<(), AppError> {
    let parent = webdav::confined_parent(root, Path::new(relative), true)?;
    let name = file_name_of(relative)?;
    let counter = TEMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let temp = format!(".novelist-sync-{}-{counter}.tmp", std::process::id());
    let mut options = cap_std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    let mut file = parent.open_with(&temp, &options)?;
    let result = (|| -> Result<(), AppError> {
        file.write_all(bytes)?;
        file.sync_all()?;
        assert_local_unchanged(root, relative, expected)?;
        // Also compare through the pinned parent if its ambient path moved.
        assert_local_unchanged(&parent, name, expected)?;
        parent.rename(&temp, &parent, name)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = parent.remove_file(&temp);
    }
    result
}

/// Apply a deletion made on the other device. A recoverable copy goes to the
/// app-data `deleted/` folder first; the file is removed only while its bytes
/// still equal the common version that the remote deletion observed.
fn retire_local(
    root: &Dir,
    relative: &str,
    bytes: &[u8],
    expected: &str,
    deleted_dir: &Path,
) -> Result<(), AppError> {
    let copy = deleted_dir.join(relative);
    std::fs::create_dir_all(
        copy.parent()
            .ok_or_else(|| AppError::InvalidInput("Invalid sync filename".into()))?,
    )?;
    atomic_write_state(&copy, bytes)?;
    let parent = webdav::confined_parent(root, Path::new(relative), false)?;
    let name = file_name_of(relative)?;
    assert_local_unchanged(root, relative, Some(expected))?;
    assert_local_unchanged(&parent, name, Some(expected))?;
    parent.remove_file(name)?;
    Ok(())
}

/// iCloud Drive replaces an evicted file with `.<name>.icloud`. That file was
/// not deleted, so its absence must not propagate as a deletion.
fn evicted_by_icloud(root: &Dir, relative: &str) -> Result<bool, AppError> {
    let name = file_name_of(relative)?;
    let parent = match webdav::confined_parent(root, Path::new(relative), false) {
        Ok(parent) => parent,
        Err(AppError::Io(error)) if error.kind() == std::io::ErrorKind::NotFound => {
            return Ok(false)
        }
        Err(error) => return Err(error),
    };
    match parent.symlink_metadata(format!(".{name}.icloud")) {
        Ok(_) => Ok(true),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error.into()),
    }
}

async fn ensure_remote_parents(
    client: &Client,
    base_url: &str,
    remote_path: &str,
    auth: &WebDavAuth,
) -> Result<(), AppError> {
    if let Some((parent, _)) = remote_path.rsplit_once('/') {
        webdav::ensure_collections_cached(client, base_url, parent, auth).await?;
    }
    Ok(())
}

async fn fetch_identity(
    client: &Client,
    config: &SyncConfig,
    remote_path: &str,
    auth: &WebDavAuth,
) -> Result<Option<SyncIdentity>, AppError> {
    webdav::get_file_if_exists(
        client,
        &config.webdav_url,
        remote_path,
        auth,
        MAX_IDENTITY_BYTES,
    )
    .await?
    .map(|file| parse_identity(&file.bytes))
    .transpose()
}

async fn remote_identity(
    client: &Client,
    config: &SyncConfig,
    remote_base: &str,
    auth: &WebDavAuth,
) -> Result<Option<SyncIdentity>, AppError> {
    fetch_identity(
        client,
        config,
        &format!("{remote_base}/{LOCAL_IDENTITY_PATH}"),
        auth,
    )
    .await
}

fn legacy_claim_path(project_name: &str) -> String {
    format!("{LEGACY_CLAIMS_DIR}/{project_name}.json")
}

/// Direct children of a collection, or `None` when it does not exist.
async fn remote_children(
    client: &Client,
    config: &SyncConfig,
    remote_path: &str,
    auth: &WebDavAuth,
) -> Result<Option<Vec<(String, bool)>>, AppError> {
    let Some(entries) =
        webdav::list_remote_if_exists(client, &config.webdav_url, remote_path, auth).await?
    else {
        return Ok(None);
    };
    let collection = webdav::remote_url(&config.webdav_url, remote_path)?;
    let mut children = Vec::new();
    for entry in entries {
        let child = webdav::relative_href(&collection, &entry.href)?;
        if child.is_empty() {
            continue;
        }
        if child.contains('/') {
            return Err(AppError::InvalidInput(
                "WebDAV listing escaped requested depth".into(),
            ));
        }
        children.push((child, entry.is_collection));
    }
    Ok(Some(children))
}

/// Missing, or holding nothing but an empty `.novelist` collection.
async fn namespace_is_empty(
    client: &Client,
    config: &SyncConfig,
    remote_base: &str,
    auth: &WebDavAuth,
) -> Result<bool, AppError> {
    let children = remote_children(client, config, remote_base, auth)
        .await?
        .unwrap_or_default();
    Ok(match children.as_slice() {
        [] => true,
        [(name, true)] if name == ".novelist" => {
            remote_children(client, config, &format!("{remote_base}/.novelist"), auth)
                .await?
                .is_none_or(|children| children.is_empty())
        }
        _ => false,
    })
}

async fn legacy_remote_has_data(
    client: &Client,
    config: &SyncConfig,
    project_name: &str,
    auth: &WebDavAuth,
) -> Result<bool, AppError> {
    let root = remote_children(client, config, "", auth)
        .await?
        .unwrap_or_default();
    if !root
        .iter()
        .any(|(name, collection)| name == "novelist" && *collection)
    {
        return Ok(false);
    }
    let projects = remote_children(client, config, "novelist", auth)
        .await?
        .unwrap_or_default();
    if !projects
        .iter()
        .any(|(name, collection)| name == project_name && *collection)
    {
        return Ok(false);
    }
    Ok(
        remote_children(client, config, &format!("novelist/{project_name}"), auth)
            .await?
            .is_some_and(|children| !children.is_empty()),
    )
}

enum NamespaceState {
    Ready,
    /// Another device already continues this legacy project under that ID.
    MigratedElsewhere(String),
}

async fn ensure_remote_identity(
    client: &Client,
    config: &SyncConfig,
    remote_base: &str,
    project_name: &str,
    identity: &SyncIdentity,
    bytes: &[u8],
    auth: &WebDavAuth,
) -> Result<NamespaceState, AppError> {
    if let Some(remote) = remote_identity(client, config, remote_base, auth).await? {
        if remote != *identity {
            return Err(AppError::Custom("Sync identity conflict: remote namespace belongs to a different project; no project files were transferred".into()));
        }
        return Ok(NamespaceState::Ready);
    }
    // An existing namespace without its identity must never be claimed, even
    // when some filenames or bytes happen to match this local project.
    if !namespace_is_empty(client, config, remote_base, auth).await? {
        return Err(AppError::Custom("Sync identity is missing from a non-empty remote namespace. Restore its original .novelist/sync-identity.json from a trusted backup or select the correct project copy; existing remote data was left untouched".into()));
    }
    // This identity was never published. When another device already continues
    // the legacy tree, starting a second namespace would silently split the
    // devices; joining it must be an explicit choice.
    let claim_path = legacy_claim_path(project_name);
    match fetch_identity(client, config, &claim_path, auth).await? {
        Some(claim) if claim == *identity => {}
        Some(claim) => return Ok(NamespaceState::MigratedElsewhere(claim.project_id)),
        None if legacy_remote_has_data(client, config, project_name, auth).await? => {
            if !config.legacy_remote_acknowledged {
                return Err(AppError::Custom(format!(
                    "Legacy WebDAV data exists at novelist/{project_name}, but its project identity cannot be verified. No legacy files were imported, overwritten or deleted. Back up that folder with a WebDAV client, manually copy/reconcile the files belonging to this project into the local project, then enable the legacy-remote acknowledgement in sync settings to start the isolated {remote_base} namespace. Other devices then join that namespace from their sync settings instead of starting their own."
                )));
            }
            ensure_remote_parents(client, &config.webdav_url, &claim_path, auth).await?;
            let published = webdav::put_bytes(
                client,
                &config.webdav_url,
                &claim_path,
                bytes.to_vec(),
                auth,
                webdav::PutCondition::Absent,
            )
            .await;
            // Exactly one device wins the claim; any other one must adopt it.
            match fetch_identity(client, config, &claim_path, auth).await? {
                Some(claim) if claim == *identity => {}
                Some(claim) => return Ok(NamespaceState::MigratedElsewhere(claim.project_id)),
                None => {
                    published?;
                    return Err(AppError::Custom(
                        "Legacy migration claim disappeared while being created".into(),
                    ));
                }
            }
        }
        None => {}
    }
    let remote_path = format!("{remote_base}/{LOCAL_IDENTITY_PATH}");
    ensure_remote_parents(client, &config.webdav_url, &remote_path, auth).await?;
    webdav::put_bytes(
        client,
        &config.webdav_url,
        &remote_path,
        bytes.to_vec(),
        auth,
        webdav::PutCondition::Absent,
    )
    .await?;
    if remote_identity(client, config, remote_base, auth)
        .await?
        .as_ref()
        != Some(identity)
    {
        return Err(AppError::Custom(
            "Sync identity conflict: remote identity changed while being created".into(),
        ));
    }
    Ok(NamespaceState::Ready)
}

enum Transfer {
    Unchanged,
    Uploaded,
    Downloaded,
    DeletedRemote,
    DeletedLocal,
    /// Both sides edited different parts of a text file since the common
    /// version; the merged text was written to both sides.
    Merged,
    /// Both sides changed since the common version; neither was touched.
    Conflict,
}

/// Folder (inside the project's app-data sync directory) that keeps the text
/// of each file's common version, so two edits made since then can be merged.
const MERGE_BASES_DIR: &str = "bases";
/// Larger text files are not kept as merge bases; they still sync normally.
const MAX_MERGE_BASE_BYTES: usize = 4 * 1024 * 1024;

/// Prose files that may be merged line by line when both devices edited them.
/// Structured files (JSON, canvas, kanban, settings) are never merged.
fn mergeable_text(relative: &str) -> bool {
    let lower = relative.to_ascii_lowercase();
    [".md", ".markdown", ".txt"]
        .iter()
        .any(|extension| lower.ends_with(extension))
}

fn merge_base_path(sync_dir: &Path, relative: &str) -> PathBuf {
    sync_dir
        .join(MERGE_BASES_DIR)
        .join(&blake3::hash(relative.as_bytes()).to_hex()[..32])
}

fn merge_base_inflight_path(sync_dir: &Path, relative: &str) -> PathBuf {
    merge_base_path(sync_dir, relative).with_extension("inflight")
}

/// Keep `bytes` as an in-flight merge base just before an upload `PUT`, so an
/// interrupted upload (or ETag-less server) still preserves the common text if
/// the remote stored those bytes before the process stopped.
fn remember_inflight_merge_base(sync_dir: &Path, relative: &str, bytes: &[u8]) {
    if !mergeable_sidecar_or_text(relative) || bytes.len() > MAX_MERGE_BASE_BYTES {
        return;
    }
    let path = merge_base_inflight_path(sync_dir, relative);
    let result = std::fs::create_dir_all(sync_dir.join(MERGE_BASES_DIR))
        .map_err(AppError::from)
        .and_then(|()| atomic_write_state(&path, bytes));
    if let Err(error) = result {
        tracing::warn!(%error, "Cannot keep in-flight sync merge base");
    }
}

/// Keep `bytes` as the merge base of `relative` once they became the common
/// version. Best effort: a missing or stale base only disables merging,
/// because `load_merge_base` verifies it against the baseline hash.
/// `changed`: the common version differs from the previous baseline, so an
/// existing base file is stale and must be replaced.
fn mergeable_sidecar_or_text(relative: &str) -> bool {
    mergeable_text(relative) || crate::services::file_tree_meta::is_crdt_json_sidecar(relative)
}

fn remember_merge_base(sync_dir: &Path, relative: &str, bytes: &[u8], changed: bool) {
    if !mergeable_sidecar_or_text(relative) || bytes.len() > MAX_MERGE_BASE_BYTES {
        return;
    }
    let path = merge_base_path(sync_dir, relative);
    if !changed && path.exists() {
        return;
    }
    let result = std::fs::create_dir_all(sync_dir.join(MERGE_BASES_DIR))
        .map_err(AppError::from)
        .and_then(|()| atomic_write_state(&path, bytes));
    if let Err(error) = result {
        tracing::warn!(%error, "Cannot keep the sync merge base");
    } else {
        let _ = std::fs::remove_file(merge_base_inflight_path(sync_dir, relative));
    }
}

/// The stored text of the common version, only if it is exactly `baseline`.
fn load_merge_base(sync_dir: &Path, relative: &str, baseline: &str) -> Option<Vec<u8>> {
    if let Ok(bytes) = std::fs::read(merge_base_path(sync_dir, relative)) {
        if hash(&bytes) == baseline {
            return Some(bytes);
        }
    }
    let bytes = std::fs::read(merge_base_inflight_path(sync_dir, relative)).ok()?;
    (hash(&bytes) == baseline).then_some(bytes)
}

/// Line-based three-way merge of UTF-8 text. `None` when both sides changed
/// the same lines (or a version is not UTF-8): that stays a conflict.
pub(crate) fn merge_text(base: &[u8], ours: &[u8], theirs: &[u8]) -> Option<String> {
    let base = std::str::from_utf8(base).ok()?;
    let ours = std::str::from_utf8(ours).ok()?;
    let theirs = std::str::from_utf8(theirs).ok()?;
    let mixed_eol = (ours.contains("\r\n") != theirs.contains("\r\n"))
        || (base.contains("\r\n") != ours.contains("\r\n"));
    if mixed_eol {
        let keep_crlf = ours.contains("\r\n");
        let b_norm = base.replace("\r\n", "\n");
        let o_norm = ours.replace("\r\n", "\n");
        let t_norm = theirs.replace("\r\n", "\n");
        let merged = diffy::merge(&b_norm, &o_norm, &t_norm).ok()?;
        if keep_crlf {
            Some(merged.replace('\n', "\r\n"))
        } else {
            Some(merged)
        }
    } else {
        diffy::merge(base, ours, theirs).ok()
    }
}

/// One replacement in an editor document; offsets are UTF-16 code units
/// (CodeMirror positions) into the document the edits were computed from.
#[derive(Serialize, Deserialize, Clone, Type, Debug, PartialEq, Eq)]
pub struct TextEdit {
    pub from: u32,
    pub to: u32,
    pub insert: String,
}

fn utf16_len(text: &str) -> usize {
    text.encode_utf16().count()
}

fn apply_text_edits(text: &str, edits: &[TextEdit]) -> Option<String> {
    let units: Vec<u16> = text.encode_utf16().collect();
    let mut out: Vec<u16> = Vec::with_capacity(units.len());
    let mut cursor = 0usize;
    for edit in edits {
        let (from, to) = (edit.from as usize, edit.to as usize);
        if from < cursor || to < from || to > units.len() {
            return None;
        }
        out.extend_from_slice(&units[cursor..from]);
        out.extend(edit.insert.encode_utf16());
        cursor = to;
    }
    out.extend_from_slice(&units[cursor..]);
    String::from_utf16(&out).ok()
}

/// Merge a remote version (`theirs`) into an editor that holds unsaved text
/// (`ours`) on top of `base`, the version it was loaded from. Returns the
/// minimal edits that turn `ours` into the merged text, so the caret and the
/// rest of the editor state survive; `None` when the edits overlap.
pub fn editor_merge_edits(base: &str, ours: &str, theirs: &str) -> Option<Vec<TextEdit>> {
    let (base_norm, theirs_norm);
    let (base_slice, theirs_slice) =
        if !ours.contains("\r\n") && (base.contains("\r\n") || theirs.contains("\r\n")) {
            base_norm = base.replace("\r\n", "\n");
            theirs_norm = theirs.replace("\r\n", "\n");
            (base_norm.as_str(), theirs_norm.as_str())
        } else {
            (base, theirs)
        };
    let merged = merge_text(
        base_slice.as_bytes(),
        ours.as_bytes(),
        theirs_slice.as_bytes(),
    )?;
    if merged == ours {
        return Some(Vec::new());
    }
    // Whole-file context yields one hunk that starts at the first line, so
    // offsets can be accumulated from the top without interpreting ranges.
    let patch = diffy::DiffOptions::new()
        .set_context_len(usize::MAX / 4)
        .create_patch(ours, &merged);
    let mut edits = Vec::new();
    let mut pending: Option<TextEdit> = None;
    let mut offset = 0usize;
    for hunk in patch.hunks() {
        for line in hunk.lines() {
            match line {
                diffy::Line::Context(text) => {
                    edits.extend(pending.take());
                    offset += utf16_len(text);
                }
                diffy::Line::Delete(text) => {
                    let edit = pending.get_or_insert_with(|| TextEdit {
                        from: offset as u32,
                        to: offset as u32,
                        insert: String::new(),
                    });
                    offset += utf16_len(text);
                    edit.to = offset as u32;
                }
                diffy::Line::Insert(text) => {
                    pending
                        .get_or_insert_with(|| TextEdit {
                            from: offset as u32,
                            to: offset as u32,
                            insert: String::new(),
                        })
                        .insert
                        .push_str(text);
                }
            }
        }
    }
    edits.extend(pending);
    // Never hand the editor edits that do not reproduce the merge exactly.
    (apply_text_edits(ours, &edits).as_deref() == Some(merged.as_str())).then_some(edits)
}

/// Version both sides hold after a file is reconciled.
struct Common {
    hash: String,
    etag: Option<String>,
}

#[derive(Clone)]
struct RemoteVersion {
    hash: String,
    etag: Option<String>,
    /// True when `GET` observed a weak `W/…` validator (e.g. Apache `mod_dav`
    /// within the 1-second `mtime` window right after an upload).
    weak_etag: bool,
    /// `None` when the listing ETag proved the remote equals the baseline.
    bytes: Option<Vec<u8>>,
}

struct SyncSession<'a> {
    root: &'a Dir,
    project: &'a Path,
    client: &'a Client,
    config: &'a SyncConfig,
    remote_base: &'a str,
    identity_hash: &'a str,
    auth: &'a WebDavAuth,
    deleted_dir: &'a Path,
    /// The project's app-data sync directory (merge bases, merge backups).
    sync_dir: &'a Path,
}

async fn settings_guard(
    project: &Path,
    relative: &str,
) -> Result<Option<tokio::sync::OwnedMutexGuard<()>>, AppError> {
    if matches!(
        relative,
        ".novelist/project.toml"
            | ".novelist/view.json"
            | ".novelist/file-meta.json"
            | ".novelist/literary-study.json"
            | ".novelist/book-translation.json"
    ) {
        Ok(Some(
            crate::commands::settings::acquire_project_settings_guard(project).await?,
        ))
    } else {
        Ok(None)
    }
}

async fn file_write_guard(
    project: &Path,
    relative: &str,
) -> Result<tokio::sync::OwnedMutexGuard<()>, AppError> {
    crate::commands::file::acquire_path_write_lock(&project.join(relative)).await
}

/// Three-way reconciliation against the common version (`baseline`). A side
/// that still equals the baseline takes the other side's change, including a
/// deletion; an edit wins over a deletion; two different edits conflict.
///
/// `local` is the caller's single snapshot of the local file: the caller
/// decides from exactly these bytes whether this call may write the remote,
/// and every local or remote write below first re-checks that the file still
/// equals them. A snapshot equal to `baseline` therefore never PUTs or
/// DELETEs remotely: such a call is safe to cancel at any await.
async fn sync_file(
    session: &SyncSession<'_>,
    relative: &str,
    local: Option<Vec<u8>>,
    remote_listing: Option<Option<&str>>,
    baseline: Option<&str>,
    baseline_etag: Option<&str>,
    prefetched: Option<Option<RemoteVersion>>,
) -> Result<(Transfer, Option<Common>), AppError> {
    let SyncSession {
        root,
        project,
        client,
        config,
        remote_base,
        identity_hash,
        auth,
        deleted_dir,
        sync_dir,
    } = *session;
    let local_hash = local.as_deref().map(hash);
    let remote_path = format!("{remote_base}/{relative}");
    let remote = match prefetched {
        Some(remote) => remote,
        None => match (remote_listing, baseline) {
            (None, _) => None,
            // The listing still reports the validator received with the baseline,
            // so the remote bytes are the baseline: skip the download.
            (Some(Some(etag)), Some(common)) if baseline_etag == Some(etag) => {
                Some(RemoteVersion {
                    hash: common.to_owned(),
                    etag: Some(etag.to_owned()),
                    weak_etag: false,
                    bytes: None,
                })
            }
            (Some(_), _) => {
                let file = webdav::get_file(client, &config.webdav_url, &remote_path, auth).await?;
                Some(RemoteVersion {
                    hash: hash(&file.bytes),
                    etag: file.etag,
                    weak_etag: file.weak_etag,
                    bytes: Some(file.bytes),
                })
            }
        },
    };
    assert_local_unchanged(root, LOCAL_IDENTITY_PATH, Some(identity_hash))?;
    if let (Some(local_hash), Some(remote)) = (local_hash.as_deref(), remote.as_ref()) {
        if local_hash == remote.hash {
            assert_local_unchanged(root, relative, Some(local_hash))?;
            // Also seeds bases for files synced before bases were kept.
            if let Some(bytes) = local.as_deref() {
                remember_merge_base(sync_dir, relative, bytes, baseline != Some(local_hash));
            }
            let common = Common {
                hash: local_hash.to_owned(),
                etag: remote.etag.clone(),
            };
            return Ok((Transfer::Unchanged, Some(common)));
        }
    }
    match (local, local_hash, remote) {
        // Gone on both sides: retire the baseline.
        (None, _, None) => Ok((Transfer::Unchanged, None)),
        // Deleted remotely and unchanged here since the common version.
        (Some(bytes), Some(local_hash), None) if baseline == Some(local_hash.as_str()) => {
            let _settings_guard = settings_guard(project, relative).await?;
            let _file_write_guard = file_write_guard(project, relative).await?;
            assert_local_unchanged(root, LOCAL_IDENTITY_PATH, Some(identity_hash))?;
            retire_local(root, relative, &bytes, &local_hash, deleted_dir)?;
            drop(_file_write_guard);
            drop(_settings_guard);
            crate::services::file_tree_meta::remove_deleted_rel_path(project, relative).await;
            Ok((Transfer::DeletedLocal, None))
        }
        // Deleted here and unchanged remotely since the common version.
        (None, _, Some(remote)) if baseline == Some(remote.hash.as_str()) => {
            if evicted_by_icloud(root, relative)? {
                return Err(AppError::Custom("File is evicted to iCloud Drive, not deleted; download it locally before syncing".into()));
            }
            let etag = remote.etag.as_deref().ok_or_else(|| {
                AppError::Custom("Cannot safely delete remote file without a strong ETag".into())
            })?;
            assert_local_unchanged(root, relative, None)?;
            assert_local_unchanged(root, LOCAL_IDENTITY_PATH, Some(identity_hash))?;
            webdav::delete_file_if_match(client, &config.webdav_url, &remote_path, auth, etag)
                .await?;
            Ok((Transfer::DeletedRemote, None))
        }
        // New here, edited here after a remote deletion, or edited only here.
        (Some(bytes), Some(local_hash), remote)
            if remote.is_none()
                || remote.as_ref().map(|version| version.hash.as_str()) == baseline =>
        {
            let condition = match remote.as_ref() {
                None => webdav::PutCondition::Absent,
                Some(version) => {
                    webdav::PutCondition::Matches(version.etag.as_deref().ok_or_else(|| {
                        AppError::Custom(
                            "Cannot safely replace remote file without a strong ETag".into(),
                        )
                    })?)
                }
            };
            // A versioned existing file proves its parents already exist.
            // Recreating those parents adds round trips and could hide a
            // namespace removal. If-Match will safely reject a missing parent.
            if remote.is_none() {
                ensure_remote_parents(client, &config.webdav_url, &remote_path, auth).await?;
            }
            assert_local_unchanged(root, relative, Some(&local_hash))?;
            assert_local_unchanged(root, LOCAL_IDENTITY_PATH, Some(identity_hash))?;
            let base = mergeable_sidecar_or_text(relative).then(|| bytes.clone());
            if let Some(ref base) = base {
                remember_inflight_merge_base(sync_dir, relative, base);
            }
            let etag = webdav::put_bytes(
                client,
                &config.webdav_url,
                &remote_path,
                bytes,
                auth,
                condition,
            )
            .await?;
            if let Some(base) = base {
                remember_merge_base(sync_dir, relative, &base, true);
            }
            // The remote now holds exactly these bytes: they are the common
            // version even if the file was saved again during the PUT (the
            // usual case while typing). A newer local edit is simply ahead of
            // it and uploads next. Failing here instead left the remote
            // advanced but the baseline behind, so the next run saw "edited on
            // both devices" and raised a conflict against this device itself.
            Ok((
                Transfer::Uploaded,
                Some(Common {
                    hash: local_hash,
                    etag,
                }),
            ))
        }
        // New remotely, edited remotely after a local deletion, or edited only remotely.
        (_, local_hash, Some(remote))
            if local_hash.is_none() || local_hash.as_deref() == baseline =>
        {
            let bytes = remote
                .bytes
                .ok_or_else(|| AppError::Custom("Remote content was not downloaded".into()))?;
            let _settings_guard = settings_guard(project, relative).await?;
            let _file_write_guard = file_write_guard(project, relative).await?;
            assert_local_unchanged(root, LOCAL_IDENTITY_PATH, Some(identity_hash))?;
            commit_download(root, relative, &bytes, local_hash.as_deref())?;
            remember_merge_base(sync_dir, relative, &bytes, true);
            Ok((
                Transfer::Downloaded,
                Some(Common {
                    hash: remote.hash,
                    etag: remote.etag,
                }),
            ))
        }
        // Both sides edited a text file: merge when the edits do not overlap.
        (Some(bytes), Some(local_hash), Some(remote)) => {
            merge_both_edits(session, relative, bytes, local_hash, remote, baseline).await
        }
        _ => Ok((Transfer::Conflict, None)),
    }
}

/// Both devices edited `relative` since `baseline`. With the stored text of
/// the baseline, a line-based three-way merge settles edits to different
/// parts of the file; overlapping edits stay a conflict with nothing written.
///
/// Both originals are backed up first. The merged text is committed locally
/// only while the file still holds `local`, then uploaded only while the
/// remote still holds the merged-from version (strong ETag). If the upload
/// is rejected, the local file already contains this device's edits plus the
/// remote ones, so the next run simply merges again.
async fn merge_both_edits(
    session: &SyncSession<'_>,
    relative: &str,
    local: Vec<u8>,
    local_hash: String,
    remote: RemoteVersion,
    baseline: Option<&str>,
) -> Result<(Transfer, Option<Common>), AppError> {
    let SyncSession {
        root,
        project,
        client,
        config,
        remote_base,
        identity_hash,
        auth,
        sync_dir,
        ..
    } = *session;
    let is_crdt_sidecar = crate::services::file_tree_meta::is_crdt_json_sidecar(relative);
    if !mergeable_text(relative) && !is_crdt_sidecar {
        return Ok((Transfer::Conflict, None));
    }
    let (Some(remote_bytes), Some(remote_etag)) = (remote.bytes.as_deref(), remote.etag.as_deref())
    else {
        return Ok((Transfer::Conflict, None));
    };
    // The stored base is a version this device's file held (uploaded,
    // downloaded or merged), and the file has since changed only by local
    // edits. When the remote is still exactly that text, the remote change is
    // this device's own unrecorded upload (e.g. an interrupted run) and the
    // local edits extend it: the merge fast-forwards to the local text.
    let base = baseline
        .and_then(|common| load_merge_base(sync_dir, relative, common))
        .or_else(|| load_merge_base(sync_dir, relative, &remote.hash));
    let merged = if is_crdt_sidecar {
        let Some(merged) = crate::services::file_tree_meta::merge_crdt_sidecar(
            relative,
            base.as_deref(),
            &local,
            remote_bytes,
        ) else {
            return Ok((Transfer::Conflict, None));
        };
        merged
    } else {
        let Some(base) = base else {
            return Ok((Transfer::Conflict, None));
        };
        let Some(merged) = merge_text(&base, &local, remote_bytes) else {
            return Ok((Transfer::Conflict, None));
        };
        merged.into_bytes()
    };
    let merged_hash = hash(&merged);
    if !is_crdt_sidecar {
        let backup = sync_dir.join("merged").join(run_id());
        save_backup(&backup.join("local"), relative, &local)?;
        save_backup(&backup.join("remote"), relative, remote_bytes)?;
    }
    if merged_hash == remote.hash {
        // This device's edits are already part of the remote version.
        if merged_hash != local_hash {
            let _settings_guard = settings_guard(project, relative).await?;
            let _file_write_guard = file_write_guard(project, relative).await?;
            assert_local_unchanged(root, LOCAL_IDENTITY_PATH, Some(identity_hash))?;
            commit_download(root, relative, &merged, Some(&local_hash))?;
        }
        remember_merge_base(sync_dir, relative, &merged, true);
        let transfer = if merged_hash == local_hash {
            Transfer::Unchanged
        } else {
            Transfer::Downloaded
        };
        return Ok((
            transfer,
            Some(Common {
                hash: merged_hash,
                etag: remote.etag,
            }),
        ));
    }
    assert_local_unchanged(root, relative, Some(&local_hash))?;
    assert_local_unchanged(root, LOCAL_IDENTITY_PATH, Some(identity_hash))?;
    if mergeable_sidecar_or_text(relative) {
        remember_inflight_merge_base(sync_dir, relative, &merged);
    }
    let etag = webdav::put_bytes(
        client,
        &config.webdav_url,
        &format!("{remote_base}/{relative}"),
        merged.clone(),
        auth,
        webdav::PutCondition::Matches(remote_etag),
    )
    .await?;
    if merged_hash == local_hash {
        remember_merge_base(sync_dir, relative, &merged, true);
        let transfer = if is_crdt_sidecar {
            Transfer::Uploaded
        } else {
            Transfer::Merged
        };
        return Ok((
            transfer,
            Some(Common {
                hash: merged_hash,
                etag,
            }),
        ));
    }
    let commit_result = {
        let _settings_guard = settings_guard(project, relative).await?;
        let _file_write_guard = file_write_guard(project, relative).await?;
        assert_local_unchanged(root, LOCAL_IDENTITY_PATH, Some(identity_hash))?;
        commit_download(root, relative, &merged, Some(&local_hash))
    };
    match commit_result {
        Ok(()) => {
            // Both remote and local now hold `merged`.
            remember_merge_base(sync_dir, relative, &merged, true);
            Ok((
                Transfer::Merged,
                Some(Common {
                    hash: merged_hash,
                    etag,
                }),
            ))
        }
        Err(error) if is_local_file_changed(&error) => {
            // A newer save arrived during PUT while remote already holds
            // `merged = merge(base, local, remote)`. Keep `local` as the exact
            // common LCA so the next sync merges disk's new edit against remote.
            remember_merge_base(sync_dir, relative, &local, true);
            Ok((
                Transfer::Uploaded,
                Some(Common {
                    hash: local_hash,
                    etag: None,
                }),
            ))
        }
        Err(error) => Err(error),
    }
}

const CONFLICT_MESSAGE: &str = "Conflict: local and remote differ without a common unchanged version; both copies were left untouched. Choose which version to keep";

/// A client that never follows redirects, so credentials stay with the
/// configured host.
pub(crate) fn webdav_client() -> Result<Client, AppError> {
    // Reuse TLS connections between foreground polls. Credentials are always
    // attached to the individual request, never to this shared client.
    static CLIENT: LazyLock<Result<Client, String>> = LazyLock::new(|| {
        Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(webdav::CONNECT_TIMEOUT)
            .timeout(webdav::REQUEST_TIMEOUT)
            .tcp_keepalive(webdav::TCP_KEEPALIVE)
            .http2_keep_alive_interval(webdav::HTTP2_KEEP_ALIVE_INTERVAL)
            .http2_keep_alive_timeout(webdav::HTTP2_KEEP_ALIVE_TIMEOUT)
            .http2_keep_alive_while_idle(true)
            // Servers drop idle keep-alive sockets after a few seconds
            // (Apache defaults to 5 s); reusing one fails the next request
            // with "connection closed before message completed".
            .pool_idle_timeout(webdav::POOL_IDLE_TIMEOUT)
            .build()
            .map_err(|_| "Cannot create WebDAV client".to_owned())
    });
    CLIENT
        .as_ref()
        .cloned()
        .map_err(|e| AppError::Custom(e.clone()))
}

/// Credentials a project's sync sends. A project linked to the cloud account
/// only receives the password stored for exactly the account it was linked
/// to, together with the account lease that must be held while it is used.
/// `held`: a lease the caller already holds (a download); taking a second one
/// could wait forever behind a pending account change.
pub(crate) async fn project_auth(
    config: &SyncConfig,
    held: Option<&cloud::AccountLease>,
) -> Result<(WebDavAuth, Option<cloud::AccountLease>), AppError> {
    if !config.cloud_account {
        let auth = WebDavAuth {
            username: config.username.clone(),
            password: config.password.clone(),
        };
        return Ok((auth, None));
    }
    if let Some(lease) = held {
        if lease.endpoint() != config.webdav_url
            || lease.auth().username != config.username
            || lease.remote_directory() != config.remote_directory
        {
            return Err(AppError::Custom(
                "This project is linked to another cloud account".into(),
            ));
        }
        return Ok((lease.auth().clone(), None));
    }
    let lease = cloud::lease_account(Some((
        &config.webdav_url,
        &config.username,
        &config.remote_directory,
    )))
    .await?;
    Ok((lease.auth().clone(), Some(lease)))
}

async fn webdav_session(
    config: &SyncConfig,
    held: Option<&cloud::AccountLease>,
) -> Result<(Client, WebDavAuth, Option<cloud::AccountLease>), AppError> {
    let endpoint = webdav::application_url(&config.webdav_url, &config.remote_directory)?;
    let client = webdav_client()?;
    let (auth, lease) = project_auth(config, held).await?;
    crate::services::project_encryption::prepare(&endpoint, &auth).await?;
    Ok((client, auth, lease))
}

/// Baselines are meaningful only for one project identity on one account.
fn remote_binding(config: &SyncConfig, project_id: &str) -> Result<String, AppError> {
    let endpoint = webdav::application_url(&config.webdav_url, &config.remote_directory)?;
    let remote_url = webdav::remote_url(&endpoint, &format!("{REMOTE_ROOT}/{project_id}"))?;
    Ok(hash(&serde_json::to_vec(&(
        remote_url.as_str(),
        &config.username,
        project_id,
        crate::services::project_encryption::binding_id(&endpoint, &config.username)?,
    ))?))
}

fn project_name(project: &Path) -> Result<&str, AppError> {
    project
        .file_name()
        .and_then(|name| name.to_str())
        .ok_or_else(|| AppError::InvalidInput("Project name is not UTF-8".into()))
}

/// One canonical-project lock covers every transfer and baseline write. The
/// read-only remote listing of an established binding runs without it.
pub async fn perform_sync(project_dir: &str) -> Result<SyncStatus, AppError> {
    perform_sync_with(project_dir, None).await
}

/// Baselines as they were when a remote listing was requested. A path whose
/// baseline changed afterwards (an editor upload, download or deletion, a
/// resolved conflict) has a listing entry older than its baseline. Above all,
/// its absence from that listing must not be taken for a remote deletion of a
/// file synced meanwhile, so such a path is fetched again instead. Equal
/// baselines are not proof on their own (see `MutationJournal`); this is the
/// second, value-based guard next to the journal.
struct ListingBasis {
    common_hashes: HashMap<String, String>,
    remote_etags: HashMap<String, String>,
}

impl ListingBasis {
    fn of(state: &SyncState) -> Self {
        Self {
            common_hashes: state.common_hashes.clone(),
            remote_etags: state.remote_etags.clone(),
        }
    }

    fn current(&self, state: &SyncState, relative: &str) -> bool {
        state.common_hashes.get(relative) == self.common_hashes.get(relative)
            && state.remote_etags.get(relative) == self.remote_etags.get(relative)
    }
}

/// The baseline as a remote version, when its strong ETag is known.
fn baseline_version(state: &SyncState, relative: &str) -> Option<RemoteVersion> {
    Some(RemoteVersion {
        hash: state.common_hashes.get(relative)?.clone(),
        etag: Some(state.remote_etags.get(relative)?.clone()),
        weak_etag: false,
        bytes: None,
    })
}

#[cfg(not(test))]
const WEAK_ETAG_RETRY_DELAYS: [std::time::Duration; 3] = [
    std::time::Duration::from_millis(250),
    std::time::Duration::from_millis(450),
    std::time::Duration::from_millis(500),
];
#[cfg(test)]
const WEAK_ETAG_RETRY_DELAYS: [std::time::Duration; 3] = [
    std::time::Duration::from_millis(15),
    std::time::Duration::from_millis(30),
    std::time::Duration::from_millis(45),
];

/// Apache `mod_dav` marks `ETag` weak (`W/"…"`) while `request_time == mtime`
/// (the remainder of the upload second) and serves the exact same validator
/// strong once the wall-clock second ticks over. Wait across that boundary
/// only when a weak ETag was actually observed and a conditional write/delete
/// needs `If-Match`.
async fn await_strong_etag(
    client: &Client,
    base_url: &str,
    remote_path: &str,
    auth: &WebDavAuth,
    expected_hash: &str,
) -> Result<Option<String>, AppError> {
    for delay in WEAK_ETAG_RETRY_DELAYS {
        tokio::time::sleep(delay).await;
        match webdav::probe_strong_etag(client, base_url, remote_path, auth).await {
            Ok(None) => {
                return Err(AppError::Custom(
                    "Remote file disappeared while waiting for a strong ETag".into(),
                ));
            }
            // Still inside the same mod_dav upload second; wait for the next tick.
            Ok(Some((None, true))) => continue,
            Ok(Some(_)) => {}
            // Fall back to byte GET if Depth:0 PROPFIND is unsupported by the server.
            Err(_) => {}
        }
        let Some(file) =
            webdav::get_file_if_exists(client, base_url, remote_path, auth, webdav::MAX_FILE_BYTES)
                .await?
        else {
            return Err(AppError::Custom(
                "Remote file disappeared while waiting for a strong ETag".into(),
            ));
        };
        if hash(&file.bytes) != expected_hash {
            return Err(AppError::Custom(
                "Remote file changed while waiting for a strong ETag".into(),
            ));
        }
        if file.etag.is_some() {
            return Ok(file.etag);
        }
        if !file.weak_etag {
            break;
        }
    }
    Ok(None)
}

/// Reconcile one path whose remote state has already been fetched.
///
/// Reading `optional_local` *after* the remote fetch avoids holding a stale
/// local snapshot across a multi-second WebDAV `GET` while auto-save writes
/// new keystrokes to disk. When the server returned a same-second weak ETag
/// (`W/"…"`) and local bytes differ from remote, promote it to a strong ETag
/// before taking the authoritative local snapshot. If an auto-save still lands
/// in the narrow window before a pre-write check, retry once with fresh local
/// bytes (no remote write has been sent yet).
async fn reconcile_prefetched_file(
    session: &SyncSession<'_>,
    relative: &str,
    mut remote: Option<RemoteVersion>,
    baseline: Option<&str>,
    baseline_etag: Option<&str>,
) -> Result<(Transfer, Option<Common>), AppError> {
    for attempt in 0..2 {
        let local = optional_local(session.root, relative)?;
        if let Some(version) = remote.as_mut() {
            if version.etag.is_none() && version.weak_etag {
                let local_hash = local.as_deref().map(hash);
                if local_hash.as_deref() != Some(version.hash.as_str()) {
                    let remote_path = format!("{}/{relative}", session.remote_base);
                    version.etag = await_strong_etag(
                        session.client,
                        &session.config.webdav_url,
                        &remote_path,
                        session.auth,
                        &version.hash,
                    )
                    .await?;
                    version.weak_etag = false;
                }
            }
        }
        let result = sync_file(
            session,
            relative,
            local,
            None,
            baseline,
            baseline_etag,
            Some(remote.clone()),
        )
        .await;
        if attempt == 0 && result.as_ref().is_err_and(is_local_file_changed) {
            continue;
        }
        return result;
    }
    unreachable!()
}

/// Release the project lock so a waiting editor request runs, then queue for
/// it again. tokio's mutex is fair, so an already queued request goes first.
async fn yield_lock(
    guard: tokio::sync::OwnedMutexGuard<()>,
    project: &Path,
) -> Result<tokio::sync::OwnedMutexGuard<()>, AppError> {
    drop(guard);
    tokio::task::yield_now().await;
    sync_guard(project).await
}

/// After other lock holders ran, re-validate a full scan and return the
/// baselines they may have advanced. The caller replaces its in-memory state
/// with this one (it checkpointed its own work before yielding), so newer
/// baselines are never overwritten.
fn resume_full_scan(
    project_dir: &str,
    root: &Dir,
    identity: &SyncIdentity,
    identity_hash: &str,
    binding: &str,
) -> Result<SyncState, AppError> {
    // Also fails closed when a required E2EE policy disappeared meanwhile.
    let config = read_transfer_config(project_dir)?;
    if !config.enabled || remote_binding(&config, &identity.project_id)? != binding {
        return Err(AppError::Custom(
            "Project sync settings changed during sync".into(),
        ));
    }
    assert_local_unchanged(root, LOCAL_IDENTITY_PATH, Some(identity_hash))?;
    let state = read_sync_state(project_dir)?;
    if state.remote_binding.as_deref() != Some(binding) {
        return Err(AppError::Custom(
            "Project sync baselines changed during sync".into(),
        ));
    }
    Ok(state)
}

/// `held`: the cloud-account lease of a caller that already holds one (see
/// `project_auth`). A linked project's sync stops between files once the
/// account is being changed, keeping the baselines it completed.
///
/// With an established binding and no held lease, the scan cooperates with
/// foreground editor requests (`sync_editor_files`): the remote listing runs
/// without the project lock, and between files the scan checkpoints, lets a
/// waiting request take the lock, then re-reads the baselines and continues
/// with the next file. It never restarts discovery, and it completes at least
/// one file per lock tenure, so sustained saves cannot starve other files.
pub(crate) async fn perform_sync_with(
    project_dir: &str,
    held: Option<&cloud::AccountLease>,
) -> Result<SyncStatus, AppError> {
    let project = std::fs::canonicalize(project_dir)?;
    let priority = editor_priority(&project);
    let mut guard = sync_guard(&project).await?;
    let mut config = read_transfer_config(project_dir)?;
    let mut state = read_sync_state(project_dir)?;
    let mut status = SyncStatus {
        last_sync: state.last_sync_iso.clone(),
        files_uploaded: 0,
        files_downloaded: 0,
        errors: Vec::new(),
        in_progress: false,
        adoptable_project_id: None,
        conflicts: Vec::new(),
    };
    if !config.enabled {
        status.errors.push("Sync is not enabled".into());
        return Ok(status);
    }
    let (client, auth, owned) = webdav_session(&config, held).await?;
    let encrypted_endpoint = webdav::application_url(&config.webdav_url, &config.remote_directory)?;
    if crate::services::project_encryption::binding_id(&encrypted_endpoint, &config.username)?
        .is_some()
    {
        let scope = encryption_scope(&config)?;
        if !state.encryption_required || state.encryption_required_for.as_deref() != Some(&scope) {
            state.encryption_required = true;
            state.encryption_required_for = Some(scope);
            write_sync_state(project_dir, &state)?;
        }
    }
    let lease = owned.as_ref().or(held);
    let account_revoked = || lease.is_some_and(cloud::AccountLease::revoked);
    let project_name = project_name(&project)?;
    let root = Dir::open_ambient_dir(&project, ambient_authority())?;
    let (identity, identity_bytes) = project_identity(&root)?;
    let identity_hash = hash(&identity_bytes);
    let binding = remote_binding(&config, &identity.project_id)?;
    if let Err(error) = webdav::ensure_collections_cached(
        &client,
        &config.webdav_url,
        &config.remote_directory,
        &auth,
    )
    .await
    {
        status
            .errors
            .push(format!("Application directory: {error}"));
        return Ok(status);
    }
    config.webdav_url = webdav::application_url(&config.webdav_url, &config.remote_directory)?;
    let remote_base = format!("novelist-sync/{}", identity.project_id);
    let timing_start = std::time::Instant::now();
    match ensure_remote_identity(
        &client,
        &config,
        &remote_base,
        project_name,
        &identity,
        &identity_bytes,
        &auth,
    )
    .await
    {
        Ok(NamespaceState::Ready) => {}
        Ok(NamespaceState::MigratedElsewhere(project_id)) => {
            status.errors.push(format!(
                "Project identity: another device already moved the legacy WebDAV folder novelist/{project_name} to novelist-sync/{project_id}. This copy has a different sync identity, so syncing it would start a separate remote folder and the devices would stop exchanging changes. Join the existing namespace in sync settings. If this is a different project that only shares the folder name, rename the project folder instead."
            ));
            status.adoptable_project_id = Some(project_id);
            return Ok(status);
        }
        Err(error) => {
            status.errors.push(format!("Project identity: {error}"));
            return Ok(status);
        }
    }
    let timing_identity = timing_start.elapsed();
    // Initializing a binding (and an account flow holding its lease) keeps
    // the lock throughout; editor requests do nothing until a binding exists.
    let cooperative = held.is_none() && state.remote_binding.as_deref() == Some(binding.as_str());
    if state.remote_binding.as_deref() != Some(&binding) {
        state.common_hashes.clear();
        state.remote_etags.clear();
        state.file_mod_times.clear();
        state.remote_binding = Some(binding.clone());
    }
    if account_revoked() {
        status.errors.push(cloud::account_changed().to_string());
        return Ok(status);
    }
    // Both taken while holding the lock, before the listing request is sent:
    // every mutation recorded afterwards may postdate what the listing saw.
    let watch = ListingWatch::begin(&priority);
    let basis = ListingBasis::of(&state);
    let discovery = if cooperative {
        // The listing only reads and may take seconds: saves must not queue
        // behind it. Nothing in memory is unsaved here (`state` equals the
        // stored baselines), and the state is re-read once the lock is back.
        drop(guard);
        let listed = collect_remote_files(&client, &config.webdav_url, &remote_base, &auth).await;
        guard = sync_guard(&project).await?;
        listed
    } else {
        collect_remote_files(&client, &config.webdav_url, &remote_base, &auth).await
    };
    let remote_files = match discovery {
        Ok(files) => files,
        Err(error) => {
            status.errors.push(format!("Remote discovery: {error}"));
            return Ok(status);
        }
    };
    let timing_discovery = timing_start.elapsed();
    if cooperative {
        if account_revoked() {
            status.errors.push(cloud::account_changed().to_string());
            return Ok(status);
        }
        match resume_full_scan(project_dir, &root, &identity, &identity_hash, &binding) {
            Ok(fresh) => state = fresh,
            Err(error) => {
                status.errors.push(format!("Sync stopped: {error}"));
                return Ok(status);
            }
        }
    }
    // Listed after discovery, so files created meanwhile are included.
    let (local_files, skipped) = collect_local_files(&root)?;
    let timing_local = timing_start.elapsed() - timing_discovery;
    status.errors.extend(
        skipped.iter().map(|relative| {
            format!("Skipped {relative:?}: this filename cannot be synced to WebDAV")
        }),
    );
    let timing_file_count = remote_files.len();
    let sync_dir = sync_dir_for_project(project_dir)?;
    let deleted_dir = sync_dir.join("deleted").join(run_id());
    let session = SyncSession {
        root: &root,
        project: &project,
        client: &client,
        config: &config,
        remote_base: &remote_base,
        identity_hash: &identity_hash,
        auth: &auth,
        deleted_dir: &deleted_dir,
        sync_dir: &sync_dir,
    };
    let timing_transfer_start = timing_start.elapsed();
    let mut paths: Vec<&String> = local_files
        .iter()
        .chain(remote_files.keys())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect();
    paths.sort_by_key(|path| {
        (
            path.starts_with(".novelist/"),
            remote_files.contains_key(*path),
            *path,
        )
    });
    // Set when this run ends early; completed baselines are still saved.
    let mut stopped = false;
    let mut downloaded_paths: Vec<String> = Vec::new();
    let mut next = 0;
    // A file was completed since the lock was (re)acquired. Only then may a
    // waiting editor request take the lock: the scan advances by at least one
    // file per tenure however often the user saves.
    let mut progressed = false;
    while let Some(&relative) = paths.get(next) {
        if account_revoked() {
            status.errors.push(cloud::account_changed().to_string());
            stopped = true;
            break;
        }
        if let Err(error) = assert_local_unchanged(&root, LOCAL_IDENTITY_PATH, Some(&identity_hash))
        {
            status.errors.push(format!("Project identity: {error}"));
            stopped = true;
            break;
        }
        if cooperative && progressed && priority.waiting() {
            // Checkpoint, let the editor request run, then continue with this
            // same file on top of whatever baselines it established.
            write_sync_state(project_dir, &state)?;
            guard = yield_lock(guard, &project).await?;
            progressed = false;
            if account_revoked() {
                status.errors.push(cloud::account_changed().to_string());
                return Ok(status);
            }
            match resume_full_scan(project_dir, &root, &identity, &identity_hash, &binding) {
                Ok(fresh) => state = fresh,
                Err(error) => {
                    // Everything this run completed is already checkpointed;
                    // writing `state` again could only roll baselines back.
                    status.errors.push(format!("Sync stopped: {error}"));
                    return Ok(status);
                }
            }
            continue;
        }
        let baseline = state.common_hashes.get(relative).cloned();
        let baseline_etag = state.remote_etags.get(relative).cloned();
        // The journal catches mutations that left an identical baseline
        // behind (delete + re-create with a reused strong ETag); the baseline
        // comparison stays as a second, independent guard.
        let listing_current = basis.current(&state, relative) && !watch.mutated(relative);
        let known = baseline_version(&state, relative);
        // Remote inspection commits nothing locally or remotely, so any network
        // GET here can make way for a waiting editor request and rerun once the
        // lock returns. Conditional PUT/DELETE below always runs to completion.
        let cancellable = cooperative && progressed;
        let remote = match (
            listing_current,
            remote_files.get(relative).map(Option::as_deref),
            baseline.as_deref(),
        ) {
            (true, None, _) => Ok(None),
            (true, Some(Some(etag)), Some(common)) if baseline_etag.as_deref() == Some(etag) => {
                Ok(Some(RemoteVersion {
                    hash: common.to_owned(),
                    etag: Some(etag.to_owned()),
                    weak_etag: false,
                    bytes: None,
                }))
            }
            (true, Some(_), _) => {
                let remote_path = format!("{remote_base}/{relative}");
                tokio::select! {
                    biased;
                    _ = priority.requested(), if cancellable => continue,
                    fetched = webdav::get_file(&client, &config.webdav_url, &remote_path, &auth) => {
                        fetched.map(|file| Some(RemoteVersion {
                            hash: hash(&file.bytes),
                            etag: file.etag,
                            weak_etag: file.weak_etag,
                            bytes: Some(file.bytes),
                        }))
                    }
                }
            }
            (false, _, _) => {
                tokio::select! {
                    biased;
                    _ = priority.requested(), if cancellable => continue,
                    fetched = current_remote_version(
                        &client,
                        &config,
                        &remote_base,
                        relative,
                        &auth,
                        known,
                    ) => fetched,
                }
            }
        };
        let result = match remote {
            Ok(remote) => {
                reconcile_prefetched_file(
                    &session,
                    relative,
                    remote,
                    baseline.as_deref(),
                    baseline_etag.as_deref(),
                )
                .await
            }
            Err(error) => Err(error),
        };
        next += 1;
        progressed = true;
        // Another scan's listing may be outstanding (e.g. a second window).
        if may_have_mutated(&result) {
            priority.record_mutation(relative);
        }
        match result {
            Ok((Transfer::Conflict, _)) => {
                status.conflicts.push(relative.clone());
                status
                    .errors
                    .push(format!("Sync {relative}: {CONFLICT_MESSAGE}"));
            }
            Ok((transfer, common)) => {
                if let Err(error) =
                    assert_local_unchanged(&root, LOCAL_IDENTITY_PATH, Some(&identity_hash))
                {
                    status.errors.push(format!("Project identity: {error}"));
                    stopped = true;
                    break;
                }
                match common {
                    Some(Common { hash, etag }) => {
                        state.common_hashes.insert(relative.clone(), hash);
                        match etag {
                            Some(etag) => state.remote_etags.insert(relative.clone(), etag),
                            None => state.remote_etags.remove(relative),
                        };
                    }
                    None => {
                        state.common_hashes.remove(relative);
                        state.remote_etags.remove(relative);
                    }
                }
                // Never rescan local content to bless edits made during another transfer.
                state.file_mod_times.remove(relative);
                match transfer {
                    Transfer::Uploaded | Transfer::DeletedRemote => status.files_uploaded += 1,
                    Transfer::Downloaded | Transfer::DeletedLocal => {
                        status.files_downloaded += 1;
                        if matches!(transfer, Transfer::Downloaded) {
                            downloaded_paths.push(relative.clone());
                        }
                    }
                    // Counted as a download too, so open editors reload it.
                    Transfer::Merged => {
                        status.files_uploaded += 1;
                        status.files_downloaded += 1;
                        downloaded_paths.push(relative.clone());
                    }
                    Transfer::Unchanged | Transfer::Conflict => {}
                }
            }
            Err(error) => {
                let abort = is_host_transport_error(&error);
                status.errors.push(format!("Sync {relative}: {error}"));
                if abort {
                    stopped = true;
                    break;
                }
            }
        }
    }
    // Each completed transfer established its baseline; keep those even when a
    // later identity check, request or account change ends this run.
    write_sync_state(project_dir, &state)?;
    if !downloaded_paths.is_empty() {
        crate::services::file_tree_meta::apply_file_meta_times_for_paths_confined(
            &root,
            &downloaded_paths,
        );
    }
    if stopped {
        return Ok(status);
    }
    if account_revoked() {
        status.errors.push(cloud::account_changed().to_string());
        return Ok(status);
    }
    if let Err(error) = assert_local_unchanged(&root, LOCAL_IDENTITY_PATH, Some(&identity_hash)) {
        status.errors.push(format!("Project identity: {error}"));
        return Ok(status);
    }
    let timing_transfers = timing_start.elapsed();
    drop(guard);
    match remote_identity(&client, &config, &remote_base, &auth).await {
        Ok(Some(remote)) if remote == identity => {}
        Ok(_) => {
            status
                .errors
                .push("Sync identity conflict: remote project identity changed during sync".into());
            return Ok(status);
        }
        Err(error) => {
            status.errors.push(format!("Project identity: {error}"));
            return Ok(status);
        }
    }
    let now = chrono_now_iso();
    if let Ok(_guard) = sync_guard(&project).await {
        if let Ok(mut latest) = read_sync_state(project_dir) {
            latest.last_sync_iso = Some(now.clone());
            let _ = write_sync_state(project_dir, &latest);
        }
    }
    status.last_sync = Some(now);
    tracing::info!(
        local_ms = timing_local.as_millis() as u64,
        identity_ms = timing_identity.as_millis() as u64,
        discovery_ms = (timing_discovery - timing_identity).as_millis() as u64,
        transfers_ms = (timing_transfers - timing_transfer_start).as_millis() as u64,
        final_ms = (timing_start.elapsed() - timing_transfers).as_millis() as u64,
        remote_files = timing_file_count,
        errors = status.errors.len(),
        "Project sync timing"
    );
    Ok(status)
}

/// The remote file as it is now. `known` is a version this device already
/// holds (the baseline, or bytes fetched moments ago) under a strong ETag; a
/// 304 carrying exactly that validator proves the remote still equals it, so
/// its content is not downloaded again.
async fn current_remote_version(
    client: &Client,
    config: &SyncConfig,
    base: &str,
    relative: &str,
    auth: &WebDavAuth,
    known: Option<RemoteVersion>,
) -> Result<Option<RemoteVersion>, AppError> {
    let known = known.filter(|version| version.etag.is_some());
    let validator = known.as_ref().and_then(|version| version.etag.clone());
    Ok(
        match webdav::get_file_changed(
            client,
            &config.webdav_url,
            &format!("{base}/{relative}"),
            auth,
            webdav::MAX_FILE_BYTES,
            validator.as_deref(),
        )
        .await?
        {
            webdav::ConditionalFile::Missing => None,
            // Only reachable with a validator, i.e. with `known`.
            webdav::ConditionalFile::Unchanged => known,
            webdav::ConditionalFile::Present(file) => Some(RemoteVersion {
                hash: hash(&file.bytes),
                etag: file.etag,
                weak_etag: file.weak_etag,
                bytes: Some(file.bytes),
            }),
        },
    )
}

/// Most paths one editor request may name (visible panes plus recent saves).
const MAX_EDITOR_PATHS: usize = 32;

/// Without a strong ETag a remote check cannot be conditional: it downloads
/// (and decrypts) the whole file. The per-second receive poll checks such a
/// file at most this often; local saves still upload at once, and the full
/// scan is unaffected.
const UNVALIDATED_POLL_INTERVAL: std::time::Duration = std::time::Duration::from_secs(30);

/// (project, path) → when its last unconditional receive check ran.
static UNVALIDATED_POLLS: LazyLock<Mutex<HashMap<(PathBuf, String), std::time::Instant>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Whether the receive poll may check `relative` now. Paths with a strong
/// ETag baseline are always checked (a 304 costs no body).
fn unvalidated_poll_due(project: &Path, relative: &str, has_etag: bool) -> bool {
    if has_etag {
        return true;
    }
    let mut polls = UNVALIDATED_POLLS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let key = (project.to_path_buf(), relative.to_owned());
    if polls
        .get(&key)
        .is_some_and(|at| at.elapsed() < UNVALIDATED_POLL_INTERVAL)
    {
        return false;
    }
    if polls.len() > 4096 {
        polls.retain(|_, at| at.elapsed() < UNVALIDATED_POLL_INTERVAL);
    }
    polls.insert(key, std::time::Instant::now());
    true
}

/// Foreground editor reconciliation. Discovery/initial transfer remain the full
/// scan's responsibility; this path never creates or claims a remote namespace.
///
/// Paths must be relative and stay inside the project; anything else is
/// rejected. Files the project never shares (other file types, hidden
/// folders, device-local recovery drafts) may be open in a pane: they are
/// skipped, so they cannot block the chapters named alongside them.
pub async fn sync_editor_files(
    project_dir: &str,
    paths: Vec<String>,
) -> Result<SyncStatus, AppError> {
    if paths.len() > MAX_EDITOR_PATHS {
        return Err(AppError::InvalidInput(format!(
            "Expected at most {MAX_EDITOR_PATHS} editor paths"
        )));
    }
    let mut accepted = BTreeSet::new();
    for path in paths {
        if path.is_empty() || webdav::validate_remote_path(&path).is_err() {
            return Err(AppError::InvalidInput(
                "Editor sync paths must be relative paths inside the project".into(),
            ));
        }
        if is_project_content_path(Path::new(&path)) {
            accepted.insert(path);
        }
    }
    let paths = accepted;
    let mut status = SyncStatus {
        last_sync: None,
        files_uploaded: 0,
        files_downloaded: 0,
        errors: vec![],
        in_progress: false,
        adoptable_project_id: None,
        conflicts: vec![],
    };
    if paths.is_empty() {
        return Ok(status);
    }
    let project = std::fs::canonicalize(project_dir)?;
    let config = read_transfer_config(project_dir)?;
    let state = read_sync_state(project_dir)?;
    status.last_sync = state.last_sync_iso.clone();
    if !config.enabled {
        return Ok(status);
    }
    let root = Dir::open_ambient_dir(&project, ambient_authority())?;
    let Some((identity, _)) = read_local_identity(&root)? else {
        return Ok(status);
    };
    let binding = remote_binding(&config, &identity.project_id)?;
    // A fast poll must never interrupt initialization of an unverified binding.
    if state.remote_binding.as_deref() != Some(&binding) {
        return Ok(status);
    }
    let (client, auth, lease) = webdav_session(&config, None).await?;
    let mut config = config;
    config.webdav_url = webdav::application_url(&config.webdav_url, &config.remote_directory)?;
    let remote_base = format!("{REMOTE_ROOT}/{}", identity.project_id);
    let mut changed = false;
    // Remote versions seen by the probe. They only let the locked phase skip
    // re-downloading bytes the server then confirms (same strong ETag).
    let mut probed: HashMap<String, RemoteVersion> = HashMap::new();
    // Read-only polls take no lock and never make a full scan yield.
    for relative in &paths {
        if lease.as_ref().is_some_and(cloud::AccountLease::revoked) {
            return Err(cloud::account_changed());
        }
        let common = state.common_hashes.get(relative).map(String::as_str);
        let local_hash = match optional_local(&root, relative) {
            Ok(local) => local.as_deref().map(hash),
            // Being written right now: reconcile it under the lock.
            Err(_) => {
                changed = true;
                break;
            }
        };
        // A durable local save needs priority immediately, without first
        // waiting behind network discovery just to rediscover its old version.
        if local_hash.as_deref() != common {
            changed = true;
            break;
        }
        if !unvalidated_poll_due(
            &project,
            relative,
            state.remote_etags.contains_key(relative),
        ) {
            continue;
        }
        let remote = match current_remote_version(
            &client,
            &config,
            &remote_base,
            relative,
            &auth,
            baseline_version(&state, relative),
        )
        .await
        {
            Ok(remote) => remote,
            Err(error) => {
                let abort = is_host_transport_error(&error);
                status.errors.push(format!("Sync {relative}: {error}"));
                if abort {
                    return Ok(status);
                }
                continue;
            }
        };
        if remote.as_ref().map(|v| v.hash.as_str()) != common
            || remote.as_ref().and_then(|v| v.etag.as_deref())
                != state.remote_etags.get(relative).map(String::as_str)
        {
            changed = true;
            if let Some(version) = remote.filter(|v| v.etag.is_some() && v.bytes.is_some()) {
                probed.insert(relative.clone(), version);
            }
        }
    }
    if !changed {
        return Ok(status);
    }
    // The locked phase re-fetches every path and reports its own errors.
    status.errors.clear();
    // A full scan lets this request run between two files (it lists the remote
    // without the lock). Everything is re-read and re-validated under the
    // lock; the probe above authorizes no write.
    let lock = editor_lock(&project).await?;
    let config_now = read_transfer_config(project_dir)?;
    if !config_now.enabled || remote_binding(&config_now, &identity.project_id)? != binding {
        return Err(AppError::Custom(
            "Project sync binding changed; editor sync stopped".into(),
        ));
    }
    let mut state = read_sync_state(project_dir)?;
    if state.remote_binding.as_deref() != Some(&binding) {
        return Ok(status);
    }
    if lease.as_ref().is_some_and(cloud::AccountLease::revoked) {
        return Err(cloud::account_changed());
    }
    let (current_identity, bytes) = read_local_identity(&root)?
        .ok_or_else(|| AppError::Custom("Project identity is missing".into()))?;
    if current_identity != identity {
        return Err(AppError::Custom("Project identity changed".into()));
    }
    let identity_hash = hash(&bytes);
    // Prefer bytes the probe just fetched; else the current baseline.
    let known = |state: &SyncState, relative: &str| {
        probed
            .get(relative)
            .cloned()
            .or_else(|| baseline_version(state, relative))
    };
    let first_path = paths.first().expect("nonempty paths");
    let (remote_card, first_version) = tokio::join!(
        remote_identity(&client, &config, &remote_base, &auth),
        current_remote_version(
            &client,
            &config,
            &remote_base,
            first_path,
            &auth,
            known(&state, first_path.as_str()),
        ),
    );
    if remote_card?.as_ref() != Some(&identity) {
        return Err(AppError::Custom(
            "Remote project identity changed; editor sync stopped".into(),
        ));
    }
    let mut first_version = Some(first_version);
    let sync_dir = sync_dir_for_project(project_dir)?;
    let deleted_dir = sync_dir.join("deleted").join(run_id());
    let session = SyncSession {
        root: &root,
        project: &project,
        client: &client,
        config: &config,
        remote_base: &remote_base,
        identity_hash: &identity_hash,
        auth: &auth,
        deleted_dir: &deleted_dir,
        sync_dir: &sync_dir,
    };
    let mut stopped = false;
    let mut downloaded_paths: Vec<String> = Vec::new();
    for relative in &paths {
        if lease.as_ref().is_some_and(cloud::AccountLease::revoked) {
            return Err(cloud::account_changed());
        }
        let remote = match first_version.take() {
            Some(version) => version,
            None => {
                current_remote_version(
                    &client,
                    &config,
                    &remote_base,
                    relative,
                    &auth,
                    known(&state, relative.as_str()),
                )
                .await
            }
        };
        let remote = match remote {
            Ok(remote) => remote,
            Err(error) => {
                let abort = is_host_transport_error(&error);
                status.errors.push(format!("Sync {relative}: {error}"));
                if abort {
                    write_sync_state(project_dir, &state)?;
                    stopped = true;
                    break;
                }
                continue;
            }
        };
        let result = reconcile_prefetched_file(
            &session,
            relative,
            remote,
            state.common_hashes.get(relative).map(String::as_str),
            state.remote_etags.get(relative).map(String::as_str),
        )
        .await;
        if may_have_mutated(&result) {
            lock.record_mutation(relative);
        }
        match result {
            Ok((Transfer::Conflict, _)) => {
                status.conflicts.push(relative.clone());
                status
                    .errors
                    .push(format!("Sync {relative}: {CONFLICT_MESSAGE}"));
            }
            Ok((transfer, common)) => {
                match common {
                    Some(Common { hash, etag }) => {
                        state.common_hashes.insert(relative.clone(), hash);
                        match etag {
                            Some(etag) => {
                                state.remote_etags.insert(relative.clone(), etag);
                            }
                            None => {
                                state.remote_etags.remove(relative);
                            }
                        }
                    }
                    None => {
                        state.common_hashes.remove(relative);
                        state.remote_etags.remove(relative);
                    }
                }
                state.file_mod_times.remove(relative);
                match transfer {
                    Transfer::Uploaded | Transfer::DeletedRemote => status.files_uploaded += 1,
                    Transfer::Downloaded | Transfer::DeletedLocal => {
                        status.files_downloaded += 1;
                        if matches!(transfer, Transfer::Downloaded) {
                            downloaded_paths.push(relative.clone());
                        }
                    }
                    // Counted as a download too, so open editors reload it.
                    Transfer::Merged => {
                        status.files_uploaded += 1;
                        status.files_downloaded += 1;
                        downloaded_paths.push(relative.clone());
                    }
                    _ => {}
                }
            }
            Err(error) => {
                let abort = is_host_transport_error(&error);
                status.errors.push(format!("Sync {relative}: {error}"));
                if abort {
                    write_sync_state(project_dir, &state)?;
                    stopped = true;
                    break;
                }
            }
        }
        // Each path is independent; keep completed work even if a later one fails.
        write_sync_state(project_dir, &state)?;
    }
    // Hand the lock back before the closing check: it only reports.
    if !downloaded_paths.is_empty() {
        crate::services::file_tree_meta::apply_file_meta_times_for_paths_confined(
            &root,
            &downloaded_paths,
        );
    }
    drop(lock);
    if stopped {
        return Ok(status);
    }
    match remote_identity(&client, &config, &remote_base, &auth).await {
        Ok(ref remote) if remote.as_ref() == Some(&identity) => {}
        Ok(_) => {
            status
                .errors
                .push("Remote project identity changed during editor sync".into());
        }
        Err(error)
            if !status.errors.is_empty()
                || status.files_uploaded > 0
                || status.files_downloaded > 0 =>
        {
            status
                .errors
                .push(format!("Closing identity check: {error}"));
        }
        Err(error) => return Err(error),
    }
    Ok(status)
}

/// Explicitly join the namespace another device created for this project's
/// legacy tree. Only a local identity that was never published may be
/// replaced; the claim and the namespace's own card must both name `project_id`.
pub async fn adopt_legacy_identity(project_dir: &str, project_id: &str) -> Result<(), AppError> {
    let project = std::fs::canonicalize(project_dir)?;
    let _guard = sync_guard(&project).await?;
    let mut config = read_transfer_config(project_dir)?;
    let (client, auth, _lease) = webdav_session(&config, None).await?;
    config.webdav_url = webdav::application_url(&config.webdav_url, &config.remote_directory)?;
    let project_name = project_name(&project)?;
    let root = Dir::open_ambient_dir(&project, ambient_authority())?;
    if let Some((local, _)) = read_local_identity(&root)? {
        if local.project_id == project_id {
            return Ok(());
        }
        let local_base = format!("novelist-sync/{}", local.project_id);
        if remote_identity(&client, &config, &local_base, &auth)
            .await?
            .is_some()
            || !namespace_is_empty(&client, &config, &local_base, &auth).await?
        {
            return Err(AppError::Custom(
                "This copy's sync identity already owns remote data; it was not replaced".into(),
            ));
        }
    }
    let claim = fetch_identity(&client, &config, &legacy_claim_path(project_name), &auth)
        .await?
        .ok_or_else(|| {
            AppError::Custom(format!(
                "No device has migrated novelist/{project_name}; nothing to join"
            ))
        })?;
    if claim.project_id != project_id {
        return Err(AppError::Custom(
            "The migrated sync namespace changed; run sync again and review it before joining"
                .into(),
        ));
    }
    let base = format!("novelist-sync/{}", claim.project_id);
    if remote_identity(&client, &config, &base, &auth)
        .await?
        .as_ref()
        != Some(&claim)
    {
        return Err(AppError::Custom(
            "The migrated sync namespace has no matching identity; nothing was changed".into(),
        ));
    }
    let parent = webdav::confined_parent(&root, Path::new(LOCAL_IDENTITY_PATH), true)?;
    publish_identity(&parent, &serde_json::to_vec_pretty(&claim)?, true)
}

/// How to settle a file reported in `SyncStatus.conflicts`.
#[derive(Deserialize, Serialize, Type, Clone, Copy, Debug, PartialEq, Eq)]
pub enum ConflictResolution {
    /// Upload this device's copy over the remote one.
    #[serde(rename = "keep_local")]
    Local,
    /// Replace this device's copy with the remote one.
    #[serde(rename = "keep_remote")]
    Remote,
    /// Save the remote copy as a new file next to it, then upload this
    /// device's copy; the next sync shares both.
    #[serde(rename = "keep_both")]
    Both,
}

fn run_id() -> String {
    SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos()
        .to_string()
}

fn save_backup(dir: &Path, relative: &str, bytes: &[u8]) -> Result<(), AppError> {
    let path = dir.join(relative);
    std::fs::create_dir_all(
        path.parent()
            .ok_or_else(|| AppError::InvalidInput("Invalid sync filename".into()))?,
    )?;
    atomic_write_state(&path, bytes)
}

/// Store the remote version under a new, unused name beside the original.
fn save_remote_copy(root: &Dir, relative: &str, bytes: &[u8]) -> Result<String, AppError> {
    let path = Path::new(relative);
    let stem = path
        .file_stem()
        .and_then(|stem| stem.to_str())
        .ok_or_else(|| AppError::InvalidInput("Invalid sync filename".into()))?;
    let extension = path
        .extension()
        .and_then(|extension| extension.to_str())
        .ok_or_else(|| AppError::InvalidInput("Invalid sync filename".into()))?;
    let stamp = chrono_now_iso().replace(':', "").replace('T', " ");
    let stamp = stamp.trim_end_matches('Z');
    for attempt in 1..=100 {
        let suffix = if attempt == 1 {
            String::new()
        } else {
            format!(" {attempt}")
        };
        let name = format!("{stem} (remote {stamp}{suffix}).{extension}");
        let copy = match relative.rsplit_once('/') {
            Some((directory, _)) => format!("{directory}/{name}"),
            None => name,
        };
        if optional_local(root, &copy)?.is_some() {
            continue;
        }
        // `None` makes the commit fail rather than replace a file created meanwhile.
        commit_download(root, &copy, bytes, None)?;
        return Ok(copy);
    }
    Err(AppError::Custom(
        "No free name for the remote copy; rename the file first".into(),
    ))
}

/// Settle one conflicted file by explicit choice. The side being replaced is
/// first copied into app data (`conflicts/`), and every write is conditional
/// on exactly the versions just read: local bytes by hash, the remote by its
/// strong ETag. Returns the project-relative path of a kept remote copy.
pub async fn resolve_conflict(
    project_dir: &str,
    relative: &str,
    resolution: ConflictResolution,
) -> Result<Option<String>, AppError> {
    if relative.is_empty()
        || webdav::validate_remote_path(relative).is_err()
        || !is_project_content_path(Path::new(relative))
    {
        return Err(AppError::InvalidInput("Not a syncable project file".into()));
    }
    if resolution == ConflictResolution::Both && relative.starts_with(".novelist/") {
        return Err(AppError::InvalidInput(
            "Project settings cannot be kept twice; keep one version".into(),
        ));
    }
    let project = std::fs::canonicalize(project_dir)?;
    let _guard = sync_guard(&project).await?;
    let mut config = read_transfer_config(project_dir)?;
    if !config.enabled {
        return Err(AppError::Custom("Sync is not enabled".into()));
    }
    let (client, auth, lease) = webdav_session(&config, None).await?;
    let root = Dir::open_ambient_dir(&project, ambient_authority())?;
    let (identity, identity_bytes) = read_local_identity(&root)?
        .ok_or_else(|| AppError::Custom("This project has never been synced".into()))?;
    let identity_hash = hash(&identity_bytes);
    let binding = remote_binding(&config, &identity.project_id)?;
    config.webdav_url = webdav::application_url(&config.webdav_url, &config.remote_directory)?;
    let remote_base = format!("{REMOTE_ROOT}/{}", identity.project_id);
    if remote_identity(&client, &config, &remote_base, &auth)
        .await?
        .as_ref()
        != Some(&identity)
    {
        return Err(AppError::Custom(
            "Sync identity conflict: the remote folder no longer belongs to this project; nothing was changed".into(),
        ));
    }
    let mut state = read_sync_state(project_dir)?;
    if state.remote_binding != Some(binding) {
        return Err(AppError::Custom(
            "Sync this project with the current account before resolving conflicts".into(),
        ));
    }
    let remote_path = format!("{remote_base}/{relative}");
    let mut remote = webdav::get_file_if_exists(
        &client,
        &config.webdav_url,
        &remote_path,
        &auth,
        webdav::MAX_FILE_BYTES,
    )
    .await?;
    if resolution != ConflictResolution::Remote {
        if let Some(file) = remote.as_mut() {
            if file.etag.is_none() && file.weak_etag {
                let remote_hash = hash(&file.bytes);
                if optional_local(&root, relative)?
                    .as_deref()
                    .map(hash)
                    .as_deref()
                    != Some(remote_hash.as_str())
                {
                    file.etag = await_strong_etag(
                        &client,
                        &config.webdav_url,
                        &remote_path,
                        &auth,
                        &remote_hash,
                    )
                    .await?;
                    file.weak_etag = false;
                }
            }
        }
    }
    // A change of account stops here, before anything is written.
    if lease.as_ref().is_some_and(cloud::AccountLease::revoked) {
        return Err(cloud::account_changed());
    }
    let local = optional_local(&root, relative)?;
    let local_hash = local.as_deref().map(hash);
    let backup = sync_dir_for_project(project_dir)?
        .join("conflicts")
        .join(run_id());
    // Recorded before writing (still under the project lock), so even a
    // failed or partly applied resolution invalidates an outstanding listing.
    let priority = editor_priority(&project);
    priority.record_mutation(relative);
    let mut copy = None;
    let common_bytes: Option<Vec<u8>>;
    let common = match (local, local_hash, remote) {
        // Already identical: only the baseline was missing.
        (Some(_), Some(local_hash), Some(remote)) if local_hash == hash(&remote.bytes) => {
            common_bytes = Some(remote.bytes);
            Common {
                hash: local_hash,
                etag: remote.etag,
            }
        }
        (local, local_hash, Some(remote)) if resolution == ConflictResolution::Remote => {
            if let Some(bytes) = &local {
                save_backup(&backup.join("local"), relative, bytes)?;
            }
            let _settings_guard = settings_guard(&project, relative).await?;
            let _file_write_guard = file_write_guard(&project, relative).await?;
            assert_local_unchanged(&root, LOCAL_IDENTITY_PATH, Some(&identity_hash))?;
            commit_download(&root, relative, &remote.bytes, local_hash.as_deref())?;
            let common = Common {
                hash: hash(&remote.bytes),
                etag: remote.etag,
            };
            common_bytes = Some(remote.bytes);
            common
        }
        (_, _, None) if resolution == ConflictResolution::Remote => {
            return Err(AppError::Custom(
                "The remote copy no longer exists; keep this device's copy instead".into(),
            ))
        }
        (Some(bytes), Some(local_hash), remote) => {
            let condition = match &remote {
                None => webdav::PutCondition::Absent,
                Some(file) => {
                    save_backup(&backup.join("remote"), relative, &file.bytes)?;
                    if resolution == ConflictResolution::Both {
                        copy = Some(save_remote_copy(&root, relative, &file.bytes)?);
                    }
                    webdav::PutCondition::Matches(file.etag.as_deref().ok_or_else(|| {
                        AppError::Custom(
                            "Cannot safely replace remote file without a strong ETag".into(),
                        )
                    })?)
                }
            };
            ensure_remote_parents(&client, &config.webdav_url, &remote_path, &auth).await?;
            assert_local_unchanged(&root, relative, Some(&local_hash))?;
            assert_local_unchanged(&root, LOCAL_IDENTITY_PATH, Some(&identity_hash))?;
            common_bytes = Some(bytes.clone());
            let etag = webdav::put_bytes(
                &client,
                &config.webdav_url,
                &remote_path,
                bytes,
                &auth,
                condition,
            )
            .await?;
            Common {
                hash: local_hash,
                etag,
            }
        }
        _ => {
            return Err(AppError::Custom(
                "This device's copy no longer exists; keep the remote copy instead".into(),
            ))
        }
    };
    if let Some(copy) = &copy {
        priority.record_mutation(copy);
    }
    if let Some(bytes) = common_bytes {
        let sync_dir = sync_dir_for_project(project_dir)?;
        remember_merge_base(&sync_dir, relative, &bytes, true);
    }
    state.common_hashes.insert(relative.to_owned(), common.hash);
    match common.etag {
        Some(etag) => state.remote_etags.insert(relative.to_owned(), etag),
        None => state.remote_etags.remove(relative),
    };
    state.file_mod_times.remove(relative);
    write_sync_state(project_dir, &state)?;
    if resolution == ConflictResolution::Remote {
        crate::services::file_tree_meta::apply_file_meta_times_for_paths_confined(
            &root,
            &[relative.to_owned()],
        );
    }
    Ok(copy)
}

/// Get current time as ISO 8601 string (without external chrono crate)
#[allow(clippy::manual_is_multiple_of)]
/// Current UTC time as an ISO 8601 string (`2026-11-30T04:34:16Z`).
pub(crate) fn now_iso() -> String {
    chrono_now_iso()
}

fn chrono_now_iso() -> String {
    let now = SystemTime::now()
        .duration_since(SystemTime::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    // Convert epoch to ISO 8601 manually
    let secs_per_day = 86400u64;
    let mut days = now / secs_per_day;
    let day_secs = now % secs_per_day;
    let hours = day_secs / 3600;
    let minutes = (day_secs % 3600) / 60;
    let seconds = day_secs % 60;

    let mut year = 1970u64;
    loop {
        let days_in_year =
            if year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400)) {
                366
            } else {
                365
            };
        if days < days_in_year {
            break;
        }
        days -= days_in_year;
        year += 1;
    }
    let is_leap = year.is_multiple_of(4) && (!year.is_multiple_of(100) || year.is_multiple_of(400));
    let month_days = [
        31,
        if is_leap { 29 } else { 28 },
        31,
        30,
        31,
        30,
        31,
        31,
        30,
        31,
        30,
        31,
    ];
    let mut month = 0usize;
    while month < 12 && days >= month_days[month] {
        days -= month_days[month];
        month += 1;
    }
    let day = days + 1;
    month += 1;

    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        year, month, day, hours, minutes, seconds
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::webdav::test_server::DavServer;
    use serial_test::serial;

    const CHAPTER: &str = "第一段：城外的沙漠。\n\n第二段：黄尘千尺。\n\n第三段：雪落北京。\n";

    #[test]
    fn merge_text_combines_edits_to_different_cjk_paragraphs() {
        let ours = CHAPTER.replace("城外的沙漠", "城外的沙漠，风很大");
        let theirs = CHAPTER.replace("雪落北京", "大雪落满北京");
        let merged = merge_text(CHAPTER.as_bytes(), ours.as_bytes(), theirs.as_bytes()).unwrap();
        assert_eq!(
            merged,
            "第一段：城外的沙漠，风很大。\n\n第二段：黄尘千尺。\n\n第三段：大雪落满北京。\n"
        );
        // The same paragraph edited differently on both sides is a conflict.
        let theirs = CHAPTER.replace("城外的沙漠", "城外的荒漠");
        assert!(merge_text(CHAPTER.as_bytes(), ours.as_bytes(), theirs.as_bytes()).is_none());
        // Identical edits on both sides merge to that edit.
        assert_eq!(
            merge_text(CHAPTER.as_bytes(), ours.as_bytes(), ours.as_bytes()).as_deref(),
            Some(ours.as_str())
        );
        assert!(merge_text(b"a", b"\xff", b"b").is_none());
    }

    #[test]
    fn editor_merge_edits_touch_only_the_remote_paragraphs_in_utf16_offsets() {
        // A surrogate pair before the remote edit checks UTF-16 offsets.
        let base = "😀 开头\n\n用户正在写的段落\n\n远端段落\n\n结尾";
        let ours = base.replace("用户正在写的段落", "用户正在写的段落，还在继续");
        let theirs = base
            .replace("远端段落", "远端改过的段落")
            .replace("结尾", "新的结尾");
        let edits = editor_merge_edits(base, &ours, &theirs).unwrap();
        let caret = utf16_len("😀 开头\n\n用户正在写的段落，还在继续") as u32;
        assert!(edits.iter().all(|edit| edit.from > caret), "{edits:?}");
        assert_eq!(
            apply_text_edits(&ours, &edits).unwrap(),
            "😀 开头\n\n用户正在写的段落，还在继续\n\n远端改过的段落\n\n新的结尾"
        );
        assert_eq!(editor_merge_edits(base, &ours, base), Some(vec![]));
        let clash = base.replace("用户正在写的段落", "远端也改了这一段");
        assert_eq!(editor_merge_edits(base, &ours, &clash), None);
    }

    /// [regression] A project that once synced encrypted stays changeable:
    /// a lost policy blocks transfers to that folder and account only, never
    /// reading the settings (so sync can still be turned off or relinked).
    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn encryption_requirement_blocks_only_transfers_in_its_own_scope() {
        let fixture = SyncFixture::new();
        let config = read_sync_config(&fixture.project).unwrap();
        let mut state = read_sync_state(&fixture.project).unwrap();
        state.encryption_required = true;
        state.encryption_required_for = Some(encryption_scope(&config).unwrap());
        write_sync_state(&fixture.project, &state).unwrap();
        assert!(read_transfer_config(&fixture.project).is_err());
        assert!(read_sync_config(&fixture.project).is_ok());
        assert!(sync_editor_files(&fixture.project, vec!["a.md".into()])
            .await
            .is_err());
        // Pointed at another server or account: not this requirement's scope.
        state.encryption_required_for = Some("https://elsewhere.example/dav/\nsomeone".into());
        write_sync_state(&fixture.project, &state).unwrap();
        assert!(read_transfer_config(&fixture.project).is_ok());
    }

    /// [regression] Without strong ETags every receive check downloads the
    /// whole file; the per-second poll must not do that every second.
    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn receive_poll_without_etags_checks_at_most_every_thirty_seconds() {
        let fixture = SyncFixture::new();
        fixture.local_write("北京.md", CHAPTER.as_bytes());
        clean_sync(&fixture.project).await;
        fixture.server.state.lock().unwrap().no_etags = true;
        let mut state = read_sync_state(&fixture.project).unwrap();
        state.remote_etags.clear();
        write_sync_state(&fixture.project, &state).unwrap();
        let get = ("GET".to_owned(), fixture.remote_path("北京.md"));
        let before = fixture.received(&get);
        for _ in 0..3 {
            let result = sync_editor_files(&fixture.project, vec!["北京.md".into()])
                .await
                .unwrap();
            assert!(result.errors.is_empty(), "{:?}", result.errors);
        }
        assert_eq!(
            fixture.received(&get),
            before + 1,
            "one full download, not three"
        );
    }

    /// [regression] Typing continuously saves the file while its upload is in
    /// flight. That must not leave the remote advanced and the baseline
    /// behind (a conflict "edited on both devices" against itself).
    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn saving_again_during_an_upload_is_not_a_conflict() {
        let fixture = SyncFixture::new();
        fixture.local_write("北京.md", CHAPTER.as_bytes());
        clean_sync(&fixture.project).await;
        let first = CHAPTER.replace("雪落北京", "雪落北京，");
        let second = CHAPTER.replace("雪落北京", "雪落北京，城门");
        fixture.local_write("北京.md", first.as_bytes());
        let put = ("PUT".to_owned(), fixture.remote_path("北京.md"));
        fixture
            .server
            .state
            .lock()
            .unwrap()
            .stall
            .insert(put.clone());
        let project = fixture.project.clone();
        let editor =
            tokio::spawn(async move { sync_editor_files(&project, vec!["北京.md".into()]).await });
        // The first sync's upload was the first PUT.
        fixture.wait_received(&put, 2).await;
        fixture.local_write("北京.md", second.as_bytes());
        fixture.server.state.lock().unwrap().stall.remove(&put);
        let result = editor.await.unwrap().unwrap();
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(result.files_uploaded, 1);
        assert_eq!(fixture.remote("北京.md").unwrap(), first.as_bytes());
        assert_eq!(
            read_sync_state(&fixture.project).unwrap().common_hashes["北京.md"],
            hash(first.as_bytes())
        );
        // The newer save is simply ahead of the common version.
        let result = sync_editor_files(&fixture.project, vec!["北京.md".into()])
            .await
            .unwrap();
        assert!(result.conflicts.is_empty(), "{:?}", result.errors);
        assert_eq!(result.files_uploaded, 1);
        assert_eq!(fixture.remote("北京.md").unwrap(), second.as_bytes());
    }

    /// [regression] A project already stuck by the bug above: the remote holds
    /// this device's own unrecorded upload (it matches the stored base), the
    /// baseline is older, and the file has been edited further. That is a
    /// fast-forward, not a conflict.
    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn own_unrecorded_upload_fast_forwards_instead_of_conflicting() {
        let fixture = SyncFixture::new();
        fixture.local_write("北京.md", CHAPTER.as_bytes());
        clean_sync(&fixture.project).await;
        let stale = read_sync_state(&fixture.project).unwrap();
        let uploaded = CHAPTER.replace("雪落北京", "雪落北京，");
        fixture.local_write("北京.md", uploaded.as_bytes());
        let result = sync_editor_files(&fixture.project, vec!["北京.md".into()])
            .await
            .unwrap();
        assert_eq!(result.files_uploaded, 1, "{:?}", result.errors);
        // Lose the record of that upload, as the failed run did.
        write_sync_state(&fixture.project, &stale).unwrap();
        let typed = CHAPTER.replace("雪落北京", "雪落北京，城门大开");
        fixture.local_write("北京.md", typed.as_bytes());
        let result = sync_editor_files(&fixture.project, vec!["北京.md".into()])
            .await
            .unwrap();
        assert!(result.conflicts.is_empty(), "{:?}", result.errors);
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(fixture.remote("北京.md").unwrap(), typed.as_bytes());
        let path = Path::new(&fixture.project).join("北京.md");
        assert_eq!(std::fs::read_to_string(path).unwrap(), typed);
        assert_eq!(
            read_sync_state(&fixture.project).unwrap().common_hashes["北京.md"],
            hash(typed.as_bytes())
        );
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn concurrent_edits_to_different_paragraphs_merge_on_both_sides() {
        let fixture = SyncFixture::new();
        fixture.local_write("北京.md", CHAPTER.as_bytes());
        let result = perform_sync(&fixture.project).await.unwrap();
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        let local = CHAPTER.replace("城外的沙漠", "城外的沙漠，风很大");
        let remote = CHAPTER.replace("雪落北京", "大雪落满北京");
        let merged =
            "第一段：城外的沙漠，风很大。\n\n第二段：黄尘千尺。\n\n第三段：大雪落满北京。\n";
        fixture.local_write("北京.md", local.as_bytes());
        fixture.remote_write("北京.md", remote.as_bytes());
        let result = sync_editor_files(&fixture.project, vec!["北京.md".into()])
            .await
            .unwrap();
        assert!(result.conflicts.is_empty(), "{:?}", result.errors);
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!((result.files_uploaded, result.files_downloaded), (1, 1));
        let path = Path::new(&fixture.project).join("北京.md");
        assert_eq!(std::fs::read_to_string(&path).unwrap(), merged);
        let url = webdav::remote_url(
            &fixture.server.url,
            &format!("{}/北京.md", fixture.remote_base),
        )
        .unwrap();
        assert_eq!(
            fixture.server.state.lock().unwrap().files[url.path()],
            merged.as_bytes()
        );
        // Both originals are recoverable from the app-data backups.
        let backups = sync_dir_for_project(&fixture.project)
            .unwrap()
            .join("merged");
        let run = std::fs::read_dir(&backups)
            .unwrap()
            .next()
            .unwrap()
            .unwrap()
            .path();
        assert_eq!(
            std::fs::read_to_string(run.join("local/北京.md")).unwrap(),
            local
        );
        assert_eq!(
            std::fs::read_to_string(run.join("remote/北京.md")).unwrap(),
            remote
        );

        // The merged text is the new common version: the full scan merges the
        // next pair of non-overlapping edits as well.
        let local = merged.replace("黄尘千尺", "黄尘千尺雪");
        let remote = merged.replace("第一段", "序章");
        fixture.local_write("北京.md", local.as_bytes());
        fixture.remote_write("北京.md", remote.as_bytes());
        let result = perform_sync(&fixture.project).await.unwrap();
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            "序章：城外的沙漠，风很大。\n\n第二段：黄尘千尺雪。\n\n第三段：大雪落满北京。\n"
        );

        // Overlapping edits still stop with both copies untouched.
        let before = std::fs::read_to_string(&path).unwrap();
        fixture.local_write("北京.md", before.replace("序章", "楔子").as_bytes());
        fixture.remote_write("北京.md", before.replace("序章", "引子").as_bytes());
        let result = sync_editor_files(&fixture.project, vec!["北京.md".into()])
            .await
            .unwrap();
        assert_eq!(result.conflicts, vec!["北京.md"]);
        assert_eq!(
            std::fs::read_to_string(&path).unwrap(),
            before.replace("序章", "楔子")
        );
        assert_eq!(
            fixture.server.state.lock().unwrap().files[url.path()],
            before.replace("序章", "引子").as_bytes()
        );
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn merge_bases_are_seeded_for_files_synced_before_they_existed() {
        let fixture = SyncFixture::new();
        fixture.local_write("chapter.md", CHAPTER.as_bytes());
        clean_sync(&fixture.project).await;
        let bases = sync_dir_for_project(&fixture.project)
            .unwrap()
            .join(MERGE_BASES_DIR);
        std::fs::remove_dir_all(&bases).unwrap();
        // An ordinary sync with nothing to transfer re-creates the base.
        clean_sync(&fixture.project).await;
        assert!(merge_base_path(
            &sync_dir_for_project(&fixture.project).unwrap(),
            "chapter.md"
        )
        .exists());
        fixture.local_write("chapter.md", CHAPTER.replace("第一段", "一").as_bytes());
        fixture.remote_write("chapter.md", CHAPTER.replace("第三段", "三").as_bytes());
        let result = perform_sync(&fixture.project).await.unwrap();
        assert!(result.conflicts.is_empty(), "{:?}", result.errors);
        assert_eq!(
            std::fs::read_to_string(Path::new(&fixture.project).join("chapter.md")).unwrap(),
            CHAPTER.replace("第一段", "一").replace("第三段", "三")
        );
        // A stale base (not the baseline's bytes) is never used for a merge.
        std::fs::write(
            merge_base_path(
                &sync_dir_for_project(&fixture.project).unwrap(),
                "chapter.md",
            ),
            b"stale",
        )
        .unwrap();
        let current =
            std::fs::read_to_string(Path::new(&fixture.project).join("chapter.md")).unwrap();
        fixture.local_write("chapter.md", current.replace("一", "壹").as_bytes());
        fixture.remote_write("chapter.md", current.replace("三", "叁").as_bytes());
        let result = perform_sync(&fixture.project).await.unwrap();
        assert_eq!(result.conflicts, vec!["chapter.md"]);
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn editor_lane_uses_three_way_baselines_and_preserves_conflicting_cjk_edits() {
        let fixture = SyncFixture::new();
        fixture.local_write("章节.md", "原稿".as_bytes());
        let result = perform_sync(&fixture.project).await.unwrap();
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        fixture.local_write("章节.md", "电脑改稿".as_bytes());
        let result = sync_editor_files(&fixture.project, vec!["章节.md".into()])
            .await
            .unwrap();
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(result.files_uploaded, 1);
        fixture.remote_write("章节.md", "手机改稿".as_bytes());
        let result = sync_editor_files(&fixture.project, vec!["章节.md".into()])
            .await
            .unwrap();
        assert_eq!(result.files_downloaded, 1);
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(
            std::fs::read(Path::new(&fixture.project).join("章节.md")).unwrap(),
            "手机改稿".as_bytes()
        );
        fixture.local_write("章节.md", "电脑并发".as_bytes());
        fixture.remote_write("章节.md", "手机并发".as_bytes());
        let result = sync_editor_files(&fixture.project, vec!["章节.md".into()])
            .await
            .unwrap();
        assert_eq!(result.conflicts, vec!["章节.md"]);
        assert_eq!(
            std::fs::read(Path::new(&fixture.project).join("章节.md")).unwrap(),
            "电脑并发".as_bytes()
        );
        let url = webdav::remote_url(
            &fixture.server.url,
            &format!("{}/章节.md", fixture.remote_base),
        )
        .unwrap();
        assert_eq!(
            fixture.server.state.lock().unwrap().files[url.path()],
            "手机并发".as_bytes()
        );
        assert!(
            sync_editor_files(&fixture.project, vec!["../outside.md".into()])
                .await
                .is_err()
        );
        fixture.remove_remote_identity();
        let before = fixture
            .server
            .state
            .lock()
            .unwrap()
            .requests
            .iter()
            .filter(|r| r.method == "PUT")
            .count();
        assert!(sync_editor_files(&fixture.project, vec!["章节.md".into()])
            .await
            .is_err());
        let after = fixture
            .server
            .state
            .lock()
            .unwrap()
            .requests
            .iter()
            .filter(|r| r.method == "PUT")
            .count();
        assert_eq!(
            before, after,
            "Missing identity must prohibit every editor PUT"
        );
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn saved_edit_never_waits_for_discovery_and_the_scan_still_completes() {
        let fixture = SyncFixture::new();
        fixture.local_write("chapter.md", b"base");
        clean_sync(&fixture.project).await;
        // Changed on another device and never opened here.
        fixture.remote_write("other.md", "手机写的".as_bytes());
        let listing = fixture.listing_key();
        let before = fixture.received(&listing);
        fixture
            .server
            .state
            .lock()
            .unwrap()
            .stall
            .insert(listing.clone());
        let project = fixture.project.clone();
        let full = tokio::spawn(async move { perform_sync(&project).await });
        fixture.wait_received(&listing, before + 1).await;
        let unchanged = sync_editor_files(&fixture.project, vec!["chapter.md".into()])
            .await
            .unwrap();
        assert!(unchanged.errors.is_empty(), "{:?}", unchanged.errors);
        assert!(!full.is_finished(), "A read-only poll ended the full scan");
        // The listing is still pending: the save must not queue behind it.
        fixture.local_write("chapter.md", b"saved edit");
        let result = tokio::time::timeout(
            std::time::Duration::from_secs(1),
            sync_editor_files(&fixture.project, vec!["chapter.md".into()]),
        )
        .await
        .expect("a saved edit waited for full discovery")
        .unwrap();
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(result.files_uploaded, 1);
        assert_eq!(fixture.remote("chapter.md").unwrap(), b"saved edit");
        fixture.server.state.lock().unwrap().stall.remove(&listing);
        let full = full.await.unwrap().unwrap();
        // The scan was not discarded: it finished and reconciled the
        // non-visible file, with a single listing.
        assert!(full.errors.is_empty(), "{:?}", full.errors);
        assert!(!full.in_progress);
        assert!(full.last_sync.is_some());
        assert_eq!(full.files_downloaded, 1);
        assert_eq!(fixture.received(&listing), before + 1);
        assert_eq!(
            std::fs::read(Path::new(&fixture.project).join("other.md")).unwrap(),
            "手机写的".as_bytes()
        );
        // The scan resumed on top of the editor's baseline, never over it.
        let state = read_sync_state(&fixture.project).unwrap();
        assert_eq!(state.common_hashes["chapter.md"], hash(b"saved edit"));
        assert_eq!(
            state.remote_etags["chapter.md"],
            format!("\"{}\"", blake3::hash(b"saved edit").to_hex())
        );
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn stale_listing_never_retires_a_file_synced_during_discovery() {
        let fixture = SyncFixture::new();
        fixture.local_write("chapter.md", b"base");
        clean_sync(&fixture.project).await;
        fixture.local_write("新章.md", "刚写的新章".as_bytes());
        let listing = fixture.listing_key();
        let before = fixture.received(&listing);
        // The listing is computed now, without 新章.md, and delivered later.
        fixture
            .server
            .state
            .lock()
            .unwrap()
            .stall_reply
            .insert(listing.clone());
        let project = fixture.project.clone();
        let full = tokio::spawn(async move { perform_sync(&project).await });
        fixture.wait_received(&listing, before + 1).await;
        // Meanwhile the editor publishes the new chapter and its baseline.
        let published = tokio::time::timeout(
            std::time::Duration::from_secs(1),
            sync_editor_files(&fixture.project, vec!["新章.md".into()]),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(published.files_uploaded, 1, "{:?}", published.errors);
        fixture
            .server
            .state
            .lock()
            .unwrap()
            .stall_reply
            .remove(&listing);
        // Absent from the stale listing, equal to its baseline locally: without
        // per-path invalidation this reads as "deleted on the other device".
        let full = full.await.unwrap().unwrap();
        assert!(full.errors.is_empty(), "{:?}", full.errors);
        assert_eq!((full.files_uploaded, full.files_downloaded), (0, 0));
        assert_eq!(
            std::fs::read(Path::new(&fixture.project).join("新章.md")).unwrap(),
            "刚写的新章".as_bytes()
        );
        assert_eq!(fixture.remote("新章.md").unwrap(), "刚写的新章".as_bytes());
        assert_eq!(
            read_sync_state(&fixture.project).unwrap().common_hashes["新章.md"],
            hash("刚写的新章".as_bytes())
        );
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn identical_recreation_with_a_reused_etag_still_invalidates_a_stale_listing() {
        let fixture = SyncFixture::new();
        fixture.local_write("chapter.md", "同一段文字".as_bytes());
        clean_sync(&fixture.project).await;
        let original = read_sync_state(&fixture.project).unwrap();
        let (hash_before, etag_before) = (
            original.common_hashes["chapter.md"].clone(),
            original.remote_etags["chapter.md"].clone(),
        );
        // Another device deletes the chapter; the listing captures its absence
        // and is then held back.
        fixture
            .server
            .state
            .lock()
            .unwrap()
            .files
            .remove(&fixture.remote_path("chapter.md"));
        let listing = fixture.listing_key();
        let before = fixture.received(&listing);
        fixture
            .server
            .state
            .lock()
            .unwrap()
            .stall_reply
            .insert(listing.clone());
        let project = fixture.project.clone();
        let full = tokio::spawn(async move { perform_sync(&project).await });
        fixture.wait_received(&listing, before + 1).await;
        let chapter = Path::new(&fixture.project).join("chapter.md");
        // During that discovery the editor applies the deletion here...
        let retired = sync_editor_files(&fixture.project, vec!["chapter.md".into()])
            .await
            .unwrap();
        assert_eq!(retired.files_downloaded, 1, "{:?}", retired.errors);
        assert!(!chapter.exists());
        // ...then the writer restores the identical text, which the editor
        // publishes again. The server reuses the same strong ETag.
        fixture.local_write("chapter.md", "同一段文字".as_bytes());
        let republished = sync_editor_files(&fixture.project, vec!["chapter.md".into()])
            .await
            .unwrap();
        assert_eq!(republished.files_uploaded, 1, "{:?}", republished.errors);
        let state = read_sync_state(&fixture.project).unwrap();
        assert_eq!(
            (
                &state.common_hashes["chapter.md"],
                &state.remote_etags["chapter.md"]
            ),
            (&hash_before, &etag_before),
            "precondition: the baseline is byte-for-byte the pre-listing one"
        );
        fixture
            .server
            .state
            .lock()
            .unwrap()
            .stall_reply
            .remove(&listing);
        // The stale listing says "absent" and the local copy equals its
        // baseline: only the mutation journal shows that this is not a
        // remote deletion.
        let full = full.await.unwrap().unwrap();
        assert!(full.errors.is_empty(), "{:?}", full.errors);
        assert_eq!((full.files_uploaded, full.files_downloaded), (0, 0));
        assert_eq!(std::fs::read(&chapter).unwrap(), "同一段文字".as_bytes());
        assert_eq!(
            fixture.remote("chapter.md").unwrap(),
            "同一段文字".as_bytes()
        );
        let state = read_sync_state(&fixture.project).unwrap();
        assert_eq!(state.common_hashes["chapter.md"], hash_before);
        assert_eq!(state.remote_etags["chapter.md"], etag_before);
        // A later scan agrees and changes nothing.
        let again = clean_sync(&fixture.project).await;
        assert_eq!((again.files_uploaded, again.files_downloaded), (0, 0));
        assert!(chapter.exists());
    }

    #[test]
    fn mutation_journal_is_per_path_and_lives_only_with_its_listings() {
        let priority = Arc::new(EditorPriority::default());
        // Nobody is listing: nothing is retained.
        priority.record_mutation("early.md");
        assert!(priority.journal().mutated.is_empty());
        let first = ListingWatch::begin(&priority);
        priority.record_mutation("a.md");
        let second = ListingWatch::begin(&priority);
        priority.record_mutation("b.md");
        // Only the mutated paths are invalidated, not the whole project.
        assert!(first.mutated("a.md") && first.mutated("b.md"));
        assert!(!first.mutated("other.md") && !first.mutated("early.md"));
        // A mutation before a listing began does not concern that listing.
        assert!(!second.mutated("a.md") && second.mutated("b.md"));
        drop(first);
        // Only entries a remaining listing can still ask about are kept.
        assert_eq!(
            priority.journal().mutated.keys().collect::<Vec<_>>(),
            vec!["b.md"]
        );
        assert!(second.mutated("b.md"));
        drop(second);
        let journal = priority.journal();
        assert!(journal.mutated.is_empty() && journal.watches.is_empty());
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn editor_saves_preempt_a_read_only_transfer_and_the_scan_resumes() {
        let fixture = SyncFixture::new();
        fixture.local_write("chapter.md", b"base");
        clean_sync(&fixture.project).await;
        // Sorted: a-other.md, chapter.md, z-other.md (none of them visible).
        fixture.remote_write("a-other.md", b"first remote");
        fixture.remote_write("z-other.md", b"slow remote");
        let slow = ("GET".to_owned(), fixture.remote_path("z-other.md"));
        let listing = fixture.listing_key();
        let listed_before = fixture.received(&listing);
        fixture
            .server
            .state
            .lock()
            .unwrap()
            .stall
            .insert(slow.clone());
        let project = fixture.project.clone();
        let full = tokio::spawn(async move { perform_sync(&project).await });
        fixture.wait_received(&slow, 1).await;
        // A download in flight commits nothing yet: the save takes priority.
        fixture.local_write("chapter.md", b"save 1");
        let first = tokio::time::timeout(
            std::time::Duration::from_secs(1),
            sync_editor_files(&fixture.project, vec!["chapter.md".into()]),
        )
        .await
        .expect("a save waited for a read-only background download")
        .unwrap();
        assert_eq!(first.files_uploaded, 1, "{:?}", first.errors);
        fixture.server.state.lock().unwrap().stall.remove(&slow);
        // Sustained saves interleave with the rest of the scan.
        for round in 2..=4 {
            let text = format!("save {round}");
            fixture.local_write("chapter.md", text.as_bytes());
            let saved = tokio::time::timeout(
                std::time::Duration::from_secs(2),
                sync_editor_files(&fixture.project, vec!["chapter.md".into()]),
            )
            .await
            .unwrap()
            .unwrap();
            assert!(saved.errors.is_empty(), "{:?}", saved.errors);
        }
        let full = tokio::time::timeout(std::time::Duration::from_secs(5), full)
            .await
            .expect("full scan starved under editor saves")
            .unwrap()
            .unwrap();
        assert!(full.errors.is_empty(), "{:?}", full.errors);
        assert!(full.last_sync.is_some());
        assert_eq!(full.files_downloaded, 2);
        assert_eq!(
            fixture.received(&listing),
            listed_before + 1,
            "rediscovered"
        );
        for (name, bytes) in [
            ("a-other.md", b"first remote".as_slice()),
            ("z-other.md", b"slow remote".as_slice()),
        ] {
            assert_eq!(
                std::fs::read(Path::new(&fixture.project).join(name)).unwrap(),
                bytes
            );
        }
        assert_eq!(fixture.remote("chapter.md").unwrap(), b"save 4");
        assert_eq!(
            read_sync_state(&fixture.project).unwrap().common_hashes["chapter.md"],
            hash(b"save 4")
        );
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn editor_request_waits_for_an_in_flight_upload_instead_of_abandoning_it() {
        let fixture = SyncFixture::new();
        fixture.local_write("chapter.md", b"base");
        clean_sync(&fixture.project).await;
        // Sorted after chapter.md, so the scan has progressed when it uploads.
        fixture.local_write("z-local.md", b"local only");
        let put = ("PUT".to_owned(), fixture.remote_path("z-local.md"));
        fixture
            .server
            .state
            .lock()
            .unwrap()
            .stall
            .insert(put.clone());
        let project = fixture.project.clone();
        let full = tokio::spawn(async move { perform_sync(&project).await });
        fixture.wait_received(&put, 1).await;
        fixture.local_write("chapter.md", b"saved during upload");
        let project = fixture.project.clone();
        let editor =
            tokio::spawn(
                async move { sync_editor_files(&project, vec!["chapter.md".into()]).await },
            );
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
        assert!(
            !editor.is_finished() && !full.is_finished(),
            "the conditional PUT must complete before the editor runs"
        );
        fixture.server.state.lock().unwrap().stall.remove(&put);
        let editor = tokio::time::timeout(std::time::Duration::from_secs(2), editor)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(editor.files_uploaded, 1, "{:?}", editor.errors);
        let full = full.await.unwrap().unwrap();
        assert!(full.errors.is_empty(), "{:?}", full.errors);
        assert_eq!(full.files_uploaded, 1);
        // The completed PUT is recorded, so nothing is ambiguous afterwards.
        let state = read_sync_state(&fixture.project).unwrap();
        assert_eq!(state.common_hashes["z-local.md"], hash(b"local only"));
        assert_eq!(
            state.common_hashes["chapter.md"],
            hash(b"saved during upload")
        );
        assert_eq!(
            fixture
                .server
                .state
                .lock()
                .unwrap()
                .requests
                .iter()
                .filter(|r| r.method == "PUT" && r.path == put.1)
                .count(),
            1
        );
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn transfer_uses_the_callers_snapshot_and_never_writes_from_a_stale_one() {
        let fixture = SyncFixture::new();
        fixture.local_write("chapter.md", b"base");
        clean_sync(&fixture.project).await;
        let state = read_sync_state(&fixture.project).unwrap();
        let mut config = read_sync_config(&fixture.project).unwrap();
        let (client, auth, _lease) = webdav_session(&config, None).await.unwrap();
        config.webdav_url =
            webdav::application_url(&config.webdav_url, &config.remote_directory).unwrap();
        let project = PathBuf::from(&fixture.project);
        let root = Dir::open_ambient_dir(&project, ambient_authority()).unwrap();
        let identity_hash = hash(&project_identity(&root).unwrap().1);
        let deleted = tempfile::tempdir().unwrap();
        let session = SyncSession {
            root: &root,
            project: &project,
            client: &client,
            config: &config,
            remote_base: &fixture.remote_base,
            identity_hash: &identity_hash,
            auth: &auth,
            deleted_dir: deleted.path(),
            sync_dir: deleted.path(),
        };
        let baseline = state.common_hashes.get("chapter.md").map(String::as_str);
        let etag = state.remote_etags.get("chapter.md").map(String::as_str);
        let writes = || {
            fixture
                .server
                .state
                .lock()
                .unwrap()
                .requests
                .iter()
                .filter(|r| matches!(r.method.as_str(), "PUT" | "DELETE"))
                .count()
        };
        let before = writes();
        // The user saves after the caller took its snapshot.
        fixture.local_write("chapter.md", b"user edit");
        // Snapshot equal to the baseline (the cancellable, read-only case):
        // it must not record the newer bytes as reconciled.
        let read_only = sync_file(
            &session,
            "chapter.md",
            Some(b"base".to_vec()),
            Some(etag),
            baseline,
            etag,
            None,
        )
        .await;
        assert!(read_only.is_err());
        // A snapshot that would upload is re-checked before the PUT.
        let stale_edit = sync_file(
            &session,
            "chapter.md",
            Some(b"older edit".to_vec()),
            Some(etag),
            baseline,
            etag,
            None,
        )
        .await;
        assert!(stale_edit.is_err());
        assert_eq!(writes(), before);
        assert_eq!(fixture.remote("chapter.md").unwrap(), b"base");
        assert_eq!(
            std::fs::read(project.join("chapter.md")).unwrap(),
            b"user edit"
        );
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn editor_paths_skip_unshared_files_but_reject_escapes() {
        let fixture = SyncFixture::new();
        fixture.local_write("chapter.md", b"base");
        clean_sync(&fixture.project).await;
        fixture.local_write("chapter.md", "改过的章节".as_bytes());
        fixture.local_write("notes.yaml", b"outline: draft");
        fixture.local_write(".hidden/secret.md", b"hidden");
        fixture.local_write(".novelist/drafts/chapter.md.~recovery.draft.md", b"local");
        let unshared = [
            "notes.yaml",
            ".hidden/secret.md",
            ".novelist/drafts/chapter.md.~recovery.draft.md",
        ];
        // An unshared file open in another pane cannot block the chapter.
        let mixed = sync_editor_files(
            &fixture.project,
            unshared
                .iter()
                .map(|p| p.to_string())
                .chain(["chapter.md".to_string()])
                .collect(),
        )
        .await
        .unwrap();
        assert!(mixed.errors.is_empty(), "{:?}", mixed.errors);
        assert_eq!(mixed.files_uploaded, 1);
        assert_eq!(
            fixture.remote("chapter.md").unwrap(),
            "改过的章节".as_bytes()
        );
        for path in unshared {
            assert!(fixture.remote(path).is_none(), "{path} was uploaded");
        }
        // Only unshared files: a harmless no-op without any request.
        let requests = fixture.server.state.lock().unwrap().received.len();
        let none = sync_editor_files(
            &fixture.project,
            unshared.iter().map(|p| p.to_string()).collect(),
        )
        .await
        .unwrap();
        assert!(none.errors.is_empty());
        assert_eq!((none.files_uploaded, none.files_downloaded), (0, 0));
        assert_eq!(
            fixture.server.state.lock().unwrap().received.len(),
            requests
        );
        // Unsafe paths are rejected even next to valid chapters.
        for unsafe_path in [
            "../outside.md",
            "/etc/notes.md",
            "a//b.md",
            "a\\..\\b.md",
            "",
        ] {
            assert!(
                sync_editor_files(
                    &fixture.project,
                    vec!["chapter.md".into(), unsafe_path.into()]
                )
                .await
                .is_err(),
                "{unsafe_path:?} was accepted"
            );
        }
        assert_eq!(
            fixture.server.state.lock().unwrap().received.len(),
            requests
        );
    }

    struct SyncFixture {
        _data: tempfile::TempDir,
        _project: tempfile::TempDir,
        old_data: Option<std::ffi::OsString>,
        project: String,
        server: DavServer,
        remote_base: String,
    }

    impl SyncFixture {
        fn new() -> Self {
            let data = tempfile::tempdir().unwrap();
            let project_dir = tempfile::tempdir().unwrap();
            let project = project_dir
                .path()
                .canonicalize()
                .unwrap()
                .to_str()
                .unwrap()
                .to_string();
            let old_data = std::env::var_os("NOVELIST_SYNC_DATA_DIR");
            unsafe {
                std::env::set_var("NOVELIST_SYNC_DATA_DIR", data.path());
            }
            let server = DavServer::start();
            let config = SyncConfig {
                enabled: true,
                webdav_url: server.url.clone(),
                remote_directory: String::new(),
                username: "test".into(),
                password: "not-a-credential".into(),
                interval_minutes: 30,
                legacy_remote_acknowledged: false,
                cloud_account: false,
            };
            save_sync_config_to_disk(&project, &config).unwrap();
            let root = Dir::open_ambient_dir(&project, ambient_authority()).unwrap();
            let (identity, bytes) = project_identity(&root).unwrap();
            let remote_base = format!("novelist-sync/{}", identity.project_id);
            let fixture = Self {
                _data: data,
                _project: project_dir,
                old_data,
                project,
                server,
                remote_base,
            };
            fixture.remote_write(LOCAL_IDENTITY_PATH, &bytes);
            fixture
        }

        fn remote_path(&self, relative: &str) -> String {
            webdav::remote_url(
                &self.server.url,
                &format!("{}/{relative}", self.remote_base),
            )
            .unwrap()
            .path()
            .to_string()
        }

        fn local_write(&self, relative: &str, bytes: &[u8]) {
            let path = Path::new(&self.project).join(relative);
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, bytes).unwrap();
        }

        fn remote_write(&self, relative: &str, bytes: &[u8]) {
            self.remote_write_at(&self.remote_base, relative, bytes);
        }

        fn remote_write_at(&self, base: &str, relative: &str, bytes: &[u8]) {
            let path = webdav::remote_url(&self.server.url, &format!("{base}/{relative}"))
                .unwrap()
                .path()
                .to_string();
            let mut state = self.server.state.lock().unwrap();
            for (index, _) in path.match_indices('/').skip(1) {
                state.collections.insert(path[..index].to_string());
            }
            state.files.insert(path, bytes.to_vec());
        }

        fn configure_project(&self, path: &Path) -> String {
            std::fs::create_dir_all(path).unwrap();
            let project = path.canonicalize().unwrap().to_str().unwrap().to_string();
            save_sync_config_to_disk(&project, &read_sync_config(&self.project).unwrap()).unwrap();
            project
        }

        fn project_base(project: &str) -> String {
            let root = Dir::open_ambient_dir(project, ambient_authority()).unwrap();
            format!(
                "novelist-sync/{}",
                project_identity(&root).unwrap().0.project_id
            )
        }

        /// The PROPFIND that starts listing this project's namespace.
        fn listing_key(&self) -> (String, String) {
            let url = webdav::remote_url(&self.server.url, &self.remote_base).unwrap();
            ("PROPFIND".to_owned(), url.path().to_owned())
        }

        fn received(&self, key: &(String, String)) -> usize {
            self.server
                .state
                .lock()
                .unwrap()
                .received
                .iter()
                .filter(|request| *request == key)
                .count()
        }

        async fn wait_received(&self, key: &(String, String), count: usize) {
            let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(3);
            while self.received(key) < count {
                assert!(
                    tokio::time::Instant::now() < deadline,
                    "{key:?} was never requested"
                );
                tokio::time::sleep(std::time::Duration::from_millis(5)).await;
            }
        }

        fn remote(&self, relative: &str) -> Option<Vec<u8>> {
            self.server
                .state
                .lock()
                .unwrap()
                .files
                .get(&self.remote_path(relative))
                .cloned()
        }

        fn remove_remote_identity(&self) {
            self.server
                .state
                .lock()
                .unwrap()
                .files
                .remove(&self.remote_path(LOCAL_IDENTITY_PATH));
        }
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn inline_sync_creates_nested_application_roots_and_stops_on_creation_failure() {
        let fixture = SyncFixture::new();
        let mut config = read_sync_config(&fixture.project).unwrap();
        config.remote_directory = "作品/小说 Archive".into();
        save_sync_config_to_disk(&fixture.project, &config).unwrap();
        fixture.local_write("chapter.md", b"chapter");
        assert_eq!(clean_sync(&fixture.project).await.files_uploaded, 1);
        let file = webdav::remote_url(
            &fixture.server.url,
            &format!(
                "{}/{}/chapter.md",
                config.remote_directory, fixture.remote_base
            ),
        )
        .unwrap();
        assert_eq!(
            fixture.server.state.lock().unwrap().files[file.path()],
            b"chapter"
        );
        config.remote_directory = "Denied/Nested".into();
        save_sync_config_to_disk(&fixture.project, &config).unwrap();
        let denied = webdav::remote_url(&fixture.server.url, "Denied/Nested").unwrap();
        let before = fixture.server.state.lock().unwrap().files.clone();
        fixture
            .server
            .state
            .lock()
            .unwrap()
            .canned
            .insert(("MKCOL".into(), denied.path().into()), (403, Vec::new()));
        let status = perform_sync(&fixture.project).await.unwrap();
        assert!(status
            .errors
            .iter()
            .any(|error| error.starts_with("Application directory:")));
        assert_eq!(fixture.server.state.lock().unwrap().files, before);
    }

    #[test]
    fn new_sync_defaults_and_legacy_deserialization_keep_distinct_roots() {
        assert_eq!(SyncConfig::default().remote_directory, "Novelist");
        let legacy: SyncConfig = serde_json::from_value(serde_json::json!({"enabled":true,"webdav_url":"https://example.com/dav","username":"writer","password":"password","interval_minutes":30})).unwrap();
        assert_eq!(legacy.remote_directory, "");
        let mut custom = legacy.clone();
        custom.remote_directory = "Novelist".into();
        let id = "a".repeat(64);
        assert_ne!(
            remote_binding(&legacy, &id).unwrap(),
            remote_binding(&custom, &id).unwrap()
        );
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn nested_root_legacy_claims_and_adoption_never_use_endpoint_records() {
        let fixture = SyncFixture::new();
        let name = Path::new(&fixture.project)
            .file_name()
            .unwrap()
            .to_str()
            .unwrap();
        let directory = "Archives/小说";
        let mut config = read_sync_config(&fixture.project).unwrap();
        config.remote_directory = directory.into();
        save_sync_config_to_disk(&fixture.project, &config).unwrap();
        fixture.remote_write_at(
            &format!("{directory}/novelist/{name}"),
            "chapter.md",
            b"selected legacy",
        );
        let other_id = "f".repeat(64);
        fixture.remote_write_at(
            LEGACY_CLAIMS_DIR,
            &format!("{name}.json"),
            format!(r#"{{"schema_version":1,"project_id":"{other_id}"}}"#).as_bytes(),
        );
        fixture.local_write("chapter.md", b"selected legacy");
        let blocked = perform_sync(&fixture.project).await.unwrap();
        assert!(blocked
            .errors
            .iter()
            .any(|error| error.contains("Legacy WebDAV data")));
        acknowledge_legacy(&fixture.project);
        clean_sync(&fixture.project).await;
        let id = local_project_id(Path::new(&fixture.project))
            .unwrap()
            .unwrap();
        let selected_claim = webdav::remote_url(
            &fixture.server.url,
            &format!("{directory}/{LEGACY_CLAIMS_DIR}/{name}.json"),
        )
        .unwrap();
        assert_eq!(
            parse_project_id(&fixture.server.state.lock().unwrap().files[selected_claim.path()])
                .unwrap(),
            id
        );
        let parent = tempfile::tempdir().unwrap();
        let clone = fixture.configure_project(&parent.path().join(name));
        let blocked = perform_sync(&clone).await.unwrap();
        assert_eq!(blocked.adoptable_project_id.as_deref(), Some(id.as_str()));
        adopt_legacy_identity(&clone, &id).await.unwrap();
        clean_sync(&clone).await;
        assert_eq!(
            std::fs::read(Path::new(&clone).join("chapter.md")).unwrap(),
            b"selected legacy"
        );
        let outside_claim = webdav::remote_url(
            &fixture.server.url,
            &format!("{LEGACY_CLAIMS_DIR}/{name}.json"),
        )
        .unwrap();
        let state = fixture.server.state.lock().unwrap();
        assert_eq!(
            parse_project_id(&state.files[outside_claim.path()]).unwrap(),
            other_id
        );
        assert!(!state
            .requests
            .iter()
            .any(|request| request.path == outside_claim.path()));
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn same_name_projects_use_distinct_remote_identities() {
        let fixture = SyncFixture::new();
        let first = fixture.configure_project(&fixture._project.path().join("one/Novel"));
        let second = fixture.configure_project(&fixture._project.path().join("two/Novel"));
        std::fs::write(Path::new(&first).join("chapter.md"), b"first project").unwrap();
        std::fs::write(Path::new(&second).join("chapter.md"), b"second project").unwrap();
        for project in [&first, &second] {
            let status = perform_sync(project).await.unwrap();
            assert!(status.errors.is_empty(), "{:?}", status.errors);
            assert_eq!((status.files_uploaded, status.files_downloaded), (1, 0));
        }
        let first_base = SyncFixture::project_base(&first);
        let second_base = SyncFixture::project_base(&second);
        assert_ne!(first_base, second_base);
        fixture.remote_write_at(&first_base, "first-only.md", b"only first");
        let status = perform_sync(&second).await.unwrap();
        assert!(status.errors.is_empty(), "{:?}", status.errors);
        assert!(!Path::new(&second).join("first-only.md").exists());
        let state = fixture.server.state.lock().unwrap();
        for (base, expected) in [
            (&first_base, b"first project".as_slice()),
            (&second_base, b"second project".as_slice()),
        ] {
            let path =
                webdav::remote_url(&fixture.server.url, &format!("{base}/chapter.md")).unwrap();
            assert_eq!(state.files[path.path()], expected);
        }
        assert!(
            state
                .requests
                .iter()
                .filter(|request| request.method == "PUT"
                    && request.path.ends_with(LOCAL_IDENTITY_PATH))
                .all(
                    |request| request.headers.get("if-none-match").map(String::as_str) == Some("*")
                )
        );
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn copied_project_keeps_identity_and_syncs_both_directions() {
        let fixture = SyncFixture::new();
        fixture.local_write("chapter.md", b"baseline");
        assert!(perform_sync(&fixture.project)
            .await
            .unwrap()
            .errors
            .is_empty());
        let destination = tempfile::tempdir().unwrap();
        let copied = fixture.configure_project(&destination.path().join("renamed-project"));
        std::fs::create_dir_all(Path::new(&copied).join(".novelist")).unwrap();
        std::fs::copy(
            Path::new(&fixture.project).join(LOCAL_IDENTITY_PATH),
            Path::new(&copied).join(LOCAL_IDENTITY_PATH),
        )
        .unwrap();
        std::fs::write(Path::new(&copied).join("chapter.md"), b"baseline").unwrap();
        assert_eq!(SyncFixture::project_base(&copied), fixture.remote_base);
        assert!(perform_sync(&copied).await.unwrap().errors.is_empty());
        std::fs::write(Path::new(&copied).join("chapter.md"), b"copied device edit").unwrap();
        fixture.remote_write("remote-only.md", b"from original device");
        let status = perform_sync(&copied).await.unwrap();
        assert!(status.errors.is_empty(), "{:?}", status.errors);
        assert_eq!((status.files_uploaded, status.files_downloaded), (1, 1));
        assert_eq!(
            std::fs::read(Path::new(&copied).join("remote-only.md")).unwrap(),
            b"from original device"
        );
        assert_eq!(
            fixture.server.state.lock().unwrap().files[&fixture.remote_path("chapter.md")],
            b"copied device edit"
        );
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn legacy_data_requires_explicit_manual_migration_and_is_never_modified() {
        let fixture = SyncFixture::new();
        fixture.remove_remote_identity();
        let legacy_base = format!(
            "novelist/{}",
            Path::new(&fixture.project)
                .file_name()
                .unwrap()
                .to_str()
                .unwrap()
        );
        fixture.remote_write_at(&legacy_base, "old-only.md", b"legacy content");
        fixture.local_write("chapter.md", b"local content");
        let identity =
            std::fs::read(Path::new(&fixture.project).join(LOCAL_IDENTITY_PATH)).unwrap();
        for _ in 0..2 {
            let status = perform_sync(&fixture.project).await.unwrap();
            assert_eq!((status.files_uploaded, status.files_downloaded), (0, 0));
            assert!(status
                .errors
                .iter()
                .any(|error| error.contains("Legacy WebDAV data")
                    && error.contains("Back up")
                    && error.contains("acknowledgement")));
            assert!(!Path::new(&fixture.project).join("old-only.md").exists());
            assert!(!fixture
                .server
                .state
                .lock()
                .unwrap()
                .files
                .contains_key(&fixture.remote_path(LOCAL_IDENTITY_PATH)));
            assert!(read_sync_state(&fixture.project)
                .unwrap()
                .last_sync_iso
                .is_none());
        }
        // The user reviews and explicitly copies the correct legacy data locally.
        fixture.local_write("old-only.md", b"legacy content");
        let mut config = read_sync_config(&fixture.project).unwrap();
        config.legacy_remote_acknowledged = true;
        save_sync_config_to_disk(&fixture.project, &config).unwrap();
        let status = perform_sync(&fixture.project).await.unwrap();
        assert!(status.errors.is_empty(), "{:?}", status.errors);
        assert_eq!((status.files_uploaded, status.files_downloaded), (2, 0));
        assert_eq!(
            std::fs::read(Path::new(&fixture.project).join(LOCAL_IDENTITY_PATH)).unwrap(),
            identity
        );
        let legacy_path =
            webdav::remote_url(&fixture.server.url, &format!("{legacy_base}/old-only.md")).unwrap();
        let state = fixture.server.state.lock().unwrap();
        assert_eq!(state.files[legacy_path.path()], b"legacy content");
        assert_eq!(
            state.files[&fixture.remote_path("old-only.md")],
            b"legacy content"
        );
        assert!(!state.requests.iter().any(|request| request
            .path
            .starts_with(legacy_path.path().rsplit_once('/').unwrap().0)
            && matches!(request.method.as_str(), "GET" | "PUT" | "DELETE")));
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn empty_legacy_collection_does_not_require_acknowledgement() {
        let fixture = SyncFixture::new();
        fixture.remove_remote_identity();
        let legacy_base = format!(
            "novelist/{}",
            Path::new(&fixture.project)
                .file_name()
                .unwrap()
                .to_str()
                .unwrap()
        );
        fixture.remote_write_at(&legacy_base, "placeholder.md", b"");
        let placeholder = webdav::remote_url(
            &fixture.server.url,
            &format!("{legacy_base}/placeholder.md"),
        )
        .unwrap();
        fixture
            .server
            .state
            .lock()
            .unwrap()
            .files
            .remove(placeholder.path());
        fixture.local_write("chapter.md", b"new project");
        let status = perform_sync(&fixture.project).await.unwrap();
        assert!(status.errors.is_empty(), "{:?}", status.errors);
        assert_eq!(status.files_uploaded, 1);
        assert!(
            !read_sync_config(&fixture.project)
                .unwrap()
                .legacy_remote_acknowledged
        );
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn remote_identity_conflict_and_missing_marker_fail_closed() {
        let fixture = SyncFixture::new();
        fixture.local_write("local.md", b"local");
        fixture.remote_write("remote.md", b"remote");
        let mut conflicting = parse_identity(
            &std::fs::read(Path::new(&fixture.project).join(LOCAL_IDENTITY_PATH)).unwrap(),
        )
        .unwrap();
        let replacement = if conflicting.project_id.starts_with('0') {
            "1"
        } else {
            "0"
        };
        conflicting.project_id.replace_range(..1, replacement);
        fixture.remote_write(
            LOCAL_IDENTITY_PATH,
            &serde_json::to_vec(&conflicting).unwrap(),
        );
        for missing in [false, true] {
            if missing {
                fixture.remove_remote_identity();
            }
            fixture.server.state.lock().unwrap().requests.clear();
            let before = fixture.server.state.lock().unwrap().files.clone();
            let status = perform_sync(&fixture.project).await.unwrap();
            assert_eq!((status.files_uploaded, status.files_downloaded), (0, 0));
            assert!(!status.errors.is_empty());
            assert!(!Path::new(&fixture.project).join("remote.md").exists());
            let state = fixture.server.state.lock().unwrap();
            assert_eq!(state.files, before);
            assert!(!state
                .requests
                .iter()
                .any(|request| matches!(request.method.as_str(), "PUT" | "DELETE")));
        }
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn identity_sidecars_are_bounded_and_contain_no_credentials() {
        let fixture = SyncFixture::new();
        let local = std::fs::read(Path::new(&fixture.project).join(LOCAL_IDENTITY_PATH)).unwrap();
        let json: serde_json::Value = serde_json::from_slice(&local).unwrap();
        assert_eq!(json.as_object().unwrap().len(), 2);
        assert!(json.get("project_id").is_some());
        assert!(!String::from_utf8_lossy(&local).contains("not-a-credential"));
        assert_eq!(
            fixture.server.state.lock().unwrap().files[&fixture.remote_path(LOCAL_IDENTITY_PATH)],
            local
        );
        fixture.remote_write(LOCAL_IDENTITY_PATH, &vec![b' '; MAX_IDENTITY_BYTES + 1]);
        fixture.local_write("chapter.md", b"must not upload");
        let status = perform_sync(&fixture.project).await.unwrap();
        assert!(status
            .errors
            .iter()
            .any(|error| error.contains("size limit")));
        assert_eq!((status.files_uploaded, status.files_downloaded), (0, 0));
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn legacy_baselines_cannot_authorize_new_namespace_overwrites() {
        let fixture = SyncFixture::new();
        fixture.local_write("chapter.md", b"local version");
        fixture.remote_write("chapter.md", b"remote version");
        let mut legacy = SyncState::default();
        legacy
            .common_hashes
            .insert("chapter.md".into(), hash(b"remote version"));
        write_sync_state(&fixture.project, &legacy).unwrap();
        let status = perform_sync(&fixture.project).await.unwrap();
        assert!(status.errors.iter().any(|error| error.contains("Conflict")));
        assert_eq!((status.files_uploaded, status.files_downloaded), (0, 0));
        assert_eq!(
            fixture.server.state.lock().unwrap().files[&fixture.remote_path("chapter.md")],
            b"remote version"
        );
        assert!(read_sync_state(&fixture.project)
            .unwrap()
            .common_hashes
            .is_empty());
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn local_identity_changed_during_get_blocks_download_and_baseline_commit() {
        let fixture = SyncFixture::new();
        fixture.local_write("chapter.md", b"baseline");
        assert!(perform_sync(&fixture.project)
            .await
            .unwrap()
            .errors
            .is_empty());
        let baseline = read_sync_state(&fixture.project).unwrap().common_hashes;
        fixture.remote_write("chapter.md", b"remote edit");
        let identity_path = Path::new(&fixture.project).join(LOCAL_IDENTITY_PATH);
        let mut identity = parse_identity(&std::fs::read(&identity_path).unwrap()).unwrap();
        let replacement = if identity.project_id.starts_with('0') {
            "1"
        } else {
            "0"
        };
        identity.project_id.replace_range(..1, replacement);
        fixture.server.state.lock().unwrap().edit_local = Some((
            "GET".into(),
            fixture.remote_path("chapter.md"),
            identity_path,
            serde_json::to_vec(&identity).unwrap(),
        ));
        let status = perform_sync(&fixture.project).await.unwrap();
        assert!(!status.errors.is_empty());
        assert_eq!((status.files_uploaded, status.files_downloaded), (0, 0));
        assert_eq!(
            std::fs::read(Path::new(&fixture.project).join("chapter.md")).unwrap(),
            b"baseline"
        );
        assert_eq!(
            read_sync_state(&fixture.project).unwrap().common_hashes,
            baseline
        );
    }

    #[test]
    fn legacy_sync_config_defaults_to_unacknowledged() {
        let config: SyncConfig = serde_json::from_str(r#"{"enabled":true,"webdav_url":"https://example.com","username":"user","password":"secret","interval_minutes":30}"#).unwrap();
        assert!(!config.legacy_remote_acknowledged);
    }

    #[cfg(unix)]
    #[test]
    fn identity_creation_never_follows_symlinks_or_replaces_invalid_identity() {
        let project = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::os::unix::fs::symlink(outside.path(), project.path().join(".novelist")).unwrap();
        let root = Dir::open_ambient_dir(project.path(), ambient_authority()).unwrap();
        assert!(project_identity(&root).is_err());
        assert!(!outside.path().join("sync-identity.json").exists());
        std::fs::remove_file(project.path().join(".novelist")).unwrap();
        std::fs::create_dir(project.path().join(".novelist")).unwrap();
        std::fs::write(outside.path().join("sync-identity.json"), b"outside").unwrap();
        std::os::unix::fs::symlink(
            outside.path().join("sync-identity.json"),
            project.path().join(LOCAL_IDENTITY_PATH),
        )
        .unwrap();
        assert!(project_identity(&root).is_err());
        assert_eq!(
            std::fs::read(outside.path().join("sync-identity.json")).unwrap(),
            b"outside"
        );
        std::fs::remove_file(project.path().join(LOCAL_IDENTITY_PATH)).unwrap();
        std::fs::write(
            project.path().join(LOCAL_IDENTITY_PATH),
            b"damaged identity",
        )
        .unwrap();
        assert!(project_identity(&root).is_err());
        assert_eq!(
            std::fs::read(project.path().join(LOCAL_IDENTITY_PATH)).unwrap(),
            b"damaged identity"
        );
    }

    impl Drop for SyncFixture {
        fn drop(&mut self) {
            unsafe {
                if let Some(old) = &self.old_data {
                    std::env::set_var("NOVELIST_SYNC_DATA_DIR", old);
                } else {
                    std::env::remove_var("NOVELIST_SYNC_DATA_DIR");
                }
            }
        }
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn unresolved_conflict_survives_two_sync_passes_and_preserves_both_sides() {
        let fixture = SyncFixture::new();
        fixture.local_write("chapter.md", b"baseline");
        fixture.remote_write("chapter.md", b"baseline");
        assert!(perform_sync(&fixture.project)
            .await
            .unwrap()
            .errors
            .is_empty());
        let baseline = read_sync_state(&fixture.project).unwrap().common_hashes;
        fixture.local_write("chapter.md", b"local edit");
        fixture.remote_write("chapter.md", b"remote edit");
        for _ in 0..2 {
            let status = perform_sync(&fixture.project).await.unwrap();
            assert_eq!(status.files_uploaded, 0);
            assert_eq!(status.files_downloaded, 0);
            assert!(status
                .errors
                .iter()
                .any(|error| error.contains("Conflict") && error.contains("chapter.md")));
            assert_eq!(
                std::fs::read(Path::new(&fixture.project).join("chapter.md")).unwrap(),
                b"local edit"
            );
            assert_eq!(
                fixture.server.state.lock().unwrap().files[&fixture.remote_path("chapter.md")],
                b"remote edit"
            );
            assert_eq!(
                read_sync_state(&fixture.project).unwrap().common_hashes,
                baseline
            );
        }
        // Explicitly making the two versions equal resolves the conflict.
        fixture.local_write("chapter.md", b"remote edit");
        assert!(perform_sync(&fixture.project)
            .await
            .unwrap()
            .errors
            .is_empty());
        assert_eq!(
            read_sync_state(&fixture.project).unwrap().common_hashes["chapter.md"],
            hash(b"remote edit")
        );
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn nested_cjk_product_documents_and_metadata_sync_both_directions() {
        let fixture = SyncFixture::new();
        fixture.local_write("卷一/角色#%/人物.canvas", b"canvas");
        fixture.local_write(".novelist/project.toml", b"name = 'novel'");
        fixture.local_write(".novelist/credentials.json", b"never upload");
        fixture.remote_write("卷二/章节#%/第一章.litstudy", b"study");
        fixture.remote_write("卷二/章节#%/计划.kanban", b"board");
        fixture.remote_write(".novelist/literary-study.json", b"{}");
        fixture.remote_write(".novelist/publish.json", b"never download");
        let first = perform_sync(&fixture.project).await.unwrap();
        assert!(first.errors.is_empty(), "{:?}", first.errors);
        assert_eq!(first.files_uploaded, 2);
        assert_eq!(first.files_downloaded, 3);
        assert_eq!(
            std::fs::read(Path::new(&fixture.project).join("卷二/章节#%/第一章.litstudy")).unwrap(),
            b"study"
        );
        assert!(!Path::new(&fixture.project)
            .join(".novelist/publish.json")
            .exists());
        assert!(!fixture
            .server
            .state
            .lock()
            .unwrap()
            .files
            .contains_key(&fixture.remote_path(".novelist/credentials.json")));
        let second = perform_sync(&fixture.project).await.unwrap();
        assert!(second.errors.is_empty(), "{:?}", second.errors);
        assert_eq!((second.files_uploaded, second.files_downloaded), (0, 0));
        fixture.local_write("卷一/角色#%/人物.canvas", b"edited canvas");
        fixture.remote_write("卷二/章节#%/第一章.litstudy", b"edited study");
        let third = perform_sync(&fixture.project).await.unwrap();
        assert!(third.errors.is_empty(), "{:?}", third.errors);
        assert_eq!((third.files_uploaded, third.files_downloaded), (1, 1));
        assert_eq!(
            std::fs::read(Path::new(&fixture.project).join("卷二/章节#%/第一章.litstudy")).unwrap(),
            b"edited study"
        );
        assert_eq!(
            fixture.server.state.lock().unwrap().files
                [&fixture.remote_path("卷一/角色#%/人物.canvas")],
            b"edited canvas"
        );
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn failed_transfer_preserves_baseline_and_retries_without_blessing_local_edits() {
        let fixture = SyncFixture::new();
        fixture.local_write("chapter.md", b"baseline");
        fixture.remote_write("chapter.md", b"baseline");
        perform_sync(&fixture.project).await.unwrap();
        fixture.local_write("chapter.md", b"to upload");
        let remote = fixture.remote_path("chapter.md");
        fixture
            .server
            .state
            .lock()
            .unwrap()
            .fail
            .insert(("PUT".into(), remote.clone()));
        for _ in 0..2 {
            assert!(!perform_sync(&fixture.project)
                .await
                .unwrap()
                .errors
                .is_empty());
            assert_eq!(
                read_sync_state(&fixture.project).unwrap().common_hashes["chapter.md"],
                hash(b"baseline")
            );
            assert_eq!(
                fixture.server.state.lock().unwrap().files[&remote],
                b"baseline"
            );
        }
        fixture.server.state.lock().unwrap().fail.clear();
        fixture.server.state.lock().unwrap().edit_local = Some((
            "PUT".into(),
            remote.clone(),
            Path::new(&fixture.project).join("chapter.md"),
            b"edited during transfer".to_vec(),
        ));
        // The uploaded bytes become the baseline; the edit made meanwhile is
        // not blessed, it is ahead of that version and uploads next time.
        let result = perform_sync(&fixture.project).await.unwrap();
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert_eq!(
            read_sync_state(&fixture.project).unwrap().common_hashes["chapter.md"],
            hash(b"to upload")
        );
        assert_eq!(
            fixture.server.state.lock().unwrap().files[&remote],
            b"to upload"
        );
        assert_eq!(
            std::fs::read(Path::new(&fixture.project).join("chapter.md")).unwrap(),
            b"edited during transfer"
        );
        let result = perform_sync(&fixture.project).await.unwrap();
        assert!(result.errors.is_empty(), "{:?}", result.errors);
        assert!(result.conflicts.is_empty());
        assert_eq!(
            fixture.server.state.lock().unwrap().files[&remote],
            b"edited during transfer"
        );
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn download_does_not_overwrite_an_edit_made_during_get() {
        let fixture = SyncFixture::new();
        fixture.local_write("chapter.md", b"baseline");
        fixture.remote_write("chapter.md", b"baseline");
        perform_sync(&fixture.project).await.unwrap();
        fixture.remote_write("chapter.md", b"remote edit");
        fixture.server.state.lock().unwrap().edit_local = Some((
            "GET".into(),
            fixture.remote_path("chapter.md"),
            Path::new(&fixture.project).join("chapter.md"),
            b"late local edit".to_vec(),
        ));
        assert!(!perform_sync(&fixture.project)
            .await
            .unwrap()
            .errors
            .is_empty());
        assert_eq!(
            std::fs::read(Path::new(&fixture.project).join("chapter.md")).unwrap(),
            b"late local edit"
        );
        assert_eq!(
            read_sync_state(&fixture.project).unwrap().common_hashes["chapter.md"],
            hash(b"baseline")
        );
    }

    #[cfg(unix)]
    #[test]
    fn local_discovery_and_download_reject_symlink_ancestors() {
        let project = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        std::fs::write(outside.path().join("chapter.md"), b"outside").unwrap();
        std::os::unix::fs::symlink(outside.path(), project.path().join("linked")).unwrap();
        let root = Dir::open_ambient_dir(project.path(), ambient_authority()).unwrap();
        assert!(collect_local_files(&root).is_err());
        assert!(commit_download(&root, "linked/chapter.md", b"remote", None).is_err());
        assert_eq!(
            std::fs::read(outside.path().join("chapter.md")).unwrap(),
            b"outside"
        );
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn stalled_sync_request_times_out_and_releases_project_lock() {
        let fixture = SyncFixture::new();
        fixture.local_write("chapter.md", b"baseline");
        fixture.remote_write("chapter.md", b"baseline");
        let remote = fixture.remote_path("chapter.md");
        fixture
            .server
            .state
            .lock()
            .unwrap()
            .stall
            .insert(("GET".into(), remote));
        let status =
            tokio::time::timeout(webdav::REQUEST_TIMEOUT * 3, perform_sync(&fixture.project))
                .await
                .expect("stalled request must finish before outer watchdog")
                .unwrap();
        assert!(!status.errors.is_empty());
        assert!(read_sync_state(&fixture.project)
            .unwrap()
            .common_hashes
            .is_empty());
        fixture.server.state.lock().unwrap().stall.clear();
        let retried =
            tokio::time::timeout(webdav::REQUEST_TIMEOUT * 3, perform_sync(&fixture.project))
                .await
                .expect("sync lock must be usable after timeout")
                .unwrap();
        assert!(retried.errors.is_empty(), "{:?}", retried.errors);
        assert_eq!(
            read_sync_state(&fixture.project).unwrap().common_hashes["chapter.md"],
            hash(b"baseline")
        );
    }

    fn remote_has(fixture: &SyncFixture, relative: &str) -> bool {
        fixture
            .server
            .state
            .lock()
            .unwrap()
            .files
            .contains_key(&fixture.remote_path(relative))
    }

    fn acknowledge_legacy(project: &str) {
        let mut config = read_sync_config(project).unwrap();
        config.legacy_remote_acknowledged = true;
        save_sync_config_to_disk(project, &config).unwrap();
    }

    async fn clean_sync(project: &str) -> SyncStatus {
        let status = perform_sync(project).await.unwrap();
        assert!(status.errors.is_empty(), "{:?}", status.errors);
        status
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn local_deletion_removes_the_unchanged_remote_copy() {
        let fixture = SyncFixture::new();
        fixture.local_write("chapter.md", b"baseline");
        fixture.local_write("keep.md", b"keep");
        clean_sync(&fixture.project).await;
        std::fs::remove_file(Path::new(&fixture.project).join("chapter.md")).unwrap();

        let status = clean_sync(&fixture.project).await;
        assert_eq!((status.files_uploaded, status.files_downloaded), (1, 0));
        assert!(!remote_has(&fixture, "chapter.md"));
        assert!(remote_has(&fixture, "keep.md"));
        {
            let state = fixture.server.state.lock().unwrap();
            let delete = state
                .requests
                .iter()
                .find(|request| request.method == "DELETE")
                .unwrap();
            // Conditional on the version the baseline recorded.
            assert_eq!(
                delete.headers["if-match"],
                format!("\"{}\"", hash(b"baseline"))
            );
        }
        let saved = read_sync_state(&fixture.project).unwrap();
        assert!(!saved.common_hashes.contains_key("chapter.md"));
        assert!(!saved.remote_etags.contains_key("chapter.md"));
        // Nothing comes back on later syncs.
        let status = clean_sync(&fixture.project).await;
        assert_eq!((status.files_uploaded, status.files_downloaded), (0, 0));
        assert!(!Path::new(&fixture.project).join("chapter.md").exists());
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn remote_deletion_retires_the_unchanged_local_copy_recoverably() {
        let fixture = SyncFixture::new();
        fixture.local_write("卷一/chapter.md", b"baseline");
        clean_sync(&fixture.project).await;
        fixture
            .server
            .state
            .lock()
            .unwrap()
            .files
            .remove(&fixture.remote_path("卷一/chapter.md"));

        let status = clean_sync(&fixture.project).await;
        assert_eq!((status.files_uploaded, status.files_downloaded), (0, 1));
        assert!(!Path::new(&fixture.project).join("卷一/chapter.md").exists());
        assert!(!read_sync_state(&fixture.project)
            .unwrap()
            .common_hashes
            .contains_key("卷一/chapter.md"));
        let deleted = sync_dir_for_project(&fixture.project)
            .unwrap()
            .join("deleted");
        let runs: Vec<_> = std::fs::read_dir(&deleted)
            .unwrap()
            .map(|entry| entry.unwrap().path())
            .collect();
        assert_eq!(runs.len(), 1);
        assert_eq!(
            std::fs::read(runs[0].join("卷一/chapter.md")).unwrap(),
            b"baseline"
        );
        assert!(!remote_has(&fixture, "卷一/chapter.md"));
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn edits_win_over_deletions_on_the_other_side() {
        let fixture = SyncFixture::new();
        fixture.local_write("a.md", b"a0");
        fixture.local_write("b.md", b"b0");
        clean_sync(&fixture.project).await;
        // a: edited here, deleted remotely. b: edited remotely, deleted here.
        fixture.local_write("a.md", b"a1");
        fixture
            .server
            .state
            .lock()
            .unwrap()
            .files
            .remove(&fixture.remote_path("a.md"));
        fixture.remote_write("b.md", b"b1");
        std::fs::remove_file(Path::new(&fixture.project).join("b.md")).unwrap();

        let status = clean_sync(&fixture.project).await;
        assert_eq!((status.files_uploaded, status.files_downloaded), (1, 1));
        assert_eq!(
            fixture.server.state.lock().unwrap().files[&fixture.remote_path("a.md")],
            b"a1"
        );
        assert_eq!(
            std::fs::read(Path::new(&fixture.project).join("b.md")).unwrap(),
            b"b1"
        );
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn rename_propagates_to_another_device_without_resurrecting_the_old_name() {
        let fixture = SyncFixture::new();
        let device_a = fixture.project.clone();
        fixture.local_write("Untitled 1.md", "# 第一章\n".as_bytes());
        clean_sync(&device_a).await;
        let destination = tempfile::tempdir().unwrap();
        let device_b = fixture.configure_project(&destination.path().join("novel"));
        std::fs::create_dir_all(Path::new(&device_b).join(".novelist")).unwrap();
        std::fs::copy(
            Path::new(&device_a).join(LOCAL_IDENTITY_PATH),
            Path::new(&device_b).join(LOCAL_IDENTITY_PATH),
        )
        .unwrap();
        std::fs::write(Path::new(&device_b).join("Untitled 1.md"), "# 第一章\n").unwrap();
        clean_sync(&device_b).await;

        // Managed-name rename from the first heading on device A.
        std::fs::rename(
            Path::new(&device_a).join("Untitled 1.md"),
            Path::new(&device_a).join("第一章.md"),
        )
        .unwrap();
        let status = clean_sync(&device_a).await;
        assert_eq!((status.files_uploaded, status.files_downloaded), (2, 0));
        assert!(!remote_has(&fixture, "Untitled 1.md"));
        assert!(remote_has(&fixture, "第一章.md"));

        let status = clean_sync(&device_b).await;
        assert_eq!((status.files_uploaded, status.files_downloaded), (0, 2));
        assert!(!Path::new(&device_b).join("Untitled 1.md").exists());
        assert_eq!(
            std::fs::read_to_string(Path::new(&device_b).join("第一章.md")).unwrap(),
            "# 第一章\n"
        );
        for device in [&device_a, &device_b] {
            let status = clean_sync(device).await;
            assert_eq!((status.files_uploaded, status.files_downloaded), (0, 0));
            assert!(!Path::new(device).join("Untitled 1.md").exists());
        }
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn baselines_from_completed_transfers_survive_a_late_identity_failure() {
        let fixture = SyncFixture::new();
        fixture.local_write("a.md", b"a");
        // The opening identity GET succeeds; the closing one fails.
        fixture
            .server
            .state
            .lock()
            .unwrap()
            .fail_after
            .insert(("GET".into(), fixture.remote_path(LOCAL_IDENTITY_PATH)), 1);
        let status = perform_sync(&fixture.project).await.unwrap();
        assert!(
            status
                .errors
                .iter()
                .any(|error| error.contains("Project identity")),
            "{:?}",
            status.errors
        );
        assert_eq!(status.files_uploaded, 1);
        let saved = read_sync_state(&fixture.project).unwrap();
        assert_eq!(saved.common_hashes["a.md"], hash(b"a"));
        assert!(saved.last_sync_iso.is_none());

        // A later local edit uploads against that baseline instead of conflicting.
        fixture.server.state.lock().unwrap().fail_after.clear();
        fixture.local_write("a.md", b"a2");
        let status = clean_sync(&fixture.project).await;
        assert_eq!(status.files_uploaded, 1);
        assert_eq!(
            fixture.server.state.lock().unwrap().files[&fixture.remote_path("a.md")],
            b"a2"
        );
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn baselines_before_a_mid_run_identity_change_are_kept() {
        let fixture = SyncFixture::new();
        fixture.local_write("a.md", b"a");
        fixture.local_write("b.md", b"b");
        let identity_path = Path::new(&fixture.project).join(LOCAL_IDENTITY_PATH);
        let mut changed = parse_identity(&std::fs::read(&identity_path).unwrap()).unwrap();
        changed.project_id = "0".repeat(64);
        fixture.server.state.lock().unwrap().edit_local = Some((
            "PUT".into(),
            fixture.remote_path("b.md"),
            identity_path,
            serde_json::to_vec(&changed).unwrap(),
        ));
        let status = perform_sync(&fixture.project).await.unwrap();
        assert!(
            status
                .errors
                .iter()
                .any(|error| error.contains("Project identity")),
            "{:?}",
            status.errors
        );
        let saved = read_sync_state(&fixture.project).unwrap();
        assert_eq!(saved.common_hashes.get("a.md"), Some(&hash(b"a")));
        assert!(!saved.common_hashes.contains_key("b.md"));
    }

    // Windows cannot create control-character file names, so the case cannot
    // occur there.
    #[cfg(unix)]
    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn unsyncable_filenames_are_skipped_without_stopping_sync() {
        let fixture = SyncFixture::new();
        fixture.local_write("good.md", b"good");
        // macOS folder-icon file: not project content, so silently ignored.
        fixture.local_write("Icon\r", b"");
        fixture.local_write("bad\u{1}name.md", b"bad");
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::ffi::OsStrExt;
            let name = std::ffi::OsStr::from_bytes(b"gbk-\xd5\xc2.md");
            std::fs::write(Path::new(&fixture.project).join(name), b"gbk").unwrap();
        }
        let status = perform_sync(&fixture.project).await.unwrap();
        assert_eq!(status.files_uploaded, 1);
        assert!(remote_has(&fixture, "good.md"));
        let expected_skips = if cfg!(target_os = "linux") { 2 } else { 1 };
        assert_eq!(status.errors.len(), expected_skips, "{:?}", status.errors);
        assert!(status
            .errors
            .iter()
            .all(|error| error.starts_with("Skipped")));
        assert!(status.errors.iter().any(|error| error.contains("bad")));
        assert!(status.last_sync.is_some());
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn unchanged_remote_files_are_not_downloaded_again() {
        let fixture = SyncFixture::new();
        fixture.local_write("chapter.md", b"local");
        fixture.remote_write("remote.md", b"remote");
        let status = clean_sync(&fixture.project).await;
        assert_eq!((status.files_uploaded, status.files_downloaded), (1, 1));
        fixture.server.state.lock().unwrap().requests.clear();

        let status = clean_sync(&fixture.project).await;
        assert_eq!((status.files_uploaded, status.files_downloaded), (0, 0));
        let gets = |fixture: &SyncFixture, relative: &str| {
            let path = fixture.remote_path(relative);
            fixture
                .server
                .state
                .lock()
                .unwrap()
                .requests
                .iter()
                .filter(|request| request.method == "GET" && request.path == path)
                .count()
        };
        assert_eq!(gets(&fixture, "chapter.md"), 0);
        assert_eq!(gets(&fixture, "remote.md"), 0);

        // A changed listing ETag is downloaded again.
        fixture.remote_write("remote.md", b"remote edit");
        let status = clean_sync(&fixture.project).await;
        assert_eq!((status.files_uploaded, status.files_downloaded), (0, 1));
        assert_eq!(gets(&fixture, "remote.md"), 1);
        assert_eq!(
            std::fs::read(Path::new(&fixture.project).join("remote.md")).unwrap(),
            b"remote edit"
        );
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn second_device_must_adopt_the_namespace_that_migrated_its_legacy_tree() {
        let fixture = SyncFixture::new();
        let parent_a = tempfile::tempdir().unwrap();
        let parent_b = tempfile::tempdir().unwrap();
        let device_a = fixture.configure_project(&parent_a.path().join("Novel"));
        let device_b = fixture.configure_project(&parent_b.path().join("Novel"));
        fixture.remote_write_at("novelist/Novel", "chapter.md", b"legacy");
        std::fs::write(Path::new(&device_a).join("chapter.md"), b"legacy").unwrap();
        std::fs::write(Path::new(&device_b).join("chapter.md"), b"legacy").unwrap();
        std::fs::write(Path::new(&device_b).join("notes.md"), b"from device b").unwrap();

        // Device A acknowledges the legacy tree and migrates first.
        acknowledge_legacy(&device_a);
        assert_eq!(clean_sync(&device_a).await.files_uploaded, 1);
        let base_a = SyncFixture::project_base(&device_a);
        let id_a = base_a.strip_prefix("novelist-sync/").unwrap().to_string();

        // Device B is stopped and offered A's namespace, even after acknowledging.
        acknowledge_legacy(&device_b);
        let base_b = SyncFixture::project_base(&device_b);
        assert_ne!(base_a, base_b);
        for _ in 0..2 {
            let status = perform_sync(&device_b).await.unwrap();
            assert_eq!(status.adoptable_project_id.as_deref(), Some(id_a.as_str()));
            assert_eq!((status.files_uploaded, status.files_downloaded), (0, 0));
            assert!(
                status
                    .errors
                    .iter()
                    .any(|error| error.contains("another device")),
                "{:?}",
                status.errors
            );
            let state = fixture.server.state.lock().unwrap();
            assert!(!state.files.keys().any(|path| path.contains(&base_b)));
        }

        // Joining is explicit; a copy whose identity already owns data refuses.
        assert!(adopt_legacy_identity(&device_a, &"0".repeat(64))
            .await
            .is_err());
        assert!(adopt_legacy_identity(&device_b, &"0".repeat(64))
            .await
            .is_err());
        adopt_legacy_identity(&device_b, &id_a).await.unwrap();
        assert_eq!(SyncFixture::project_base(&device_b), base_a);

        let status = clean_sync(&device_b).await;
        assert!(status.adoptable_project_id.is_none());
        assert_eq!((status.files_uploaded, status.files_downloaded), (1, 0));
        let status = clean_sync(&device_a).await;
        assert_eq!((status.files_uploaded, status.files_downloaded), (0, 1));
        assert_eq!(
            std::fs::read(Path::new(&device_a).join("notes.md")).unwrap(),
            b"from device b"
        );
    }

    #[test]
    fn identity_creation_is_atomic_and_never_replaces_an_existing_card() {
        let project = tempfile::tempdir().unwrap();
        let sidecar = project.path().join(".novelist");
        std::fs::create_dir(&sidecar).unwrap();
        // An interrupted creation leaves only a staged file, never a partial card,
        // so the next attempt is not blocked by "restore the original identity".
        std::fs::write(sidecar.join(".sync-identity-1-0.tmp"), b"{\"schema_ver").unwrap();
        let root = Dir::open_ambient_dir(project.path(), ambient_authority()).unwrap();
        let (identity, bytes) = project_identity(&root).unwrap();
        assert_eq!(
            std::fs::read(project.path().join(LOCAL_IDENTITY_PATH)).unwrap(),
            bytes
        );

        let other = SyncIdentity {
            schema_version: 1,
            project_id: "0".repeat(64),
        };
        let parent = webdav::confined_parent(&root, Path::new(LOCAL_IDENTITY_PATH), false).unwrap();
        publish_identity(&parent, &serde_json::to_vec_pretty(&other).unwrap(), false).unwrap();
        assert_eq!(project_identity(&root).unwrap().0, identity);
        let staged: Vec<String> = std::fs::read_dir(&sidecar)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .filter(|name| name.starts_with(".sync-identity-") && name != ".sync-identity-1-0.tmp")
            .collect();
        assert!(staged.is_empty(), "{staged:?}");
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn icloud_evicted_files_are_not_propagated_as_deletions() {
        let fixture = SyncFixture::new();
        fixture.local_write("chapter.md", b"baseline");
        clean_sync(&fixture.project).await;
        std::fs::remove_file(Path::new(&fixture.project).join("chapter.md")).unwrap();
        fixture.local_write(".chapter.md.icloud", b"placeholder");

        let status = perform_sync(&fixture.project).await.unwrap();
        assert!(
            status.errors.iter().any(|error| error.contains("iCloud")),
            "{:?}",
            status.errors
        );
        assert!(remote_has(&fixture, "chapter.md"));
        assert_eq!(
            read_sync_state(&fixture.project).unwrap().common_hashes["chapter.md"],
            hash(b"baseline")
        );
    }

    /// [regression] After an Apache `mod_dav` upload that returned a weak ETag
    /// (`state.remote_etags` empty), the next background full scan must fetch
    /// the remote file before snapshotting local bytes, so a 1 s auto-save
    /// during that `GET` uploads cleanly instead of failing with a self-conflict.
    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn autosaving_during_unvalidated_full_scan_get_uploads_instead_of_conflicting() {
        let fixture = SyncFixture::new();
        let chapter = "《北京战争》：十丈黄尘千尺雪.md";
        fixture.local_write(chapter, CHAPTER.as_bytes());
        clean_sync(&fixture.project).await;

        let mut state = read_sync_state(&fixture.project).unwrap();
        state.remote_etags.remove(chapter);
        write_sync_state(&fixture.project, &state).unwrap();

        let typed = CHAPTER.replace(
            "雪落北京",
            "死于现实的幻想，到底算什么。与那些靠金手指一键清",
        );
        fixture.server.state.lock().unwrap().edit_local = Some((
            "GET".into(),
            fixture.remote_path(chapter),
            Path::new(&fixture.project).join(chapter),
            typed.as_bytes().to_vec(),
        ));

        let status = perform_sync(&fixture.project).await.unwrap();
        assert!(status.errors.is_empty(), "{:?}", status.errors);
        assert!(status.conflicts.is_empty());
        assert_eq!(status.files_uploaded, 1);
        assert_eq!(fixture.remote(chapter).unwrap(), typed.as_bytes());
        let saved = read_sync_state(&fixture.project).unwrap();
        assert_eq!(saved.common_hashes[chapter], hash(typed.as_bytes()));
        assert!(saved.remote_etags.contains_key(chapter));
    }

    /// [regression] Back-to-back saves within Apache `mod_dav`'s 1-second
    /// `mtime` window see `W/"…"` on the first `PUT` and the immediate next
    /// `GET`, then promote to the strong validator once the second ticks over.
    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn apache_same_second_weak_etag_after_put_promotes_and_replaces_cleanly() {
        let fixture = SyncFixture::new();
        let chapter = "《北京战争》：十丈黄尘千尺雪.md";
        fixture.local_write(chapter, CHAPTER.as_bytes());
        clean_sync(&fixture.project).await;

        let remote_path = fixture.remote_path(chapter);
        {
            let mut srv = fixture.server.state.lock().unwrap();
            srv.weak_etag_responses
                .insert(("PUT".into(), remote_path.clone()), 1);
            srv.weak_etag_responses
                .insert(("GET".into(), remote_path.clone()), 1);
        }

        let edit_1 = CHAPTER.replace("雪落北京", "雪落北京，十丈黄尘");
        fixture.local_write(chapter, edit_1.as_bytes());
        let first = sync_editor_files(&fixture.project, vec![chapter.into()])
            .await
            .unwrap();
        assert!(first.errors.is_empty(), "{:?}", first.errors);
        assert_eq!(first.files_uploaded, 1);
        assert!(
            !read_sync_state(&fixture.project)
                .unwrap()
                .remote_etags
                .contains_key(chapter),
            "weak PUT ETag must not be stored as strong"
        );

        let edit_2 = CHAPTER.replace("雪落北京", "雪落北京，十丈黄尘千尺雪");
        fixture.local_write(chapter, edit_2.as_bytes());
        let second = sync_editor_files(&fixture.project, vec![chapter.into()])
            .await
            .unwrap();
        assert!(second.errors.is_empty(), "{:?}", second.errors);
        assert!(second.conflicts.is_empty());
        assert_eq!(second.files_uploaded, 1);
        assert_eq!(fixture.remote(chapter).unwrap(), edit_2.as_bytes());
    }

    #[cfg(unix)]
    #[test]
    #[serial(sync_data_dir)]
    fn sync_config_holding_the_password_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let fixture = SyncFixture::new();
        let path = sync_dir_for_project(&fixture.project)
            .unwrap()
            .join("config.json");
        assert_eq!(
            std::fs::metadata(path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    #[serial(settings_data_dir)]
    async fn folder_view_and_file_meta_sync_and_crdt_merge_across_devices() {
        use crate::commands::file::list_directory;
        use crate::commands::settings::{
            get_effective_settings, write_directory_view, SettingsDataDirGuard,
        };
        use crate::services::file_tree_meta::{
            read_file_meta_sync, LogicalFileTimes, ProjectFileMeta, FILE_META_SIDECAR_REL,
        };

        let settings_tmp = tempfile::tempdir().unwrap();
        let _settings_guard = SettingsDataDirGuard::set(settings_tmp.path());

        let mac = SyncFixture::new();
        mac.local_write("a.md", b"# A\n");
        mac.local_write("b.md", b"# B\n");
        write_directory_view(
            mac.project.clone(),
            Some("mtime-desc".into()),
            None,
            Some(vec!["b.md".into(), "a.md".into()]),
        )
        .await
        .unwrap();

        let mut seeded = ProjectFileMeta::default();
        seeded.files.insert(
            "a.md".into(),
            LogicalFileTimes {
                created_at: 1_700_000_000_000,
                modified_at: 1_700_000_100_000,
            },
        );
        seeded.files.insert(
            "b.md".into(),
            LogicalFileTimes {
                created_at: 1_700_000_050_000,
                modified_at: 1_700_000_900_000,
            },
        );
        std::fs::write(
            Path::new(&mac.project).join(FILE_META_SIDECAR_REL),
            serde_json::to_vec_pretty(&seeded).unwrap(),
        )
        .unwrap();

        clean_sync(&mac.project).await;

        let phone_dir = tempfile::tempdir().unwrap();
        let phone = phone_dir.path().to_str().unwrap().to_owned();
        let id = local_project_id(Path::new(&mac.project)).unwrap().unwrap();
        write_project_identity(phone_dir.path(), &id).unwrap();
        save_sync_config_to_disk(&phone, &read_sync_config(&mac.project).unwrap()).unwrap();

        let dl = perform_sync(&phone).await.unwrap();
        assert!(dl.errors.is_empty(), "{:?}", dl.errors);
        assert!(dl.conflicts.is_empty());

        let eff = get_effective_settings(Some(phone.clone())).await.unwrap();
        assert_eq!(eff.view.sort_mode, "mtime-desc");
        assert_eq!(eff.custom_order, vec!["b.md", "a.md"]);

        let listed = list_directory(phone.clone(), None).await.unwrap();
        let b_entry = listed.iter().find(|e| e.name == "b.md").unwrap();
        assert_eq!(b_entry.mtime, Some(1_700_000_900_000));
        assert_eq!(b_entry.ctime, Some(1_700_000_050_000));

        // Concurrent edits to file-meta.json on Mac and Phone CRDT-merge without conflict.
        let mut mac_meta = read_file_meta_sync(Path::new(&mac.project));
        mac_meta.files.get_mut("a.md").unwrap().modified_at = 1_700_001_500_000;
        std::fs::write(
            Path::new(&mac.project).join(FILE_META_SIDECAR_REL),
            serde_json::to_vec_pretty(&mac_meta).unwrap(),
        )
        .unwrap();
        clean_sync(&mac.project).await;

        let mut phone_meta = read_file_meta_sync(Path::new(&phone));
        phone_meta.files.get_mut("b.md").unwrap().modified_at = 1_700_002_000_000;
        std::fs::write(
            Path::new(&phone).join(FILE_META_SIDECAR_REL),
            serde_json::to_vec_pretty(&phone_meta).unwrap(),
        )
        .unwrap();

        let merged = perform_sync(&phone).await.unwrap();
        assert!(merged.errors.is_empty(), "{:?}", merged.errors);
        assert!(merged.conflicts.is_empty());

        let converged = perform_sync(&mac.project).await.unwrap();
        assert!(converged.errors.is_empty(), "{:?}", converged.errors);
        assert!(converged.conflicts.is_empty());

        let final_mac = read_file_meta_sync(Path::new(&mac.project));
        assert_eq!(final_mac.files["a.md"].modified_at, 1_700_001_500_000);
        assert_eq!(final_mac.files["b.md"].modified_at, 1_700_002_000_000);
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn host_timeout_short_circuits_remaining_files_and_persists_prior_progress() {
        let fixture = SyncFixture::new();
        fixture.local_write("a.md", b"local-a");
        clean_sync(&fixture.project).await;

        fixture.local_write("a.md", b"updated-a");
        fixture.remote_write("b.md", b"remote-b");
        fixture.remote_write("c.md", b"remote-c");
        fixture.remote_write("d.md", b"remote-d");
        fixture
            .server
            .state
            .lock()
            .unwrap()
            .stall
            .insert(("GET".into(), fixture.remote_path("b.md")));

        let status = perform_sync(&fixture.project).await.unwrap();
        assert_eq!(status.files_uploaded, 1);
        assert!(
            status
                .errors
                .iter()
                .any(|e| e.contains("b.md") && e.contains("timed out")),
            "{:?}",
            status.errors
        );
        assert_eq!(
            read_sync_state(&fixture.project).unwrap().common_hashes["a.md"],
            hash(b"updated-a")
        );
        assert_eq!(
            fixture.received(&("GET".into(), fixture.remote_path("c.md"))),
            0
        );
        assert_eq!(
            fixture.received(&("GET".into(), fixture.remote_path("d.md"))),
            0
        );
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn concurrent_project_toml_edits_crdt_merge_without_conflict() {
        let mac = SyncFixture::new();
        std::fs::create_dir_all(Path::new(&mac.project).join(".novelist")).unwrap();
        let initial = br#"
[project]
name = "SyncedNovel"
type = "novel"
version = "0.1.0"

[outline]
order = ["ch1.md", "ch2.md"]

[writing]
daily_goal = 2000
auto_save_minutes = 5
"#;
        mac.local_write(".novelist/project.toml", initial);
        clean_sync(&mac.project).await;

        let phone_dir = tempfile::tempdir().unwrap();
        let phone = phone_dir.path().to_str().unwrap().to_owned();
        let id = local_project_id(Path::new(&mac.project)).unwrap().unwrap();
        write_project_identity(phone_dir.path(), &id).unwrap();
        save_sync_config_to_disk(&phone, &read_sync_config(&mac.project).unwrap()).unwrap();
        clean_sync(&phone).await;

        let mac_edit = br#"
[project]
name = "SyncedNovel"
type = "novel"
version = "0.1.0"

[outline]
order = ["ch2.md", "ch3.md"]

[writing]
daily_goal = 3500
auto_save_minutes = 5
"#;
        mac.local_write(".novelist/project.toml", mac_edit);
        clean_sync(&mac.project).await;

        let phone_edit = br#"
[project]
name = "SyncedNovel"
type = "novel"
version = "0.1.0"

[outline]
order = ["ch1.md", "ch2.md", "ch4.md"]

[writing]
daily_goal = 2000
auto_save_minutes = 5

[new_file]
template = "Scene {N}"
"#;
        std::fs::write(Path::new(&phone).join(".novelist/project.toml"), phone_edit).unwrap();

        let phone_sync = perform_sync(&phone).await.unwrap();
        assert!(phone_sync.errors.is_empty(), "{:?}", phone_sync.errors);
        assert!(phone_sync.conflicts.is_empty());

        let mac_sync = perform_sync(&mac.project).await.unwrap();
        assert!(mac_sync.errors.is_empty(), "{:?}", mac_sync.errors);

        let mac_toml =
            std::fs::read_to_string(Path::new(&mac.project).join(".novelist/project.toml"))
                .unwrap();
        let phone_toml =
            std::fs::read_to_string(Path::new(&phone).join(".novelist/project.toml")).unwrap();
        assert_eq!(mac_toml, phone_toml);
        let parsed: crate::models::project::ProjectConfig = toml::from_str(&mac_toml).unwrap();
        assert_eq!(parsed.writing.daily_goal, 3500);
        assert_eq!(parsed.new_file.template.as_deref(), Some("Scene {N}"));
        assert!(!parsed.outline.order.contains(&"ch1.md".to_owned()));
        assert!(parsed.outline.order.contains(&"ch3.md".to_owned()));
        assert!(parsed.outline.order.contains(&"ch4.md".to_owned()));
    }

    #[tokio::test]
    #[serial(sync_data_dir)]
    async fn editor_lane_does_not_pull_unrequested_file_meta_sidecar() {
        let fixture = SyncFixture::new();
        fixture.local_write("chapter.md", b"# Hello\n");
        std::fs::create_dir_all(Path::new(&fixture.project).join(".novelist")).unwrap();
        fixture.local_write(
            crate::services::file_tree_meta::FILE_META_SIDECAR_REL,
            br#"{"version":1,"files":{"chapter.md":{"created_at":1,"modified_at":2}}}"#,
        );
        clean_sync(&fixture.project).await;

        let sidecar_path =
            fixture.remote_path(crate::services::file_tree_meta::FILE_META_SIDECAR_REL);
        let before = fixture
            .server
            .state
            .lock()
            .unwrap()
            .requests
            .iter()
            .filter(|r| r.path == sidecar_path)
            .count();

        fixture.local_write("chapter.md", b"# Hello updated\n");
        let status = sync_editor_files(&fixture.project, vec!["chapter.md".into()])
            .await
            .unwrap();
        assert!(status.errors.is_empty(), "{:?}", status.errors);
        assert_eq!(status.files_uploaded, 1);

        let after = fixture
            .server
            .state
            .lock()
            .unwrap()
            .requests
            .iter()
            .filter(|r| r.path == sidecar_path)
            .count();
        assert_eq!(after, before);
    }

    #[test]
    fn crlf_and_lf_documents_merge_cleanly_in_editor_and_sync() {
        let base = "第一行\r\n第二行\r\n第三行\r\n";
        let ours_cm = "第一行-我的修改\n第二行\n第三行\n";
        let theirs_win = "第一行\r\n第二行\r\n第三行-远端修改\r\n";

        let edits = editor_merge_edits(base, ours_cm, theirs_win)
            .expect("CRLF/LF difference must not block editor 3-way merge");
        let applied = apply_text_edits(ours_cm, &edits).unwrap();
        assert_eq!(applied, "第一行-我的修改\n第二行\n第三行-远端修改\n");

        let ours_win = "第一行-我的修改\r\n第二行\r\n第三行\r\n";
        let theirs_lf = "第一行\n第二行\n第三行-远端修改\n";
        let merged_crlf =
            merge_text(base.as_bytes(), ours_win.as_bytes(), theirs_lf.as_bytes()).unwrap();
        assert_eq!(
            merged_crlf,
            "第一行-我的修改\r\n第二行\r\n第三行-远端修改\r\n"
        );

        let merged_mixed =
            merge_text(base.as_bytes(), ours_cm.as_bytes(), theirs_win.as_bytes()).unwrap();
        assert_eq!(merged_mixed, "第一行-我的修改\n第二行\n第三行-远端修改\n");
    }
}
