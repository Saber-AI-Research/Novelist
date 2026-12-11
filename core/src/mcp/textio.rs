//! Byte-faithful text handling for agent edits.
//!
//! A document is decoded once into [`TextFile`], which remembers everything
//! needed to write it back unchanged apart from the edit: the original
//! encoding (GBK, Big5, UTF-16…), a UTF-8 byte-order mark and the line-ending
//! style. Agents always see `\n` line endings for CRLF files; their edits are
//! converted back before matching and writing.

use super::errors::{ErrorCode, ToolError, ToolResult};
use crate::commands::file::{decode_bytes, encode_string};

/// Most text an agent may send in one write.
pub const MAX_WRITE_BYTES: usize = 4 * 1024 * 1024;
/// Largest document the text tools open.
pub const MAX_FILE_BYTES: u64 = 32 * 1024 * 1024;

/// BLAKE3 of the raw bytes, shortened to 128 bits of hex.
pub fn version_of(bytes: &[u8]) -> String {
    blake3::hash(bytes).to_hex()[..32].to_string()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LineEnding {
    Lf,
    Crlf,
    Mixed,
}

impl LineEnding {
    pub fn as_str(self) -> &'static str {
        match self {
            LineEnding::Lf => "lf",
            LineEnding::Crlf => "crlf",
            LineEnding::Mixed => "mixed",
        }
    }

    fn detect(text: &str) -> Self {
        let newlines = text.matches('\n').count();
        let crlf = text.matches("\r\n").count();
        if crlf == 0 {
            LineEnding::Lf
        } else if crlf == newlines {
            LineEnding::Crlf
        } else {
            LineEnding::Mixed
        }
    }
}

#[derive(Debug, Clone)]
pub struct TextFile {
    /// Decoded text exactly as stored (CRLF kept).
    pub raw_text: String,
    /// Non-UTF-8 encoding label, `None` for UTF-8.
    pub encoding: Option<&'static str>,
    pub utf8_bom: bool,
    pub line_ending: LineEnding,
    pub version: String,
}

impl TextFile {
    pub fn decode(bytes: &[u8]) -> Self {
        let utf8_bom = bytes.starts_with(&[0xEF, 0xBB, 0xBF]);
        let (encoding, raw_text) = decode_bytes(bytes);
        let line_ending = LineEnding::detect(&raw_text);
        Self {
            raw_text,
            encoding,
            utf8_bom,
            line_ending,
            version: version_of(bytes),
        }
    }

    pub fn encoding_name(&self) -> &'static str {
        match (self.encoding, self.utf8_bom) {
            (Some(name), _) => name,
            (None, true) => "UTF-8 (BOM)",
            (None, false) => "UTF-8",
        }
    }

    /// The text shown to agents: `\n` line endings for CRLF files.
    pub fn display_text(&self) -> String {
        match self.line_ending {
            LineEnding::Crlf => self.raw_text.replace("\r\n", "\n"),
            _ => self.raw_text.clone(),
        }
    }

    /// Convert agent text to this file's line-ending style.
    pub fn to_file_style(&self, text: &str) -> String {
        match self.line_ending {
            LineEnding::Crlf => text.replace("\r\n", "\n").replace('\n', "\r\n"),
            _ => text.to_string(),
        }
    }

    /// Encode `text` (already in file style) the way this file was stored.
    pub fn encode(&self, text: &str) -> ToolResult<Vec<u8>> {
        let mut bytes = match self.encoding {
            Some(name) => encode_string(text, name).map_err(|error| {
                ToolError::new(ErrorCode::InvalidContent, error.to_string()).with_hint(
                    "The document's encoding cannot store some characters; leave them out.",
                )
            })?,
            None => text.as_bytes().to_vec(),
        };
        if self.utf8_bom && self.encoding.is_none() {
            bytes.splice(0..0, [0xEF, 0xBB, 0xBF]);
        }
        Ok(bytes)
    }
}

/// The text a new UTF-8 document is created with.
pub fn check_write_size(text: &str) -> ToolResult<()> {
    if text.len() > MAX_WRITE_BYTES {
        return Err(ToolError::too_large(format!(
            "The text is {} bytes; one write may carry at most {MAX_WRITE_BYTES} bytes.",
            text.len()
        ))
        .with_hint("Split the change into several edit_document calls."));
    }
    Ok(())
}

pub fn check_file_size(len: u64, rel: &str) -> ToolResult<()> {
    if len > MAX_FILE_BYTES {
        return Err(ToolError::too_large(format!(
            "{rel} is {len} bytes; documents above {MAX_FILE_BYTES} bytes are not opened."
        )));
    }
    Ok(())
}

/// `.kanban` / `.canvas` / `.json` files must stay loadable. The rules mirror
/// `parseKanbanBoard` (`app/lib/components/kanban/board.ts`) and
/// `parseCanvas` (`app/lib/components/canvas/canvas-format.ts`): an empty
/// file is a new board or canvas, anything else must parse.
pub fn validate_structured(rel: &str, text: &str) -> ToolResult<()> {
    use serde_json::Value;
    let ext = rel
        .rsplit_once('.')
        .map(|(_, ext)| ext.to_ascii_lowercase())
        .unwrap_or_default();
    if !matches!(ext.as_str(), "kanban" | "canvas" | "json") {
        return Ok(());
    }
    if ext != "json" && text.trim().is_empty() {
        return Ok(());
    }
    let bad = |why: &str| Err(ToolError::invalid_content(format!("{rel}: {why}")));
    let value: Value = match serde_json::from_str(text) {
        Ok(value) => value,
        Err(error) => return bad(&format!("must be valid JSON ({error})")),
    };
    let objects = |value: Option<&Value>, what: &str| -> Result<Vec<Value>, String> {
        match value {
            None => Ok(Vec::new()),
            Some(Value::Array(items)) => {
                if items.iter().all(Value::is_object) {
                    Ok(items.clone())
                } else {
                    Err(format!("every {what} must be a JSON object"))
                }
            }
            Some(_) => Err(format!("\"{what}s\" must be an array")),
        }
    };
    match ext.as_str() {
        "kanban" => {
            let Some(columns) = value.get("columns").filter(|v| v.is_array()) else {
                return bad("expected a JSON object with a \"columns\" array");
            };
            let columns = match objects(Some(columns), "column") {
                Ok(columns) => columns,
                Err(why) => return bad(&why),
            };
            for column in &columns {
                if let Err(why) = objects(column.get("cards"), "card") {
                    return bad(&why);
                }
            }
        }
        "canvas" => {
            if !value.is_object() {
                return bad("expected a JSON object");
            }
            if let Err(why) = objects(value.get("nodes"), "node") {
                return bad(&why);
            }
            let edges = match objects(value.get("edges"), "edge") {
                Ok(edges) => edges,
                Err(why) => return bad(&why),
            };
            let named = |edge: &Value, new: &str, old: &str| {
                edge.get(new)
                    .or_else(|| edge.get(old))
                    .is_some_and(Value::is_string)
            };
            if !edges
                .iter()
                .all(|edge| named(edge, "fromNode", "from") && named(edge, "toNode", "to"))
            {
                return bad("every edge needs \"fromNode\" and \"toNode\"");
            }
        }
        _ => {}
    }
    Ok(())
}

/// Characters that must stay attached to the character before them.
fn is_continuation(ch: char) -> bool {
    matches!(ch as u32,
        0x0300..=0x036F   // combining diacritics
        | 0x1AB0..=0x1AFF
        | 0x1DC0..=0x1DFF
        | 0x20D0..=0x20FF
        | 0xFE20..=0xFE2F
        | 0xFE00..=0xFE0F // variation selectors
        | 0x200D          // zero-width joiner
        | 0x1F3FB..=0x1F3FF // skin tones
        | 0xE0100..=0xE01EF)
}

pub struct Window {
    pub text: String,
    /// Character offset of the first character after the window, if any.
    pub next_offset: Option<usize>,
}

/// Slice `text` by character offsets without splitting a character cluster,
/// preferring to end the window at a line break.
pub fn window(text: &str, offset: usize, limit: usize) -> Window {
    let chars: Vec<char> = text.chars().collect();
    let start = offset.min(chars.len());
    let mut end = start.saturating_add(limit.max(1)).min(chars.len());
    if end < chars.len() {
        // Prefer a clean line boundary in the second half of the window.
        let floor = start + (end - start) / 2;
        if let Some(at) = (floor..end).rev().find(|&i| chars[i] == '\n') {
            end = at + 1;
        }
        while end < chars.len() && (is_continuation(chars[end]) || chars[end - 1] == '\u{200D}') {
            end += 1;
        }
    }
    Window {
        text: chars[start..end].iter().collect(),
        next_offset: (end < chars.len()).then_some(end),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn utf8_bom_and_crlf_survive_a_round_trip() {
        let bytes = b"\xEF\xBB\xBFline one\r\nline two\r\n".to_vec();
        let file = TextFile::decode(&bytes);
        assert!(file.utf8_bom);
        assert_eq!(file.line_ending, LineEnding::Crlf);
        assert_eq!(file.display_text(), "line one\nline two\n");
        let back = file
            .encode(&file.to_file_style(&file.display_text()))
            .unwrap();
        assert_eq!(back, bytes);
        assert_eq!(file.encoding_name(), "UTF-8 (BOM)");
    }

    #[test]
    fn gbk_documents_are_written_back_in_gbk() {
        let (gbk, _, _) = encoding_rs::GBK.encode("第一章 风起\n他推开门，雪落在肩上。\n");
        let file = TextFile::decode(&gbk);
        assert_eq!(file.encoding_name(), "GBK");
        assert!(file.display_text().contains("雪落在肩上"));
        let edited = file.display_text().replace("风起", "风停");
        let bytes = file.encode(&file.to_file_style(&edited)).unwrap();
        let (decoded, _, errors) = encoding_rs::GBK.decode(&bytes);
        assert!(!errors);
        assert_eq!(decoded, "第一章 风停\n他推开门，雪落在肩上。\n");
    }

    #[test]
    fn unencodable_characters_are_rejected_not_mangled() {
        let (gbk, _, _) = encoding_rs::GBK.encode("第一章 风起，雪落在肩上。他推开门。");
        let file = TextFile::decode(&gbk);
        assert_eq!(file.encoding_name(), "GBK");
        let error = file.encode("emoji 😀").unwrap_err();
        assert_eq!(error.code.as_str(), "invalid_content");
    }

    #[test]
    fn mixed_line_endings_are_left_alone() {
        let file = TextFile::decode(b"a\r\nb\nc");
        assert_eq!(file.line_ending, LineEnding::Mixed);
        assert_eq!(file.display_text(), "a\r\nb\nc");
        assert_eq!(file.to_file_style("x\ny"), "x\ny");
    }

    #[test]
    fn version_tracks_raw_bytes() {
        assert_eq!(version_of(b"a"), version_of(b"a"));
        assert_ne!(version_of(b"a\n"), version_of(b"a\r\n"));
        assert_eq!(version_of(b"").len(), 32);
    }

    #[test]
    fn windows_never_split_clusters() {
        // Supplementary-plane ideograph (two UTF-16 units) and e + combining acute.
        let text = "𠀋𠀋e\u{301}x";
        let w = window(text, 0, 3);
        assert_eq!(w.text, "𠀋𠀋e\u{301}");
        assert_eq!(w.next_offset, Some(4));
        let rest = window(text, 4, 10);
        assert_eq!(rest.text, "x");
        assert_eq!(rest.next_offset, None);
        // ZWJ sequences stay whole.
        let family = "👩\u{200D}👧!";
        assert_eq!(window(family, 0, 1).text, "👩\u{200D}👧");
    }

    #[test]
    fn windows_prefer_line_breaks() {
        let text = "第一行\n第二行\n第三行";
        let w = window(text, 0, 6);
        assert_eq!(w.text, "第一行\n");
        assert_eq!(w.next_offset, Some(4));
        assert_eq!(window(text, 100, 5).text, "");
    }

    #[test]
    fn structured_files_must_keep_their_shape() {
        let cases = [
            ("b.kanban", r#"{"columns":[]}"#, true),
            (
                "b.kanban",
                r#"{"columns":[{"name":"待写","cards":[{"text":"x"}]}]}"#,
                true,
            ),
            ("b.kanban", "", true),
            ("b.kanban", r#"{"cols":[]}"#, false),
            ("b.kanban", r#"{"columns":[1]}"#, false),
            ("b.kanban", r#"{"columns":[{"cards":{}}]}"#, false),
            ("m.canvas", r#"{"nodes":[],"edges":[]}"#, true),
            ("m.canvas", r#"{"edges":[{"from":"a","to":"b"}]}"#, true),
            ("m.canvas", r#"{"edges":[{"fromNode":"a"}]}"#, false),
            ("m.canvas", r#"{"nodes":{}}"#, false),
            ("m.canvas", "<<<<<<< HEAD", false),
            ("m.canvas", "[]", false),
        ];
        for (name, text, ok) in cases {
            assert_eq!(
                validate_structured(name, text).is_ok(),
                ok,
                "{name}: {text}"
            );
        }
        assert!(validate_structured("d.json", "[1,2]").is_ok());
        assert!(validate_structured("d.json", "{").is_err());
        assert!(validate_structured("a.md", "{").is_ok());
    }

    #[test]
    fn size_limits() {
        assert!(check_write_size(&"x".repeat(MAX_WRITE_BYTES)).is_ok());
        assert_eq!(
            check_write_size(&"x".repeat(MAX_WRITE_BYTES + 1))
                .unwrap_err()
                .code
                .as_str(),
            "too_large"
        );
        assert!(check_file_size(MAX_FILE_BYTES + 1, "a.md").is_err());
    }
}
