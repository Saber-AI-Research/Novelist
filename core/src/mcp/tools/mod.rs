//! Tool table and shared plumbing. Each tool takes JSON arguments and
//! returns JSON; the rmcp adapter in `server.rs` only translates.

pub mod history;
pub mod read;
pub mod structure;
pub mod write;

use super::errors::{ToolError, ToolResult};
use super::journal::{Entry, Journal, Kind};
use super::scope::{Mode, Project, Resolved};
use super::textio::{self, TextFile};
use super::McpServer;
use serde::de::DeserializeOwned;
use serde_json::{json, Value};

pub struct ToolSpec {
    pub name: &'static str,
    pub title: &'static str,
    pub mode: Mode,
    pub read_only: bool,
    pub destructive: bool,
    pub idempotent: bool,
    pub description: &'static str,
    pub schema: fn() -> Value,
}

fn project_prop() -> Value {
    json!({
        "type": "string",
        "description": "Project id from list_projects. Optional when only one project is available."
    })
}

fn schema(properties: Value, required: &[&str]) -> Value {
    let mut props = properties;
    props["project"] = project_prop();
    json!({
        "type": "object",
        "properties": props,
        "required": required,
        "additionalProperties": false
    })
}

const PATH_HELP: &str = "Project-relative path with forward slashes, e.g. \"卷一/第一章.md\".";

pub static TOOLS: &[ToolSpec] = &[
    ToolSpec {
        name: "list_projects",
        title: "List projects",
        mode: Mode::ReadOnly,
        read_only: true,
        destructive: false,
        idempotent: true,
        description: "List the Novelist projects this server can access, and the access mode. Start here when more than one project may be open.",
        schema: || json!({"type": "object", "properties": {}, "additionalProperties": false}),
    },
    ToolSpec {
        name: "get_project_overview",
        title: "Project overview",
        mode: Mode::ReadOnly,
        read_only: true,
        destructive: false,
        idempotent: true,
        description: "The project's files in the author's sidebar order (chapter order), with CJK-aware word counts and modification times, plus totals and today's word count. Call this before reading or editing so you know the structure. Folders deeper than `depth` are listed with `collapsed: true`. In very large projects word counting stops at a reading budget and `words_truncated` is true.",
        schema: || schema(json!({
            "path": {"type": "string", "description": "Folder to list; the project root when omitted."},
            "depth": {"type": "integer", "minimum": 1, "maximum": 10, "default": 3}
        }), &[]),
    },
    ToolSpec {
        name: "read_document",
        title: "Read document",
        mode: Mode::ReadOnly,
        read_only: true,
        destructive: false,
        idempotent: true,
        description: "Read a text document (md, markdown, txt, json, jsonl, csv, kanban, canvas). Returns the text, its `version` (pass it to edit_document/write_document), word count and encoding. Long documents are paged by character offset: when `truncated` is true, call again with `offset: next_offset`. CRLF files are shown with \\n line endings; edits are converted back automatically. If the document is open in Novelist with unsaved changes (editor bridge on), the editor's text is returned with `source: \"editor\"`.",
        schema: || schema(json!({
            "path": {"type": "string", "description": PATH_HELP},
            "offset": {"type": "integer", "minimum": 0, "default": 0, "description": "Character offset to start from."},
            "limit": {"type": "integer", "minimum": 1, "maximum": 200000, "default": 40000, "description": "Maximum characters to return."}
        }), &["path"]),
    },
    ToolSpec {
        name: "get_outline",
        title: "Document outline",
        mode: Mode::ReadOnly,
        read_only: true,
        destructive: false,
        idempotent: true,
        description: "Markdown headings of a document with their character offsets and the word count of each section. Use it to jump into long chapters with read_document offsets.",
        schema: || schema(json!({"path": {"type": "string", "description": PATH_HELP}}), &["path"]),
    },
    ToolSpec {
        name: "search_project",
        title: "Search project",
        mode: Mode::ReadOnly,
        read_only: true,
        destructive: false,
        idempotent: true,
        description: "Case-insensitive plain-text search across the project's text documents, in sidebar order. Returns matching lines (shortened around the match when long) with 1-based line numbers and character offsets of the match within `text`.",
        schema: || schema(json!({
            "query": {"type": "string", "minLength": 1},
            "path_prefix": {"type": "string", "description": "Limit the search to this folder or file."},
            "limit": {"type": "integer", "minimum": 1, "maximum": 200, "default": 50}
        }), &["query"]),
    },
    ToolSpec {
        name: "get_writing_stats",
        title: "Writing statistics",
        mode: Mode::ReadOnly,
        read_only: true,
        destructive: false,
        idempotent: true,
        description: "The author's writing statistics recorded by the Novelist app: words written per day for the last 30 days, streak, today's progress and the daily goal.",
        schema: || schema(json!({}), &[]),
    },
    ToolSpec {
        name: "list_snapshots",
        title: "List snapshots",
        mode: Mode::ReadOnly,
        read_only: true,
        destructive: false,
        idempotent: true,
        description: "Snapshots the author took of this project in Novelist (read-only; restoring is done in the app).",
        schema: || schema(json!({}), &[]),
    },
    ToolSpec {
        name: "list_agent_changes",
        title: "List agent changes",
        mode: Mode::ReadOnly,
        read_only: true,
        destructive: false,
        idempotent: true,
        description: "Changes made through this server (by any agent session), newest first, and whether each can still be undone with revert_agent_change.",
        schema: || schema(json!({"limit": {"type": "integer", "minimum": 1, "maximum": 500, "default": 50}}), &[]),
    },
    ToolSpec {
        name: "create_document",
        title: "Create document",
        mode: Mode::Write,
        read_only: false,
        destructive: false,
        idempotent: false,
        description: "Create a new text document. The folder must exist (use create_folder). Fails if the file exists; to change an existing file use edit_document. Returns the new file's `version`.",
        schema: || schema(json!({
            "path": {"type": "string", "description": PATH_HELP},
            "content": {"type": "string", "description": "Full text of the new document."}
        }), &["path", "content"]),
    },
    ToolSpec {
        name: "edit_document",
        title: "Edit document",
        mode: Mode::Write,
        read_only: false,
        destructive: false,
        idempotent: false,
        description: "Preferred way to change a document: replace exact passages. Each `old_text` must occur exactly once (include enough surrounding text) unless `replace_all` is true. Edits apply in order and all-or-nothing. `base_version` is the version from your last read; if the file changed since, you get version_conflict and should re-read. Keep the author's punctuation (full-width ，。「」), paragraph indentation and formatting. Every edit is recorded and can be undone with revert_agent_change. When the document is open in Novelist and the editor bridge is on, the edit is applied in the editor as one undoable step and saved (`source: \"editor\"`).",
        schema: || schema(json!({
            "path": {"type": "string", "description": PATH_HELP},
            "base_version": {"type": "string"},
            "edits": {
                "type": "array",
                "minItems": 1,
                "items": {
                    "type": "object",
                    "properties": {
                        "old_text": {"type": "string", "minLength": 1},
                        "new_text": {"type": "string"},
                        "replace_all": {"type": "boolean", "default": false}
                    },
                    "required": ["old_text", "new_text"],
                    "additionalProperties": false
                }
            }
        }), &["path", "base_version", "edits"]),
    },
    ToolSpec {
        name: "write_document",
        title: "Rewrite document",
        mode: Mode::Write,
        read_only: false,
        destructive: false,
        idempotent: false,
        description: "Replace the whole text of an existing document. Prefer edit_document for partial changes. Requires `base_version` from read_document. Encoding, BOM and line endings of the file are kept.",
        schema: || schema(json!({
            "path": {"type": "string", "description": PATH_HELP},
            "content": {"type": "string"},
            "base_version": {"type": "string"}
        }), &["path", "content", "base_version"]),
    },
    ToolSpec {
        name: "create_folder",
        title: "Create folder",
        mode: Mode::Write,
        read_only: false,
        destructive: false,
        idempotent: false,
        description: "Create a folder (e.g. a new volume). Its parent folder must exist.",
        schema: || schema(json!({"path": {"type": "string", "description": PATH_HELP}}), &["path"]),
    },
    ToolSpec {
        name: "move_item",
        title: "Rename or move",
        mode: Mode::Write,
        read_only: false,
        destructive: false,
        idempotent: false,
        description: "Rename a file or folder within its folder, or move it to another folder keeping its name. Doing both at once is rejected: rename and move in two calls. Novelist's per-file metadata (drafts, publish state) follows the file.",
        schema: || schema(json!({
            "from": {"type": "string", "description": PATH_HELP},
            "to": {"type": "string", "description": "New project-relative path."}
        }), &["from", "to"]),
    },
    ToolSpec {
        name: "revert_agent_change",
        title: "Undo agent change",
        mode: Mode::Write,
        read_only: false,
        destructive: false,
        idempotent: false,
        description: "Undo one change listed by list_agent_changes. Refuses (version_conflict / not_revertable) rather than overwrite anything changed since; the undo is itself recorded and can be undone.",
        schema: || schema(json!({"change_id": {"type": "string"}}), &["change_id"]),
    },
    ToolSpec {
        name: "open_in_editor",
        title: "Open in Novelist",
        mode: Mode::Write,
        read_only: false,
        destructive: false,
        idempotent: true,
        description: "Open a document in the Novelist app for the author, optionally at a line. Starts the app if needed.",
        schema: || schema(json!({
            "path": {"type": "string", "description": PATH_HELP},
            "line": {"type": "integer", "minimum": 1}
        }), &["path"]),
    },
    ToolSpec {
        name: "delete_item",
        title: "Move to Trash",
        mode: Mode::Full,
        read_only: false,
        destructive: true,
        idempotent: false,
        description: "Move a file or folder to the system Trash (never deleted permanently). Files up to 8 MiB can also be restored with revert_agent_change. Only available with --mode full.",
        schema: || schema(json!({"path": {"type": "string", "description": PATH_HELP}}), &["path"]),
    },
    ToolSpec {
        name: "get_editor_state",
        title: "Editor state",
        mode: Mode::ReadOnly,
        read_only: true,
        destructive: false,
        idempotent: true,
        description: "What the author has open in the running Novelist app: windows, open documents (unsaved changes, conflicts), the active document's cursor and selected text. Only documents inside the exposed projects are shown. Needs Novelist running with Settings → Editor → Allow agents to use the editor; otherwise fails with app_not_running.",
        schema: || json!({"type": "object", "properties": {}, "additionalProperties": false}),
    },
    ToolSpec {
        name: "replace_selection",
        title: "Replace selection",
        mode: Mode::Write,
        read_only: false,
        destructive: false,
        idempotent: false,
        description: "Replace the author's current selection in the active Novelist editor with `text`, as one undoable edit (the author can press Cmd/Ctrl+Z), then save. Pass `expected_selection` (the selected text from get_editor_state) so the edit is refused if the author changed the selection meanwhile. Recorded for revert_agent_change. Needs the editor bridge (see get_editor_state).",
        schema: || json!({
            "type": "object",
            "properties": {
                "text": {"type": "string"},
                "expected_selection": {"type": "string", "description": "The selection you are replacing, as returned by get_editor_state."},
                "window": {"type": "string", "description": "Window from get_editor_state; the focused window when omitted."}
            },
            "required": ["text"],
            "additionalProperties": false
        }),
    },
    ToolSpec {
        name: "insert_at_cursor",
        title: "Insert at cursor",
        mode: Mode::Write,
        read_only: false,
        destructive: false,
        idempotent: false,
        description: "Insert `text` at the cursor of the active Novelist editor (replacing nothing), as one undoable edit, then save. Recorded for revert_agent_change. Needs the editor bridge (see get_editor_state).",
        schema: || json!({
            "type": "object",
            "properties": {
                "text": {"type": "string"},
                "window": {"type": "string", "description": "Window from get_editor_state; the focused window when omitted."}
            },
            "required": ["text"],
            "additionalProperties": false
        }),
    },
];

pub fn spec(name: &str) -> Option<&'static ToolSpec> {
    TOOLS.iter().find(|spec| spec.name == name)
}

/// One tool invocation.
pub struct Call<'a> {
    pub server: &'a McpServer,
    pub client: Option<&'a str>,
    pub tool: &'static str,
}

impl<'a> Call<'a> {
    pub fn project(&self, args: &Value) -> ToolResult<&'a Project> {
        self.server
            .scope
            .project(args.get("project").and_then(Value::as_str))
    }

    pub fn journal(&self, project: &Project) -> Journal {
        Journal::for_project(&self.server.data_home, &project.root)
    }

    pub fn entry(&self, id: &str, kind: Kind, path: &str) -> Entry {
        Entry {
            id: id.to_string(),
            at: super::now_iso(),
            session: self.server.session.clone(),
            client: self.client.map(str::to_string),
            tool: self.tool.to_string(),
            kind,
            path: path.to_string(),
            to_path: None,
            pre_hash: None,
            post_hash: None,
            blob: false,
            reverts: None,
        }
    }

    /// Record a completed change. The change already happened, so a journal
    /// failure is reported but does not undo it.
    pub fn record(&self, project: &Project, entry: &Entry) -> ToolResult<()> {
        self.journal(project).append(entry).map_err(|error| {
            ToolError::internal(format!(
                "The change was made but could not be recorded for undo: {error}"
            ))
        })
    }
}

pub fn parse<T: DeserializeOwned>(args: &Value) -> ToolResult<T> {
    let value = if args.is_null() {
        json!({})
    } else {
        args.clone()
    };
    serde_json::from_value(value)
        .map_err(|error| ToolError::invalid(format!("Bad arguments: {error}")))
}

/// Read a document's raw bytes, enforcing the size limit.
pub async fn read_raw(resolved: &Resolved) -> ToolResult<Vec<u8>> {
    resolved.require_file()?;
    let len = tokio::fs::metadata(&resolved.abs).await?.len();
    textio::check_file_size(len, &resolved.rel)?;
    Ok(tokio::fs::read(&resolved.abs).await?)
}

pub async fn read_text(resolved: &Resolved) -> ToolResult<(Vec<u8>, TextFile)> {
    super::scope::require_text_name(&resolved.rel)?;
    let bytes = read_raw(resolved).await?;
    let file = TextFile::decode(&bytes);
    Ok((bytes, file))
}

/// Replace a file's bytes with journaling: pre-image first, guarded atomic
/// write second, record last. Returns `(new_version, change_id)`.
pub async fn replace_bytes(
    call: &Call<'_>,
    project: &Project,
    resolved: &Resolved,
    original: &[u8],
    new_bytes: Vec<u8>,
    reverts: Option<String>,
) -> ToolResult<(String, String)> {
    let journal = call.journal(project);
    let id = Journal::new_id();
    journal
        .stage_blob(&id, original)
        .map_err(|error| ToolError::internal(format!("Cannot save the undo copy: {error}")))?;
    let post_hash = textio::version_of(&new_bytes);
    let written =
        crate::commands::file::write_bytes_if_unchanged_inner(&resolved.abs, new_bytes, original)
            .await;
    match written {
        Ok(true) => {}
        Ok(false) => {
            journal.discard_blob(&id);
            let current = tokio::fs::read(&resolved.abs)
                .await
                .ok()
                .map(|bytes| textio::version_of(&bytes));
            return Err(ToolError::version_conflict(current.as_deref()));
        }
        Err(error) => {
            journal.discard_blob(&id);
            return Err(error.into());
        }
    }
    let mut entry = call.entry(&id, Kind::Modify, &resolved.rel);
    entry.pre_hash = Some(textio::version_of(original));
    entry.post_hash = Some(post_hash.clone());
    entry.blob = true;
    entry.reverts = reverts;
    call.record(project, &entry)?;
    Ok((post_hash, id))
}

pub fn words(text: &str) -> usize {
    crate::services::writing_stats::count_words_cjk(text)
}
