//! `novelist mcp` end to end: the real binary over stdio, the way an agent
//! launches it. Asserts stdout carries only JSON-RPC and the process exits
//! cleanly at EOF.
#![cfg(all(feature = "mcp", not(any(target_os = "android", target_os = "ios"))))]

use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::path::Path;
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

struct Session {
    child: Child,
    stdin: Option<ChildStdin>,
    stdout: BufReader<ChildStdout>,
    next_id: u64,
}

impl Session {
    fn start(project: &Path, home: &Path, mode: &str) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_novelist"))
            .args(["mcp", "--project"])
            .arg(project)
            .args(["--mode", mode])
            .env("HOME", home)
            .env("NOVELIST_MCP_DATA_HOME", home.join("data"))
            .env("NOVELIST_MCP_TRASH_DIR", home.join("trash"))
            .env_remove("RUST_LOG")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("start novelist mcp");
        let stdin = child.stdin.take();
        let stdout = BufReader::new(child.stdout.take().unwrap());
        let mut session = Self {
            child,
            stdin,
            stdout,
            next_id: 1,
        };
        let init = session.request(
            "initialize",
            json!({
                "protocolVersion": "2025-06-18",
                "capabilities": {},
                "clientInfo": {"name": "mcp-stdio-test", "version": "1"}
            }),
        );
        assert_eq!(init["serverInfo"]["name"], "novelist");
        assert!(init["instructions"]
            .as_str()
            .unwrap()
            .contains("edit_document"));
        session.send(json!({"jsonrpc": "2.0", "method": "notifications/initialized"}));
        session
    }

    fn send(&mut self, message: Value) {
        let stdin = self.stdin.as_mut().unwrap();
        writeln!(stdin, "{message}").unwrap();
        stdin.flush().unwrap();
    }

    fn request(&mut self, method: &str, params: Value) -> Value {
        let id = self.next_id;
        self.next_id += 1;
        self.send(json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params}));
        loop {
            let mut line = String::new();
            assert!(
                self.stdout.read_line(&mut line).unwrap() > 0,
                "server closed stdout"
            );
            let message: Value = serde_json::from_str(line.trim())
                .unwrap_or_else(|e| panic!("stdout is not JSON-RPC ({e}): {line:?}"));
            assert_eq!(message["jsonrpc"], "2.0", "{message}");
            if message["id"] == json!(id) {
                assert!(message.get("error").is_none(), "{message}");
                return message["result"].clone();
            }
        }
    }

    /// `(is_error, structured content)`.
    fn tool(&mut self, name: &str, arguments: Value) -> (bool, Value) {
        let result = self.request("tools/call", json!({"name": name, "arguments": arguments}));
        (
            result["isError"].as_bool().unwrap_or(false),
            result["structuredContent"].clone(),
        )
    }

    fn ok(&mut self, name: &str, arguments: Value) -> Value {
        let (is_error, value) = self.tool(name, arguments.clone());
        assert!(!is_error, "{name} {arguments}: {value}");
        value
    }

    fn finish(mut self) {
        drop(self.stdin.take());
        let mut rest = String::new();
        std::io::Read::read_to_string(&mut self.stdout, &mut rest).unwrap();
        for line in rest.lines().filter(|l| !l.trim().is_empty()) {
            serde_json::from_str::<Value>(line).expect("trailing stdout is JSON-RPC");
        }
        let status = self.child.wait().unwrap();
        assert!(status.success(), "exit status {status}");
    }
}

fn novel(dir: &Path) {
    std::fs::create_dir_all(dir.join("卷一")).unwrap();
    std::fs::create_dir_all(dir.join(".novelist")).unwrap();
    std::fs::write(
        dir.join("卷一/第一章.md"),
        "# 第一章 风起\r\n\r\n他推开门，雪落在肩上。\r\n",
    )
    .unwrap();
    std::fs::write(dir.join("卷一/第十章.md"), "# 第十章\n").unwrap();
    std::fs::write(dir.join("卷一/第二章.md"), "# 第二章\n").unwrap();
}

#[test]
fn agent_session_reads_edits_conflicts_and_reverts() {
    let tmp = tempfile::tempdir().unwrap();
    let project = tmp.path().join("长夜");
    let home = tmp.path().join("home");
    std::fs::create_dir_all(&home).unwrap();
    novel(&project);
    let chapter = project.join("卷一/第一章.md");
    let original = std::fs::read(&chapter).unwrap();

    let mut s = Session::start(&project, &home, "full");
    let tools = s.request("tools/list", json!({}));
    assert_eq!(tools["tools"].as_array().unwrap().len(), 19);

    let projects = s.ok("list_projects", json!({}));
    assert_eq!(projects["projects"][0]["id"], "长夜");
    assert_eq!(projects["mode"], "full");

    let overview = s.ok("get_project_overview", json!({}));
    let paths: Vec<&str> = overview["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|i| i["path"].as_str().unwrap())
        .collect();
    assert_eq!(
        paths,
        ["卷一", "卷一/第一章.md", "卷一/第二章.md", "卷一/第十章.md"]
    );

    let read = s.ok("read_document", json!({"path": "卷一/第一章.md"}));
    assert_eq!(read["text"], "# 第一章 风起\n\n他推开门，雪落在肩上。\n");
    let base = read["version"].clone();

    let edit = s.ok(
        "edit_document",
        json!({"path": "卷一/第一章.md", "base_version": base, "edits": [
            {"old_text": "雪落在肩上。\n", "new_text": "雪落满了肩头。\n"}
        ]}),
    );
    assert_eq!(
        std::fs::read(&chapter).unwrap(),
        "# 第一章 风起\r\n\r\n他推开门，雪落满了肩头。\r\n".as_bytes()
    );

    // A second edit against the stale version is refused.
    let (is_error, conflict) = s.tool(
        "edit_document",
        json!({"path": "卷一/第一章.md", "base_version": base, "edits": [
            {"old_text": "风起", "new_text": "风停"}
        ]}),
    );
    assert!(is_error);
    assert_eq!(conflict["code"], "version_conflict");
    assert_eq!(conflict["data"]["current_version"], edit["version"]);

    let (is_error, escape) = s.tool("read_document", json!({"path": "../../etc/hosts"}));
    assert!(is_error);
    assert_eq!(escape["code"], "not_in_scope");

    let changes = s.ok("list_agent_changes", json!({}));
    assert_eq!(changes["changes"][0]["client"], "mcp-stdio-test");
    s.ok(
        "revert_agent_change",
        json!({"change_id": edit["change_id"]}),
    );
    assert_eq!(std::fs::read(&chapter).unwrap(), original);

    let stats = s.ok("get_writing_stats", json!({}));
    assert!(stats.get("available").is_some());
    let snapshots = s.ok("list_snapshots", json!({}));
    assert!(snapshots["snapshots"].as_array().unwrap().is_empty());

    let deleted = s.ok("delete_item", json!({"path": "卷一/第十章.md"}));
    assert_eq!(deleted["trashed"], true);
    assert!(home.join("trash").read_dir().unwrap().next().is_some());

    s.finish();
    assert!(home.join("data/agent-journal").is_dir());
    assert!(home.join("data/logs/agent-log.jsonl").is_file());
}

#[test]
fn read_only_mode_hides_write_tools() {
    let tmp = tempfile::tempdir().unwrap();
    let project = tmp.path().join("book");
    novel(&project);
    let mut s = Session::start(&project, tmp.path(), "read-only");
    let tools = s.request("tools/list", json!({}));
    let names: Vec<&str> = tools["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert_eq!(names.len(), 9);
    assert!(!names.contains(&"edit_document"));
    let (is_error, refused) = s.tool("create_folder", json!({"path": "卷二"}));
    assert!(is_error);
    assert_eq!(refused["code"], "not_in_scope");
    assert!(!project.join("卷二").exists());
    s.finish();
}

#[test]
fn refuses_to_start_without_a_project() {
    let tmp = tempfile::tempdir().unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_novelist"))
        .arg("mcp")
        .current_dir(tmp.path())
        .env("HOME", tmp.path())
        .stdin(Stdio::null())
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(2));
    assert!(output.stdout.is_empty(), "stdout must stay clean");
    assert!(String::from_utf8_lossy(&output.stderr).contains("--project"));
}

#[test]
fn help_prints_usage() {
    let output = Command::new(env!("CARGO_BIN_EXE_novelist"))
        .args(["mcp", "--help"])
        .output()
        .unwrap();
    assert!(output.status.success());
    let text = String::from_utf8_lossy(&output.stdout);
    assert!(text.contains("--mode"), "{text}");
}
