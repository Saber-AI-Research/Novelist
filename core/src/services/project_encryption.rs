//! Opt-in E2EE transport. No plaintext fallback or key escrow.
//! Content: AES-256-GCM with a fresh random 96-bit nonce and path-bound AAD.
//! Names: a distinct key and deterministic keyed BLAKE3 nonce over the full
//! logical path. A nonce only ever encrypts that same path component.
//! Equality, depth, sizes and timing remain visible; names and bodies do not.
mod password;
use crate::{
    services::{
        account, cloud, sidecar,
        webdav::{self, DavEntry, WebDavAuth},
    },
    AppError,
};
use aes_gcm::{
    aead::{Aead, KeyInit, Payload},
    Aes256Gcm, Nonce,
};
use base64::{
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
    Engine,
};
use password::PasswordKey;
use reqwest::Url;
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    sync::{Arc, LazyLock, Mutex, Weak},
};

const MAGIC: &[u8] = b"NOVELIST-E2EE1\0";
type Policies = BTreeMap<String, Policy>;
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Policy {
    endpoint: String,
    username: String,
    key_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    password: Option<PasswordKey>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    vault_slot: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    remember_key: Option<bool>,
}
#[derive(Clone)]
pub(crate) struct Key {
    master: [u8; 32],
    content: [u8; 32],
    names: [u8; 32],
    nonce: [u8; 32],
    id: String,
}
static KEYS: LazyLock<Mutex<BTreeMap<String, Arc<Key>>>> =
    LazyLock::new(|| Mutex::new(BTreeMap::new()));
static POLICY_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static DISCOVERY_LOCKS: LazyLock<Mutex<BTreeMap<String, Weak<tokio::sync::Mutex<()>>>>> =
    LazyLock::new(|| Mutex::new(BTreeMap::new()));
/// When each scope was last probed for a password header. A probe is reused
/// for `DISCOVERY_TTL` so per-second editor syncs and settings refreshes do not
/// each cost a WebDAV round trip, while every transfer path (sync sessions,
/// snapshots, plain transport) still notices encryption enabled elsewhere.
static DISCOVERED: LazyLock<Mutex<BTreeMap<String, std::time::Instant>>> =
    LazyLock::new(|| Mutex::new(BTreeMap::new()));
const DISCOVERY_TTL: std::time::Duration = std::time::Duration::from_secs(30);
const PASSWORD_FILE: &str = "novelist-encryption.json";
fn err() -> AppError {
    AppError::Custom(
        "Project encryption is locked, invalid, or authentication failed; no plaintext was sent"
            .into(),
    )
}
fn policy_path() -> std::path::PathBuf {
    crate::services::sync::data_root().join("cloud/project-encryption.json")
}
fn scope(endpoint: &str, user: &str) -> String {
    blake3::hash(format!("{}\0{}", endpoint.trim_end_matches('/'), user).as_bytes())
        .to_hex()
        .to_string()
}
fn policies() -> Result<Policies, AppError> {
    #[cfg(test)]
    if std::env::var_os("NOVELIST_SYNC_DATA_DIR").is_none() {
        return Ok(Policies::new());
    }
    match std::fs::read(policy_path()) {
        Ok(b) if b.len() <= 65536 => serde_json::from_slice(&b).map_err(|_| err()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
        _ => Err(err()),
    }
}
impl Key {
    fn from_base64(value: &str) -> Result<Self, AppError> {
        let mut raw = STANDARD.decode(value).map_err(|_| err())?;
        if raw.len() != 32 || STANDARD.encode(&raw) != value {
            return Err(err());
        }
        let key = Self {
            master: raw.as_slice().try_into().map_err(|_| err())?,
            content: blake3::derive_key("novelist.project.content.v1", &raw),
            names: blake3::derive_key("novelist.project.names.v1", &raw),
            nonce: blake3::derive_key("novelist.project.name-nonce.v1", &raw),
            id: blake3::derive_key("novelist.project.key-id.v1", &raw)
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect(),
        };
        raw.fill(0);
        Ok(key)
    }
    fn seal(&self, path: &str, bytes: &[u8]) -> Result<Vec<u8>, AppError> {
        let mut nonce = [0u8; 12];
        getrandom::getrandom(&mut nonce).map_err(|_| err())?;
        let ct = Aes256Gcm::new_from_slice(&self.content)
            .map_err(|_| err())?
            .encrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: bytes,
                    aad: path.as_bytes(),
                },
            )
            .map_err(|_| err())?;
        let mut out = MAGIC.to_vec();
        out.extend(nonce);
        out.extend(ct);
        Ok(out)
    }
    fn open(&self, path: &str, bytes: &[u8]) -> Result<Vec<u8>, AppError> {
        if bytes.len() < MAGIC.len() + 28 || !bytes.starts_with(MAGIC) {
            return Err(err());
        }
        let n = MAGIC.len();
        Aes256Gcm::new_from_slice(&self.content)
            .map_err(|_| err())?
            .decrypt(
                Nonce::from_slice(&bytes[n..n + 12]),
                Payload {
                    msg: &bytes[n + 12..],
                    aad: path.as_bytes(),
                },
            )
            .map_err(|_| err())
    }
    fn encode_path(&self, path: &str) -> Result<String, AppError> {
        webdav::validate_remote_path(path)?;
        let mut parent = String::new();
        let mut out = Vec::new();
        for name in path.split('/').filter(|s| !s.is_empty()) {
            if !parent.is_empty() {
                parent.push('/');
            }
            parent.push_str(name);
            let digest = blake3::keyed_hash(&self.nonce, parent.as_bytes());
            let nonce = &digest.as_bytes()[..12];
            let ct = Aes256Gcm::new_from_slice(&self.names)
                .map_err(|_| err())?
                .encrypt(
                    Nonce::from_slice(nonce),
                    Payload {
                        msg: name.as_bytes(),
                        aad: parent.rsplit_once('/').map_or("", |p| p.0).as_bytes(),
                    },
                )
                .map_err(|_| err())?;
            let mut b = nonce.to_vec();
            b.extend(ct);
            let encoded = URL_SAFE_NO_PAD.encode(b);
            if encoded.len() > 255 {
                return Err(AppError::InvalidInput("Encrypted filename exceeds the server's 255-byte limit; shorten it before syncing".into()));
            }
            out.push(encoded);
        }
        Ok(out.join("/"))
    }
    fn decode_path(&self, path: &str) -> Result<String, AppError> {
        let mut out = String::new();
        for token in path.split('/').filter(|s| !s.is_empty()) {
            let b = URL_SAFE_NO_PAD.decode(token).map_err(|_| err())?;
            if b.len() < 29 || URL_SAFE_NO_PAD.encode(&b) != token {
                return Err(err());
            }
            let clear = Aes256Gcm::new_from_slice(&self.names)
                .map_err(|_| err())?
                .decrypt(
                    Nonce::from_slice(&b[..12]),
                    Payload {
                        msg: &b[12..],
                        aad: out.as_bytes(),
                    },
                )
                .map_err(|_| err())?;
            let name = String::from_utf8(clear).map_err(|_| err())?;
            webdav::validate_remote_path(&name)?;
            if name.is_empty() || name.contains('/') {
                return Err(err());
            }
            if !out.is_empty() {
                out.push('/');
            }
            out.push_str(&name);
            if blake3::keyed_hash(&self.nonce, out.as_bytes()).as_bytes()[..12] != b[..12] {
                return Err(err());
            }
        }
        Ok(out)
    }
}

impl Drop for Key {
    fn drop(&mut self) {
        self.master.fill(0);
        self.content.fill(0);
        self.names.fill(0);
        self.nonce.fill(0);
    }
}
pub(crate) struct Transport {
    key: Arc<Key>,
    base: String,
    logical: String,
}
impl Transport {
    pub fn namespace(&self) -> String {
        format!("e2ee-v1-{}", &self.key.id[..24])
    }
    pub fn url(&self) -> Result<Url, AppError> {
        webdav::remote_url(
            &self.base,
            &format!(
                "{}/{}",
                self.namespace(),
                self.key.encode_path(&self.logical)?
            ),
        )
    }
    pub fn seal(&self, b: &[u8]) -> Result<Vec<u8>, AppError> {
        self.key.seal(&self.logical, b)
    }
    pub fn open(&self, b: &[u8]) -> Result<Vec<u8>, AppError> {
        self.key.open(&self.logical, b)
    }
    pub fn entries(&self, entries: Vec<DavEntry>) -> Result<Vec<DavEntry>, AppError> {
        let physical_root = webdav::remote_url(&self.base, &self.namespace())?;
        let mut result = Vec::new();
        let mut foreign = 0usize;
        for mut entry in entries {
            let encoded = webdav::relative_href(&physical_root, &entry.href)?;
            // A name this key never wrote (`.DS_Store` from Finder, `._*`,
            // server items) is not part of the project: skip it instead of
            // failing every listing of the folder. A name that does decode
            // must still lie inside the requested path.
            let Ok(logical) = self.key.decode_path(&encoded) else {
                foreign += 1;
                continue;
            };
            if logical != self.logical && !logical.starts_with(&format!("{}/", self.logical)) {
                return Err(err());
            }
            entry.href = webdav::remote_url(&self.base, &logical)?.to_string();
            // Ciphertext length is not plaintext length.
            entry.content_length = None;
            result.push(entry);
        }
        if foreign > 0 && result.is_empty() {
            // Nothing decoded, not even the listed folder itself: this is not
            // a stray file but the wrong key or namespace. Never read that as
            // an empty (all files deleted) folder.
            return Err(err());
        }
        if foreign > 0 {
            // Counts only: names and paths never reach diagnostics.
            tracing::warn!(
                "encrypted listing skipped {foreign} entries not written by this project key"
            );
        }
        Ok(result)
    }
}
/// The transport for a read. A recent "no password header" probe is reused
/// for `DISCOVERY_TTL`: a plaintext read discloses nothing.
pub(crate) async fn transport(
    base: &str,
    path: &str,
    auth: &WebDavAuth,
) -> Result<Option<Transport>, AppError> {
    transport_with(base, path, auth, false).await
}

/// The transport for a write (PUT, MKCOL). A plaintext write is allowed only
/// after a fresh probe found no password header: another device may have
/// enabled encryption a moment ago, and a cached miss must not send it
/// plaintext ("no plaintext fallback").
pub(crate) async fn transport_for_write(
    base: &str,
    path: &str,
    auth: &WebDavAuth,
) -> Result<Option<Transport>, AppError> {
    transport_with(base, path, auth, true).await
}

async fn transport_with(
    base: &str,
    path: &str,
    auth: &WebDavAuth,
    reprobe: bool,
) -> Result<Option<Transport>, AppError> {
    if !matches!(
        path.split('/').next(),
        Some("novelist-sync" | "novelist-snapshots" | "novelist")
    ) {
        return Ok(None);
    }
    let id = scope(base, &auth.username);
    let cached = KEYS.lock().map_err(|_| err())?.get(&id).cloned();
    let mut policy = policies()?.remove(&id);
    if policy.is_none() && cached.is_none() {
        // Re-probes once the previous probe is stale, so a long-lived process
        // notices encryption another device enabled (snapshots included).
        Box::pin(discover_password_policy(base, auth, reprobe)).await?;
        policy = policies()?.remove(&id);
    }
    let Some(policy) = policy else {
        // Once this process used an encrypted scope, losing its policy during
        // an in-flight transfer must not switch subsequent requests to plaintext.
        return if cached.is_some() {
            Err(err())
        } else {
            Ok(None)
        };
    };
    let key = load_key(&id, &policy).await?;
    if key.id != policy.key_id {
        return Err(err());
    }
    Ok(Some(Transport {
        key,
        base: base.to_owned(),
        logical: path.to_owned(),
    }))
}
pub(crate) fn binding_id(endpoint: &str, username: &str) -> Result<Option<String>, AppError> {
    Ok(policies()?
        .get(&scope(endpoint, username))
        .map(|p| p.key_id.clone()))
}

/// Check again at the start of each plain session: another device may have
/// enabled encryption since this process first opened the folder.
pub(crate) async fn prepare(endpoint: &str, auth: &WebDavAuth) -> Result<(), AppError> {
    let id = scope(endpoint, &auth.username);
    if !policies()?.contains_key(&id) {
        discover_password_policy(endpoint, auth, false).await?;
    }
    Ok(())
}
pub async fn status() -> Result<serde_json::Value, AppError> {
    let lease = cloud::lease_account(None).await?;
    let endpoint = lease.application_url()?;
    let id = scope(&endpoint, &lease.auth().username);
    if policies()?
        .get(&id)
        .is_none_or(|policy| policy.password.is_none())
    {
        discover_password_policy(&endpoint, lease.auth(), false).await?;
    }
    let policy = policies()?.remove(&id);
    if policy.is_none() && KEYS.lock().map_err(|_| err())?.contains_key(&id) {
        return Err(err());
    }
    let locked = match &policy {
        Some(policy) => load_key(&id, policy).await.is_err(),
        None => false,
    };
    Ok(
        serde_json::json!({"enabled":policy.is_some(),"locked":locked,
        "mode":policy.as_ref().map(|p|if p.password.is_some(){"password"}else{"legacy"})}),
    )
}

/// Desktop keeps a remembered key the way it keeps the WebDAV app password:
/// in a 0600 file inside the 0700 application data folder. macOS Keychain
/// entries are bound to the code signature, so every locally signed rebuild
/// would otherwise lose them (and Novelist never shows Keychain prompts). The
/// project files on this disk are plaintext anyway; the sync password guards
/// the cloud copy, not this device. Mobile keeps the platform vault.
#[cfg(not(mobile))]
fn key_file(id: &str) -> std::path::PathBuf {
    cloud::cloud_dir().join(format!("project-key-{id}"))
}
#[cfg(not(mobile))]
fn remember_key_file(id: &str, raw: &str) -> Result<(), AppError> {
    cloud::write_record(&key_file(id), raw.as_bytes())
}
#[cfg(not(mobile))]
fn key_file_missing(id: &str) -> Result<bool, AppError> {
    Ok(cloud::read_record(&key_file(id))?.is_none())
}

/// The remembered master key, if any. A Keychain record the OS will not
/// release without an authorization prompt reads as locked, not as an error.
async fn remembered_key(id: &str, policy: &Policy) -> Result<Option<String>, AppError> {
    #[cfg(not(mobile))]
    if let Some(bytes) = cloud::read_record(&key_file(id)).map_err(|_| err())? {
        return String::from_utf8(bytes).map(Some).map_err(|_| err());
    }
    account::config_vault_read(&vault_slot(id, policy)?)
        .await
        .map_err(|_| err())
}

fn vault_slot(id: &str, policy: &Policy) -> Result<String, AppError> {
    let prefix = format!("project-e2ee:{id}");
    match &policy.vault_slot {
        Some(slot) if slot.starts_with(&format!("{prefix}:")) && slot.len() <= 160 => {
            Ok(slot.clone())
        }
        Some(_) => Err(err()),
        None => Ok(prefix),
    }
}

async fn load_key(id: &str, policy: &Policy) -> Result<Arc<Key>, AppError> {
    if let Some(key) = KEYS.lock().map_err(|_| err())?.get(id).cloned() {
        if key.id == policy.key_id {
            return Ok(key);
        }
        return Err(err());
    }
    if policy.remember_key == Some(false) {
        return Err(err());
    }
    let raw = remembered_key(id, policy).await?.ok_or_else(err)?;
    let key = Arc::new(Key::from_base64(&raw)?);
    if key.id != policy.key_id {
        return Err(err());
    }
    #[cfg(not(mobile))]
    if key_file_missing(id)? {
        // Found only in a Keychain slot from an earlier build: move it to the
        // key file so the next rebuild of the app can still read it.
        if remember_key_file(id, &raw).is_ok() {
            let _ = account::config_vault_write(&vault_slot(id, policy)?, None).await;
        }
    }
    KEYS.lock()
        .map_err(|_| err())?
        .insert(id.to_owned(), key.clone());
    Ok(key)
}

/// Discover a password-protected folder once before permitting any project
/// transfer. A locked or malformed encrypted folder never falls back to plain
/// uploads just because this device has not seen its configuration before.
/// `force`: probe even if a recent probe found nothing (before a write).
fn discovery_lock(id: &str) -> Result<Arc<tokio::sync::Mutex<()>>, AppError> {
    let mut locks = DISCOVERY_LOCKS.lock().map_err(|_| err())?;
    locks.retain(|_, weak| weak.strong_count() > 0);
    if let Some(existing) = locks.get(id).and_then(Weak::upgrade) {
        return Ok(existing);
    }
    let created = Arc::new(tokio::sync::Mutex::new(()));
    locks.insert(id.to_owned(), Arc::downgrade(&created));
    Ok(created)
}

async fn discover_password_policy(
    endpoint: &str,
    auth: &WebDavAuth,
    force: bool,
) -> Result<(), AppError> {
    let id = scope(endpoint, &auth.username);
    if !force && discovery_fresh(&id)? {
        return Ok(());
    }
    let scope_lock = discovery_lock(&id)?;
    let _scope_guard = scope_lock.lock().await;
    if !force && discovery_fresh(&id)? {
        return Ok(());
    }
    let prior = {
        let _guard = POLICY_LOCK.lock().await;
        policies()?.remove(&id)
    };
    if prior
        .as_ref()
        .is_none_or(|policy| policy.password.is_none())
    {
        let client = crate::services::sync::webdav_client()?;
        if let Some(file) =
            webdav::get_file_if_exists(&client, endpoint, PASSWORD_FILE, auth, 8192).await?
        {
            let password: PasswordKey = serde_json::from_slice(&file.bytes).map_err(|_| err())?;
            password.validate()?;
            let _guard = POLICY_LOCK.lock().await;
            let mut all = policies()?;
            let current_prior = all.get(&id).or(prior.as_ref());
            if current_prior.is_some_and(|policy| policy.key_id != password.key_id) {
                return Err(err());
            }
            let vault_slot = current_prior.and_then(|policy| policy.vault_slot.clone());
            let remember_key = current_prior.and_then(|policy| policy.remember_key);
            all.insert(
                id.clone(),
                Policy {
                    endpoint: endpoint.to_owned(),
                    username: auth.username.clone(),
                    key_id: password.key_id.clone(),
                    password: Some(password),
                    vault_slot,
                    remember_key,
                },
            );
            sidecar::atomic_write_bytes(&policy_path(), &serde_json::to_vec(&all)?).await?;
        }
    }
    DISCOVERED
        .lock()
        .map_err(|_| err())?
        .insert(id, std::time::Instant::now());
    Ok(())
}

fn discovery_fresh(id: &str) -> Result<bool, AppError> {
    Ok(DISCOVERED
        .lock()
        .map_err(|_| err())?
        .get(id)
        .is_some_and(|at| at.elapsed() < DISCOVERY_TTL))
}

async fn save_unlocked(
    id: &str,
    mut policy: Policy,
    key: Arc<Key>,
    remember: bool,
) -> Result<serde_json::Value, AppError> {
    if policy.key_id != key.id {
        return Err(err());
    }
    let superseded = vault_slot(id, &policy).ok();
    let mut remembered = false;
    #[cfg(not(mobile))]
    {
        if remember {
            remembered = remember_key_file(id, &STANDARD.encode(key.master)).is_ok();
        } else {
            cloud::remove_record(&key_file(id))?;
        }
        // The file is this device's only remembered copy; no Keychain slot.
        policy.vault_slot = None;
    }
    #[cfg(mobile)]
    if remember {
        // A fresh, verified-key slot avoids changing an older build's Keychain
        // ACL. Old records remain intact if the OS refuses access to them.
        let mut random = [0u8; 8];
        getrandom::getrandom(&mut random).map_err(|_| err())?;
        let slot = format!(
            "project-e2ee:{id}:{}",
            random
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect::<String>()
        );
        if account::config_vault_write(&slot, Some(&STANDARD.encode(key.master)))
            .await
            .is_ok()
        {
            policy.vault_slot = Some(slot);
            remembered = true;
        }
    }
    let mode = if policy.password.is_some() {
        "password"
    } else {
        "legacy"
    };
    policy.remember_key = Some(remembered);
    if !remembered {
        policy.vault_slot = None;
    }
    // Desktop never keeps a Keychain slot any more; every older one goes.
    #[cfg(not(mobile))]
    let current: Option<String> = None;
    #[cfg(mobile)]
    let current = policy.vault_slot.clone();
    let mut all = policies()?;
    all.insert(id.to_owned(), policy);
    sidecar::atomic_write_bytes(&policy_path(), &serde_json::to_vec(&all)?).await?;
    KEYS.lock().map_err(|_| err())?.insert(id.to_owned(), key);
    // Only after the policy no longer points at it: drop the previously
    // remembered copy (or the legacy slot), so neither a re-remembered unlock
    // nor "do not remember" leaves the master key behind. Best effort: a
    // record the OS refuses to touch without a prompt is left as it is.
    if let Some(old) = superseded.filter(|old| Some(old) != current.as_ref()) {
        let _ = account::config_vault_write(&old, None).await;
    }
    Ok(serde_json::json!({"enabled":true,"locked":false,"mode":mode,"remembered":remembered}))
}

/// Unlocks with the folder's sync password. No Novelist login is involved.
/// A folder encrypted before sync passwords existed has no password header;
/// it can only be unlocked on a device that still holds its key, which then
/// sets a sync password (`enable_with_password` wraps that same key).
pub async fn unlock(value: String, remember: bool) -> Result<serde_json::Value, AppError> {
    let (_account, _exclusive) = cloud::encryption_change_guard().await;
    let _guard = POLICY_LOCK.lock().await;
    let summary = cloud::get_account()?;
    let endpoint = webdav::application_url(
        summary.endpoint.as_deref().ok_or_else(err)?,
        summary.remote_directory.as_deref().ok_or_else(err)?,
    )?;
    let id = scope(&endpoint, summary.username.as_deref().ok_or_else(err)?);
    let policy = policies()?.remove(&id).ok_or_else(err)?;
    let Some(password) = &policy.password else {
        return Err(AppError::Custom(
            "project_encryption_password_required".into(),
        ));
    };
    let key = Arc::new(password.unlock(value).await?);
    save_unlocked(&id, policy, key, remember).await
}

pub async fn enable_with_password(
    value: String,
    remember: bool,
) -> Result<serde_json::Value, AppError> {
    // Creating the application folder may itself inspect an encryption
    // namespace. Complete that work before taking the encryption-policy lock.
    let initial = cloud::get_account()?;
    {
        let lease = cloud::lease_account(None).await?;
        let client = crate::services::sync::webdav_client()?;
        lease
            .guard(webdav::ensure_collections_cached(
                &client,
                lease.endpoint(),
                lease.remote_directory(),
                lease.auth(),
            ))
            .await?;
    }
    let (_account, _exclusive) = cloud::encryption_change_guard().await;
    let _guard = POLICY_LOCK.lock().await;
    let summary = cloud::get_account()?;
    if initial.endpoint != summary.endpoint
        || initial.username != summary.username
        || initial.remote_directory != summary.remote_directory
    {
        return Err(cloud::account_changed());
    }
    let endpoint = webdav::application_url(
        summary.endpoint.as_deref().ok_or_else(err)?,
        summary.remote_directory.as_deref().ok_or_else(err)?,
    )?;
    let username = summary.username.as_deref().ok_or_else(err)?;
    let auth = cloud::encryption_account_auth().await?;
    let client = crate::services::sync::webdav_client()?;
    if webdav::get_file_if_exists(&client, &endpoint, PASSWORD_FILE, &auth, 8192)
        .await?
        .is_some()
    {
        return Err(AppError::Custom(
            "project_encryption_already_configured".into(),
        ));
    }
    let id = scope(&endpoint, username);
    let key = match policies()?.remove(&id) {
        Some(policy) => load_key(&id, &policy).await?,
        None => {
            // A fresh device must not create another master key alongside
            // legacy ciphertext. Let a device that owns the old key wrap it
            // with a password first, preserving the existing namespace.
            let collection = webdav::remote_url(&endpoint, "")?;
            for entry in webdav::list_remote(&client, &endpoint, "", &auth).await? {
                if entry.is_collection
                    && webdav::relative_href(&collection, &entry.href)?.starts_with("e2ee-v1-")
                {
                    return Err(AppError::Custom(
                        "project_encryption_legacy_key_required".into(),
                    ));
                }
            }
            let mut raw = [0u8; 32];
            getrandom::getrandom(&mut raw).map_err(|_| err())?;
            let key = Arc::new(Key::from_base64(&STANDARD.encode(raw))?);
            raw.fill(0);
            key
        }
    };
    let password = PasswordKey::wrap(value, &key).await?;
    webdav::put_bytes(
        &client,
        &endpoint,
        PASSWORD_FILE,
        serde_json::to_vec(&password)?,
        &auth,
        webdav::PutCondition::Absent,
    )
    .await?;
    // If durable local activation fails, the in-process key prevents a silent
    // plaintext fallback. A later launch discovers the durable remote header.
    KEYS.lock()
        .map_err(|_| err())?
        .insert(id.clone(), key.clone());
    let policy = Policy {
        endpoint,
        username: username.to_owned(),
        key_id: key.id.clone(),
        password: Some(password),
        vault_slot: None,
        remember_key: None,
    };
    save_unlocked(&id, policy, key, remember).await
}
#[cfg(test)]
mod tests {
    use super::*;
    fn key() -> Key {
        Key::from_base64(&STANDARD.encode([73u8; 32])).unwrap()
    }

    /// [regression] Finder's `.DS_Store` in an encrypted folder must not
    /// break every listing of it (reported as "encryption is locked").
    #[test]
    fn listing_skips_names_this_key_never_wrote() {
        let base = "https://dav.example/dav";
        let transport = Transport {
            key: Arc::new(key()),
            base: base.into(),
            logical: "novelist-sync/p".into(),
        };
        let root = format!("{base}/{}", transport.namespace());
        let href =
            |logical: &str| format!("{root}/{}", transport.key.encode_path(logical).unwrap());
        let entry = |href: String| webdav::DavEntry {
            href,
            last_modified: None,
            content_length: Some(9),
            is_collection: false,
            etag: None,
        };
        let folder = href("novelist-sync/p");
        let listed = transport
            .entries(vec![
                entry(folder.clone()),
                entry(href("novelist-sync/p/第一章.md")),
                entry(format!("{folder}/.DS_Store")),
                entry(format!("{folder}/._第一章.md")),
            ])
            .unwrap();
        let names: Vec<_> = listed.iter().map(|e| e.href.clone()).collect();
        assert_eq!(names.len(), 2, "{names:?}");
        assert!(
            names[1].ends_with(&format!(
                "/novelist-sync/p/{}",
                urlencoding_path("第一章.md")
            )),
            "{names:?}"
        );
        // Nothing decodes at all: a wrong key or namespace, never "empty".
        assert!(transport
            .entries(vec![entry(format!("{folder}/.DS_Store"))])
            .is_err());
    }

    fn urlencoding_path(name: &str) -> String {
        webdav::remote_url("https://x/", name)
            .unwrap()
            .path()
            .trim_start_matches('/')
            .to_owned()
    }

    #[tokio::test]
    #[serial_test::serial(sync_data_dir)]
    async fn password_is_optional_and_another_device_discovers_and_unlocks_without_an_account() {
        use crate::services::webdav::test_server::DavServer;
        let data = tempfile::tempdir().unwrap();
        let previous = std::env::var_os("NOVELIST_SYNC_DATA_DIR");
        std::env::set_var("NOVELIST_SYNC_DATA_DIR", data.path());
        struct Reset(Option<std::ffi::OsString>);
        impl Drop for Reset {
            fn drop(&mut self) {
                match self.0.take() {
                    Some(value) => std::env::set_var("NOVELIST_SYNC_DATA_DIR", value),
                    None => std::env::remove_var("NOVELIST_SYNC_DATA_DIR"),
                }
            }
        }
        let _reset = Reset(previous);
        let server = DavServer::start();
        cloud::connect(&server.url, "writer", "device-app-password".into(), "")
            .await
            .unwrap();
        let auth = WebDavAuth {
            username: "writer".into(),
            password: "device-app-password".into(),
        };
        let id = scope(&server.url, "writer");
        assert_eq!(status().await.unwrap()["enabled"], false);
        assert!(
            transport(&server.url, "novelist-sync/project/chapter.md", &auth)
                .await
                .unwrap()
                .is_none()
        );
        let legacy = webdav::remote_url(&server.url, "e2ee-v1-0123456789abcdef01234567")
            .unwrap()
            .path()
            .trim_end_matches('/')
            .to_owned();
        server
            .state
            .lock()
            .unwrap()
            .collections
            .insert(legacy.clone());
        let error = enable_with_password("one-sync-password".into(), false)
            .await
            .unwrap_err();
        assert!(error.to_string().contains("legacy_key_required"));
        assert!(server
            .state
            .lock()
            .unwrap()
            .files
            .keys()
            .all(|name| !name.ends_with(PASSWORD_FILE)));
        assert!(!KEYS.lock().unwrap().contains_key(&id));
        server.state.lock().unwrap().collections.remove(&legacy);
        let enabled = enable_with_password("one-sync-password".into(), false)
            .await
            .unwrap();
        assert_eq!(enabled["locked"], false);
        assert_eq!(enabled["mode"], "password");
        let before = transport(&server.url, "novelist-sync/project/chapter.md", &auth)
            .await
            .unwrap()
            .unwrap();
        let ciphertext = before.seal("同一份正文".as_bytes()).unwrap();
        let namespace = before.namespace();
        // A device that had already seen an unencrypted folder must check
        // again before its next session and must not silently upload plaintext.
        KEYS.lock().unwrap().remove(&id);
        std::fs::write(policy_path(), b"{}").unwrap();
        // Within DISCOVERY_TTL a read reuses the earlier probe, but a write
        // probes again at once: it finds the header and refuses plaintext.
        assert!(discovery_fresh(&id).unwrap());
        assert!(
            transport_for_write(&server.url, "novelist-sync/project/chapter.md", &auth)
                .await
                .is_err()
        );
        KEYS.lock().unwrap().remove(&id);
        std::fs::write(policy_path(), b"{}").unwrap();
        // Once the probe is stale (simulated by expiring it) the next session
        // probes again too.
        DISCOVERED.lock().unwrap().remove(&id);
        prepare(&server.url, &auth).await.unwrap();
        assert_eq!(status().await.unwrap()["locked"], true);
        assert!(
            transport(&server.url, "novelist-sync/project/chapter.md", &auth)
                .await
                .is_err()
        );
        assert!(unlock("incorrect-password".into(), false)
            .await
            .unwrap_err()
            .to_string()
            .contains("project_encryption_password_invalid"));
        unlock("one-sync-password".into(), false).await.unwrap();
        let after = transport(&server.url, "novelist-sync/project/chapter.md", &auth)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(after.namespace(), namespace);
        assert_eq!(after.open(&ciphertext).unwrap(), "同一份正文".as_bytes());
        KEYS.lock().unwrap().remove(&id);

        // Desktop remembers the key in a private file, not the Keychain, so a
        // rebuilt (re-signed) app still unlocks without any prompt.
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let remembered = unlock("one-sync-password".into(), true).await.unwrap();
            assert_eq!(remembered["remembered"], true);
            let file = key_file(&id);
            assert_eq!(
                std::fs::metadata(&file).unwrap().permissions().mode() & 0o777,
                0o600
            );
            assert!(!std::fs::read_to_string(policy_path())
                .unwrap()
                .contains("vault_slot"));
            KEYS.lock().unwrap().remove(&id); // a fresh launch
            let restored = transport(&server.url, "novelist-sync/project/chapter.md", &auth)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(restored.open(&ciphertext).unwrap(), "同一份正文".as_bytes());
            // "Do not remember" deletes it again.
            unlock("one-sync-password".into(), false).await.unwrap();
            assert!(!file.exists());
            KEYS.lock().unwrap().remove(&id);
            assert_eq!(status().await.unwrap()["locked"], true);
        }
        assert!(!std::fs::read_to_string(policy_path())
            .unwrap()
            .contains("one-sync-password"));
    }
    #[tokio::test]
    #[serial_test::serial(sync_data_dir)]
    async fn pre_password_folder_unlocks_only_through_a_sync_password() {
        use crate::services::webdav::test_server::DavServer;
        let data = tempfile::tempdir().unwrap();
        let previous = std::env::var_os("NOVELIST_SYNC_DATA_DIR");
        std::env::set_var("NOVELIST_SYNC_DATA_DIR", data.path());
        struct Reset(Option<std::ffi::OsString>);
        impl Drop for Reset {
            fn drop(&mut self) {
                match self.0.take() {
                    Some(value) => std::env::set_var("NOVELIST_SYNC_DATA_DIR", value),
                    None => std::env::remove_var("NOVELIST_SYNC_DATA_DIR"),
                }
            }
        }
        let _reset = Reset(previous);
        let server = DavServer::start();
        cloud::connect(&server.url, "writer", "device-app-password".into(), "")
            .await
            .unwrap();
        let id = scope(&server.url, "writer");
        let legacy = key();
        let mut all = Policies::new();
        all.insert(
            id.clone(),
            Policy {
                endpoint: server.url.clone(),
                username: "writer".into(),
                key_id: legacy.id.clone(),
                password: None,
                vault_slot: None,
                remember_key: None,
            },
        );
        std::fs::create_dir_all(policy_path().parent().unwrap()).unwrap();
        std::fs::write(policy_path(), serde_json::to_vec(&all).unwrap()).unwrap();
        KEYS.lock().unwrap().remove(&id);

        // There is no key-entry unlock any more: only a sync password.
        let refused = unlock(STANDARD.encode([73u8; 32]), false)
            .await
            .unwrap_err();
        assert!(refused
            .to_string()
            .contains("project_encryption_password_required"));
        assert!(!KEYS.lock().unwrap().contains_key(&id));

        // A device that still holds the key sets a password over the same key,
        // so existing ciphertext stays readable and other devices can unlock.
        KEYS.lock().unwrap().insert(id.clone(), Arc::new(key()));
        let enabled = enable_with_password("one-sync-password".into(), false)
            .await
            .unwrap();
        assert_eq!(enabled["mode"], "password");
        KEYS.lock().unwrap().remove(&id);
        let unlocked = unlock("one-sync-password".into(), false).await.unwrap();
        assert_eq!(unlocked["locked"], false);
        assert_eq!(KEYS.lock().unwrap().get(&id).unwrap().id, legacy.id);
        KEYS.lock().unwrap().remove(&id);
    }
    #[test]
    fn encrypted_round_trip_and_random_nonces() {
        let k = key();
        let b = "私密正文：明日再写".as_bytes();
        let a = k.seal("novelist-sync/id/书稿.md", b).unwrap();
        let c = k.seal("novelist-sync/id/书稿.md", b).unwrap();
        assert_ne!(a, c);
        assert!(!a.windows(b.len()).any(|w| w == b));
        assert_eq!(k.open("novelist-sync/id/书稿.md", &a).unwrap(), b);
        assert!(k.open("novelist-sync/id/另一篇.md", &a).is_err());
        let mut damaged = a;
        *damaged.last_mut().unwrap() ^= 1;
        assert!(k.open("novelist-sync/id/书稿.md", &damaged).is_err());
    }
    #[test]
    fn encrypted_names_round_trip_and_reject_swaps() {
        let k = key();
        let p = "novelist-sync/012345/.novelist/project.toml";
        let encoded = k.encode_path(p).unwrap();
        assert!(!encoded.contains("project"));
        assert_eq!(k.decode_path(&encoded).unwrap(), p);
        assert_eq!(encoded, k.encode_path(p).unwrap());
        let mut parts: Vec<_> = encoded.split('/').collect();
        parts.swap(1, 2);
        assert!(k.decode_path(&parts.join("/")).is_err());
        assert!(Key::from_base64(&STANDARD.encode([74u8; 32]))
            .unwrap()
            .decode_path(&encoded)
            .is_err());
        assert!(k.open(p, b"plaintext is never accepted").is_err());
    }
    #[tokio::test]
    #[serial_test::serial(sync_data_dir)]
    async fn two_devices_sync_ciphertext_only_with_conflicts_and_missing_key() {
        use crate::services::{sync, webdav::test_server::DavServer};
        let data = tempfile::tempdir().unwrap();
        let prior = std::env::var_os("NOVELIST_SYNC_DATA_DIR");
        std::env::set_var("NOVELIST_SYNC_DATA_DIR", data.path());
        struct Reset(Option<std::ffi::OsString>);
        impl Drop for Reset {
            fn drop(&mut self) {
                match &self.0 {
                    Some(v) => std::env::set_var("NOVELIST_SYNC_DATA_DIR", v),
                    None => std::env::remove_var("NOVELIST_SYNC_DATA_DIR"),
                }
            }
        }
        let _reset = Reset(prior);
        let server = DavServer::start();
        let k = Arc::new(key());
        let id = scope(&server.url, "writer");
        let mut policy = Policies::new();
        policy.insert(
            id.clone(),
            Policy {
                endpoint: server.url.clone(),
                username: "writer".into(),
                key_id: k.id.clone(),
                password: None,
                vault_slot: None,
                remember_key: None,
            },
        );
        std::fs::create_dir_all(policy_path().parent().unwrap()).unwrap();
        std::fs::write(policy_path(), serde_json::to_vec(&policy).unwrap()).unwrap();
        KEYS.lock().unwrap().insert(id.clone(), k);
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(a.path().join(".novelist/drafts")).unwrap();
        std::fs::write(a.path().join("私密章节.md"), "PRIVATE-SENTINEL-第一稿").unwrap();
        std::fs::write(a.path().join("封面.png"), b"PRIVATE-IMAGE-SENTINEL").unwrap();
        std::fs::create_dir_all(a.path().join(".novelist/images")).unwrap();
        std::fs::write(
            a.path().join(".novelist/images/inline.png"),
            b"PRIVATE-INLINE-IMAGE",
        )
        .unwrap();
        std::fs::write(
            a.path().join(".novelist/drafts/草稿.md"),
            "PRIVATE-DRAFT-SENTINEL",
        )
        .unwrap();
        let config = sync::SyncConfig {
            enabled: true,
            webdav_url: server.url.clone(),
            remote_directory: "".into(),
            username: "writer".into(),
            password: "pass".into(),
            ..Default::default()
        };
        sync::save_sync_config_to_disk(a.path().to_str().unwrap(), &config).unwrap();
        let first = sync::perform_sync(a.path().to_str().unwrap())
            .await
            .unwrap();
        assert!(first.errors.is_empty(), "{:?}", first.errors);
        let pid = sync::local_project_id(a.path()).unwrap().unwrap();
        sync::write_project_identity(b.path(), &pid).unwrap();
        sync::save_sync_config_to_disk(b.path().to_str().unwrap(), &config).unwrap();
        let second = sync::perform_sync(b.path().to_str().unwrap())
            .await
            .unwrap();
        assert!(second.errors.is_empty(), "{:?}", second.errors);
        assert_eq!(
            std::fs::read(b.path().join("私密章节.md")).unwrap(),
            "PRIVATE-SENTINEL-第一稿".as_bytes()
        );
        assert_eq!(
            std::fs::read(b.path().join("封面.png")).unwrap(),
            b"PRIVATE-IMAGE-SENTINEL"
        );
        assert_eq!(
            std::fs::read(b.path().join(".novelist/drafts/草稿.md")).unwrap(),
            b"PRIVATE-DRAFT-SENTINEL"
        );
        assert_eq!(
            std::fs::read(b.path().join(".novelist/images/inline.png")).unwrap(),
            b"PRIVATE-INLINE-IMAGE"
        );
        std::fs::write(b.path().join("私密章节.md"), "PRIVATE-SENTINEL-手机修改").unwrap();
        assert!(
            sync::sync_editor_files(b.path().to_str().unwrap(), vec!["私密章节.md".into()])
                .await
                .unwrap()
                .errors
                .is_empty()
        );
        assert!(
            sync::sync_editor_files(a.path().to_str().unwrap(), vec!["私密章节.md".into()])
                .await
                .unwrap()
                .errors
                .is_empty()
        );
        assert_eq!(
            std::fs::read(a.path().join("私密章节.md")).unwrap(),
            "PRIVATE-SENTINEL-手机修改".as_bytes()
        );
        std::fs::write(a.path().join("私密章节.md"), "PRIVATE-SENTINEL-电脑修改").unwrap();
        for peer in [a.path(), b.path()] {
            let result =
                sync::sync_editor_files(peer.to_str().unwrap(), vec!["私密章节.md".into()])
                    .await
                    .unwrap();
            assert!(result.errors.is_empty(), "{:?}", result.errors);
        }
        assert_eq!(
            std::fs::read(b.path().join("私密章节.md")).unwrap(),
            "PRIVATE-SENTINEL-电脑修改".as_bytes()
        );
        std::fs::write(a.path().join("私密章节.md"), "A-CONFLICT").unwrap();
        std::fs::write(b.path().join("私密章节.md"), "B-CONFLICT").unwrap();
        assert!(sync::perform_sync(a.path().to_str().unwrap())
            .await
            .unwrap()
            .errors
            .is_empty());
        let conflict = sync::perform_sync(b.path().to_str().unwrap())
            .await
            .unwrap();
        assert_eq!(conflict.conflicts, vec!["私密章节.md"]);
        assert_eq!(
            std::fs::read(b.path().join("私密章节.md")).unwrap(),
            b"B-CONFLICT"
        );
        {
            let state = server.state.lock().unwrap();
            for (name, bytes) in &state.files {
                assert!(
                    !name.contains("PRIVATE")
                        && !name.contains("project.toml")
                        && !name.contains(".md")
                );
                assert!(bytes.starts_with(MAGIC));
                assert!(!bytes.windows(7).any(|w| w == b"PRIVATE"));
            }
            for request in &state.requests {
                if request.method == "PUT" {
                    assert!(request.body.starts_with(MAGIC));
                }
            }
        }
        // Delete the policy after the operation's initial checks, during its
        // authenticated identity read. Even a rejected plaintext PUT would leak
        // its body, so no PUT at all may follow this mid-transfer policy loss.
        std::fs::write(a.path().join("私密章节.md"), "PRIVATE-POLICY-LOSS").unwrap();
        let policy_loss_auth = webdav::WebDavAuth {
            username: "writer".into(),
            password: "pass".into(),
        };
        let identity_path = format!("novelist-sync/{pid}/.novelist/sync-identity.json");
        let identity_url = transport(&server.url, &identity_path, &policy_loss_auth)
            .await
            .unwrap()
            .unwrap()
            .url()
            .unwrap();
        let before = server.state.lock().unwrap().requests.len();
        server.state.lock().unwrap().edit_local = Some((
            "GET".into(),
            identity_url.path().into(),
            policy_path(),
            b"{}".to_vec(),
        ));
        let policy_loss =
            sync::sync_editor_files(a.path().to_str().unwrap(), vec!["私密章节.md".into()]).await;
        assert!(policy_loss.is_err() || policy_loss.as_ref().is_ok_and(|s| !s.errors.is_empty()));
        assert!(
            server.state.lock().unwrap().requests[before..]
                .iter()
                .all(|r| r.method != "PUT"),
            "Policy loss must not send even a conditional plaintext PUT"
        );
        std::fs::write(policy_path(), serde_json::to_vec(&policy).unwrap()).unwrap();
        KEYS.lock().unwrap().remove(&id);
        // A policy without its matching key is an error, never a plaintext path.
        // Pure authentication failure is covered above; avoid querying a real vault here.
        let wrong = Key::from_base64(&STANDARD.encode([92u8; 32])).unwrap();
        KEYS.lock().unwrap().insert(id.clone(), Arc::new(wrong));
        let result = sync::perform_sync(a.path().to_str().unwrap()).await;
        assert!(result.is_err() || result.as_ref().is_ok_and(|s| !s.errors.is_empty()));
        KEYS.lock().unwrap().remove(&id);
        std::fs::remove_file(policy_path()).unwrap();
        assert!(sync::read_transfer_config(a.path().to_str().unwrap()).is_err());
        // Settings stay readable, so the project can be turned off or relinked.
        assert!(sync::read_sync_config(a.path().to_str().unwrap()).is_ok());
        assert!(
            sync::sync_editor_files(a.path().to_str().unwrap(), vec!["私密章节.md".into()])
                .await
                .is_err()
        );
        assert!(sync::read_transfer_config(b.path().to_str().unwrap()).is_err());
    }
}
