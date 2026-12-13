//! Live-bridge routing (MCP phase 2).
//!
//! When Novelist is running with "Allow agents to use the editor" on, a
//! document open in a CodeMirror tab is edited through the editor: one
//! undoable transaction, saved by the app itself. Everything else keeps the
//! headless disk path. The routing table (design doc §5):
//!
//! | Target | Path |
//! |---|---|
//! | Not open, or the bridge is off | disk (phase 1) |
//! | Open, not a text editor (kanban, canvas, chapter) or read-only tier | disk |
//! | Open with an unresolved external-change conflict | refused: `unresolved_conflict` |
//! | Open in the editor | editor transaction, then the app saves |
//!
//! Undo stays uniform: before an editor edit, unsaved author text is saved
//! first, so the journal's pre-image is exactly what the author had.

use super::bridge_client::BridgeError;
use super::errors::{ErrorCode, ToolError, ToolResult};
use super::journal::{Journal, Kind};
use super::scope::{self, Project, Resolved};
use super::textio;
use super::tools::{words, Call};
use serde_json::{json, Value};
use std::path::Path;
use unicode_normalization::UnicodeNormalization;

/// A document open in an editor tab, as the bridge reported it.
#[derive(Debug, Clone)]
pub struct OpenDoc {
    pub window: String,
    /// The path as that window opened it.
    pub path: String,
    pub text: String,
    pub token: String,
    pub dirty: bool,
}

fn nfc(path: &Path) -> String {
    path.to_string_lossy().nfc().collect()
}

/// Version of editor text that is not on disk yet.
pub fn editor_version(text: &str) -> String {
    format!("e{}", &textio::version_of(text.as_bytes())[..31])
}

pub fn map_bridge_error(error: BridgeError) -> ToolError {
    match error {
        BridgeError::Unavailable => ToolError::new(
            ErrorCode::AppNotRunning,
            "Novelist is not running with the agent editor bridge turned on.",
        )
        .with_hint("Ask the author to open Novelist and turn on Settings → Editor → Allow agents to use the editor."),
        BridgeError::Disconnected => ToolError::new(
            ErrorCode::AppNotRunning,
            "The author disconnected this agent from the Novelist editor.",
        )
        .with_hint("Editor tools stay off until this MCP server restarts. Document tools keep working on the files on disk, and Novelist shows those edits as external changes."),
        BridgeError::Uncertain => outcome_unknown("Novelist did not confirm the change"),
        BridgeError::Remote { code, message } => match code.as_str() {
            "stale" => ToolError::version_conflict(None).with_hint(
                "The author edited the document meanwhile. Call read_document again and redo the edit.",
            ),
            "unresolved_conflict" => ToolError::new(ErrorCode::UnresolvedConflict, message)
                .with_hint("The author must first choose a version in Novelist's external-change dialog."),
            "editor_busy" | "app_busy" => ToolError::new(ErrorCode::EditorBusy, message)
                .with_hint("The author is typing or the editor is busy; retry in a few seconds."),
            "not_saved" => ToolError::new(ErrorCode::NotSaved, message).with_hint(
                "The change is in the author's open editor but not on disk. Do not repeat it: tell the author, who can keep it (it saves with their next save) or undo it with Cmd/Ctrl+Z. It is not in list_agent_changes.",
            ),
            "outcome_unknown" => outcome_unknown(&message),
            "not_open" => ToolError::new(ErrorCode::NotFound, message)
                .with_hint("The document is no longer open; call get_editor_state again."),
            "no_selection" | "selection_mismatch" | "invalid_request" | "not_editable" => {
                ToolError::invalid(message)
            }
            _ => ToolError::internal(format!("The editor could not apply the change: {message}")),
        },
    }
}

fn outcome_unknown(message: &str) -> ToolError {
    ToolError::new(ErrorCode::OutcomeUnknown, format!("{message}; it may or may not have been applied."))
        .with_hint("Call read_document (or get_editor_state) to see whether the change is there before trying again.")
}

/// Windows from the bridge `state`, or `None` when the bridge is off.
async fn windows(call: &Call<'_>) -> Option<Vec<Value>> {
    let bridge = call.server.bridge.as_ref()?;
    let state = bridge.request("state", json!({})).await.ok()?;
    Some(state["windows"].as_array().cloned().unwrap_or_default())
}

/// The best window/tab showing `abs`: the focused window's active tab
/// first, then any active tab, then any tab.
fn pick_tab(windows: &[Value], abs: &Path) -> Option<(String, Value)> {
    let target = nfc(abs);
    let mut best: Option<(u8, String, Value)> = None;
    for window in windows {
        let label = window["label"].as_str().unwrap_or_default();
        let focused = window["focused"].as_bool().unwrap_or(false);
        for tab in window["tabs"].as_array().into_iter().flatten() {
            if tab["canonical"].as_str() != Some(target.as_str()) {
                continue;
            }
            let active = tab["active"].as_bool().unwrap_or(false);
            let rank = match (focused, active) {
                (true, true) => 3,
                (_, true) => 2,
                _ => 1,
            };
            if best.as_ref().is_none_or(|(r, _, _)| rank > *r) {
                best = Some((rank, label.to_string(), tab.clone()));
            }
        }
    }
    best.map(|(_, label, tab)| (label, tab))
}

/// Read `resolved` from an editor tab, if one has it open and editable.
/// With `for_write`, a tab with a pending external-change choice is an
/// error (`unresolved_conflict`); a read just falls back to the disk.
pub async fn open_doc(
    call: &Call<'_>,
    resolved: &Resolved,
    for_write: bool,
) -> ToolResult<Option<OpenDoc>> {
    let Some(windows) = windows(call).await else {
        return Ok(None);
    };
    let Some((window, tab)) = pick_tab(&windows, &resolved.abs) else {
        return Ok(None);
    };
    if !tab["editable"].as_bool().unwrap_or(false) {
        return Ok(None);
    }
    if tab["conflict"].as_bool().unwrap_or(false) {
        if !for_write {
            return Ok(None);
        }
        return Err(map_bridge_error(BridgeError::Remote {
            code: "unresolved_conflict".into(),
            message: format!(
                "{} has an unresolved external change in Novelist",
                resolved.rel
            ),
        }));
    }
    let path = tab["path"].as_str().unwrap_or_default().to_string();
    let bridge = call.server.bridge.as_ref().expect("windows() checked");
    let doc = match bridge
        .request("read", json!({ "window": window, "path": path }))
        .await
    {
        Ok(doc) => doc,
        Err(BridgeError::Remote { code, .. }) if code == "not_open" || code == "not_editable" => {
            return Ok(None)
        }
        Err(BridgeError::Unavailable | BridgeError::Disconnected) => return Ok(None),
        Err(error) => return Err(map_bridge_error(error)),
    };
    Ok(Some(OpenDoc {
        window,
        path,
        text: doc["text"].as_str().unwrap_or_default().to_string(),
        token: doc["token"].as_str().unwrap_or_default().to_string(),
        dirty: doc["dirty"].as_bool().unwrap_or(false),
    }))
}

/// One CodeMirror change turning `old` into `new`, in UTF-16 offsets.
pub fn single_change(old: &str, new: &str) -> Value {
    let old_chars: Vec<char> = old.chars().collect();
    let new_chars: Vec<char> = new.chars().collect();
    let prefix = old_chars
        .iter()
        .zip(&new_chars)
        .take_while(|(a, b)| a == b)
        .count();
    let max_suffix = old_chars.len().min(new_chars.len()) - prefix;
    let suffix = old_chars
        .iter()
        .rev()
        .zip(new_chars.iter().rev())
        .take(max_suffix)
        .take_while(|(a, b)| a == b)
        .count();
    let utf16 = |chars: &[char]| chars.iter().map(|c| c.len_utf16()).sum::<usize>();
    let from = utf16(&old_chars[..prefix]);
    let to = from + utf16(&old_chars[prefix..old_chars.len() - suffix]);
    let insert: String = new_chars[prefix..new_chars.len() - suffix].iter().collect();
    json!({ "from": from, "to": to, "insert": insert })
}

/// Save the author's unsaved text (if any) and return the disk bytes that
/// become the undo pre-image.
async fn settle_pre_image(
    call: &Call<'_>,
    doc: &OpenDoc,
    resolved: &Resolved,
) -> ToolResult<Vec<u8>> {
    let bridge = call
        .server
        .bridge
        .as_ref()
        .ok_or_else(|| map_bridge_error(BridgeError::Unavailable))?;
    if doc.dirty {
        bridge
            .request("save", json!({ "window": doc.window, "path": doc.path }))
            .await
            .map_err(map_bridge_error)?;
    }
    super::tools::read_raw(resolved).await
}

/// Journal an editor-applied change whose pre-image blob is staged as `id`.
fn record_modify(
    call: &Call<'_>,
    project: &Project,
    resolved: &Resolved,
    id: &str,
    pre: &[u8],
    post: &[u8],
) -> ToolResult<String> {
    let post_hash = textio::version_of(post);
    let mut entry = call.entry(id, Kind::Modify, &resolved.rel);
    entry.pre_hash = Some(textio::version_of(pre));
    entry.post_hash = Some(post_hash.clone());
    entry.blob = true;
    call.record(project, &entry)?;
    Ok(post_hash)
}

/// Replace an open document's text through the editor. `compute` turns the
/// editor text into the new text. `None` means "not open: use disk".
pub async fn replace_open_text(
    call: &Call<'_>,
    project: &Project,
    resolved: &Resolved,
    base_version: &str,
    compute: impl FnOnce(&str) -> ToolResult<(String, Value)>,
) -> ToolResult<Option<Value>> {
    let Some(doc) = open_doc(call, resolved, true).await? else {
        return Ok(None);
    };
    let (_, file) = super::tools::read_text(resolved).await?;
    let editor = editor_version(&doc.text);
    let base = base_version.trim();
    let accepted = base == editor || (!doc.dirty && base == file.version);
    if !accepted {
        let current = if doc.dirty {
            editor
        } else {
            file.version.clone()
        };
        return Err(ToolError::version_conflict(Some(&current)));
    }
    let (new_text, extra) = compute(&doc.text)?;
    if new_text == doc.text {
        let mut result =
            json!({ "path": resolved.rel, "version": base, "unchanged": true, "source": "editor" });
        merge(&mut result, extra);
        return Ok(Some(result));
    }
    textio::validate_structured(&resolved.rel, &new_text)?;
    textio::check_file_size(new_text.len() as u64, &resolved.rel)?;
    // Refuse before touching anything if the file's encoding cannot hold it.
    file.encode(&file.to_file_style(&new_text))?;

    let pre = settle_pre_image(call, &doc, resolved).await?;
    let journal = call.journal(project);
    let id = Journal::new_id();
    journal
        .stage_blob(&id, &pre)
        .map_err(|error| ToolError::internal(format!("Cannot save the undo copy: {error}")))?;
    let bridge = call
        .server
        .bridge
        .as_ref()
        .expect("open_doc used the bridge");
    let applied = bridge
        .request(
            "apply",
            json!({
                "window": doc.window,
                "path": doc.path,
                "token": doc.token,
                "changes": [single_change(&doc.text, &new_text)],
            }),
        )
        .await;
    if let Err(error) = applied {
        journal.discard_blob(&id);
        return Err(map_bridge_error(error));
    }
    let post = super::tools::read_raw(resolved).await?;
    let version = record_modify(call, project, resolved, &id, &pre, &post)?;
    let mut result = json!({
        "path": resolved.rel,
        "version": version,
        "change_id": id,
        "source": "editor",
        "words_delta": words(&new_text) as i64 - words(&doc.text) as i64,
    });
    merge(&mut result, extra);
    Ok(Some(result))
}

fn merge(target: &mut Value, extra: Value) {
    if let (Some(target), Value::Object(extra)) = (target.as_object_mut(), extra) {
        target.extend(extra);
    }
}

/// Map a path a window opened to `(project, resolved)` within scope.
fn in_scope<'a>(call: &'a Call<'_>, canonical: &str) -> Option<(&'a Project, Resolved)> {
    for project in &call.server.scope.projects {
        let root = nfc(&project.root);
        let Some(rest) = canonical.strip_prefix(root.as_str()) else {
            continue;
        };
        let rel = rest.trim_start_matches(['/', '\\']);
        if rel.is_empty() || rel.len() == rest.len() && !rest.is_empty() {
            continue;
        }
        let rel = rel.replace('\\', "/");
        if let Ok(resolved) = scope::resolve(project, &rel, false) {
            if scope::is_text_name(&resolved.rel) {
                return Some((project, resolved));
            }
        }
    }
    None
}

const MAX_SELECTION_CHARS: usize = 20_000;

/// `get_editor_state`: windows, the active document and selection, limited
/// to documents inside the exposed projects.
pub async fn get_editor_state(call: &Call<'_>, _args: &Value) -> ToolResult<Value> {
    let bridge = call
        .server
        .bridge
        .as_ref()
        .ok_or_else(|| map_bridge_error(BridgeError::Unavailable))?;
    let state = bridge
        .request("state", json!({}))
        .await
        .map_err(map_bridge_error)?;
    let mut out = Vec::new();
    for window in state["windows"].as_array().into_iter().flatten() {
        let mut open = Vec::new();
        let mut active = Value::Null;
        for tab in window["tabs"].as_array().into_iter().flatten() {
            let Some((project, resolved)) =
                tab["canonical"].as_str().and_then(|c| in_scope(call, c))
            else {
                continue;
            };
            let entry = json!({
                "project": project.id,
                "path": resolved.rel,
                "dirty": tab["dirty"].as_bool().unwrap_or(false),
                "conflict": tab["conflict"].as_bool().unwrap_or(false),
                "editable": tab["editable"].as_bool().unwrap_or(false),
            });
            if tab["active"].as_bool().unwrap_or(false) && tab["path"] == window["active_path"] {
                let selection = &window["selection"];
                let mut active_doc = entry.clone();
                active_doc["cursor"] = window["cursor"].clone();
                if let Some(text) = selection["text"].as_str() {
                    let truncated = text.chars().count() > MAX_SELECTION_CHARS;
                    active_doc["selection"] = json!({
                        "text": text.chars().take(MAX_SELECTION_CHARS).collect::<String>(),
                        "from_line": selection["from_line"],
                        "to_line": selection["to_line"],
                        "truncated": truncated,
                    });
                } else {
                    active_doc["selection"] = Value::Null;
                }
                active = active_doc;
            }
            open.push(entry);
        }
        if open.is_empty() {
            continue;
        }
        out.push(json!({
            "window": window["label"],
            "focused": window["focused"].as_bool().unwrap_or(false),
            "active": active,
            "open_documents": open,
        }));
    }
    Ok(json!({ "windows": out }))
}

#[derive(serde::Deserialize)]
struct SelectionArgs {
    text: String,
    #[serde(default)]
    expected_selection: Option<String>,
    #[serde(default)]
    window: Option<String>,
}

/// `replace_selection` / `insert_at_cursor`.
pub async fn selection_edit(call: &Call<'_>, args: &Value, mode: &str) -> ToolResult<Value> {
    let parsed: SelectionArgs = super::tools::parse(args)?;
    textio::check_write_size(&parsed.text)?;
    let text = parsed.text.replace("\r\n", "\n");
    let bridge = call
        .server
        .bridge
        .as_ref()
        .ok_or_else(|| map_bridge_error(BridgeError::Unavailable))?;
    let state = bridge
        .request("state", json!({}))
        .await
        .map_err(map_bridge_error)?;
    let windows: Vec<Value> = state["windows"].as_array().cloned().unwrap_or_default();
    let chosen = match &parsed.window {
        Some(label) => windows.iter().find(|w| w["label"].as_str() == Some(label)),
        None => windows
            .iter()
            .find(|w| w["focused"].as_bool().unwrap_or(false))
            .or_else(|| windows.iter().find(|w| w["active_path"].is_string())),
    }
    .ok_or_else(|| {
        ToolError::new(
            ErrorCode::NotFound,
            "No Novelist window has a document open",
        )
        .with_hint("Call get_editor_state to see the open windows.")
    })?;
    let label = chosen["label"].as_str().unwrap_or_default().to_string();
    let active_path = chosen["active_path"]
        .as_str()
        .unwrap_or_default()
        .to_string();
    let active_tab = chosen["tabs"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|tab| {
            tab["path"].as_str() == Some(active_path.as_str())
                && tab["active"].as_bool() == Some(true)
        })
        .cloned()
        .ok_or_else(|| ToolError::new(ErrorCode::NotFound, "The window has no active document"))?;
    let (project, resolved) = active_tab["canonical"]
        .as_str()
        .and_then(|c| in_scope(call, c))
        .ok_or_else(|| {
            ToolError::not_in_scope("The active document is not in a project this server exposes")
        })?;
    if !active_tab["editable"].as_bool().unwrap_or(false) {
        return Err(ToolError::invalid(format!(
            "{} is not open in the text editor",
            resolved.rel
        )));
    }
    if active_tab["conflict"].as_bool().unwrap_or(false) {
        return Err(map_bridge_error(BridgeError::Remote {
            code: "unresolved_conflict".into(),
            message: format!(
                "{} has an unresolved external change in Novelist",
                resolved.rel
            ),
        }));
    }
    let doc = bridge
        .request("read", json!({ "window": label, "path": active_path }))
        .await
        .map_err(map_bridge_error)?;
    let open = OpenDoc {
        window: label.clone(),
        path: active_path.clone(),
        text: doc["text"].as_str().unwrap_or_default().to_string(),
        token: doc["token"].as_str().unwrap_or_default().to_string(),
        dirty: doc["dirty"].as_bool().unwrap_or(false),
    };
    if resolved.rel.ends_with(".kanban") || resolved.rel.ends_with(".canvas") {
        return Err(ToolError::invalid(
            "Structured files are edited with edit_document",
        ));
    }
    let pre = settle_pre_image(call, &open, &resolved).await?;
    let journal = call.journal(project);
    let id = Journal::new_id();
    journal
        .stage_blob(&id, &pre)
        .map_err(|error| ToolError::internal(format!("Cannot save the undo copy: {error}")))?;
    let applied = bridge
        .request(
            "selection_edit",
            json!({
                "window": label,
                "path": active_path,
                "token": open.token,
                "mode": mode,
                "text": text,
                "expected": parsed.expected_selection.map(|s| s.replace("\r\n", "\n")),
            }),
        )
        .await;
    let applied = match applied {
        Ok(value) => value,
        Err(error) => {
            journal.discard_blob(&id);
            return Err(map_bridge_error(error));
        }
    };
    let post = super::tools::read_raw(&resolved).await?;
    let version = record_modify(call, project, &resolved, &id, &pre, &post)?;
    Ok(json!({
        "project": project.id,
        "path": resolved.rel,
        "version": version,
        "change_id": id,
        "replaced": applied["replaced"],
        "words_delta": words(&text) as i64
            - words(applied["replaced"].as_str().unwrap_or_default()) as i64,
    }))
}

/// After a disk rename/move, let open tabs follow (best effort).
pub async fn notify_renamed(server: &super::McpServer, old_abs: &Path, new_abs: &Path) {
    if let Some(bridge) = server.bridge.as_ref() {
        let _ = bridge
            .request(
                "notify_renamed",
                json!({ "old": nfc(old_abs), "new": nfc(new_abs) }),
            )
            .await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn single_change_uses_utf16_offsets() {
        let change = single_change("第一章𠀀写作", "第一章𠀀改写作");
        // "第一章" is 3 UTF-16 units, "𠀀" a surrogate pair: 5.
        assert_eq!(change, json!({ "from": 5, "to": 5, "insert": "改" }));
        let change = single_change("aaa", "aa");
        assert_eq!(change, json!({ "from": 2, "to": 3, "insert": "" }));
        let change = single_change("abc", "xyz");
        assert_eq!(change, json!({ "from": 0, "to": 3, "insert": "xyz" }));
        let change = single_change("same", "same");
        assert_eq!(change, json!({ "from": 4, "to": 4, "insert": "" }));
    }

    #[test]
    fn editor_versions_differ_from_disk_versions() {
        let v = editor_version("text");
        assert!(v.starts_with('e'));
        assert_eq!(v.len(), 32);
        assert_ne!(v, textio::version_of(b"text"));
    }
}
