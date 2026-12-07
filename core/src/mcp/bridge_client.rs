//! Client side of the agent live bridge (`services/agent_bridge.rs`).
//!
//! The bridge is optional: when the app is closed, the author has not turned
//! it on, or anything about the connection fails, `request` reports
//! `Unavailable` and tools fall back to the headless disk path. The
//! connection is opened lazily and kept for the session.

use crate::services::agent_bridge::{
    read_discovery, read_line, write_line, Discovery, MAX_LINE, PROTOCOL_VERSION,
};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite, BufReader};
use tokio::sync::Mutex;

const CONNECT_TIMEOUT: Duration = Duration::from_millis(800);
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum BridgeError {
    /// No bridge to talk to; use the disk path.
    Unavailable,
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
}

impl BridgeClient {
    pub fn new(data_home: PathBuf) -> Self {
        Self {
            data_home,
            client_name: std::sync::Mutex::new("agent".into()),
            conn: Mutex::new(None),
        }
    }

    /// Remember the agent's name (from the MCP handshake) for the status bar.
    pub fn set_client_name(&self, name: &str) {
        if !name.trim().is_empty() {
            *self.client_name.lock().unwrap() = name.to_string();
        }
    }

    pub async fn request(&self, method: &str, params: Value) -> Result<Value, BridgeError> {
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
        // One retry: a kept connection may have been dropped by the GUI
        // (restart, "Disconnect", bridge turned off and on).
        for attempt in 0..2 {
            if guard.is_none() {
                *guard = self.connect(&discovery).await;
                if guard.is_none() {
                    return Err(BridgeError::Unavailable);
                }
            }
            let conn = guard.as_mut().expect("connected above");
            match tokio::time::timeout(REQUEST_TIMEOUT, round_trip(conn, method, &params)).await {
                Ok(Ok(reply)) => return reply,
                _ => {
                    *guard = None;
                    if attempt == 1 {
                        return Err(BridgeError::Unavailable);
                    }
                }
            }
        }
        Err(BridgeError::Unavailable)
    }

    async fn connect(&self, discovery: &Discovery) -> Option<Conn> {
        let (read, write) = tokio::time::timeout(CONNECT_TIMEOUT, open(&discovery.endpoint))
            .await
            .ok()?
            .ok()?;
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
    write_line(
        &mut conn.writer,
        &json!({ "id": id, "method": method, "params": params }),
    )
    .await?;
    loop {
        let Some(line) = read_line(&mut conn.reader, MAX_LINE).await? else {
            return Err(std::io::ErrorKind::UnexpectedEof.into());
        };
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

#[cfg(unix)]
async fn open(endpoint: &str) -> std::io::Result<(Box<dyn AsyncRead + Send + Unpin>, Writer)> {
    let stream = tokio::net::UnixStream::connect(endpoint).await?;
    let (read, write) = stream.into_split();
    Ok((Box::new(read), Box::new(write)))
}

#[cfg(windows)]
async fn open(endpoint: &str) -> std::io::Result<(Box<dyn AsyncRead + Send + Unpin>, Writer)> {
    let client = tokio::net::windows::named_pipe::ClientOptions::new().open(endpoint)?;
    let (read, write) = tokio::io::split(client);
    Ok((Box::new(read), Box::new(write)))
}
