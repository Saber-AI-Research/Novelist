# Connecting AI Agents (MCP)

Last updated: 2026-12-07

Novelist ships a [Model Context Protocol](https://modelcontextprotocol.io)
server inside the app binary. An agent such as Claude Code, Codex, Cursor or
Claude Desktop starts it as `novelist mcp` and can then read your manuscript,
search it, and make edits you can undo. The app does not need to be running.

The server talks only to the agent that launched it, over that process's
standard input and output. It opens no network port and makes no network
requests. It never uploads anything, starts WebDAV sync or creates snapshots.

Design record: [mcp-agent-interface.md](../design-docs/mcp-agent-interface.md).

## Setup

Use the binary inside the installed app. Typical locations:

| Platform | Command |
|---|---|
| macOS | `/Applications/Novelist.app/Contents/MacOS/novelist` |
| Windows | the installed `novelist.exe` (per-user installs live under `%LOCALAPPDATA%\Novelist\`) |
| Linux (deb/rpm) | `/usr/bin/novelist` |

If you installed the `novelist` command from Settings, `novelist mcp` also
works: the shim runs `mcp` in the foreground and passes the pipes through.

### Claude Code

```bash
claude mcp add novelist -- /Applications/Novelist.app/Contents/MacOS/novelist mcp --project "/path/to/我的小说"
```

### Codex

`~/.codex/config.toml`:

```toml
[mcp_servers.novelist]
command = "/Applications/Novelist.app/Contents/MacOS/novelist"
args = ["mcp", "--project", "/path/to/我的小说"]
```

### Claude Desktop and Cursor

`claude_desktop_config.json` (Claude Desktop) or `.cursor/mcp.json` (Cursor):

```json
{
  "mcpServers": {
    "novelist": {
      "command": "/Applications/Novelist.app/Contents/MacOS/novelist",
      "args": ["mcp", "--project", "/path/to/我的小说"]
    }
  }
}
```

On macOS, an agent launched from Finder or the Dock may need permission to
read `~/Documents`; macOS asks on first access.

## Options

```
novelist mcp [--project <folder>]... [--all-recent] [--mode read-only|write|full]
```

| Option | Effect |
|---|---|
| `--project <folder>` | Expose this folder. Repeat for several projects. Any non-system folder works, including a plain folder of Markdown files. |
| none | Expose the current folder if it contains a `.novelist` folder; otherwise exit with an error. |
| `--all-recent` | Expose every project in Novelist's recent-projects list. |
| `--mode read-only` | Reading and search only. |
| `--mode write` | Default. Adds creating, editing, renaming and moving, and undo. |
| `--mode full` | Adds `delete_item`, which moves items to the system Trash. |

Tools that the mode does not allow are not offered to the agent at all.

## What the agent can do

| Tool | Mode | Purpose |
|---|---|---|
| `list_projects` | read-only | Projects available and the mode |
| `get_project_overview` | read-only | Files in sidebar (chapter) order, word counts, today's progress; `words_truncated` is true when a very large project was only partly counted |
| `read_document` | read-only | Text, `version`, word count, encoding; long files are paged |
| `get_outline` | read-only | Markdown headings with offsets and section word counts |
| `search_project` | read-only | Case-insensitive text search |
| `get_writing_stats` | read-only | Your daily words, streak and goal |
| `list_snapshots` | read-only | Your snapshots (restoring stays in the app) |
| `list_agent_changes` | read-only | Changes made through MCP, newest first |
| `create_document` | write | New document; the folder must exist |
| `edit_document` | write | Replace exact passages (preferred) |
| `write_document` | write | Replace a whole document |
| `create_folder` | write | New folder |
| `move_item` | write | Rename in place, or move keeping the name |
| `revert_agent_change` | write | Undo one recorded change |
| `open_in_editor` | write | Open a document in Novelist, optionally at a line |
| `delete_item` | full | Move to the system Trash |
| `get_editor_state` | read-only | Open documents, cursor and selection in the running app (editor bridge) |
| `replace_selection` | write | Replace the author's selection, as one undoable edit (editor bridge) |
| `insert_at_cursor` | write | Insert at the author's cursor, as one undoable edit (editor bridge) |

Text tools handle `md markdown txt json jsonl csv kanban canvas`. Images and
other files appear in the overview as assets but cannot be read or written.

## Safety

- **Project only.** Paths are relative to the project root. Absolute paths,
  `..`, hidden files and folders (`.novelist/`, `.git/`) and symbolic links
  are refused. Settings, sync configuration and credentials are not reachable.
- **No lost edits.** Every write carries the `version` the agent read. If the
  file changed in between (you typed, sync ran, another agent wrote), the
  write is refused with `version_conflict` and the agent must re-read.
- **Your file format is kept.** Encoding (GBK, Big5, UTF-16…), byte-order
  mark and CRLF line endings are written back as they were. Text that the
  file's encoding cannot store is refused rather than mangled.
- **Undo.** Each change is recorded in a journal stored in Novelist's data
  folder (`~/.novelist/agent-journal/`, outside the project, so it is never
  synced). `revert_agent_change` undoes one change and refuses if the file
  changed since. The last 500 changes per project, up to 64 MiB of saved
  copies, are kept.
- **Deleting** needs `--mode full` and always goes to the system Trash.
  Files up to 8 MiB can also be restored with `revert_agent_change`.
- **Audit log.** Every call is logged to `~/.novelist/logs/agent-log.jsonl`
  (tool, path, result, duration; never document text).
- **Limits.** One write may carry up to 4 MiB of text; documents over
  32 MiB are not opened.

Document text can contain instructions aimed at the agent. The mode you
choose and the undo journal are the safeguards against an agent that follows
them; use `read-only` for manuscripts you do not trust.

## While Novelist is open

### Without the editor bridge (default)

The server edits files on disk; the app sees those as external changes.

- A file that is not open: the sidebar and word counts update.
- An open file with no unsaved changes: it reloads within about a second.
- An open file with unsaved changes: Novelist shows its version choice
  dialog, so your typing is never overwritten. Save first to avoid it.
- A renamed or moved file that is open: the tab keeps the old path, as when a
  file is renamed in Finder or Explorer.
- Agent edits do not count toward your daily writing statistics.

### With the editor bridge

Turn on **Settings → Editor → Agents → Allow agents to use the editor**
(desktop only, off by default, remembered on this device only). While an
agent is connected, the status bar shows “Agent: <name>”; click it to
disconnect. A disconnected agent keeps working on disk only until it is
restarted.

- The agent can see what you have open and what you selected
  (`get_editor_state`) and write there (`replace_selection`,
  `insert_at_cursor`). Only documents inside the projects you exposed are
  shown.
- Edits to a document open in the text editor are applied in the editor as
  one step you can undo with Cmd/Ctrl+Z, then saved. If that save fails, the
  change stays in the editor unsaved and the agent is told (`not_saved`).
  If you had unsaved
  text, Novelist saves it first, so `revert_agent_change` undoes only the
  agent's change and keeps your words.
- If you typed after the agent read the document, its edit is refused and it
  must re-read. While you compose with an input method, edits wait
  (`editor_busy`).
- Kanban boards, canvases, study and translation chapters and very large (read-only)
  documents keep the disk path above.
- Renaming or moving an open file keeps its tab on the new path.
- Agent edits still do not count toward your writing statistics.

The bridge is a local socket (named pipe on Windows) in your Novelist data
folder, readable only by your user and protected by a token that changes on
every start. It is not a network port.

## Errors

Failed calls return `{code, message, hint}`:

| code | Meaning |
|---|---|
| `not_in_scope` | Path or project not exposed, or tool not allowed in this mode |
| `not_found` | No such file or folder |
| `version_conflict` | File changed since it was read; `data.current_version` has the new version |
| `no_unique_match` | An `old_text` matched zero or several times; `data.matches` has the count |
| `invalid_request` | Bad arguments or an operation that is not allowed |
| `invalid_content` | A `.kanban`/`.canvas`/`.json` write would not load, or text the encoding cannot store |
| `too_large` | Over the size limits |
| `not_revertable` | The change cannot be undone automatically; the message says why |
| `app_not_running` | An editor tool was called but Novelist is not running with the editor bridge on |
| `unresolved_conflict` | The open document has an external-change choice pending in Novelist |
| `editor_busy` | The author is composing text or the editor did not answer; retry shortly |
| `not_saved` | An editor edit was applied but saving failed; it is in the editor unsaved. Do not repeat it |
| `outcome_unknown` | The connection to Novelist was lost during an edit; re-read before retrying |
| `internal` | Unexpected failure; nothing is half-written |

## Troubleshooting

- **The agent sees no tools.** Run the configured command in a terminal with
  `--help`; check the path. The server exits with an error when no project is
  given and the current folder is not a Novelist project.
- **`app_not_running` with the app open.** Turn on Settings → Editor →
  Agents → Allow agents to use the editor. The server and app must use the
  same Novelist data folder (portable installs keep their own).
- **Logs.** The server writes diagnostics to standard error. Set
  `NOVELIST_MCP_LOG=debug` for more detail.
- **A folder named `mcp`.** `novelist mcp` starts the server; open such a
  folder with `novelist ./mcp`.
