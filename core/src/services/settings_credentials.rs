//! Where the credentials inside `GlobalSettings` are stored.
//!
//! Desktop keeps image-host and publishing credentials in the owner-only
//! `settings.json`. On mobile that file is part of the device backup, so only
//! the non-secret configuration stays there: each credential moves to its own
//! entry in the platform keychain/keystore, and a blank field in the file means
//! "look in the vault". Values are never logged.

use crate::error::AppError;
use crate::models::image_host::ProviderConfig;
use crate::models::publish::PlatformConfig;
use crate::models::settings::GlobalSettings;

/// The settings block a save replaces as a whole. Within it a blank credential
/// was cleared by the user; anywhere else it only marks a vault entry.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum CredentialSection {
    ImageHosts,
    Publish,
}

impl CredentialSection {
    fn prefix(self) -> &'static str {
        match self {
            Self::ImageHosts => "image-host",
            Self::Publish => "publish",
        }
    }
}

#[derive(Clone)]
pub(crate) enum CredentialStore {
    /// Credentials stay in the settings file.
    SettingsFile,
    /// Credentials live in the `novelist-config` platform vault.
    Vault,
    #[cfg(test)]
    Memory(std::sync::Arc<std::sync::Mutex<MemoryVault>>),
}

#[cfg(test)]
#[derive(Default)]
pub(crate) struct MemoryVault {
    pub entries: std::collections::HashMap<String, String>,
    pub locked: bool,
}

impl CredentialStore {
    pub(crate) fn current() -> Self {
        if cfg!(mobile) {
            Self::Vault
        } else {
            Self::SettingsFile
        }
    }

    async fn read(&self, slot: &str) -> Result<Option<String>, AppError> {
        match self {
            Self::SettingsFile => Ok(None),
            Self::Vault => crate::services::account::config_vault_read(slot).await,
            #[cfg(test)]
            Self::Memory(vault) => {
                let vault = vault.lock().unwrap();
                if vault.locked {
                    return Err(AppError::Custom("vault locked".into()));
                }
                Ok(vault.entries.get(slot).cloned())
            }
        }
    }

    async fn write(&self, slot: &str, value: Option<&str>) -> Result<(), AppError> {
        match self {
            Self::SettingsFile => Ok(()),
            Self::Vault => crate::services::account::config_vault_write(slot, value).await,
            #[cfg(test)]
            Self::Memory(vault) => {
                let mut vault = vault.lock().unwrap();
                if vault.locked {
                    return Err(AppError::Custom("vault locked".into()));
                }
                match value {
                    Some(value) => vault.entries.insert(slot.into(), value.into()),
                    None => vault.entries.remove(slot),
                };
                Ok(())
            }
        }
    }
}

enum Field<'a> {
    Required(&'a mut String),
    Optional(&'a mut Option<String>),
}

impl Field<'_> {
    fn value(&self) -> Option<&str> {
        let value = match self {
            Self::Required(value) => value.as_str(),
            Self::Optional(value) => value.as_deref().unwrap_or_default(),
        };
        (!value.is_empty()).then_some(value)
    }

    fn set(&mut self, value: Option<String>) {
        match self {
            Self::Required(field) => **field = value.unwrap_or_default(),
            Self::Optional(field) => **field = value,
        }
    }
}

struct Credential<'a> {
    section: CredentialSection,
    /// Vault entry name. Ids are hashed because hand-written configurations may
    /// use any text while vault names are bounded.
    slot: String,
    field: Field<'a>,
}

impl<'a> Credential<'a> {
    fn new(section: CredentialSection, id: &str, field: Field<'a>) -> Self {
        Self {
            section,
            slot: format!(
                "{}:{}",
                section.prefix(),
                blake3::hash(id.as_bytes()).to_hex()
            ),
            field,
        }
    }
}

/// Every credential in `settings`. The matches are exhaustive so a new provider
/// has to state whether it holds one.
fn credentials(settings: &mut GlobalSettings) -> Vec<Credential<'_>> {
    let hosts = settings.image_hosts.hosts.iter_mut().filter_map(|host| {
        let field = match &mut host.config {
            ProviderConfig::Qiniu { secret_key, .. } => Field::Required(secret_key),
            ProviderConfig::AliyunOss {
                access_key_secret, ..
            } => Field::Required(access_key_secret),
            ProviderConfig::S3 {
                secret_access_key, ..
            } => Field::Required(secret_access_key),
            ProviderConfig::Smms { api_token } => Field::Optional(api_token),
            ProviderConfig::Custom { bearer, .. } => Field::Optional(bearer),
            // The client id is a public identifier.
            ProviderConfig::Imgur { .. } => return None,
        };
        Some(Credential::new(
            CredentialSection::ImageHosts,
            &host.id,
            field,
        ))
    });
    let channels = settings.publish.channels.iter_mut().map(|channel| {
        let field = match &mut channel.config {
            PlatformConfig::Ghost { api_key, .. } => api_key,
            PlatformConfig::WordPressSelfHosted { app_password, .. } => app_password,
            PlatformConfig::WordPressCom { access_token, .. } => access_token,
            PlatformConfig::Medium { token } => token,
        };
        Credential::new(
            CredentialSection::Publish,
            &channel.id,
            Field::Required(field),
        )
    });
    hosts.chain(channels).collect()
}

/// Whether the settings file still carries a credential in plain text.
#[cfg(any(mobile, test))]
pub(crate) fn has_plaintext(settings: &mut GlobalSettings) -> bool {
    credentials(settings)
        .iter()
        .any(|credential| credential.field.value().is_some())
}

/// Fill blank credentials from the vault. A value still in the file predates
/// the vault and wins until the next write moves it.
pub(crate) async fn load(
    store: &CredentialStore,
    settings: &mut GlobalSettings,
) -> Result<(), AppError> {
    if matches!(store, CredentialStore::SettingsFile) {
        return Ok(());
    }
    for mut credential in credentials(settings) {
        if credential.field.value().is_none() {
            let stored = store.read(&credential.slot).await?;
            credential.field.set(stored);
        }
    }
    Ok(())
}

/// Vault entries that outlive the write; see [`externalize`].
#[must_use]
pub(crate) struct Orphans(Vec<String>);

/// Move credentials out of `next` before it is written to disk.
///
/// The vault is written first, so a failed file write leaves a newer vault
/// value rather than a lost credential. Saving `replaced` fails when the vault
/// does, because it must not fall back to plain text; an unrelated save only
/// skips migrating what was already in the file.
pub(crate) async fn externalize(
    store: &CredentialStore,
    previous: &mut GlobalSettings,
    next: &mut GlobalSettings,
    replaced: Option<CredentialSection>,
) -> Result<Orphans, AppError> {
    if matches!(store, CredentialStore::SettingsFile) {
        return Ok(Orphans(Vec::new()));
    }
    let mut kept = std::collections::HashSet::new();
    for mut credential in credentials(next) {
        let replacing = replaced == Some(credential.section);
        match credential.field.value() {
            Some(value) => match store.write(&credential.slot, Some(value)).await {
                Ok(()) => credential.field.set(None),
                Err(error) if replacing => return Err(error),
                Err(error) => tracing::warn!(
                    target: "novelist::settings",
                    %error,
                    "a credential could not move to secure storage yet"
                ),
            },
            None if replacing => store.write(&credential.slot, None).await?,
            None => {}
        }
        kept.insert(credential.slot);
    }
    Ok(Orphans(
        credentials(previous)
            .into_iter()
            .map(|credential| credential.slot)
            .filter(|slot| !kept.contains(slot))
            .collect(),
    ))
}

/// Delete the credentials of removed hosts and channels. Runs after the file
/// was written: until then the old configuration still refers to them.
pub(crate) async fn remove_orphans(store: &CredentialStore, orphans: Orphans) {
    for slot in orphans.0 {
        if let Err(error) = store.write(&slot, None).await {
            tracing::warn!(
                target: "novelist::settings",
                %error,
                "a removed credential is still in secure storage"
            );
        }
    }
}
