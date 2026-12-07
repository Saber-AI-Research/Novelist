//! `novelist mcp`: a stdio Model Context Protocol server that lets external
//! agents (Claude Code, Codex, Cursor, Claude Desktop…) read and edit
//! Novelist projects. Design: `docs/design-docs/mcp-agent-interface.md`;
//! user guide: `docs/references/agent-mcp.md`.
//!
//! The server runs headless in the same binary, branching off in `run()`
//! before Tauri, single-instance forwarding or startup logging start. It is
//! not a network client: its only transport is the stdio pipe of the agent
//! that launched it. Disk is the source of truth: to a running Novelist GUI,
//! every write here is an ordinary external change.

pub mod audit;
pub mod bridge_client;
pub mod errors;
pub mod journal;
pub mod live;
pub mod scope;
pub mod server;
pub mod textio;
pub mod tools;

use crate::commands::file::EncodingState;
use errors::{ToolError, ToolResult};
use scope::{Mode, Scope};
use serde_json::Value;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::Instant;

pub struct McpServer {
    pub scope: Scope,
    pub mode: Mode,
    /// `novelist_home`: journal, audit log, global settings.
    pub data_home: PathBuf,
    pub session: String,
    /// Read the app's own data (writing stats, snapshots). Off in unit tests,
    /// which cannot initialise the global data root.
    pub app_data: bool,
    /// Test seam: move deleted items here instead of the system Trash.
    pub trash_dir: Option<PathBuf>,
    /// Test seam: record `open_in_editor` launches instead of spawning.
    pub launches: Option<Mutex<Vec<Vec<String>>>>,
    pub encodings: EncodingState,
    /// The running app's editor bridge, if any (phase 2). `None` keeps every
    /// tool on the headless disk path.
    pub bridge: Option<bridge_client::BridgeClient>,
    audit: audit::AuditLog,
}

impl McpServer {
    pub fn new(scope: Scope, mode: Mode, data_home: PathBuf) -> Self {
        let session = journal::Journal::new_id();
        let audit = audit::AuditLog::new(&data_home, &session);
        Self {
            scope,
            mode,
            data_home,
            session,
            app_data: true,
            trash_dir: None,
            launches: None,
            encodings: EncodingState::new(),
            bridge: None,
            audit,
        }
    }

    /// Tools visible in this mode.
    pub fn tools(&self) -> impl Iterator<Item = &'static tools::ToolSpec> + '_ {
        tools::TOOLS.iter().filter(|spec| spec.mode <= self.mode)
    }

    /// Run one tool call and record it in the audit log.
    pub async fn call(&self, name: &str, args: Value, client: Option<&str>) -> ToolResult<Value> {
        let started = Instant::now();
        if let (Some(bridge), Some(client)) = (&self.bridge, client) {
            bridge.set_client_name(client);
        }
        let result = self.dispatch(name, &args, client).await;
        let project = args.get("project").and_then(Value::as_str).or_else(|| {
            (self.scope.projects.len() == 1).then(|| self.scope.projects[0].id.as_str())
        });
        let path = ["path", "from", "change_id"]
            .iter()
            .find_map(|key| args.get(*key).and_then(Value::as_str));
        let code = match &result {
            Ok(_) => "ok",
            Err(error) => error.code.as_str(),
        };
        self.audit.record(&audit::AuditEntry {
            client,
            tool: tools::spec(name).map_or("unknown", |spec| spec.name),
            project,
            path,
            code,
            elapsed: started.elapsed(),
        });
        result
    }

    async fn dispatch(&self, name: &str, args: &Value, client: Option<&str>) -> ToolResult<Value> {
        let spec =
            tools::spec(name).ok_or_else(|| ToolError::invalid(format!("Unknown tool: {name}")))?;
        if spec.mode > self.mode {
            return Err(ToolError::not_in_scope(format!(
                "{name} is not available in {} mode",
                self.mode.as_str()
            ))
            .with_hint(format!(
                "The author must start the server with --mode {}.",
                spec.mode.as_str()
            )));
        }
        if !args.is_null() && !args.is_object() {
            return Err(ToolError::invalid("Arguments must be a JSON object"));
        }
        let call = tools::Call {
            server: self,
            client,
            tool: spec.name,
        };
        match spec.name {
            "list_projects" => tools::read::list_projects(&call, args).await,
            "get_project_overview" => tools::read::get_project_overview(&call, args).await,
            "read_document" => tools::read::read_document(&call, args).await,
            "get_outline" => tools::read::get_outline(&call, args).await,
            "search_project" => tools::read::search_project(&call, args).await,
            "get_writing_stats" => tools::read::get_writing_stats(&call, args).await,
            "list_snapshots" => tools::read::list_snapshots(&call, args).await,
            "list_agent_changes" => tools::history::list_agent_changes(&call, args).await,
            "create_document" => tools::write::create_document(&call, args).await,
            "edit_document" => tools::write::edit_document(&call, args).await,
            "write_document" => tools::write::write_document(&call, args).await,
            "create_folder" => tools::structure::create_folder(&call, args).await,
            "move_item" => tools::structure::move_item(&call, args).await,
            "revert_agent_change" => tools::history::revert_agent_change(&call, args).await,
            "open_in_editor" => tools::structure::open_in_editor(&call, args).await,
            "delete_item" => tools::structure::delete_item(&call, args).await,
            "get_editor_state" => live::get_editor_state(&call, args).await,
            "replace_selection" => live::selection_edit(&call, args, "replace").await,
            "insert_at_cursor" => live::selection_edit(&call, args, "insert").await,
            other => Err(ToolError::internal(format!("Tool {other} has no handler"))),
        }
    }
}

pub fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

pub(crate) fn create_private_dir_all(dir: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        if dir.is_dir() {
            return Ok(());
        }
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(dir)?;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
    }
    #[cfg(not(unix))]
    {
        std::fs::create_dir_all(dir)
    }
}

fn private_options() -> std::fs::OpenOptions {
    #[allow(unused_mut)]
    let mut options = std::fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
}

pub(crate) fn open_private_append(path: &Path) -> std::io::Result<std::fs::File> {
    private_options().create(true).append(true).open(path)
}

pub(crate) fn create_private_file(path: &Path) -> std::io::Result<std::fs::File> {
    private_options()
        .create(true)
        .truncate(true)
        .write(true)
        .open(path)
}

pub(crate) fn write_private_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut file = create_private_file(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}

pub fn help_text(program: &str) -> String {
    format!(
        "Usage: {program} mcp [--project <folder>]... [--all-recent] [--mode read-only|write|full]\n\
\n\
Serve Novelist projects to an AI agent over the Model Context Protocol (stdio).\n\
Configure it as a stdio MCP server in your agent; it is not meant to be run\n\
by hand. It opens no network port.\n\
\n\
Options:\n\
  --project <folder>   Project to expose (repeatable). Default: the current\n\
                       folder, if it contains a .novelist folder.\n\
  --all-recent         Expose every project in Novelist's recent list.\n\
  --mode <mode>        read-only, write (default) or full. full adds\n\
                       delete_item, which moves items to the system Trash.\n\
  -h, --help           Show this help and exit\n\
\n\
Every change is recorded and can be undone with the revert_agent_change tool.\n"
    )
}

/// `novelist mcp ...` was invoked.
pub fn is_invocation(argv: &[String]) -> bool {
    argv.get(1).is_some_and(|arg| arg == "mcp")
}

/// Entry point for `novelist mcp`; returns the process exit code. Stdout
/// carries only JSON-RPC; logs go to stderr.
pub fn run_from_argv(argv: &[String]) -> i32 {
    let program = argv
        .first()
        .and_then(|arg| Path::new(arg).file_stem())
        .and_then(|stem| stem.to_str())
        .unwrap_or("novelist")
        .to_string();
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    let args = match scope::parse_args(&argv[2..], &cwd) {
        Ok(args) => args,
        Err(error) => {
            eprintln!("novelist mcp: {error}\n\n{}", help_text(&program));
            return 2;
        }
    };
    if args.help {
        print!("{}", help_text(&program));
        return 0;
    }

    crate::services::portable::init();
    let filter = tracing_subscriber::EnvFilter::try_from_env("NOVELIST_MCP_LOG")
        .unwrap_or_else(|_| "warn".into());
    let _ = tracing_subscriber::fmt()
        .with_env_filter(filter)
        .with_writer(std::io::stderr)
        .with_ansi(false)
        .try_init();

    let scope = match Scope::build(
        &args,
        &cwd,
        crate::commands::recent::recent_project_paths_readonly,
    ) {
        Ok(scope) => scope,
        Err(error) => {
            eprintln!("novelist mcp: {error}");
            return 2;
        }
    };
    #[allow(unused_mut)]
    let mut data_home = crate::services::portable::novelist_home().to_path_buf();
    // Debug builds only: let the stdio integration test keep the journal,
    // audit log and deletions out of the developer's real data and Trash.
    #[cfg(debug_assertions)]
    let trash_dir = {
        let env_dir = |name: &str| {
            std::env::var_os(name)
                .filter(|v| !v.is_empty())
                .map(PathBuf::from)
        };
        if let Some(dir) = env_dir("NOVELIST_MCP_DATA_HOME") {
            data_home = dir;
        }
        env_dir("NOVELIST_MCP_TRASH_DIR")
    };
    #[allow(unused_mut)]
    let mut server = McpServer::new(scope, args.mode, data_home);
    #[cfg(debug_assertions)]
    {
        server.trash_dir = trash_dir;
    }
    server.bridge = Some(bridge_client::BridgeClient::new(server.data_home.clone()));
    for project in &server.scope.projects {
        tracing::info!(id = %project.id, root = %project.root.display(), "serving project");
    }

    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
    {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("novelist mcp: cannot start: {error}");
            return 1;
        }
    };
    match runtime.block_on(server::serve_stdio(server)) {
        Ok(()) => 0,
        Err(error) => {
            eprintln!("novelist mcp: {error}");
            1
        }
    }
}

#[cfg(test)]
mod tests;
