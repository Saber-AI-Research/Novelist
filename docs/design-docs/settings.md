# Settings Architecture

## Two-tier overlay: global defaults + per-project

- **Global defaults**: `~/.novelist/settings.json` (`GlobalSettings` in
  `core/src/models/settings.rs`). Scratch/no-project mode reads this only.
- **Per-project overlay**: `<project>/.novelist/project.toml`'s
  `[view] / [new_file] / [snapshot]` sections (added to `ProjectConfig`).
  Field-level override — project values win when present; unset fields
  fall through to global; unset globals fall through to baked-in defaults.

### Backend commands (`core/src/commands/settings.rs`)

- `get_effective_settings(dir_path?)` — returns the merged
  `EffectiveSettings` (all fields concrete, plus
  `is_project_scoped: bool`).
- `get_global_settings()` — global preferences without the project overlay.
- `write_global_settings(view?, new_file?, snapshot?)` /
  `write_project_settings(dir, view?, new_file?, snapshot?)` — patch one
  section at a time; others unchanged.

All global mutations (section patches, Publish channels, image hosts and Pandoc
path) use `update_global_settings`: one canonical destination lock spans strict
read, mutation and unique-temp atomic write. Only a missing settings file starts
from defaults; malformed existing data is not overwritten. Project writes use
`acquire_project_settings_guard`, also held by literary replacement and snapshot
capture/restore. Started filesystem workers retain their guards if the caller
is cancelled. Read-only helpers remain lock-free to avoid reentrant locking.

Image-host and Publish credentials live in the file on desktop (owner-only mode).
On mobile the file is part of the device backup, so
`core/src/services/settings_credentials.rs` moves each credential to its own
keychain/keystore entry and leaves the field blank. `read_global_settings()`
returns the file as it is; code that uses a credential calls
`read_global_settings_with_credentials()`, which fails when the vault does,
so a locked vault never looks like a cleared credential. Setters for those two
sections go through `replace_credential_section()`. A new provider must be added
to the exhaustive match in `credentials()`.

Frontend snapshot-setting responses use the same generation/scope checks as
other sections; a late project A response cannot overwrite project B's state.

### Frontend hub

`app/lib/stores/settings.svelte.ts` (`settingsStore`). Reads on project
open/close; routes writes to the current scope. `newFileSettings` and
`projectStore.sortMode` are thin shims over this store;
`projectStore.showHiddenFiles` is a getter that feeds
`listDirectory(path, show_hidden)`.

### Previous releases

Older project and global settings may contain a `plugins.enabled` table.
Rust preserves nonempty legacy flags when writing a settings patch. They
have no effective settings, commands or UI. The account sync client leaves
old enablement keys outside its comparison and restore scope. A device
upgrading to this release therefore leaves older devices' cloud values
untouched. Local extension directories are neither scanned nor removed.

### Seamless migration

`settingsStore.load(dirPath)` detects the old localStorage keys
(`novelist.sortMode.<path>`, `novelist.newFileSettings.v1`) on first
project open and copies them into `project.toml` before the
`get_effective_settings` read.

### Hidden files

`list_directory(path, show_hidden?: bool)` — every dotfile (including
`.novelist/`) is skipped by default; users flip the toggle via the
sidebar blank-area right-click menu
(`data-testid="sidebar-view-menu"`) to see project config directly in
the tree.

### View settings (`[view]`)

| Field              | Type   | Where surfaced |
|--------------------|--------|-----------------|
| `sort_mode`        | string | Sidebar header sort menu. Allowed values: `name-asc/desc`, `numeric-asc/desc`, `mtime-asc/desc`, `ctime-asc/desc`. Anything else coerces back to `numeric-asc` in `projectStore.coerceSortMode`. |
| `show_hidden_files`| bool   | Sidebar blank-area right-click toggle. |
| `wrap_file_names`  | bool   | Settings → Editor. When `true`, `FileTreeNode` adds `tree-row-wrap` so long names wrap to multiple lines instead of truncating with an ellipsis. |
| `sidebar_font_size`| u16    | Settings → Editor → Sidebar. Clamped to 12-18px and applied to `--novelist-sidebar-file-font-size` on the sidebar tree. |

`ctime-*` reads the new `ctime: Option<i64>` field on `FileEntry`,
populated from `metadata.created()` in `list_directory`. The
comparator (`app/lib/utils/file-sort.ts → compareByMode`) falls back
to `mtime` when `ctime` is null so filesystems without birth-time
support still produce a deterministic order.

### Snapshot retention (`[snapshot]`)

| Field                  | Type | Where surfaced |
|------------------------|------|-----------------|
| `max_count`            | u32  | Settings → Editor → Snapshots. Cap on kept snapshots; default 100. |
| `min_interval_minutes` | u32  | Settings → Editor → Snapshots. Default 60. `0` disables replacement entirely. |

Unlike the other sections, `ProjectConfig.snapshot` is
`Option<SnapshotConfig>` — an absent table inherits the global policy
wholesale, a present one overrides field-by-field like everything else.

`services/snapshots.rs` applies two rules, in this order:

1. **Replace within the interval.** If the newest snapshot is younger than
   `min_interval_minutes`, it becomes the victim and the new snapshot
   replaces it. A replacement keeps the count flat, so it deliberately does
   *not* trigger cap pruning.
2. **Prune to the cap.** Otherwise, anything past `max_count` is dropped
   oldest-first.

Snapshots stage into a `<id>.pending` directory and are `rename`d into
place, so a crash never leaves a half-written snapshot; stale `.pending`
dirs are swept on the next create and never surface in `list_snapshots`.
Old snapshots are only retired *after* the new one is durably in place.

A canonical-project lock serializes creation, cleanup, listing, deletion,
restoration and remote mirroring. Snapshot IDs include a unique monotonic suffix
so same-second creates cannot collide; legacy `snap-<seconds>` IDs and existing
path-hash storage namespaces remain readable. Lock order is snapshot, then
project settings; the settings lock is released before network mirroring.

`services/project_files.rs` defines the shared snapshot/sync allowlist. It includes
Markdown/text/JSON/CSV plus `.litstudy`, `.canvas`, `.kanban`, and exactly
`.novelist/project.toml` plus `.novelist/literary-study.json`. Other hidden data,
credentials, transaction backups and caches are excluded. Capture/restore use
directory capabilities and reject symlink components instead of following them.

Restoration stages and syncs every file before replacing originals through
same-directory atomic rename. Read/preflight/staging failure preserves original
bytes; a later rename error is reported and can leave earlier files restored.
This is per-file atomic recovery, not a whole-project rollback transaction.
Staged files share one pinned directory handle per distinct parent. A missing
project root does not hide or prevent deletion of existing snapshots; restore
recreates missing directory components without following symlinks.

Retention reads global settings and (with `feature = "sync"`) the WebDAV
sync config, so any unit test that calls `create_snapshot` must isolate all
three data-dir seams — `NOVELIST_SNAPSHOTS_DATA_DIR`,
`NOVELIST_SETTINGS_DATA_DIR`, `NOVELIST_SYNC_DATA_DIR` — and join the
`snapshots_data_dir, settings_data_dir, sync_data_dir` serial group.
Falling through to `portable::novelist_home()` panics in a test process.

### Filename template grammar

See `docs/product-specs/2026-05-07-v0.2.4-rename-and-macros.md` for
the full grammar. `parseTemplate` in `app/lib/utils/placeholder.ts`
enforces: at most one `{N}`-style counter slot, at most one
`{title}` slot, at least one of the two, and rejects unrecognized
brace-tokens up front so typos like `{cN}` / `{Title}` fail loudly.

## New-file location tracking

`NewFileConfig` carries two related fields beyond the template settings:

- `default_dir: Option<String>` — user-pinned default. Set via Settings >
  Editor > New File > "Choose…". When present, Cmd+N always creates here;
  `settingsStore.recordLastUsedDir` short-circuits so the pin wins.
- `last_used_dir: Option<String>` — the live recency pointer. Updated
  after every successful create (header button, Cmd+N, `createFileAt`
  from the context menus) via `settingsStore.recordLastUsedDir`.
  Persisted in `project.toml` so it survives across sessions per-project.

Resolution: `settingsStore.resolveNewFileDir(projectRoot)` returns
`default_dir || last_used_dir || projectRoot`. `createNewFileInProject` in
`app/lib/services/new-file.ts` adds one contextual rule: when the active file is
a `.litstudy` chapter inside the current project and no `default_dir` is pinned,
the chapter's parent folder takes precedence over `last_used_dir` and the
project root. Cmd+N and the sidebar header `+` share this resolution, keeping
new chapters alongside the active literary-study chapter. The resolved path is
then probed with `listDirectory`; if it has been deleted, creation falls back to
the project root. Explicit folder/blank-area context-menu actions retain their
explicit target directory.

## Projects folder and project browsing

`GlobalSettings.projects_folder` (global only, never per project) remembers
one parent folder such as `~/Documents/Writing`. `get_projects_folder` /
`set_projects_folder` read and validate it (absolute, existing directory);
`list_folder_projects` scans it via `services/projects_folder.rs`: one
`read_dir` level, at most 2000 entries (`truncated` beyond), no symlinks or
hidden folders, `is_project` = has `.novelist/`, name from
`.novelist/project.toml` else the folder name, and `modified_at` = newest of
the folder and up to 128 direct children (atomic saves rename inside the
containing folder, so chapter edits one level down are visible).

The Welcome screen's **All Projects** tab (`WelcomeProjectBrowser.svelte`)
merges that scan with the recent list (`utils/project-browser.ts`), filters by
name (NFKC, case-insensitive, every term), sorts by recently opened / name
(the sidebar's `compareDisplayNames`) / last modified, and pages 12 rows at a
time (`ListPagination.svelte`; PageUp/PageDown on the list). Filter or sort
changes reset to page 1; the chosen tab and sort are per-viewer
`localStorage` conveniences. Rows open through the normal open-project path.

Settings → Sync → *Projects on WebDAV* (`CloudProjectList.svelte`,
`utils/sync-project-rows.ts`) shows one row per project with a sync state:
**synced** (remote with a local linked copy, or linked but never uploaded),
**local only** (a Novelist project in the projects folder, or the mobile
library, that does not sync with this account — never linked automatically)
and **remote only** (download). `list_cloud_projects(offset)` returns pages of
200 remote projects plus `total`, `offset`, `local_parent` and, on the first
page, `local_projects`; the panel offers *Load more* when `truncated`, and
filters/sorting apply to what has been loaded. `modified_at` combines the
remote folder's `getlastmodified` (when the server reports it) with the local
copy's folder time.

## Sidebar right-click menus

Two distinct context menus:

- **Per-entry menu** (right-click a file or folder row).
  `data-testid="context-menu"`. Folder entries get a prepended section:
  `New File in Folder` / `New Folder in Folder`, both of which call
  `createFileAt` / `createFolderAt` in `Sidebar.svelte` with the target
  dir. Those helpers create an `untitled.md` / `new-folder` (backend
  auto-numbers on collision), expand the folder, refresh, and kick off
  inline rename on the new node via `startRename`. The rename input is
  rendered by `FileTreeNode` itself (gated on `renamingPath === node.path`)
  so it lines up under the renamed node at any depth — there is no
  separate top-of-sidebar rename row anymore.
- **Blank-area view menu** (right-click the empty region of
  `[data-testid="sidebar-files"]`, skipped if the target is a `.tree-row`
  or `.tree-input-row`). `data-testid="sidebar-view-menu"`. Lists:
  `New File` (root-level), `New Folder` (root-level), and the
  `Show hidden files` checkable item that writes to
  `settingsStore.view.show_hidden_files` and immediately refreshes the
  root folder.

## Cmd+M move-file palette

`app/lib/components/MoveFilePalette.svelte`. Triggered by the `move-file`
command (default shortcut `Cmd+M`, customizable in Settings > Shortcuts).
Walks `projectStore.files` recursively to list every folder (plus the
project root), filters out the active tab's current parent to prevent
no-op moves, and on selection calls `commands.moveItem(srcPath, targetDir)`.
Success path: `tabsStore.updatePath` rewires the open tab to the new
path and both source + destination folders are refreshed.

## Novelist account and WebDAV

Settings → Sync presents three independent scopes: `AccountPanel.svelte`
manages optional Novelist account configuration sync, `CloudAccountPanel.svelte`
manages the shared WebDAV connection and project downloads, and the existing
project WebDAV form manages the open project's file sync. The account panel is
available with no project open; local writing never requires signing in.

`App.svelte` dynamically imports the account engine after first paint, calls
`accountSync.start()` once, and disposes its timer/listener on unmount. No
account request is awaited by local startup, settings writes, or document saves.
Account errors remain in the panel and use localized messages.

Account login and configuration unlock are separate actions. New recovery keys
can be generated without signing in, require a saved-key acknowledgement before
use, and are cleared after unlock or panel destruction. Existing keys and all
password inputs are masked. Categories start unchecked, credentials are
excluded by default, and changing scope invalidates the displayed review.
Preview does not apply or upload configuration. Every merge conflict requires
an explicit local/cloud choice; whole-scope replacement actions explain
deletions and the local encrypted backup. Enabling sync requires a successful
reviewed commit; changing an enabled scope starts by pausing sync.

Device revocation, account sign-out, and permanent deletion explain their
different effects. Sign-out keeps restored WebDAV connections by default;
opting out pauses only restored connections and removes restored credentials.
Local writing, manual WebDAV configuration, project files, drafts, and sync
baselines remain. Account deletion needs a password and acknowledgement and
does not promise erasure of independent WebDAV files, server backups, or copies
already held by other devices.

`services/account-config.ts` captures only explicitly selected global categories:
editor/appearance/language and global defaults, command bindings, AI profiles and
prompt presets, and the current shared WebDAV connection. Project overlays,
new-file directory pointers, Pandoc paths, window coordinates and project sync
baselines are excluded. Stable per-field keys use encoded profile/prompt IDs;
`.../present` records entity existence, so deleting a profile does not seed its
provider template again. Secret-only orphan records remain inactive.

API keys, WebDAV passwords, URLs carrying user information/query/fragment data,
and unknown AI fields are secret fields. Capturing without credentials omits
their values while retaining their field names for deletion handling. Restoring
without credentials preserves matching local credentials. Unsupported fields
are retained without activation; desktop-only command bindings survive a mobile
restore without becoming active there. Unknown fields use independent OS-vault
slots, with an 8 KiB limit per value; oversized unsupported values reject the
whole restore instead of being discarded.

Every restore validates the selected input before mutation and writes an
authenticated, encrypted recovery journal before changing settings or secrets.
Its device key lives in the OS credential store. Failure rolls back all affected
stores; incomplete rollback keeps the journal for startup recovery, independently
of the account server or current login. The account engine separately encrypts
its user-visible backup with the recovery key. Restoring the shared WebDAV
connection never probes the server or links/downloads projects. Removing an
account-restored connection pauses only projects matching that connection and
keeps their cloud links, identities, files and baseline state.

The WebDAV undo snapshot captures the current password even when the incoming
restore excludes credentials: replacing or removing a connection must still be
reversible. That password is held only in memory and the encrypted journal,
never copied to localStorage or an unencrypted undo file. Rollback restores the
previous connection, password and credential-storage policy together.
The native restore bridge takes an explicit `preservePassword` intent. A forward
restore that excludes credentials passes `true` so a matching existing password
is kept; a restore that includes credentials and every rollback pass `false`.
With `false`, the supplied password or `null` is exact state, so rolling back a
connection that previously had no password cannot retain a newly applied one.

### Optional WebDAV application directory

New shared connections and new project sync configurations default to the
`Novelist` directory beneath the supplied WebDAV URL. Users may enter another
relative directory (including nested Unicode names), or explicitly select
“Use the WebDAV endpoint folder directly”. The settings surface previews the
resolved application folder before connecting or saving.

Project files remain under `<application-folder>/novelist-sync/<project-id>/`;
snapshots use `<application-folder>/novelist-snapshots/`. Native connection/test
and write paths create required collections with authenticated MKCOL. Directory
creation or native-platform behavior is verified at release preparation, not in
the daily Web-only development loop.

Persisted records missing `remote_directory` retain the endpoint folder (`''`);
they do not acquire `Novelist` or migrate remote files. Directory is part of
project/account binding and baseline identity. Changing an existing manual
project's directory pauses sync and clears the prior legacy-directory
acknowledgement; the user must explicitly enable the new destination.

Account configuration captures the directory as ordinary connection metadata.
New encrypted documents use schema 2 (schema 1 remains readable), and portable
configuration strings use V2. V1 strings import with the legacy endpoint-folder
choice. Older clients reject new versioned exports rather than silently losing
the directory choice and writing to another namespace.



## AI Talk connection profiles

AI Talk uses the device-local `novelist:ai-talk:settings:v1` storage key for its
ordinary settings, independently of the global/project settings overlay. A saved
`profiles` array is authoritative, including `[]`; provider templates are seeded only for fresh
installations and legacy records without a profile list. Do not merge missing
built-in profiles back on load: absence records a deliberate deletion.

Account-restored API keys and credential-bearing provider URLs are stored in the
OS credential store and redacted from localStorage, including the flattened
active-profile fields. Profile metadata records which fields need secure
hydration. Subsequent direct settings edits preserve this storage policy, as does
duplicating a protected connection. If secure storage is unavailable, local
ordinary edits still persist and credential edits remain usable in memory;
`credentialError` records the failure and plaintext fallback is never used for
those protected fields. Preexisting manually configured credentials retain their
independent storage behavior.

`aiTalkSettings.ensureSecrets()` exposes the in-flight vault hydration promise.
Configuration capture with credentials and AI configuration restore await it;
restore also waits for queued secret writes before taking its undo snapshot.
A failed vault read rejects the operation rather than treating an unhydrated
empty field as a deleted key. Ordinary edits do not write vault fields whose
values have not loaded, explicit credential edits win over late reads, and an
account replacement invalidates reads from the previous hydration generation.

All connections can be renamed, duplicated and deleted. Deletion uses an inline
confirmation that also works in mobile WebViews. Removing the active connection
selects the first remaining one; removing the last clears the flattened active
ID, endpoint, key and model. Conversation history and prompt presets are kept.
Adding a provider template creates a clean connection without a key; duplication
explicitly copies the current connection, including its key. Template IDs are
reused only when absent; additional connections to the same provider get unique
IDs. Both the inline panel settings and the main Settings page share this UI.

Connection controls and shared conversation defaults are visually separated.
Mobile inputs use 16px text to avoid iOS focus zoom and controls have at least
44px touch height. Selecting, adding or duplicating a connection hides the key.

Validation on 2026-10-29: `pnpm check` passed without diagnostics; the settings,
OpenAI adapter and prompt-preset unit suites passed (30 tests). Playwright ran
`ai-talk-settings.spec.ts` and `ai-panels.spec.ts` against a fresh Vite test server
on port 1430 (36 tests passed), with desktop WebKit/Chromium plus iPhone, iPad
portrait/landscape and Android phone settings workflows. The settings workflow
checks touch activation, duplicate credential isolation, cancelled deletion,
deletion of every built-in and the last profile, reload persistence, clean
template restoration, CJK renaming, horizontal bounds and mobile touch heights.
Settings and inline deletion screenshots were saved and the iPad screenshots
visually inspected. These are browser tests with mocked Tauri IPC, not native
iPad acceptance or live provider inference. No iPad was connected (`idevice_id -l`
was empty); this Mac has Command Line Tools but no full Xcode or simulator tools.

### Subscription sign-in investigation (verified 2026-10-29)

**Status: researched, not implemented.** Current AI Talk requests use an API key
and the OpenAI-compatible Chat Completions protocol. OAuth credentials cannot
simply replace that key: login lifecycle and inference adapters are required.

| Route | Practical integration | Platform boundary |
| --- | --- | --- |
| Codex local client | Official app-server `account/read`, `account/login/start`, `account/login/cancel`; wait for `account/login/completed`. Use `model/list`, `thread/start` and `turn/start`, translate answer events and require a completed turn. | Desktop with Codex installed; processes are unavailable on iOS/Android. |
| Sign in with ChatGPT | Register the open-source client, authorize using PKCE, validate tokens and plan permission, refresh credentials, list account-specific models and call the Responses API. | Documented OSS flow requires an HTTP loopback callback on `127.0.0.1`; custom URI callbacks are not documented for this flow. Mobile feasibility needs a separate native prototype, including browser return and app suspension. |
| Claude local client | Official `claude auth login`, `claude auth status`; infer through the unmodified `claude -p` client with structured streaming output. | Desktop with Claude Code installed; mobile needs a separately designed remote runtime. Published official SDK guidance and newer help/legal guidance disagree about third-party subscription login; resolve that before shipping a public login feature. |

The lowest-effort technical route is desktop CLI integration, behind the
existing `external_processes` capability. Add a connection kind (`api-key`,
`codex-cli`, `claude-cli`) with a legacy default of `api-key`. Keep credentials
under the official client's management, expose only sanitized account/status
information, and do not copy CLI OAuth tokens into localStorage. Login controls
must support cancel, timeout, missing/unsupported CLI and browser failure.
Deleting a connection should remove its AI Talk configuration without logging
other applications out of a shared CLI account.

The inference bridge needs process discovery for packaged desktop apps, bounded
JSON/JSONL parsing, cancellation that terminates and reaps the owned process,
and terminal-error propagation. Subscribe before starting events to avoid losing
fast replies. Use the same connection adapter for chat and compaction. Pass only
explicitly selected writing context and disable agent tools, hooks, project
instructions and inherited MCP integrations; logging in must not grant a writing
chat implicit access to edit the user's files. Preserve user CLI configuration;
any required model/provider/environment overrides should affect only the owned
child process. A model catalog or successful login alone does not verify model
access: an actual completed inference is required.

Mobile should not show an enabled local-CLI login button. For a unified mobile
experience, evaluate the official ChatGPT sign-in route separately and define
an authenticated remote Claude execution service if that product scope is
chosen. This investigation did not find an equivalent public Claude consumer
OAuth integration suitable for directly embedding subscription inference into
both mobile apps. Claude's help page (October 7 update) says subscription usage
still works in Agent SDK / `claude -p`, and its legal page describes running the
unmodified binary in third-party products with each user's own credentials.
However, the SDK overview still says third-party claude.ai login needs prior
approval. These sources do not establish an unambiguous public embedded OAuth
route. Reusing extracted tokens against arbitrary APIs is not the documented
CLI integration.

For ChatGPT direct inference, the existing Chat Completions adapter is unsuitable:
the documented route uses Responses with `store: false`, `stream: true`, and the
full required history in `input`. Its preview excludes `temperature` and
`previous_response_id` over HTTP. First registration uses `dynamic_agent_client`
and saves the issued client ID; validate state, PKCE, nonce, ID-token signature
and granted plan scopes before activating the connection. Credentials belong in
protected native storage, with atomic refresh and explicit sign-out, rather than
the existing API-key localStorage record. Login, model listing and a completed
inference must be verified separately. This is a new integration, not a UI-only
change; no nonfunctional login controls have been added.

Official references checked for this investigation:

- [Codex app-server authentication and inference](https://learn.chatgpt.com/docs/app-server)
- [ChatGPT open-source client registration and sign-in](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)
- [ChatGPT plan inference and supported endpoint](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)
- [ChatGPT preview request limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations)
- [Claude CLI authentication and structured output](https://code.claude.com/docs/en/cli-reference)
- [Claude plan usage through Agent SDK and print mode](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan)
- [Claude SDK third-party login guidance](https://code.claude.com/docs/en/agent-sdk/overview)
- [Claude Code in third-party products](https://code.claude.com/docs/en/legal-and-compliance)
