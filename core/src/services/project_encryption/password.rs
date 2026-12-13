//! A portable password wraps the existing random project master key. Changing
//! how the key is unlocked never changes the ciphertext namespace or content.
use super::*;

const FORMAT: &str = "argon2id-v19-m19456-t2-p1";
const AAD: &[u8] = b"novelist.project.password.v1";

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct PasswordKey {
    version: u8,
    kdf: String,
    salt: String,
    nonce: String,
    wrapped_key: String,
    pub(super) key_id: String,
}

fn password_error() -> AppError {
    AppError::Custom("project_encryption_password_invalid".into())
}

fn decode<const N: usize>(value: &str) -> Result<[u8; N], AppError> {
    let bytes = STANDARD.decode(value).map_err(|_| password_error())?;
    if bytes.len() != N || STANDARD.encode(&bytes) != value {
        return Err(password_error());
    }
    bytes.try_into().map_err(|_| password_error())
}

async fn derive(password: String, salt: [u8; 16]) -> Result<[u8; 32], AppError> {
    if password.chars().count() < 8 || password.len() > 1024 {
        return Err(AppError::InvalidInput(
            "project_encryption_password_length".into(),
        ));
    }
    let mut password = password.into_bytes();
    tokio::task::spawn_blocking(move || {
        let mut key = [0u8; 32];
        let parameters =
            argon2::Params::new(19_456, 2, 1, Some(32)).map_err(|_| password_error())?;
        let result = argon2::Argon2::new(
            argon2::Algorithm::Argon2id,
            argon2::Version::V0x13,
            parameters,
        )
        .hash_password_into(&password, &salt, &mut key);
        password.fill(0);
        result.map_err(|_| password_error())?;
        Ok(key)
    })
    .await
    .map_err(|_| password_error())?
}

impl PasswordKey {
    pub(super) fn validate(&self) -> Result<(), AppError> {
        if self.version != 1
            || self.kdf != FORMAT
            || self.key_id.len() != 64
            || !self
                .key_id
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        {
            return Err(password_error());
        }
        decode::<16>(&self.salt)?;
        decode::<12>(&self.nonce)?;
        decode::<48>(&self.wrapped_key)?;
        Ok(())
    }

    pub(super) async fn wrap(password: String, key: &Key) -> Result<Self, AppError> {
        let mut salt = [0u8; 16];
        let mut nonce = [0u8; 12];
        getrandom::getrandom(&mut salt).map_err(|_| password_error())?;
        getrandom::getrandom(&mut nonce).map_err(|_| password_error())?;
        let mut wrapping = derive(password, salt).await?;
        let ciphertext = Aes256Gcm::new_from_slice(&wrapping)
            .map_err(|_| password_error())?
            .encrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: &key.master,
                    aad: AAD,
                },
            );
        wrapping.fill(0);
        let profile = Self {
            version: 1,
            kdf: FORMAT.into(),
            salt: STANDARD.encode(salt),
            nonce: STANDARD.encode(nonce),
            wrapped_key: STANDARD.encode(ciphertext.map_err(|_| password_error())?),
            key_id: key.id.clone(),
        };
        profile.validate()?;
        Ok(profile)
    }

    pub(super) async fn unlock(&self, password: String) -> Result<Key, AppError> {
        self.validate()?;
        let mut wrapping = derive(password, decode(&self.salt)?).await?;
        let result = Aes256Gcm::new_from_slice(&wrapping)
            .map_err(|_| password_error())?
            .decrypt(
                Nonce::from_slice(&decode::<12>(&self.nonce)?),
                Payload {
                    msg: &decode::<48>(&self.wrapped_key)?,
                    aad: AAD,
                },
            );
        wrapping.fill(0);
        let mut master = result.map_err(|_| password_error())?;
        let key = Key::from_base64(&STANDARD.encode(&master));
        master.fill(0);
        let key = key?;
        if key.id != self.key_id {
            return Err(password_error());
        }
        Ok(key)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn one_password_unlocks_the_same_existing_ciphertext_and_wrong_password_fails() {
        let key = Key::from_base64(&STANDARD.encode([17u8; 32])).unwrap();
        let ciphertext = key
            .seal("novelist-sync/project/章节.md", "保存原稿".as_bytes())
            .unwrap();
        let profile = PasswordKey::wrap("测试同步密码八个字".into(), &key)
            .await
            .unwrap();
        let opened = profile.unlock("测试同步密码八个字".into()).await.unwrap();
        assert_eq!(opened.id, key.id);
        assert_eq!(
            opened
                .open("novelist-sync/project/章节.md", &ciphertext)
                .unwrap(),
            "保存原稿".as_bytes()
        );
        assert!(profile.unlock("another-password".into()).await.is_err());
        assert!(!serde_json::to_string(&profile)
            .unwrap()
            .contains("测试同步密码"));
    }
    #[tokio::test]
    async fn metadata_and_password_bounds_are_checked_before_expensive_work() {
        let key = Key::from_base64(&STANDARD.encode([18u8; 32])).unwrap();
        assert!(PasswordKey::wrap("short".into(), &key).await.is_err());
        let mut profile = PasswordKey::wrap("another-password".into(), &key)
            .await
            .unwrap();
        profile.kdf = "unbounded-memory".into();
        assert!(profile.unlock("another-password".into()).await.is_err());
    }
}
