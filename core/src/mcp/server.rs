//! Thin `rmcp` adapter over [`McpServer`]: tool listing filtered by mode,
//! JSON in, JSON out, tool failures as `isError` results.

use super::McpServer;
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, Implementation, InitializeResult,
    ListToolsResult, PaginatedRequestParams, ServerCapabilities, Tool, ToolAnnotations,
};
use rmcp::service::{RequestContext, RoleServer};
use rmcp::{ErrorData as McpError, ServerHandler, ServiceExt};
use serde_json::Value;
use std::sync::Arc;

pub const INSTRUCTIONS: &str = "\
Novelist is a writing app for novelists; this server exposes the author's \
manuscript projects (Markdown chapters, notes, kanban boards, canvases).

How to work:
- Start with get_project_overview: it lists files in the author's chapter \
order with word counts. Paths are project-relative with forward slashes.
- Read before you write: read_document returns a `version`; pass it as \
`base_version`. On version_conflict, re-read and redo the edit.
- Prefer edit_document (exact passage replacement) over write_document. \
Copy old_text exactly; include enough context to match once.
- Preserve the author's voice and formatting: full-width punctuation \
(，。！？「」『』——……), paragraph indentation, blank lines, Markdown.
- Word counts are CJK-aware: each Chinese/Japanese character is one word.
- Every change is recorded. list_agent_changes shows them and \
revert_agent_change undoes one. Tell the author what you changed.
- Failed calls return {code, message, hint}; follow the hint.
- If the author is working in Novelist with the editor bridge on, \
get_editor_state shows the open document and selection; replace_selection \
and insert_at_cursor write there as one undoable step. Edits to open \
documents go through the editor automatically.
- Hidden files (.novelist/, .git/) and anything outside the project are not \
accessible, by design.";

pub struct NovelistMcp {
    inner: Arc<McpServer>,
}

fn to_tool(spec: &super::tools::ToolSpec) -> Tool {
    let schema = match (spec.schema)() {
        Value::Object(map) => map,
        _ => serde_json::Map::new(),
    };
    Tool::new(spec.name, spec.description, Arc::new(schema))
        .with_title(spec.title)
        .with_annotations(
            ToolAnnotations::with_title(spec.title)
                .read_only(spec.read_only)
                .destructive(spec.destructive)
                .idempotent(spec.idempotent)
                .open_world(false),
        )
}

impl ServerHandler for NovelistMcp {
    fn get_info(&self) -> InitializeResult {
        InitializeResult::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(
                Implementation::new("novelist", env!("CARGO_PKG_VERSION")).with_title("Novelist"),
            )
            .with_instructions(INSTRUCTIONS)
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, McpError> {
        Ok(ListToolsResult {
            tools: self.inner.tools().map(to_tool).collect(),
            ..Default::default()
        })
    }

    fn get_tool(&self, name: &str) -> Option<Tool> {
        self.inner
            .tools()
            .find(|spec| spec.name == name)
            .map(to_tool)
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        let client = context.client_info().map(|info| info.name);
        let args = request.arguments.map(Value::Object).unwrap_or(Value::Null);
        let result = match self
            .inner
            .call(&request.name, args, client.as_deref())
            .await
        {
            Ok(value) => CallToolResult::structured(value),
            Err(error) => CallToolResult::structured_error(error.to_json()),
        };
        Ok(result.into())
    }
}

/// Serve until the client closes stdin.
pub async fn serve_stdio(server: McpServer) -> Result<(), String> {
    let handler = NovelistMcp {
        inner: Arc::new(server),
    };
    let running = handler
        .serve(rmcp::transport::stdio())
        .await
        .map_err(|error| format!("MCP handshake failed: {error}"))?;
    running
        .waiting()
        .await
        .map_err(|error| format!("MCP server stopped: {error}"))?;
    Ok(())
}
