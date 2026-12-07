//! Read-only tools: projects, overview, documents, outline, search, stats,
//! snapshots.

use super::{parse, read_text, words, Call};
use crate::mcp::errors::{ToolError, ToolResult};
use crate::mcp::scope::{self, is_link, is_text_name, Project};
use crate::mcp::textio::{self, TextFile};
use crate::services::file_sort::{self, SortMode, SortableEntry};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

/// Overview item cap.
const MAX_ITEMS: usize = 2000;
/// Files the overview opens to count words, across the whole walk.
const MAX_COUNTED_FILES: usize = 20_000;
/// Bytes the overview reads to count words, across the whole walk. Word
/// counts cover the whole subtree (collapsed folders and totals too), so
/// without a budget one call could read every large file under the root.
const MAX_COUNTED_BYTES: u64 = 64 * 1024 * 1024;
/// Extensions counted as prose, as in `services/writing_stats.rs`.
const COUNTED_EXTS: &[&str] = &["md", "markdown", "txt", "json", "jsonl", "csv"];

pub async fn list_projects(call: &Call<'_>, _args: &Value) -> ToolResult<Value> {
    let projects: Vec<Value> = call
        .server
        .scope
        .projects
        .iter()
        .map(|project| {
            json!({
                "id": project.id,
                "name": project.name,
                "type": project.kind,
                "root": project.root.to_string_lossy(),
            })
        })
        .collect();
    Ok(json!({ "projects": projects, "mode": call.server.mode.as_str() }))
}

// ---------------------------------------------------------------------------
// Overview

struct ViewOrder {
    mode: SortMode,
    order: HashMap<String, usize>,
}

/// Effective sidebar order: project (`project.toml` or `.novelist/view.json`)
/// over the global `settings.json`, like `get_effective_settings`.
fn load_view_order(project: &Project, data_home: &Path) -> ViewOrder {
    let config = std::fs::read_to_string(project.root.join(".novelist/project.toml"))
        .ok()
        .and_then(|text| toml::from_str::<crate::models::project::ProjectConfig>(&text).ok());
    let (sort_mode, order) = match config {
        Some(config) => (config.view.sort_mode, config.outline.order),
        None => match crate::services::file_tree_meta::read_folder_view_sync(&project.root) {
            Some(view) => (view.sort_mode, view.order),
            None => (None, Vec::new()),
        },
    };
    let sort_mode = sort_mode.or_else(|| {
        std::fs::read_to_string(data_home.join("settings.json"))
            .ok()
            .and_then(|text| {
                serde_json::from_str::<crate::models::settings::GlobalSettings>(&text).ok()
            })
            .and_then(|settings| settings.view.sort_mode)
    });
    let order = crate::services::file_tree_meta::normalize_order_list(order);
    ViewOrder {
        mode: SortMode::parse(sort_mode.as_deref()),
        order: file_sort::custom_order_map(&order),
    }
}

struct Child {
    name: String,
    abs: PathBuf,
    rel: String,
    is_dir: bool,
    mtime: Option<i64>,
    ctime: Option<i64>,
}

fn epoch_ms(time: std::io::Result<std::time::SystemTime>) -> Option<i64> {
    time.ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
}

/// Visible children of `dir` in sidebar order: no dot entries, no links.
fn sorted_children(
    project: &Project,
    dir: &Path,
    view: &ViewOrder,
    meta: &crate::services::file_tree_meta::ProjectFileMeta,
) -> Vec<Child> {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Vec::new();
    };
    let mut children: Vec<Child> = Vec::new();
    for entry in entries.flatten() {
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if name.starts_with('.') {
            continue;
        }
        let Ok(metadata) = std::fs::symlink_metadata(entry.path()) else {
            continue;
        };
        if is_link(&metadata) || !(metadata.is_dir() || metadata.is_file()) {
            continue;
        }
        let abs = entry.path();
        let Some(rel) = project.rel_of(&abs) else {
            continue;
        };
        let (mtime, ctime) = crate::services::file_tree_meta::resolve_entry_times(
            meta,
            &rel,
            metadata.is_dir(),
            epoch_ms(metadata.modified()),
            epoch_ms(metadata.created()),
        );
        children.push(Child {
            name,
            abs,
            rel,
            is_dir: metadata.is_dir(),
            mtime,
            ctime,
        });
    }
    let sortable = |child: &Child| SortableEntry {
        name: child.name.clone(),
        is_dir: child.is_dir,
        mtime: child.mtime,
        ctime: child.ctime,
        rel_path: Some(child.rel.clone()),
    };
    children.sort_by(|a, b| {
        file_sort::compare_by_mode(&sortable(a), &sortable(b), view.mode, &view.order)
    });
    children
}

fn counted(name: &str) -> bool {
    name.rsplit_once('.')
        .is_some_and(|(_, ext)| COUNTED_EXTS.contains(&ext.to_ascii_lowercase().as_str()))
}

struct Walk<'a> {
    project: &'a Project,
    view: ViewOrder,
    meta: crate::services::file_tree_meta::ProjectFileMeta,
    items: Vec<Value>,
    truncated: bool,
    counted_files: usize,
    counted_bytes: u64,
    byte_budget: u64,
    /// Some counted files were skipped by the budgets above.
    words_truncated: bool,
    documents: usize,
    folders: usize,
}

impl Walk<'_> {
    /// Emit `dir`'s children (to `depth` levels) and return the words below it.
    fn walk(&mut self, dir: &Path, depth: u32, emit: bool) -> usize {
        let mut total = 0;
        for child in sorted_children(self.project, dir, &self.view, &self.meta) {
            if child.is_dir {
                let index = if emit && self.items.len() < MAX_ITEMS {
                    self.folders += 1;
                    self.items.push(json!({
                        "path": child.rel,
                        "kind": "folder",
                        "modified": child.mtime,
                    }));
                    Some(self.items.len() - 1)
                } else {
                    if emit {
                        self.truncated = true;
                    }
                    None
                };
                let deeper = emit && depth > 1 && index.is_some();
                let words = self.walk(&child.abs, depth.saturating_sub(1), deeper);
                total += words;
                if let Some(index) = index {
                    self.items[index]["words"] = json!(words);
                    if depth <= 1 {
                        self.items[index]["collapsed"] = json!(true);
                    }
                }
                continue;
            }
            let kind = if is_text_name(&child.name) {
                "document"
            } else {
                "asset"
            };
            let mut child_words = None;
            if counted(&child.name) {
                let size = std::fs::metadata(&child.abs).map_or(u64::MAX, |m| m.len());
                let within_budget = self.counted_files < MAX_COUNTED_FILES
                    && self.counted_bytes.saturating_add(size) <= self.byte_budget;
                if !within_budget {
                    self.words_truncated = true;
                } else if size <= textio::MAX_FILE_BYTES {
                    self.counted_files += 1;
                    self.counted_bytes += size;
                    if let Ok(bytes) = std::fs::read(&child.abs) {
                        let n = words(&TextFile::decode(&bytes).raw_text);
                        total += n;
                        child_words = Some(n);
                    }
                }
            }
            if !emit {
                continue;
            }
            if self.items.len() >= MAX_ITEMS {
                self.truncated = true;
                continue;
            }
            if kind == "document" {
                self.documents += 1;
            }
            let mut item = json!({
                "path": child.rel,
                "kind": kind,
                "modified": child.mtime,
            });
            if let Some(n) = child_words {
                item["words"] = json!(n);
            }
            self.items.push(item);
        }
        total
    }
}

#[derive(Deserialize)]
struct OverviewArgs {
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    depth: Option<u32>,
}

pub async fn get_project_overview(call: &Call<'_>, args: &Value) -> ToolResult<Value> {
    let project = call.project(args)?.clone();
    let parsed: OverviewArgs = parse(&strip_project(args))?;
    let resolved = scope::resolve(&project, parsed.path.as_deref().unwrap_or(""), true)?;
    if resolved.kind != scope::EntryKind::Dir {
        resolved.require_existing()?;
        return Err(ToolError::invalid(format!(
            "{} is not a folder",
            resolved.rel
        )));
    }
    let depth = parsed.depth.unwrap_or(3).clamp(1, 10);
    let data_home = call.server.data_home.clone();
    let walk_project = project.clone();
    let abs = resolved.abs.clone();
    let walk = tokio::task::spawn_blocking(move || {
        let view = load_view_order(&walk_project, &data_home);
        let meta = crate::services::file_tree_meta::read_file_meta_sync(&walk_project.root);
        let mut walk = Walk {
            project: &walk_project,
            view,
            meta,
            items: Vec::new(),
            truncated: false,
            counted_files: 0,
            counted_bytes: 0,
            byte_budget: MAX_COUNTED_BYTES,
            words_truncated: false,
            documents: 0,
            folders: 0,
        };
        let total = walk.walk(&abs, depth, true);
        (
            walk.view.mode.as_str(),
            walk.items,
            walk.truncated,
            walk.words_truncated,
            total,
            walk.documents,
            walk.folders,
        )
    })
    .await
    .map_err(|error| ToolError::internal(error.to_string()))?;
    let (sort_mode, items, truncated, words_truncated, total_words, documents, folders) = walk;

    let mut value = json!({
        "project": project.id,
        "path": resolved.rel,
        "sort_mode": sort_mode,
        "items": items,
        "total_words": total_words,
        "documents": documents,
        "folders": folders,
        "truncated": truncated,
        "words_truncated": words_truncated,
    });
    if let Some(today) = today(call, &project).await {
        value["today"] = today;
    }
    Ok(value)
}

fn daily_goal(project: &Project) -> Option<u32> {
    let text = std::fs::read_to_string(project.root.join(".novelist/project.toml")).ok()?;
    let config: crate::models::project::ProjectConfig = toml::from_str(&text).ok()?;
    Some(config.writing.daily_goal)
}

async fn stats_for(
    call: &Call<'_>,
    project: &Project,
) -> Option<crate::services::writing_stats::WritingStatsOverview> {
    if !call.server.app_data {
        return None;
    }
    // The GUI keys stats by the path spelling it opened; pick the spelling
    // with recorded history.
    let mut best = None;
    for key in &project.storage_keys {
        let Ok(stats) = crate::services::writing_stats::get_stats_overview(key).await else {
            continue;
        };
        let recorded = stats.daily.iter().filter(|d| d.words_written != 0).count();
        if best
            .as_ref()
            .is_none_or(|(count, _): &(usize, _)| recorded > *count)
        {
            best = Some((recorded, stats));
        }
    }
    best.map(|(_, stats)| stats)
}

async fn today(call: &Call<'_>, project: &Project) -> Option<Value> {
    let stats = stats_for(call, project).await?;
    Some(json!({
        "words": stats.today_words,
        "minutes": stats.today_minutes,
        "goal": daily_goal(project),
    }))
}

pub async fn get_writing_stats(call: &Call<'_>, args: &Value) -> ToolResult<Value> {
    let project = call.project(args)?;
    let Some(stats) = stats_for(call, project).await else {
        return Ok(json!({ "available": false, "goal": daily_goal(project) }));
    };
    let daily: Vec<Value> = stats
        .daily
        .iter()
        .map(|d| json!({"date": d.date, "words": d.words_written, "minutes": d.time_minutes}))
        .collect();
    Ok(json!({
        "available": true,
        "today_words": stats.today_words,
        "today_minutes": stats.today_minutes,
        "streak_days": stats.streak_days,
        "goal": daily_goal(project),
        "daily": daily,
        "note": "Counts come from typing in the Novelist editor; changes made by agents are not counted.",
    }))
}

pub async fn list_snapshots(call: &Call<'_>, args: &Value) -> ToolResult<Value> {
    let project = call.project(args)?;
    let mut snapshots: Vec<Value> = Vec::new();
    if call.server.app_data {
        let mut seen = std::collections::HashSet::new();
        for key in &project.storage_keys {
            let Ok(list) = crate::services::snapshots::list_snapshots(key).await else {
                continue;
            };
            for snapshot in list {
                if seen.insert(snapshot.id.clone()) {
                    snapshots.push(json!({
                        "id": snapshot.id,
                        "name": snapshot.name,
                        "timestamp": snapshot.timestamp,
                        "file_count": snapshot.file_count,
                        "total_bytes": snapshot.total_bytes,
                    }));
                }
            }
        }
    }
    snapshots.sort_by_key(|s| std::cmp::Reverse(s["timestamp"].as_u64().unwrap_or(0)));
    Ok(json!({ "snapshots": snapshots }))
}

// ---------------------------------------------------------------------------
// Documents

/// Remove `project` before strict parsing of the remaining arguments.
fn strip_project(args: &Value) -> Value {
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
struct ReadArgs {
    path: String,
    #[serde(default)]
    offset: Option<usize>,
    #[serde(default)]
    limit: Option<usize>,
}

pub async fn read_document(call: &Call<'_>, args: &Value) -> ToolResult<Value> {
    let project = call.project(args)?;
    let parsed: ReadArgs = parse(&strip_project(args))?;
    let resolved = scope::resolve(project, &parsed.path, false)?;
    let (_, file) = read_text(&resolved).await?;
    // Unsaved editor text wins over disk (phase 2 live bridge).
    let live = crate::mcp::live::open_doc(call, &resolved, false)
        .await?
        .filter(|doc| doc.dirty);
    let (text, version, source) = match live {
        Some(doc) => {
            let version = crate::mcp::live::editor_version(&doc.text);
            (doc.text, version, "editor")
        }
        None => (file.display_text(), file.version.clone(), "disk"),
    };
    let total_chars = text.chars().count();
    let offset = parsed.offset.unwrap_or(0);
    if offset > total_chars {
        return Err(ToolError::invalid(format!(
            "offset {offset} is past the end ({total_chars} characters)"
        )));
    }
    let limit = parsed.limit.unwrap_or(40_000).clamp(1, 200_000);
    let window = textio::window(&text, offset, limit);
    Ok(json!({
        "path": resolved.rel,
        "version": version,
        "source": source,
        "text": window.text,
        "offset": offset,
        "total_chars": total_chars,
        "truncated": window.next_offset.is_some(),
        "next_offset": window.next_offset,
        "words": words(&text),
        "encoding": file.encoding_name(),
        "line_ending": file.line_ending.as_str(),
    }))
}

#[derive(Deserialize)]
struct PathArgs {
    path: String,
}

pub async fn get_outline(call: &Call<'_>, args: &Value) -> ToolResult<Value> {
    use pulldown_cmark::{Event, HeadingLevel, Options, Parser, Tag, TagEnd};
    let project = call.project(args)?;
    let parsed: PathArgs = parse(&strip_project(args))?;
    let resolved = scope::resolve(project, &parsed.path, false)?;
    let ext = resolved
        .rel
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .unwrap_or_default();
    if !matches!(ext.as_str(), "md" | "markdown" | "txt") {
        resolved.require_file()?;
        return Err(ToolError::invalid(format!(
            "{} has no headings: outlines are for Markdown documents",
            resolved.rel
        )));
    }
    let (_, file) = read_text(&resolved).await?;
    let text = file.display_text();

    // (level, title, byte offset)
    let mut headings: Vec<(u8, String, usize)> = Vec::new();
    let mut current: Option<(u8, String, usize)> = None;
    if ext != "txt" {
        let options = Options::ENABLE_TABLES
            | Options::ENABLE_FOOTNOTES
            | Options::ENABLE_STRIKETHROUGH
            | Options::ENABLE_TASKLISTS
            | Options::ENABLE_YAML_STYLE_METADATA_BLOCKS;
        for (event, range) in Parser::new_ext(&text, options).into_offset_iter() {
            match event {
                Event::Start(Tag::Heading { level, .. }) => {
                    let level = match level {
                        HeadingLevel::H1 => 1,
                        HeadingLevel::H2 => 2,
                        HeadingLevel::H3 => 3,
                        HeadingLevel::H4 => 4,
                        HeadingLevel::H5 => 5,
                        HeadingLevel::H6 => 6,
                    };
                    current = Some((level, String::new(), range.start));
                }
                Event::Text(t) | Event::Code(t) => {
                    if let Some((_, title, _)) = current.as_mut() {
                        title.push_str(&t);
                    }
                }
                Event::End(TagEnd::Heading(_)) => {
                    if let Some(done) = current.take() {
                        headings.push(done);
                    }
                }
                _ => {}
            }
        }
    }
    let mut outline = Vec::with_capacity(headings.len());
    let mut char_cursor = (0usize, 0usize); // (byte, chars)
    for (index, (level, title, start)) in headings.iter().enumerate() {
        let end = headings[index + 1..]
            .iter()
            .find(|(next_level, _, _)| next_level <= level)
            .map_or(text.len(), |(_, _, next)| *next);
        let chars_before = char_cursor.1 + text[char_cursor.0..*start].chars().count();
        char_cursor = (*start, chars_before);
        outline.push(json!({
            "level": level,
            "title": title.trim(),
            "char_offset": chars_before,
            "words": words(&text[*start..end]),
        }));
    }
    Ok(json!({
        "path": resolved.rel,
        "version": file.version,
        "headings": outline,
    }))
}

// ---------------------------------------------------------------------------
// Search

#[derive(Deserialize)]
struct SearchArgs {
    query: String,
    #[serde(default)]
    path_prefix: Option<String>,
    #[serde(default)]
    limit: Option<usize>,
}

const SNIPPET_CONTEXT: usize = 120;

fn collect_text_files(
    project: &Project,
    dir: &Path,
    view: &ViewOrder,
    out: &mut Vec<(PathBuf, String)>,
) {
    let meta = crate::services::file_tree_meta::ProjectFileMeta::default();
    for child in sorted_children(project, dir, view, &meta) {
        if out.len() >= MAX_COUNTED_FILES {
            return;
        }
        if child.is_dir {
            collect_text_files(project, &child.abs, view, out);
        } else if is_text_name(&child.name) {
            out.push((child.abs, child.rel));
        }
    }
}

pub async fn search_project(call: &Call<'_>, args: &Value) -> ToolResult<Value> {
    let project = call.project(args)?.clone();
    let parsed: SearchArgs = parse(&strip_project(args))?;
    let query = parsed.query.to_lowercase();
    if query.trim().is_empty() {
        return Err(ToolError::invalid("query is empty"));
    }
    let limit = parsed.limit.unwrap_or(50).clamp(1, 200);
    let start = scope::resolve(&project, parsed.path_prefix.as_deref().unwrap_or(""), true)?;
    start.require_existing()?;
    let data_home = call.server.data_home.clone();
    tokio::task::spawn_blocking(move || {
        let view = load_view_order(&project, &data_home);
        let mut files = Vec::new();
        if start.kind == scope::EntryKind::File {
            if is_text_name(start.name()) {
                files.push((start.abs.clone(), start.rel.clone()));
            }
        } else {
            collect_text_files(&project, &start.abs, &view, &mut files);
        }
        let mut matches = Vec::new();
        let mut truncated = false;
        'files: for (abs, rel) in files {
            let Ok(meta) = std::fs::metadata(&abs) else {
                continue;
            };
            if meta.len() > textio::MAX_FILE_BYTES {
                continue;
            }
            let Ok(bytes) = std::fs::read(&abs) else {
                continue;
            };
            let text = TextFile::decode(&bytes).display_text();
            for (line_index, line) in text.lines().enumerate() {
                let (folded, map) = crate::commands::file::fold_with_original_byte_map(line);
                let mut from = 0;
                while let Some(pos) = folded[from..].find(&query) {
                    let folded_start = from + pos;
                    let start_byte =
                        crate::commands::file::original_byte_for_folded_byte(&map, folded_start);
                    let end_byte = crate::commands::file::original_byte_for_folded_byte(
                        &map,
                        folded_start + query.len(),
                    );
                    if matches.len() >= limit {
                        truncated = true;
                        break 'files;
                    }
                    matches.push(snippet(&rel, line_index + 1, line, start_byte, end_byte));
                    from = crate::commands::file::next_char_boundary(&folded, folded_start);
                }
            }
        }
        json!({ "matches": matches, "truncated": truncated })
    })
    .await
    .map_err(|error| ToolError::internal(error.to_string()))
}

fn snippet(rel: &str, line_no: usize, line: &str, start: usize, end: usize) -> Value {
    let chars_before = line[..start].chars().count();
    let match_chars = line[start..end].chars().count();
    let total = line.chars().count();
    let from = chars_before.saturating_sub(SNIPPET_CONTEXT);
    let to = (chars_before + match_chars + SNIPPET_CONTEXT).min(total);
    let mut text: String = line.chars().skip(from).take(to - from).collect();
    let mut match_start = chars_before - from;
    if from > 0 {
        text.insert(0, '…');
        match_start += 1;
    }
    if to < total {
        text.push('…');
    }
    json!({
        "path": rel,
        "line": line_no,
        "column": chars_before,
        "text": text,
        "match_start": match_start,
        "match_end": match_start + match_chars,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::mcp::scope::{Mode, Scope, ServerArgs};

    #[test]
    fn overview_word_counts_stop_at_the_byte_budget() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir(tmp.path().join("卷一")).unwrap();
        std::fs::write(tmp.path().join("卷一/a.md"), "风起".repeat(10)).unwrap();
        std::fs::write(tmp.path().join("卷一/b.md"), "雪落".repeat(10)).unwrap();
        let args = ServerArgs {
            projects: vec![tmp.path().to_path_buf()],
            all_recent: false,
            mode: Mode::ReadOnly,
            help: false,
        };
        let scope = Scope::build(&args, tmp.path(), Vec::new).unwrap();
        let project = &scope.projects[0];
        let walk_with = |budget: u64| {
            let mut walk = Walk {
                project,
                view: ViewOrder {
                    mode: SortMode::parse(None),
                    order: HashMap::new(),
                },
                meta: Default::default(),
                items: Vec::new(),
                truncated: false,
                counted_files: 0,
                counted_bytes: 0,
                byte_budget: budget,
                words_truncated: false,
                documents: 0,
                folders: 0,
            };
            let total = walk.walk(&project.root, 1, true);
            (total, walk.words_truncated)
        };
        assert_eq!(walk_with(MAX_COUNTED_BYTES), (40, false));
        // Each file is 60 bytes: a 100-byte budget counts only the first.
        assert_eq!(walk_with(100), (20, true));
    }
}
