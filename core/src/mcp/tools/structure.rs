//! Structure tools: folders, rename/move, Trash, open in the app.

use super::{parse, Call};
use crate::mcp::errors::{ErrorCode, ToolError, ToolResult};
use crate::mcp::journal::{Journal, Kind, MAX_DELETE_PREIMAGE};
use crate::mcp::scope::{self, EntryKind, Project, Resolved};
use crate::mcp::textio;
use crate::mcp::McpServer;
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::Path;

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

#[derive(Deserialize)]
struct PathArgs {
    path: String,
}

pub async fn create_folder(call: &Call<'_>, args: &Value) -> ToolResult<Value> {
    let project = call.project(args)?;
    let parsed: PathArgs = parse(&without_project(args))?;
    let resolved = scope::resolve(project, &parsed.path, false)?;
    resolved.require_creatable()?;
    tokio::fs::create_dir(&resolved.abs).await?;
    let id = Journal::new_id();
    call.record(project, &call.entry(&id, Kind::Mkdir, &resolved.rel))?;
    Ok(json!({ "path": resolved.rel, "change_id": id }))
}

fn parent_rel(rel: &str) -> &str {
    rel.rsplit_once('/').map_or("", |(parent, _)| parent)
}

/// True when two paths name one directory entry (a case- or
/// normalization-only rename on an insensitive volume).
fn same_entry(a: &Path, b: &Path) -> bool {
    let (Ok(left), Ok(right)) = (std::fs::symlink_metadata(a), std::fs::symlink_metadata(b)) else {
        return false;
    };
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        left.dev() == right.dev() && left.ino() == right.ino()
    }
    #[cfg(not(unix))]
    {
        let _ = (left, right);
        matches!((a.canonicalize(), b.canonicalize()), (Ok(x), Ok(y)) if x == y)
    }
}

/// Rename within a folder or move to another folder (not both). Returns the
/// final project-relative path and any metadata-migration warnings.
pub async fn perform_move(
    server: &McpServer,
    project: &Project,
    from: &Resolved,
    to: &Resolved,
) -> ToolResult<(String, Vec<String>)> {
    from.require_existing()?;
    if from.rel.is_empty() {
        return Err(ToolError::invalid("The project root cannot be moved"));
    }
    let case_only =
        matches!(to.kind, EntryKind::File | EntryKind::Dir) && same_entry(&from.abs, &to.abs);
    if !case_only {
        to.require_creatable()?;
    }
    if to.rel == from.rel {
        return Err(ToolError::invalid("from and to are the same path"));
    }
    let root = project.root.to_string_lossy().into_owned();
    let result = if parent_rel(&from.rel) == parent_rel(&to.rel) {
        crate::commands::file::rename_item_inner(
            root,
            from.abs.to_string_lossy().into_owned(),
            to.name().to_string(),
            Some(false),
            &server.encodings,
        )
        .await?
    } else if from.name() == to.name() {
        if to.rel.starts_with(&format!("{}/", from.rel)) {
            return Err(ToolError::invalid("A folder cannot be moved into itself"));
        }
        let target_dir = to
            .abs
            .parent()
            .ok_or_else(|| ToolError::invalid("Bad target path"))?;
        crate::commands::file::move_item_inner(
            root,
            from.abs.to_string_lossy().into_owned(),
            target_dir.to_string_lossy().into_owned(),
            &server.encodings,
        )
        .await?
    } else {
        return Err(ToolError::invalid(
            "Rename and move in two steps: either keep the folder (rename) or keep the name (move).",
        ));
    };
    let new_rel = project
        .rel_of(Path::new(&result.new_path))
        .unwrap_or_else(|| to.rel.clone());
    // Open tabs follow the rename when the editor bridge is on.
    let new_abs = new_rel
        .split('/')
        .fold(project.root.clone(), |path, part| path.join(part));
    crate::mcp::live::notify_renamed(server, &from.abs, &new_abs).await;
    Ok((new_rel, result.migration.errors))
}

#[derive(Deserialize)]
struct MoveArgs {
    from: String,
    to: String,
}

pub async fn move_item(call: &Call<'_>, args: &Value) -> ToolResult<Value> {
    let project = call.project(args)?;
    let parsed: MoveArgs = parse(&without_project(args))?;
    let from = scope::resolve(project, &parsed.from, false)?;
    let to = scope::resolve(project, &parsed.to, false)?;
    let (new_rel, warnings) = perform_move(call.server, project, &from, &to).await?;
    let id = Journal::new_id();
    let mut entry = call.entry(&id, Kind::Move, &from.rel);
    entry.to_path = Some(new_rel.clone());
    call.record(project, &entry)?;
    let mut value = json!({ "path": new_rel, "change_id": id });
    if !warnings.is_empty() {
        value["warnings"] = json!(warnings);
    }
    Ok(value)
}

/// Move `path` to the system Trash (a test directory in tests and debug
/// builds that set `NOVELIST_MCP_TRASH_DIR`).
pub async fn move_to_trash(server: &McpServer, path: &Path) -> ToolResult<()> {
    if let Some(dir) = server.trash_dir.clone() {
        let name = path
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_default();
        std::fs::create_dir_all(&dir)?;
        let target = dir.join(format!("{}-{name}", Journal::new_id()));
        tokio::fs::rename(path, target).await?;
        return Ok(());
    }
    let path = path.to_path_buf();
    tokio::task::spawn_blocking(move || {
        #[allow(unused_mut)]
        let mut context = trash::TrashContext::default();
        // NSFileManager needs no Automation permission and makes no sound;
        // the default Finder method asks to control Finder.
        #[cfg(target_os = "macos")]
        {
            use trash::macos::{DeleteMethod, TrashContextExtMacos};
            context.set_delete_method(DeleteMethod::NsFileManager);
        }
        context.delete(&path)
    })
    .await
    .map_err(|error| ToolError::internal(error.to_string()))?
    .map_err(|error| {
        ToolError::internal(format!("Cannot move to the Trash: {error}"))
            .with_hint("Nothing was deleted.")
    })
}

pub async fn delete_item(call: &Call<'_>, args: &Value) -> ToolResult<Value> {
    let project = call.project(args)?;
    let parsed: PathArgs = parse(&without_project(args))?;
    let resolved = scope::resolve(project, &parsed.path, false)?;
    resolved.require_existing()?;
    let journal = call.journal(project);
    let id = Journal::new_id();
    let mut entry = call.entry(&id, Kind::Delete, &resolved.rel);
    if resolved.kind == EntryKind::File {
        let len = tokio::fs::metadata(&resolved.abs).await?.len();
        if len <= MAX_DELETE_PREIMAGE {
            let bytes = tokio::fs::read(&resolved.abs).await?;
            journal.stage_blob(&id, &bytes).map_err(|error| {
                ToolError::internal(format!("Cannot save the undo copy: {error}"))
            })?;
            entry.pre_hash = Some(textio::version_of(&bytes));
            entry.blob = true;
        }
    }
    if let Err(error) = move_to_trash(call.server, &resolved.abs).await {
        journal.discard_blob(&id);
        return Err(error);
    }
    crate::services::file_tree_meta::remove_deleted_path(&project.root, &resolved.abs).await;
    let revertable = entry.blob;
    call.record(project, &entry)?;
    Ok(json!({
        "path": resolved.rel,
        "change_id": id,
        "trashed": true,
        "revertable": revertable,
    }))
}

#[derive(Deserialize)]
struct OpenArgs {
    path: String,
    #[serde(default)]
    line: Option<u32>,
}

/// Arguments for the app's existing CLI (`novelist [-g FILE:LINE] FILE`),
/// which forwards to a running instance through single-instance.
pub fn open_args(abs: &Path, line: Option<u32>) -> Vec<String> {
    let path = abs.to_string_lossy().into_owned();
    match line {
        Some(line) => vec!["-g".into(), format!("{path}:{line}")],
        None => vec![path],
    }
}

pub async fn open_in_editor(call: &Call<'_>, args: &Value) -> ToolResult<Value> {
    let project = call.project(args)?;
    let parsed: OpenArgs = parse(&without_project(args))?;
    let resolved = scope::resolve(project, &parsed.path, false)?;
    resolved.require_file()?;
    let argv = open_args(&resolved.abs, parsed.line);
    if let Some(recorded) = &call.server.launches {
        recorded.lock().expect("launch log").push(argv);
        return Ok(json!({ "launched": true }));
    }
    let exe = std::env::current_exe()
        .map_err(|error| ToolError::internal(format!("Cannot find the Novelist app: {error}")))?;
    let mut command = std::process::Command::new(exe);
    command
        .args(&argv)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    // Detach so the app outlives this server and the agent's process group.
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        command.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        command.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
    }
    let mut child = command.spawn().map_err(|error| {
        ToolError::new(
            ErrorCode::Internal,
            format!("Cannot start Novelist: {error}"),
        )
    })?;
    // Reap the forwarding process when it exits; the GUI keeps running.
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(json!({ "launched": true }))
}
