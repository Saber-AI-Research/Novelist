//! What a `novelist mcp` process may touch: the allowed project roots, the
//! access mode, and the project-relative path rules.
//!
//! Every tool takes paths relative to a project root. A path is rejected when
//! it is absolute, contains `..`/`.`, NUL or a backslash, names any dot entry
//! (so `.novelist/`, `.git/` and sidecars are invisible), or passes through a
//! symbolic link. Existing components are resolved with no-follow `lstat`,
//! one level at a time, and the result is checked again against the
//! canonical root before any file operation runs.

use super::errors::{ToolError, ToolResult};
use std::path::{Path, PathBuf};
use unicode_normalization::UnicodeNormalization;

/// Extensions the text tools read and write.
pub const TEXT_EXTENSIONS: &[&str] = &[
    "md", "markdown", "txt", "json", "jsonl", "csv", "kanban", "canvas",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Mode {
    ReadOnly,
    Write,
    Full,
}

impl Mode {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "read-only" | "readonly" | "read" => Some(Mode::ReadOnly),
            "write" => Some(Mode::Write),
            "full" => Some(Mode::Full),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Mode::ReadOnly => "read-only",
            Mode::Write => "write",
            Mode::Full => "full",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServerArgs {
    pub projects: Vec<PathBuf>,
    pub all_recent: bool,
    pub mode: Mode,
    pub help: bool,
}

/// Parse the arguments after `mcp`. Relative `--project` paths resolve
/// against `cwd`.
pub fn parse_args(args: &[String], cwd: &Path) -> Result<ServerArgs, String> {
    let mut parsed = ServerArgs {
        projects: Vec::new(),
        all_recent: false,
        mode: Mode::Write,
        help: false,
    };
    let mut iter = args.iter();
    while let Some(arg) = iter.next() {
        let (flag, inline) = match arg.split_once('=') {
            Some((flag, value)) if flag.starts_with("--") => (flag, Some(value.to_string())),
            _ => (arg.as_str(), None),
        };
        match flag {
            "-h" | "--help" => parsed.help = true,
            "--all-recent" => parsed.all_recent = true,
            "--project" | "-p" => {
                let value = match inline {
                    Some(value) => value,
                    None => iter
                        .next()
                        .cloned()
                        .ok_or_else(|| "--project needs a folder path".to_string())?,
                };
                if value.is_empty() {
                    return Err("--project needs a folder path".into());
                }
                let path = PathBuf::from(&value);
                parsed.projects.push(if path.is_absolute() {
                    path
                } else {
                    cwd.join(path)
                });
            }
            "--mode" => {
                let value = match inline {
                    Some(value) => value,
                    None => iter
                        .next()
                        .cloned()
                        .ok_or_else(|| "--mode needs read-only, write or full".to_string())?,
                };
                parsed.mode = Mode::parse(&value).ok_or_else(|| {
                    format!("Unknown --mode '{value}': use read-only, write or full")
                })?;
            }
            other => return Err(format!("Unknown option for `novelist mcp`: {other}")),
        }
    }
    Ok(parsed)
}

#[derive(Debug, Clone)]
pub struct Project {
    /// Stable handle agents pass back as `project`.
    pub id: String,
    pub name: String,
    /// Canonical root.
    pub root: PathBuf,
    /// `"project"` with `.novelist/project.toml`, otherwise `"folder"`.
    pub kind: &'static str,
    /// Spellings the GUI may have used as the per-project storage key
    /// (snapshots, writing stats). The first is the canonical root.
    pub storage_keys: Vec<String>,
}

impl Project {
    fn open(root: &Path, extra_keys: &[String]) -> Result<Self, String> {
        let canonical = root
            .canonicalize()
            .map_err(|error| format!("Cannot open {}: {error}", root.display()))?;
        if !canonical.is_dir() {
            return Err(format!("Not a folder: {}", root.display()));
        }
        if canonical.parent().is_none() {
            return Err("Refusing to expose the filesystem root".into());
        }
        crate::commands::file::validate_path(&canonical.to_string_lossy())
            .map_err(|_| format!("Refusing to expose a system folder: {}", root.display()))?;
        let dir_name = canonical
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| "project".into());
        let config_path = canonical.join(".novelist").join("project.toml");
        let config = std::fs::read_to_string(&config_path)
            .ok()
            .and_then(|text| toml::from_str::<crate::models::project::ProjectConfig>(&text).ok());
        let kind = if config_path.is_file() {
            "project"
        } else {
            "folder"
        };
        let name = config
            .map(|config| config.project.name)
            .filter(|name| !name.trim().is_empty())
            .unwrap_or_else(|| dir_name.clone());
        let mut storage_keys = vec![canonical.to_string_lossy().into_owned()];
        let given = root.to_string_lossy();
        let given = given.trim_end_matches(['/', '\\']);
        for key in std::iter::once(given.to_string()).chain(extra_keys.iter().cloned()) {
            if !key.is_empty() && !storage_keys.contains(&key) {
                storage_keys.push(key);
            }
        }
        Ok(Self {
            id: dir_name,
            name,
            root: canonical,
            kind,
            storage_keys,
        })
    }

    /// Forward-slash path of `abs` relative to the root, if it is inside.
    pub fn rel_of(&self, abs: &Path) -> Option<String> {
        let rel = abs.strip_prefix(&self.root).ok()?;
        let parts: Vec<String> = rel
            .components()
            .map(|component| component.as_os_str().to_string_lossy().into_owned())
            .collect();
        Some(parts.join("/"))
    }
}

#[derive(Debug, Clone)]
pub struct Scope {
    pub projects: Vec<Project>,
}

impl Scope {
    /// Resolve the allowed projects. `recent` lists recent-project paths and
    /// is only consulted for `--all-recent`.
    pub fn build(
        args: &ServerArgs,
        cwd: &Path,
        recent: impl FnOnce() -> Vec<String>,
    ) -> Result<Self, String> {
        let mut candidates: Vec<(PathBuf, Vec<String>)> = args
            .projects
            .iter()
            .map(|path| (path.clone(), Vec::new()))
            .collect();
        if args.all_recent {
            for path in recent() {
                let candidate = PathBuf::from(&path);
                if candidate.is_dir() {
                    candidates.push((candidate, vec![path]));
                }
            }
        }
        if args.projects.is_empty() && !args.all_recent {
            if cwd.join(".novelist").is_dir() {
                candidates.push((cwd.to_path_buf(), Vec::new()));
            } else {
                return Err(format!(
                    "No project to serve: {} has no .novelist folder.\n\
                     Pass --project <folder> (repeatable) or --all-recent.",
                    cwd.display()
                ));
            }
        }

        let mut projects: Vec<Project> = Vec::new();
        for (path, keys) in candidates {
            let project = match Project::open(&path, &keys) {
                Ok(project) => project,
                // A stale recent entry is skipped; an explicit project fails.
                Err(error) if args.all_recent && !args.projects.contains(&path) => {
                    tracing::warn!("skipping recent project: {error}");
                    continue;
                }
                Err(error) => return Err(error),
            };
            if let Some(existing) = projects.iter_mut().find(|p| p.root == project.root) {
                for key in project.storage_keys {
                    if !existing.storage_keys.contains(&key) {
                        existing.storage_keys.push(key);
                    }
                }
                continue;
            }
            projects.push(project);
        }
        if projects.is_empty() {
            return Err("No project to serve: the recent-projects list is empty.".into());
        }
        // Unique ids: the folder name, numbered on collision.
        let mut seen: Vec<String> = Vec::new();
        for project in &mut projects {
            let base = project.id.clone();
            let mut id = base.clone();
            let mut n = 2;
            while seen.contains(&id) {
                id = format!("{base}-{n}");
                n += 1;
            }
            seen.push(id.clone());
            project.id = id;
        }
        Ok(Self { projects })
    }

    /// The project named by `id`, or the only one when `id` is omitted.
    pub fn project(&self, id: Option<&str>) -> ToolResult<&Project> {
        match id.map(str::trim).filter(|id| !id.is_empty()) {
            Some(id) => {
                // Ids are unique; display names need not be, so a name only
                // selects a project when exactly one carries it.
                if let Some(project) = self.projects.iter().find(|project| project.id == id) {
                    return Ok(project);
                }
                let mut named = self.projects.iter().filter(|project| project.name == id);
                match (named.next(), named.next()) {
                    (Some(project), None) => Ok(project),
                    (Some(_), Some(_)) => Err(ToolError::invalid(format!(
                        "Several projects are named '{id}'; pass the project id."
                    ))
                    .with_hint(self.project_hint())),
                    _ => Err(ToolError::not_in_scope(format!("Unknown project '{id}'"))
                        .with_hint(self.project_hint())),
                }
            }
            None if self.projects.len() == 1 => Ok(&self.projects[0]),
            None => Err(
                ToolError::invalid("Several projects are available; pass `project`.")
                    .with_hint(self.project_hint()),
            ),
        }
    }

    fn project_hint(&self) -> String {
        let ids: Vec<&str> = self.projects.iter().map(|p| p.id.as_str()).collect();
        format!("Available projects: {}", ids.join(", "))
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EntryKind {
    File,
    Dir,
    /// The last component does not exist; its parent folder does.
    Missing,
    /// A folder above the last component does not exist.
    MissingParent,
}

#[derive(Debug, Clone)]
pub struct Resolved {
    pub abs: PathBuf,
    /// On-disk spelling, forward slashes, `""` for the root.
    pub rel: String,
    pub kind: EntryKind,
}

impl Resolved {
    pub fn require_existing(&self) -> ToolResult<()> {
        match self.kind {
            EntryKind::File | EntryKind::Dir => Ok(()),
            _ => Err(ToolError::not_found(&self.rel)),
        }
    }

    pub fn require_file(&self) -> ToolResult<()> {
        match self.kind {
            EntryKind::File => Ok(()),
            EntryKind::Dir => Err(ToolError::invalid(format!(
                "{} is a folder, not a document",
                self.rel
            ))),
            _ => Err(ToolError::not_found(&self.rel)),
        }
    }

    /// For creation: the target must not exist and its folder must.
    pub fn require_creatable(&self) -> ToolResult<()> {
        match self.kind {
            EntryKind::Missing => Ok(()),
            EntryKind::MissingParent => Err(ToolError::not_found(
                self.rel.rsplit_once('/').map_or("", |(parent, _)| parent),
            )
            .with_hint("Create the folder first with create_folder.")),
            _ => Err(ToolError::invalid(format!("{} already exists", self.rel))
                .with_hint("Pick another name, or edit the existing file.")),
        }
    }

    pub fn name(&self) -> &str {
        self.rel.rsplit('/').next().unwrap_or("")
    }
}

pub fn is_text_name(name: &str) -> bool {
    name.rsplit_once('.').is_some_and(|(stem, ext)| {
        !stem.is_empty() && TEXT_EXTENSIONS.contains(&ext.to_ascii_lowercase().as_str())
    })
}

pub fn require_text_name(rel: &str) -> ToolResult<()> {
    let name = rel.rsplit('/').next().unwrap_or(rel);
    if is_text_name(name) {
        Ok(())
    } else {
        Err(
            ToolError::invalid(format!("{rel} is not a text document this server edits"))
                .with_hint(format!(
                    "Supported extensions: {}",
                    TEXT_EXTENSIONS.join(", ")
                )),
        )
    }
}

/// Split and vet a project-relative path without touching the filesystem.
pub fn split_rel(raw: &str) -> ToolResult<Vec<&str>> {
    if raw.contains('\0') {
        return Err(ToolError::invalid("Paths cannot contain NUL"));
    }
    if raw.contains('\\') {
        return Err(ToolError::invalid(format!(
            "Use forward slashes in paths: {raw}"
        )));
    }
    let absolute = raw.starts_with('/')
        || raw.starts_with('~')
        || raw.as_bytes().get(1) == Some(&b':') && raw.as_bytes()[0].is_ascii_alphabetic();
    if absolute {
        return Err(
            ToolError::not_in_scope(format!("Absolute paths are not accepted: {raw}"))
                .with_hint("Pass a path relative to the project root, e.g. \"卷一/第一章.md\"."),
        );
    }
    let mut segments = Vec::new();
    for segment in raw.split('/') {
        if segment.is_empty() {
            continue;
        }
        if segment == "." || segment == ".." {
            return Err(ToolError::not_in_scope(format!(
                "'{segment}' is not allowed in paths: {raw}"
            )));
        }
        if segment.starts_with('.') {
            return Err(ToolError::not_in_scope(format!(
                "Hidden files and folders are not exposed: {raw}"
            )));
        }
        if cfg!(windows) {
            if let Some(why) = windows_unsafe_segment(segment) {
                return Err(ToolError::invalid(format!("{why}: {raw}")));
            }
        }
        segments.push(segment);
    }
    Ok(segments)
}

/// Why Windows would not treat `segment` as the plain name it looks like:
/// `name:stream` addresses an NTFS alternate data stream, trailing dots and
/// spaces are silently stripped (so `a.md.` is `a.md`), and device names
/// such as `CON` or `nul.md` open a device instead of a file.
fn windows_unsafe_segment(segment: &str) -> Option<&'static str> {
    if segment.contains(':') {
        return Some("':' is not allowed in names");
    }
    if segment.ends_with('.') || segment.ends_with(' ') {
        return Some("Names cannot end with a dot or a space");
    }
    let stem = segment.split('.').next().unwrap_or(segment).trim_end();
    let upper = stem.to_ascii_uppercase();
    let reserved = matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ((upper.starts_with("COM") || upper.starts_with("LPT"))
            && upper.len() == 4
            && matches!(upper.as_bytes()[3], b'1'..=b'9'));
    reserved.then_some("Windows reserves this name for a device")
}

/// Resolve `raw` under `project` without following symbolic links.
pub fn resolve(project: &Project, raw: &str, allow_root: bool) -> ToolResult<Resolved> {
    let segments = split_rel(raw)?;
    if segments.is_empty() {
        if allow_root {
            return Ok(Resolved {
                abs: project.root.clone(),
                rel: String::new(),
                kind: EntryKind::Dir,
            });
        }
        return Err(ToolError::invalid("A file path is required"));
    }
    let mut current = project.root.clone();
    let mut rel_parts: Vec<String> = Vec::with_capacity(segments.len());
    let mut kind = EntryKind::Dir;
    let last = segments.len() - 1;
    for (index, segment) in segments.iter().enumerate() {
        if matches!(kind, EntryKind::Missing | EntryKind::MissingParent) {
            kind = EntryKind::MissingParent;
            current.push(segment);
            rel_parts.push((*segment).to_string());
            continue;
        }
        if kind == EntryKind::File {
            return Err(ToolError::invalid(format!(
                "{} is a file, not a folder",
                rel_parts.join("/")
            )));
        }
        let (name, metadata) = match lstat_entry(&current, segment)? {
            Some(found) => found,
            None => {
                kind = if index == last {
                    EntryKind::Missing
                } else {
                    EntryKind::MissingParent
                };
                current.push(segment);
                rel_parts.push((*segment).to_string());
                continue;
            }
        };
        if is_link(&metadata) {
            return Err(ToolError::not_in_scope(format!(
                "Symbolic links are not followed: {}",
                rel_parts
                    .iter()
                    .map(String::as_str)
                    .chain(std::iter::once(name.as_str()))
                    .collect::<Vec<_>>()
                    .join("/")
            )));
        }
        kind = if metadata.is_dir() {
            EntryKind::Dir
        } else if metadata.is_file() {
            EntryKind::File
        } else {
            return Err(ToolError::invalid(format!(
                "{name} is not a regular file or folder"
            )));
        };
        current.push(&name);
        rel_parts.push(name);
    }

    // Defense in depth: whatever exists must still sit under the root.
    let anchor = match kind {
        EntryKind::File | EntryKind::Dir => current.clone(),
        _ => {
            let mut existing = current.parent().map(Path::to_path_buf);
            while let Some(path) = existing {
                if path.exists() {
                    existing = Some(path);
                    break;
                }
                existing = path.parent().map(Path::to_path_buf);
            }
            existing.unwrap_or_else(|| project.root.clone())
        }
    };
    let canonical = anchor
        .canonicalize()
        .map_err(|error| ToolError::internal(format!("Cannot resolve path: {error}")))?;
    if !canonical.starts_with(&project.root) {
        return Err(ToolError::not_in_scope(format!(
            "Path leaves the project: {raw}"
        )));
    }
    Ok(Resolved {
        abs: current,
        rel: rel_parts.join("/"),
        kind,
    })
}

/// `lstat` one child, falling back to a Unicode-normalization-insensitive
/// match (an NFC request against an NFD name on disk, or the reverse).
fn lstat_entry(dir: &Path, name: &str) -> ToolResult<Option<(String, std::fs::Metadata)>> {
    match std::fs::symlink_metadata(dir.join(name)) {
        Ok(metadata) => return Ok(Some((name.to_string(), metadata))),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(error.into()),
    }
    let wanted: String = name.nfc().collect();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return Ok(None);
    };
    for entry in entries.flatten() {
        let Some(candidate) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if candidate.nfc().collect::<String>() == wanted {
            let metadata = std::fs::symlink_metadata(entry.path())?;
            return Ok(Some((candidate, metadata)));
        }
    }
    Ok(None)
}

pub fn is_link(metadata: &std::fs::Metadata) -> bool {
    if metadata.file_type().is_symlink() {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
        if metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    fn project_at(dir: &Path) -> Project {
        Project::open(dir, &[]).unwrap()
    }

    #[test]
    fn parse_args_covers_flags_and_defaults() {
        let cwd = Path::new("/work");
        let parsed = parse_args(&args(&[]), cwd).unwrap();
        assert_eq!(parsed.mode, Mode::Write);
        assert!(parsed.projects.is_empty() && !parsed.all_recent && !parsed.help);

        let parsed = parse_args(
            &args(&[
                "--project",
                "a",
                "--project=/b",
                "--mode",
                "full",
                "--all-recent",
            ]),
            cwd,
        )
        .unwrap();
        assert_eq!(
            parsed.projects,
            vec![PathBuf::from("/work/a"), PathBuf::from("/b")]
        );
        assert_eq!(parsed.mode, Mode::Full);
        assert!(parsed.all_recent);

        assert_eq!(
            parse_args(&args(&["--mode=read-only"]), cwd).unwrap().mode,
            Mode::ReadOnly
        );
        assert!(parse_args(&args(&["--help"]), cwd).unwrap().help);
        assert!(parse_args(&args(&["--mode", "admin"]), cwd).is_err());
        assert!(parse_args(&args(&["--project"]), cwd).is_err());
        assert!(parse_args(&args(&["--bogus"]), cwd).is_err());
    }

    #[test]
    fn scope_defaults_to_cwd_only_when_it_is_a_project() {
        let tmp = tempfile::tempdir().unwrap();
        let plain = ServerArgs {
            projects: vec![],
            all_recent: false,
            mode: Mode::Write,
            help: false,
        };
        let error = Scope::build(&plain, tmp.path(), Vec::new).unwrap_err();
        assert!(error.contains("--project"), "{error}");

        fs::create_dir(tmp.path().join(".novelist")).unwrap();
        let scope = Scope::build(&plain, tmp.path(), Vec::new).unwrap();
        assert_eq!(scope.projects.len(), 1);
        assert_eq!(scope.projects[0].kind, "folder");
    }

    #[test]
    fn scope_merges_duplicates_and_numbers_ids() {
        let tmp = tempfile::tempdir().unwrap();
        let a = tmp.path().join("x").join("book");
        let b = tmp.path().join("y").join("book");
        fs::create_dir_all(&a).unwrap();
        fs::create_dir_all(&b).unwrap();
        fs::create_dir_all(a.join(".novelist")).unwrap();
        fs::write(
            a.join(".novelist/project.toml"),
            "[project]\nname = \"长夜\"\n",
        )
        .unwrap();
        let parsed = ServerArgs {
            projects: vec![a.clone(), b.clone(), a.join(".")],
            all_recent: false,
            mode: Mode::Write,
            help: false,
        };
        let scope = Scope::build(&parsed, tmp.path(), Vec::new).unwrap();
        assert_eq!(scope.projects.len(), 2);
        assert_eq!(scope.projects[0].id, "book");
        assert_eq!(scope.projects[0].name, "长夜");
        assert_eq!(scope.projects[0].kind, "project");
        assert_eq!(scope.projects[1].id, "book-2");
        assert!(scope.project(Some("长夜")).is_ok());
        assert_eq!(
            scope.project(None).unwrap_err().code.as_str(),
            "invalid_request"
        );
        assert_eq!(
            scope.project(Some("nope")).unwrap_err().code.as_str(),
            "not_in_scope"
        );
    }

    #[test]
    fn names_select_a_project_only_when_unique() {
        let tmp = tempfile::tempdir().unwrap();
        let named = |dir: &str, name: &str| {
            let root = tmp.path().join(dir);
            fs::create_dir_all(root.join(".novelist")).unwrap();
            fs::write(
                root.join(".novelist/project.toml"),
                format!("[project]\nname = \"{name}\"\n"),
            )
            .unwrap();
            root
        };
        // Two projects called 长夜, and one whose display name is another's id.
        let parsed = ServerArgs {
            projects: vec![
                named("a", "长夜"),
                named("b", "长夜"),
                named("c", "a"),
                named("d", "孤城"),
            ],
            all_recent: false,
            mode: Mode::Write,
            help: false,
        };
        let scope = Scope::build(&parsed, tmp.path(), Vec::new).unwrap();
        let error = scope.project(Some("长夜")).unwrap_err();
        assert_eq!(error.code.as_str(), "invalid_request");
        assert!(
            error.message.contains("Several projects"),
            "{}",
            error.message
        );
        assert_eq!(
            scope.project(Some("a")).unwrap().id,
            "a",
            "ids win over names"
        );
        assert_eq!(scope.project(Some("孤城")).unwrap().id, "d");
        assert_eq!(
            scope.project(Some("nope")).unwrap_err().code.as_str(),
            "not_in_scope"
        );
    }

    #[test]
    fn windows_unsafe_names_are_recognised() {
        for segment in [
            "a.md:secret",
            "第一章.md.",
            "卷一 ",
            "CON",
            "nul.md",
            "Com1.txt",
            "lpt9",
            "aux .md",
        ] {
            assert!(windows_unsafe_segment(segment).is_some(), "{segment}");
        }
        for segment in [
            "第一章.md",
            "console.md",
            "COM10.md",
            "LPT0",
            "a.b.md",
            "nullity",
        ] {
            assert!(windows_unsafe_segment(segment).is_none(), "{segment}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn windows_rejects_streams_and_device_names() {
        let tmp = tempfile::tempdir().unwrap();
        let project = project_at(tmp.path());
        for raw in ["a.md:x", "卷一./a.md", "CON", "卷一/nul.md"] {
            assert_eq!(
                resolve(&project, raw, false).unwrap_err().code.as_str(),
                "invalid_request",
                "{raw}"
            );
        }
    }

    #[test]
    fn all_recent_skips_missing_entries() {
        let tmp = tempfile::tempdir().unwrap();
        let real = tmp.path().join("real");
        fs::create_dir(&real).unwrap();
        let parsed = ServerArgs {
            projects: vec![],
            all_recent: true,
            mode: Mode::ReadOnly,
            help: false,
        };
        let recent = vec![
            real.to_string_lossy().into_owned(),
            tmp.path().join("gone").to_string_lossy().into_owned(),
        ];
        let scope = Scope::build(&parsed, tmp.path(), || recent).unwrap();
        assert_eq!(scope.projects.len(), 1);
        assert!(Scope::build(&parsed, tmp.path(), Vec::new).is_err());
    }

    #[test]
    fn rejects_unsafe_path_spellings() {
        let tmp = tempfile::tempdir().unwrap();
        let project = project_at(tmp.path());
        let cases = [
            ("../outside.md", "not_in_scope"),
            ("a/../../b.md", "not_in_scope"),
            ("./a.md", "not_in_scope"),
            ("/etc/passwd", "not_in_scope"),
            ("~/notes.md", "not_in_scope"),
            ("C:/Windows/x.md", "not_in_scope"),
            ("c:x.md", "not_in_scope"),
            ("a\\b.md", "invalid_request"),
            ("a\0b.md", "invalid_request"),
            (".novelist/project.toml", "not_in_scope"),
            ("卷一/.draft.md", "not_in_scope"),
            (".git/config", "not_in_scope"),
        ];
        for (raw, code) in cases {
            let error = resolve(&project, raw, false).unwrap_err();
            assert_eq!(error.code.as_str(), code, "{raw}");
        }
        assert_eq!(
            resolve(&project, "", false).unwrap_err().code.as_str(),
            "invalid_request"
        );
        assert_eq!(resolve(&project, "", true).unwrap().kind, EntryKind::Dir);
        assert_eq!(
            resolve(&project, "/", true).unwrap_err().code.as_str(),
            "not_in_scope"
        );
    }

    #[test]
    fn resolves_files_folders_and_missing_entries() {
        let tmp = tempfile::tempdir().unwrap();
        fs::create_dir(tmp.path().join("卷一")).unwrap();
        fs::write(tmp.path().join("卷一/第一章.md"), "x").unwrap();
        let project = project_at(tmp.path());

        let file = resolve(&project, "卷一/第一章.md", false).unwrap();
        assert_eq!(file.kind, EntryKind::File);
        assert_eq!(file.rel, "卷一/第一章.md");
        assert_eq!(file.name(), "第一章.md");
        let dir = resolve(&project, "卷一/", false).unwrap();
        assert_eq!(dir.kind, EntryKind::Dir);
        assert_eq!(
            resolve(&project, "卷一//第二章.md", false).unwrap().kind,
            EntryKind::Missing
        );
        let deep = resolve(&project, "卷二/第一章.md", false).unwrap();
        assert_eq!(deep.kind, EntryKind::MissingParent);
        assert_eq!(
            deep.require_creatable().unwrap_err().code.as_str(),
            "not_found"
        );
        assert_eq!(
            resolve(&project, "卷一/第一章.md/x.md", false)
                .unwrap_err()
                .code
                .as_str(),
            "invalid_request"
        );
    }

    #[test]
    fn matches_names_across_unicode_normalization() {
        let tmp = tempfile::tempdir().unwrap();
        // "é" decomposed on disk; the agent asks with the composed form.
        let nfd = "Cafe\u{301}.md";
        fs::write(tmp.path().join(nfd), "x").unwrap();
        let project = project_at(tmp.path());
        let resolved = resolve(&project, "Caf\u{e9}.md", false).unwrap();
        assert_eq!(resolved.kind, EntryKind::File);
        assert!(resolved.abs.exists());
    }

    #[cfg(unix)]
    #[test]
    fn refuses_symlinks_inside_and_out() {
        let tmp = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        fs::write(outside.path().join("secret.md"), "s").unwrap();
        let root = tmp.path().join("book");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("real.md"), "r").unwrap();
        std::os::unix::fs::symlink(outside.path(), root.join("escape")).unwrap();
        std::os::unix::fs::symlink(root.join("real.md"), root.join("alias.md")).unwrap();
        std::os::unix::fs::symlink(outside.path().join("secret.md"), root.join("leak.md")).unwrap();
        let project = project_at(&root);
        for raw in ["escape/secret.md", "alias.md", "leak.md", "escape"] {
            assert_eq!(
                resolve(&project, raw, false).unwrap_err().code.as_str(),
                "not_in_scope",
                "{raw}"
            );
        }
    }

    #[test]
    fn refuses_system_folders_and_root() {
        let parsed = ServerArgs {
            projects: vec![PathBuf::from("/")],
            all_recent: false,
            mode: Mode::Write,
            help: false,
        };
        assert!(Scope::build(&parsed, Path::new("/"), Vec::new).is_err());
        #[cfg(unix)]
        {
            let parsed = ServerArgs {
                projects: vec![PathBuf::from("/usr")],
                ..parsed
            };
            assert!(Scope::build(&parsed, Path::new("/"), Vec::new).is_err());
        }
    }

    #[test]
    fn text_names_follow_the_extension_list() {
        for name in [
            "a.md",
            "b.MARKDOWN",
            "c.txt",
            "board.kanban",
            "map.canvas",
            "d.jsonl",
        ] {
            assert!(is_text_name(name), "{name}");
        }
        for name in ["cover.png", "notes", ".md", "book.litstudy", "x.docx"] {
            assert!(!is_text_name(name), "{name}");
        }
    }
}
