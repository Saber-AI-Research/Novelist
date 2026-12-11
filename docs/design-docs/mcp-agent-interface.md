# MCP Agent Interface（外部 Agent 操作 Novelist）

> Status: **阶段 1、阶段 2 已实现**（2026-12-07），各平台打包产物的发布验收待做；阶段 3 按需排期。
> 文末五项决策已确认。实现与设计的出入见第 11 节。执行计划：
> [2026-12-06-mcp-agent-interface.md](../exec-plans/active/2026-12-06-mcp-agent-interface.md)；
> 用户接入文档：[agent-mcp.md](../references/agent-mcp.md)。

## 1. 目标与非目标

让外部 agent（Claude Code、Codex、Cursor、Claude Desktop 等任何 MCP 客户端）
以 Novelist 的语义操作写作项目：读稿、改稿、整理章节、建快照、看统计，
并在应用运行时与正在写作的用户协作（读取选区、在编辑器内落笔）。

这与「Prompt as UI」一致，也不违反内核规则：Novelist 只做 **MCP server**，
模型由 agent 自带；二进制里仍然没有模型集成，也不新增任何网络客户端或监听端口。

非目标：

- 不在应用内重建 agent harness（之前已经用户同意移除）。
- 不提供远程 / HTTP 传输，不支持移动端（iOS/Android 无法启动子进程）。
- 不暴露同步、账号、发布、图床、插件安装、设置写入、更新器。
- 不替代插件系统；QuickJS 插件权限模型不变。

## 2. 为什么不让 agent 直接改文件

有文件权限的 agent 今天就能直接改项目里的 `.md`，watcher 也会接住。MCP 补的是：

| 直接改文件缺什么 | MCP 层提供什么 |
|---|---|
| 裸 `mv` 会让 sidecar（草稿、发布状态、managed name）成为孤儿 | 走 `rename_item_inner` / `move_item_inner` 的重命名事务 |
| 不知道章节顺序、字数、项目类型 | 数字感知排序（第二章 < 第十章）、`count_words_cjk`、项目概览 |
| 会把 GBK 等非 UTF-8 文件写坏 | 复用编码保持的保存路径 |
| 看不到未保存的缓冲区和选区 | Live 桥（第 5 节） |
| 没有回滚、没有审计、没有范围限制 | 变更日志与逐条撤销、审计日志、项目根限定 |
| Claude Desktop 这类客户端根本没有文件权限 | 同一套工具即可使用 |

## 3. 架构：一个二进制，两种模式

```mermaid
flowchart LR
  Agent["MCP 客户端<br/>Claude Code / Codex / Cursor"] -- "stdio (JSON-RPC)" --> MCP["novelist mcp<br/>无界面进程，同一二进制"]
  MCP -- "Core 层：直接调用" --> Svc["core/src/services<br/>原子写 / 重命名事务 / 快照 / 搜索"]
  Svc --> Disk[("项目文件")]
  MCP -. "Live 层：本地 socket，可选" .-> Bridge["GUI 内 Agent Bridge"]
  Bridge --> FE["tabsStore / commandRegistry / CM6"]
  Disk -- "watcher + 1s 轮询" --> FE
```

**传输只用 stdio。** `novelist mcp` 是现有二进制的子命令，在 `run()` 里与
`handle_early_exit_flags()` 同一位置分支，早于 `tauri::Builder` 和
single-instance 插件，因此不会创建窗口，也不会被转发给已运行的实例后退出。

方案对比：

| 方案 | 结论 | 理由 |
|---|---|---|
| **A. 同一二进制的 stdio 子命令 + 可选 Live 桥** | **采用** | 复用 Rust 的路径校验/原子写/编码；版本永远与应用一致；应用没开也能用；无端口 |
| B. 应用内嵌回环 HTTP server | 否决 | 新增监听面（DNS rebinding、浏览器跨源）；应用必须运行；与内核规则冲突 |
| C. 独立 Node/TS 包直接读写文件 | 否决 | 路径安全、编码、重命名事务都要重写一遍并长期保持同步 |

可行性依据：`commands/file.rs` 里带 `tauri::State` / `WebviewWindow` 的命令都已拆出
`*_inner` 函数（`read_file_inner`、`write_file_if_unchanged_inner`、
`rename_item_inner`、`move_item_inner`），快照、搜索、项目配置本来就不依赖 Tauri 运行时。

**核心原则：正确性从不依赖 Live 桥。** 磁盘是唯一事实来源。GUI 已把「外部写入」
当作一等路径（`file-lifecycle.md`：干净标签页约 1 秒内自动重载，脏标签页进入
`externalConflict` 版本选择，且不会被自动保存覆盖）。无界面进程的写入对 GUI
而言就是一次外部写入，现有不变量原样成立。Live 桥只改善体验。

## 4. 工具面

工具少而完整，按阶段开放。所有路径都是**项目相对路径**（正斜杠）；
未被当前权限档位允许的工具不出现在 `tools/list` 里，而不是调用时再失败。
每个工具带 MCP 注解（`readOnlyHint` / `destructiveHint` / `idempotentHint`），
让客户端自行决定是否向用户确认。

### 阶段 1（无界面，应用无需运行）

| 工具 | 档位 | 说明 | 复用 |
|---|---|---|---|
| `list_projects` | read | 可访问的项目：名称、类型、路径 | recents + 启动参数 |
| `get_project_overview` | read | 目录树（写作顺序）、每篇字数、总字数、今日进度。agent 的第一步 | `list_directory`、`count_words_cjk`、导出用的数字排序 |
| `read_document` | read | 返回文本、`version`、字数；按字符 `offset`/`limit` 分页 | `read_file_inner` |
| `get_outline` | read | 标题层级 + 每节字数 | `pulldown-cmark` |
| `search_project` | read | 全项目检索，上限 200 条 | `search_in_project` |
| `get_writing_stats` | read | 每日字数与目标 | `writing_stats` |
| `list_snapshots` | read | 快照列表 | `snapshots` |
| `list_agent_changes` | read | agent 变更日志 | 新增（见第 6 节） |
| `create_document` | write | 新建文件并写入正文，重名自动避让 | `create_file_with_body` |
| `edit_document` | write | `[{old_text, new_text}]` 精确替换，全部成功或全部不动 | `write_file_if_unchanged_inner` |
| `write_document` | write | 整篇覆盖；目标已存在时必须带 `base_version` | 同上 |
| `create_folder` | write | 新建目录 | `create_directory` |
| `move_item` | write | 重命名 / 移动，sidecar 一并迁移 | 重命名事务 |
| `revert_agent_change` | write | 撤销日志中的一条变更 | 新增（见第 6 节） |
| `open_in_editor` | write | 在 Novelist 里打开文件并跳转到行 | 现有 CLI 打开路径（single-instance 转发） |
| `delete_item` | destructive | 移入系统废纸篓 | 新增 `trash` 依赖 |

设计要点：

- **编辑用文本匹配，不用偏移量。** 小说段落常是一整行，行号无意义；
  UTF-8 字节 / UTF-16 / 码点三种偏移在 CJK 文本里是经典 bug 源。`edit_document`
  要求 `old_text` 在全文中唯一命中，否则返回 `no_unique_match`，让 agent 加上下文重试。
- **乐观并发。** `read_document` 返回的 `version` 是磁盘字节的 BLAKE3。写入时
  重新读盘比对 `base_version`，再交给 `write_file_if_unchanged_inner` 做第二次检查；
  不一致返回 `version_conflict` 和当前版本，agent 重读后再改。
- **错误是给 agent 看的。** 统一返回稳定的 `code`、`message` 和一句恢复建议 `hint`：
  `not_in_scope`、`not_found`、`version_conflict`、`no_unique_match`、`invalid_request`、
  `invalid_content`、`too_large`、`not_revertable`、`app_not_running`、`internal`
  （阶段 2 另加 `unresolved_conflict`、`editor_busy`、`not_saved`（编辑已进编辑器但保存失败）、
  `outcome_unknown`（编辑发出后连接中断，结果未知）等桥相关的码）。
- **`.kanban` / `.canvas`** 阶段 1 当作文档读写，但写入前做 JSON 与结构校验，
  拒绝会损坏看板的内容。类型化工具留到阶段 3。
- 文件名比较需对 Unicode 规范化（NFC/NFD）不敏感，避免中文文件名在 macOS 上匹配失败。
- `create_document` 不带模板参数：模板占位符展开在前端
  （`app/lib/utils/template-tokens.ts`），无界面进程里没有。
- 快照的建立与回滚不在阶段 1：现有 `create_snapshot` 会按保留策略顶替/淘汰用户的快照，
  并在开启同步的项目上立即上传到 WebDAV，不能被 agent 随意触发。

### 阶段 2（Live 桥，应用运行且用户已开启；已实现）

| 工具 | 说明 |
|---|---|
| `get_editor_state` | 窗口、当前项目、标签页、活动文件、光标、选区文本、脏标记 |
| `replace_selection` / `insert_at_cursor` | 「润色我选中的这段」：作为一次 CM6 事务落笔，可撤销 |
| （路由，无新工具） | `edit_document` 等命中已打开文件时改走编辑器缓冲区，见第 5 节 |

### 阶段 3

- 项目记忆与技能：`.novelist/ai/memory.md` 作为 resource，`.novelist/ai/skills/*`
  作为 MCP prompts（在客户端里表现为斜杠命令），与 AI Talk 共用一份「设定集」。
- 草稿便签、模板的读写；看板/画布的类型化工具（`kanban_add_card` 等）。
- `create_snapshot` / `restore_snapshot`（`full` 档）：先给快照服务加
  「仅本地、不顶替、不镜像」的创建路径；回滚前自动建一份安全快照。
- `export_document`（Pandoc，沿用现有固定参数白名单，输出路径受限）。
- `run_command`：只对白名单内的无破坏视图命令开放，不做任意命令执行。

### Resources 与 server instructions

各客户端对 resources 的支持参差，所以**工具是主接口**，resources 只做镜像
（项目概览、记忆、单个文件）。server 的 `instructions` 字段写一段简短工作守则：
先看概览、用 `edit_document` 而不是整篇重写、保留作者的标点与 CJK 排版习惯、
不要直接碰 `.novelist/`。

## 5. Live 桥（阶段 2，已实现）

GUI 侧 `services/agent_bridge.rs`：一个本地 IPC 端点（macOS/Linux 为 Unix
domain socket，Windows 为命名管道），收到请求后向目标窗口发 `agent-bridge-request`
事件（带 `target_label`），由前端 `app/lib/services/agent-bridge.ts` 处理，
经 `agent_bridge_respond` 命令回传。不是网络监听，没有端口。MCP 侧客户端是
`core/src/mcp/bridge_client.rs`，路由在 `core/src/mcp/live.rs`。

- **默认关闭**。Settings → 编辑器 → Agent 组里的「允许 Agent 使用编辑器」，
  存在设备本地的 `<novelist_home>/agent-settings.json`，不进入账号配置同步
  （配置同步只带 `preferences/`、`shortcuts/`、`ai/`、`webdav/` 字段）。关闭时不创建端点。
- 端点：`<novelist_home>/agent-bridge/bridge.sock`（目录 `0700`、socket `0600`）；
  路径超过 100 字节（便携模式）时改用临时目录下属主专用的 `novelist-<hash>/`，并校验属主。
  Windows 管道名 `\\.\pipe\novelist-agent-<hash>`，拒绝远程客户端，默认 DACL
  只给创建者、管理员和 SYSTEM 写权限。
- 发现文件 `<novelist_home>/agent-bridge/bridge.json`（`0600`）记录端点与 32 字节随机令牌；
  每次开始监听都换新令牌，停止或退出时删除端点与发现文件。客户端第一行必须是带令牌的
  `hello`，令牌按常数时间比较，不对就回 `unauthorized` 并断开；未认证的连接不计入客户端列表。
- 协议：换行分隔 JSON，单行上限 24 MiB，每连接串行。方法：`state`（全部窗口，GUI 侧补上
  规范化路径）、`read`、`save`、`apply`、`selection_edit`、`notify_renamed`。
- 状态栏显示「Agent：<客户端名>」，点击即断开全部连接；Settings 里同样可断开。

**并发控制用文档对象身份。** CodeMirror 的 `Text` 不可变，任何编辑都会换对象。
`read` 返回一个绑定到当前文档对象（或后台标签页的已存 `EditorState`、或纯文本）的令牌；
`apply` / `selection_edit` 发现对象变了就回 `stale`，MCP 侧映射为 `version_conflict`。
不需要两端实现同一种哈希。

写入路由（`live.rs` 顶部注释是权威版本）：

| 目标文件状态 | 路径 |
|---|---|
| 桥未开启、应用未运行，或未在任何窗口打开 | 无界面原子写（同阶段 1） |
| 已打开，但不是 CodeMirror（`.kanban`、`.canvas`、插件文件编辑器） | 无界面原子写 |
| 已打开，**只读档**（≥ 3.5 MB，`Editor.svelte` 的 `FILE_SIZE_READONLY`） | 无界面原子写，由 watcher 重载 |
| 带 `externalConflict` | 读取走磁盘；写入拒绝，`unresolved_conflict` |
| 已打开的普通文本标签页 | 先保存作者未保存的修改，再施加一次 CM6 事务并由应用保存 |

说明：

- 设计稿里的「大文件 viewport 模式」在当前代码中不存在，各档位的 CodeMirror 都装着全文；
  需要保护的是只读档（程序化 `dispatch` 能绕过 `EditorState.readOnly`），因此桥对它一律不走编辑器。
- 有未保存修改时，先让应用保存作者的文字，再读盘作为变更日志的前镜像，然后落 agent 的修改。
  这样 `revert_agent_change` 恢复的正好是作者自己的文字，不会把作者的修改一并撤掉。
- 编辑器里的修改带 `agentEditAnnotation` 和 `userEvent: "input.agent"`，进入撤销历史
  （Cmd+Z 可撤），但 `Editor.svelte` 把它的字数从写作统计的会话基线里扣掉，跨窗格同步时也带着这个标记。
- 输入法合成期间（`isImeComposing`）直接回 `editor_busy`，不排队；合成会改动文档，排队后令牌反正也会失效。
- 后台标签页：有已存 `EditorState` 的，对它施加事务并存回（保留撤销历史）；只有文本的，改 `tab.content`。
- 改名/移动仍由 MCP 进程在磁盘上执行（sidecar 迁移与变更日志只有一处实现），之后发
  `notify_renamed`，GUI 侧按各窗口自己打开时用的路径（可能经过符号链接）换算后广播 `file-renamed`，
  标签页随之跟随。设计稿原想由 GUI 执行改名，效果相同，但会出现两套迁移逻辑。

## 6. 安全模型

| 威胁 | 控制 |
|---|---|
| 被提示注入的 agent 毁稿 | 档位（见下）；每次写入前把前镜像存入变更日志，可逐条撤销；应用内的 `delete_item` 是永久删除，所以 MCP 的删除改为移入系统废纸篓并归入 destructive |
| 路径穿越 / 符号链接逃逸 | 只接受项目相对路径；逐段 `lstat` 解析（含 NFC 回退），任何一段是符号链接或 reparse point、`..`、点开头、绝对路径、盘符、反斜杠、NUL 都拒绝；最后再比对规范化后的项目前缀 |
| 读走密钥 | 可见范围对齐 `is_project_content_path`；`.novelist/` 只能经类型化工具访问；`sync-config.json`、全局设置、凭据对 MCP 不可读，任何工具都不返回 |
| 本机其他进程连桥 | 属主专用目录 + 令牌握手 + 默认关闭 |
| 稿件正文里的注入文本 | server 无法根治；工具结果一律是数据。在接入文档里向用户说明，并靠档位与可撤销的变更日志兜底 |
| 越权对外动作 | 发布、同步、图床、账号一律不暴露。agent 写入后由既有的保守同步节奏自然带走，MCP 不触发同步 |

**访问范围**由启动参数决定，配置就写在 MCP 客户端的配置里：

```
novelist mcp --project <dir> [--project <dir>…] [--mode read-only|write|full]
```

- 不带 `--project` 时：当前目录是 Novelist 项目（存在 `.novelist/` 目录）则只开放它；否则报错退出。
- `--project` 接受任意非系统目录（作者可能只有一个纯 Markdown 文件夹）。
- `--all-recent`：显式选择开放「最近项目」里的全部项目。
- `--mode` 默认 `write`；`delete_item` 仅在 `full` 下出现。

**审计日志**：`~/.novelist/logs/agent-log.jsonl`，形式对齐 `sync-log.jsonl`：
时间、客户端名（能取到时；新协议版本已用每请求 `_meta` 取代 `initialize` 握手，
不能假设一定有）、工具、路径、结果码、耗时。不记录正文，定长轮转。

**变更日志**（取代最初设想的「自动检查点快照」）位于
`<novelist_home>/agent-journal/<项目键的 BLAKE3>/`，设备本地、在项目目录之外，
因此不进入快照和同步。每次变更先落前镜像的原始字节（保留原编码）再写入，
记录 `create | modify | move | delete | mkdir | rmdir`；撤销产生的条目用同样的 kind 并带
`reverts` 字段指回原条目，因此撤销本身也能再撤销。撤销只在文件当前版本
等于该次变更的写后哈希时执行，否则报冲突，绝不强行覆盖。每项目保留最新 500 条、
前镜像合计不超过 64 MiB。

不复用快照的原因：`snapshots::create_snapshot` 在最新快照未满 `min_interval_minutes`
时会顶替它、超过 `max_count` 时淘汰最旧的，并且会把新快照镜像到 WebDAV。
agent 的检查点会挤掉用户自己的快照，还会触发网络上传。

## 7. 实现落点

| 位置 | 内容 |
|---|---|
| `core/src/mcp/` | `mod.rs`（参数、`McpServer`、分发）、`server.rs`（rmcp `ServerHandler`）、`scope.rs`、`textio.rs`、`journal.rs`、`audit.rs`、`errors.rs`、`tools/{read,write,structure,history}.rs`；阶段 2 加 `bridge_client.rs` |
| `core/src/services/file_sort.rs` | 侧栏排序的 Rust 移植，与 `file-sort.ts` 共用 `tests/fixtures/file-sort-cases.json` |
| `core/src/services/agent_bridge.rs` | GUI 侧 IPC 端点（阶段 2） |
| `core/src/commands/agent_bridge.rs` | 状态、开关、断开、`agent_bridge_respond` 四个命令（各平台都注册） |
| `core/src/mcp/bridge_client.rs`、`core/src/mcp/live.rs` | MCP 侧客户端与路由（阶段 2） |
| `app/lib/services/agent-bridge.ts`、`app/lib/stores/agent-bridge.svelte.ts` | 前端请求处理与状态（阶段 2） |
| `core/src/lib.rs` | `mcp` 子命令的早期分支 |
| `core/bundled-cli/novelist` | 增加 `mcp` 分支：前台 `exec`，不能走现在的 `& exit 0` 后台启动 |
| Cargo | 仅桌面目标、`mcp` feature 之后，移动端构建不包含 |

协议库建议用官方 Rust SDK（`rmcp`）的 stdio server；实现时再核对版本与 API。
备选是手写（只做 tools 的 stdio server 协议面很小），省一个依赖但要自己跟规范。

分类上属于 **Infrastructure**（`feature-boundaries.md`）。文档联动：
`SECURITY.md` 增加 agent 接口一节并明确「本地 IPC 端点不属于网络客户端」；
`Novelist-homepage` 的 `/docs/` 增加各客户端的接入配置片段。marketplace 与 backend 不受影响。

## 8. 分阶段与验证

| 阶段 | 交付 | 验证 |
|---|---|---|
| 0 | 评审本文，敲定待决策，安全评审 | — |
| 1 | `novelist mcp`、阶段 1 全部工具、范围与档位、变更日志与撤销、审计日志、接入文档 | Rust 单测（临时项目，含 CJK 文件名/GBK 文件/符号链接逃逸/版本冲突）；一条通过 stdio 启动真实二进制的协议冒烟测试 |
| 2 | Live 桥、编辑器路由、设置开关、状态栏指示 | 前端处理器的 Playwright 浏览器 E2E（mock IPC）；socket 鉴权的 Rust 测试；改动涉及 `tabs.svelte.ts` 时跑三条 rope 不变量测试 |
| 3 | prompts/resources、看板/画布类型化工具、导出、命令白名单 | 同上分层 |

日常迭代只做 Web/Rust 验证；Windows 与 macOS 打包后的行为留到发布准备阶段确认。

## 9. 已知风险与需实测项

- **stdout 洁净**：stdio 传输要求 stdout 只有 JSON-RPC。`mcp` 模式下
  `tracing-subscriber`、启动阶段埋点必须全部走 stderr。
- **Windows**：发布版是 GUI 子系统（`windows_subsystem = "windows"`）。父进程重定向的
  管道理论上可用，但需实测；不行就在同一 crate 加一个控制台子系统的
  `novelist-mcp.exe` 目标。`novelist.cmd` 用 `start ""` 会脱离管道，接入配置应直指 exe。
- **macOS TCC**：无界面进程访问 `~/Documents` 时，权限归属可能算到父进程
  （终端或 Claude Desktop）头上，需在打包产物上实测。
- **无 AppHandle**：模板等依赖 bundled resources 的路径需改为相对可执行文件解析。
- **跨进程竞争**：文本写锁只在进程内有效，两个进程之间依赖「检查后原子 rename」，
  与 `file-lifecycle.md` 已记录的竞争窗口相同，不新增保证。
- **阶段 1 的体验缺口**：用户有未保存修改时 agent 改同一文件，会弹版本选择框。
  有快速自动保存，窗口很短；阶段 2 消除。
- **桥未连接时改名已打开的文件**：等同 Finder 改名，需补一条回归测试确认标签页表现。

## 10. 已定决策（2026-12-06）

1. **默认访问范围**：只开放 `--project` 指定或当前目录的项目，`--all-recent` 需显式开启。
2. **默认档位**：`write`（带变更日志），删除需 `--mode full`。
3. **Live 桥**：做，放阶段 2 且默认关闭；阶段 1 可独立发布。
4. **删除语义**：MCP 的删除移入系统废纸篓，不沿用应用内的永久删除。
5. **协议库**：官方 Rust SDK `rmcp`（当前 3.12.x）；阶段 0 原型若发现体积或 API 问题，备选为手写。

## 11. 阶段 1 实现记录（2026-12-07）

与上文设计或执行计划不同的地方：

- **排序**：没有改 `export.rs` 的 `compare_export_names`，而是新建
  `services/file_sort.rs`，逐条移植 `app/lib/utils/file-sort.ts` 的全部 `SortMode`
  （含 `custom`）。两边各跑同一份 20 条夹具；导出的排序保持原样，不在本次改动范围内。
  概览读取排序设置的顺序：`project.toml` 的 `view.sort_mode` 与 `outline.order` →
  `.novelist/view.json` → 全局设置。
- **变更日志**：kind 用 `rmdir` 取代设计稿中的 `revert`，撤销以 `reverts` 字段表示。
  孤儿前镜像只在超过 600 秒宽限期后清理，避免误删并发写入中尚未登记的前镜像。
  删除时只为 8 MiB 以内的文件保存前镜像；更大的文件仍进废纸篓，但不能用
  `revert_agent_change` 恢复。
- **写回**：`file.rs` 新增 `write_bytes_if_unchanged_inner`，在文本写锁内复核磁盘字节后
  原子 rename。它**不**做 watcher 自写抑制：MCP 进程里没有 watcher，GUI 进程必须把
  这次写入当作外部修改看到。
- **`edit_document`** 的结果多了 `replacements` 与 `unchanged`；替换后与原文相同则不写盘、不记日志。
- **CRLF**：agent 看到的文本统一为 `\n`，写回时按文件原有换行还原；混合换行的文件原样写回 agent 给的文本。
- **测试钩子**：仅调试构建读取 `NOVELIST_MCP_DATA_HOME`、`NOVELIST_MCP_TRASH_DIR`，
  让集成测试不碰真实的 `~/.novelist` 与系统废纸篓（Windows 不认 `HOME`）。发布构建忽略它们。
- **CLI shim**：`novelist` 与 `novelist.cmd` 对 `mcp` 走前台并透传退出码；Windows 的 `.cmd` 分支未实测。
- **未完成的验证**：P0.4（Claude Code 实连）与 P0.5（发布构建体积）留到发布准备，在打包产物上做；
  移动端构建排除依赖 `#[cfg(all(desktop, feature = "mcp"))]` 与仅桌面目标的依赖声明，日常开发不跑移动端构建。

## 12. 阶段 2 实现记录（2026-12-07）

- 新增工具 `get_editor_state`（read-only）、`replace_selection`、`insert_at_cursor`（write），
  共 19 个工具：read-only 9、write 18、full 19。桥不可用时返回 `app_not_running`。
- `get_editor_state` 只列出在暴露项目之内、且通过与路径工具相同校验（点目录、符号链接）的文档；
  选区文本最多 20 000 字符。
- `read_document` 在文档打开且有未保存修改时返回编辑器文本，`source: "editor"`，
  `version` 以 `e` 开头；干净的标签页仍读盘。`edit_document` / `write_document` 接受两种版本，
  命中打开的标签页时结果带 `source: "editor"`。
- 新错误码：`unresolved_conflict`、`editor_busy`、`not_saved`、`outcome_unknown`。
- 选型（M2.0）：直接用 tokio 的 `UnixListener` 与 `windows::named_pipe`，未引入 `interprocess`；
  tokio 增加 `net` feature，`Cargo.lock` 不变。
- 设置项与状态：平台能力新增 `agent_bridge`（桌面且启用 `mcp` feature）。
- 测试：`services::agent_bridge` 11 条（默认关闭、权限位、错令牌、令牌轮换、断开、残留 socket、
  改名路径换算、长路径回退等）；`mcp::tests::live` 9 条，经真实 socket 连到模拟编辑器，覆盖路由表各行、
  未保存文字的撤销、输入后冲突、范围过滤、选区工具、改名通知；前端 `agent-bridge.test.ts` 8 条；
  浏览器 E2E `agent-bridge.spec.ts` 4 条 × 2 引擎（含写作统计不计入 agent 字数、IME 拒绝、设置与状态栏）。
- 计划里的三条 rope 不变量测试在当前代码中不存在（`ropey` 已不在依赖里），未运行。
- 未验证：Windows 命名管道（本机无 Windows 目标，未编译检查）、各平台打包产物上的实连。

