//! `list_agent_changes` and `revert_agent_change`.
//!
//! Undo never overwrites anything changed since: each kind has a condition
//! (below) and returns `version_conflict` / `not_revertable` when it fails.
//! An undo is recorded as an ordinary change with `reverts` set, so it can be
//! undone in turn.
//!
//! | kind   | condition                          | action                    |
//! |--------|------------------------------------|---------------------------|
//! | modify | file version == post_hash          | write the pre-image back  |
//! | create | file version == post_hash          | move to Trash             |
//! | move   | target exists, source path free    | move/rename back          |
//! | mkdir  | folder empty                       | remove the folder         |
//! | rmdir  | path free                          | create the folder         |
//! | delete | pre-image kept, path free          | recreate from pre-image   |

use super::structure::{move_to_trash, perform_move};
use super::{parse, replace_bytes, Call};
use crate::mcp::errors::{ErrorCode, ToolError, ToolResult};
use crate::mcp::journal::{Entry, Journal, Kind, MAX_DELETE_PREIMAGE};
use crate::mcp::scope::{self, EntryKind, Project};
use crate::mcp::textio;
use serde::Deserialize;
use serde_json::{json, Value};

fn without_project(args: &Value) -> Value {
    let mut args = if args.is_object() {
        args.clone()
    } else {
        json!({})
    };
    if let Some(object) = args.as_object_mut() {
        object.remove("project");
    }
    args
}

fn not_revertable(message: impl Into<String>) -> ToolError {
    ToolError::new(ErrorCode::NotRevertable, message)
}

/// `bytes` (just read from disk) must still be what `entry` produced.
fn require_post_image(entry: &Entry, bytes: &[u8]) -> ToolResult<()> {
    let current = textio::version_of(bytes);
    if entry.post_hash.as_deref() != Some(current.as_str()) {
        return Err(ToolError::version_conflict(Some(&current)).with_hint(
            "The file changed after this change; edit it directly instead of undoing.",
        ));
    }
    Ok(())
}

async fn current_version(path: &std::path::Path) -> Option<String> {
    tokio::fs::read(path)
        .await
        .ok()
        .map(|bytes| textio::version_of(&bytes))
}

/// File versions already hashed during one call, so listing many changes to
/// one long chapter reads it once.
type VersionCache = std::collections::HashMap<std::path::PathBuf, Option<String>>;

/// Why `entry` cannot be undone right now, if it cannot.
async fn check(
    call: &Call<'_>,
    project: &Project,
    entry: &Entry,
    versions: &mut VersionCache,
) -> ToolResult<()> {
    let journal = call.journal(project);
    let path = scope::resolve(project, &entry.path, false)?;
    match entry.kind {
        Kind::Modify | Kind::Create => {
            if path.kind != EntryKind::File {
                return Err(not_revertable(format!("{} no longer exists", entry.path)));
            }
            let current = match versions.get(&path.abs) {
                Some(version) => version.clone(),
                None => {
                    let version = current_version(&path.abs).await;
                    versions.insert(path.abs.clone(), version.clone());
                    version
                }
            };
            if current != entry.post_hash {
                return Err(ToolError::version_conflict(current.as_deref()).with_hint(
                    "The file changed after this change; edit it directly instead of undoing.",
                ));
            }
            if entry.kind == Kind::Modify && !journal.has_blob(&entry.id) {
                return Err(not_revertable("The undo copy of this change was pruned"));
            }
        }
        Kind::Move => {
            let to = entry
                .to_path
                .as_deref()
                .ok_or_else(|| not_revertable("Incomplete record"))?;
            let target = scope::resolve(project, to, false)?;
            target
                .require_existing()
                .map_err(|_| not_revertable(format!("{to} no longer exists")))?;
            if path.kind != EntryKind::Missing {
                return Err(not_revertable(format!(
                    "{} is taken again; move it back by hand",
                    entry.path
                )));
            }
        }
        Kind::Mkdir => {
            if path.kind != EntryKind::Dir {
                return Err(not_revertable(format!("{} no longer exists", entry.path)));
            }
            let empty = std::fs::read_dir(&path.abs)?.next().is_none();
            if !empty {
                return Err(not_revertable(format!("{} is not empty", entry.path)));
            }
        }
        Kind::Rmdir | Kind::Delete => {
            match path.kind {
                EntryKind::Missing => {}
                EntryKind::MissingParent => {
                    return Err(not_revertable(format!(
                        "The folder of {} no longer exists",
                        entry.path
                    )))
                }
                _ => return Err(not_revertable(format!("{} exists again", entry.path))),
            }
            if entry.kind == Kind::Delete && !(entry.blob && journal.has_blob(&entry.id)) {
                return Err(not_revertable(
                    "No copy was kept (folders and files over 8 MiB); restore it from the system Trash.",
                ));
            }
        }
    }
    Ok(())
}

#[derive(Deserialize)]
struct ListArgs {
    #[serde(default)]
    limit: Option<usize>,
}

pub async fn list_agent_changes(call: &Call<'_>, args: &Value) -> ToolResult<Value> {
    let project = call.project(args)?;
    let parsed: ListArgs = parse(&without_project(args))?;
    let limit = parsed.limit.unwrap_or(50).clamp(1, 500);
    let entries = call.journal(project).entries()?;
    let mut changes = Vec::new();
    let mut versions = VersionCache::new();
    for entry in entries.iter().rev().take(limit) {
        let verdict = check(call, project, entry, &mut versions).await;
        let mut item = json!({
            "change_id": entry.id,
            "at": entry.at,
            "tool": entry.tool,
            "kind": entry.kind.as_str(),
            "path": entry.path,
            "revertable": verdict.is_ok(),
        });
        if let Some(to) = &entry.to_path {
            item["to_path"] = json!(to);
        }
        if let Some(reverts) = &entry.reverts {
            item["reverts"] = json!(reverts);
        }
        if let Some(client) = &entry.client {
            item["client"] = json!(client);
        }
        if let Err(error) = verdict {
            item["reason"] = json!(error.message);
        }
        changes.push(item);
    }
    Ok(json!({ "changes": changes, "total": entries.len() }))
}

#[derive(Deserialize)]
struct RevertArgs {
    change_id: String,
}

pub async fn revert_agent_change(call: &Call<'_>, args: &Value) -> ToolResult<Value> {
    let project = call.project(args)?;
    let parsed: RevertArgs = parse(&without_project(args))?;
    let journal = call.journal(project);
    let entry = journal.find(parsed.change_id.trim())?.ok_or_else(|| {
        ToolError::new(
            ErrorCode::NotFound,
            format!("No change {}", parsed.change_id),
        )
        .with_hint("Call list_agent_changes for valid ids.")
    })?;
    check(call, project, &entry, &mut VersionCache::new()).await?;
    let path = scope::resolve(project, &entry.path, false)?;
    let reverts = Some(entry.id.clone());

    match entry.kind {
        Kind::Modify => {
            // `check` hashed the file a moment ago; the author may have saved
            // since. These bytes become the write guard, so they must still be
            // what this change produced.
            let current = tokio::fs::read(&path.abs).await?;
            require_post_image(&entry, &current)?;
            let pre_image = journal.blob(&entry.id)?;
            let (version, change_id) =
                replace_bytes(call, project, &path, &current, pre_image, reverts).await?;
            Ok(json!({ "path": path.rel, "version": version, "change_id": change_id }))
        }
        Kind::Create => {
            let id = Journal::new_id();
            let mut record = call.entry(&id, Kind::Delete, &path.rel);
            let bytes = tokio::fs::read(&path.abs).await?;
            require_post_image(&entry, &bytes)?;
            if bytes.len() as u64 <= MAX_DELETE_PREIMAGE {
                journal.stage_blob(&id, &bytes)?;
                record.blob = true;
            }
            record.pre_hash = Some(textio::version_of(&bytes));
            record.reverts = reverts;
            if let Err(error) = move_to_trash(call.server, &path.abs).await {
                journal.discard_blob(&id);
                return Err(error);
            }
            crate::services::file_tree_meta::remove_deleted_path(&project.root, &path.abs).await;
            call.record(project, &record)?;
            Ok(json!({ "path": path.rel, "trashed": true, "change_id": id }))
        }
        Kind::Move => {
            let to = entry.to_path.as_deref().unwrap_or_default();
            let from = scope::resolve(project, to, false)?;
            let (new_rel, warnings) = perform_move(call.server, project, &from, &path).await?;
            let id = Journal::new_id();
            let mut record = call.entry(&id, Kind::Move, &from.rel);
            record.to_path = Some(new_rel.clone());
            record.reverts = reverts;
            call.record(project, &record)?;
            let mut value = json!({ "path": new_rel, "change_id": id });
            if !warnings.is_empty() {
                value["warnings"] = json!(warnings);
            }
            Ok(value)
        }
        Kind::Mkdir => {
            tokio::fs::remove_dir(&path.abs).await?;
            let id = Journal::new_id();
            let mut record = call.entry(&id, Kind::Rmdir, &path.rel);
            record.reverts = reverts;
            call.record(project, &record)?;
            Ok(json!({ "path": path.rel, "removed": true, "change_id": id }))
        }
        Kind::Rmdir => {
            tokio::fs::create_dir(&path.abs).await?;
            let id = Journal::new_id();
            let mut record = call.entry(&id, Kind::Mkdir, &path.rel);
            record.reverts = reverts;
            call.record(project, &record)?;
            Ok(json!({ "path": path.rel, "change_id": id }))
        }
        Kind::Delete => {
            let bytes = journal.blob(&entry.id)?;
            restore_new_file(&path.abs, &bytes).await?;
            crate::services::file_tree_meta::record_file_created_or_modified(&path.abs, true).await;
            let id = Journal::new_id();
            let mut record = call.entry(&id, Kind::Create, &path.rel);
            let version = textio::version_of(&bytes);
            record.post_hash = Some(version.clone());
            record.reverts = reverts;
            call.record(project, &record)?;
            Ok(json!({ "path": path.rel, "version": version, "change_id": id }))
        }
    }
}

/// Create `path` with `bytes` atomically, failing if it exists.
async fn restore_new_file(path: &std::path::Path, bytes: &[u8]) -> ToolResult<()> {
    let path = path.to_path_buf();
    let bytes = bytes.to_vec();
    tokio::task::spawn_blocking(move || -> ToolResult<()> {
        use std::io::Write;
        let parent = path
            .parent()
            .ok_or_else(|| ToolError::invalid("Bad path"))?;
        let mut temp = tempfile::Builder::new()
            .prefix(".novelist-restore-")
            .suffix(".novelist-tmp")
            .tempfile_in(parent)?;
        temp.write_all(&bytes)?;
        temp.as_file().sync_all()?;
        temp.persist_noclobber(&path).map_err(|error| {
            if error.error.kind() == std::io::ErrorKind::AlreadyExists {
                not_revertable("The path is taken again")
            } else {
                ToolError::from(error.error)
            }
        })?;
        Ok(())
    })
    .await
    .map_err(|error| ToolError::internal(error.to_string()))?
}
