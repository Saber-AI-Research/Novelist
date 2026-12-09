//! Text write tools: create, edit by exact passage, rewrite.

use super::{parse, read_text, replace_bytes, words, Call};
use crate::mcp::errors::{ErrorCode, ToolError, ToolResult};
use crate::mcp::journal::{Journal, Kind};
use crate::mcp::scope;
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

#[derive(Deserialize)]
struct CreateArgs {
    path: String,
    content: String,
}

pub async fn create_document(call: &Call<'_>, args: &Value) -> ToolResult<Value> {
    let project = call.project(args)?;
    let parsed: CreateArgs = parse(&without_project(args))?;
    let resolved = scope::resolve(project, &parsed.path, false)?;
    scope::require_text_name(&resolved.rel)?;
    resolved.require_creatable()?;
    textio::check_write_size(&parsed.content)?;
    textio::validate_structured(&resolved.rel, &parsed.content)?;

    let parent = resolved
        .abs
        .parent()
        .ok_or_else(|| ToolError::invalid("A file path is required"))?
        .to_string_lossy()
        .into_owned();
    let version = textio::version_of(parsed.content.as_bytes());
    let created = crate::commands::template_files::create_file_with_body(
        parent,
        resolved.name().to_string(),
        parsed.content,
    )
    .await?;
    let created = std::path::PathBuf::from(created);
    crate::services::file_tree_meta::record_file_created_or_modified(&created, true).await;
    let rel = project
        .rel_of(&created)
        .unwrap_or_else(|| resolved.rel.clone());
    let id = Journal::new_id();
    let mut entry = call.entry(&id, Kind::Create, &rel);
    entry.post_hash = Some(version.clone());
    call.record(project, &entry)?;
    Ok(json!({ "path": rel, "version": version, "change_id": id }))
}

#[derive(Deserialize)]
struct Edit {
    old_text: String,
    new_text: String,
    #[serde(default)]
    replace_all: bool,
}

#[derive(Deserialize)]
struct EditArgs {
    path: String,
    base_version: String,
    edits: Vec<Edit>,
}

fn no_match(index: usize, count: usize) -> ToolError {
    let (message, hint) = if count == 0 {
        (
            format!("edits[{index}].old_text was not found"),
            "Copy old_text exactly from read_document (full-width punctuation, spaces and line breaks matter), or re-read: the text may have changed.",
        )
    } else {
        (
            format!("edits[{index}].old_text occurs {count} times"),
            "Include more surrounding text so it matches once, or set replace_all: true.",
        )
    };
    ToolError::new(ErrorCode::NoUniqueMatch, message)
        .with_hint(hint)
        .with_data(json!({ "edit_index": index, "matches": count }))
}

/// Apply `edits` in order to `text`; `style` converts agent text to the
/// target's line endings. Returns the new text and the replacement count.
fn apply_edits(
    text: &str,
    edits: &[Edit],
    style: impl Fn(&str) -> String,
) -> ToolResult<(String, usize)> {
    let mut working = text.to_string();
    let mut replacements = 0usize;
    for (index, edit) in edits.iter().enumerate() {
        if edit.old_text.is_empty() {
            return Err(ToolError::invalid(format!(
                "edits[{index}].old_text is empty"
            )));
        }
        let old = style(&edit.old_text);
        let new = style(&edit.new_text);
        let count = working.matches(old.as_str()).count();
        if count == 0 || (count > 1 && !edit.replace_all) {
            return Err(no_match(index, count));
        }
        working = if edit.replace_all {
            working.replace(old.as_str(), &new)
        } else {
            working.replacen(old.as_str(), &new, 1)
        };
        replacements += if edit.replace_all { count } else { 1 };
    }
    Ok((working, replacements))
}

pub async fn edit_document(call: &Call<'_>, args: &Value) -> ToolResult<Value> {
    let project = call.project(args)?;
    let parsed: EditArgs = parse(&without_project(args))?;
    if parsed.edits.is_empty() {
        return Err(ToolError::invalid("edits is empty"));
    }
    let payload: usize = parsed
        .edits
        .iter()
        .map(|e| e.old_text.len() + e.new_text.len())
        .sum();
    if payload > textio::MAX_WRITE_BYTES {
        return Err(ToolError::too_large(format!(
            "The edits carry {payload} bytes; the limit is {} bytes.",
            textio::MAX_WRITE_BYTES
        )));
    }
    let resolved = scope::resolve(project, &parsed.path, false)?;
    scope::require_text_name(&resolved.rel)?;
    if let Some(result) = crate::mcp::live::replace_open_text(
        call,
        project,
        &resolved,
        &parsed.base_version,
        |text| {
            let (new_text, replacements) =
                apply_edits(text, &parsed.edits, |s| s.replace("\r\n", "\n"))?;
            Ok((new_text, json!({ "replacements": replacements })))
        },
    )
    .await?
    {
        return Ok(result);
    }
    let (original, file) = read_text(&resolved).await?;
    if file.version != parsed.base_version.trim() {
        return Err(ToolError::version_conflict(Some(&file.version)));
    }
    let (working, replacements) =
        apply_edits(&file.raw_text, &parsed.edits, |s| file.to_file_style(s))?;
    if working == file.raw_text {
        return Ok(json!({
            "path": resolved.rel,
            "version": file.version,
            "unchanged": true,
            "replacements": replacements,
        }));
    }
    let before_words = words(&file.raw_text);
    let after_words = words(&working);
    textio::validate_structured(&resolved.rel, &working)?;
    let bytes = file.encode(&working)?;
    textio::check_file_size(bytes.len() as u64, &resolved.rel)?;
    let (version, change_id) =
        replace_bytes(call, project, &resolved, &original, bytes, None).await?;
    Ok(json!({
        "path": resolved.rel,
        "version": version,
        "change_id": change_id,
        "replacements": replacements,
        "words_delta": after_words as i64 - before_words as i64,
    }))
}

#[derive(Deserialize)]
struct WriteArgs {
    path: String,
    content: String,
    base_version: String,
}

pub async fn write_document(call: &Call<'_>, args: &Value) -> ToolResult<Value> {
    let project = call.project(args)?;
    let parsed: WriteArgs = parse(&without_project(args))?;
    textio::check_write_size(&parsed.content)?;
    let resolved = scope::resolve(project, &parsed.path, false)?;
    scope::require_text_name(&resolved.rel)?;
    if let Some(result) =
        crate::mcp::live::replace_open_text(call, project, &resolved, &parsed.base_version, |_| {
            Ok((parsed.content.replace("\r\n", "\n"), json!({})))
        })
        .await?
    {
        return Ok(result);
    }
    let (original, file) = read_text(&resolved).await?;
    if file.version != parsed.base_version.trim() {
        return Err(ToolError::version_conflict(Some(&file.version)));
    }
    let text = file.to_file_style(&parsed.content);
    if text == file.raw_text {
        return Ok(json!({ "path": resolved.rel, "version": file.version, "unchanged": true }));
    }
    textio::validate_structured(&resolved.rel, &text)?;
    let bytes = file.encode(&text)?;
    let (version, change_id) =
        replace_bytes(call, project, &resolved, &original, bytes, None).await?;
    Ok(json!({
        "path": resolved.rel,
        "version": version,
        "change_id": change_id,
        "words_delta": words(&text) as i64 - words(&file.raw_text) as i64,
    }))
}
