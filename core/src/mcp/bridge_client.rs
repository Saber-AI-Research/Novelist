//! Client side of the agent live bridge (`services/agent_bridge.rs`).
//!
//! The bridge is optional: when the app is closed, the author has not turned
//! it on, or anything about the connection fails, `request` reports
//! `Unavailable` and tools fall back to the headless disk path. The
//! connection is opened lazily and kept for the session.
//!
//! Before the token is sent, the endpoint must belong to the process named
//! in the discovery file (and, on Unix, to this user), so a stale discovery
//! file cannot hand the token to whoever took the endpoint over.
//!
//! Edits (`apply`, `selection_edit`) are sent at most once: the connection is
//! first checked with a `ping`, and a failure after the edit was sent is
//! reported as [`BridgeError::Uncertain`] rather than retried. When the
//! author presses "Disconnect", the app sends `bye` and this client stays off
//! the bridge until the process exits.

use crate::services::agent_bridge::{
    is_edit, read_discovery, read_line, write_line, Discovery, MAX_LINE, PROTOCOL_VERSION,
};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite, BufReader};
use tokio::sync::Mutex;

const CONNECT_TIMEOUT: Duration = Duration::from_millis(800);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BridgeError {
    /// No bridge to talk to; use the disk path.
    Unavailable,
    /// The author disconnected this agent from the editor.
    Disconnected,
    /// An edit was sent but no answer came back: it may have been applied.
    Uncertain,
    /// The GUI answered with an error.
    Remote { code: String, message: String },
}

type Reader = BufReader<Box<dyn AsyncRead + Send + Unpin>>;
type Writer = Box<dyn AsyncWrite + Send + Unpin>;

struct Conn {
    endpoint: String,
    reader: Reader,
    writer: Writer,
    next_id: u64,
}

pub struct BridgeClient {
    data_home: PathBuf,
    client_name: std::sync::Mutex<String>,
    conn: Mutex<Option<Conn>>,
    /// Set by the app's `bye`; never cleared.
    disconnected: AtomicBool,
}

impl BridgeClient {
    pub fn new(data_home: PathBuf) -> Self {
        Self {
            data_home,
            client_name: std::sync::Mutex::new("agent".into()),
            conn: Mutex::new(None),
            disconnected: AtomicBool::new(false),
        }
    }

    /// Remember the agent's name (from the MCP handshake) for the status bar.
    pub fn set_client_name(&self, name: &str) {
        if !name.trim().is_empty() {
            *self.client_name.lock().unwrap() = name.to_string();
        }
    }

    pub async fn request(&self, method: &str, params: Value) -> Result<Value, BridgeError> {
        if self.disconnected.load(Ordering::SeqCst) {
            return Err(BridgeError::Disconnected);
        }
        let Some(discovery) = read_discovery(&self.data_home) else {
            *self.conn.lock().await = None;
            return Err(BridgeError::Unavailable);
        };
        let mut guard = self.conn.lock().await;
        if guard
            .as_ref()
            .is_some_and(|conn| conn.endpoint != discovery.endpoint)
        {
            *guard = None;
        }
        if !is_edit(method) {
            return self.retrying(&mut guard, &discovery, method, &params).await;
        }
        // An edit must not be sent twice. Make sure the connection works
        // (reconnecting if the app restarted), then send it exactly once.
        self.retrying(&mut guard, &discovery, "ping", &json!({}))
            .await?;
        let conn = guard.as_mut().ok_or(BridgeError::Unavailable)?;
        match tokio::time::timeout(REQUEST_TIMEOUT, round_trip(conn, method, &params)).await {
            Ok(Ok(reply)) => self.settle(&mut guard, reply),
            _ => {
                *guard = None;
                Err(BridgeError::Uncertain)
            }
        }
    }

    /// Send an idempotent request, reconnecting once: a kept connection may
    /// have been dropped by the GUI (restart, bridge turned off and on).
    async fn retrying(
        &self,
        guard: &mut Option<Conn>,
        discovery: &Discovery,
        method: &str,
        params: &Value,
    ) -> Result<Value, BridgeError> {
        for _ in 0..2 {
            if guard.is_none() {
                *guard = self.connect(discovery).await;
                if guard.is_none() {
                    return Err(BridgeError::Unavailable);
                }
            }
            let conn = guard.as_mut().expect("connected above");
            match tokio::time::timeout(REQUEST_TIMEOUT, round_trip(conn, method, params)).await {
                Ok(Ok(reply)) => return self.settle(guard, reply),
                _ => *guard = None,
            }
        }
        Err(BridgeError::Unavailable)
    }

    /// Remember a `bye` so this session never reconnects.
    fn settle(
        &self,
        guard: &mut Option<Conn>,
        reply: Result<Value, BridgeError>,
    ) -> Result<Value, BridgeError> {
        if reply == Err(BridgeError::Disconnected) {
            self.disconnected.store(true, Ordering::SeqCst);
            *guard = None;
        }
        reply
    }

    async fn connect(&self, discovery: &Discovery) -> Option<Conn> {
        let opened = tokio::time::timeout(
            CONNECT_TIMEOUT,
            open(&discovery.endpoint, discovery.pid, &self.data_home),
        )
        .await
        .ok()?;
        let (read, write) = match opened {
            Ok(halves) => halves,
            Err(error) => {
                if error.kind() == std::io::ErrorKind::PermissionDenied {
                    tracing::warn!(target: "novelist::mcp", %error, "not sending the bridge token");
                }
                return None;
            }
        };
        let mut reader: Reader = BufReader::new(read);
        let mut writer = write;
        let client = self.client_name.lock().unwrap().clone();
        write_line(
            &mut writer,
            &json!({ "type": "hello", "v": PROTOCOL_VERSION, "token": discovery.token, "client": client }),
        )
        .await
        .ok()?;
        let line = tokio::time::timeout(CONNECT_TIMEOUT * 4, read_line(&mut reader, 64 * 1024))
            .await
            .ok()?
            .ok()??;
        let welcome: Value = serde_json::from_str(&line).ok()?;
        if welcome.get("type").and_then(Value::as_str) != Some("welcome") {
            tracing::warn!(target: "novelist::mcp", "the Novelist editor bridge refused this agent");
            return None;
        }
        Some(Conn {
            endpoint: discovery.endpoint.clone(),
            reader,
            writer,
            next_id: 1,
        })
    }
}

async fn round_trip(
    conn: &mut Conn,
    method: &str,
    params: &Value,
) -> std::io::Result<Result<Value, BridgeError>> {
    let id = conn.next_id;
    conn.next_id += 1;
    if let Err(error) = write_line(
        &mut conn.writer,
        &json!({ "id": id, "method": method, "params": params }),
    )
    .await
    {
        // The app may have said `bye` and closed while this session was
        // idle; the line is still readable after the close.
        let pending = tokio::time::timeout(
            Duration::from_millis(200),
            read_line(&mut conn.reader, MAX_LINE),
        )
        .await;
        if let Ok(Ok(Some(line))) = pending {
            if is_bye(&line) {
                return Ok(Err(BridgeError::Disconnected));
            }
        }
        return Err(error);
    }
    loop {
        let Some(line) = read_line(&mut conn.reader, MAX_LINE).await? else {
            return Err(std::io::ErrorKind::UnexpectedEof.into());
        };
        if is_bye(&line) {
            return Ok(Err(BridgeError::Disconnected));
        }
        let reply: Value = serde_json::from_str(&line).map_err(std::io::Error::other)?;
        if reply.get("id").and_then(Value::as_u64) != Some(id) {
            continue;
        }
        if let Some(error) = reply.get("error") {
            return Ok(Err(BridgeError::Remote {
                code: error
                    .get("code")
                    .and_then(Value::as_str)
                    .unwrap_or("app_busy")
                    .to_string(),
                message: error
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string(),
            }));
        }
        return Ok(Ok(reply.get("result").cloned().unwrap_or(Value::Null)));
    }
}

fn is_bye(line: &str) -> bool {
    serde_json::from_str::<Value>(line)
        .is_ok_and(|value| value.get("type").and_then(Value::as_str) == Some("bye"))
}

fn impostor(what: String) -> std::io::Error {
    std::io::Error::new(std::io::ErrorKind::PermissionDenied, what)
}

/// Connect and check that the app named in the discovery file is the one
/// listening: same user, and the discovery `pid` where the OS reports it.
#[cfg(unix)]
async fn open(
    endpoint: &str,
    pid: u32,
    data_home: &Path,
) -> std::io::Result<(Box<dyn AsyncRead + Send + Unpin>, Writer)> {
    use std::os::unix::fs::MetadataExt;
    let stream = tokio::net::UnixStream::connect(endpoint).await?;
    let peer = stream.peer_cred()?;
    let owner = std::fs::metadata(data_home)?.uid();
    if peer.uid() != owner {
        return Err(impostor(format!(
            "{endpoint} is served by another user (uid {})",
            peer.uid()
        )));
    }
    if let Some(peer_pid) = peer.pid() {
        if i64::from(peer_pid) != i64::from(pid) {
            return Err(impostor(format!(
                "{endpoint} is served by process {peer_pid}, not Novelist ({pid})"
            )));
        }
    }
    let (read, write) = stream.into_split();
    Ok((Box::new(read), Box::new(write)))
}

#[cfg(windows)]
async fn open(
    endpoint: &str,
    pid: u32,
    _data_home: &Path,
) -> std::io::Result<(Box<dyn AsyncRead + Send + Unpin>, Writer)> {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::System::Pipes::GetNamedPipeServerProcessId;
    let client = tokio::net::windows::named_pipe::ClientOptions::new().open(endpoint)?;
    let mut server_pid: u32 = 0;
    // SAFETY: the handle is a live named-pipe client owned by `client`, and
    // `server_pid` is a valid out pointer for the duration of the call.
    let ok = unsafe { GetNamedPipeServerProcessId(client.as_raw_handle(), &mut server_pid) };
    if ok == 0 {
        return Err(std::io::Error::last_os_error());
    }
    if server_pid != pid {
        return Err(impostor(format!(
            "{endpoint} is served by process {server_pid}, not Novelist ({pid})"
        )));
    }
    let (read, write) = tokio::io::split(client);
    Ok((Box::new(read), Box::new(write)))
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::services::agent_bridge::{discovery_path, BRIDGE_DIR};
    use std::sync::{Arc, Mutex as StdMutex};
    use tokio::io::BufReader;

    /// What the fake app does with one request.
    #[derive(Clone, Copy)]
    enum Act {
        Answer,
        /// Close the connection without answering.
        Drop,
        /// Answer, then say `bye` and close.
        AnswerThenBye,
        /// Say `bye` instead of answering.
        Bye,
    }

    #[derive(Default)]
    struct Seen {
        connections: usize,
        hellos: usize,
        methods: Vec<String>,
    }

    /// A fake app: one listener, `act` decides per method.
    async fn fake_app(home: &Path, pid: u32, act: fn(&str) -> Act) -> Arc<StdMutex<Seen>> {
        let dir = home.join(BRIDGE_DIR);
        std::fs::create_dir_all(&dir).unwrap();
        let endpoint = dir.join("s.sock");
        let listener = tokio::net::UnixListener::bind(&endpoint).unwrap();
        let discovery = Discovery {
            v: PROTOCOL_VERSION,
            pid,
            endpoint: endpoint.to_string_lossy().into_owned(),
            token: "t".repeat(64),
        };
        std::fs::write(
            discovery_path(home),
            serde_json::to_vec(&discovery).unwrap(),
        )
        .unwrap();
        let seen = Arc::new(StdMutex::new(Seen::default()));
        let log = seen.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                log.lock().unwrap().connections += 1;
                let log = log.clone();
                tokio::spawn(async move {
                    let (read, mut write) = stream.into_split();
                    let mut reader = BufReader::new(read);
                    let Ok(Some(_hello)) = read_line(&mut reader, MAX_LINE).await else {
                        return;
                    };
                    log.lock().unwrap().hellos += 1;
                    write_line(&mut write, &json!({ "type": "welcome", "v": 1 }))
                        .await
                        .unwrap();
                    while let Ok(Some(line)) = read_line(&mut reader, MAX_LINE).await {
                        let request: Value = serde_json::from_str(&line).unwrap();
                        let method = request["method"].as_str().unwrap().to_string();
                        log.lock().unwrap().methods.push(method.clone());
                        let answer = json!({ "id": request["id"], "result": { "ok": true } });
                        let bye = json!({ "type": "bye", "reason": "disconnected" });
                        match act(&method) {
                            Act::Answer => write_line(&mut write, &answer).await.unwrap(),
                            Act::Drop => return,
                            Act::AnswerThenBye => {
                                write_line(&mut write, &answer).await.unwrap();
                                write_line(&mut write, &bye).await.unwrap();
                                return;
                            }
                            Act::Bye => {
                                write_line(&mut write, &bye).await.unwrap();
                                return;
                            }
                        }
                    }
                });
            }
        });
        seen
    }

    fn home() -> tempfile::TempDir {
        // Short path: Unix socket names are capped near 104 bytes.
        tempfile::Builder::new()
            .prefix("nb")
            .tempdir_in("/tmp")
            .unwrap()
    }

    #[tokio::test]
    async fn an_edit_lost_in_transit_is_uncertain_and_never_resent() {
        let home = home();
        let seen = fake_app(home.path(), std::process::id(), |method| match method {
            "apply" => Act::Drop,
            _ => Act::Answer,
        })
        .await;
        let client = BridgeClient::new(home.path().to_path_buf());
        assert_eq!(
            client.request("apply", json!({})).await,
            Err(BridgeError::Uncertain)
        );
        let applies = |seen: &Arc<StdMutex<Seen>>| {
            seen.lock()
                .unwrap()
                .methods
                .iter()
                .filter(|m| *m == "apply")
                .count()
        };
        assert_eq!(applies(&seen), 1, "the edit is not sent again");
        assert_eq!(seen.lock().unwrap().methods[0], "ping", "checked first");
        // Reads still reconnect and work.
        assert!(client.request("state", json!({})).await.is_ok());
        assert_eq!(applies(&seen), 1);
    }

    #[tokio::test]
    async fn reads_retry_once_on_a_dropped_connection() {
        let home = home();
        let seen = fake_app(home.path(), std::process::id(), |method| match method {
            "read" => Act::Drop,
            _ => Act::Answer,
        })
        .await;
        let client = BridgeClient::new(home.path().to_path_buf());
        assert_eq!(
            client.request("read", json!({})).await,
            Err(BridgeError::Unavailable)
        );
        let reads = seen
            .lock()
            .unwrap()
            .methods
            .iter()
            .filter(|m| *m == "read")
            .count();
        assert_eq!(reads, 2);
    }

    #[tokio::test]
    async fn bye_keeps_the_session_off_the_bridge() {
        let home = home();
        let seen = fake_app(home.path(), std::process::id(), |_| Act::Bye).await;
        let client = BridgeClient::new(home.path().to_path_buf());
        assert_eq!(
            client.request("state", json!({})).await,
            Err(BridgeError::Disconnected)
        );
        assert_eq!(
            client.request("state", json!({})).await,
            Err(BridgeError::Disconnected)
        );
        assert_eq!(seen.lock().unwrap().connections, 1, "no reconnect");
    }

    #[tokio::test]
    async fn a_bye_sent_while_idle_is_honoured() {
        let home = home();
        let seen = fake_app(home.path(), std::process::id(), |_| Act::AnswerThenBye).await;
        let client = BridgeClient::new(home.path().to_path_buf());
        assert!(client.request("state", json!({})).await.is_ok());
        tokio::time::sleep(Duration::from_millis(50)).await;
        assert_eq!(
            client.request("state", json!({})).await,
            Err(BridgeError::Disconnected)
        );
        assert_eq!(
            client.request("apply", json!({})).await,
            Err(BridgeError::Disconnected)
        );
        assert_eq!(seen.lock().unwrap().connections, 1, "no reconnect");
    }

    #[tokio::test]
    async fn the_token_goes_only_to_the_process_in_the_discovery_file() {
        let home = home();
        let seen = fake_app(home.path(), std::process::id() + 1, |_| Act::Answer).await;
        let client = BridgeClient::new(home.path().to_path_buf());
        assert_eq!(
            client.request("state", json!({})).await,
            Err(BridgeError::Unavailable)
        );
        // Give a (wrongly) sent hello time to arrive before checking.
        tokio::time::sleep(Duration::from_millis(100)).await;
        let seen = seen.lock().unwrap();
        assert_eq!(seen.connections, 1, "it did connect");
        assert_eq!(seen.hellos, 0, "but never sent the token");
    }
}
