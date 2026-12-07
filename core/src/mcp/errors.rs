//! Stable, agent-facing error codes for `novelist mcp` tools.
//!
//! A failed tool call returns `isError: true` with `{code, message, hint}`
//! (plus optional `data`). Codes are part of the public contract documented
//! in `docs/references/agent-mcp.md`; add new ones rather than repurposing.

use crate::error::AppError;
use serde_json::{json, Value};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorCode {
    /// The path or project is outside what this server exposes.
    NotInScope,
    NotFound,
    /// The file changed after the caller read it.
    VersionConflict,
    /// An `old_text` matched zero or several times.
    NoUniqueMatch,
    InvalidRequest,
    InvalidContent,
    TooLarge,
    NotRevertable,
    /// A live-bridge tool needs the running app with the bridge turned on.
    AppNotRunning,
    /// The open document has an unresolved external-change conflict.
    UnresolvedConflict,
    /// The editor is busy (IME composition, not answering); retry shortly.
    EditorBusy,
    /// The edit is in the author's open editor but could not be saved.
    NotSaved,
    /// The app did not confirm an edit: it may or may not have been applied.
    OutcomeUnknown,
    Internal,
}

impl ErrorCode {
    pub fn as_str(self) -> &'static str {
        match self {
            ErrorCode::NotInScope => "not_in_scope",
            ErrorCode::NotFound => "not_found",
            ErrorCode::VersionConflict => "version_conflict",
            ErrorCode::NoUniqueMatch => "no_unique_match",
            ErrorCode::InvalidRequest => "invalid_request",
            ErrorCode::InvalidContent => "invalid_content",
            ErrorCode::TooLarge => "too_large",
            ErrorCode::NotRevertable => "not_revertable",
            ErrorCode::AppNotRunning => "app_not_running",
            ErrorCode::UnresolvedConflict => "unresolved_conflict",
            ErrorCode::EditorBusy => "editor_busy",
            ErrorCode::NotSaved => "not_saved",
            ErrorCode::OutcomeUnknown => "outcome_unknown",
            ErrorCode::Internal => "internal",
        }
    }
}

#[derive(Debug, Clone)]
pub struct ToolError {
    pub code: ErrorCode,
    pub message: String,
    pub hint: Option<String>,
    pub data: Option<Value>,
}

pub type ToolResult<T = Value> = Result<T, ToolError>;

impl ToolError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            hint: None,
            data: None,
        }
    }

    pub fn with_hint(mut self, hint: impl Into<String>) -> Self {
        self.hint = Some(hint.into());
        self
    }

    pub fn with_data(mut self, data: Value) -> Self {
        self.data = Some(data);
        self
    }

    pub fn not_in_scope(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::NotInScope, message)
    }

    pub fn not_found(path: &str) -> Self {
        Self::new(
            ErrorCode::NotFound,
            format!("No such file or folder: {path}"),
        )
        .with_hint("Call get_project_overview to see the project's files.")
    }

    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::InvalidRequest, message)
    }

    pub fn invalid_content(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::InvalidContent, message)
    }

    pub fn too_large(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::TooLarge, message)
    }

    pub fn internal(message: impl Into<String>) -> Self {
        Self::new(ErrorCode::Internal, message)
    }

    pub fn version_conflict(current_version: Option<&str>) -> Self {
        let error = Self::new(
            ErrorCode::VersionConflict,
            "The file changed after you read it.",
        )
        .with_hint("Call read_document again and redo the edit against the current text.");
        match current_version {
            Some(version) => error.with_data(json!({ "current_version": version })),
            None => error,
        }
    }

    pub fn to_json(&self) -> Value {
        let mut value = json!({
            "code": self.code.as_str(),
            "message": self.message,
        });
        if let Some(hint) = &self.hint {
            value["hint"] = json!(hint);
        }
        if let Some(data) = &self.data {
            value["data"] = data.clone();
        }
        value
    }
}

impl From<AppError> for ToolError {
    fn from(error: AppError) -> Self {
        match error {
            AppError::FileNotFound(path) => {
                Self::new(ErrorCode::NotFound, format!("File not found: {path}"))
            }
            AppError::PathNotAllowed(message) => Self::not_in_scope(message),
            AppError::InvalidInput(message) => Self::invalid(message),
            AppError::NotADirectory(path) => Self::invalid(format!("Not a folder: {path}")),
            AppError::Io(io) if io.kind() == std::io::ErrorKind::NotFound => {
                Self::new(ErrorCode::NotFound, io.to_string())
            }
            other => Self::internal(other.to_string()),
        }
    }
}

impl From<std::io::Error> for ToolError {
    fn from(error: std::io::Error) -> Self {
        ToolError::from(AppError::Io(error))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_code_has_a_stable_wire_name() {
        let table = [
            (ErrorCode::NotInScope, "not_in_scope"),
            (ErrorCode::NotFound, "not_found"),
            (ErrorCode::VersionConflict, "version_conflict"),
            (ErrorCode::NoUniqueMatch, "no_unique_match"),
            (ErrorCode::InvalidRequest, "invalid_request"),
            (ErrorCode::InvalidContent, "invalid_content"),
            (ErrorCode::TooLarge, "too_large"),
            (ErrorCode::NotRevertable, "not_revertable"),
            (ErrorCode::AppNotRunning, "app_not_running"),
            (ErrorCode::UnresolvedConflict, "unresolved_conflict"),
            (ErrorCode::EditorBusy, "editor_busy"),
            (ErrorCode::NotSaved, "not_saved"),
            (ErrorCode::OutcomeUnknown, "outcome_unknown"),
            (ErrorCode::Internal, "internal"),
        ];
        for (code, name) in table {
            assert_eq!(code.as_str(), name, "{code:?}");
        }
    }

    #[test]
    fn json_carries_hint_and_data_only_when_set() {
        let plain = ToolError::invalid("bad").to_json();
        assert_eq!(plain, json!({"code": "invalid_request", "message": "bad"}));

        let conflict = ToolError::version_conflict(Some("abc")).to_json();
        assert_eq!(conflict["code"], "version_conflict");
        assert_eq!(conflict["data"]["current_version"], "abc");
        assert!(conflict["hint"].as_str().unwrap().contains("read_document"));
    }

    #[test]
    fn app_errors_map_to_agent_codes() {
        let cases = [
            (AppError::FileNotFound("a".into()), "not_found"),
            (AppError::PathNotAllowed("a".into()), "not_in_scope"),
            (AppError::InvalidInput("a".into()), "invalid_request"),
            (AppError::NotADirectory("a".into()), "invalid_request"),
            (AppError::Custom("a".into()), "internal"),
            (
                AppError::Io(std::io::Error::new(std::io::ErrorKind::NotFound, "x")),
                "not_found",
            ),
        ];
        for (error, code) in cases {
            assert_eq!(ToolError::from(error).code.as_str(), code);
        }
    }
}
