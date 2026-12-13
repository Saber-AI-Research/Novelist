//! IPC for the agent live bridge (`services/agent_bridge.rs`). Registered on
//! every platform so the generated bindings match; only desktop builds with
//! the `mcp` feature have a bridge, elsewhere the status reports
//! `available: false` and changes are refused.

use crate::error::AppError;
use serde::{Deserialize, Serialize};
use specta::Type;

const FEATURE: &str = "Agent editor bridge";

#[derive(Debug, Clone, Serialize, Deserialize, Type, PartialEq, Eq)]
pub struct AgentBridgeStatus {
    /// This build can host the bridge (desktop with the `mcp` feature).
    pub available: bool,
    /// The author's saved choice; off by default.
    pub enabled: bool,
    /// The local endpoint is up.
    pub listening: bool,
    /// Names of the authenticated agents connected now.
    pub clients: Vec<String>,
    /// Why the endpoint could not start, if it failed.
    pub error: Option<String>,
}

/// `agent-bridge-request` event payload, sent to one window.
#[derive(Debug, Clone, Serialize, Deserialize, Type)]
pub struct AgentBridgeRequest {
    pub request_id: u64,
    pub target_label: String,
    pub method: String,
    /// JSON text of the method's parameters.
    pub params: String,
}

#[cfg(all(desktop, feature = "mcp"))]
fn bridge(app: &tauri::AppHandle) -> Result<crate::services::agent_bridge::AgentBridge, AppError> {
    use tauri::Manager;
    app.try_state::<crate::services::agent_bridge::AgentBridge>()
        .map(|state| state.inner().clone())
        .ok_or(AppError::Unsupported(FEATURE))
}

#[cfg(not(all(desktop, feature = "mcp")))]
fn unavailable() -> AgentBridgeStatus {
    AgentBridgeStatus {
        available: false,
        enabled: false,
        listening: false,
        clients: Vec::new(),
        error: None,
    }
}

#[tauri::command]
#[specta::specta]
pub fn get_agent_bridge_status(app: tauri::AppHandle) -> Result<AgentBridgeStatus, AppError> {
    #[cfg(all(desktop, feature = "mcp"))]
    {
        Ok(bridge(&app)?.status())
    }
    #[cfg(not(all(desktop, feature = "mcp")))]
    {
        let _ = app;
        Ok(unavailable())
    }
}

#[tauri::command]
#[specta::specta]
pub fn set_agent_bridge_enabled(
    app: tauri::AppHandle,
    enabled: bool,
) -> Result<AgentBridgeStatus, AppError> {
    #[cfg(all(desktop, feature = "mcp"))]
    {
        bridge(&app)?.set_enabled(enabled).map_err(AppError::Custom)
    }
    #[cfg(not(all(desktop, feature = "mcp")))]
    {
        let _ = (app, enabled);
        Err(AppError::Unsupported(FEATURE))
    }
}

#[tauri::command]
#[specta::specta]
pub fn disconnect_agent_bridge_clients(
    app: tauri::AppHandle,
) -> Result<AgentBridgeStatus, AppError> {
    #[cfg(all(desktop, feature = "mcp"))]
    {
        Ok(bridge(&app)?.disconnect_clients())
    }
    #[cfg(not(all(desktop, feature = "mcp")))]
    {
        let _ = app;
        Err(AppError::Unsupported(FEATURE))
    }
}

/// A window's answer to an `agent-bridge-request`. `payload` is JSON text:
/// the result when `ok`, otherwise `{code, message}`.
#[tauri::command]
#[specta::specta]
pub fn agent_bridge_respond(
    app: tauri::AppHandle,
    request_id: u64,
    ok: bool,
    payload: String,
) -> Result<(), AppError> {
    #[cfg(all(desktop, feature = "mcp"))]
    {
        bridge(&app)?.respond(request_id, ok, &payload);
        Ok(())
    }
    #[cfg(not(all(desktop, feature = "mcp")))]
    {
        let _ = (app, request_id, ok, payload);
        Err(AppError::Unsupported(FEATURE))
    }
}
