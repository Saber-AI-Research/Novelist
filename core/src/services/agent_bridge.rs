//! Live bridge between `novelist mcp` and the running GUI (MCP phase 2).
//!
//! Off by default. When the author turns on "Allow agents to use the editor",
//! the GUI listens on a local IPC endpoint — a Unix domain socket in an
//! owner-only folder, or a per-user named pipe on Windows. It is not a
//! network listener and has no port. `novelist mcp` finds it through an
//! owner-only discovery file holding the endpoint and a token that is
//! regenerated every time the listener starts.
//!
//! Wire format: newline-delimited JSON. The client opens with
//! `{"type":"hello","v":1,"token":…,"client":…}`; the server answers
//! `{"type":"welcome","v":1}` or `{"type":"error","code":"unauthorized"}`
//! and closes. Then `{"id","method","params"}` requests get
//! `{"id","result"}` or `{"id","error":{"code","message"}}` replies, one at
//! a time per connection. When the author clicks "Disconnect", each client
//! gets `{"type":"bye","reason":"disconnected"}` before the connection
//! closes; `novelist mcp` then stays off the bridge for the rest of its run.
//!
//! Editor work happens in the webview: the bridge forwards each request to
//! one window as an `agent-bridge-request` event and waits for the
//! `agent_bridge_respond` command. Scope and path checks stay in the MCP
//! process; the bridge only adds canonical paths so it can match them.
//! Design: `docs/design-docs/mcp-agent-interface.md` §5.

use crate::commands::agent_bridge::{AgentBridgeRequest, AgentBridgeStatus};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};
use tokio::sync::{oneshot, Notify};

pub const PROTOCOL_VERSION: u32 = 1;
pub const SETTINGS_FILE: &str = "agent-settings.json";
pub const BRIDGE_DIR: &str = "agent-bridge";
pub const DISCOVERY_FILE: &str = "bridge.json";
/// One request or reply line; a whole document plus JSON escaping fits.
pub const MAX_LINE: usize = 24 * 1024 * 1024;
const HELLO_TIMEOUT: Duration = Duration::from_secs(3);
const STATE_TIMEOUT: Duration = Duration::from_secs(2);
const EDIT_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_CLIENT_NAME: usize = 64;

// ---------------------------------------------------------------------------
// Device-local settings and discovery

/// `<novelist_home>/agent-settings.json`. Device-local: configuration sync
/// only carries `preferences/`, `shortcuts/`, `ai/` and `webdav/` fields, so
/// this file never leaves the machine.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct AgentSettings {
    #[serde(default)]
    pub bridge_enabled: bool,
}

pub fn load_settings(home: &Path) -> AgentSettings {
    std::fs::read(home.join(SETTINGS_FILE))
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

pub fn save_settings(home: &Path, settings: &AgentSettings) -> std::io::Result<()> {
    std::fs::create_dir_all(home)?;
    let bytes = serde_json::to_vec_pretty(settings).map_err(std::io::Error::other)?;
    write_private_atomic(&home.join(SETTINGS_FILE), &bytes)
}

/// `<novelist_home>/agent-bridge/bridge.json`, written only while listening.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Discovery {
    pub v: u32,
    pub pid: u32,
    pub endpoint: String,
    pub token: String,
}

pub fn discovery_path(home: &Path) -> PathBuf {
    home.join(BRIDGE_DIR).join(DISCOVERY_FILE)
}

pub fn read_discovery(home: &Path) -> Option<Discovery> {
    let bytes = std::fs::read(discovery_path(home)).ok()?;
    let discovery: Discovery = serde_json::from_slice(&bytes).ok()?;
    (discovery.v == PROTOCOL_VERSION && !discovery.token.is_empty()).then_some(discovery)
}

fn create_private_dir(dir: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        if !dir.exists() {
            std::fs::DirBuilder::new()
                .recursive(true)
                .mode(0o700)
                .create(dir)?;
        }
        let meta = std::fs::symlink_metadata(dir)?;
        if !meta.is_dir() || meta.file_type().is_symlink() {
            return Err(std::io::Error::other(format!(
                "{} is not a plain folder",
                dir.display()
            )));
        }
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
    }
    #[cfg(not(unix))]
    {
        std::fs::create_dir_all(dir)
    }
}

fn write_private_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let parent = path
        .parent()
        .ok_or_else(|| std::io::Error::other("no parent folder"))?;
    let mut temp = tempfile::Builder::new()
        .prefix(".agent-")
        .tempfile_in(parent)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        temp.as_file()
            .set_permissions(std::fs::Permissions::from_mode(0o600))?;
    }
    temp.write_all(bytes)?;
    temp.as_file().sync_all()?;
    temp.persist(path).map_err(|error| error.error)?;
    Ok(())
}

fn new_token() -> String {
    let mut bytes = [0u8; 32];
    getrandom::getrandom(&mut bytes).expect("the OS random source is available");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn tokens_match(expected: &str, given: &str) -> bool {
    let (a, b) = (expected.as_bytes(), given.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn short_hash(home: &Path) -> String {
    blake3::hash(home.to_string_lossy().as_bytes()).to_hex()[..16].to_string()
}

/// The endpoint for this data folder. Unix socket paths are capped near 104
/// bytes; a long (portable) data folder falls back to an owner-only folder
/// in the temp directory.
fn endpoint_for(home: &Path) -> std::io::Result<String> {
    #[cfg(unix)]
    {
        let preferred = home.join(BRIDGE_DIR).join("bridge.sock");
        if preferred.as_os_str().len() <= 100 {
            return Ok(preferred.to_string_lossy().into_owned());
        }
        let dir = std::env::temp_dir().join(format!("novelist-{}", short_hash(home)));
        create_private_dir(&dir)?;
        verify_owner(&dir, home)?;
        Ok(dir.join("bridge.sock").to_string_lossy().into_owned())
    }
    #[cfg(windows)]
    {
        Ok(format!(r"\\.\pipe\novelist-agent-{}", short_hash(home)))
    }
}

#[cfg(unix)]
fn verify_owner(dir: &Path, home: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::MetadataExt;
    let owner = std::fs::symlink_metadata(home)?.uid();
    if std::fs::symlink_metadata(dir)?.uid() != owner {
        return Err(std::io::Error::other(format!(
            "{} belongs to another user",
            dir.display()
        )));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Line framing shared with the MCP client

/// Read one `\n`-terminated line of at most `max` bytes. `None` at EOF.
pub async fn read_line<R: AsyncBufRead + Unpin>(
    reader: &mut R,
    max: usize,
) -> std::io::Result<Option<String>> {
    let mut line = Vec::new();
    loop {
        let available = reader.fill_buf().await?;
        if available.is_empty() {
            if line.is_empty() {
                return Ok(None);
            }
            break;
        }
        if let Some(end) = available.iter().position(|b| *b == b'\n') {
            line.extend_from_slice(&available[..end]);
            reader.consume(end + 1);
            break;
        }
        let taken = available.len();
        line.extend_from_slice(available);
        reader.consume(taken);
        if line.len() > max {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidData,
                "line too long",
            ));
        }
    }
    if line.len() > max {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidData,
            "line too long",
        ));
    }
    String::from_utf8(line)
        .map(Some)
        .map_err(|_| std::io::Error::new(std::io::ErrorKind::InvalidData, "not UTF-8"))
}

pub async fn write_line<W: AsyncWrite + Unpin>(
    writer: &mut W,
    value: &Value,
) -> std::io::Result<()> {
    let mut bytes = serde_json::to_vec(value).map_err(std::io::Error::other)?;
    bytes.push(b'\n');
    writer.write_all(&bytes).await?;
    writer.flush().await
}

// ---------------------------------------------------------------------------
// Frontend seam

/// What the bridge needs from the GUI. Tauri implements it in production;
/// tests answer requests in-process.
pub trait Frontend: Send + Sync + 'static {
    fn windows(&self) -> Vec<String>;
    fn send(&self, label: &str, request: AgentBridgeRequest) -> Result<(), String>;
    fn broadcast_renamed(&self, old_path: &str, new_path: &str);
    fn status_changed(&self, status: &AgentBridgeStatus);
}

pub struct TauriFrontend(pub tauri::AppHandle);

impl Frontend for TauriFrontend {
    fn windows(&self) -> Vec<String> {
        use tauri::Manager;
        let mut labels: Vec<String> = self.0.webview_windows().keys().cloned().collect();
        labels.sort();
        labels
    }

    fn send(&self, label: &str, request: AgentBridgeRequest) -> Result<(), String> {
        use tauri::Emitter;
        self.0
            .emit_to(label, "agent-bridge-request", request)
            .map_err(|error| error.to_string())
    }

    fn broadcast_renamed(&self, old_path: &str, new_path: &str) {
        use tauri::Emitter;
        let _ = self.0.emit(
            "file-renamed",
            json!({ "old_path": old_path, "new_path": new_path }),
        );
    }

    fn status_changed(&self, status: &AgentBridgeStatus) {
        use tauri::Emitter;
        let _ = self.0.emit("agent-bridge-status", status);
    }
}

// ---------------------------------------------------------------------------
// Bridge state

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BridgeError {
    pub code: String,
    pub message: String,
}

impl BridgeError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
        }
    }
}

type Reply = Result<Value, BridgeError>;

/// One authenticated connection.
struct ConnEntry {
    client: String,
    handle: tauri::async_runtime::JoinHandle<()>,
    /// Ends the connection with a `bye` (author pressed "Disconnect").
    kick: Arc<Notify>,
}

#[derive(Default)]
struct Runtime {
    listener: Option<tauri::async_runtime::JoinHandle<()>>,
    endpoint: Option<String>,
    token: Option<String>,
    conns: HashMap<u64, ConnEntry>,
    error: Option<String>,
}

struct Inner {
    home: PathBuf,
    frontend: OnceLock<Arc<dyn Frontend>>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Reply>>>,
    next_request: AtomicU64,
    next_conn: AtomicU64,
    runtime: Mutex<Runtime>,
    /// Serializes `start` and `stop`, so a quick off/on/off in Settings cannot
    /// bind two listeners or leave one running unrecorded.
    lifecycle: Mutex<()>,
}

/// Managed Tauri state; cheap to clone.
#[derive(Clone)]
pub struct AgentBridge {
    inner: Arc<Inner>,
}

impl AgentBridge {
    pub fn new(home: PathBuf) -> Self {
        Self {
            inner: Arc::new(Inner {
                home,
                frontend: OnceLock::new(),
                pending: Mutex::new(HashMap::new()),
                next_request: AtomicU64::new(1),
                next_conn: AtomicU64::new(1),
                runtime: Mutex::new(Runtime::default()),
                lifecycle: Mutex::new(()),
            }),
        }
    }

    pub fn attach(&self, frontend: Arc<dyn Frontend>) {
        let _ = self.inner.frontend.set(frontend);
    }

    #[cfg(all(test, unix))]
    pub fn home(&self) -> &Path {
        &self.inner.home
    }

    pub fn status(&self) -> AgentBridgeStatus {
        let runtime = self.inner.runtime.lock().unwrap();
        let mut clients: Vec<String> = runtime.conns.values().map(|c| c.client.clone()).collect();
        clients.sort();
        AgentBridgeStatus {
            available: true,
            enabled: load_settings(&self.inner.home).bridge_enabled,
            listening: runtime.listener.is_some(),
            clients,
            error: runtime.error.clone(),
        }
    }

    fn notify_status(&self) {
        if let Some(frontend) = self.inner.frontend.get() {
            frontend.status_changed(&self.status());
        }
    }

    /// Start listening if the saved setting says so. Called once at startup.
    pub fn start_if_enabled(&self) {
        if load_settings(&self.inner.home).bridge_enabled {
            if let Err(error) = self.start() {
                tracing::warn!(target: "novelist::agent_bridge", %error, "agent bridge did not start");
            }
        }
    }

    pub fn set_enabled(&self, enabled: bool) -> Result<AgentBridgeStatus, String> {
        save_settings(
            &self.inner.home,
            &AgentSettings {
                bridge_enabled: enabled,
            },
        )
        .map_err(|error| format!("Cannot save the agent setting: {error}"))?;
        let result = if enabled {
            self.start()
        } else {
            self.stop();
            Ok(())
        };
        self.notify_status();
        result.map(|()| self.status())
    }

    /// Bind the endpoint, write the discovery file and accept connections.
    pub fn start(&self) -> Result<(), String> {
        let _lifecycle = self.inner.lifecycle.lock().unwrap();
        if self.inner.runtime.lock().unwrap().listener.is_some() {
            return Ok(());
        }
        let result = self.start_inner();
        let mut runtime = self.inner.runtime.lock().unwrap();
        runtime.error = result.as_ref().err().cloned();
        result
    }

    fn start_inner(&self) -> Result<(), String> {
        let dir = self.inner.home.join(BRIDGE_DIR);
        create_private_dir(&dir).map_err(|e| format!("Cannot create {}: {e}", dir.display()))?;
        let endpoint = endpoint_for(&self.inner.home).map_err(|e| e.to_string())?;
        let token = new_token();
        let listener = self.spawn_listener(&endpoint)?;
        let discovery = Discovery {
            v: PROTOCOL_VERSION,
            pid: std::process::id(),
            endpoint: endpoint.clone(),
            token: token.clone(),
        };
        let bytes = serde_json::to_vec_pretty(&discovery).map_err(|e| e.to_string())?;
        if let Err(error) = write_private_atomic(&discovery_path(&self.inner.home), &bytes) {
            listener.abort();
            remove_endpoint(&endpoint);
            return Err(format!("Cannot write the bridge discovery file: {error}"));
        }
        let mut runtime = self.inner.runtime.lock().unwrap();
        runtime.listener = Some(listener);
        runtime.endpoint = Some(endpoint);
        runtime.token = Some(token);
        tracing::info!(target: "novelist::agent_bridge", "agent bridge listening");
        Ok(())
    }

    #[cfg(unix)]
    fn spawn_listener(
        &self,
        endpoint: &str,
    ) -> Result<tauri::async_runtime::JoinHandle<()>, String> {
        use std::os::unix::fs::{FileTypeExt, PermissionsExt};
        let path = Path::new(endpoint);
        if let Ok(meta) = std::fs::symlink_metadata(path) {
            if meta.file_type().is_socket() {
                let _ = std::fs::remove_file(path);
            } else {
                return Err(format!("{endpoint} exists and is not a socket"));
            }
        }
        let std_listener = std::os::unix::net::UnixListener::bind(path)
            .map_err(|e| format!("Cannot listen on {endpoint}: {e}"))?;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
        std_listener
            .set_nonblocking(true)
            .map_err(|e| e.to_string())?;
        let bridge = self.clone();
        Ok(tauri::async_runtime::spawn(async move {
            let listener = match tokio::net::UnixListener::from_std(std_listener) {
                Ok(listener) => listener,
                Err(error) => {
                    tracing::warn!(target: "novelist::agent_bridge", %error, "cannot register the socket");
                    return;
                }
            };
            loop {
                match listener.accept().await {
                    Ok((stream, _)) => bridge.spawn_connection(stream),
                    Err(error) => {
                        tracing::warn!(target: "novelist::agent_bridge", %error, "accept failed");
                        tokio::time::sleep(Duration::from_millis(200)).await;
                    }
                }
            }
        }))
    }

    #[cfg(windows)]
    fn spawn_listener(
        &self,
        endpoint: &str,
    ) -> Result<tauri::async_runtime::JoinHandle<()>, String> {
        use tokio::net::windows::named_pipe::ServerOptions;
        let name = endpoint.to_string();
        let bridge = self.clone();
        // The default pipe DACL gives write access only to the creator,
        // administrators and SYSTEM; remote clients are refused outright.
        let (ready_tx, ready_rx) = std::sync::mpsc::channel();
        let handle = tauri::async_runtime::spawn(async move {
            let mut server = match ServerOptions::new()
                .first_pipe_instance(true)
                .reject_remote_clients(true)
                .create(&name)
            {
                Ok(server) => {
                    let _ = ready_tx.send(Ok(()));
                    server
                }
                Err(error) => {
                    let _ = ready_tx.send(Err(format!("Cannot create {name}: {error}")));
                    return;
                }
            };
            loop {
                if let Err(error) = server.connect().await {
                    tracing::warn!(target: "novelist::agent_bridge", %error, "pipe connect failed");
                    tokio::time::sleep(Duration::from_millis(200)).await;
                    continue;
                }
                let next = match ServerOptions::new()
                    .reject_remote_clients(true)
                    .create(&name)
                {
                    Ok(next) => next,
                    Err(error) => {
                        tracing::warn!(target: "novelist::agent_bridge", %error, "cannot create the next pipe instance");
                        return;
                    }
                };
                let connected = std::mem::replace(&mut server, next);
                bridge.spawn_connection(connected);
            }
        });
        match ready_rx.recv_timeout(Duration::from_secs(5)) {
            Ok(Ok(())) => Ok(handle),
            Ok(Err(error)) => Err(error),
            Err(_) => {
                handle.abort();
                Err("The agent bridge did not start in time".into())
            }
        }
    }

    /// Stop listening, drop every connection and remove the endpoint and
    /// discovery file.
    pub fn stop(&self) {
        let _lifecycle = self.inner.lifecycle.lock().unwrap();
        let (listener, conns, endpoint) = {
            let mut runtime = self.inner.runtime.lock().unwrap();
            runtime.token = None;
            runtime.error = None;
            (
                runtime.listener.take(),
                std::mem::take(&mut runtime.conns),
                runtime.endpoint.take(),
            )
        };
        if let Some(listener) = listener {
            listener.abort();
        }
        for conn in conns.into_values() {
            conn.handle.abort();
        }
        if let Some(endpoint) = endpoint {
            remove_endpoint(&endpoint);
        }
        let _ = std::fs::remove_file(discovery_path(&self.inner.home));
    }

    /// The author's "Disconnect": every connected agent gets a `bye` and is
    /// dropped. Aborting the connection alone would not do: `novelist mcp`
    /// reconnects with the same discovery token on its next call, so the
    /// `bye` tells it to stay away. A request in progress finishes first.
    pub fn disconnect_clients(&self) -> AgentBridgeStatus {
        let conns = std::mem::take(&mut self.inner.runtime.lock().unwrap().conns);
        for conn in conns.into_values() {
            conn.kick.notify_one();
        }
        self.notify_status();
        self.status()
    }

    fn spawn_connection<S>(&self, stream: S)
    where
        S: AsyncRead + AsyncWrite + Send + Unpin + 'static,
    {
        let bridge = self.clone();
        let id = self.inner.next_conn.fetch_add(1, Ordering::Relaxed);
        // Held until the client authenticates; a stalled or unauthenticated
        // peer is never listed or counted.
        tauri::async_runtime::spawn(async move {
            let (read_half, mut write_half) = tokio::io::split(stream);
            let mut reader = BufReader::new(read_half);
            let Some(client) = bridge.handshake(&mut reader, &mut write_half).await else {
                return;
            };
            let session = bridge.clone();
            let kick = Arc::new(Notify::new());
            let kicked = kick.clone();
            let handle = tauri::async_runtime::spawn(async move {
                let _guard = ConnGuard {
                    bridge: session.clone(),
                    id,
                };
                session.serve(reader, write_half, &kicked).await;
            });
            {
                let mut runtime = bridge.inner.runtime.lock().unwrap();
                if runtime.listener.is_none() {
                    handle.abort();
                    return;
                }
                runtime.conns.insert(
                    id,
                    ConnEntry {
                        client,
                        handle,
                        kick,
                    },
                );
            }
            bridge.notify_status();
        });
    }

    async fn handshake<R, W>(&self, reader: &mut R, writer: &mut W) -> Option<String>
    where
        R: AsyncBufRead + Unpin,
        W: AsyncWrite + Unpin,
    {
        let line = tokio::time::timeout(HELLO_TIMEOUT, read_line(reader, 4096))
            .await
            .ok()?
            .ok()??;
        let hello: Value = serde_json::from_str(&line).ok()?;
        let expected = self.inner.runtime.lock().unwrap().token.clone();
        let accepted = hello.get("type").and_then(Value::as_str) == Some("hello")
            && hello.get("v").and_then(Value::as_u64) == Some(PROTOCOL_VERSION as u64)
            && match (expected, hello.get("token").and_then(Value::as_str)) {
                (Some(expected), Some(given)) => tokens_match(&expected, given),
                _ => false,
            };
        if !accepted {
            let _ = write_line(
                writer,
                &json!({ "type": "error", "code": "unauthorized", "message": "Bad bridge token or protocol version" }),
            )
            .await;
            return None;
        }
        write_line(
            writer,
            &json!({ "type": "welcome", "v": PROTOCOL_VERSION, "app_version": env!("CARGO_PKG_VERSION") }),
        )
        .await
        .ok()?;
        let name: String = hello
            .get("client")
            .and_then(Value::as_str)
            .unwrap_or("agent")
            .chars()
            .filter(|c| !c.is_control())
            .take(MAX_CLIENT_NAME)
            .collect();
        Some(if name.trim().is_empty() {
            "agent".into()
        } else {
            name
        })
    }

    async fn serve<R, W>(&self, mut reader: R, mut writer: W, kick: &Notify)
    where
        R: AsyncBufRead + Unpin,
        W: AsyncWrite + Unpin,
    {
        loop {
            let line = tokio::select! {
                biased;
                () = kick.notified() => {
                    let _ = write_line(
                        &mut writer,
                        &json!({ "type": "bye", "reason": "disconnected" }),
                    )
                    .await;
                    break;
                }
                line = read_line(&mut reader, MAX_LINE) => line,
            };
            let Ok(Some(line)) = line else {
                break;
            };
            let request: Value = match serde_json::from_str(&line) {
                Ok(value) => value,
                Err(_) => break,
            };
            let id = request.get("id").cloned().unwrap_or(Value::Null);
            let method = request.get("method").and_then(Value::as_str).unwrap_or("");
            let params = request.get("params").cloned().unwrap_or_else(|| json!({}));
            let reply = match self.handle(method, params).await {
                Ok(result) => json!({ "id": id, "result": result }),
                Err(error) => {
                    json!({ "id": id, "error": { "code": error.code, "message": error.message } })
                }
            };
            if write_line(&mut writer, &reply).await.is_err() {
                break;
            }
        }
    }

    /// Answer one bridge request.
    pub async fn handle(&self, method: &str, params: Value) -> Reply {
        match method {
            "ping" => Ok(json!({ "ok": true })),
            "state" => self.state().await,
            "read" | "save" | "apply" | "selection_edit" => {
                let window = params
                    .get("window")
                    .and_then(Value::as_str)
                    .ok_or_else(|| BridgeError::new("invalid_request", "window is required"))?
                    .to_string();
                let timeout = if method == "read" {
                    STATE_TIMEOUT
                } else {
                    EDIT_TIMEOUT
                };
                let mut params = params;
                if is_edit(method) && params.is_object() {
                    // The window refuses an edit that reaches it after half
                    // the timeout, so a late delivery is never applied
                    // after we have already given up on it.
                    params["deadline_ms"] = json!(epoch_ms() + timeout.as_millis() as u64 / 2);
                }
                self.call_window(&window, method, params, timeout).await
            }
            "notify_renamed" => {
                let old = params.get("old").and_then(Value::as_str).unwrap_or("");
                let new = params.get("new").and_then(Value::as_str).unwrap_or("");
                if old.is_empty() || new.is_empty() {
                    return Err(BridgeError::new(
                        "invalid_request",
                        "old and new are required",
                    ));
                }
                self.notify_renamed(old, new).await
            }
            other => Err(BridgeError::new(
                "invalid_request",
                format!("Unknown bridge method {other}"),
            )),
        }
    }

    /// Ask one window and wait for its `agent_bridge_respond`.
    pub async fn call_window(
        &self,
        label: &str,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Reply {
        let frontend = self
            .inner
            .frontend
            .get()
            .ok_or_else(|| BridgeError::new("app_busy", "The editor is not ready"))?;
        if !frontend.windows().iter().any(|w| w == label) {
            return Err(BridgeError::new("not_open", format!("No window {label}")));
        }
        let request_id = self.inner.next_request.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = oneshot::channel();
        self.inner.pending.lock().unwrap().insert(request_id, tx);
        let request = AgentBridgeRequest {
            request_id,
            target_label: label.to_string(),
            method: method.to_string(),
            params: params.to_string(),
        };
        if let Err(error) = frontend.send(label, request) {
            self.inner.pending.lock().unwrap().remove(&request_id);
            return Err(BridgeError::new("app_busy", error));
        }
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(reply)) => reply,
            _ => {
                self.inner.pending.lock().unwrap().remove(&request_id);
                if is_edit(method) {
                    // The window may still apply it: say so, not "busy".
                    Err(BridgeError::new(
                        "outcome_unknown",
                        "The editor did not confirm the change in time",
                    ))
                } else {
                    Err(BridgeError::new(
                        "app_busy",
                        "The editor did not answer in time",
                    ))
                }
            }
        }
    }

    /// Deliver a window's answer. `payload` is JSON: the result, or
    /// `{code, message}` when `ok` is false.
    pub fn respond(&self, request_id: u64, ok: bool, payload: &str) {
        let Some(tx) = self.inner.pending.lock().unwrap().remove(&request_id) else {
            return;
        };
        let value: Value = serde_json::from_str(payload).unwrap_or(Value::Null);
        let reply = if ok {
            Ok(value)
        } else {
            Err(BridgeError::new(
                value
                    .get("code")
                    .and_then(Value::as_str)
                    .unwrap_or("app_busy"),
                value
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("The editor refused the request"),
            ))
        };
        let _ = tx.send(reply);
    }

    /// Every window's editor state, with canonical paths added so the MCP
    /// process can match its own resolved paths.
    async fn state(&self) -> Reply {
        let labels = self
            .inner
            .frontend
            .get()
            .map(|frontend| frontend.windows())
            .unwrap_or_default();
        let mut windows = Vec::new();
        for label in labels {
            let Ok(mut state) = self
                .call_window(&label, "state", json!({}), STATE_TIMEOUT)
                .await
            else {
                continue;
            };
            if !state.is_object() {
                continue;
            }
            state["label"] = json!(label);
            if let Some(dir) = state.get("project_dir").and_then(Value::as_str) {
                state["project_canonical"] = json!(canonical_string(dir));
            }
            if let Some(tabs) = state.get_mut("tabs").and_then(Value::as_array_mut) {
                for tab in tabs {
                    if let Some(path) = tab.get("path").and_then(Value::as_str) {
                        let canonical = canonical_string(path);
                        tab["canonical"] = json!(canonical);
                    }
                }
            }
            windows.push(state);
        }
        Ok(json!({ "windows": windows }))
    }

    /// The MCP process renamed `old` to `new` (canonical paths). Tell every
    /// window in terms of the paths it opened, so its tabs follow.
    async fn notify_renamed(&self, old: &str, new: &str) -> Reply {
        let state = self.state().await?;
        let Some(frontend) = self.inner.frontend.get() else {
            return Ok(json!({ "notified": 0 }));
        };
        let mut pairs: Vec<(String, String)> = Vec::new();
        for window in state["windows"].as_array().into_iter().flatten() {
            if let (Some(raw), Some(canonical)) = (
                window.get("project_dir").and_then(Value::as_str),
                window.get("project_canonical").and_then(Value::as_str),
            ) {
                if let (Some(old_rest), Some(new_rest)) =
                    (strip_dir(old, canonical), strip_dir(new, canonical))
                {
                    pairs.push((join_raw(raw, old_rest), join_raw(raw, new_rest)));
                }
            }
            for tab in window["tabs"].as_array().into_iter().flatten() {
                let (Some(raw), Some(canonical)) = (
                    tab.get("path").and_then(Value::as_str),
                    tab.get("canonical").and_then(Value::as_str),
                ) else {
                    continue;
                };
                if canonical != old {
                    continue;
                }
                let (old_parent, new_parent) = (Path::new(old).parent(), Path::new(new).parent());
                if old_parent.is_some() && old_parent == new_parent {
                    if let (Some(raw_parent), Some(name)) =
                        (Path::new(raw).parent(), Path::new(new).file_name())
                    {
                        pairs.push((
                            raw.to_string(),
                            raw_parent.join(name).to_string_lossy().into_owned(),
                        ));
                    }
                }
            }
        }
        pairs.sort();
        pairs.dedup();
        for (old_raw, new_raw) in &pairs {
            frontend.broadcast_renamed(old_raw, new_raw);
        }
        Ok(json!({ "notified": pairs.len() }))
    }
}

/// Removes a finished connection from the client list.
struct ConnGuard {
    bridge: AgentBridge,
    id: u64,
}

impl Drop for ConnGuard {
    fn drop(&mut self) {
        let removed = self
            .bridge
            .inner
            .runtime
            .lock()
            .map(|mut runtime| runtime.conns.remove(&self.id).is_some())
            .unwrap_or(false);
        if removed {
            self.bridge.notify_status();
        }
    }
}

/// Methods that change a document. They are never retried blindly.
pub fn is_edit(method: &str) -> bool {
    matches!(method, "apply" | "selection_edit")
}

fn epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

fn remove_endpoint(endpoint: &str) {
    #[cfg(unix)]
    {
        let _ = std::fs::remove_file(endpoint);
    }
    #[cfg(not(unix))]
    {
        let _ = endpoint;
    }
}

/// Canonical form of a path the GUI opened; a missing file canonicalises
/// through its parent. NFC so macOS NFD names compare equal.
pub fn canonical_string(path: &str) -> String {
    use unicode_normalization::UnicodeNormalization;
    let path = Path::new(path);
    let canonical = std::fs::canonicalize(path).ok().or_else(|| {
        let parent = std::fs::canonicalize(path.parent()?).ok()?;
        Some(parent.join(path.file_name()?))
    });
    canonical
        .unwrap_or_else(|| path.to_path_buf())
        .to_string_lossy()
        .nfc()
        .collect()
}

/// `path` relative to `dir` (`""` for `dir` itself), by whole components.
fn strip_dir<'a>(path: &'a str, dir: &str) -> Option<&'a str> {
    let rest = path.strip_prefix(dir)?;
    if rest.is_empty() {
        return Some("");
    }
    rest.strip_prefix(std::path::MAIN_SEPARATOR)
        .or_else(|| rest.strip_prefix('/'))
}

fn join_raw(raw_dir: &str, rest: &str) -> String {
    if rest.is_empty() {
        raw_dir.to_string()
    } else {
        Path::new(raw_dir).join(rest).to_string_lossy().into_owned()
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::sync::Mutex as StdMutex;

    /// Answers `state` with a fixed window and records everything else.
    pub(crate) struct FakeFrontend {
        pub bridge: OnceLock<AgentBridge>,
        pub state: StdMutex<Value>,
        pub renamed: StdMutex<Vec<(String, String)>>,
        pub statuses: StdMutex<Vec<AgentBridgeStatus>>,
        pub seen: StdMutex<Vec<AgentBridgeRequest>>,
    }

    impl Frontend for FakeFrontend {
        fn windows(&self) -> Vec<String> {
            vec!["main".into()]
        }
        fn send(&self, _label: &str, request: AgentBridgeRequest) -> Result<(), String> {
            self.seen.lock().unwrap().push(request.clone());
            let bridge = self.bridge.get().unwrap().clone();
            let reply = match request.method.as_str() {
                "state" => (true, self.state.lock().unwrap().to_string()),
                _ => (
                    false,
                    json!({ "code": "not_open", "message": "x" }).to_string(),
                ),
            };
            std::thread::spawn(move || bridge.respond(request.request_id, reply.0, &reply.1));
            Ok(())
        }
        fn broadcast_renamed(&self, old_path: &str, new_path: &str) {
            self.renamed
                .lock()
                .unwrap()
                .push((old_path.into(), new_path.into()));
        }
        fn status_changed(&self, status: &AgentBridgeStatus) {
            self.statuses.lock().unwrap().push(status.clone());
        }
    }

    fn fixture() -> (tempfile::TempDir, AgentBridge, Arc<FakeFrontend>) {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("home");
        std::fs::create_dir_all(&home).unwrap();
        let bridge = AgentBridge::new(home);
        let frontend = Arc::new(FakeFrontend {
            bridge: OnceLock::new(),
            state: StdMutex::new(json!({ "tabs": [] })),
            renamed: StdMutex::new(Vec::new()),
            statuses: StdMutex::new(Vec::new()),
            seen: StdMutex::new(Vec::new()),
        });
        let _ = frontend.bridge.set(bridge.clone());
        bridge.attach(frontend.clone());
        (temp, bridge, frontend)
    }

    async fn connect(
        endpoint: &str,
        token: &str,
    ) -> (
        Value,
        BufReader<tokio::net::unix::OwnedReadHalf>,
        tokio::net::unix::OwnedWriteHalf,
    ) {
        let stream = tokio::net::UnixStream::connect(endpoint).await.unwrap();
        let (read, mut write) = stream.into_split();
        let mut reader = BufReader::new(read);
        write_line(
            &mut write,
            &json!({ "type": "hello", "v": 1, "token": token, "client": "test-agent" }),
        )
        .await
        .unwrap();
        let line = read_line(&mut reader, MAX_LINE)
            .await
            .unwrap()
            .unwrap_or_default();
        (
            serde_json::from_str(&line).unwrap_or(Value::Null),
            reader,
            write,
        )
    }

    async fn wait_for(mut check: impl FnMut() -> bool) {
        for _ in 0..100 {
            if check() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("condition not reached");
    }

    #[tokio::test]
    async fn disabled_by_default_and_no_endpoint() {
        let (_temp, bridge, _) = fixture();
        bridge.start_if_enabled();
        let status = bridge.status();
        assert!(!status.enabled && !status.listening);
        assert!(read_discovery(bridge.home()).is_none());
        assert!(!bridge.home().join(BRIDGE_DIR).join("bridge.sock").exists());
    }

    #[tokio::test]
    async fn enable_listens_with_private_files_and_disable_cleans_up() {
        use std::os::unix::fs::PermissionsExt;
        let (_temp, bridge, _) = fixture();
        let status = bridge.set_enabled(true).unwrap();
        assert!(status.enabled && status.listening);
        assert!(load_settings(bridge.home()).bridge_enabled);
        let discovery = read_discovery(bridge.home()).unwrap();
        assert_eq!(discovery.token.len(), 64);
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(&discovery_path(bridge.home())), 0o600);
        assert_eq!(mode(&bridge.home().join(BRIDGE_DIR)), 0o700);
        assert_eq!(mode(Path::new(&discovery.endpoint)), 0o600);

        let status = bridge.set_enabled(false).unwrap();
        assert!(!status.enabled && !status.listening);
        assert!(read_discovery(bridge.home()).is_none());
        assert!(!Path::new(&discovery.endpoint).exists());
    }

    #[tokio::test]
    async fn rejects_missing_or_wrong_token() {
        let (_temp, bridge, _) = fixture();
        bridge.set_enabled(true).unwrap();
        let discovery = read_discovery(bridge.home()).unwrap();
        let (reply, mut reader, _w) = connect(&discovery.endpoint, "0".repeat(64).as_str()).await;
        assert_eq!(reply["code"], "unauthorized");
        assert!(
            read_line(&mut reader, MAX_LINE).await.unwrap().is_none(),
            "closed after refusal"
        );
        let (reply, _, _w) = connect(&discovery.endpoint, "").await;
        assert_eq!(reply["code"], "unauthorized");
        assert!(bridge.status().clients.is_empty());
        bridge.stop();
    }

    #[tokio::test]
    async fn token_changes_on_every_start() {
        let (_temp, bridge, _) = fixture();
        bridge.set_enabled(true).unwrap();
        let first = read_discovery(bridge.home()).unwrap();
        bridge.set_enabled(false).unwrap();
        bridge.set_enabled(true).unwrap();
        let second = read_discovery(bridge.home()).unwrap();
        assert_ne!(first.token, second.token);
        let (reply, _, _w) = connect(&second.endpoint, &first.token).await;
        assert_eq!(reply["code"], "unauthorized");
        bridge.stop();
    }

    #[tokio::test]
    async fn authenticated_client_is_listed_answered_and_disconnected() {
        let (_temp, bridge, frontend) = fixture();
        bridge.set_enabled(true).unwrap();
        let discovery = read_discovery(bridge.home()).unwrap();
        let (reply, mut reader, mut write) = connect(&discovery.endpoint, &discovery.token).await;
        assert_eq!(reply["type"], "welcome");
        wait_for(|| bridge.status().clients == vec!["test-agent".to_string()]).await;
        assert!(frontend
            .statuses
            .lock()
            .unwrap()
            .iter()
            .any(|s| s.clients == vec!["test-agent".to_string()]));

        write_line(
            &mut write,
            &json!({ "id": 7, "method": "state", "params": {} }),
        )
        .await
        .unwrap();
        let line = read_line(&mut reader, MAX_LINE).await.unwrap().unwrap();
        let reply: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(reply["id"], 7);
        assert_eq!(reply["result"]["windows"][0]["label"], "main");

        write_line(
            &mut write,
            &json!({ "id": 8, "method": "read", "params": { "window": "main", "path": "/x" } }),
        )
        .await
        .unwrap();
        let line = read_line(&mut reader, MAX_LINE).await.unwrap().unwrap();
        let reply: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(reply["error"]["code"], "not_open");

        bridge.disconnect_clients();
        assert!(bridge.status().clients.is_empty());
        let line = read_line(&mut reader, MAX_LINE).await.unwrap().unwrap();
        let bye: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(bye, json!({ "type": "bye", "reason": "disconnected" }));
        assert!(read_line(&mut reader, MAX_LINE)
            .await
            .map(|l| l.is_none())
            .unwrap_or(true));
        // The bridge keeps listening for agents started later.
        assert!(bridge.status().listening);
        bridge.stop();
    }

    #[tokio::test]
    async fn edits_carry_a_deadline_and_reads_do_not() {
        let (_temp, bridge, frontend) = fixture();
        let before = epoch_ms();
        let _ = bridge
            .handle("apply", json!({ "window": "main", "path": "/x" }))
            .await;
        let _ = bridge
            .handle("read", json!({ "window": "main", "path": "/x" }))
            .await;
        let seen = frontend.seen.lock().unwrap().clone();
        let params = |i: usize| serde_json::from_str::<Value>(&seen[i].params).unwrap();
        let deadline = params(0)["deadline_ms"].as_u64().unwrap();
        let half = EDIT_TIMEOUT.as_millis() as u64 / 2;
        assert!(deadline >= before + half && deadline <= epoch_ms() + half);
        assert!(params(1).get("deadline_ms").is_none());
    }

    #[tokio::test]
    async fn start_and_stop_do_not_race() {
        let (_temp, bridge, _) = fixture();
        save_settings(
            bridge.home(),
            &AgentSettings {
                bridge_enabled: true,
            },
        )
        .unwrap();
        let workers: Vec<_> = (0..8)
            .map(|i| {
                let bridge = bridge.clone();
                std::thread::spawn(move || {
                    if i % 2 == 0 {
                        let _ = bridge.start();
                    } else {
                        bridge.stop();
                    }
                })
            })
            .collect();
        for worker in workers {
            worker.join().unwrap();
        }
        // Whatever the interleaving, the recorded state matches the disk.
        let listening = bridge.status().listening;
        assert_eq!(read_discovery(bridge.home()).is_some(), listening);
        bridge.start().unwrap();
        let discovery = read_discovery(bridge.home()).unwrap();
        let (reply, _, _w) = connect(&discovery.endpoint, &discovery.token).await;
        assert_eq!(reply["type"], "welcome");
        bridge.stop();
    }

    #[tokio::test]
    async fn stale_socket_file_is_replaced() {
        let (_temp, bridge, _) = fixture();
        bridge.set_enabled(true).unwrap();
        let endpoint = read_discovery(bridge.home()).unwrap().endpoint;
        // Simulate a crash: the listener dies but the socket file stays.
        {
            let mut runtime = bridge.inner.runtime.lock().unwrap();
            if let Some(listener) = runtime.listener.take() {
                listener.abort();
            }
        }
        assert!(Path::new(&endpoint).exists());
        bridge.start().unwrap();
        let discovery = read_discovery(bridge.home()).unwrap();
        let (reply, _, _w) = connect(&discovery.endpoint, &discovery.token).await;
        assert_eq!(reply["type"], "welcome");
        bridge.stop();
    }

    #[tokio::test]
    async fn rename_is_reported_in_the_paths_each_window_opened() {
        let (temp, bridge, frontend) = fixture();
        let real = temp.path().join("real");
        std::fs::create_dir_all(real.join("卷一")).unwrap();
        std::fs::write(real.join("卷一").join("新.md"), "x").unwrap();
        let link = temp.path().join("link");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let canonical_real = canonical_string(real.to_str().unwrap());
        *frontend.state.lock().unwrap() = json!({
            "project_dir": link.to_string_lossy(),
            "tabs": [{ "path": link.join("卷一").join("旧.md").to_string_lossy() }],
        });
        bridge
            .handle(
                "notify_renamed",
                json!({
                    "old": format!("{canonical_real}/卷一/旧.md"),
                    "new": format!("{canonical_real}/卷一/新.md"),
                }),
            )
            .await
            .unwrap();
        let renamed = frontend.renamed.lock().unwrap().clone();
        assert_eq!(
            renamed,
            vec![(
                link.join("卷一")
                    .join("旧.md")
                    .to_string_lossy()
                    .into_owned(),
                link.join("卷一")
                    .join("新.md")
                    .to_string_lossy()
                    .into_owned(),
            )]
        );
    }

    #[test]
    fn settings_round_trip_and_default_off() {
        let temp = tempfile::tempdir().unwrap();
        assert!(!load_settings(temp.path()).bridge_enabled);
        save_settings(
            temp.path(),
            &AgentSettings {
                bridge_enabled: true,
            },
        )
        .unwrap();
        assert!(load_settings(temp.path()).bridge_enabled);
        std::fs::write(temp.path().join(SETTINGS_FILE), b"not json").unwrap();
        assert!(!load_settings(temp.path()).bridge_enabled);
    }

    #[test]
    fn long_data_folders_fall_back_to_a_short_private_socket_folder() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path().join("x".repeat(120));
        std::fs::create_dir_all(&home).unwrap();
        let endpoint = endpoint_for(&home).unwrap();
        assert!(endpoint.len() <= 104, "{endpoint}");
        assert!(endpoint.starts_with(std::env::temp_dir().to_string_lossy().as_ref()));
    }

    #[test]
    fn line_reader_enforces_the_limit() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        rt.block_on(async {
            let data = b"short\nthis line is too long\n";
            let mut reader = BufReader::new(&data[..]);
            assert_eq!(read_line(&mut reader, 10).await.unwrap().unwrap(), "short");
            assert!(read_line(&mut reader, 10).await.is_err());
        });
    }

    #[test]
    fn tokens_compare_exactly() {
        assert!(tokens_match("abcd", "abcd"));
        assert!(!tokens_match("abcd", "abce"));
        assert!(!tokens_match("abcd", "abc"));
    }
}
