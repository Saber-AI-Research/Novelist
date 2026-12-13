# Novelist MCP Agent Interface — 执行计划

日期：2026-12-06
状态：阶段 0、1、2 已实现（2026-12-07），发布验收待做；阶段 3 按需排期。进度见文末「实施记录」。
设计依据：[mcp-agent-interface.md](../../design-docs/mcp-agent-interface.md)
涉及仓库：`Novelist-app`（主体）、`Novelist-homepage`（接入文档）。`Novelist-marketplace`、`novelist-backend` 不改。

> 本文件已于 2026-12-07 从仓库根目录移入 `docs/exec-plans/active/` 并登记到索引。

---

## 1. 已定决策

| # | 决策 | 结论 |
|---|---|---|
| 1 | 默认访问范围 | 只开放 `--project` 指定的项目，或当前目录的项目；`--all-recent` 需显式开启 |
| 2 | 默认档位 | `write`（带自动变更日志）；删除需 `--mode full` |
| 3 | Live 桥 | 做，放阶段 2，默认关闭；阶段 1 可独立发布 |
| 4 | 删除语义 | MCP 的删除移入系统废纸篓，不沿用应用内的永久删除 |
| 5 | 协议库 | 官方 Rust SDK `rmcp` |

### 调研后对设计的四处修正

写计划时核对了代码，下面四点与最初的设计稿不同，设计文档已同步改掉。

1. **自动检查点不能复用快照，改用独立的变更日志。**
   `snapshots::create_snapshot` 有两个副作用：(a) 最新快照若在 `min_interval_minutes`
   之内会被新快照**顶替**，总数超过 `max_count` 会淘汰最旧的——agent 的检查点会挤掉
   用户自己的快照，最坏情况是「用户 10:00 建快照 → agent 10:02 改坏 → 10:03 自动检查点
   把 10:00 那份顶掉」；(b) 开启同步的项目会立刻把快照**上传到 WebDAV**，违反
   「MCP 不触发网络」和保守同步节奏。因此阶段 1 新增按文件保存前镜像的
   **agent 变更日志**（第 4 节），不碰快照的保留与镜像。
2. **`create_snapshot` / `restore_snapshot` 推迟到阶段 3**，届时先给快照服务加
   「仅本地、不参与顶替」的创建路径。阶段 1 只保留只读的 `list_snapshots`。
3. **`create_document` 不带模板参数。** 模板占位符展开在前端
   （`app/lib/utils/template-tokens.ts`），无界面进程里没有。阶段 3 再提供读取模板的工具。
4. **不依赖 `initialize` 握手。** `rmcp 3.12.1` 支持的最新协议版本 `2026-07-28`
   已用每请求的 `_meta` 取代握手。「会话」定义为 stdio 进程的生命周期；
   客户端名称能拿到就记，拿不到留空。

---

## 2. 范围

**阶段 1（可独立发布）**：`novelist mcp` 无界面 stdio 服务，16 个工具，范围与档位，
变更日志与撤销，审计日志，接入文档。应用不必运行。

**阶段 2**：Live 桥。读选区、在编辑器内落笔、对已打开文件走缓冲区路由、设置开关、状态栏指示。

**阶段 3**：记忆/技能的 resources 与 prompts、草稿与模板、看板/画布类型化工具、
快照建立与回滚、导出、命令白名单。

**始终不做**：远程/HTTP 传输、移动端、同步/账号/发布/图床/插件安装/设置写入的任何暴露、
应用内 agent harness。

---

## 3. 目标结构

```
Agent ──stdio──> novelist mcp（同一二进制，早于 Tauri 初始化分支）
                    ├─ scope    范围、档位、路径校验
                    ├─ tools    16 个工具 → 复用 core/src/services 与 commands 的 *_inner
                    ├─ journal  变更日志（前镜像 + 撤销）
                    ├─ audit    审计日志
                    └─ bridge_client（阶段 2）──本地 socket──> GUI 内 agent_bridge
```

新增模块（全部 `#[cfg(desktop)]`，Cargo feature `mcp`，默认开启于桌面构建）：

| 路径 | 职责 |
|---|---|
| `core/src/mcp/mod.rs` | 入口 `run_stdio(args)`、参数解析、tokio runtime、日志改道 stderr |
| `core/src/mcp/server.rs` | `rmcp` 的 `ServerHandler` 实现、工具注册、server instructions |
| `core/src/mcp/scope.rs` | 允许的项目根、档位、项目相对路径解析与拒绝规则 |
| `core/src/mcp/tools/{read,write,structure,history}.rs` | 工具实现 |
| `core/src/mcp/journal.rs` | 变更日志、前镜像、保留策略、撤销 |
| `core/src/mcp/audit.rs` | `agent-log.jsonl` |
| `core/src/mcp/errors.rs` | 稳定错误码与恢复建议 |
| `core/src/services/agent_bridge.rs` + `core/src/mcp/bridge_client.rs` | 阶段 2 |
| `app/lib/services/agent-bridge.ts` | 阶段 2 |

**核心原则**：正确性不依赖 Live 桥。磁盘是唯一事实来源；无界面进程的写入对 GUI
就是一次外部写入，由既有的 watcher/轮询与 `externalConflict` 机制接住。

---

## 4. 阶段 1 契约

### 4.1 命令行

```
novelist mcp [--project <dir>]… [--all-recent] [--mode read-only|write|full]
```

- 无 `--project` 且无 `--all-recent`：当前目录含 `.novelist/` 则只开放它，否则向 stderr 报错并以非零码退出。
- `--project` 接受任意非系统目录（作者可能只有一个纯 Markdown 文件夹）。
- `--mode` 默认 `write`。不在档位内的工具不出现在 `tools/list`。
- stdin 到 EOF 即正常退出。stdout 只输出 JSON-RPC。

### 4.2 路径与可见范围

- 工具只接受**项目相对路径**（正斜杠）。拒绝：绝对路径、`..`、NUL、任何以 `.` 开头的路径段
  （因此 `.novelist/`、`.git/` 整体不可见）、任何符号链接路径段。
- 解析方式：对项目根逐级 no-follow `lstat`，再做规范化前缀检查，然后才调用现有 `*_inner`。
- 可作为文本读写的扩展名：`md markdown txt json jsonl csv kanban canvas`。
  其他文件（图片、`.litstudy` 等）在概览里列为 `asset`，阶段 1 不可读写。
- 文件名比较对 Unicode 规范化（NFC/NFD）不敏感。
- `project` 参数取 `list_projects` 返回的 `id`；范围内只有一个项目时可省略。

### 4.3 工具

| 工具 | 档位 | 入参 | 返回 | 复用 |
|---|---|---|---|---|
| `list_projects` | read | — | `[{id, name, type, root}]` | `--project` / recents（新增只读访问器，不做清理写回） |
| `get_project_overview` | read | `path?`, `depth?=3` | 按写作顺序的树 `{path, kind, words, modified}`、合计、`sort_mode`、今日字数与目标；上限 2000 项，带 `truncated` | `file_tree_meta`、`count_words_cjk`、排序见 M1.4 |
| `read_document` | read | `path`, `offset?`, `limit?=40000`（字符） | `{text, version, words, total_chars, encoding, truncated, next_offset}` | `decode_file_bytes` |
| `get_outline` | read | `path` | `[{level, title, char_offset, words}]` | `pulldown-cmark` |
| `search_project` | read | `query`, `path_prefix?`, `limit?=50`（≤200） | `[{path, line, text, match_start, match_end}]` | `search_in_project` 的内部逻辑 |
| `get_writing_stats` | read | — | 每日字数、连续天数、今日进度 | `writing_stats::get_stats_overview` |
| `list_snapshots` | read | — | `[{id, name, timestamp, file_count, total_bytes}]` | `snapshots::list_snapshots` |
| `list_agent_changes` | read | `limit?=50` | `[{change_id, at, tool, kind, path, revertable}]` | 变更日志 |
| `create_document` | write | `path`, `content` | `{path, version, change_id}`（重名时返回实际路径） | `create_file_with_body` |
| `edit_document` | write | `path`, `base_version`, `edits:[{old_text, new_text, replace_all?}]` | `{version, words_delta, change_id}` | `write_file_if_unchanged_inner` |
| `write_document` | write | `path`, `content`, `base_version` | `{version, change_id}`（只覆盖已存在的文件） | 同上 |
| `create_folder` | write | `path` | `{path, change_id}` | `create_directory` 的内部逻辑 |
| `move_item` | write | `from`, `to` | `{path, change_id}` | `rename_item_inner` / `move_item_inner` |
| `revert_agent_change` | write | `change_id` | `{path, version}` | 变更日志 |
| `open_in_editor` | write | `path`, `line?` | `{launched}` | 以 `current_exe()` 重新拉起自身，走现有 single-instance 转发 |
| `delete_item` | full | `path` | `{change_id, trashed: true}` | 新增 `trash` crate |

规则：

- **`version`** = 磁盘原始字节的 BLAKE3 十六进制。
- **`edit_document`**：读原始字节 → 比对 `base_version` → 解码 → 按顺序施加替换
  （每个 `old_text` 必须唯一命中，除非 `replace_all`；空 `old_text` 非法）→ 写前镜像 →
  `write_file_if_unchanged_inner(expected = 刚读到的文本)` → 追加日志。全部成功或全部不动。
- **换行**：文件是 CRLF 时，把入参里的 LF 归一成 CRLF 后再匹配与写入；BOM、末尾换行、原编码（GBK 等）原样保留。
- **`move_item`**：同目录改名走 `rename_item_inner`，跨目录同名走 `move_item_inner`。
  同时改目录和文件名返回 `invalid_request`，提示分两步——不做没有回滚保证的两段事务。
- **`.kanban` / `.canvas`**：写入前校验 JSON 可解析且顶层结构符合现有编辑器的读取约定，否则 `invalid_content`。
- **写作统计**：agent 的磁盘写入不计入用户的每日字数（统计由前端按键入增量记录，本来就不经过这里）。
- 每个工具带 `readOnlyHint` / `destructiveHint` / `idempotentHint` 注解。
- 限额：单次写入正文 ≤ 4 MiB；可编辑文件 ≤ 32 MiB；超限返回 `too_large`。

### 4.4 错误码

工具失败以 `isError: true` 返回 `{code, message, hint}`：

| code | 含义 | hint |
|---|---|---|
| `not_in_scope` | 路径或项目不在允许范围 | 列出可用项目 |
| `not_found` | 文件不存在 | — |
| `version_conflict` | 文件在读取之后变了 | 附当前 `version`，重读后再改 |
| `no_unique_match` | `old_text` 命中 0 次或多次 | 附命中次数，加上下文 |
| `invalid_request` / `invalid_content` | 入参或内容不合法 | 具体原因 |
| `too_large` | 超过限额 | 分页或缩小 |
| `not_revertable` | 该变更无法自动撤销 | 说明原因（如需从废纸篓恢复） |
| `app_not_running` | 需要 Live 桥（阶段 2 起） | 启动应用并开启开关 |

### 4.5 变更日志（取代自动快照）

位置：`<novelist_home>/agent-journal/<blake3(project_storage_key)>/`，键与 `snapshots_dir` 同法。
设备本地，在项目目录之外，因此不进入快照和同步。目录 `0700`，文件 `0600`。

- `journal.jsonl`：每次变更一行
  `{id, at, session, client?, tool, kind, path, to_path?, pre_hash?, post_hash?, blob?}`，
  `kind ∈ create | modify | move | delete | mkdir | revert`。
- `blobs/<id>`：前镜像的**原始字节**（保留原编码）。`modify` 必存；`delete` 单个文件且 ≤ 8 MiB 时也存。
- 顺序：先落前镜像并 fsync，再执行写入；写入失败则丢弃前镜像，不留日志行。
- 保留：每项目最新 500 条且前镜像合计 ≤ 64 MiB，追加时裁剪最旧的。

撤销规则（`revert_agent_change`，撤销本身也记一条 `revert`，可再撤销）：

| kind | 条件 | 动作 |
|---|---|---|
| `modify` | 当前 `version == post_hash` | 原子写回前镜像字节 |
| `create` | 当前 `version == post_hash` | 移入废纸篓 |
| `move` | 目标仍在、原路径空闲 | 反向移动/改名 |
| `mkdir` | 目录为空 | 删除空目录 |
| `delete` | 有前镜像且原路径空闲 | 从前镜像恢复；否则 `not_revertable`，提示去系统废纸篓 |

条件不满足一律 `version_conflict` 或 `not_revertable`，绝不强行覆盖。

### 4.6 审计日志

`<novelist_home>/logs/agent-log.jsonl`，写法对齐 `services/sync_log.rs`：每次工具调用一行
`{at, session, client?, tool, project, path?, code, ms}`，不记正文；超过 512 KiB 裁到较新的一半；
尽力而为，不因记录失败让工具失败。

---

## 5. 任务分解

规模：S ≈ 半天内，M ≈ 1–2 天，L ≈ 3 天以上。每个任务的测试与实现一起提交。

### 阶段 0 — 验证性原型（先做，决定后面是否要改方案）

| ID | 任务 | 验收 | 规模 |
|---|---|---|---|
| P0.1 | 加 `rmcp = "3.12"`（features: `server`, `macros`, `transport-io`）到桌面目标依赖；在 `run()` 最前面加 `mcp` 分支，只注册一个 `ping` 工具 | 调试构建下用管道喂 JSON-RPC，`tools/list` 返回 `ping`；stdout 无任何非协议输出 | S |
| P0.2 | 确认分支早于 `handle_early_exit_flags()`、`tauri::Builder`、single-instance；`portable::init()` 仍被调用 | 应用已在运行时再起 `novelist mcp` 不被转发、不退出、不出窗口 | S |
| P0.3 | 日志改道：`mcp` 模式下 `tracing_subscriber` 用 `.with_writer(std::io::stderr)`（默认写 stdout），启动埋点不打印 | 集成测试断言 stdout 每一行都是合法 JSON-RPC | S |
| P0.4 | 用 Claude Code 实连原型，确认握手与工具调用 | 手工记录一次成功会话 | S |
| P0.5 | 评估 `rmcp` 带来的依赖体积与编译时间；记录数据 | 若明显超出可接受范围，改走手写 JSON-RPC 的备选并更新本计划 | S |

阶段 0 结束做一次**安全评审**（第 7 节清单），通过后进入阶段 1。

### 阶段 1 — 无界面服务

| ID | 任务 | 关键改动 | 验收 | 规模 |
|---|---|---|---|---|
| M1.1 | 参数解析与范围 | `mcp/mod.rs`、`mcp/scope.rs`；`recent.rs` 增加 `pub(crate)` 只读访问器 | 单测覆盖：无参数在项目目录/非项目目录、多个 `--project`、`--all-recent`、三种档位下 `tools/list` 的差异 | M |
| M1.2 | 路径校验 | `scope.rs` | 单测覆盖：`..`、绝对路径、NUL、点目录、文件/目录符号链接、指向项目外的链接、NFC/NFD 中文文件名、Windows 盘符与反斜杠 | M |
| M1.3 | 错误模型与审计日志 | `mcp/errors.rs`、`mcp/audit.rs` | 每个错误码有单测；日志裁剪有单测；日志内容不含正文 | S |
| M1.4 | 写作顺序 | 把 `export.rs` 的 `compare_export_names` 提成共享函数，并补齐侧边栏的全部 `SortMode`（含 `custom` 读 `view.json` 的 `order`） | **同一份夹具表**同时跑 Rust 与 `app/lib/utils/file-sort.ts` 的测试，结果一致（第二章 < 第十章、阿拉伯与中文数字混排、无编号标题） | M |
| M1.5 | 只读工具 | `tools/read.rs`：`list_projects`、`get_project_overview`、`read_document`、`get_outline`、`search_project`、`get_writing_stats`、`list_snapshots` | 单测：CJK 字数与前端夹具一致；GBK 文件读出正确并报告编码；分页边界不切开代理对/组合字符；2000 项截断 | L |
| M1.6 | 变更日志 | `mcp/journal.rs` | 单测：前镜像先落盘；写失败不留行；保留裁剪；权限位；五种 `kind` 的撤销及其失败条件 | L |
| M1.7 | 文本写入工具 | `tools/write.rs`：`create_document`、`edit_document`、`write_document`；`file.rs` 暴露按哈希比对的原子字节写回（给撤销用） | 单测：版本冲突、唯一命中/多次命中/零命中、`replace_all`、CRLF、BOM、GBK 往返、重名避让、`.kanban`/`.canvas` 非法内容被拒 | L |
| M1.8 | 结构工具 | `tools/structure.rs`：`create_folder`、`move_item`、`delete_item`；新增 `trash = "5"`（桌面目标） | 单测：改名后 sidecar（草稿、发布状态、managed name）随迁；同时改目录与文件名被拒；删除后文件在废纸篓且日志有记录 | M |
| M1.9 | 历史工具 | `tools/history.rs`：`list_agent_changes`、`revert_agent_change` | 单测：改 → 撤销 → 再撤销；撤销前文件被第三方改动时返回 `version_conflict` | S |
| M1.10 | `open_in_editor` | 以 `current_exe()` 加 `-g <abs>:<line>` 分离启动 | 单测只验证参数构造；真实拉起列入发布验收 | S |
| M1.11 | server instructions 与工具描述 | `mcp/server.rs` | 描述写清：先看概览、优先 `edit_document`、保留作者的标点与排版、失败时按 `hint` 处理；每个工具的入参出参有 schema | S |
| M1.12 | stdio 集成测试 | `core/tests/mcp_stdio.rs`：用 `CARGO_BIN_EXE_novelist` 起真实二进制 | 一条端到端脚本：列项目 → 概览 → 读 → 改 → 版本冲突 → 撤销；断言 stdout 纯净、EOF 后退出码 0 | M |
| M1.13 | CLI shim | `core/bundled-cli/novelist` 增加 `mcp` 分支，前台 `exec "$BIN" "$@"`（现有的 `>/dev/null 2>&1 & exit 0` 会切断管道）；`novelist.cmd` 对 `mcp` 不用 `start ""` | shell 测试或手工验证：经 shim 启动时管道可用 | S |
| M1.14 | 帮助文本 | `services/cli.rs` 的 `help_text` 增加 `mcp` 用法；`novelist mcp --help` | 现有 14 条 CLI 单测不回归，新增 2 条 | S |
| M1.15 | 文档 | 见第 8 节 | 接入片段按文档操作可在 Claude Code、Codex、Claude Desktop 连通 | M |

依赖：M1.1–M1.3 → 其余全部；M1.6 → M1.7/M1.8/M1.9；M1.12 在 M1.5–M1.9 之后。

**阶段 1 完成定义**

- `pnpm check`、`pnpm test`、`pnpm test:rust` 全绿；`cargo clippy --all-targets --all-features -- -D warnings` 通过；
  移动端目标的构建不包含 `mcp` 代码与依赖。
- 用 Claude Code 对一个真实的中文小说项目跑通：整理概览、改一章、撤销、改名一章（sidecar 随迁）。
- Novelist 开着同一项目时：agent 改未打开的文件 → 侧栏/内容正确；改已打开且干净的文件 → 约 1 秒内重载；
  改已打开且有未保存修改的文件 → 出现版本选择，用户草稿不丢。
- 开启 WebDAV 同步的项目上跑完整流程，`sync-log.jsonl` 里没有由 MCP 触发的同步记录。

### 阶段 2 — Live 桥

| ID | 任务 | 关键改动 | 验收 | 规模 |
|---|---|---|---|---|
| M2.0 | 原型：本地 IPC 选型 | 评估 `interprocess 2.x`（tokio）对 Unix socket / Windows 命名管道的覆盖；确认 macOS socket 路径 104 字节上限下便携模式的路径方案 | 记录结论，必要时改用 tokio 原生实现 | S |
| M2.1 | 设备本地设置 | 新文件 `<novelist_home>/agent-settings.json`（`bridge_enabled`），**不进入**账号配置同步 | 单测：默认关闭；账号同步的导出里不含该文件 | S |
| M2.2 | GUI 端点 | `services/agent_bridge.rs`：开关开启时才监听；属主专用目录 + 每次启动重新生成的 `0600` 令牌；带版本号的换行分隔 JSON | Rust 测试：无令牌/错令牌被拒；开关关闭时无 socket；应用退出后清理 | L |
| M2.3 | 请求分发 | 端点收到请求 → 向目标窗口发事件（带 `target_label`）→ 前端处理后经新命令 `agent_bridge_respond` 回传；5 秒超时返回 `app_busy` | 单测覆盖窗口选择：文件已打开的窗口优先，其次是项目根包含该路径的窗口 | M |
| M2.4 | 前端服务 | `app/lib/services/agent-bridge.ts`：`getEditorState`、`readBuffer`、`applyEdits`、`replaceSelection`、`insertAtCursor`；在 `app-events.svelte.ts` 注册监听 | vitest 单测 + Playwright 浏览器 E2E（mock IPC 触发事件，断言编辑器内容、可撤销、已保存） | L |
| M2.5 | 写入路由 | `mcp/bridge_client.rs`；`read_document` 对已打开且有未保存修改的文件返回缓冲区内容并标 `source: "editor"` | 路由表四种情形各有测试（未打开 / 普通模式 / 大文件模式 / 带冲突标记） | L |
| M2.6 | 大文件保护 | 标签页处于 `largeFile`（viewport）模式时不走编辑器：干净则走磁盘，有未保存修改则返回 `unsaved_large_file` | 跑三条 rope 不变量测试：`cargo test --release rope_file_integrity_mandatory rope_scenario rope_webview_integration` | M |
| M2.7 | 输入法与统计 | IME 合成期间不施加 agent 事务，排队到合成结束，超时返回 `editor_busy`；agent 事务带独立的 `userEvent`，不计入每日写作字数 | E2E：合成中发起编辑不打断输入；统计面板数字不因 agent 落笔变化 | M |
| M2.8 | 结构操作改走 GUI | 桥已连接时改名/移动/删除由 GUI 执行并广播 `file-renamed` | E2E：已打开的标签页在 agent 改名后跟随新路径 | M |
| M2.9 | 新工具 | `get_editor_state`、`replace_selection`、`insert_at_cursor` | 桥未连接时返回 `app_not_running`；连接时行为有 E2E | M |
| M2.10 | 界面 | Settings 开关（经平台能力 `agent_bridge` 限定桌面）、状态栏「Agent 已连接」指示与断开、`en` / `zh-CN` 文案 | Playwright 截图 + 行为测试；移动端布局不出现该开关 | M |

**阶段 2 完成定义**：阶段 1 的全部验收不回归；「选中一段 → 让 agent 润色 → 编辑器内替换 → Cmd+Z 撤销」
走通；有未保存修改时 agent 改同一文件不再弹版本选择；开关关闭时进程不持有任何 IPC 端点。

### 阶段 3 — 扩展面（按需排期，各项相互独立）

| ID | 任务 | 前置 |
|---|---|---|
| M3.1 | 快照服务增加「仅本地、不顶替、不镜像」的创建路径；开放 `create_snapshot`、`restore_snapshot`（`full`，回滚前自动建一份安全快照） | 修正 1 |
| M3.2 | 项目记忆 `.novelist/ai/memory.md` 作为 resource，可读可写；`.novelist/ai/skills/*/SKILL.md` 作为 MCP prompts | — |
| M3.3 | 草稿便签、模板的读取工具 | — |
| M3.4 | 看板/画布类型化工具（`kanban_add_card` 等） | 阶段 1 的结构校验 |
| M3.5 | `export_document`，沿用 Pandoc 固定参数白名单，输出限定在项目内或用户指定的导出目录 | — |
| M3.6 | `run_command`：仅白名单内的无破坏视图命令 | 阶段 2 |
| M3.7 | Settings 里的「连接 agent」面板：一键复制各客户端配置；变更日志的界面浏览与撤销 | 阶段 1 |

---

## 6. 测试计划

| 层 | 内容 | 命令 |
|---|---|---|
| Rust 单测 | 范围、路径、工具、日志、撤销 | `pnpm test:rust` |
| Rust 集成 | 真实二进制走 stdio 的端到端脚本 | `cargo test --locked --test mcp_stdio` |
| 共享夹具 | 排序与字数的 Rust/TS 一致性 | `pnpm test` + `pnpm test:rust` |
| 前端单测（阶段 2） | `agent-bridge.ts` | `pnpm test` |
| 浏览器 E2E（阶段 2） | 编辑器落笔、撤销、IME、标签页跟随、设置开关 | `pnpm test:e2e:browser` |
| Rope 不变量（阶段 2） | 触及 `Editor.svelte` / `tabs.svelte.ts` 后必跑 | `cargo test --release rope_file_integrity_mandatory rope_scenario rope_webview_integration` |

必须覆盖的 CJK 与数据安全用例：GBK/Big5 文件往返、CRLF、BOM、中文文件名的 NFC/NFD、
补充平面汉字的分页与字数、整行长段落的唯一命中、符号链接逃逸、并发写入的版本冲突、
写入中途失败时原文件完好。

日常迭代只做 Web 与 Rust 验证。下列项目留到**发布准备**，在打包产物上逐平台确认，未跑的平台不标通过：

| 平台 | 验收项 |
|---|---|
| macOS | `Novelist.app/Contents/MacOS/novelist mcp` 经管道可用；从终端与从 Claude Desktop 启动时访问 `~/Documents` 的 TCC 表现；`open_in_editor` 冷启动与热转发；废纸篓 |
| Windows | 发布版是 GUI 子系统，确认父进程重定向的管道可用；不可用则新增控制台子系统的 `novelist-mcp.exe` 目标；回收站 |
| Linux | 无显示环境下 `novelist mcp` 可启动（分支早于 GTK 初始化）；freedesktop 废纸篓 |

---

## 7. 安全评审清单（阶段 0 结束时过一遍，阶段 2 开工前再过一遍）

- [ ] 新增的命令面只有 stdio 子命令；没有端口、没有网络客户端。
- [ ] 任何工具都读不到 `.novelist/`、同步配置、全局设置、凭据；用测试证明。
- [ ] 路径校验对符号链接、`..`、大小写与规范化变体都有测试。
- [ ] 默认档位下不存在永久删除数据的路径；`delete_item` 只进废纸篓。
- [ ] 变更日志与审计日志的权限位、保留上限、不含密钥。
- [ ] MCP 进程不触发同步、不上传快照。
- [ ] 残余风险已记录：检查后写入之间的 TOCTOU 与现有命令同级；稿件正文中的提示注入只能靠档位与撤销兜底。
- [ ] （阶段 2）桥默认关闭；socket 目录属主专用；令牌握手；Windows 管道 ACL 仅当前用户。
- [ ] `docs/SECURITY.md` 已更新，并写明「本地 IPC 端点不属于网络客户端」。

---

## 8. 文档联动

| 文件 | 改动 | 时机 |
|---|---|---|
| `Novelist-app/docs/design-docs/mcp-agent-interface.md` | 随实现保持为现状描述，去掉「提案」标记 | 阶段 1 发布 |
| `Novelist-app/docs/SECURITY.md` | 新增 agent 接口一节与规则 | 阶段 1 |
| `Novelist-app/docs/design-docs/cli-and-windows.md` | `mcp` 子命令、shim 的前台分支 | 阶段 1 |
| `Novelist-app/docs/design-docs/feature-boundaries.md`、`ARCHITECTURE.md` | 归类为 Infrastructure；架构图加一条 | 阶段 1 |
| `Novelist-app/AGENTS.md`（Design Philosophy） | 内核规则补一句：MCP server 与本地 IPC 不算模型集成或网络客户端 | 阶段 1 |
| `Novelist-app/docs/references/agent-mcp.md`（新） | 用户向：各客户端配置片段、档位、撤销、常见问题 | 阶段 1 |
| `Novelist-app/docs/product-specs/`（新） | 用户可见行为与验收标准 | 阶段 1 |
| `Novelist-app/CHANGELOG.md`、`docs/releases/` | 发布说明 | 各阶段发布 |
| `Novelist-homepage/src/content/docs/{en,zh}/` | 「连接 AI agent」页面 | 阶段 1 发布后，按 `npm run deploy` 流程上线 |
| 根 `CLAUDE.md` | 项目关系图加一行 | 阶段 1 |

接入片段示例（写入文档时以打包后的真实路径为准）：

```json
{ "mcpServers": { "novelist": {
    "command": "/Applications/Novelist.app/Contents/MacOS/novelist",
    "args": ["mcp", "--project", "/path/to/我的小说"] } } }
```

---

## 9. 发布与回滚

- 阶段 1 随一个次版本发布，在 CHANGELOG 标为新功能。它是纯增量：不启动 `novelist mcp` 就没有任何行为变化。
- 回滚手段：Cargo feature `mcp` 可整体关闭；子命令被移除后 `novelist mcp` 退回为普通参数处理。
- 变更日志目录在 `novelist_home` 下，卸载或回滚不影响项目文件。
- 阶段 2 的开关默认关闭，回滚等价于不开开关。

---

## 10. 风险登记

| 风险 | 影响 | 应对 |
|---|---|---|
| `rmcp` 3.x API 与预期不符，或体积/编译时间过大 | 阶段 1 延期 | P0.1、P0.5 先验证；备选为手写只含 tools 的 stdio 协议层 |
| Windows GUI 子系统下管道不可用 | Windows 无法接入 | 发布验收项；备选控制台子系统目标 |
| macOS TCC 权限归属到父进程 | 部分客户端访问 `~/Documents` 失败 | 发布验收项；文档给出授权说明 |
| 复用的 `*_inner` 隐含依赖 Tauri 运行时 | 无界面下崩溃 | P0 原型与 M1.12 集成测试尽早暴露；所需状态（`EncodingState`）在进程内自建 |
| 排序/字数的 Rust 与 TS 实现漂移 | 概览顺序与侧栏不一致 | M1.4 的共享夹具表 |
| 前镜像占用磁盘 | 长会话后日志膨胀 | 500 条 / 64 MiB 上限并在追加时裁剪 |
| 阶段 1 中用户有未保存修改时 agent 改同一文件 | 弹版本选择 | 既有机制保证不丢稿；文档说明；阶段 2 消除 |
| 桥未连接时 agent 改名已打开的文件 | 标签页指向旧路径 | 等同 Finder 改名的既有行为；补回归测试；阶段 2 的 M2.8 消除 |
| 稿件正文携带提示注入 | agent 被诱导做越权操作 | 范围限定、档位、可撤销、对外动作一律不暴露 |

---

## 11. 下一步

1. 过一遍本计划，确认四处修正可接受。
2. 做阶段 0 的五个原型任务与安全评审。
3. 按 M1.1 → M1.15 推进阶段 1。

---

## 实施记录

### 2026-12-07 — 阶段 0、阶段 1

分支 `feat/mcp-agent-interface`（未提交）。

| ID | 状态 | 备注 |
|---|---|---|
| P0.1–P0.3 | 完成 | `rmcp 3.12`（`server`、`transport-io`，未开 `macros`，`ServerHandler` 手写）；分支在 `run()` 最前；日志只走 stderr，集成测试断言 stdout 纯净 |
| P0.4 | 待发布验收 | 用真实二进制喂 JSON-RPC 验证了握手、`tools/list`、调用；Claude Code 实连放到打包产物上做 |
| P0.5 | 部分 | `Cargo.lock` 新增 23 项（含 `syn`、`digest` 等已有 crate 的第二个版本与 `trash` 在 Windows 上的 `windows*`）；发布构建体积留到发布准备时与上一版对比 |
| M1.1–M1.14 | 完成 | 偏差见设计文档第 11 节 |
| M1.15 | 完成（homepage 除外） | `docs/references/agent-mcp.md`、产品规格、SECURITY、cli-and-windows、feature-boundaries、ARCHITECTURE、AGENTS、CHANGELOG、根 `CLAUDE.md` |

验证结果：`cargo test --locked` 全部通过（库 1400 通过 / 6 忽略，`mcp_stdio` 4 条）；
`cargo fmt --check` 通过；clippy 在 CI 的 1.93.1 规则下无新告警（本机 1.99 对既有的
`pandoc.rs`、`snapshots.rs` 报两条与本次无关的告警）；`pnpm test` 中共享排序夹具通过。

未验证、不得标为通过：Windows `novelist.cmd` 的 `mcp` 分支、各平台打包产物的发布验收（第 6 节表格）、
阶段 1 完成定义中「应用开着同一项目」与「WebDAV 项目上无 MCP 触发的同步」两条（需真实应用）、移动端构建排除。

### 2026-12-07 — 阶段 2

| ID | 状态 | 备注 |
|---|---|---|
| M2.0 | 完成 | 用 tokio 原生 `UnixListener` / `named_pipe`，tokio 加 `net` feature；不引入 `interprocess`。macOS socket 路径超过 100 字节时回退到临时目录下属主专用文件夹 |
| M2.1 | 完成 | `agent-settings.json`，默认关闭；配置同步只带四类前缀字段，不含它 |
| M2.2 | 完成 | `services/agent_bridge.rs`：开关开启才监听；`0700` 目录、`0600` socket 与发现文件；每次启动换令牌；退出清理 |
| M2.3 | 完成 | 事件 `agent-bridge-request`（带 `target_label`）→ `agent_bridge_respond`；读 2 秒、写 15 秒超时 |
| M2.4 | 完成 | `app/lib/services/agent-bridge.ts`；没有单独的 `getEditorState` 等五个导出，统一为 `handleAgentBridgeRequest(method, params)` |
| M2.5 | 完成 | `mcp/bridge_client.rs`、`mcp/live.rs`；路由表四种情形均有测试 |
| M2.6 | 调整后完成 | 代码中没有 viewport 模式；保护对象改为只读档（≥ 3.5 MB），一律走磁盘。三条 rope 不变量测试在当前代码中不存在 |
| M2.7 | 调整后完成 | IME 合成中直接返回 `editor_busy`，不排队；agent 事务带 `agentEditAnnotation` 与 `input.agent`，写作统计扣除（E2E 验证 1 vs 7） |
| M2.8 | 调整后完成 | 改名仍在 MCP 进程执行（sidecar 迁移只有一处），完成后 `notify_renamed`，GUI 按各窗口路径广播 `file-renamed` |
| M2.9 | 完成 | `get_editor_state`、`replace_selection`、`insert_at_cursor`；桥不可用时 `app_not_running` |
| M2.10 | 完成 | Settings 开关（能力 `agent_bridge`）、状态栏指示与断开、`en` / `zh-CN` 文案 |

验证：`cargo test --locked` 全部通过（库 1422 / 6 忽略，`mcp_stdio` 4 条）；`cargo fmt --check`、
clippy（CI 规则）通过；`pnpm check` 0 错误；`pnpm test:full` 1725 条通过（一条 styled-copy 性能用例
在与 E2E 并行时超时，单独重跑通过）；`pnpm test:e2e:browser` 332 条通过；`agent-bridge.spec.ts`
在 WebKit 与 Chromium 各 4 条通过。

未验证、不得标为通过：Windows 命名管道（本机没有 Windows 目标，未编译检查）；打包产物上的阶段 2 完成定义
（真实应用里「选中 → 润色 → 替换 → Cmd+Z」、开关关闭时无端点）。

