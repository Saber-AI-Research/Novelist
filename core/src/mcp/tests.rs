//! End-to-end tool behaviour through [`McpServer::call`], on temp projects.

use super::scope::{Mode, Scope, ServerArgs};
use super::McpServer;
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use tempfile::TempDir;

struct Fixture {
    _tmp: TempDir,
    root: PathBuf,
    home: PathBuf,
    trash: PathBuf,
    server: McpServer,
}

fn fixture_with(mode: Mode, setup: impl FnOnce(&Path)) -> Fixture {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("长夜");
    let home = tmp.path().join("home");
    let trash = tmp.path().join("trash");
    fs::create_dir_all(&root).unwrap();
    fs::create_dir_all(&home).unwrap();
    setup(&root);
    let args = ServerArgs {
        projects: vec![root.clone()],
        all_recent: false,
        mode,
        help: false,
    };
    let scope = Scope::build(&args, tmp.path(), Vec::new).unwrap();
    let mut server = McpServer::new(scope, mode, home.clone());
    server.app_data = false;
    server.trash_dir = Some(trash.clone());
    server.launches = Some(Mutex::new(Vec::new()));
    let root = root.canonicalize().unwrap();
    Fixture {
        _tmp: tmp,
        root,
        home,
        trash,
        server,
    }
}

fn novel(root: &Path) {
    fs::create_dir_all(root.join("卷一")).unwrap();
    fs::create_dir_all(root.join(".novelist")).unwrap();
    fs::write(
        root.join("卷一/第一章.md"),
        "# 第一章 风起\n\n他推开门，雪落在肩上。\n",
    )
    .unwrap();
    fs::write(root.join("卷一/第十章.md"), "# 第十章\n\n终。\n").unwrap();
    fs::write(root.join("卷一/第二章.md"), "# 第二章\n\n夜。\n").unwrap();
    fs::write(root.join("封面.png"), [0x89, b'P', b'N', b'G']).unwrap();
}

impl Fixture {
    async fn ok(&self, tool: &str, args: Value) -> Value {
        match self.server.call(tool, args.clone(), Some("test")).await {
            Ok(value) => value,
            Err(error) => panic!("{tool} {args} failed: {:?}", error.to_json()),
        }
    }

    async fn err(&self, tool: &str, args: Value) -> String {
        match self.server.call(tool, args.clone(), None).await {
            Ok(value) => panic!("{tool} {args} unexpectedly succeeded: {value}"),
            Err(error) => error.code.as_str().to_string(),
        }
    }

    async fn version(&self, path: &str) -> String {
        self.ok("read_document", json!({"path": path})).await["version"]
            .as_str()
            .unwrap()
            .to_string()
    }

    fn read(&self, rel: &str) -> String {
        fs::read_to_string(self.root.join(rel)).unwrap()
    }
}

#[tokio::test]
async fn mode_controls_the_tool_list_and_calls() {
    let names = |f: &Fixture| f.server.tools().map(|t| t.name).collect::<Vec<_>>();
    let ro = fixture_with(Mode::ReadOnly, novel);
    assert_eq!(names(&ro).len(), 9);
    assert!(!names(&ro).contains(&"edit_document"));
    assert_eq!(
        ro.err("create_folder", json!({"path": "x"})).await,
        "not_in_scope"
    );

    let write = fixture_with(Mode::Write, novel);
    assert_eq!(names(&write).len(), 18);
    assert!(!names(&write).contains(&"delete_item"));
    assert_eq!(
        write.err("delete_item", json!({"path": "封面.png"})).await,
        "not_in_scope"
    );

    let full = fixture_with(Mode::Full, novel);
    assert_eq!(names(&full).len(), 19);
    assert_eq!(full.err("no_such_tool", json!({})).await, "invalid_request");
}

#[tokio::test]
async fn overview_follows_sidebar_order_and_counts_cjk_words() {
    let f = fixture_with(Mode::ReadOnly, novel);
    let overview = f.ok("get_project_overview", json!({})).await;
    let paths: Vec<&str> = overview["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["path"].as_str().unwrap())
        .collect();
    assert_eq!(
        paths,
        [
            "卷一",
            "卷一/第一章.md",
            "卷一/第二章.md",
            "卷一/第十章.md",
            "封面.png"
        ]
    );
    let items = overview["items"].as_array().unwrap();
    assert_eq!(items[4]["kind"], "asset");
    // "# 第一章 风起" = 5, "他推开门，雪落在肩上。" = 11 ("#" counts as a Latin word)
    assert_eq!(items[1]["words"], 17);
    assert_eq!(items[0]["words"], overview["total_words"]);
    assert_eq!(overview["documents"], 3);
    assert_eq!(overview["sort_mode"], "numeric-asc");
    assert!(!paths.iter().any(|p| p.contains(".novelist")));

    let shallow = f.ok("get_project_overview", json!({"depth": 1})).await;
    assert_eq!(shallow["items"][0]["collapsed"], true);
    assert_eq!(shallow["items"].as_array().unwrap().len(), 2);
    assert_eq!(
        f.err("get_project_overview", json!({"path": "卷一/第一章.md"}))
            .await,
        "invalid_request"
    );
}

#[tokio::test]
async fn overview_honours_custom_order_from_project_toml() {
    let f = fixture_with(Mode::ReadOnly, |root| {
        novel(root);
        fs::write(
            root.join(".novelist/project.toml"),
            "[project]\nname = \"长夜\"\n\n[outline]\norder = [\"卷一/第十章.md\"]\n\n[view]\nsort_mode = \"custom\"\n",
        )
        .unwrap();
    });
    let overview = f.ok("get_project_overview", json!({"path": "卷一"})).await;
    let paths: Vec<&str> = overview["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["path"].as_str().unwrap())
        .collect();
    assert_eq!(
        paths,
        ["卷一/第十章.md", "卷一/第一章.md", "卷一/第二章.md"]
    );
    let projects = f.ok("list_projects", json!({})).await;
    assert_eq!(projects["projects"][0]["name"], "长夜");
    assert_eq!(projects["projects"][0]["type"], "project");
}

#[tokio::test]
async fn overview_truncates_large_projects() {
    let f = fixture_with(Mode::ReadOnly, |root| {
        for i in 0..2100 {
            fs::write(root.join(format!("n{i}.txt")), "x").unwrap();
        }
    });
    let overview = f.ok("get_project_overview", json!({})).await;
    assert_eq!(overview["items"].as_array().unwrap().len(), 2000);
    assert_eq!(overview["truncated"], true);
}

#[tokio::test]
async fn read_pages_long_documents() {
    let f = fixture_with(Mode::ReadOnly, |root| {
        fs::write(root.join("长.md"), "甲乙丙丁\n".repeat(10)).unwrap();
    });
    let first = f
        .ok("read_document", json!({"path": "长.md", "limit": 12}))
        .await;
    assert_eq!(first["text"], "甲乙丙丁\n甲乙丙丁\n");
    assert_eq!(first["truncated"], true);
    assert_eq!(first["next_offset"], 10);
    assert_eq!(first["total_chars"], 50);
    let next = f
        .ok(
            "read_document",
            json!({"path": "长.md", "offset": 10, "limit": 1000}),
        )
        .await;
    assert_eq!(next["truncated"], false);
    assert_eq!(
        f.err("read_document", json!({"path": "长.md", "offset": 51}))
            .await,
        "invalid_request"
    );
    assert_eq!(
        f.err("read_document", json!({"path": "无.md"})).await,
        "not_found"
    );
}

#[tokio::test]
async fn read_refuses_non_text_and_hidden_files() {
    let f = fixture_with(Mode::ReadOnly, novel);
    assert_eq!(
        f.err("read_document", json!({"path": "封面.png"})).await,
        "invalid_request"
    );
    assert_eq!(
        f.err("read_document", json!({"path": ".novelist/project.toml"}))
            .await,
        "not_in_scope"
    );
    assert_eq!(
        f.err("read_document", json!({"path": "卷一"})).await,
        "invalid_request"
    );
}

#[tokio::test]
async fn outline_lists_headings_with_offsets_and_section_words() {
    let f = fixture_with(Mode::ReadOnly, |root| {
        fs::write(
            root.join("a.md"),
            "# 第一章\n\n一二三\n\n## 夜\n\n四五\n\n# 第二章\n\n六\n",
        )
        .unwrap();
    });
    let outline = f.ok("get_outline", json!({"path": "a.md"})).await;
    let headings = outline["headings"].as_array().unwrap();
    assert_eq!(headings.len(), 3);
    assert_eq!(headings[0]["title"], "第一章");
    assert_eq!(headings[0]["char_offset"], 0);
    assert_eq!(headings[1]["level"], 2);
    assert_eq!(headings[1]["char_offset"], 12);
    // Section "第一章" spans its subsection: # 第一章 一二三 ## 夜 四五 = 1+3+3+1+1+2
    assert_eq!(headings[0]["words"], 11);
    assert_eq!(headings[2]["title"], "第二章");
}

#[tokio::test]
async fn search_finds_cjk_text_in_sidebar_order() {
    let f = fixture_with(Mode::ReadOnly, |root| {
        novel(root);
        fs::write(root.join("卷一/第二章.md"), "雪又落下。\n").unwrap();
        fs::write(root.join(".novelist/secret.md"), "雪").unwrap();
    });
    let result = f.ok("search_project", json!({"query": "雪"})).await;
    let matches = result["matches"].as_array().unwrap();
    assert_eq!(matches.len(), 2);
    assert_eq!(matches[0]["path"], "卷一/第一章.md");
    assert_eq!(matches[0]["line"], 3);
    assert_eq!(matches[0]["match_start"], 5);
    assert_eq!(matches[0]["match_end"], 6);
    assert_eq!(matches[1]["path"], "卷一/第二章.md");

    let limited = f
        .ok("search_project", json!({"query": "雪", "limit": 1}))
        .await;
    assert_eq!(limited["truncated"], true);
    let scoped = f
        .ok(
            "search_project",
            json!({"query": "雪", "path_prefix": "卷一/第二章.md"}),
        )
        .await;
    assert_eq!(scoped["matches"].as_array().unwrap().len(), 1);
}

#[tokio::test]
async fn search_shortens_long_lines_around_the_match() {
    let f = fixture_with(Mode::ReadOnly, |root| {
        let line = format!("{}针{}", "字".repeat(500), "文".repeat(500));
        fs::write(root.join("a.md"), line).unwrap();
    });
    let result = f.ok("search_project", json!({"query": "针"})).await;
    let hit = &result["matches"][0];
    let text = hit["text"].as_str().unwrap();
    assert!(text.starts_with('…') && text.ends_with('…'));
    let start = hit["match_start"].as_u64().unwrap() as usize;
    assert_eq!(text.chars().nth(start), Some('针'));
    assert_eq!(hit["column"], 500);
}

#[tokio::test]
async fn edit_replaces_unique_passages_and_journals_the_change() {
    let f = fixture_with(Mode::Write, novel);
    let base = f.version("卷一/第一章.md").await;
    let result = f
        .ok(
            "edit_document",
            json!({"path": "卷一/第一章.md", "base_version": base, "edits": [
                {"old_text": "雪落在肩上", "new_text": "雪落满了肩头"}
            ]}),
        )
        .await;
    assert_eq!(
        f.read("卷一/第一章.md"),
        "# 第一章 风起\n\n他推开门，雪落满了肩头。\n"
    );
    assert_eq!(result["words_delta"], 1);
    assert_ne!(result["version"], json!(base));

    let changes = f.ok("list_agent_changes", json!({})).await;
    let change = &changes["changes"][0];
    assert_eq!(change["kind"], "modify");
    assert_eq!(change["tool"], "edit_document");
    assert_eq!(change["client"], "test");
    assert_eq!(change["revertable"], true);
    assert_eq!(change["change_id"], result["change_id"]);
}

#[tokio::test]
async fn edit_rejects_stale_versions_and_ambiguous_matches() {
    let f = fixture_with(Mode::Write, |root| {
        fs::write(root.join("a.md"), "他说。他说。\n").unwrap();
    });
    let base = f.version("a.md").await;
    let edit = |old: &str, all: bool| {
        json!({"path": "a.md", "base_version": base, "edits": [
            {"old_text": old, "new_text": "她说。", "replace_all": all}
        ]})
    };
    assert_eq!(
        f.err("edit_document", edit("他说。", false)).await,
        "no_unique_match"
    );
    assert_eq!(
        f.err("edit_document", edit("没有", false)).await,
        "no_unique_match"
    );
    assert_eq!(
        f.err("edit_document", json!({"path": "a.md", "base_version": base, "edits": [{"old_text": "", "new_text": "x"}]})).await,
        "invalid_request"
    );
    // Nothing changed after failures: edits are all-or-nothing.
    assert_eq!(f.read("a.md"), "他说。他说。\n");
    let result = f.ok("edit_document", edit("他说。", true)).await;
    assert_eq!(result["replacements"], 2);
    assert_eq!(f.read("a.md"), "她说。她说。\n");
    // The old version is now stale.
    assert_eq!(
        f.err("edit_document", edit("她说。", true)).await,
        "version_conflict"
    );
}

#[tokio::test]
async fn edits_apply_in_order_all_or_nothing() {
    let f = fixture_with(Mode::Write, |root| {
        fs::write(root.join("a.md"), "一二三").unwrap();
    });
    let base = f.version("a.md").await;
    let code = f
        .err(
            "edit_document",
            json!({"path": "a.md", "base_version": base, "edits": [
                {"old_text": "一", "new_text": "壹"},
                {"old_text": "四", "new_text": "肆"}
            ]}),
        )
        .await;
    assert_eq!(code, "no_unique_match");
    assert_eq!(f.read("a.md"), "一二三");
    assert!(f.ok("list_agent_changes", json!({})).await["changes"]
        .as_array()
        .unwrap()
        .is_empty());
    f.ok(
        "edit_document",
        json!({"path": "a.md", "base_version": base, "edits": [
            {"old_text": "一", "new_text": "壹"},
            {"old_text": "壹二", "new_text": "壹贰"}
        ]}),
    )
    .await;
    assert_eq!(f.read("a.md"), "壹贰三");
}

#[tokio::test]
async fn edits_keep_crlf_bom_and_gbk_bytes() {
    let (gbk, _, _) = encoding_rs::GBK.encode("第一章 风起\r\n他推开门，雪落在肩上。\r\n");
    let gbk = gbk.into_owned();
    let fixture_gbk = gbk.clone();
    let f = fixture_with(Mode::Write, move |root| {
        fs::write(root.join("gbk.txt"), &fixture_gbk).unwrap();
        fs::write(root.join("bom.md"), b"\xEF\xBB\xBFa\r\nb\r\n").unwrap();
    });
    let read = f.ok("read_document", json!({"path": "gbk.txt"})).await;
    assert_eq!(read["encoding"], "GBK");
    assert_eq!(read["line_ending"], "crlf");
    assert_eq!(read["text"], "第一章 风起\n他推开门，雪落在肩上。\n");
    f.ok(
        "edit_document",
        json!({"path": "gbk.txt", "base_version": read["version"], "edits": [
            {"old_text": "风起\n他", "new_text": "风停\n她"}
        ]}),
    )
    .await;
    let bytes = fs::read(f.root.join("gbk.txt")).unwrap();
    let (text, _, errors) = encoding_rs::GBK.decode(&bytes);
    assert!(!errors);
    assert_eq!(text, "第一章 风停\r\n她推开门，雪落在肩上。\r\n");

    let base = f.version("bom.md").await;
    f.ok(
        "write_document",
        json!({"path": "bom.md", "base_version": base, "content": "x\ny\n"}),
    )
    .await;
    assert_eq!(
        fs::read(f.root.join("bom.md")).unwrap(),
        b"\xEF\xBB\xBFx\r\ny\r\n"
    );
}

#[tokio::test]
async fn write_document_needs_an_existing_file_and_current_version() {
    let f = fixture_with(Mode::Write, novel);
    assert_eq!(
        f.err(
            "write_document",
            json!({"path": "新.md", "content": "x", "base_version": "0"})
        )
        .await,
        "not_found"
    );
    assert_eq!(
        f.err(
            "write_document",
            json!({"path": "卷一/第一章.md", "content": "x", "base_version": "stale"})
        )
        .await,
        "version_conflict"
    );
    let base = f.version("卷一/第一章.md").await;
    let same = f
        .ok(
            "write_document",
            json!({"path": "卷一/第一章.md", "content": f.read("卷一/第一章.md"), "base_version": base}),
        )
        .await;
    assert_eq!(same["unchanged"], true);
}

#[tokio::test]
async fn create_document_validates_path_type_and_content() {
    let f = fixture_with(Mode::Write, novel);
    let created = f
        .ok(
            "create_document",
            json!({"path": "卷一/第三章.md", "content": "# 第三章\n"}),
        )
        .await;
    assert_eq!(created["path"], "卷一/第三章.md");
    assert_eq!(f.read("卷一/第三章.md"), "# 第三章\n");
    assert_eq!(
        f.err(
            "create_document",
            json!({"path": "卷一/第三章.md", "content": "x"})
        )
        .await,
        "invalid_request"
    );
    assert_eq!(
        f.err(
            "create_document",
            json!({"path": "卷二/a.md", "content": "x"})
        )
        .await,
        "not_found"
    );
    assert_eq!(
        f.err("create_document", json!({"path": "a.exe", "content": "x"}))
            .await,
        "invalid_request"
    );
    assert_eq!(
        f.err(
            "create_document",
            json!({"path": "board.kanban", "content": "{\"cols\":[]}"})
        )
        .await,
        "invalid_content"
    );
    f.ok(
        "create_document",
        json!({"path": "board.kanban", "content": "{\"columns\":[]}"}),
    )
    .await;
}

#[tokio::test]
async fn kanban_edits_must_stay_valid() {
    let f = fixture_with(Mode::Write, |root| {
        fs::write(
            root.join("b.kanban"),
            r#"{"columns":[{"name":"待写","cards":[]}]}"#,
        )
        .unwrap();
    });
    let base = f.version("b.kanban").await;
    let code = f
        .err(
            "edit_document",
            json!({"path": "b.kanban", "base_version": base, "edits": [
                {"old_text": "\"cards\":[]", "new_text": "\"cards\":{}"}
            ]}),
        )
        .await;
    assert_eq!(code, "invalid_content");
}

#[tokio::test]
async fn revert_undoes_edits_and_can_itself_be_undone() {
    let f = fixture_with(Mode::Write, novel);
    let original = f.read("卷一/第一章.md");
    let base = f.version("卷一/第一章.md").await;
    let edit = f
        .ok(
            "edit_document",
            json!({"path": "卷一/第一章.md", "base_version": base, "edits": [
                {"old_text": "风起", "new_text": "风停"}
            ]}),
        )
        .await;
    let edited = f.read("卷一/第一章.md");
    let undo = f
        .ok(
            "revert_agent_change",
            json!({"change_id": edit["change_id"]}),
        )
        .await;
    assert_eq!(f.read("卷一/第一章.md"), original);
    // Undoing the same change twice is refused: the file no longer matches.
    assert_eq!(
        f.err(
            "revert_agent_change",
            json!({"change_id": edit["change_id"]})
        )
        .await,
        "version_conflict"
    );
    f.ok(
        "revert_agent_change",
        json!({"change_id": undo["change_id"]}),
    )
    .await;
    assert_eq!(f.read("卷一/第一章.md"), edited);
    let changes = f.ok("list_agent_changes", json!({})).await;
    assert_eq!(changes["total"], 3);
    assert_eq!(changes["changes"][1]["reverts"], edit["change_id"]);
}

#[tokio::test]
async fn revert_refuses_when_the_author_changed_the_file_since() {
    let f = fixture_with(Mode::Write, novel);
    let base = f.version("卷一/第一章.md").await;
    let edit = f
        .ok(
            "edit_document",
            json!({"path": "卷一/第一章.md", "base_version": base, "edits": [
                {"old_text": "风起", "new_text": "风停"}
            ]}),
        )
        .await;
    fs::write(f.root.join("卷一/第一章.md"), "作者自己改过了").unwrap();
    assert_eq!(
        f.err(
            "revert_agent_change",
            json!({"change_id": edit["change_id"]})
        )
        .await,
        "version_conflict"
    );
    assert_eq!(f.read("卷一/第一章.md"), "作者自己改过了");
    let changes = f.ok("list_agent_changes", json!({})).await;
    assert_eq!(changes["changes"][0]["revertable"], false);
    assert_eq!(
        f.err("revert_agent_change", json!({"change_id": "nope"}))
            .await,
        "not_found"
    );
}

#[tokio::test]
async fn create_folder_and_document_revert_cleanly() {
    let f = fixture_with(Mode::Write, novel);
    let folder = f.ok("create_folder", json!({"path": "卷二"})).await;
    let doc = f
        .ok(
            "create_document",
            json!({"path": "卷二/第一章.md", "content": "新"}),
        )
        .await;
    // The folder is not empty, so it cannot be removed yet.
    assert_eq!(
        f.err(
            "revert_agent_change",
            json!({"change_id": folder["change_id"]})
        )
        .await,
        "not_revertable"
    );
    let undo_create = f
        .ok(
            "revert_agent_change",
            json!({"change_id": doc["change_id"]}),
        )
        .await;
    assert!(!f.root.join("卷二/第一章.md").exists());
    assert_eq!(fs::read_dir(&f.trash).unwrap().count(), 1);
    f.ok(
        "revert_agent_change",
        json!({"change_id": folder["change_id"]}),
    )
    .await;
    assert!(!f.root.join("卷二").exists());
    // Undo of the create was a delete with a pre-image; it can come back only
    // once its folder exists again.
    assert_eq!(
        f.err(
            "revert_agent_change",
            json!({"change_id": undo_create["change_id"]})
        )
        .await,
        "not_revertable"
    );
}

#[tokio::test]
async fn move_item_renames_or_moves_but_not_both() {
    let f = fixture_with(Mode::Write, |root| {
        novel(root);
        fs::create_dir_all(root.join("卷二")).unwrap();
    });
    let renamed = f
        .ok(
            "move_item",
            json!({"from": "卷一/第十章.md", "to": "卷一/第三章.md"}),
        )
        .await;
    assert_eq!(renamed["path"], "卷一/第三章.md");
    assert!(f.root.join("卷一/第三章.md").exists());
    let moved = f
        .ok(
            "move_item",
            json!({"from": "卷一/第三章.md", "to": "卷二/第三章.md"}),
        )
        .await;
    assert_eq!(moved["path"], "卷二/第三章.md");
    assert_eq!(
        f.err(
            "move_item",
            json!({"from": "卷一/第二章.md", "to": "卷二/第九章.md"})
        )
        .await,
        "invalid_request"
    );
    assert_eq!(
        f.err(
            "move_item",
            json!({"from": "卷一/第二章.md", "to": "卷一/第一章.md"})
        )
        .await,
        "invalid_request"
    );
    assert_eq!(
        f.err("move_item", json!({"from": "卷一", "to": "卷一/卷一"}))
            .await,
        "invalid_request"
    );
    // Undo the move, then the rename.
    f.ok(
        "revert_agent_change",
        json!({"change_id": moved["change_id"]}),
    )
    .await;
    f.ok(
        "revert_agent_change",
        json!({"change_id": renamed["change_id"]}),
    )
    .await;
    assert!(f.root.join("卷一/第十章.md").exists());
    assert!(!f.root.join("卷二/第三章.md").exists());
}

#[tokio::test]
async fn rename_carries_draft_sidecars() {
    use crate::services::sidecar::{document_key, sidecar_path};
    let f = fixture_with(Mode::Write, novel);
    let draft_for = |rel: &str| {
        let key = document_key(&f.root, &f.root.join(rel)).unwrap();
        sidecar_path(&f.root, "drafts", &key, ".draft.md").unwrap()
    };
    let old_draft = draft_for("卷一/第二章.md");
    fs::create_dir_all(old_draft.parent().unwrap()).unwrap();
    fs::write(&old_draft, "草稿").unwrap();
    f.ok(
        "move_item",
        json!({"from": "卷一/第二章.md", "to": "卷一/第五章.md"}),
    )
    .await;
    assert!(f.root.join("卷一/第五章.md").exists());
    assert!(!old_draft.exists());
    assert_eq!(
        fs::read_to_string(draft_for("卷一/第五章.md")).unwrap(),
        "草稿"
    );
}

#[tokio::test]
async fn delete_moves_to_trash_and_can_be_restored() {
    let f = fixture_with(Mode::Full, novel);
    let original = f.read("卷一/第二章.md");
    let deleted = f.ok("delete_item", json!({"path": "卷一/第二章.md"})).await;
    assert_eq!(deleted["trashed"], true);
    assert_eq!(deleted["revertable"], true);
    assert!(!f.root.join("卷一/第二章.md").exists());
    assert_eq!(fs::read_dir(&f.trash).unwrap().count(), 1);
    f.ok(
        "revert_agent_change",
        json!({"change_id": deleted["change_id"]}),
    )
    .await;
    assert_eq!(f.read("卷一/第二章.md"), original);

    let folder = f.ok("delete_item", json!({"path": "卷一"})).await;
    assert_eq!(folder["revertable"], false);
    assert_eq!(
        f.err(
            "revert_agent_change",
            json!({"change_id": folder["change_id"]})
        )
        .await,
        "not_revertable"
    );
    assert_eq!(
        f.err("delete_item", json!({"path": ""})).await,
        "invalid_request"
    );
}

#[tokio::test]
async fn open_in_editor_builds_cli_arguments() {
    let f = fixture_with(Mode::Write, novel);
    f.ok(
        "open_in_editor",
        json!({"path": "卷一/第一章.md", "line": 3}),
    )
    .await;
    f.ok("open_in_editor", json!({"path": "卷一/第一章.md"}))
        .await;
    let launches = f.server.launches.as_ref().unwrap().lock().unwrap().clone();
    let abs = f.root.join("卷一/第一章.md").to_string_lossy().into_owned();
    assert_eq!(launches[0], vec!["-g".to_string(), format!("{abs}:3")]);
    assert_eq!(launches[1], vec![abs]);
    assert_eq!(
        f.err("open_in_editor", json!({"path": "卷一"})).await,
        "invalid_request"
    );
}

#[tokio::test]
async fn every_call_is_audited_without_text() {
    let f = fixture_with(Mode::Write, novel);
    let base = f.version("卷一/第一章.md").await;
    f.ok(
        "edit_document",
        json!({"path": "卷一/第一章.md", "base_version": base, "edits": [
            {"old_text": "风起", "new_text": "秘密的新句子"}
        ]}),
    )
    .await;
    f.err("read_document", json!({"path": "../x.md"})).await;
    let log = fs::read_to_string(f.home.join("logs/agent-log.jsonl")).unwrap();
    let lines: Vec<Value> = log
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect();
    assert_eq!(lines.len(), 3);
    assert_eq!(lines[1]["tool"], "edit_document");
    assert_eq!(lines[1]["code"], "ok");
    assert_eq!(lines[1]["project"], "长夜");
    assert_eq!(lines[2]["code"], "not_in_scope");
    assert!(!log.contains("秘密的新句子"));
}

#[tokio::test]
async fn journal_lives_outside_the_project() {
    let f = fixture_with(Mode::Write, novel);
    f.ok("create_folder", json!({"path": "卷二"})).await;
    assert!(f.home.join("agent-journal").is_dir());
    let inside: Vec<_> = walkdir::WalkDir::new(&f.root)
        .into_iter()
        .flatten()
        .filter(|e| e.file_name().to_string_lossy().contains("journal"))
        .collect();
    assert!(inside.is_empty());
}

#[tokio::test]
async fn several_projects_need_an_explicit_project() {
    let tmp = tempfile::tempdir().unwrap();
    let a = tmp.path().join("a");
    let b = tmp.path().join("b");
    fs::create_dir_all(&a).unwrap();
    fs::create_dir_all(&b).unwrap();
    fs::write(a.join("x.md"), "甲").unwrap();
    fs::write(b.join("x.md"), "乙").unwrap();
    let args = ServerArgs {
        projects: vec![a, b],
        all_recent: false,
        mode: Mode::ReadOnly,
        help: false,
    };
    let scope = Scope::build(&args, tmp.path(), Vec::new).unwrap();
    let mut server = McpServer::new(scope, Mode::ReadOnly, tmp.path().join("home"));
    server.app_data = false;
    let err = server
        .call("read_document", json!({"path": "x.md"}), None)
        .await
        .unwrap_err();
    assert_eq!(err.code.as_str(), "invalid_request");
    let b_text = server
        .call(
            "read_document",
            json!({"project": "b", "path": "x.md"}),
            None,
        )
        .await
        .unwrap();
    assert_eq!(b_text["text"], "乙");
}

/// Phase 2: routing through a real bridge endpoint to a simulated editor.
#[cfg(unix)]
mod live {
    use super::*;
    use crate::commands::agent_bridge::{AgentBridgeRequest, AgentBridgeStatus};
    use crate::mcp::bridge_client::BridgeClient;
    use crate::services::agent_bridge::{AgentBridge, Frontend};
    use std::collections::HashMap;
    use std::sync::{Arc, OnceLock};

    #[derive(Clone)]
    struct Tab {
        path: String,
        text: String,
        dirty: bool,
        conflict: bool,
        editable: bool,
        active: bool,
        /// UTF-16 selection.
        selection: (usize, usize),
    }

    /// Plays the webview: open tabs, tokens, save-to-disk.
    #[derive(Default)]
    struct EditorSim {
        bridge: OnceLock<AgentBridge>,
        project_dir: String,
        tabs: Mutex<Vec<Tab>>,
        tokens: Mutex<HashMap<String, String>>,
        /// Text the author "types" right after the agent reads.
        type_after_read: Mutex<Option<String>>,
        renamed: Mutex<Vec<(String, String)>>,
        saves: Mutex<Vec<String>>,
    }

    fn splice(text: &str, from: usize, to: usize, insert: &str) -> String {
        let units: Vec<u16> = text.encode_utf16().collect();
        let mut out: Vec<u16> = units[..from].to_vec();
        out.extend(insert.encode_utf16());
        out.extend_from_slice(&units[to..]);
        String::from_utf16(&out).unwrap()
    }

    impl EditorSim {
        fn reply(&self, method: &str, params: &Value) -> Result<Value, Value> {
            let err = |code: &str| Err(json!({ "code": code, "message": code }));
            let mut tabs = self.tabs.lock().unwrap();
            if method == "state" {
                let active = tabs.iter().find(|t| t.active).cloned();
                return Ok(json!({
                    "focused": true,
                    "project_dir": self.project_dir,
                    "active_path": active.as_ref().map(|t| t.path.clone()),
                    "cursor": { "line": 1, "column": 1 },
                    "selection": active.as_ref().and_then(|t| {
                        let (a, b) = t.selection;
                        (a != b).then(|| {
                            let units: Vec<u16> = t.text.encode_utf16().collect();
                            json!({ "text": String::from_utf16(&units[a..b]).unwrap(), "from_line": 1, "to_line": 1 })
                        })
                    }),
                    "tabs": tabs.iter().map(|t| json!({
                        "path": t.path, "dirty": t.dirty, "conflict": t.conflict,
                        "editable": t.editable, "active": t.active,
                    })).collect::<Vec<_>>(),
                }));
            }
            let path = params["path"].as_str().unwrap_or_default();
            let Some(tab) = tabs.iter_mut().find(|t| t.path == path) else {
                return err("not_open");
            };
            let check_token = |tab: &Tab, tokens: &HashMap<String, String>| {
                tokens.get(params["token"].as_str().unwrap_or_default()) == Some(&tab.text)
            };
            let save = |tab: &mut Tab, saves: &Mutex<Vec<String>>| {
                fs::write(&tab.path, &tab.text).unwrap();
                tab.dirty = false;
                saves.lock().unwrap().push(tab.text.clone());
            };
            match method {
                "read" => {
                    let token = format!("t{}", self.tokens.lock().unwrap().len());
                    self.tokens
                        .lock()
                        .unwrap()
                        .insert(token.clone(), tab.text.clone());
                    let reply = json!({ "text": tab.text, "token": token, "dirty": tab.dirty });
                    if let Some(typed) = self.type_after_read.lock().unwrap().take() {
                        tab.text.push_str(&typed);
                        tab.dirty = true;
                    }
                    Ok(reply)
                }
                "save" => {
                    save(tab, &self.saves);
                    Ok(json!({ "saved": true }))
                }
                "apply" => {
                    if !check_token(tab, &self.tokens.lock().unwrap()) {
                        return err("stale");
                    }
                    for change in params["changes"].as_array().unwrap() {
                        tab.text = splice(
                            &tab.text,
                            change["from"].as_u64().unwrap() as usize,
                            change["to"].as_u64().unwrap() as usize,
                            change["insert"].as_str().unwrap(),
                        );
                    }
                    save(tab, &self.saves);
                    Ok(json!({ "saved": true }))
                }
                "selection_edit" => {
                    if !check_token(tab, &self.tokens.lock().unwrap()) {
                        return err("stale");
                    }
                    let (a, b) = tab.selection;
                    let units: Vec<u16> = tab.text.encode_utf16().collect();
                    let selected = String::from_utf16(&units[a..b]).unwrap();
                    let (from, to) = if params["mode"] == "insert" {
                        (b, b)
                    } else {
                        (a, b)
                    };
                    if params["mode"] == "replace" && a == b {
                        return err("no_selection");
                    }
                    if let Some(expected) = params["expected"].as_str() {
                        if expected != selected {
                            return err("selection_mismatch");
                        }
                    }
                    let replaced = if from == to { String::new() } else { selected };
                    tab.text = splice(&tab.text, from, to, params["text"].as_str().unwrap());
                    save(tab, &self.saves);
                    Ok(json!({ "replaced": replaced }))
                }
                _ => err("invalid_request"),
            }
        }
    }

    impl Frontend for EditorSim {
        fn windows(&self) -> Vec<String> {
            vec!["main".into()]
        }
        fn send(&self, _label: &str, request: AgentBridgeRequest) -> Result<(), String> {
            let params: Value = serde_json::from_str(&request.params).unwrap();
            let (ok, payload) = match self.reply(&request.method, &params) {
                Ok(value) => (true, value),
                Err(value) => (false, value),
            };
            let bridge = self.bridge.get().unwrap().clone();
            std::thread::spawn(move || {
                bridge.respond(request.request_id, ok, &payload.to_string())
            });
            Ok(())
        }
        fn broadcast_renamed(&self, old_path: &str, new_path: &str) {
            self.renamed
                .lock()
                .unwrap()
                .push((old_path.into(), new_path.into()));
        }
        fn status_changed(&self, _status: &AgentBridgeStatus) {}
    }

    struct Live {
        f: Fixture,
        sim: Arc<EditorSim>,
        bridge: AgentBridge,
        /// The project as the GUI opened it: through a symlink.
        link: PathBuf,
    }

    impl Drop for Live {
        fn drop(&mut self) {
            self.bridge.stop();
        }
    }

    fn live(mode: Mode) -> Live {
        let mut f = fixture_with(mode, novel);
        let link = f._tmp.path().join("opened-via-link");
        std::os::unix::fs::symlink(&f.root, &link).unwrap();
        let sim = Arc::new(EditorSim {
            project_dir: link.to_string_lossy().into_owned(),
            ..Default::default()
        });
        let bridge = AgentBridge::new(f.home.clone());
        let _ = sim.bridge.set(bridge.clone());
        bridge.attach(sim.clone());
        bridge.set_enabled(true).unwrap();
        f.server.bridge = Some(BridgeClient::new(f.home.clone()));
        Live {
            f,
            sim,
            bridge,
            link,
        }
    }

    impl Live {
        fn open(&self, rel: &str, dirty_text: Option<&str>) {
            let path = self.link.join(rel).to_string_lossy().into_owned();
            let disk = fs::read_to_string(&path).unwrap();
            let mut tabs = self.sim.tabs.lock().unwrap();
            for tab in tabs.iter_mut() {
                tab.active = false;
            }
            tabs.push(Tab {
                path,
                text: dirty_text.map(str::to_string).unwrap_or(disk),
                dirty: dirty_text.is_some(),
                conflict: false,
                editable: !rel.ends_with(".kanban"),
                active: true,
                selection: (0, 0),
            });
        }
        fn tab(&self, rel: &str) -> Tab {
            let path = self.link.join(rel).to_string_lossy().into_owned();
            self.sim
                .tabs
                .lock()
                .unwrap()
                .iter()
                .find(|t| t.path == path)
                .unwrap()
                .clone()
        }
    }

    const CH1: &str = "卷一/第一章.md";

    #[tokio::test]
    async fn without_an_open_tab_edits_use_the_disk() {
        let l = live(Mode::Write);
        let read = l.f.ok("read_document", json!({"path": CH1})).await;
        assert_eq!(read["source"], "disk");
        let edited = l
            .f
            .ok("edit_document", json!({"path": CH1, "base_version": read["version"], "edits": [{"old_text": "雪", "new_text": "雨"}]}))
            .await;
        assert!(edited.get("source").is_none());
        assert!(l.f.read(CH1).contains("雨落"));
        assert!(l.sim.saves.lock().unwrap().is_empty());
    }

    #[tokio::test]
    async fn a_clean_open_tab_is_edited_in_the_editor_and_revertable() {
        let l = live(Mode::Write);
        l.open(CH1, None);
        let read = l.f.ok("read_document", json!({"path": CH1})).await;
        assert_eq!(read["source"], "disk", "clean tabs read from disk");
        let edited = l
            .f
            .ok("edit_document", json!({"path": CH1, "base_version": read["version"], "edits": [{"old_text": "雪落", "new_text": "雪轻轻落"}]}))
            .await;
        assert_eq!(edited["source"], "editor");
        assert_eq!(edited["replacements"], 1);
        assert!(l.tab(CH1).text.contains("雪轻轻落"));
        assert!(l.f.read(CH1).contains("雪轻轻落"), "the editor saved");
        assert_eq!(l.sim.saves.lock().unwrap().len(), 1);
        assert_eq!(edited["version"], l.f.version(CH1).await);

        l.f.ok(
            "revert_agent_change",
            json!({"change_id": edited["change_id"]}),
        )
        .await;
        assert!(l.f.read(CH1).contains("他推开门，雪落在肩上。"));
    }

    #[tokio::test]
    async fn unsaved_author_text_is_read_kept_and_restored_by_revert() {
        let l = live(Mode::Write);
        let disk_before = l.f.read(CH1);
        let author = format!("{disk_before}她在门外等。\n");
        l.open(CH1, Some(&author));
        let read = l.f.ok("read_document", json!({"path": CH1})).await;
        assert_eq!(read["source"], "editor");
        assert!(read["text"].as_str().unwrap().contains("她在门外等"));
        assert!(read["version"].as_str().unwrap().starts_with('e'));

        // The disk version is stale while the author has unsaved text.
        let disk_version = crate::mcp::textio::version_of(disk_before.as_bytes());
        assert_eq!(
            l.f.err("edit_document", json!({"path": CH1, "base_version": disk_version, "edits": [{"old_text": "等", "new_text": "守"}]})).await,
            "version_conflict"
        );

        let edited = l
            .f
            .ok("edit_document", json!({"path": CH1, "base_version": read["version"], "edits": [{"old_text": "等", "new_text": "守"}]}))
            .await;
        assert_eq!(edited["source"], "editor");
        // First save: the author's text; second: with the agent's edit.
        let saves = l.sim.saves.lock().unwrap().clone();
        assert_eq!(saves.len(), 2);
        assert_eq!(saves[0], author);
        assert!(l.f.read(CH1).contains("她在门外守。"));

        l.f.ok(
            "revert_agent_change",
            json!({"change_id": edited["change_id"]}),
        )
        .await;
        assert_eq!(l.f.read(CH1), author, "undo keeps the author's own text");
    }

    #[tokio::test]
    async fn typing_between_read_and_edit_is_a_version_conflict() {
        let l = live(Mode::Write);
        l.open(CH1, None);
        let read = l.f.ok("read_document", json!({"path": CH1})).await;
        *l.sim.type_after_read.lock().unwrap() = Some("新的一句。".into());
        assert_eq!(
            l.f.err("edit_document", json!({"path": CH1, "base_version": read["version"], "edits": [{"old_text": "雪", "new_text": "雨"}]})).await,
            "version_conflict"
        );
        assert!(l.tab(CH1).text.ends_with("新的一句。"));
        assert!(l.f.read(CH1).contains("雪落"), "nothing written");
        let changes = l.f.ok("list_agent_changes", json!({})).await;
        assert_eq!(changes["changes"].as_array().unwrap().len(), 0);
    }

    #[tokio::test]
    async fn conflicted_tabs_are_refused_and_structured_tabs_use_the_disk() {
        let l = live(Mode::Write);
        l.open(CH1, None);
        l.sim.tabs.lock().unwrap()[0].conflict = true;
        let read = l.f.ok("read_document", json!({"path": CH1})).await;
        assert_eq!(read["source"], "disk", "reads fall back to the disk");
        assert_eq!(
            l.f.err(
                "edit_document",
                json!({"path": CH1, "base_version": read["version"], "edits": [{"old_text": "雪", "new_text": "雨"}]})
            )
            .await,
            "unresolved_conflict"
        );
        assert!(l.f.read(CH1).contains("雪落"));

        fs::write(l.f.root.join("板.kanban"), "{\"columns\":[]}").unwrap();
        l.open("板.kanban", None);
        let read = l.f.ok("read_document", json!({"path": "板.kanban"})).await;
        let written = l
            .f
            .ok("write_document", json!({"path": "板.kanban", "base_version": read["version"], "content": "{\"columns\":[{\"title\":\"A\"}]}"}))
            .await;
        assert!(
            written.get("source").is_none(),
            "kanban tabs are not CodeMirror"
        );
        assert!(l.f.read("板.kanban").contains("\"A\""));
    }

    #[tokio::test]
    async fn editor_state_only_shows_exposed_documents() {
        let l = live(Mode::ReadOnly);
        let outside = l.f._tmp.path().join("私人.md");
        fs::write(&outside, "secret").unwrap();
        {
            let mut tabs = l.sim.tabs.lock().unwrap();
            tabs.push(Tab {
                path: outside.to_string_lossy().into_owned(),
                text: "secret".into(),
                dirty: false,
                conflict: false,
                editable: true,
                active: true,
                selection: (0, 6),
            });
        }
        let state = l.f.ok("get_editor_state", json!({})).await;
        assert_eq!(state["windows"].as_array().unwrap().len(), 0, "{state}");
        assert!(!state.to_string().contains("secret"));

        l.open(CH1, None);
        l.sim.tabs.lock().unwrap()[1].selection = (0, 4);
        let state = l.f.ok("get_editor_state", json!({})).await;
        let window = &state["windows"][0];
        assert_eq!(window["open_documents"].as_array().unwrap().len(), 1);
        assert_eq!(window["active"]["path"], CH1);
        assert_eq!(window["active"]["selection"]["text"], "# 第一");
        assert!(!state.to_string().contains("secret"));
    }

    #[tokio::test]
    async fn selection_tools_edit_the_active_document_and_journal_it() {
        let l = live(Mode::Write);
        l.open(CH1, None);
        let start = l
            .tab(CH1)
            .text
            .encode_utf16()
            .position(|u| u == '雪' as u16)
            .unwrap();
        l.sim.tabs.lock().unwrap()[0].selection = (start, start + 1);
        assert_eq!(
            l.f.err(
                "replace_selection",
                json!({"text": "雨", "expected_selection": "风"})
            )
            .await,
            "invalid_request"
        );
        let replaced =
            l.f.ok(
                "replace_selection",
                json!({"text": "雨", "expected_selection": "雪"}),
            )
            .await;
        assert_eq!(replaced["path"], CH1);
        assert_eq!(replaced["replaced"], "雪");
        assert!(l.f.read(CH1).contains("雨落在肩上"));
        l.f.ok(
            "revert_agent_change",
            json!({"change_id": replaced["change_id"]}),
        )
        .await;
        assert!(l.f.read(CH1).contains("雪落在肩上"));

        l.sim.tabs.lock().unwrap()[0].text = l.f.read(CH1);
        let inserted = l.f.ok("insert_at_cursor", json!({"text": "细"})).await;
        assert_eq!(inserted["replaced"], "");
        assert!(l.f.read(CH1).contains("雪细落"));
    }

    #[tokio::test]
    async fn renames_are_reported_in_the_windows_own_paths() {
        let l = live(Mode::Write);
        l.open(CH1, None);
        l.f.ok(
            "move_item",
            json!({"from": CH1, "to": "卷一/第一章 风起.md"}),
        )
        .await;
        let renamed = l.sim.renamed.lock().unwrap().clone();
        assert!(
            renamed.contains(&(
                l.link.join(CH1).to_string_lossy().into_owned(),
                l.link
                    .join("卷一/第一章 风起.md")
                    .to_string_lossy()
                    .into_owned(),
            )),
            "{renamed:?}"
        );
    }

    #[tokio::test]
    async fn live_tools_need_the_bridge() {
        let f = fixture_with(Mode::Write, novel);
        assert_eq!(
            f.err("get_editor_state", json!({})).await,
            "app_not_running"
        );
        assert_eq!(
            f.err("insert_at_cursor", json!({"text": "x"})).await,
            "app_not_running"
        );
        // A bridge client with no running app is the same as none.
        let mut f = f;
        f.server.bridge = Some(BridgeClient::new(f.home.clone()));
        assert_eq!(
            f.err("get_editor_state", json!({})).await,
            "app_not_running"
        );
        let read = f.ok("read_document", json!({"path": CH1})).await;
        assert_eq!(read["source"], "disk");
    }
}
