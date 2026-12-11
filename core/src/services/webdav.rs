use crate::AppError;
use cap_fs_ext::{DirExt, FollowSymlinks, OpenOptionsFollowExt};
use cap_std::fs::{Dir, OpenOptions};
use quick_xml::events::Event;
use quick_xml::Reader;
use reqwest::{Client, Url};
use std::io::Read;
use std::path::{Component, Path};
use std::time::Duration;

// Bounds headers and streaming bodies, including clients supplied by commands.
#[cfg(not(test))]
pub(crate) const REQUEST_TIMEOUT: Duration = Duration::from_secs(30);
#[cfg(test)]
pub(crate) const REQUEST_TIMEOUT: Duration = Duration::from_secs(1);
/// Bounds TCP + TLS setup separately: a connection that cannot be opened in
/// this time is abandoned and retried (nothing was sent), instead of letting
/// one unreachable socket use up the whole request budget.
#[cfg(not(test))]
pub(crate) const CONNECT_TIMEOUT: Duration = Duration::from_secs(10);
#[cfg(test)]
pub(crate) const CONNECT_TIMEOUT: Duration = Duration::from_secs(1);
/// Drop pooled connections before typical server keep-alive limits expire.
pub(crate) const POOL_IDLE_TIMEOUT: Duration = Duration::from_secs(4);
pub(crate) const TCP_KEEPALIVE: Duration = Duration::from_secs(15);
pub(crate) const HTTP2_KEEP_ALIVE_INTERVAL: Duration = Duration::from_secs(15);
pub(crate) const HTTP2_KEEP_ALIVE_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone)]
pub struct WebDavAuth {
    pub username: String,
    pub password: String,
}

#[derive(Debug, Clone)]
pub struct DavEntry {
    pub href: String,
    pub last_modified: Option<String>,
    pub content_length: Option<u64>,
    pub is_collection: bool,
    /// Strong `getetag` only; weak validators cannot prove byte equality.
    pub etag: Option<String>,
}

fn strong_etag(value: &str) -> Option<String> {
    let value = value.trim();
    (!value.is_empty() && !value.starts_with("W/")).then(|| value.to_owned())
}

fn is_weak_etag(value: &str) -> bool {
    value.trim().starts_with("W/")
}

pub(crate) const DEFAULT_REMOTE_DIRECTORY: &str = "Novelist";

/// An unencoded relative application folder; empty preserves the endpoint root.
pub(crate) fn normalize_remote_directory(value: &str) -> Result<&str, AppError> {
    let value = value.trim();
    if value.len() > 512
        || value.contains(['%', '?', '#'])
        || value.split_once(':').is_some_and(|(scheme, _)| {
            scheme
                .bytes()
                .next()
                .is_some_and(|byte| byte.is_ascii_alphabetic())
                && scheme
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'+' | b'-' | b'.'))
        })
    {
        return Err(invalid_path());
    }
    validate_remote_path(value)?;
    Ok(value)
}

pub(crate) fn application_url(endpoint: &str, directory: &str) -> Result<String, AppError> {
    let directory = normalize_remote_directory(directory)?;
    Ok(remote_url(endpoint, directory)?.into())
}

fn invalid_path() -> AppError {
    AppError::InvalidInput("Invalid or unsafe WebDAV path".into())
}

/// Logical remote paths are never pre-encoded. Every component is encoded once.
pub(crate) fn validate_remote_path(path: &str) -> Result<(), AppError> {
    if path.is_empty() {
        return Ok(());
    }
    if path.split('/').any(|part| {
        part.is_empty()
            || part == "."
            || part == ".."
            || part.contains(['\\', '\0'])
            || part.chars().any(char::is_control)
    }) {
        return Err(invalid_path());
    }
    Ok(())
}

fn decode_component(value: &str) -> Result<String, AppError> {
    let mut decoded = Vec::with_capacity(value.len());
    let mut bytes = value.bytes();
    while let Some(byte) = bytes.next() {
        if byte == b'%' {
            let hi = bytes
                .next()
                .and_then(|c| (c as char).to_digit(16))
                .ok_or_else(invalid_path)?;
            let lo = bytes
                .next()
                .and_then(|c| (c as char).to_digit(16))
                .ok_or_else(invalid_path)?;
            decoded.push((hi * 16 + lo) as u8);
        } else {
            decoded.push(byte);
        }
    }
    let decoded = String::from_utf8(decoded).map_err(|_| invalid_path())?;
    if decoded.contains('/') {
        return Err(invalid_path());
    }
    validate_remote_path(&decoded)?;
    Ok(decoded)
}

fn decoded_path(path: &str) -> Result<Vec<String>, AppError> {
    let path = path.strip_prefix('/').unwrap_or(path);
    let path = path.strip_suffix('/').unwrap_or(path);
    if path.is_empty() {
        return Ok(Vec::new());
    }
    path.split('/').map(decode_component).collect()
}

/// Validate the raw path before Url can normalize away dot segments.
fn raw_url_path(value: &str) -> Result<&str, AppError> {
    let (_, authority_and_path) = value.split_once("://").ok_or_else(invalid_path)?;
    Ok(authority_and_path
        .find('/')
        .map(|i| &authority_and_path[i..])
        .unwrap_or("/"))
}

/// True when an http(s) URL points at a server on this device.
pub(crate) fn is_loopback_url(url: &Url) -> bool {
    match url.host() {
        Some(url::Host::Ipv4(address)) => address.is_loopback(),
        Some(url::Host::Ipv6(address)) => address.is_loopback(),
        Some(url::Host::Domain(domain)) => domain.eq_ignore_ascii_case("localhost"),
        None => false,
    }
}

/// Scheme policy (https-only for cloud accounts) is the caller's job: manual
/// per-project WebDAV may legitimately use plain http on a LAN.
pub(crate) fn remote_url(base_url: &str, remote_path: &str) -> Result<Url, AppError> {
    let mut url = Url::parse(base_url).map_err(|_| invalid_path())?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || base_url.contains('\\')
    {
        return Err(invalid_path());
    }
    decoded_path(raw_url_path(base_url)?)?;
    validate_remote_path(remote_path)?;
    if !remote_path.is_empty() {
        let mut segments = url.path_segments_mut().map_err(|_| invalid_path())?;
        segments.pop_if_empty();
        for segment in remote_path.split('/') {
            segments.push(segment);
        }
    }
    Ok(url)
}

/// Resolve an encoded DAV href to logical components, confined to the requested
/// collection. Do not decode twice: `%252F` names a literal `%2F`, not a slash.
pub(crate) fn relative_href(collection: &Url, href: &str) -> Result<String, AppError> {
    if href.contains(['?', '#', '\\']) {
        return Err(invalid_path());
    }
    let path = if href.contains("://") {
        let absolute = Url::parse(href).map_err(|_| invalid_path())?;
        if absolute.origin() != collection.origin()
            || !absolute.username().is_empty()
            || absolute.password().is_some()
        {
            return Err(invalid_path());
        }
        raw_url_path(href)?
    } else {
        href
    };
    let components = decoded_path(path)?;
    let base = decoded_path(collection.path())?;
    if href.starts_with('/') || href.contains("://") {
        let relative = components
            .strip_prefix(base.as_slice())
            .ok_or_else(invalid_path)?;
        Ok(relative.join("/"))
    } else {
        // RFC-relative hrefs are relative to the queried collection.
        Ok(components.join("/"))
    }
}

fn request_error(method: &str, error: reqwest::Error) -> AppError {
    // reqwest's own text ("error decoding response body") hides the cause;
    // append the source chain (timeout, reset, incomplete message, ...).
    let error = error.without_url();
    let mut message = format!("WebDAV {method} failed: {error}");
    let mut source = std::error::Error::source(&error);
    while let Some(cause) = source {
        let text = cause.to_string();
        if !message.ends_with(&text) {
            message.push_str(": ");
            message.push_str(&text);
        }
        source = cause.source();
    }
    AppError::Custom(message)
}

/// How a send may be repeated.
#[derive(Clone, Copy, PartialEq)]
enum Replay {
    /// Only sends that never reached the server (see `retryable_send`).
    Unsent,
    /// Also one request that timed out waiting for the response. Only for
    /// read-only requests (PROPFIND): providers such as TeraCloud sometimes
    /// stall a single listing under load, and one stalled folder used to fail
    /// the whole project discovery ("PROPFIND failed: operation timed out").
    ReadOnly,
}

/// Send an idempotent request (GET, PROPFIND, PUT, DELETE, MKCOL), retrying
/// a send that failed before any response (at most twice, each on a new
/// connection) with the identical request: same URL, credentials, headers
/// and body. The usual cause is a pooled keep-alive connection the server had
/// already closed ("connection closed before message completed"). Replaying
/// never overwrites anything, but an earlier attempt may have been applied:
/// a repeated DELETE then answers 404 (success for both deletes), a repeated
/// MKCOL 405 (checked), and a repeated conditional PUT 412, which
/// `put_bytes` resolves by checking whether the remote holds the sent bytes.
/// Never retry an HTTP response or a timeout.
async fn send_idempotent(
    request: reqwest::RequestBuilder,
    method: &str,
) -> Result<reqwest::Response, AppError> {
    send_retrying(request, method, Replay::Unsent)
        .await
        .map(|(response, _)| response)
}

/// `send_idempotent`, also reporting whether the response is from a retry.
///
/// Retries never reuse a pooled connection. After sleep, a network change
/// or a server restart every idle socket in the pool is dead at once, and a
/// directory scan keeps several of them; a retry that took the next pooled
/// socket failed the same way ("connection closed before message
/// completed") and surfaced a transient blip as a sync failure. The second
/// attempt opens a new connection at once; a third waits briefly, for a
/// network that is still coming back (Wi-Fi roaming, wake from sleep).
/// Pauses before each retry of a send that failed without a response.
const RETRY_DELAYS: [Duration; 2] = [Duration::ZERO, Duration::from_millis(500)];

async fn send_retrying(
    request: reqwest::RequestBuilder,
    method: &str,
    replay: Replay,
) -> Result<(reqwest::Response, bool), AppError> {
    send_retrying_with_info(request, method, replay)
        .await
        .map(|(response, retried, _)| (response, retried))
}

async fn send_retrying_with_info(
    request: reqwest::RequestBuilder,
    method: &str,
    replay: Replay,
) -> Result<(reqwest::Response, bool, bool), AppError> {
    // At most one timed-out read is repeated: a server that stalls twice in a
    // row is unlikely to answer a third time within the sync's patience.
    let mut timeout_retries = usize::from(replay == Replay::ReadOnly);
    let mut connect_retries = 1usize;
    let mut used_timeout_retry = false;
    let mut retryable = |error: &reqwest::Error| {
        if error.is_connect() {
            if connect_retries > 0 {
                connect_retries -= 1;
                return true;
            }
            return false;
        }
        if !error.is_timeout() && error.is_request() {
            return true;
        }
        if error.is_timeout() && timeout_retries > 0 {
            timeout_retries -= 1;
            used_timeout_retry = true;
            return true;
        }
        false
    };
    let (client, request) = request.build_split();
    let request = request.map_err(|e| request_error(method, e))?;
    let mut retry = request.try_clone();
    let mut error = match client.execute(request).await {
        Err(error) if retryable(&error) => error,
        result => {
            return result
                .map(|response| (response, false, false))
                .map_err(|e| request_error(method, e))
        }
    };
    // A connect failure already failed opening a new connection, so retrying at
    // Duration::ZERO immediately is wasted; skip straight to the brief backoff.
    let delays = if error.is_connect() {
        &RETRY_DELAYS[1..]
    } else {
        &RETRY_DELAYS[..]
    };
    for &delay in delays {
        let Some(request) = retry.take() else { break };
        retry = request.try_clone();
        #[cfg(test)]
        let delay = if delay > Duration::ZERO {
            Duration::from_millis(1)
        } else {
            delay
        };
        tokio::time::sleep(delay).await;
        match fresh_connection_client(method)?.execute(request).await {
            Err(next) if retryable(&next) => error = next,
            result => {
                return result
                    .map(|response| (response, true, used_timeout_retry))
                    .map_err(|e| request_error(method, e))
            }
        }
    }
    Err(request_error(method, error))
}

/// A client that keeps no idle connections, so every request it sends opens
/// a new one. Like the shared sync client it never follows redirects, so
/// credentials stay with the configured host.
fn fresh_connection_client(method: &str) -> Result<Client, AppError> {
    static CLIENT: std::sync::LazyLock<Option<Client>> = std::sync::LazyLock::new(|| {
        Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(CONNECT_TIMEOUT)
            .timeout(REQUEST_TIMEOUT)
            .tcp_keepalive(TCP_KEEPALIVE)
            .http2_keep_alive_interval(HTTP2_KEEP_ALIVE_INTERVAL)
            .http2_keep_alive_timeout(HTTP2_KEEP_ALIVE_TIMEOUT)
            .http2_keep_alive_while_idle(true)
            .pool_max_idle_per_host(0)
            .build()
            .ok()
    });
    CLIENT
        .clone()
        .ok_or_else(|| AppError::Custom(format!("WebDAV {method} failed: cannot create client")))
}

/// After a retried conditional PUT failed its precondition: the first,
/// unanswered attempt may have stored these exact bytes. A sealed body has a
/// random nonce, so equal bytes can only be that attempt. Returns the
/// stored version's strong ETag when so.
async fn put_already_applied(
    client: &Client,
    url: reqwest::Url,
    auth: &WebDavAuth,
    sent: &[u8],
) -> Result<Option<Option<String>>, AppError> {
    let request = client
        .get(url)
        .timeout(REQUEST_TIMEOUT)
        .basic_auth(&auth.username, Some(&auth.password));
    let response = send_idempotent(request, "GET").await?;
    if !response.status().is_success() {
        return Ok(None);
    }
    let etag = response
        .headers()
        .get(reqwest::header::ETAG)
        .and_then(|value| value.to_str().ok())
        .and_then(strong_etag);
    let stored = read_body_bounded(response, sent.len().saturating_add(1), "GET").await;
    Ok(matches!(stored, Ok(stored) if stored == sent).then_some(etag))
}

/// Largest project file one sync download holds in memory.
pub(crate) const MAX_FILE_BYTES: usize = 256 << 20;
/// Largest PROPFIND body accepted for one collection.
pub(crate) const MAX_LISTING_BYTES: usize = 32 << 20;

/// Read a response body, failing as soon as it would exceed `limit` bytes,
/// so an untrusted server cannot exhaust memory.
pub(crate) async fn read_body_bounded(
    response: reqwest::Response,
    limit: usize,
    method: &str,
) -> Result<Vec<u8>, AppError> {
    read_body(response, limit)
        .await
        .map_err(|error| error.into_app(method))
}

enum BodyError {
    TooLarge,
    /// The connection failed while the body was streaming (reset, timeout,
    /// truncated message, HTTP/2 stream reset).
    Transport(reqwest::Error),
}

impl BodyError {
    fn into_app(self, method: &str) -> AppError {
        match self {
            Self::TooLarge => {
                AppError::InvalidInput(format!("WebDAV {method} response exceeds its size limit"))
            }
            Self::Transport(error) => request_error(&format!("{method} body"), error),
        }
    }
}

async fn read_body(mut response: reqwest::Response, limit: usize) -> Result<Vec<u8>, BodyError> {
    if response
        .content_length()
        .is_some_and(|length| length > limit as u64)
    {
        return Err(BodyError::TooLarge);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(BodyError::Transport)? {
        if chunk.len() > limit - bytes.len() {
            return Err(BodyError::TooLarge);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

/// Pauses before re-reading a listing whose body was cut off. Listings are
/// read-only, so repeating the identical PROPFIND is safe; providers such as
/// TeraCloud/InfiniCloud occasionally drop a stream under parallel discovery.
#[cfg(not(test))]
const LISTING_RETRY_DELAYS: [Duration; 2] =
    [Duration::from_millis(300), Duration::from_millis(1500)];
#[cfg(test)]
const LISTING_RETRY_DELAYS: [Duration; 2] = [Duration::from_millis(1), Duration::from_millis(1)];

/// Depth:1 PROPFIND of `url` returning its body, or `None` for 404. A body
/// that fails mid-stream is re-requested on a fresh connection (bounded); a
/// body timeout repeats at most once total, and HTTP errors never are.
async fn propfind_listing(
    client: &Client,
    url: Url,
    auth: &WebDavAuth,
    body: &'static str,
    limit: usize,
) -> Result<Option<Vec<u8>>, AppError> {
    let mut attempt = 0;
    loop {
        let (response, used_timeout_retry) = if attempt == 0 {
            propfind_with_replay(client, url.clone(), auth, "1", body, Replay::ReadOnly).await?
        } else {
            let fresh = fresh_connection_client("PROPFIND")?;
            propfind_with_replay(&fresh, url.clone(), auth, "1", body, Replay::Unsent).await?
        };
        if response.status() == reqwest::StatusCode::NOT_FOUND {
            return Ok(None);
        }
        if !response.status().is_success() {
            return Err(AppError::Custom(format!(
                "WebDAV PROPFIND returned {}",
                response.status()
            )));
        }
        match read_body(response, limit).await {
            Ok(bytes) => return Ok(Some(bytes)),
            Err(BodyError::Transport(err)) => {
                if err.is_timeout() {
                    if attempt == 0 && !used_timeout_retry {
                        tokio::time::sleep(LISTING_RETRY_DELAYS[0]).await;
                        attempt += 1;
                        continue;
                    }
                    return Err(BodyError::Transport(err).into_app("PROPFIND"));
                }
                if attempt < LISTING_RETRY_DELAYS.len() {
                    tokio::time::sleep(LISTING_RETRY_DELAYS[attempt]).await;
                    attempt += 1;
                } else {
                    return Err(BodyError::Transport(err).into_app("PROPFIND"));
                }
            }
            Err(error) => return Err(error.into_app("PROPFIND")),
        }
    }
}

pub(crate) struct RemoteFile {
    pub bytes: Vec<u8>,
    pub etag: Option<String>,
    /// True when the response carried a weak `W/…` validator (e.g. Apache
    /// `mod_dav` during the same wall-clock second as the file's `mtime`).
    pub weak_etag: bool,
}

pub(crate) async fn get_file(
    client: &Client,
    base_url: &str,
    remote_path: &str,
    auth: &WebDavAuth,
) -> Result<RemoteFile, AppError> {
    get_file_if_exists(client, base_url, remote_path, auth, MAX_FILE_BYTES)
        .await?
        .ok_or_else(|| {
            AppError::Custom(format!(
                "WebDAV GET returned {}",
                reqwest::StatusCode::NOT_FOUND
            ))
        })
}

/// Download at most `limit` bytes; a missing file is `None`.
pub(crate) async fn get_file_if_exists(
    client: &Client,
    base_url: &str,
    remote_path: &str,
    auth: &WebDavAuth,
    limit: usize,
) -> Result<Option<RemoteFile>, AppError> {
    match get_file_changed(client, base_url, remote_path, auth, limit, None).await? {
        ConditionalFile::Missing => Ok(None),
        ConditionalFile::Present(file) => Ok(Some(file)),
        ConditionalFile::Unchanged => Err(invalid_path()),
    }
}

pub(crate) enum ConditionalFile {
    Missing,
    Unchanged,
    Present(RemoteFile),
}

/// A 304 is usable only with the strong validator of an authenticated baseline.
pub(crate) async fn get_file_changed(
    client: &Client,
    base_url: &str,
    remote_path: &str,
    auth: &WebDavAuth,
    limit: usize,
    known_etag: Option<&str>,
) -> Result<ConditionalFile, AppError> {
    let encryption =
        crate::services::project_encryption::transport(base_url, remote_path, auth).await?;
    let request_url = match &encryption {
        Some(cipher) => cipher.url()?,
        None => remote_url(base_url, remote_path)?,
    };
    let mut request = client
        .get(request_url.clone())
        .timeout(REQUEST_TIMEOUT)
        .basic_auth(&auth.username, Some(&auth.password));
    if let Some(etag) = known_etag {
        request = request.header(reqwest::header::IF_NONE_MATCH, etag);
    }
    let mut response = send_idempotent(request, "GET").await?;
    if response.status() == reqwest::StatusCode::NOT_MODIFIED {
        let current = response
            .headers()
            .get(reqwest::header::ETAG)
            .and_then(|v| v.to_str().ok())
            .and_then(strong_etag);
        // If-None-Match uses weak comparison. A 304 is byte-authoritative
        // only when it still carries the exact same strong validator; a
        // missing or weak one forces a full, unconditional download.
        if known_etag.is_some() && current.as_deref() == known_etag {
            return Ok(ConditionalFile::Unchanged);
        }
        let unconditional = client
            .get(request_url.clone())
            .timeout(REQUEST_TIMEOUT)
            .basic_auth(&auth.username, Some(&auth.password));
        response = send_idempotent(unconditional, "GET").await?;
        if response.status() == reqwest::StatusCode::NOT_MODIFIED {
            return Err(invalid_path());
        }
    }
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(ConditionalFile::Missing);
    }
    if !response.status().is_success() {
        return Err(AppError::Custom(format!(
            "WebDAV GET returned {}",
            response.status()
        )));
    }
    let raw_etag = response
        .headers()
        .get(reqwest::header::ETAG)
        .and_then(|value| value.to_str().ok());
    let etag = raw_etag.and_then(strong_etag);
    let weak_etag = raw_etag.is_some_and(is_weak_etag);
    let wire_limit = limit
        .checked_add(if encryption.is_some() { 64 } else { 0 })
        .ok_or_else(invalid_path)?;
    let bytes = read_body_bounded(response, wire_limit, "GET").await?;
    let bytes = match &encryption {
        Some(cipher) => cipher.open(&bytes)?,
        None => bytes,
    };
    if bytes.len() > limit {
        return Err(AppError::InvalidInput(
            "Decrypted file exceeds its size limit".into(),
        ));
    }
    Ok(ConditionalFile::Present(RemoteFile {
        bytes,
        etag,
        weak_etag,
    }))
}

pub(crate) enum PutCondition<'a> {
    Unconditional,
    Absent,
    Matches(&'a str),
}

/// Returns the strong ETag the server assigned to the stored bytes, if any.
pub(crate) async fn put_bytes(
    client: &Client,
    base_url: &str,
    remote_path: &str,
    bytes: Vec<u8>,
    auth: &WebDavAuth,
    condition: PutCondition<'_>,
) -> Result<Option<String>, AppError> {
    let encryption =
        crate::services::project_encryption::transport_for_write(base_url, remote_path, auth)
            .await?;
    let request_url = match &encryption {
        Some(cipher) => cipher.url()?,
        None => remote_url(base_url, remote_path)?,
    };
    let bytes = match &encryption {
        Some(cipher) => cipher.seal(&bytes)?,
        None => bytes,
    };
    let mut request = client
        .put(request_url.clone())
        .timeout(REQUEST_TIMEOUT)
        .basic_auth(&auth.username, Some(&auth.password));
    let conditional = !matches!(condition, PutCondition::Unconditional);
    request = match condition {
        PutCondition::Unconditional => request,
        PutCondition::Absent => request.header(reqwest::header::IF_NONE_MATCH, "*"),
        PutCondition::Matches(etag) => request.header(reqwest::header::IF_MATCH, etag),
    };
    // Kept only to recognise our own first attempt after a retry.
    let sent = conditional.then(|| bytes.clone());
    let (response, retried) = send_retrying(request.body(bytes), "PUT", Replay::Unsent).await?;
    if retried && response.status() == reqwest::StatusCode::PRECONDITION_FAILED {
        if let Some(sent) = sent {
            if let Some(etag) =
                put_already_applied(client, request_url.clone(), auth, &sent).await?
            {
                return Ok(etag);
            }
        }
    }
    if response.status() == reqwest::StatusCode::CONFLICT {
        // A missing parent: the next attempt must create it again.
        forget_collections(base_url, &auth.username);
    }
    if !response.status().is_success() {
        return Err(AppError::Custom(format!(
            "WebDAV PUT returned {}",
            response.status()
        )));
    }
    let raw_etag = response
        .headers()
        .get(reqwest::header::ETAG)
        .and_then(|value| value.to_str().ok());
    let etag = raw_etag.and_then(strong_etag);
    if etag.is_some() || raw_etag.is_some_and(is_weak_etag) {
        return Ok(etag);
    }
    // Some WebDAV servers omit ETag from 201/204 PUT responses; a tiny Depth:0
    // PROPFIND avoids 30s poll throttling and redundant full downloads next run.
    Ok(probe_url_etag(client, &request_url, auth)
        .await
        .ok()
        .flatten()
        .and_then(|(strong, _)| strong))
}

/// Verify exact directory-entry name on case-insensitive filesystems so a
/// case-only remote rename (`chapter.md` -> `Chapter.md`) cannot masquerade
/// as the old path and delete the file across devices.
#[cfg(any(target_os = "macos", target_os = "ios", target_os = "windows"))]
fn has_exact_entry(dir: &Dir, expected: &std::ffi::OsStr) -> Result<bool, AppError> {
    for entry in dir.entries()? {
        if entry?.file_name() == expected {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Open a relative parent chain without following a symlink at any component.
pub(crate) fn confined_parent(root: &Dir, relative: &Path, create: bool) -> Result<Dir, AppError> {
    let value = relative.to_str().ok_or_else(invalid_path)?;
    validate_remote_path(value)?;
    if value.is_empty() {
        return Err(invalid_path());
    }
    let mut dir = root.try_clone()?;
    let parent = relative.parent().ok_or_else(invalid_path)?;
    for component in parent.components() {
        let Component::Normal(name) = component else {
            return Err(invalid_path());
        };
        if create {
            match dir.create_dir(name) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(error) => return Err(error.into()),
            }
        }
        #[cfg(any(target_os = "macos", target_os = "ios", target_os = "windows"))]
        if !create && !has_exact_entry(&dir, name)? {
            return Err(AppError::Io(std::io::Error::new(
                std::io::ErrorKind::NotFound,
                "Directory casing does not match",
            )));
        }
        dir = dir.open_dir_nofollow(name)?;
    }
    Ok(dir)
}

pub(crate) fn read_confined(root: &Dir, relative: &Path) -> Result<Vec<u8>, AppError> {
    let parent = confined_parent(root, relative, false)?;
    let name = relative.file_name().ok_or_else(invalid_path)?;
    #[cfg(any(target_os = "macos", target_os = "ios", target_os = "windows"))]
    if !has_exact_entry(&parent, name)? {
        return Err(AppError::Io(std::io::Error::new(
            std::io::ErrorKind::NotFound,
            "File casing does not match",
        )));
    }
    let mut options = OpenOptions::new();
    options.read(true).follow(FollowSymlinks::No);
    let mut file = parent.open_with(name, &options)?;
    let before = file.metadata()?;
    if !before.is_file() {
        return Err(invalid_path());
    }
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    let after = file.metadata()?;
    if before.modified()? != after.modified()? || before.len() != after.len() {
        return Err(AppError::Custom("Local file changed while reading".into()));
    }
    Ok(bytes)
}

/// Only the exact same-origin, same-path trailing slash may be canonicalized.
pub(crate) async fn propfind(
    client: &Client,
    url: Url,
    auth: &WebDavAuth,
    depth: &'static str,
    body: &'static str,
) -> Result<reqwest::Response, AppError> {
    propfind_with_replay(client, url, auth, depth, body, Replay::ReadOnly)
        .await
        .map(|(response, _)| response)
}

async fn propfind_with_replay(
    client: &Client,
    mut url: Url,
    auth: &WebDavAuth,
    depth: &'static str,
    body: &'static str,
    replay: Replay,
) -> Result<(reqwest::Response, bool), AppError> {
    type Cache = std::collections::HashMap<(String, String), std::time::Instant>;
    static CANONICAL: std::sync::LazyLock<std::sync::Mutex<Cache>> =
        std::sync::LazyLock::new(Default::default);
    let key = (url.as_str().to_owned(), auth.username.clone());
    let cached = CANONICAL
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .get(&key)
        .is_some_and(|at| at.elapsed() < Duration::from_secs(600));
    if cached && !url.path().ends_with('/') {
        url.set_path(&format!("{}/", url.path()));
    }
    let mut used_timeout_retry = false;
    for attempt in 0..2 {
        let request = client
            .request(
                reqwest::Method::from_bytes(b"PROPFIND").unwrap(),
                url.clone(),
            )
            .timeout(REQUEST_TIMEOUT)
            .basic_auth(&auth.username, Some(&auth.password))
            .header("Depth", depth)
            .header("Content-Type", "application/xml")
            .body(body);
        // DAV servers may close a pooled connection before the next poll.
        // PROPFIND only reads metadata: retry a failed send on a new
        // connection, at the exact same URL with the same credentials, and
        // repeat one stalled (timed-out) listing. Never retry an HTTP
        // response or redirect.
        let (response, _, timeout_retried) =
            send_retrying_with_info(request, "PROPFIND", replay).await?;
        used_timeout_retry |= timeout_retried;
        if attempt == 0
            && !url.path().ends_with('/')
            && matches!(response.status().as_u16(), 301 | 307 | 308)
        {
            let mut canonical = url.clone();
            canonical.set_path(&format!("{}/", url.path()));
            let target = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|h| h.to_str().ok())
                .and_then(|h| url.join(h).ok());
            if target.as_ref() == Some(&canonical) {
                url = canonical;
                continue;
            }
        }
        if attempt == 1 && response.status().is_success() {
            let mut cache = CANONICAL
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if cache.len() > 4096 {
                cache.clear();
            }
            cache.insert(key.clone(), std::time::Instant::now());
        }
        return Ok((response, used_timeout_retry));
    }
    unreachable!()
}

async fn probe_url_etag(
    client: &Client,
    request_url: &Url,
    auth: &WebDavAuth,
) -> Result<Option<(Option<String>, bool)>, AppError> {
    let response = propfind(
        client,
        request_url.clone(),
        auth,
        "0",
        r#"<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:getetag/></d:prop></d:propfind>"#,
    )
    .await?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if !response.status().is_success() {
        return Err(AppError::Custom(format!(
            "WebDAV PROPFIND returned {}",
            response.status()
        )));
    }
    let xml = read_body_bounded(response, 16 * 1024, "PROPFIND").await?;
    let xml = std::str::from_utf8(&xml)
        .map_err(|_| AppError::Custom("Invalid WebDAV listing XML".into()))?;
    let parsed = parse_propfind_entries(xml)?;
    for item in parsed {
        if relative_href(request_url, &item.entry.href).is_ok_and(|rel| rel.is_empty()) {
            return Ok(Some((item.entry.etag, item.weak_etag)));
        }
    }
    Ok(None)
}

/// Probe only the remote resource's ETag (strong validator and whether a weak
/// validator was present) via Depth:0 PROPFIND, without downloading file bytes.
pub(crate) async fn probe_strong_etag(
    client: &Client,
    base_url: &str,
    remote_path: &str,
    auth: &WebDavAuth,
) -> Result<Option<(Option<String>, bool)>, AppError> {
    let encryption =
        crate::services::project_encryption::transport(base_url, remote_path, auth).await?;
    let request_url = match &encryption {
        Some(cipher) => cipher.url()?,
        None => remote_url(base_url, remote_path)?,
    };
    probe_url_etag(client, &request_url, auth).await
}

pub async fn list_remote(
    client: &Client,
    base_url: &str,
    remote_path: &str,
    auth: &WebDavAuth,
) -> Result<Vec<DavEntry>, AppError> {
    let encryption =
        crate::services::project_encryption::transport(base_url, remote_path, auth).await?;
    let request_url = match &encryption {
        Some(cipher) => cipher.url()?,
        None => remote_url(base_url, remote_path)?,
    };
    let xml = propfind_listing(client, request_url, auth, r#"<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:getlastmodified/><d:getcontentlength/><d:getetag/><d:resourcetype/></d:prop></d:propfind>"#, MAX_LISTING_BYTES)
        .await?
        .ok_or_else(|| AppError::Custom("WebDAV PROPFIND returned 404 Not Found".into()))?;
    let entries = parse_listing(&xml)?;
    match encryption {
        Some(cipher) => cipher.entries(entries),
        None => Ok(entries),
    }
}

pub(crate) fn parse_listing(xml: &[u8]) -> Result<Vec<DavEntry>, AppError> {
    let xml = std::str::from_utf8(xml)
        .map_err(|_| AppError::Custom("Invalid WebDAV listing XML".into()))?;
    parse_propfind_response(xml)
}

/// List a collection that may not exist yet; a missing collection is empty.
pub(crate) async fn list_remote_if_exists(
    client: &Client,
    base_url: &str,
    remote_path: &str,
    auth: &WebDavAuth,
) -> Result<Option<Vec<DavEntry>>, AppError> {
    list_collection(client, base_url, remote_path, auth, MAX_LISTING_BYTES).await
}

/// Depth-1 listing of a collection that may not exist, reading at most `limit`
/// bytes of XML.
pub(crate) async fn list_collection(
    client: &Client,
    base_url: &str,
    remote_path: &str,
    auth: &WebDavAuth,
    limit: usize,
) -> Result<Option<Vec<DavEntry>>, AppError> {
    let encryption =
        crate::services::project_encryption::transport(base_url, remote_path, auth).await?;
    let request_url = match &encryption {
        Some(cipher) => cipher.url()?,
        None => remote_url(base_url, remote_path)?,
    };
    let Some(xml) = propfind_listing(client, request_url, auth, r#"<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>"#, limit).await? else {
        return Ok(None);
    };
    let entries = parse_listing(&xml)?;
    match encryption {
        Some(cipher) => cipher.entries(entries).map(Some),
        None => Ok(Some(entries)),
    }
}

pub async fn create_collection(
    client: &Client,
    base_url: &str,
    remote_path: &str,
    auth: &WebDavAuth,
) -> Result<(), AppError> {
    let encryption =
        crate::services::project_encryption::transport_for_write(base_url, remote_path, auth)
            .await?;
    if let Some(cipher) = &encryption {
        // Only one fixed opaque namespace is created outside encrypted paths.
        let namespace = cipher.namespace();
        let key = (
            base_url.to_owned(),
            auth.username.clone(),
            namespace.clone(),
        );
        let cached = ENSURED_COLLECTIONS
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&key)
            .is_some_and(|at| at.elapsed() < ENSURED_COLLECTION_TTL);
        if !cached {
            let root = remote_url(base_url, &namespace)?;
            create_collection_at(client, root, auth).await?;
            ENSURED_COLLECTIONS
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .insert(key, std::time::Instant::now());
        }
    }
    let url = match &encryption {
        Some(cipher) => cipher.url()?,
        None => remote_url(base_url, remote_path)?,
    };
    create_collection_at(client, url, auth).await
}
async fn create_collection_at(
    client: &Client,
    url: Url,
    auth: &WebDavAuth,
) -> Result<(), AppError> {
    let response = client
        .request(reqwest::Method::from_bytes(b"MKCOL").unwrap(), url.clone())
        .basic_auth(&auth.username, Some(&auth.password))
        .timeout(REQUEST_TIMEOUT);
    let response = send_idempotent(response, "MKCOL").await?;
    if response.status().is_success() {
        return Ok(());
    }
    if response.status().is_redirection() && !url.path().ends_with('/') {
        let mut canonical = url.clone();
        canonical.set_path(&format!("{}/", url.path()));
        // Do not follow Location or disclose credentials to any other URL.
        if test_connection(client, canonical.as_str(), auth).await? {
            return Ok(());
        }
    }
    if response.status() == reqwest::StatusCode::METHOD_NOT_ALLOWED {
        if test_connection(client, url.as_str(), auth).await? {
            return Ok(());
        }
        return Err(AppError::Custom(
            "The WebDAV path already exists but is not a collection".into(),
        ));
    }
    if response.status() == reqwest::StatusCode::CONFLICT {
        forget_collections(url.as_str(), &auth.username);
    }
    Err(AppError::Custom(format!(
        "WebDAV MKCOL returned {}",
        response.status()
    )))
}

/// How long a confirmed application folder is trusted before MKCOL runs again.
/// Long enough that timer and save-triggered syncs skip it; short enough that
/// a folder deleted on the server is recreated within one session.
const ENSURED_COLLECTION_TTL: Duration = Duration::from_secs(10 * 60);

/// (endpoint, user name, folder) → when the folder was last confirmed. The
/// folder of an `ensure_collections_cached` entry is prefixed with its
/// encryption namespace, so a plain folder never stands in for its encrypted
/// counterpart.
type EnsuredCollections = std::collections::HashMap<(String, String, String), std::time::Instant>;

static ENSURED_COLLECTIONS: std::sync::LazyLock<std::sync::Mutex<EnsuredCollections>> =
    std::sync::LazyLock::new(Default::default);

fn same_or_nested_endpoint(a: &str, b: &str) -> bool {
    let a = a.trim_end_matches('/');
    let b = b.trim_end_matches('/');
    a == b
        || a.strip_prefix(b).is_some_and(|rest| rest.starts_with('/'))
        || b.strip_prefix(a).is_some_and(|rest| rest.starts_with('/'))
}

/// Forget every folder confirmed for this endpoint (or any parent/child URL of
/// it) and user: a write just proved one of them missing (e.g. removed by
/// another device).
fn forget_collections(endpoint: &str, username: &str) {
    ENSURED_COLLECTIONS
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
        .retain(|(url, user, _), _| !(user == username && same_or_nested_endpoint(url, endpoint)));
}

/// Create each parent before its child, checking existing resources are folders.
pub(crate) async fn ensure_collections(
    client: &Client,
    endpoint: &str,
    directory: &str,
    auth: &WebDavAuth,
) -> Result<(), AppError> {
    validate_remote_path(directory)?;
    for (index, _) in directory.match_indices('/') {
        create_collection(client, endpoint, &directory[..index], auth).await?;
    }
    if !directory.is_empty() {
        create_collection(client, endpoint, directory, auth).await?;
    }
    Ok(())
}

/// `ensure_collections` for routine background work (timer and save-triggered
/// syncs, snapshot mirroring): a success is remembered per endpoint, user and
/// folder for a while instead of repeating one MKCOL (and PROPFIND) per path
/// level on every run. Explicit user actions use the uncached version.
pub(crate) async fn ensure_collections_cached(
    client: &Client,
    endpoint: &str,
    directory: &str,
    auth: &WebDavAuth,
) -> Result<(), AppError> {
    if directory.is_empty() {
        return validate_remote_path(directory);
    }
    validate_remote_path(directory)?;
    // The same logical folder is a different remote collection once the
    // project is encrypted (or encrypted under another key).
    let namespace = crate::services::project_encryption::transport(endpoint, directory, auth)
        .await?
        .map(|cipher| cipher.namespace())
        .unwrap_or_default();
    let mut segments: Vec<&str> = directory
        .match_indices('/')
        .map(|(index, _)| &directory[..index])
        .collect();
    segments.push(directory);
    for segment in segments {
        let key = (
            endpoint.to_owned(),
            auth.username.clone(),
            format!("{namespace}|{segment}"),
        );
        let hit = ENSURED_COLLECTIONS
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&key)
            .is_some_and(|at| at.elapsed() < ENSURED_COLLECTION_TTL);
        if hit {
            continue;
        }
        create_collection(client, endpoint, segment, auth).await?;
        let mut ensured = ENSURED_COLLECTIONS
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if ensured.len() > 4096 {
            ensured.retain(|_, at| at.elapsed() < ENSURED_COLLECTION_TTL);
        }
        ensured.insert(key, std::time::Instant::now());
    }
    Ok(())
}

pub async fn delete_remote(
    client: &Client,
    base_url: &str,
    remote_path: &str,
    auth: &WebDavAuth,
) -> Result<(), AppError> {
    let encryption =
        crate::services::project_encryption::transport(base_url, remote_path, auth).await?;
    let request_url = match &encryption {
        Some(cipher) => cipher.url()?,
        None => remote_url(base_url, remote_path)?,
    };
    let response = client
        .delete(request_url.clone())
        .timeout(REQUEST_TIMEOUT)
        .basic_auth(&auth.username, Some(&auth.password));
    let response = send_idempotent(response, "DELETE").await?;
    if !response.status().is_success() && response.status().as_u16() != 404 {
        return Err(AppError::Custom(format!(
            "WebDAV DELETE returned {}",
            response.status()
        )));
    }
    Ok(())
}

/// Delete one file only while it still carries the validator the caller saw.
/// A missing file already satisfies the deletion; a changed one is a conflict.
pub(crate) async fn delete_file_if_match(
    client: &Client,
    base_url: &str,
    remote_path: &str,
    auth: &WebDavAuth,
    etag: &str,
) -> Result<(), AppError> {
    let encryption =
        crate::services::project_encryption::transport(base_url, remote_path, auth).await?;
    let request_url = match &encryption {
        Some(cipher) => cipher.url()?,
        None => remote_url(base_url, remote_path)?,
    };
    let response = client
        .delete(request_url.clone())
        .timeout(REQUEST_TIMEOUT)
        .basic_auth(&auth.username, Some(&auth.password))
        .header(reqwest::header::IF_MATCH, etag);
    let response = send_idempotent(response, "DELETE").await?;
    match response.status() {
        status if status.is_success() || status == reqwest::StatusCode::NOT_FOUND => Ok(()),
        reqwest::StatusCode::PRECONDITION_FAILED => Err(AppError::Custom(
            "Conflict: remote file changed after it was last synced; it was not deleted".into(),
        )),
        status => Err(AppError::Custom(format!("WebDAV DELETE returned {status}"))),
    }
}

pub async fn test_connection(
    client: &Client,
    base_url: &str,
    auth: &WebDavAuth,
) -> Result<bool, AppError> {
    let response = propfind(client, remote_url(base_url, "")?, auth, "0", r#"<?xml version="1.0"?><d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>"#).await?;
    // A login page or a generic HTTP endpoint can return 200. Only a valid
    // Multi-Status describing a collection proves this is a WebDAV folder.
    if response.status() != reqwest::StatusCode::MULTI_STATUS {
        return Ok(false);
    }
    let xml = read_body_bounded(response, 1 << 20, "connection test").await?;
    let entries = parse_listing(&xml)?;
    let collection = remote_url(base_url, "")?;
    for entry in entries {
        if relative_href(&collection, &entry.href)?.is_empty() && entry.is_collection {
            return Ok(true);
        }
    }
    Ok(false)
}

struct ParsedPropfindEntry {
    entry: DavEntry,
    weak_etag: bool,
}

#[derive(Default)]
struct PropstatAccum {
    last_modified: Option<String>,
    content_length: Option<u64>,
    is_collection: bool,
    etag: Option<String>,
    weak_etag: bool,
    status: Option<u16>,
}

struct ResponseAccum {
    entry: DavEntry,
    weak_etag: bool,
    response_status: Option<u16>,
    saw_propstat: bool,
    committed_ok_propstat: bool,
    propstat: Option<PropstatAccum>,
}

impl ResponseAccum {
    fn new() -> Self {
        Self {
            entry: DavEntry {
                href: String::new(),
                last_modified: None,
                content_length: None,
                is_collection: false,
                etag: None,
            },
            weak_etag: false,
            response_status: None,
            saw_propstat: false,
            committed_ok_propstat: false,
            propstat: None,
        }
    }

    fn apply_propstat(&mut self, ps: PropstatAccum) -> Result<(), AppError> {
        if let Some(code) = ps.status {
            if !(200..=299).contains(&code) {
                if !matches!(code, 403 | 404) {
                    return Err(AppError::Custom(
                        "WebDAV listing contains a failed resource".into(),
                    ));
                }
                return Ok(());
            }
        }
        if ps.last_modified.is_some() {
            self.entry.last_modified = ps.last_modified;
        }
        if ps.content_length.is_some() {
            self.entry.content_length = ps.content_length;
        }
        if ps.etag.is_some() {
            self.entry.etag = ps.etag;
            self.weak_etag = false;
        } else if ps.weak_etag && self.entry.etag.is_none() {
            self.weak_etag = true;
        }
        self.entry.is_collection |= ps.is_collection;
        self.committed_ok_propstat = true;
        Ok(())
    }
}

/// Parse XML structurally: namespace prefixes and escaped href text are not fixed.
fn parse_propfind_response(xml: &str) -> Result<Vec<DavEntry>, AppError> {
    Ok(parse_propfind_entries(xml)?
        .into_iter()
        .map(|item| item.entry)
        .collect())
}

fn parse_propfind_entries(xml: &str) -> Result<Vec<ParsedPropfindEntry>, AppError> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(true);
    let mut entries = Vec::new();
    let mut current: Option<ResponseAccum> = None;
    let mut saw_multistatus = false;
    loop {
        match reader
            .read_event()
            .map_err(|_| AppError::Custom("Invalid WebDAV listing XML".into()))?
        {
            Event::Start(tag) => match tag.local_name().as_ref() {
                b"multistatus" => saw_multistatus = true,
                b"response" => {
                    if current.is_some() {
                        return Err(invalid_path());
                    }
                    current = Some(ResponseAccum::new());
                }
                b"propstat" if current.is_some() => {
                    let resp = current.as_mut().unwrap();
                    if resp.propstat.is_some() {
                        return Err(invalid_path());
                    }
                    resp.saw_propstat = true;
                    resp.propstat = Some(PropstatAccum::default());
                }
                b"href" | b"getlastmodified" | b"getcontentlength" | b"getetag" | b"status"
                    if current.is_some() =>
                {
                    let text = reader.read_text(tag.name()).map_err(|_| invalid_path())?;
                    let text = quick_xml::escape::unescape(&text).map_err(|_| invalid_path())?;
                    let resp = current.as_mut().unwrap();
                    match tag.local_name().as_ref() {
                        b"href" => resp.entry.href = text.into_owned(),
                        b"getlastmodified" => {
                            if let Some(ps) = resp.propstat.as_mut() {
                                ps.last_modified = Some(text.into_owned());
                            } else {
                                resp.entry.last_modified = Some(text.into_owned());
                            }
                        }
                        b"getcontentlength" => {
                            if let Some(ps) = resp.propstat.as_mut() {
                                ps.content_length = text.parse().ok();
                            } else {
                                resp.entry.content_length = text.parse().ok();
                            }
                        }
                        b"getetag" => {
                            let strong = strong_etag(&text);
                            let weak = strong.is_none() && is_weak_etag(&text);
                            if let Some(ps) = resp.propstat.as_mut() {
                                ps.etag = strong;
                                ps.weak_etag = weak;
                            } else {
                                resp.entry.etag = strong;
                                resp.weak_etag = weak;
                            }
                        }
                        b"status" => {
                            let code = text
                                .split_whitespace()
                                .nth(1)
                                .and_then(|s| s.parse::<u16>().ok());
                            if let Some(ps) = resp.propstat.as_mut() {
                                ps.status = code;
                            } else {
                                if !matches!(code, Some(200..=299) | Some(404)) {
                                    return Err(AppError::Custom(
                                        "WebDAV listing contains a failed resource".into(),
                                    ));
                                }
                                resp.response_status = code;
                            }
                        }
                        _ => {}
                    }
                }
                b"collection" if current.is_some() => {
                    let resp = current.as_mut().unwrap();
                    if let Some(ps) = resp.propstat.as_mut() {
                        ps.is_collection = true;
                    } else {
                        resp.entry.is_collection = true;
                    }
                }
                _ => {}
            },
            Event::Empty(tag) => match tag.local_name().as_ref() {
                b"multistatus" => saw_multistatus = true,
                b"collection" if current.is_some() => {
                    let resp = current.as_mut().unwrap();
                    if let Some(ps) = resp.propstat.as_mut() {
                        ps.is_collection = true;
                    } else {
                        resp.entry.is_collection = true;
                    }
                }
                _ => {}
            },
            Event::End(tag) if tag.local_name().as_ref() == b"propstat" => {
                if let Some(resp) = current.as_mut() {
                    if let Some(ps) = resp.propstat.take() {
                        resp.apply_propstat(ps)?;
                    }
                }
            }
            Event::End(tag) if tag.local_name().as_ref() == b"response" => {
                let mut resp = current.take().ok_or_else(invalid_path)?;
                if let Some(ps) = resp.propstat.take() {
                    resp.apply_propstat(ps)?;
                }
                if resp.entry.href.is_empty() {
                    return Err(invalid_path());
                }
                if resp.response_status == Some(404)
                    || (resp.saw_propstat && !resp.committed_ok_propstat)
                {
                    continue;
                }
                entries.push(ParsedPropfindEntry {
                    entry: resp.entry,
                    weak_etag: resp.weak_etag,
                });
            }
            Event::Eof => break,
            _ => {}
        }
    }
    if !saw_multistatus || current.is_some() {
        return Err(AppError::Custom("Incomplete WebDAV listing".into()));
    }
    Ok(entries)
}

#[cfg(test)]
pub(crate) mod test_server {
    use std::collections::{BTreeMap, BTreeSet, HashSet};
    use std::io::{Read, Write};
    use std::net::{TcpListener, TcpStream};
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    #[derive(Clone, Debug)]
    pub(crate) struct Request {
        pub method: String,
        pub path: String,
        pub body: Vec<u8>,
        pub headers: BTreeMap<String, String>,
    }

    #[derive(Default)]
    pub(crate) struct DavState {
        pub files: BTreeMap<String, Vec<u8>>,
        pub collections: BTreeSet<String>,
        pub requests: Vec<Request>,
        pub fail: HashSet<(String, String)>,
        /// Let this many matching requests succeed, then fail every later one.
        pub fail_after: BTreeMap<(String, String), usize>,
        pub stall: HashSet<(String, String)>,
        /// Compute the response immediately (snapshotting the simulated state),
        /// then hold it until the key is removed: a listing that goes stale.
        pub stall_reply: HashSet<(String, String)>,
        /// Answer a conditional GET of this path with 304 and exactly this
        /// ETag header (`None`: no ETag), regardless of the validator sent.
        pub not_modified: BTreeMap<String, Option<String>>,
        /// Close a matching connection once, before sending response headers.
        pub disconnect_once: HashSet<(String, String)>,
        /// Send no ETag response headers (a server without strong validators).
        pub no_etags: bool,
        /// Answer the next N matching responses with a weak `W/…` ETag, then
        /// promote later ones to the regular strong validator (Apache `mod_dav`
        /// within and after the 1-second `mtime` window).
        pub weak_etag_responses: BTreeMap<(String, String), usize>,
        /// Apply a matching request once, then close without answering: the
        /// response to a write that did reach the server is lost.
        pub apply_then_disconnect_once: HashSet<(String, String)>,
        /// Answer a matching request this many times with headers announcing
        /// the full body, then only half of it before closing (a cut stream).
        pub truncate_body: BTreeMap<(String, String), usize>,
        pub edit_local: Option<(String, String, PathBuf, Vec<u8>)>,
        /// When set, every request must carry these Basic credentials, else 401.
        pub credentials: Option<(String, String)>,
        /// Raw status and body served instead of the simulated DAV state.
        pub canned: BTreeMap<(String, String), (u16, Vec<u8>)>,
        pub redirects: BTreeMap<(String, String), String>,
        /// Every request read, recorded before any stall (`requests` records
        /// a request only once it is answered).
        pub received: Vec<(String, String)>,
    }

    pub(crate) struct DavServer {
        pub url: String,
        pub state: Arc<Mutex<DavState>>,
        stop: Arc<AtomicBool>,
        address: std::net::SocketAddr,
        thread: Option<std::thread::JoinHandle<()>>,
    }

    impl DavServer {
        pub fn start() -> Self {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let address = listener.local_addr().unwrap();
            listener.set_nonblocking(true).unwrap();
            let state = Arc::new(Mutex::new(DavState::default()));
            state
                .lock()
                .unwrap()
                .collections
                .insert("/dav/base%20path".into());
            let shared = state.clone();
            let stop = Arc::new(AtomicBool::new(false));
            let stopped = stop.clone();
            let thread = std::thread::spawn(move || {
                let mut connections = Vec::new();
                while !stopped.load(Ordering::Relaxed) {
                    match listener.accept() {
                        Ok((mut stream, _)) => {
                            if stopped.load(Ordering::Relaxed) {
                                break;
                            }
                            // Accepted sockets inherit O_NONBLOCK on some platforms.
                            // Handle connections independently so speculative/idle
                            // connections cannot starve the request under test.
                            let shared = shared.clone();
                            let stopped = stopped.clone();
                            connections.push(std::thread::spawn(move || {
                                if stream.set_nonblocking(false).is_err()
                                    || stream.set_read_timeout(Some(Duration::from_secs(2))).is_err()
                                    || stream.set_write_timeout(Some(Duration::from_secs(2))).is_err()
                                { return; }
                                let Some(request) = read_request(&mut stream) else { return; };
                                if shared.lock().unwrap().disconnect_once.remove(&(request.method.clone(), request.path.clone())) {
                                    shared.lock().unwrap().received.push((request.method.clone(), request.path.clone()));
                                    return;
                                }
                                shared.lock().unwrap().received.push((request.method.clone(), request.path.clone()));
                                loop {
                                    if stopped.load(Ordering::Relaxed) { return; }
                                    let stalled = shared.lock().unwrap().stall.contains(&(request.method.clone(), request.path.clone()));
                                    if !stalled { break; }
                                    std::thread::sleep(Duration::from_millis(1));
                                }
                                let (code, body, etag) = respond(&mut shared.lock().unwrap(), &request);
                                if shared.lock().unwrap().apply_then_disconnect_once.remove(&(request.method.clone(), request.path.clone())) {
                                    return;
                                }
                                loop {
                                    if stopped.load(Ordering::Relaxed) { return; }
                                    let held = shared.lock().unwrap().stall_reply.contains(&(request.method.clone(), request.path.clone()));
                                    if !held { break; }
                                    std::thread::sleep(Duration::from_millis(1));
                                }
                                let location=shared.lock().unwrap().redirects.get(&(request.method.clone(),request.path.clone())).cloned();
                                let code=if location.is_some(){301}else{code};
                                let location_header=location.map(|v|format!("Location: {v}\r\n")).unwrap_or_default();
                                let etag = {
                                    let mut state = shared.lock().unwrap();
                                    if state.no_etags {
                                        None
                                    } else {
                                        let key = (request.method.clone(), request.path.clone());
                                        let weak = match state.weak_etag_responses.get_mut(&key) {
                                            Some(left) if *left > 0 => {
                                                *left -= 1;
                                                true
                                            }
                                            _ => false,
                                        };
                                        etag.map(|value| if weak { format!("W/{value}") } else { value })
                                    }
                                };
                                let etag_header = etag.map(|value| format!("ETag: {value}\r\n")).unwrap_or_default();
                                let truncate = {
                                    let mut state = shared.lock().unwrap();
                                    match state.truncate_body.get_mut(&(request.method.clone(), request.path.clone())) {
                                        Some(left) if *left > 0 => { *left -= 1; true }
                                        _ => false,
                                    }
                                };
                                if write!(stream, "HTTP/1.1 {code} Test\r\nContent-Length: {}\r\n{etag_header}{location_header}Connection: close\r\n\r\n", body.len()).is_ok() {
                                    let sent = if truncate { body.len() / 2 } else { body.len() };
                                    let _ = stream.write_all(&body[..sent]);
                                }
                            }));
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(1))
                        }
                        Err(error) => panic!("localhost DAV accept failed: {error}"),
                    }
                }
                for connection in connections {
                    let _ = connection.join();
                }
            });
            Self {
                url: format!("http://{address}/dav/base%20path"),
                state,
                stop,
                address,
                thread: Some(thread),
            }
        }
    }

    impl Drop for DavServer {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Relaxed);
            let _ = TcpStream::connect(self.address);
            if let Some(thread) = self.thread.take() {
                // Do not double-panic while unwinding a failed test assertion.
                let _ = thread.join();
            }
        }
    }

    fn read_request(stream: &mut TcpStream) -> Option<Request> {
        let mut bytes = Vec::new();
        let header_end = loop {
            let mut buffer = [0; 4096];
            let length = stream.read(&mut buffer).ok()?;
            if length == 0 {
                return None;
            }
            bytes.extend_from_slice(&buffer[..length]);
            if let Some(index) = bytes.windows(4).position(|window| window == b"\r\n\r\n") {
                break index + 4;
            }
        };
        let head = std::str::from_utf8(&bytes[..header_end]).ok()?;
        let mut lines = head.lines();
        let mut first = lines.next()?.split_whitespace();
        let method = first.next()?.to_string();
        let path = first.next()?.to_string();
        let headers: BTreeMap<String, String> = lines
            .filter_map(|line| line.split_once(':'))
            .map(|(key, value)| (key.to_ascii_lowercase(), value.trim().to_string()))
            .collect();
        let length = headers
            .get("content-length")
            .map(|value| value.parse::<usize>())
            .transpose()
            .ok()?
            .unwrap_or(0);
        while bytes.len() < header_end + length {
            let mut buffer = [0; 4096];
            let count = stream.read(&mut buffer).ok()?;
            if count == 0 {
                return None;
            }
            bytes.extend_from_slice(&buffer[..count]);
        }
        Some(Request {
            method,
            path,
            headers,
            body: bytes[header_end..header_end + length].to_vec(),
        })
    }

    fn etag(bytes: &[u8]) -> String {
        format!("\"{}\"", blake3::hash(bytes).to_hex())
    }

    fn respond(state: &mut DavState, request: &Request) -> (u16, Vec<u8>, Option<String>) {
        state.requests.push(request.clone());
        if let Some((method, path, _, _)) = &state.edit_local {
            if method == &request.method && path == &request.path {
                let (_, _, local, bytes) = state.edit_local.take().unwrap();
                std::fs::write(local, bytes).unwrap();
            }
        }
        if let Some((username, password)) = &state.credentials {
            use base64::Engine;
            let expected = format!(
                "Basic {}",
                base64::engine::general_purpose::STANDARD.encode(format!("{username}:{password}"))
            );
            if request.headers.get("authorization") != Some(&expected) {
                return (401, Vec::new(), None);
            }
        }
        let key = (request.method.clone(), request.path.clone());
        if let Some((code, body)) = state.canned.get(&key) {
            return (*code, body.clone(), None);
        }
        if state.fail.contains(&key) {
            return (500, Vec::new(), None);
        }
        if let Some(remaining) = state.fail_after.get_mut(&key) {
            if *remaining == 0 {
                return (500, Vec::new(), None);
            }
            *remaining -= 1;
        }
        let path = request.path.trim_end_matches('/');
        match request.method.as_str() {
            "MKCOL" => {
                if state.collections.contains(path) || state.files.contains_key(path) {
                    return (405, Vec::new(), None);
                }
                let parent = path.rsplit_once('/').unwrap().0;
                if !state.collections.contains(parent) {
                    return (409, Vec::new(), None);
                }
                state.collections.insert(path.to_string());
                (201, Vec::new(), None)
            }
            "PUT" => {
                if request.headers.get("if-none-match").map(String::as_str) == Some("*")
                    && state.files.contains_key(path)
                {
                    return (412, Vec::new(), None);
                }
                if let Some(expected) = request.headers.get("if-match") {
                    if state.files.get(path).map(|bytes| etag(bytes)).as_ref() != Some(expected) {
                        return (412, Vec::new(), None);
                    }
                }
                if !state.collections.contains(path.rsplit_once('/').unwrap().0) {
                    return (409, Vec::new(), None);
                }
                state.files.insert(path.to_string(), request.body.clone());
                (201, Vec::new(), Some(etag(&request.body)))
            }
            "GET" => match state.files.get(path) {
                Some(_)
                    if request.headers.contains_key("if-none-match")
                        && state.not_modified.contains_key(path) =>
                {
                    (304, Vec::new(), state.not_modified[path].clone())
                }
                Some(bytes) if request.headers.get("if-none-match") == Some(&etag(bytes)) => {
                    (304, Vec::new(), Some(etag(bytes)))
                }
                Some(bytes) => (200, bytes.clone(), Some(etag(bytes))),
                None => (404, Vec::new(), None),
            },
            "DELETE" => {
                if let Some(expected) = request.headers.get("if-match") {
                    match state.files.get(path) {
                        None => return (404, Vec::new(), None),
                        Some(bytes) if &etag(bytes) != expected => return (412, Vec::new(), None),
                        Some(_) => {}
                    }
                }
                let subtree = format!("{path}/");
                state
                    .files
                    .retain(|file, _| file != path && !file.starts_with(&subtree));
                state
                    .collections
                    .retain(|collection| collection != path && !collection.starts_with(&subtree));
                (204, Vec::new(), None)
            }
            "PROPFIND" => {
                if !state.collections.contains(path) && !state.files.contains_key(path) {
                    return (404, Vec::new(), None);
                }
                let propfind_weak = !state.no_etags
                    && match state.weak_etag_responses.get_mut(&key) {
                        Some(left) if *left > 0 => {
                            *left -= 1;
                            true
                        }
                        _ => false,
                    };
                let prefix = format!("{path}/");
                let mut xml = String::from("<x:multistatus xmlns:x=\"DAV:\">");
                let mut entry = |href: &str, collection: bool, etag: Option<String>| {
                    let href = quick_xml::escape::escape(href);
                    let etag = etag
                        .map(|value| {
                            format!(
                                "<x:getetag>{}</x:getetag>",
                                quick_xml::escape::escape(&value)
                            )
                        })
                        .unwrap_or_default();
                    xml.push_str(&format!("<x:response><x:href>{href}</x:href><x:propstat><x:prop>{etag}<x:resourcetype>{}</x:resourcetype></x:prop><x:status>HTTP/1.1 200 OK</x:status></x:propstat></x:response>", if collection { "<x:collection/>" } else { "" }));
                };
                if let Some(bytes) = state.files.get(path) {
                    let file_etag = (!state.no_etags).then(|| {
                        let raw = etag(bytes);
                        if propfind_weak {
                            format!("W/{raw}")
                        } else {
                            raw
                        }
                    });
                    entry(path, false, file_etag);
                } else {
                    entry(&prefix, true, None);
                }
                if request.headers.get("depth").map(String::as_str) != Some("0") {
                    for directory in &state.collections {
                        if directory
                            .strip_prefix(&prefix)
                            .is_some_and(|child| !child.is_empty() && !child.contains('/'))
                        {
                            entry(&format!("{directory}/"), true, None);
                        }
                    }
                    for (file, bytes) in &state.files {
                        if file
                            .strip_prefix(&prefix)
                            .is_some_and(|child| !child.contains('/'))
                        {
                            let file_etag = (!state.no_etags).then(|| etag(bytes));
                            entry(file, false, file_etag);
                        }
                    }
                }
                xml.push_str("</x:multistatus>");
                (207, xml.into_bytes(), None)
            }
            _ => (405, Vec::new(), None),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::test_server::DavServer;
    use super::*;

    #[tokio::test]
    async fn propfind_retries_one_disconnected_read_but_not_http_errors() {
        let server = DavServer::start();
        let auth = WebDavAuth {
            username: "test".into(),
            password: "test".into(),
        };
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let path = "/dav/base%20path".to_owned();
        server
            .state
            .lock()
            .unwrap()
            .disconnect_once
            .insert(("PROPFIND".into(), path.clone()));
        list_remote(&client, &server.url, "", &auth).await.unwrap();
        assert_eq!(server.state.lock().unwrap().received.len(), 2);
        server
            .state
            .lock()
            .unwrap()
            .canned
            .insert(("PROPFIND".into(), path), (503, Vec::new()));
        assert!(list_remote(&client, &server.url, "", &auth).await.is_err());
        assert_eq!(server.state.lock().unwrap().received.len(), 3);
    }

    /// Every pooled connection dead at once (wake from sleep, network
    /// change): a request on a reused socket is dropped unanswered. Taking
    /// the next pooled socket for the retry failed the same way, which
    /// surfaced as "connection closed before message completed".
    #[tokio::test]
    async fn retry_opens_a_new_connection_when_every_pooled_one_is_dead() {
        use std::io::{Read as _, Write as _};
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/file", listener.local_addr().unwrap());
        let served = Arc::new(AtomicUsize::new(0));
        let counter = served.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { return };
                let counter = counter.clone();
                std::thread::spawn(move || {
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
                    let mut first = true;
                    loop {
                        let mut request = Vec::new();
                        let mut byte = [0u8; 1];
                        while !request.ends_with(b"\r\n\r\n") {
                            match stream.read(&mut byte) {
                                Ok(1) => request.push(byte[0]),
                                _ => return,
                            }
                        }
                        if !first {
                            return; // a reused socket: closed, never answered
                        }
                        first = false;
                        // Overlap concurrent requests so each opens a socket.
                        std::thread::sleep(Duration::from_millis(100));
                        counter.fetch_add(1, Ordering::SeqCst);
                        let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok");
                    }
                });
            }
        });
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let get = || send_idempotent(client.get(&url), "GET");
        let warm = futures_util::future::join_all((0..3).map(|_| get())).await;
        assert!(warm
            .iter()
            .all(|r| r.as_ref().is_ok_and(|r| r.status() == 200)));
        let response = get()
            .await
            .expect("retry must not reuse a dead pooled socket");
        assert_eq!(response.status(), 200);
        assert_eq!(served.load(Ordering::SeqCst), 4);
    }

    /// A server that reads each request and answers it only after
    /// `stall_first` requests have been left unanswered (they time out).
    fn stalling_server(
        stall_first: usize,
    ) -> (String, std::sync::Arc<std::sync::atomic::AtomicUsize>) {
        use std::io::{Read as _, Write as _};
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::sync::Arc;
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/dav/", listener.local_addr().unwrap());
        let seen = Arc::new(AtomicUsize::new(0));
        let counter = seen.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { return };
                let counter = counter.clone();
                std::thread::spawn(move || {
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                    let mut request = Vec::new();
                    let mut byte = [0u8; 1];
                    while !request.ends_with(b"\r\n\r\n") {
                        match stream.read(&mut byte) {
                            Ok(1) => request.push(byte[0]),
                            _ => return,
                        }
                    }
                    if counter.fetch_add(1, Ordering::SeqCst) < stall_first {
                        // Hold the socket open, unanswered, past the timeout.
                        std::thread::sleep(REQUEST_TIMEOUT * 3);
                        return;
                    }
                    let body = r#"<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>"#;
                    let _ = stream.write_all(
                        format!(
                            "HTTP/1.1 207 Multi-Status\r\nContent-Length: {}\r\n\r\n{body}",
                            body.len()
                        )
                        .as_bytes(),
                    );
                });
            }
        });
        (url, seen)
    }

    /// TeraCloud occasionally stalls one listing under load; that single
    /// stall used to fail the whole discovery ("operation timed out").
    #[tokio::test]
    async fn propfind_repeats_one_stalled_listing_but_not_two() {
        use std::sync::atomic::Ordering;
        let auth = WebDavAuth {
            username: "test".into(),
            password: "test".into(),
        };
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let (url, seen) = stalling_server(1);
        let response = propfind(&client, Url::parse(&url).unwrap(), &auth, "1", "")
            .await
            .expect("one stalled PROPFIND is repeated");
        assert_eq!(response.status().as_u16(), 207);
        assert_eq!(seen.load(Ordering::SeqCst), 2);

        let (url, seen) = stalling_server(2);
        let error = propfind(&client, Url::parse(&url).unwrap(), &auth, "1", "")
            .await
            .expect_err("a server that stalls twice is given up on");
        assert!(error.to_string().contains("timed out"), "{error}");
        assert_eq!(seen.load(Ordering::SeqCst), 2);
    }

    /// Writes and plain reads keep the old rule: a timeout is not replayed.
    #[tokio::test]
    async fn get_does_not_repeat_a_timed_out_request() {
        use std::sync::atomic::Ordering;
        let client = Client::builder().build().unwrap();
        let (url, seen) = stalling_server(1);
        let request = client.get(&url).timeout(REQUEST_TIMEOUT);
        assert!(send_idempotent(request, "GET").await.is_err());
        assert_eq!(seen.load(Ordering::SeqCst), 1);
    }

    fn get_fixture() -> (DavServer, Client, WebDavAuth, String) {
        let server = DavServer::start();
        let client = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let auth = WebDavAuth {
            username: "test".into(),
            password: "test".into(),
        };
        let path = remote_url(&server.url, "章节.md")
            .unwrap()
            .path()
            .to_owned();
        server
            .state
            .lock()
            .unwrap()
            .files
            .insert(path.clone(), "正文".as_bytes().to_vec());
        (server, client, auth, path)
    }

    fn test_etag(bytes: &[u8]) -> String {
        format!("\"{}\"", blake3::hash(bytes).to_hex())
    }

    #[tokio::test]
    async fn get_retries_one_disconnected_send_but_not_http_errors() {
        let (server, client, auth, path) = get_fixture();
        // E.g. Android resumed the app after its pooled socket was closed.
        server
            .state
            .lock()
            .unwrap()
            .disconnect_once
            .insert(("GET".into(), path.clone()));
        let file = get_file(&client, &server.url, "章节.md", &auth)
            .await
            .unwrap();
        assert_eq!(file.bytes, "正文".as_bytes());
        assert_eq!(file.etag, Some(test_etag("正文".as_bytes())));
        let gets = |server: &DavServer| {
            server
                .state
                .lock()
                .unwrap()
                .received
                .iter()
                .filter(|(method, p)| method == "GET" && *p == path)
                .count()
        };
        assert_eq!(gets(&server), 2, "exactly one retry of the failed send");
        // An HTTP error response is an answer, never retried.
        server
            .state
            .lock()
            .unwrap()
            .canned
            .insert(("GET".into(), path.clone()), (503, Vec::new()));
        assert!(get_file(&client, &server.url, "章节.md", &auth)
            .await
            .is_err());
        assert_eq!(gets(&server), 3);
    }

    /// [regression] A folder cached as existing but removed remotely: the PUT
    /// into it fails with 409 once, and the next ensure recreates the folder
    /// instead of trusting the cache for the rest of its lifetime.
    #[tokio::test]
    async fn missing_parent_conflict_forgets_cached_folders() {
        let (server, client, auth, _) = get_fixture();
        ensure_collections_cached(&client, &server.url, "第一卷", &auth)
            .await
            .unwrap();
        let folder = remote_url(&server.url, "第一卷").unwrap().path().to_owned();
        let mkcols = |server: &DavServer| {
            server
                .state
                .lock()
                .unwrap()
                .received
                .iter()
                .filter(|(method, p)| method == "MKCOL" && *p == folder)
                .count()
        };
        assert_eq!(mkcols(&server), 1);
        server.state.lock().unwrap().collections.remove(&folder);
        let put = || {
            put_bytes(
                &client,
                &server.url,
                "第一卷/章节.md",
                "正文".as_bytes().to_vec(),
                &auth,
                PutCondition::Absent,
            )
        };
        assert!(put().await.is_err());
        ensure_collections_cached(&client, &server.url, "第一卷", &auth)
            .await
            .unwrap();
        assert_eq!(mkcols(&server), 2, "recreated, not served from the cache");
        put().await.unwrap();
    }

    /// [regression] The first conditional PUT was stored but its response was
    /// lost; the retry then fails its precondition. That is our own write,
    /// not a conflict.
    #[tokio::test]
    async fn retried_conditional_put_recognises_its_own_applied_first_attempt() {
        let (server, client, auth, path) = get_fixture();
        let etag = test_etag("正文".as_bytes());
        server
            .state
            .lock()
            .unwrap()
            .apply_then_disconnect_once
            .insert(("PUT".into(), path.clone()));
        let stored = put_bytes(
            &client,
            &server.url,
            "章节.md",
            "新正文".as_bytes().to_vec(),
            &auth,
            PutCondition::Matches(&etag),
        )
        .await
        .unwrap();
        assert_eq!(stored, Some(test_etag("新正文".as_bytes())));
        assert_eq!(
            server.state.lock().unwrap().files[&path],
            "新正文".as_bytes()
        );
        // A genuine precondition failure (someone else's version) stays an error.
        server
            .state
            .lock()
            .unwrap()
            .apply_then_disconnect_once
            .insert(("PUT".into(), path.clone()));
        server
            .state
            .lock()
            .unwrap()
            .files
            .insert(path.clone(), "别人的版本".as_bytes().to_vec());
        assert!(put_bytes(
            &client,
            &server.url,
            "章节.md",
            "我的版本".as_bytes().to_vec(),
            &auth,
            PutCondition::Matches(&test_etag("新正文".as_bytes())),
        )
        .await
        .is_err());
        assert_eq!(
            server.state.lock().unwrap().files[&path],
            "别人的版本".as_bytes()
        );
    }

    #[tokio::test]
    async fn mutations_retry_one_send_on_a_connection_the_server_closed() {
        let (server, client, auth, path) = get_fixture();
        let count = |server: &DavServer, method: &str, p: &str| {
            server
                .state
                .lock()
                .unwrap()
                .received
                .iter()
                .filter(|(m, q)| m == method && q == p)
                .count()
        };
        let drop_once = |server: &DavServer, method: &str, p: &str| {
            server
                .state
                .lock()
                .unwrap()
                .disconnect_once
                .insert((method.into(), p.into()));
        };
        drop_once(&server, "PUT", &path);
        put_bytes(
            &client,
            &server.url,
            "章节.md",
            "新正文".as_bytes().to_vec(),
            &auth,
            PutCondition::Unconditional,
        )
        .await
        .unwrap();
        assert_eq!(count(&server, "PUT", &path), 2);
        assert_eq!(
            server.state.lock().unwrap().files.get(&path).unwrap(),
            "新正文".as_bytes()
        );

        let folder = remote_url(&server.url, "卷一").unwrap().path().to_owned();
        drop_once(&server, "MKCOL", &folder);
        create_collection(&client, &server.url, "卷一", &auth)
            .await
            .unwrap();
        assert_eq!(count(&server, "MKCOL", &folder), 2);

        drop_once(&server, "DELETE", &path);
        delete_remote(&client, &server.url, "章节.md", &auth)
            .await
            .unwrap();
        assert_eq!(count(&server, "DELETE", &path), 2);
        assert!(!server.state.lock().unwrap().files.contains_key(&path));

        // The conditional delete retries the same If-Match request.
        server
            .state
            .lock()
            .unwrap()
            .files
            .insert(path.clone(), b"x".to_vec());
        let etag = test_etag(b"x");
        drop_once(&server, "DELETE", &path);
        delete_file_if_match(&client, &server.url, "章节.md", &auth, &etag)
            .await
            .unwrap();
        assert_eq!(count(&server, "DELETE", &path), 4);
    }

    #[tokio::test]
    async fn not_modified_is_trusted_only_with_the_same_strong_etag() {
        let (server, client, auth, path) = get_fixture();
        let known = test_etag("正文".as_bytes());
        let fetch = |etag: Option<String>| {
            let (client, auth, url) = (client.clone(), auth.clone(), server.url.clone());
            async move {
                get_file_changed(
                    &client,
                    &url,
                    "章节.md",
                    &auth,
                    MAX_FILE_BYTES,
                    etag.as_deref(),
                )
                .await
                .unwrap()
            }
        };
        let requests = |server: &DavServer| {
            server
                .state
                .lock()
                .unwrap()
                .requests
                .iter()
                .filter(|r| r.method == "GET" && r.path == path)
                .map(|r| r.headers.get("if-none-match").cloned())
                .collect::<Vec<_>>()
        };
        // Same strong validator: one request, no body.
        assert!(matches!(
            fetch(Some(known.clone())).await,
            ConditionalFile::Unchanged
        ));
        assert_eq!(requests(&server), vec![Some(known.clone())]);
        // 304 without any ETag, with a weak one, or with a different strong
        // one cannot prove the bytes: download them unconditionally.
        for answer in [None, Some(format!("W/{known}")), Some(test_etag(b"other"))] {
            server
                .state
                .lock()
                .unwrap()
                .not_modified
                .insert(path.clone(), answer.clone());
            let before = requests(&server).len();
            match fetch(Some(known.clone())).await {
                ConditionalFile::Present(file) => {
                    assert_eq!(file.bytes, "正文".as_bytes(), "{answer:?}");
                    assert_eq!(file.etag, Some(known.clone()));
                }
                _ => panic!("unsafe 304 {answer:?} was trusted"),
            }
            let after = requests(&server);
            assert_eq!(
                &after[before..],
                &[Some(known.clone()), None][..],
                "{answer:?}"
            );
        }
        // Without a known validator nothing can be "unchanged".
        server.state.lock().unwrap().not_modified.clear();
        assert!(matches!(fetch(None).await, ConditionalFile::Present(_)));
    }

    #[test]
    fn application_directory_validation_preserves_logical_names() {
        assert_eq!(
            normalize_remote_directory("  作品/小说 Archive  ").unwrap(),
            "作品/小说 Archive"
        );
        assert_eq!(normalize_remote_directory(" ").unwrap(), "");
        assert_eq!(
            normalize_remote_directory(&"a".repeat(512)).unwrap().len(),
            512
        );
        for invalid in [
            "/Novelist",
            "Novelist/",
            "a//b",
            ".",
            "..",
            "a/../b",
            "a\\b",
            "%2e%2e",
            "a%2Fb",
            "a?b",
            "a#b",
            "https://example.com",
            "a\u{7f}b",
            &"作".repeat(171),
        ] {
            assert!(normalize_remote_directory(invalid).is_err(), "{invalid:?}");
        }
    }

    #[tokio::test]
    async fn nested_application_collections_are_created_idempotently_and_reject_files() {
        let server = DavServer::start();
        let client = Client::new();
        let auth = WebDavAuth {
            username: "writer".into(),
            password: "password".into(),
        };
        for _ in 0..2 {
            ensure_collections(&client, &server.url, "作品/小说 Archive", &auth)
                .await
                .unwrap();
        }
        let endpoint = application_url(&server.url, "作品/小说 Archive").unwrap();
        assert!(test_connection(&client, &endpoint, &auth).await.unwrap());
        put_bytes(
            &client,
            &endpoint,
            "chapter.md",
            b"content".to_vec(),
            &auth,
            PutCondition::Absent,
        )
        .await
        .unwrap();
        assert!(create_collection(&client, &endpoint, "chapter.md", &auth)
            .await
            .is_err());
        let blocked = remote_url(&endpoint, "blocked").unwrap().path().to_owned();
        server
            .state
            .lock()
            .unwrap()
            .canned
            .insert(("MKCOL".into(), blocked), (403, Vec::new()));
        assert!(create_collection(&client, &endpoint, "blocked", &auth)
            .await
            .is_err());
    }

    #[tokio::test]
    async fn every_method_encodes_nested_cjk_reserved_characters_once() {
        let server = DavServer::start();
        let client = Client::new();
        let auth = WebDavAuth {
            username: "test".into(),
            password: "not-a-credential".into(),
        };
        let directory = "小说 #?%";
        let filename = "第一章#?%2F&.md";
        let logical = format!("{directory}/{filename}");
        create_collection(&client, &server.url, directory, &auth)
            .await
            .unwrap();
        put_bytes(
            &client,
            &server.url,
            &logical,
            b"chapter".to_vec(),
            &auth,
            PutCondition::Absent,
        )
        .await
        .unwrap();
        assert_eq!(
            get_file(&client, &server.url, &logical, &auth)
                .await
                .unwrap()
                .bytes,
            b"chapter"
        );
        let entries = list_remote(&client, &server.url, directory, &auth)
            .await
            .unwrap();
        let collection = remote_url(&server.url, directory).unwrap();
        assert_eq!(
            relative_href(
                &collection,
                &entries
                    .iter()
                    .find(|entry| !entry.is_collection)
                    .unwrap()
                    .href
            )
            .unwrap(),
            filename
        );
        delete_remote(&client, &server.url, &logical, &auth)
            .await
            .unwrap();
        assert!(test_connection(&client, &server.url, &auth).await.unwrap());
        let expected_directory = "/dav/base%20path/%E5%B0%8F%E8%AF%B4%20%23%3F%25";
        let expected_file =
            format!("{expected_directory}/%E7%AC%AC%E4%B8%80%E7%AB%A0%23%3F%252F&.md");
        let state = server.state.lock().unwrap();
        for method in ["PUT", "GET", "DELETE"] {
            assert!(state
                .requests
                .iter()
                .any(|request| request.method == method && request.path == expected_file));
        }
        for method in ["MKCOL", "PROPFIND"] {
            assert!(state
                .requests
                .iter()
                .any(|request| request.method == method && request.path == expected_directory));
        }
        assert!(!state.files.contains_key(&expected_file));
        assert_ne!(
            remote_url(&server.url, "a#b.md").unwrap(),
            remote_url(&server.url, "a%23b.md").unwrap()
        );
    }

    #[test]
    fn rejects_ambiguous_config_and_escaping_hrefs() {
        for base in [
            "https://example.com/dav#fragment",
            "https://example.com/dav?query",
            "https://user:secret@example.com/dav",
            "https://example.com/dav/../other",
            "https://example.com/dav/%2e%2e/other",
            "https://example.com/dav/%2Fother",
        ] {
            let error = remote_url(base, "chapter.md").unwrap_err().to_string();
            assert!(!error.contains("secret"));
        }
        let collection = remote_url("https://example.com/dav/base%20path", "小说").unwrap();
        for href in [
            "../escape.md",
            "%2e%2e/escape.md",
            "%2Fescape.md",
            "sub%5cescape.md",
            "%FF.md",
            "/different/chapter.md",
            "chapter.md#fragment",
        ] {
            assert!(relative_href(&collection, href).is_err(), "{href}");
        }
        assert_eq!(relative_href(&collection, "%252F.md").unwrap(), "%2F.md");
    }

    #[test]
    fn invalid_listing_is_not_an_empty_remote_directory() {
        assert!(parse_propfind_response("<html>login</html>").is_err());
        assert!(parse_propfind_response("<d:multistatus xmlns:d=\"DAV:\"><d:response>").is_err());
        assert!(parse_propfind_response("<multistatus><response><href>/file.md</href><status>HTTP/1.1 403 Forbidden</status></response></multistatus>").is_err());
    }

    #[tokio::test]
    async fn listing_cut_off_mid_body_is_reread_then_reports_the_cause() {
        let server = DavServer::start();
        let client = Client::new();
        let auth = WebDavAuth {
            username: "test".into(),
            password: "not-a-credential".into(),
        };
        let path = "/dav/base%20path/plain".to_owned();
        {
            let mut state = server.state.lock().unwrap();
            state.collections.insert(path.clone());
            state
                .files
                .insert(format!("{path}/chapter.md"), b"text".to_vec());
        }
        let key = ("PROPFIND".to_owned(), path.clone());
        // Two cut streams are absorbed by the bounded re-read.
        server
            .state
            .lock()
            .unwrap()
            .truncate_body
            .insert(key.clone(), 2);
        let entries = list_remote(&client, &server.url, "plain", &auth)
            .await
            .unwrap();
        assert!(entries
            .iter()
            .any(|entry| entry.href.ends_with("chapter.md")));
        // A stream that keeps failing is reported with its underlying cause,
        // not only reqwest's "error decoding response body".
        server
            .state
            .lock()
            .unwrap()
            .truncate_body
            .insert(key.clone(), 10);
        let error = list_remote(&client, &server.url, "plain", &auth)
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains("PROPFIND body failed"), "{error}");
        assert!(!error.ends_with("error decoding response body"), "{error}");
        let attempts = server
            .state
            .lock()
            .unwrap()
            .received
            .iter()
            .filter(|(method, request)| method == "PROPFIND" && *request == path)
            .count();
        assert_eq!(attempts, 3 + 3);
    }

    #[tokio::test]
    async fn connection_test_rejects_pages_invalid_xml_and_non_collections() {
        let server = DavServer::start();
        let client = Client::new();
        let auth = WebDavAuth {
            username: "test".into(),
            password: "not-a-credential".into(),
        };
        let key = ("PROPFIND".into(), "/dav/base%20path".into());
        for (code, body) in [
            (200, "<html>Login</html>"),
            (204, ""),
            (401, ""),
            (403, ""),
            (404, ""),
            (207, "<html>Login</html>"),
            (207, "<d:multistatus xmlns:d=\"DAV:\"><d:response>"),
            (207, "<d:multistatus xmlns:d=\"DAV:\"><d:response><d:href>/file.md</d:href><d:propstat><d:prop><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>"),
            (207, "<d:multistatus xmlns:d=\"DAV:\"/>"),
        ] {
            server.state.lock().unwrap().canned.insert(key.clone(), (code, body.as_bytes().to_vec()));
            assert!(!matches!(test_connection(&client, &server.url, &auth).await, Ok(true)), "HTTP {code}: {body}");
        }
        server.state.lock().unwrap().canned.remove(&key);
        assert!(test_connection(&client, &server.url, &auth).await.unwrap());
    }

    #[tokio::test]
    async fn connection_test_bounds_a_stalled_response_even_with_default_client() {
        let server = DavServer::start();
        server
            .state
            .lock()
            .unwrap()
            .stall
            .insert(("PROPFIND".into(), "/dav/base%20path".into()));
        let client = Client::new();
        let auth = WebDavAuth {
            username: "test".into(),
            password: "not-a-credential".into(),
        };
        let result = tokio::time::timeout(
            REQUEST_TIMEOUT * 3,
            test_connection(&client, &server.url, &auth),
        )
        .await
        .expect("WebDAV request deadline must precede watchdog");
        assert!(result.is_err());
        server.state.lock().unwrap().stall.clear();
        assert!(test_connection(&client, &server.url, &auth).await.unwrap());
    }
    #[tokio::test]
    async fn collection_slash_redirect_is_confined_and_cached() {
        let server = test_server::DavServer::start();
        let client = crate::services::sync::webdav_client().unwrap();
        let auth = WebDavAuth {
            username: "writer".into(),
            password: "secret".into(),
        };
        let bare = remote_url(&server.url, "").unwrap();
        server.state.lock().unwrap().redirects.insert(
            ("PROPFIND".into(), bare.path().into()),
            format!("{}/", bare.as_str()),
        );
        assert!(test_connection(&client, &server.url, &auth).await.unwrap());
        let before = server.state.lock().unwrap().requests.len();
        assert!(test_connection(&client, &server.url, &auth).await.unwrap());
        assert_eq!(server.state.lock().unwrap().requests.len() - before, 1);
        let other = remote_url(&server.url, "other").unwrap();
        server.state.lock().unwrap().redirects.insert(
            ("PROPFIND".into(), other.path().into()),
            "https://untrusted.invalid/steal/".into(),
        );
        let before = server.state.lock().unwrap().requests.len();
        assert!(list_remote(&client, &server.url, "other", &auth)
            .await
            .is_err());
        assert_eq!(server.state.lock().unwrap().requests.len() - before, 1);
    }

    #[test]
    fn propfind_multi_propstat_404_preserves_valid_etag_and_skips_404_response() {
        let xml = r#"<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>/dav/base%20path/</d:href>
    <d:propstat>
      <d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/base%20path/chapter.md</d:href>
    <d:propstat>
      <d:prop><d:getetag>"strong-123"</d:getetag><d:resourcetype/></d:prop>
      <d:status>HTTP/1.1 200 OK</d:status>
    </d:propstat>
    <d:propstat>
      <d:prop><d:getlastmodified/><d:getetag/></d:prop>
      <d:status>HTTP/1.1 404 Not Found</d:status>
    </d:propstat>
  </d:response>
  <d:response>
    <d:href>/dav/base%20path/ghost.md</d:href>
    <d:propstat>
      <d:prop><d:getetag>"dead"</d:getetag></d:prop>
      <d:status>HTTP/1.1 404 Not Found</d:status>
    </d:propstat>
  </d:response>
</d:multistatus>"#;
        let parsed = parse_propfind_entries(xml).unwrap();
        assert_eq!(parsed.len(), 2);
        let chapter = parsed
            .iter()
            .find(|p| p.entry.href.ends_with("chapter.md"))
            .unwrap();
        assert_eq!(chapter.entry.etag.as_deref(), Some("\"strong-123\""));
        assert!(!parsed.iter().any(|p| p.entry.href.ends_with("ghost.md")));
    }

    #[tokio::test]
    async fn put_without_etag_header_probes_strong_etag_via_propfind() {
        let server = DavServer::start();
        let client = Client::new();
        let auth = WebDavAuth {
            username: "writer".into(),
            password: "secret".into(),
        };
        let remote = "note.md";
        let path = remote_url(&server.url, remote).unwrap().path().to_string();
        // Server omits ETag header on 201 PUT, then exposes strong ETag via Depth:0 PROPFIND.
        server
            .state
            .lock()
            .unwrap()
            .canned
            .insert(("PUT".into(), path.clone()), (201, Vec::new()));
        ensure_collections(&client, &server.url, "", &auth)
            .await
            .unwrap();
        server
            .state
            .lock()
            .unwrap()
            .files
            .insert(path.clone(), b"hello".to_vec());
        let etag = put_bytes(
            &client,
            &server.url,
            remote,
            b"hello".to_vec(),
            &auth,
            PutCondition::Unconditional,
        )
        .await
        .unwrap();
        assert!(etag.is_some());
        let propfinds = server
            .state
            .lock()
            .unwrap()
            .requests
            .iter()
            .filter(|r| r.method == "PROPFIND" && r.path == path)
            .count();
        assert_eq!(propfinds, 1);
    }

    #[tokio::test]
    async fn forget_collections_clears_nested_project_subpaths() {
        let server = DavServer::start();
        let client = Client::new();
        let auth = WebDavAuth {
            username: "writer".into(),
            password: "secret".into(),
        };
        ensure_collections_cached(&client, &server.url, "Novelist", &auth)
            .await
            .unwrap();
        ensure_collections(&client, &server.url, "Novelist/sub/chapter", &auth)
            .await
            .unwrap();
        let before = server
            .state
            .lock()
            .unwrap()
            .requests
            .iter()
            .filter(|r| r.method == "MKCOL")
            .count();
        let app_root = application_url(&server.url, "Novelist").unwrap();
        forget_collections(&app_root, &auth.username);
        // Simulate server losing only nested subcollection under app_root.
        let sub_path = remote_url(&app_root, "sub").unwrap().path().to_string();
        server
            .state
            .lock()
            .unwrap()
            .collections
            .retain(|c| !c.starts_with(&sub_path));
        ensure_collections(&client, &app_root, "sub/chapter", &auth)
            .await
            .unwrap();
        let after = server
            .state
            .lock()
            .unwrap()
            .requests
            .iter()
            .filter(|r| r.method == "MKCOL")
            .count();
        assert!(after > before);
    }
}
