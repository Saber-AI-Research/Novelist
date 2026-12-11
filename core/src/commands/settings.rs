//! Effective settings commands.
//!
//! Global defaults live in `~/.novelist/settings.json`; per-project overrides
//! live in `<project>/.novelist/project.toml`'s `[view] / [new_file] /
//! [plugins]` sections. `get_effective_settings` merges them (project wins);
//! `write_project_settings` / `write_global_settings` each patch one file.
//!
//! Section granularity: frontend passes `Option<Section>` — `Some(..)` means
//! "replace this section", `None` means "leave it alone". To delete an
//! override, pass `Some(Section::default())` (all fields None / empty map).

use crate::error::AppError;
use crate::models::project::ProjectConfig;
use crate::models::settings::{
    resolve, EffectiveSettings, GlobalSettings, NewFileConfig, PluginsConfig, ResolvedSnapshot,
    SnapshotConfig, ViewConfig,
};
use crate::services::file_tree_meta::{
    normalize_order_list, read_folder_view, seed_missing_project_file_meta,
    write_folder_view_locked,
};
use crate::services::settings_credentials::{self, CredentialSection, CredentialStore};
use crate::services::sidecar::{atomic_write_bytes, atomic_write_json_private, read_json};
use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex};
use tokio::sync::{Mutex as AsyncMutex, OwnedMutexGuard};

static SETTINGS_WRITE_LOCKS: LazyLock<Mutex<HashMap<PathBuf, Arc<AsyncMutex<()>>>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[cfg(test)]
struct MissingGlobalSettingsPause {
    path: PathBuf,
    entered: tokio::sync::oneshot::Sender<()>,
    release: tokio::sync::oneshot::Receiver<()>,
}

#[cfg(test)]
static MISSING_GLOBAL_SETTINGS_PAUSE: AsyncMutex<Option<MissingGlobalSettingsPause>> =
    AsyncMutex::const_new(None);

#[cfg(test)]
async fn pause_after_missing_global_settings(path: &Path) {
    let pause = {
        let mut hook = MISSING_GLOBAL_SETTINGS_PAUSE.lock().await;
        if hook.as_ref().is_some_and(|pause| pause.path == path) {
            hook.take()
        } else {
            None
        }
    };
    if let Some(pause) = pause {
        let _ = pause.entered.send(());
        let _ = pause.release.await;
    }
}

async fn acquire_settings_guard(identity: PathBuf) -> Result<OwnedMutexGuard<()>, AppError> {
    let mutex = {
        let mut locks = SETTINGS_WRITE_LOCKS
            .lock()
            .map_err(|_| AppError::Custom("Settings write-lock registry poisoned".into()))?;
        locks
            .entry(identity)
            .or_insert_with(|| Arc::new(AsyncMutex::new(())))
            .clone()
    };
    Ok(mutex.lock_owned().await)
}

/// Serializes project settings with replacement/restore transactions. Callers
/// doing blocking work must move this guard into that work so cancellation of
/// the awaiting command cannot release it before the filesystem write finishes.
pub(crate) async fn acquire_project_settings_guard(
    project_dir: &Path,
) -> Result<OwnedMutexGuard<()>, AppError> {
    acquire_settings_guard(tokio::fs::canonicalize(project_dir).await?).await
}

fn global_settings_path() -> PathBuf {
    // `NOVELIST_SETTINGS_DATA_DIR` is a test seam (used by unit tests that need
    // per-test isolation and can't rely on `portable::init()` having run).
    // Production code goes through `portable::novelist_home`.
    #[cfg(test)]
    {
        if let Ok(p) = std::env::var("NOVELIST_SETTINGS_DATA_DIR") {
            if !p.is_empty() {
                return PathBuf::from(p).join("settings.json");
            }
        }
    }
    crate::services::portable::novelist_home().join("settings.json")
}

/// Global settings as stored on disk. On mobile the image-host and publishing
/// credentials are blank here; callers that use them need
/// [`read_global_settings_with_credentials`].
pub(crate) async fn read_global_settings() -> GlobalSettings {
    let path = global_settings_path();
    if !path.exists() {
        return GlobalSettings::default();
    }
    match tokio::fs::read_to_string(&path).await {
        Ok(content) => serde_json::from_str(&content).unwrap_or_default(),
        Err(_) => GlobalSettings::default(),
    }
}

/// Global settings including credentials. Fails when the platform vault cannot
/// be read: a blank credential must not look like one the user never entered.
pub(crate) async fn read_global_settings_with_credentials() -> Result<GlobalSettings, AppError> {
    read_with_credentials(&CredentialStore::current()).await
}

async fn read_with_credentials(store: &CredentialStore) -> Result<GlobalSettings, AppError> {
    let mut settings = read_global_settings().await;
    settings_credentials::load(store, &mut settings).await?;
    Ok(settings)
}

/// Move credentials that an earlier version left in `settings.json` into the
/// platform vault. Does nothing on desktop or once the file is clean.
#[cfg(any(mobile, test))]
pub(crate) async fn migrate_plaintext_credentials(store: CredentialStore) -> Result<(), AppError> {
    if !settings_credentials::has_plaintext(&mut read_global_settings().await) {
        return Ok(());
    }
    update_settings_in(store, None, |_| Ok(())).await
}

/// Own the entire read-modify-write transaction, not a caller's stale settings
/// snapshot. Only a genuinely absent file may start from defaults.
pub(crate) async fn update_global_settings<F>(update: F) -> Result<(), AppError>
where
    F: FnOnce(&mut GlobalSettings) -> Result<(), AppError> + Send + 'static,
{
    update_settings_in(CredentialStore::current(), None, update).await
}

/// Like [`update_global_settings`], for an update that replaces `section`
/// including its credentials.
pub(crate) async fn replace_credential_section<F>(
    section: CredentialSection,
    update: F,
) -> Result<(), AppError>
where
    F: FnOnce(&mut GlobalSettings) -> Result<(), AppError> + Send + 'static,
{
    update_settings_in(CredentialStore::current(), Some(section), update).await
}

async fn update_settings_in<F>(
    store: CredentialStore,
    replaced: Option<CredentialSection>,
    update: F,
) -> Result<(), AppError>
where
    F: FnOnce(&mut GlobalSettings) -> Result<(), AppError> + Send + 'static,
{
    let path = global_settings_path();
    let parent = path
        .parent()
        .ok_or_else(|| AppError::InvalidInput("Global settings path has no parent".into()))?;
    tokio::fs::create_dir_all(parent).await?;
    let path = match tokio::fs::canonicalize(&path).await {
        Ok(path) => path,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            #[cfg(test)]
            pause_after_missing_global_settings(&path).await;
            // A dangling symlink is not an absent settings file.
            match tokio::fs::symlink_metadata(&path).await {
                Err(missing) if missing.kind() == std::io::ErrorKind::NotFound => {}
                // Another first-use transaction may have committed after
                // canonicalize observed a missing file. Reuse its identity.
                Ok(metadata) if metadata.is_file() => {}
                Err(other) => return Err(other.into()),
                Ok(_) => return Err(error.into()),
            }
            tokio::fs::canonicalize(parent).await?.join("settings.json")
        }
        Err(error) => return Err(error.into()),
    };
    let guard = acquire_settings_guard(path.clone()).await?;
    // Atomic writes use blocking filesystem work. Keep ownership in a task
    // that finishes even if the invoking command is cancelled mid-write.
    tokio::spawn(async move {
        let _guard = guard;
        let mut current = read_json::<GlobalSettings>(&path)
            .await?
            .unwrap_or_default();
        let mut previous = current.clone();
        update(&mut current)?;
        let orphans =
            settings_credentials::externalize(&store, &mut previous, &mut current, replaced)
                .await?;
        // Holds image-host and publishing credentials on desktop: owner-only
        // file mode.
        atomic_write_json_private(&path, &current).await?;
        settings_credentials::remove_orphans(&store, orphans).await;
        Ok(())
    })
    .await
    .map_err(|error| AppError::Custom(format!("Settings transaction failed: {error}")))?
}

async fn read_project_config_if_any(dir_path: &str) -> Option<ProjectConfig> {
    read_project_config(Path::new(dir_path)).await.ok()
}

async fn read_project_config(dir_path: &Path) -> Result<ProjectConfig, AppError> {
    let cfg_path = dir_path.join(".novelist").join("project.toml");
    let content = tokio::fs::read_to_string(&cfg_path)
        .await
        .map_err(|error| {
            if error.kind() == std::io::ErrorKind::NotFound {
                AppError::FileNotFound(cfg_path.display().to_string())
            } else {
                AppError::Io(error)
            }
        })?;
    Ok(toml::from_str(&content)?)
}

/// Return raw global defaults from `~/.novelist/settings.json` without
/// merging in any project overlay. Used by the frontend to compute plugin
/// delta overrides (only entries differing from global are persisted).
#[tauri::command]
#[specta::specta]
pub async fn get_global_settings() -> Result<GlobalSettings, AppError> {
    Ok(read_global_settings().await)
}

/// Internal helper used by the snapshot service to resolve `max_count` /
/// `min_interval_minutes` for a specific project directory. Not a Tauri
/// command — the retention engine calls it directly.
pub async fn get_resolved_snapshot_config(project_dir: &str) -> ResolvedSnapshot {
    let global = read_global_settings().await;
    let project_snap = read_project_config_if_any(project_dir)
        .await
        .and_then(|p| p.snapshot);
    resolve(&global, None, None, None, project_snap.as_ref()).snapshot
}

/// Mobile stores project new-file directories relative to the project: the
/// absolute iOS container prefix changes on app updates. Directories outside
/// the project stay as given.
fn store_new_file_dirs_relative(new_file: &mut NewFileConfig, project_spellings: &[&Path]) {
    for dir in [&mut new_file.default_dir, &mut new_file.last_used_dir]
        .into_iter()
        .flatten()
    {
        let path = Path::new(dir.as_str());
        let relative = project_spellings
            .iter()
            .find_map(|project| path.strip_prefix(project).ok())
            .filter(|relative| {
                relative
                    .components()
                    .all(|component| matches!(component, Component::Normal(_)))
            })
            .map(|relative| {
                if relative.as_os_str().is_empty() {
                    ".".to_owned()
                } else {
                    relative.to_string_lossy().into_owned()
                }
            });
        if let Some(relative) = relative {
            *dir = relative;
        }
    }
}

/// Resolves project-relative new-file directories (written on mobile, possibly
/// synced to desktop) against the caller's spelling of the project path.
fn resolve_new_file_dirs(new_file: &mut NewFileConfig, project: &Path) {
    for dir in [&mut new_file.default_dir, &mut new_file.last_used_dir]
        .into_iter()
        .flatten()
    {
        let relative = Path::new(dir.as_str());
        if dir.is_empty()
            || relative.is_absolute()
            || !relative
                .components()
                .all(|component| matches!(component, Component::Normal(_) | Component::CurDir))
        {
            continue;
        }
        let resolved = relative
            .components()
            .fold(project.to_path_buf(), |path, component| match component {
                Component::Normal(name) => path.join(name),
                _ => path,
            });
        *dir = resolved.to_string_lossy().into_owned();
    }
}

/// Workspace overlay read by `get_effective_settings`: synced view fields,
/// new-file, plugin and snapshot sections, project scope and custom order.
type WorkspaceOverlay = (
    Option<ViewConfig>,
    Option<NewFileConfig>,
    Option<PluginsConfig>,
    Option<SnapshotConfig>,
    bool,
    Vec<String>,
);

/// Return effective settings, merging global defaults with an optional
/// project overlay. `dir_path = None` returns global-only (scratch mode).
///
/// Synced view fields (`sort_mode`, `show_hidden_files`, `custom_order`) come
/// from `project.toml` when present or `.novelist/view.json` in folder mode;
/// screen-ergonomic fields (`sidebar_font_size`, `wrap_file_names`) stay
/// device-local (`~/.novelist/settings.json`).
#[tauri::command]
#[specta::specta]
pub async fn get_effective_settings(
    dir_path: Option<String>,
) -> Result<EffectiveSettings, AppError> {
    let global = read_global_settings().await;
    let (view, new_file, plugins, snapshot, is_project_scoped, custom_order): WorkspaceOverlay =
        match dir_path {
            Some(d) => {
                let project = read_project_config_if_any(&d).await;
                match project {
                    Some(p) => {
                        let mut new_file = p.new_file;
                        resolve_new_file_dirs(&mut new_file, Path::new(&d));
                        let synced_view = ViewConfig {
                            sort_mode: p.view.sort_mode,
                            show_hidden_files: p.view.show_hidden_files,
                            wrap_file_names: None,
                            sidebar_font_size: None,
                        };
                        (
                            Some(synced_view),
                            Some(new_file),
                            Some(p.plugins),
                            p.snapshot,
                            true,
                            normalize_order_list(p.outline.order),
                        )
                    }
                    None => match read_folder_view(Path::new(&d)).await {
                        Some(fv) => {
                            let synced_view = ViewConfig {
                                sort_mode: fv.sort_mode,
                                show_hidden_files: fv.show_hidden_files,
                                wrap_file_names: None,
                                sidebar_font_size: None,
                            };
                            (
                                Some(synced_view),
                                None,
                                None,
                                None,
                                false,
                                normalize_order_list(fv.order),
                            )
                        }
                        None => (None, None, None, None, false, Vec::new()),
                    },
                }
            }
            None => (None, None, None, None, false, Vec::new()),
        };
    let mut resolved = resolve(
        &global,
        view.as_ref(),
        new_file.as_ref(),
        plugins.as_ref(),
        snapshot.as_ref(),
    );
    resolved.is_project_scoped = is_project_scoped;
    resolved.custom_order = custom_order;
    Ok(resolved)
}

/// Patch the global `~/.novelist/settings.json`. Only the `Some(..)` sections
/// are replaced; unspecified sections keep their current value on disk.
#[tauri::command]
#[specta::specta]
pub async fn write_global_settings(
    view: Option<ViewConfig>,
    new_file: Option<NewFileConfig>,
    plugins: Option<PluginsConfig>,
    snapshot: Option<SnapshotConfig>,
) -> Result<(), AppError> {
    update_global_settings(move |current| {
        if let Some(v) = view {
            current.view = v;
        }
        if let Some(n) = new_file {
            current.new_file = n;
        }
        if let Some(p) = plugins {
            current.plugins = p;
        }
        if let Some(s) = snapshot {
            current.snapshot = s;
        }
        Ok(())
    })
    .await
}

/// Patch `<dir>/.novelist/project.toml`. Only the provided sections are replaced.
/// Requires that a `project.toml` already exists (i.e. `dir` is a Novelist project).
#[tauri::command]
#[specta::specta]
pub async fn write_project_settings(
    dir_path: String,
    view: Option<ViewConfig>,
    new_file: Option<NewFileConfig>,
    plugins: Option<PluginsConfig>,
    snapshot: Option<SnapshotConfig>,
) -> Result<(), AppError> {
    let project = tokio::fs::canonicalize(&dir_path).await?;
    let mut new_file = new_file;
    if let Some(new_file) = new_file.as_mut() {
        store_new_file_dirs_relative(new_file, &[Path::new(&dir_path), &project]);
    }
    let guard = acquire_settings_guard(project.clone()).await?;
    tokio::spawn(async move {
        let _guard = guard;
        let mut config = read_project_config(&project).await?;
        if let Some(v) = view {
            config.view = v;
        }
        if let Some(n) = new_file {
            config.new_file = n;
        }
        if let Some(p) = plugins {
            config.plugins = p;
        }
        if let Some(s) = snapshot {
            config.snapshot = Some(s);
        }
        let serialized = toml::to_string(&config)?;
        atomic_write_bytes(
            &project.join(".novelist").join("project.toml"),
            serialized.as_bytes(),
        )
        .await
    })
    .await
    .map_err(|error| AppError::Custom(format!("Settings transaction failed: {error}")))?
}

/// Persist synced view preferences (`sort_mode`, `show_hidden_files`, and
/// optional `custom_order`) for any open workspace: writes `project.toml` in
/// project mode or `.novelist/view.json` in folder mode. Screen-local fields
/// (`sidebar_font_size`, `wrap_file_names`) remain in global settings.
#[tauri::command]
#[specta::specta]
pub async fn write_directory_view(
    dir_path: String,
    sort_mode: Option<String>,
    show_hidden_files: Option<bool>,
    custom_order: Option<Vec<String>>,
) -> Result<(), AppError> {
    let project = tokio::fs::canonicalize(&dir_path).await?;
    if !project.is_dir() {
        return Err(AppError::NotADirectory(dir_path));
    }
    let guard = acquire_settings_guard(project.clone()).await?;
    let project_for_seed = project.clone();
    tokio::spawn(async move {
        let _guard = guard;
        let toml_path = project.join(".novelist").join("project.toml");
        if toml_path.is_file() {
            let mut config = read_project_config(&project).await?;
            if let Some(mode) = sort_mode {
                config.view.sort_mode = Some(mode);
            }
            if let Some(show) = show_hidden_files {
                config.view.show_hidden_files = Some(show);
            }
            // Keep screen-ergonomic preferences strictly device-local.
            config.view.wrap_file_names = None;
            config.view.sidebar_font_size = None;
            if let Some(order) = custom_order {
                config.outline.order = normalize_order_list(order);
            }
            let serialized = toml::to_string(&config)?;
            atomic_write_bytes(&toml_path, serialized.as_bytes()).await
        } else {
            tokio::fs::create_dir_all(project.join(".novelist")).await?;
            write_folder_view_locked(&project, sort_mode, show_hidden_files, custom_order).await
        }
    })
    .await
    .map_err(|error| AppError::Custom(format!("Settings transaction failed: {error}")))??;

    let _ = seed_missing_project_file_meta(&project_for_seed).await;
    Ok(())
}

#[cfg(test)]
pub(crate) struct SettingsDataDirGuard(Option<std::ffi::OsString>);

#[cfg(test)]
impl SettingsDataDirGuard {
    /// Call only under `#[serial(settings_data_dir)]`, shared with all tests
    /// that change the process-wide settings data-directory seam.
    pub(crate) fn set(path: &Path) -> Self {
        let old = std::env::var_os("NOVELIST_SETTINGS_DATA_DIR");
        unsafe { std::env::set_var("NOVELIST_SETTINGS_DATA_DIR", path) };
        Self(old)
    }
}

#[cfg(test)]
impl Drop for SettingsDataDirGuard {
    fn drop(&mut self) {
        match self.0.take() {
            Some(old) => unsafe { std::env::set_var("NOVELIST_SETTINGS_DATA_DIR", old) },
            None => unsafe { std::env::remove_var("NOVELIST_SETTINGS_DATA_DIR") },
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serial_test::serial;
    use tempfile::TempDir;

    use crate::models::image_host::{HostConfig, ImageHostSettings, ProviderConfig};
    use crate::models::publish::{ChannelConfig, PlatformConfig, PublishSettings};
    use crate::services::settings_credentials::MemoryVault;

    type Vault = Arc<Mutex<MemoryVault>>;

    fn vault() -> (Vault, CredentialStore) {
        let vault = Vault::default();
        (vault.clone(), CredentialStore::Memory(vault))
    }

    fn s3_host(id: &str, secret: &str) -> HostConfig {
        HostConfig {
            id: id.into(),
            name: "R2".into(),
            config: ProviderConfig::S3 {
                access_key_id: "AKIA".into(),
                secret_access_key: secret.into(),
                bucket: "blog".into(),
                region: "auto".into(),
                endpoint: None,
                path_prefix: None,
                custom_domain: None,
            },
        }
    }

    fn smms_host(id: &str, token: Option<&str>) -> HostConfig {
        HostConfig {
            id: id.into(),
            name: "sm.ms".into(),
            config: ProviderConfig::Smms {
                api_token: token.map(str::to_owned),
            },
        }
    }

    fn ghost_channel(id: &str, key: &str) -> ChannelConfig {
        ChannelConfig {
            id: id.into(),
            name: "Ghost".into(),
            config: PlatformConfig::Ghost {
                admin_url: "https://blog.example.com".into(),
                api_key: key.into(),
            },
        }
    }

    async fn save_hosts(store: &CredentialStore, hosts: Vec<HostConfig>) -> Result<(), AppError> {
        update_settings_in(
            store.clone(),
            Some(CredentialSection::ImageHosts),
            move |settings| {
                settings.image_hosts = ImageHostSettings {
                    hosts,
                    ..Default::default()
                };
                Ok(())
            },
        )
        .await
    }

    async fn save_channels(
        store: &CredentialStore,
        channels: Vec<ChannelConfig>,
    ) -> Result<(), AppError> {
        update_settings_in(
            store.clone(),
            Some(CredentialSection::Publish),
            move |settings| {
                settings.publish = PublishSettings { channels };
                Ok(())
            },
        )
        .await
    }

    #[tokio::test]
    #[serial(settings_data_dir)]
    async fn vaulted_credentials_never_reach_the_settings_file() {
        let tmp = TempDir::new().unwrap();
        let _settings_dir = SettingsDataDirGuard::set(tmp.path());
        let (vault, store) = vault();

        save_hosts(
            &store,
            vec![
                s3_host("h1", "s3-secret"),
                smms_host("h2", Some("sm-token")),
            ],
        )
        .await
        .unwrap();
        save_channels(&store, vec![ghost_channel("c1", "id:ghost-secret")])
            .await
            .unwrap();

        let file = std::fs::read_to_string(tmp.path().join("settings.json")).unwrap();
        for secret in ["s3-secret", "sm-token", "ghost-secret"] {
            assert!(!file.contains(secret), "{secret} is in the file: {file}");
        }
        assert!(file.contains("AKIA") && file.contains("https://blog.example.com"));
        assert_eq!(vault.lock().unwrap().entries.len(), 3);

        let loaded = read_with_credentials(&store).await.unwrap();
        assert_eq!(
            loaded.image_hosts.hosts,
            [
                s3_host("h1", "s3-secret"),
                smms_host("h2", Some("sm-token"))
            ]
        );
        assert_eq!(
            loaded.publish.channels,
            [ghost_channel("c1", "id:ghost-secret")]
        );
    }

    #[tokio::test]
    #[serial(settings_data_dir)]
    async fn unrelated_saves_keep_vaulted_credentials_and_edits_replace_them() {
        let tmp = TempDir::new().unwrap();
        let _settings_dir = SettingsDataDirGuard::set(tmp.path());
        let (vault, store) = vault();
        save_hosts(
            &store,
            vec![s3_host("h1", "old"), smms_host("h2", Some("token"))],
        )
        .await
        .unwrap();

        update_settings_in(store.clone(), None, |settings| {
            settings.pandoc_path = Some("/x".into());
            Ok(())
        })
        .await
        .unwrap();
        save_channels(&store, vec![ghost_channel("c1", "key")])
            .await
            .unwrap();
        assert_eq!(
            read_with_credentials(&store)
                .await
                .unwrap()
                .image_hosts
                .hosts,
            [s3_host("h1", "old"), smms_host("h2", Some("token"))]
        );

        // One rotated, one cleared by the user.
        save_hosts(&store, vec![s3_host("h1", "new"), smms_host("h2", None)])
            .await
            .unwrap();
        assert_eq!(
            read_with_credentials(&store)
                .await
                .unwrap()
                .image_hosts
                .hosts,
            [s3_host("h1", "new"), smms_host("h2", None)]
        );

        // Removing a host removes its credential, and only its credential.
        save_hosts(&store, vec![]).await.unwrap();
        let entries = vault.lock().unwrap().entries.clone();
        assert_eq!(entries.values().collect::<Vec<_>>(), ["key"]);
    }

    #[tokio::test]
    #[serial(settings_data_dir)]
    async fn plaintext_credentials_from_earlier_versions_are_migrated() {
        let tmp = TempDir::new().unwrap();
        let _settings_dir = SettingsDataDirGuard::set(tmp.path());
        let path = tmp.path().join("settings.json");
        let legacy = GlobalSettings {
            image_hosts: ImageHostSettings {
                hosts: vec![s3_host("h1", "legacy-secret")],
                active_host_id: Some("h1".into()),
                auto_on_paste: true,
            },
            ..Default::default()
        };
        std::fs::write(&path, serde_json::to_string(&legacy).unwrap()).unwrap();
        let (vault, store) = vault();

        // Usable before the migration, and an unavailable vault loses nothing.
        assert_eq!(read_with_credentials(&store).await.unwrap(), legacy);
        vault.lock().unwrap().locked = true;
        migrate_plaintext_credentials(store.clone()).await.unwrap();
        assert!(std::fs::read_to_string(&path)
            .unwrap()
            .contains("legacy-secret"));

        vault.lock().unwrap().locked = false;
        // Spawned, as at startup.
        tokio::spawn(migrate_plaintext_credentials(store.clone()))
            .await
            .unwrap()
            .unwrap();
        assert!(!std::fs::read_to_string(&path)
            .unwrap()
            .contains("legacy-secret"));
        assert_eq!(read_with_credentials(&store).await.unwrap(), legacy);
    }

    #[tokio::test]
    #[serial(settings_data_dir)]
    async fn a_locked_vault_fails_the_save_and_the_read_instead_of_leaking_or_blanking() {
        let tmp = TempDir::new().unwrap();
        let _settings_dir = SettingsDataDirGuard::set(tmp.path());
        let path = tmp.path().join("settings.json");
        let (vault, store) = vault();
        save_hosts(&store, vec![s3_host("h1", "first")])
            .await
            .unwrap();
        let before = std::fs::read(&path).unwrap();

        vault.lock().unwrap().locked = true;
        assert!(save_hosts(&store, vec![s3_host("h1", "second")])
            .await
            .is_err());
        assert!(read_with_credentials(&store).await.is_err());
        assert_eq!(std::fs::read(&path).unwrap(), before);
        // Other settings stay usable.
        update_settings_in(store.clone(), None, |settings| {
            settings.pandoc_path = Some("/x".into());
            Ok(())
        })
        .await
        .unwrap();

        vault.lock().unwrap().locked = false;
        assert_eq!(
            read_with_credentials(&store)
                .await
                .unwrap()
                .image_hosts
                .hosts,
            [s3_host("h1", "first")]
        );
    }

    #[tokio::test]
    #[serial(settings_data_dir)]
    async fn desktop_keeps_credentials_in_the_settings_file() {
        let tmp = TempDir::new().unwrap();
        let _settings_dir = SettingsDataDirGuard::set(tmp.path());
        replace_credential_section(CredentialSection::ImageHosts, |settings| {
            settings.image_hosts.hosts = vec![s3_host("h1", "desktop-secret")];
            Ok(())
        })
        .await
        .unwrap();
        assert!(std::fs::read_to_string(tmp.path().join("settings.json"))
            .unwrap()
            .contains("desktop-secret"));
        assert_eq!(
            read_global_settings_with_credentials()
                .await
                .unwrap()
                .image_hosts
                .hosts,
            [s3_host("h1", "desktop-secret")]
        );
    }

    fn write_minimal_project(dir: &TempDir, overlay_toml: &str) {
        let novelist_dir = dir.path().join(".novelist");
        std::fs::create_dir(&novelist_dir).unwrap();
        let content = format!("[project]\nname = \"T\"\n\n{overlay_toml}");
        std::fs::write(novelist_dir.join("project.toml"), content).unwrap();
    }

    #[tokio::test]
    async fn write_project_settings_patches_view_and_leaves_new_file_untouched() {
        let dir = TempDir::new().unwrap();
        write_minimal_project(
            &dir,
            r#"[new_file]
template = "Chapter {N}"
"#,
        );
        let dir_str = dir.path().to_string_lossy().to_string();

        write_project_settings(
            dir_str.clone(),
            Some(ViewConfig {
                sort_mode: Some("name-desc".into()),
                show_hidden_files: Some(true),
                wrap_file_names: None,
                sidebar_font_size: None,
            }),
            None,
            None,
            None,
        )
        .await
        .unwrap();

        let config = read_project_config_if_any(&dir_str).await.unwrap();
        assert_eq!(config.view.sort_mode.as_deref(), Some("name-desc"));
        assert_eq!(config.view.show_hidden_files, Some(true));
        assert_eq!(
            config.new_file.template.as_deref(),
            Some("Chapter {N}"),
            "existing new_file template must be preserved"
        );
    }

    #[tokio::test]
    #[serial(settings_data_dir)]
    async fn get_effective_settings_merges_global_with_project_overlay() {
        let global_tmp = TempDir::new().unwrap();
        let _settings_dir = SettingsDataDirGuard::set(global_tmp.path());

        let dir = TempDir::new().unwrap();
        write_minimal_project(
            &dir,
            r#"[view]
show_hidden_files = true
"#,
        );
        // Can't write ~/.novelist/settings.json in tests — exercise directly via
        // resolve() in the settings model (covered in models/settings.rs tests).
        // This test checks that project overlay flows through the command.
        let eff = get_effective_settings(Some(dir.path().to_string_lossy().into()))
            .await
            .unwrap();
        assert!(eff.view.show_hidden_files);
        assert!(eff.is_project_scoped);
    }

    #[tokio::test]
    #[serial(settings_data_dir)]
    async fn mobile_new_file_dirs_follow_a_relocated_project() {
        let global_tmp = TempDir::new().unwrap();
        let _settings_dir = SettingsDataDirGuard::set(global_tmp.path());
        let old_project =
            Path::new("/var/mobile/Containers/Data/Application/8F1C/Documents/Projects/书");
        let mut stored = NewFileConfig {
            default_dir: Some(
                old_project
                    .join("正文/第一卷")
                    .to_string_lossy()
                    .into_owned(),
            ),
            last_used_dir: Some(old_project.to_string_lossy().into_owned()),
            ..NewFileConfig::default()
        };
        store_new_file_dirs_relative(&mut stored, &[old_project]);
        assert_eq!(stored.default_dir.as_deref(), Some("正文/第一卷"));
        assert_eq!(stored.last_used_dir.as_deref(), Some("."));

        // After an app update the same project lives under a new container.
        let dir = TempDir::new().unwrap();
        write_minimal_project(
            &dir,
            &format!("[new_file]\n{}", toml::to_string(&stored).unwrap()),
        );
        let eff = get_effective_settings(Some(dir.path().to_string_lossy().into()))
            .await
            .unwrap();
        assert_eq!(
            eff.new_file.default_dir.as_deref(),
            Some(
                dir.path()
                    .join("正文")
                    .join("第一卷")
                    .to_string_lossy()
                    .as_ref()
            )
        );
        assert_eq!(
            eff.new_file.last_used_dir.as_deref(),
            Some(dir.path().to_string_lossy().as_ref())
        );
    }

    #[tokio::test]
    #[serial(settings_data_dir)]
    async fn get_effective_settings_scratch_mode_is_not_project_scoped() {
        let global_tmp = TempDir::new().unwrap();
        let _settings_dir = SettingsDataDirGuard::set(global_tmp.path());

        let eff = get_effective_settings(None).await.unwrap();
        assert!(!eff.is_project_scoped);
    }

    #[tokio::test]
    async fn write_project_settings_errors_without_project_toml() {
        let dir = TempDir::new().unwrap();
        let res = write_project_settings(
            dir.path().to_string_lossy().to_string(),
            Some(ViewConfig::default()),
            None,
            None,
            None,
        )
        .await;
        assert!(matches!(res, Err(AppError::FileNotFound(_))));
    }

    #[tokio::test]
    async fn write_project_settings_roundtrip_survives_existing_fields() {
        // Verifies the whole-config roundtrip: patching [view] must not clobber
        // [project] or [writing].
        let dir = TempDir::new().unwrap();
        let novelist_dir = dir.path().join(".novelist");
        std::fs::create_dir(&novelist_dir).unwrap();
        std::fs::write(
            novelist_dir.join("project.toml"),
            r#"[project]
name = "Preserve Me"
type = "novel"
version = "0.1.0"

[writing]
daily_goal = 1234
auto_save_minutes = 7
"#,
        )
        .unwrap();

        let dir_str = dir.path().to_string_lossy().to_string();
        write_project_settings(
            dir_str.clone(),
            Some(ViewConfig {
                sort_mode: Some("mtime-desc".into()),
                show_hidden_files: None,
                wrap_file_names: Some(true),
                sidebar_font_size: None,
            }),
            None,
            None,
            None,
        )
        .await
        .unwrap();

        let config = read_project_config_if_any(&dir_str).await.unwrap();
        assert_eq!(config.project.name, "Preserve Me");
        assert_eq!(config.writing.daily_goal, 1234);
        assert_eq!(config.writing.auto_save_minutes, 7);
        assert_eq!(config.view.sort_mode.as_deref(), Some("mtime-desc"));
        assert_eq!(config.view.wrap_file_names, Some(true));
    }

    #[tokio::test]
    #[serial(settings_data_dir)]
    async fn concurrent_global_commands_preserve_every_changed_section() {
        use crate::commands::{export, image_host, publish};
        use crate::models::image_host::ImageHostSettings;
        use crate::models::publish::{ChannelConfig, PlatformConfig, PublishSettings};

        let dir = TempDir::new().unwrap();
        let _settings_dir = SettingsDataDirGuard::set(dir.path());
        std::fs::write(dir.path().join("settings.json"), b"{}").unwrap();
        let publish_settings = PublishSettings {
            channels: vec![ChannelConfig {
                id: "medium-test".into(),
                name: "Test publication".into(),
                config: PlatformConfig::Medium {
                    token: "test-only".into(),
                },
            }],
        };
        let image_settings = ImageHostSettings {
            auto_on_paste: true,
            ..Default::default()
        };
        let (view, new_file, publish, image, pandoc) = tokio::join!(
            write_global_settings(
                Some(ViewConfig {
                    show_hidden_files: Some(true),
                    ..Default::default()
                }),
                None,
                None,
                None,
            ),
            write_global_settings(
                None,
                Some(NewFileConfig {
                    template: Some("Chapter {N}".into()),
                    ..Default::default()
                }),
                None,
                None,
            ),
            publish::set_publish_settings(publish_settings.clone()),
            image_host::set_image_host_settings(image_settings.clone()),
            export::set_pandoc_path(Some(" /test/pandoc ".into())),
        );
        view.unwrap();
        new_file.unwrap();
        publish.unwrap();
        image.unwrap();
        pandoc.unwrap();

        let saved = read_json::<GlobalSettings>(&dir.path().join("settings.json"))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(saved.view.show_hidden_files, Some(true));
        assert_eq!(saved.new_file.template.as_deref(), Some("Chapter {N}"));
        assert_eq!(saved.publish, publish_settings);
        assert_eq!(saved.image_hosts, image_settings);
        assert_eq!(saved.pandoc_path.as_deref(), Some("/test/pandoc"));
    }

    #[tokio::test]
    #[serial(settings_data_dir)]
    async fn malformed_global_settings_reject_all_mutations_without_changing_bytes() {
        let dir = TempDir::new().unwrap();
        let _settings_dir = SettingsDataDirGuard::set(dir.path());
        let path = dir.path().join("settings.json");
        let original = b"{\"publish\":{\"channels\":[unknown-provider-data";
        std::fs::write(&path, original).unwrap();

        assert!(matches!(
            write_global_settings(Some(ViewConfig::default()), None, None, None).await,
            Err(AppError::Json(_))
        ));
        assert!(matches!(
            crate::commands::publish::set_publish_settings(Default::default()).await,
            Err(AppError::Json(_))
        ));
        assert!(matches!(
            crate::commands::image_host::set_image_host_settings(Default::default()).await,
            Err(AppError::Json(_))
        ));
        assert!(matches!(
            crate::commands::export::set_pandoc_path(Some("/test/pandoc".into())).await,
            Err(AppError::Json(_))
        ));
        assert_eq!(std::fs::read(path).unwrap(), original);
    }

    #[tokio::test]
    #[serial(settings_data_dir)]
    async fn rejected_global_update_preserves_original_bytes() {
        let dir = TempDir::new().unwrap();
        let _settings_dir = SettingsDataDirGuard::set(dir.path());
        let path = dir.path().join("settings.json");
        let original = b"{ \"pandoc_path\": \"/original/pandoc\" }\n";
        std::fs::write(&path, original).unwrap();

        let error = update_global_settings(|current| {
            current.pandoc_path = Some("/must-not-persist".into());
            Err(AppError::InvalidInput("rejected update".into()))
        })
        .await
        .unwrap_err();

        assert!(matches!(error, AppError::InvalidInput(_)));
        assert_eq!(std::fs::read(path).unwrap(), original);
    }

    #[tokio::test]
    async fn failed_serialization_preserves_original_bytes() {
        struct Unserializable;
        impl serde::Serialize for Unserializable {
            fn serialize<S>(&self, _serializer: S) -> Result<S::Ok, S::Error>
            where
                S: serde::Serializer,
            {
                Err(serde::ser::Error::custom("serialization rejected"))
            }
        }
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("settings.json");
        let original = b"{ \"pandoc_path\": \"/original/pandoc\" }\n";
        std::fs::write(&path, original).unwrap();

        assert!(matches!(
            atomic_write_json_private(&path, &Unserializable).await,
            Err(AppError::Json(_))
        ));
        assert_eq!(std::fs::read(path).unwrap(), original);
    }

    #[tokio::test]
    #[serial(settings_data_dir)]
    async fn failed_global_write_preserves_original_bytes() {
        let dir = TempDir::new().unwrap();
        let home = dir.path().join("home");
        let retained_home = dir.path().join("retained-home");
        std::fs::create_dir(&home).unwrap();
        let _settings_dir = SettingsDataDirGuard::set(&home);
        let original = b"{ \"pandoc_path\": \"/original/pandoc\" }\n";
        std::fs::write(home.join("settings.json"), original).unwrap();
        let home_to_block = home.clone();
        let retained = retained_home.clone();

        let result = update_global_settings(move |current| {
            current.pandoc_path = Some("/must-not-persist".into());
            // Force a filesystem error after the valid read, without relying
            // on platform-specific permissions or process privileges.
            std::fs::rename(&home_to_block, &retained)?;
            std::fs::write(&home_to_block, b"not a directory")?;
            Ok(())
        })
        .await;

        std::fs::remove_file(&home).unwrap();
        std::fs::rename(&retained_home, &home).unwrap();
        assert!(result.is_err());
        assert_eq!(std::fs::read(home.join("settings.json")).unwrap(), original);
    }

    #[cfg(unix)]
    #[tokio::test]
    #[serial(settings_data_dir)]
    async fn global_settings_holding_secrets_become_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let dir = TempDir::new().unwrap();
        let home = dir.path().join("home");
        std::fs::create_dir(&home).unwrap();
        let _settings_dir = SettingsDataDirGuard::set(&home);
        let path = home.join("settings.json");
        // A settings file created before secrets were written owner-only.
        std::fs::write(&path, b"{}").unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();

        update_global_settings(|current| {
            current.pandoc_path = Some("/opt/pandoc".into());
            Ok(())
        })
        .await
        .unwrap();

        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    #[tokio::test]
    async fn malformed_project_settings_preserve_original_bytes() {
        let dir = TempDir::new().unwrap();
        write_minimal_project(&dir, "[view\nmalformed");
        let path = dir.path().join(".novelist/project.toml");
        let original = std::fs::read(&path).unwrap();

        let result = write_project_settings(
            dir.path().to_string_lossy().into_owned(),
            Some(ViewConfig::default()),
            None,
            None,
            None,
        )
        .await;

        assert!(matches!(result, Err(AppError::TomlParse(_))));
        assert_eq!(std::fs::read(path).unwrap(), original);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn concurrent_project_alias_updates_preserve_both_sections() {
        let dir = TempDir::new().unwrap();
        write_minimal_project(&dir, "");
        let alias_dir = TempDir::new().unwrap();
        let alias = alias_dir.path().join("project-link");
        std::os::unix::fs::symlink(dir.path(), &alias).unwrap();

        let (view, new_file) = tokio::join!(
            write_project_settings(
                dir.path().to_string_lossy().into_owned(),
                Some(ViewConfig {
                    show_hidden_files: Some(true),
                    ..Default::default()
                }),
                None,
                None,
                None,
            ),
            write_project_settings(
                alias.to_string_lossy().into_owned(),
                None,
                Some(NewFileConfig {
                    template: Some("Chapter {N}".into()),
                    ..Default::default()
                }),
                None,
                None,
            ),
        );
        view.unwrap();
        new_file.unwrap();
        let saved = read_project_config(dir.path()).await.unwrap();
        assert_eq!(saved.view.show_hidden_files, Some(true));
        assert_eq!(saved.new_file.template.as_deref(), Some("Chapter {N}"));
    }

    #[tokio::test]
    async fn held_project_transaction_does_not_block_other_projects() {
        let held_project = TempDir::new().unwrap();
        let other_project = TempDir::new().unwrap();
        write_minimal_project(&other_project, "");
        let _held = acquire_project_settings_guard(held_project.path())
            .await
            .unwrap();

        tokio::time::timeout(
            std::time::Duration::from_secs(5),
            write_project_settings(
                other_project.path().to_string_lossy().into_owned(),
                Some(ViewConfig {
                    show_hidden_files: Some(true),
                    ..Default::default()
                }),
                None,
                None,
                None,
            ),
        )
        .await
        .unwrap()
        .unwrap();
        assert_eq!(
            read_project_config(other_project.path())
                .await
                .unwrap()
                .view
                .show_hidden_files,
            Some(true)
        );
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[serial(settings_data_dir)]
    async fn aliased_global_paths_share_transaction_ownership() {
        let dir = TempDir::new().unwrap();
        let home = dir.path().join("home");
        let alias = dir.path().join("home-link");
        std::fs::create_dir(&home).unwrap();
        std::os::unix::fs::symlink(&home, &alias).unwrap();
        let _settings_dir = SettingsDataDirGuard::set(&home);
        std::fs::write(home.join("settings.json"), b"{}").unwrap();
        let (entered, wait_entered) = tokio::sync::oneshot::channel();
        let (release, wait_release) = std::sync::mpsc::channel();
        let first = tokio::spawn(update_global_settings(move |current| {
            current.view.show_hidden_files = Some(true);
            entered.send(()).unwrap();
            wait_release
                .recv_timeout(std::time::Duration::from_secs(5))
                .unwrap();
            Ok(())
        }));
        wait_entered.await.unwrap();
        let _alias_dir = SettingsDataDirGuard::set(&alias);
        // The second transaction must observe the first one's pending update
        // even though it addresses the same file via a symlinked home.
        let second = update_global_settings(|current| {
            assert_eq!(current.view.show_hidden_files, Some(true));
            current.new_file.template = Some("Chapter {N}".into());
            Ok(())
        });
        tokio::pin!(second);
        let early_result =
            tokio::time::timeout(std::time::Duration::from_millis(100), second.as_mut()).await;
        release.send(()).unwrap();
        assert!(
            early_result.is_err(),
            "alias update completed before the transaction released its guard"
        );
        second.await.unwrap();
        first.await.unwrap().unwrap();
        let saved = read_json::<GlobalSettings>(&home.join("settings.json"))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(saved.view.show_hidden_files, Some(true));
        assert_eq!(saved.new_file.template.as_deref(), Some("Chapter {N}"));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    #[serial(settings_data_dir)]
    async fn cancelling_command_keeps_started_transaction_owned_until_commit() {
        let dir = TempDir::new().unwrap();
        let _settings_dir = SettingsDataDirGuard::set(dir.path());
        std::fs::write(dir.path().join("settings.json"), b"{}").unwrap();
        let (entered, wait_entered) = tokio::sync::oneshot::channel();
        let (release, wait_release) = std::sync::mpsc::channel();
        let first = tokio::spawn(update_global_settings(move |current| {
            current.view.show_hidden_files = Some(true);
            entered.send(()).unwrap();
            wait_release
                .recv_timeout(std::time::Duration::from_secs(5))
                .unwrap();
            Ok(())
        }));
        wait_entered.await.unwrap();
        first.abort();
        assert!(first.await.unwrap_err().is_cancelled());
        release.send(()).unwrap();
        update_global_settings(|current| {
            assert_eq!(current.view.show_hidden_files, Some(true));
            current.new_file.template = Some("Chapter {N}".into());
            Ok(())
        })
        .await
        .unwrap();
        let saved = read_json::<GlobalSettings>(&dir.path().join("settings.json"))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(saved.view.show_hidden_files, Some(true));
        assert_eq!(saved.new_file.template.as_deref(), Some("Chapter {N}"));
    }

    #[tokio::test]
    #[serial(settings_data_dir)]
    async fn first_use_write_survives_another_commit_during_path_resolution() {
        let dir = TempDir::new().unwrap();
        let _settings_dir = SettingsDataDirGuard::set(dir.path());
        let path = dir.path().join("settings.json");
        let (entered, wait_entered) = tokio::sync::oneshot::channel();
        let (release, wait_release) = tokio::sync::oneshot::channel();
        *MISSING_GLOBAL_SETTINGS_PAUSE.lock().await = Some(MissingGlobalSettingsPause {
            path: path.clone(),
            entered,
            release: wait_release,
        });
        let paused = tokio::spawn(write_global_settings(
            Some(ViewConfig {
                show_hidden_files: Some(true),
                ..Default::default()
            }),
            None,
            None,
            None,
        ));
        wait_entered.await.unwrap();
        // Commit between the paused writer's canonicalize(NotFound) and
        // symlink_metadata, so that the latter observes a regular file.
        let committed = crate::commands::export::set_pandoc_path(Some("/test/pandoc".into())).await;
        release.send(()).unwrap();
        committed.unwrap();
        paused.await.unwrap().unwrap();

        let saved = read_json::<GlobalSettings>(&path).await.unwrap().unwrap();
        assert_eq!(saved.view.show_hidden_files, Some(true));
        assert_eq!(saved.pandoc_path.as_deref(), Some("/test/pandoc"));
    }
}
