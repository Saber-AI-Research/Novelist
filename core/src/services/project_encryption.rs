//! Opt-in E2EE transport. No plaintext fallback or key escrow.
//! Content: AES-256-GCM with a fresh random 96-bit nonce and path-bound AAD.
//! Names: a distinct key and deterministic keyed BLAKE3 nonce over the full
//! logical path. A nonce only ever encrypts that same path component.
//! Equality, depth, sizes and timing remain visible; names and bodies do not.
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
use reqwest::Url;
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    sync::{Arc, LazyLock, Mutex},
};

const MAGIC: &[u8] = b"NOVELIST-E2EE1\0";
type Policies = BTreeMap<String, Policy>;
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Policy {
    endpoint: String,
    username: String,
    key_id: String,
}
#[derive(Clone)]
pub(crate) struct Key {
    content: [u8; 32],
    names: [u8; 32],
    nonce: [u8; 32],
    id: String,
}
static KEYS: LazyLock<Mutex<BTreeMap<String, Arc<Key>>>> =
    LazyLock::new(|| Mutex::new(BTreeMap::new()));
static POLICY_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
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
        for mut entry in entries {
            let encoded = webdav::relative_href(&physical_root, &entry.href)?;
            let logical = self.key.decode_path(&encoded)?;
            if logical != self.logical && !logical.starts_with(&format!("{}/", self.logical)) {
                return Err(err());
            }
            entry.href = webdav::remote_url(&self.base, &logical)?.to_string();
            // Ciphertext length is not plaintext length.
            entry.content_length = None;
            result.push(entry);
        }
        Ok(result)
    }
}
pub(crate) async fn transport(
    base: &str,
    path: &str,
    auth: &WebDavAuth,
) -> Result<Option<Transport>, AppError> {
    if !matches!(
        path.split('/').next(),
        Some("novelist-sync" | "novelist-snapshots" | "novelist")
    ) {
        return Ok(None);
    }
    let id = scope(base, &auth.username);
    let cached = KEYS.lock().map_err(|_| err())?.get(&id).cloned();
    let Some(policy) = policies()?.remove(&id) else {
        // Once this process used an encrypted scope, losing its policy during
        // an in-flight transfer must not switch subsequent requests to plaintext.
        return if cached.is_some() {
            Err(err())
        } else {
            Ok(None)
        };
    };
    let key = match cached {
        Some(key) => key,
        None => {
            let value = account::config_vault_read(&format!("project-e2ee:{id}"))
                .await?
                .ok_or_else(err)?;
            let key = Arc::new(Key::from_base64(&value)?);
            if key.id != policy.key_id {
                return Err(err());
            }
            KEYS.lock().map_err(|_| err())?.insert(id, key.clone());
            key
        }
    };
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
pub async fn status() -> Result<serde_json::Value, AppError> {
    let lease = cloud::lease_account(None).await?;
    let endpoint = lease.application_url()?;
    let enabled = policies()?
        .get(&scope(&endpoint, &lease.auth().username))
        .cloned();
    Ok(serde_json::json!({"enabled":enabled.is_some(),"key_id":enabled.map(|p|p.key_id)}))
}
pub async fn enable() -> Result<serde_json::Value, AppError> {
    let _guard = POLICY_LOCK.lock().await;
    let (_cloud_lock, _exclusive) = cloud::encryption_change_guard().await;
    let summary = cloud::get_account()?;
    let endpoint = webdav::application_url(
        summary.endpoint.as_deref().ok_or_else(err)?,
        summary.remote_directory.as_deref().ok_or_else(err)?,
    )?;
    let username = summary.username.as_deref().ok_or_else(err)?;
    let raw = account::recovery_key(None).await?.ok_or_else(|| {
        AppError::Custom("Sign in and unlock or generate the account recovery key first".into())
    })?;
    let key = Arc::new(Key::from_base64(&raw)?);
    let id = scope(&endpoint, username);
    let mut all = policies()?;
    if all.get(&id).is_some_and(|p| p.key_id != key.id) {
        return Err(AppError::Custom(
            "This folder already uses another encryption key; it was not replaced".into(),
        ));
    }
    account::config_vault_write(&format!("project-e2ee:{id}"), Some(&raw)).await?;
    all.insert(
        id.clone(),
        Policy {
            endpoint,
            username: username.to_owned(),
            key_id: key.id.clone(),
        },
    );
    sidecar::atomic_write_bytes(&policy_path(), &serde_json::to_vec(&all)?).await?;
    KEYS.lock().map_err(|_| err())?.insert(id, key.clone());
    Ok(serde_json::json!({"enabled":true,"key_id":key.id}))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn key() -> Key {
        Key::from_base64(&STANDARD.encode([73u8; 32])).unwrap()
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
        assert!(sync::read_sync_config(a.path().to_str().unwrap()).is_err());
        assert!(
            sync::sync_editor_files(a.path().to_str().unwrap(), vec!["私密章节.md".into()])
                .await
                .is_err()
        );
        assert!(sync::read_sync_config(b.path().to_str().unwrap()).is_err());
    }
}
