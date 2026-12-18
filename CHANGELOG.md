# Changelog

All notable changes to Novelist will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.7.1] - 2026-12-18

### Fixed

- WebDAV sync no longer shows "dns error" toasts after a Mac sleeps with its
  lid closed. Background sync pauses during system sleep and DarkWake (Power
  Nap maintenance wakes, when Wi-Fi and DNS are unavailable) and while all
  displays are asleep. After wake it waits a few seconds for the network to
  settle before syncing. Other platforms detect sleep from timer clock jumps.
- Short network outages no longer interrupt writing: a transient failure is
  shown only after it persists for at least a minute across several runs, and
  syncs that sleep interrupts are retried silently.
- Sync errors are shown as localized, actionable messages (network, TLS
  certificate, authentication, quota, server status and more) instead of raw
  backend text. The sync error notice clears itself after the next successful
  sync.

### Highlights

- The new Starlit Arch icon brings the same open book, amber door and star to desktop and mobile.
- Manuscripts, study chapters, translations and boards open directly. The former third-party plugin host has been retired.
- Improved iPad layouts, keyboard and pointer support, writing tools, revision comparisons and WebDAV synchronization.

### Added

- `novelist mcp`: a local stdio MCP server so your own agents (Claude Code,
  Codex, Cursor, Claude Desktop) can read, search and edit a project with
  Novelist's chapter order, CJK word counts and file formats. Access is
  limited to the named projects and a `read-only` / `write` / `full` mode;
  every change is journaled and can be undone with `revert_agent_change`, and
  deletion goes to the system Trash. No port, no network, no sync. See
  `docs/references/agent-mcp.md`.
- Settings → Editor → Agents → "Allow agents to use the editor" (desktop, off
  by default): connected agents can see the open document and selection and
  edit open documents as one undoable step that Novelist saves, without the
  external-change dialog. Your unsaved text is kept; agent words are not
  counted in writing statistics. The status bar shows connected agents and
  disconnects them on click.
- Android and iOS native project sources with shared platform-capability IPC,
  desktop-only API isolation, Android API 26 / iOS 16 minimums, and iPhone/iPad
  device-family configuration. Release mobile builds do not enable WebView
  developer tools.
- Phone and tablet layouts with a project library, file drawers, accessible
  touch toolbars, responsive settings and AI Talk panels, safe areas and
  keyboard-aware editor sizing. Phones retain full document editing.
- Sandbox-safe project ZIP import/export and Markdown/HTML document sharing
  through native share sheets; private app metadata is separated from the
  iOS Files-visible project library. Library-relative persistence survives
  app-container relocation.
- A per-device WebDAV account, remote-project discovery and download, project
  linking, and explicit keep-local/keep-remote/keep-both sync conflict choices.
  Mobile app passwords use Keychain/Keystore; desktop storage remains an
  owner-only app-data file. Account changes cancel or drain in-flight work.
- Touch editing for canvas, kanban, mindmap, literary commentary and book
  translation. In-project canvas note links are portable between devices;
  mobile cards refuse paths outside the current project.
- Mobile build/check/release scripts, isolated mobile browser projects,
  TestFlight and signed-APK workflows, developer-account/signing runbooks,
  an optional self-hosted Nextcloud configuration, and a WebDAV conformance
  checker. Production signing and TestFlight distribution require maintainer
  credentials; these changes do not publish a release.
- Optional Novelist accounts and selected configuration sync through the separate
  `novelist-backend/` project. Local writing and independent WebDAV remain usable
  without it. Login does not upload projects or implicitly enable configuration sync.
- Independent recovery-key encryption, explicit ordinary/credential selection,
  reviewed first sync, revision-checked three-way merges, deletion tombstones,
  encrypted local backups and interrupted-restore recovery. Account tokens,
  recovery keys and restored credentials use platform secure storage.
- Account settings for signed-in devices, session revocation, offline sign-out,
  selective retention of restored WebDAV connections and password-confirmed
  account deletion. Deployment host, domain and release process remain deferred.
- Optional WebDAV application directory, defaulting to `Novelist` for new
  configurations. Users can choose a custom relative directory or use the
  supplied endpoint folder directly; legacy connections retain their paths.
  Directory changes pause project sync and preserve existing remote data.
- Versioned configuration exports retain the chosen directory across devices:
  portable strings use V2 and encrypted account documents use schema 2, with
  legacy reads preserving the endpoint-folder layout.
- iPad and iPhone: Markdown, text, EPUB and project `.zip` files can be opened
  in Novelist from the Files app and from share sheets.
- iPad and Android: publishing to Ghost and WordPress works without Pandoc,
  through a built-in Markdown converter.

### Changed

- iPad layout follows the width that is really available: panels dock only
  when the text keeps a readable measure and are exclusive otherwise, in every
  orientation and in Split View, Slide Over and Stage Manager.
- iPad with a trackpad, mouse or hardware keyboard: secondary click opens menus
  and file rows and outline sections can be dragged, while touch keeps its long
  press; Enter sends in AI Talk from a hardware keyboard and breaks the line on
  the on-screen one. Panel edges can be dragged with a finger.
- The format bar on phones and tablets adds Find, Ask AI about the selection and
  Insert Table. With the keyboard up in landscape, secondary bars fold away.
- Status-bar text, the on-screen keyboard and system sheets follow the app
  theme on iOS; the "system" theme keeps following the device.
- iOS and Android keep image-host and publishing credentials in the system
  keychain/keystore. Credentials already in `settings.json` move there at the
  next start, so they no longer end up in device backups.

### Removed

- The AI Agent panel (Claude Code / Codex CLI harness) is removed on all
  platforms, including its settings page, the `Cmd+Shift+I` (toggle AI Agent)
  and `Cmd+Alt+Shift+N` (new AI Agent session) shortcuts, Apply Changes cards,
  the agent-only `/plan` and `/act` slash commands, project slash commands
  from `.novelist/ai/commands/`, and the now-unused IPC commands
  (`claude_cli_*`, `codex_cli_*`, `write_file_if_unchanged`,
  `delete_ai_session`). AI Talk and Book Translation reference translation
  are unchanged; existing `.novelist/ai/sessions/agent-*.json` files are left
  untouched and ignored.
- Superseded implementation drafts for completed editor, plugin, settings,
  publishing and WebDAV work; current contracts remain in architecture and
  product documentation. Local verification artifacts are excluded from Git.

### Fixed

- Account restores wait for AI credential hydration and discard obsolete vault
  reads. Encrypted WebDAV rollback records retain prior passwords, including
  an explicit absence, without changing credential synchronization consent.
- Editing WebDAV connection fields invalidates previous connection-test
  results and prevents pending requests from restoring a stale success.
- Incorrect account-deletion passwords no longer expire valid device sessions.
- iPad: slash menu, image and table menus, dialogs, palettes and Zen mode stay
  inside the area the keyboard leaves visible and clear of the window controls;
  touch targets are at least 44 pt; image actions open on a long press and
  tables have a visible toolbar.
- Arrow keys pressed in an open dialog no longer move the caret in the editor
  behind it.
- iOS app icons have no alpha channel, which App Store Connect rejects, and the
  committed Xcode project uses the release bundle ID without a personal team.

- Literary commentary opens a comment from the 中括号 key in every
  punctuation mode: `[…]` and `［…］` now delimit comments alongside
  `【…】` and `「…」` (ASCII `[` used to be recorded as a mistake). An IME or
  symbol keyboard that commits an empty pair such as `「」` keeps the comment
  open for the text typed between the brackets, and a source bracket in the
  middle of a multi-character commit is checked against the up-to-date
  transcription position.
- Double-clicking a sidebar file to rename it no longer loses the rename
  input when the editor for that file finishes opening afterwards (slow disk
  or first editor load). An opening editor no longer takes focus from a text
  field the user has already moved to, so typed names stay out of the
  document.

## [0.6.1] - 2026-10-24

### Added

- Literary commentary accepts `「…」` as well as `【…】` for inline comments,
  including IME commits and edits at an earlier caret position.
- Book Translation projects: import an EPUB or TXT book into one `.novtrans`
  file per chapter (one segment per paragraph line) and translate it
  side by side in the bundled Book Translation editor, with on-demand Google
  Cloud Translation or LLM reference translations requested through the host
  (API keys never reach the plugin frame and are sent in request headers).

### Fixed

- Regenerated translation-project IPC bindings instead of masking the missing
  command with a frontend type assertion; discard late imported-chapter reads
  after a project generation changes.
- Share plugin document state and per-file save queues across split panes;
  reject expired document tokens and expose racing edits for explicit recovery.
  Updated bundled plugins to the token-bound message protocol.
- Preserve committed IME punctuation after composition instead of treating
  every `insertFromComposition` event as a duplicate, restoring comment entry.
- Scope expected-write suppression to the saving window so other windows still
  receive changes; preserve UTF-16 BOM/endianness and symlink save targets.
- Isolate WebDAV projects by a portable, persistent project identity. Refuse
  ambiguous legacy name-based namespaces until the user backs up, reconciles,
  and explicitly acknowledges migration; never delete the legacy remote data.
  The first device to migrate a legacy folder claims it; other devices are
  offered "Join existing sync namespace" instead of silently starting a
  separate remote copy. The identity file is written atomically and never
  replaced by a crashed or concurrent creation.
- WebDAV sync propagates deletions and renames in both directions using the
  last common version (deleted local files keep a recoverable copy in app
  data); an edit always wins over a deletion. Unchanged remote files are no
  longer downloaded on every sync, completed transfers keep their baselines
  when a run fails late, and one unsyncable filename no longer stops the sync.
- "Test Connection" works with the masked stored password, and a changed
  WebDAV URL or username never reuses the stored password for another host.
- Closing a window stops its file watcher; saved files are no longer re-read
  and re-hashed every second; rename suppression entries expire and are
  cleared when a rename fails.
- Listing or restoring snapshots no longer waits for a WebDAV upload; a
  damaged snapshot folder no longer breaks snapshots, and a replaced snapshot's
  remote copy is kept when the new upload fails.
- Removed the unused Rust rope/viewport backend (`rope_*` commands).
- Generate usable plugin manifests and starter commands, and preserve working
  plugin instances when a reload fails.
- Serialize project names safely into TOML and create template files with
  exclusive temporary files and no-clobber publication.
- Cmd+N no longer creates files inside a different project through a
  remembered folder; out-of-project default/last-used folders fall back to the
  project root. The built-in `{date:…}` filename templates can be saved again.
- Recognise scratch files on Windows paths so Cmd+S asks where to save.
- Copy as Rich Text escapes `<`, `&` and `"` (e.g. `Vec<String>`) and only
  turns http(s) targets into links.
- A delayed sidebar refresh can no longer show the previous project's files;
  a delayed sync-config read can no longer leave the old project's auto-sync
  timer running after a project switch.
- Word counts treat the full-width space (U+3000) as whitespace and count each
  kana like an ideograph; Styled Copy keeps full-width paragraph indents.
- Writing statistics updates are serialized per project and written
  atomically, so concurrent windows cannot lose or corrupt them.
- A manual update check during a download no longer resets the progress
  dialog; "Upload all images" uploads an image referenced twice only once.
- The zh-CN goal progress label shows the goal again; the image-host
  show/hide button and the portable-mode banner are localized.
- Conflict "Keep mine" writes the text in the editor (it wrote the last-saved
  text and marked the tab clean, losing the new edits).
- A file open in two split panes is saved from the pane that holds the edits
  on quit, project switch, close-tab Save and auto-save; the other pane's copy
  then shows the saved text. A duplicate opened later starts from the unsaved
  text, and turning split view off keeps a dirty duplicate's edits.
- Keys typed while a save is writing keep the tab dirty instead of being
  marked saved; writes of one file never overlap.
- Cmd+W on an empty split column closes the column instead of the window
  (which skipped the unsaved-changes prompt); a close prompt can no longer
  remove a different tab when tabs change behind it.
- Cmd+S, rename, go-to-line and outline navigation work in Zen mode.
- "Restart Now" after an update asks about unsaved changes first.
- Auto-save covers every pane, never overwrites a file whose external-change
  conflict is still open, and reports write failures. Conflicts arriving
  together are shown one after another instead of replacing each other.
- Documents longer than 5000 lines show an exact CJK-aware word count instead
  of a length/4 estimate (also fixing jumps in daily writing stats).
- Typing `$$` on a new line, or a leading `---` with no closing line, no
  longer strips headings, images and tables from the rest of the document.
- Dropping several images with auto-upload writes each URL into its own link;
  pasted, dropped and context-menu uploads land on the right link even after
  typing elsewhere meanwhile. "Upload all images" applies its URLs to the
  current text and handles an image used twice.
- Cmd+B right after `**word**` and turning a heading off at the start of a
  line keep the caret on the same text (no more error at the end of the
  document). Heading and block-type conversions keep `#hashtag`, `#话题#` and
  `#1` text.
- Moving between adjacent image lines no longer shows (or uploads) the other
  image; local images no longer flash "Image not found" when a file opens.
- Formulas render in every split pane once KaTeX finishes loading.
- Outline clicks, Go to Line and find-next are no longer reverted after a
  click that followed a large scroll.
- Enter on an unmatched `/command` closes the slash menu.
- Cmd+S and other app shortcuts work while typing in a table cell and save
  the cell's text; clicking in and out of a table no longer reformats it.
- The slash and image menus open at the cursor at non-100% zoom; Zen line
  dimming follows the caret immediately; selecting all of a huge file stays
  fast while scrolling.
- Simplified/Traditional conversion no longer discards text typed while the
  dictionary loads; command palette names follow a language switch.
- Draft notes for files outside the project are keyed by a hash of the
  file's canonical path, so same-named files in different folders no longer
  share a note. Notes stored under the old basename key are no longer read.
- Deleting a file or folder is confined to the open project: paths outside
  it and the project root itself are refused, and a symlink is removed
  itself, never its target.
- EPUB import keeps `&amp;`, `&lt;`, numeric character references, common
  XHTML entities (`&nbsp;`, `&mdash;`, `&hellip;`, curly quotes, accented
  letters) and the spaces around them and after punctuation in chapter text,
  book metadata and table-of-contents titles (`Tom &amp; Jerry` no longer
  becomes `Tom&Jerry`). A malformed chapter fails the import with its path
  instead of being silently cut short.
- The recent-projects list is written atomically; an unreadable list is
  kept as `recent-projects.json.corrupt-*.bak` instead of being replaced by
  an empty one.
- Pressing a shortcut twice in quick succession (e.g. AI Agent / AI Talk "new
  session") runs the command twice; only a native-menu dispatch arriving
  together with the same keystroke is still dropped as a duplicate.
- The AI Agent panel is localized (labels, status badges, errors, session
  menu and save messages).
- Themed HTML export ("Include theme", the default) works again and no
  longer leaves a private stylesheet copy in the temp folder.
- Streamed AI replies no longer garble CJK characters split across network
  chunks.
- AI chat sessions and memory files are written atomically inside the
  project (symlinked `.novelist/ai` folders are refused).
- Renaming only the letter case of a file works on case-insensitive disks.
- Styled Copy reads images only from the window's own project and open
  documents.
- Kanban and canvas files that fail to parse open read-only with an error
  instead of as an empty board that overwrites the file; edits are no longer
  lost when switching tabs within the save delay, and external changes reload.
- Obsidian canvas connections (`fromNode`/`toNode`, sides) and unknown fields
  survive a save.
- A failed or stopped AI Talk compaction keeps the conversation; AI Talk
  chats no longer leak into another project.
- Editing a template keeps its mode, description and default filename.
- Draft notes are flushed to their own project before a project switch; the
  sync settings form follows the open project.
- Enter/Escape no longer submit or rename while an input method is composing
  (sidebar, palettes, kanban, canvas and dialogs).
- Dialogs are labelled modals with a focus trap, and the tab close button is
  keyboard-reachable; revealed image-host secrets are hidden again when
  switching hosts.
- Book Translation: imported chapters split into paragraphs, project names
  from book titles are sanitized (`Fate/Zero` → `Fate-Zero`) and path parts
  are refused, the import dialog cannot be closed or submitted twice while
  working, unedited chapters are not rewritten on navigation, and typing in
  one split pane no longer resets the other pane's plugin editor.
- Literary commentary closes a comment only on the bracket that opened it,
  so `【此处「风骨」妙】` stays one comment.
- `pnpm tauri dev` builds every bundled plugin.

### Security

- Plugin iframes are sandboxed into opaque origins, so a plugin can no longer
  script the app or another plugin's frame. Host and plugins now talk only
  over a per-document `MessagePort` (`plugins/host-channel.ts`); window
  messages are ignored and a plugin that navigates its own frame is
  disconnected. **Third-party UI plugins must adopt the port handshake** and
  ship a single-file entry (see `docs/references/creating-plugins.md`).
- Bundled plugin entries ship a strict hash-based Content-Security-Policy
  (no network, no injected handlers). The Mindmap plugin and overlay render
  HTML in headings as text instead of executing it.
- Document content reaches only plugins that declare `read`: panels without
  it get no `content-update`, and QuickJS plugins without it get no document
  accessors. The unused `check_tier` permission helper was removed.
- A plugin's id must equal its folder name and match `[a-z0-9][a-z0-9-]*`,
  and its `ui.entry` must stay inside the folder, so plugins cannot claim a
  built-in's id or load code from elsewhere. "Built-in" now means shipped in
  the app's bundled resources, never a manifest claim.
- A plugin stuck in native code (for example a catastrophic regular
  expression) is stopped after 2 s instead of freezing the plugin host: each
  plugin runs on its own thread outside the host lock.
- Global settings holding image-host and publishing credentials are written
  with owner-only permissions (0600) on macOS and Linux.
- The main window's script policy no longer allows scripts from the plugins
  folder.
- Plugin settings are written atomically under a lock, enabling a plugin that
  fails to start no longer marks it enabled, and bundled plugin updates are
  staged and renamed into place.

## [0.6.0] - 2026-09-29

### Added

- Redesigned AI Talk panel: assistant replies render as Markdown prose,
  collapsible reasoning rows with live timers, hover copy/retry/edit actions,
  a context-usage toolbar, starter prompts, jump-to-bottom scrolling, and a
  rounded composer with preset/model chips and a circular send button.
- Edit-suggestion cards show added/removed character counts, and Chinese
  suggestions now diff per character instead of as a whole paragraph.
- Sidebar file rows show a CJK-aware word count and last-edited time (can be
  turned off from the sort menu), plus a dot on files with unsaved changes.

### Changed

- `Cmd+Up` / `Cmd+Down` move one logical editor line (with `Shift` extending
  the selection) instead of jumping to the document edges.

### Fixed

- Ghost and WordPress posts no longer repeat the title inside the body; the
  leading H1 is dropped because those platforms render the title field.
- Copying a large selection from the editor context menu keeps the selection
  and focus in place instead of collapsing the caret to the click position.

## [0.5.1] - 2026-09-11

### Fixed

- Release snapshot directory handles before publishing or deleting staged
  snapshots so Windows sharing rules do not block creation and retention.
- Make rollback-path assertions and local WebDAV fixtures portable to Windows
  without removing reserved-character URL coverage or recovery-byte checks.
- Pin the verified Rust release toolchain and explicitly configure Node/pnpm
  on self-hosted runners. macOS bundles now seal resources with ad-hoc signatures.

## [0.5.0] - 2026-09-11

### Added

- Literary study projects with EPUB/TXT import, chapter organization,
  transcription, inline commentary, caret-based revision and host typography.
- Configurable snapshot retention and WebDAV snapshot mirroring.
- Contextual sidebar file actions and automatic stable Homebrew cask updates.

### Fixed

- Stabilize Markdown source visibility across active logical lines so moving
  around inline bold does not postpone a wrap/caret jump until the next edit.
- Preserve the first Chinese composition after heading markers, map decorations
  safely during IME input, and cancel stale composition-end timers on a new
  session or editor teardown.
- Keep table candidate-confirmation keys inside the cell, retain composition
  state across DOM reuse, and restore focus after row/column changes. Escape
  now commits into a separated editable paragraph rather than a table boundary.
- Preserve original chapters and project metadata when literary-book rollback
  fails, and reject legacy-encoding saves that would lose characters.
- Serialize settings read-modify-write operations, including first-use writes,
  and ignore stale cross-project snapshot-setting responses.
- Confine snapshot capture/restoration to safe directory handles; serialize
  staging and retention, support same-second IDs and missing-project recovery,
  and include literary, canvas and kanban files plus required project metadata.
- Keep unresolved WebDAV conflicts and failed transfers from advancing file
  baselines. Encode reserved path characters correctly, publish snapshot completion
  metadata only after all files succeed, and bound stalled remote requests.
- Bound QuickJS plugin memory, stack, execution and returned data; discard failed
  plugin state without partial edits and reject malformed surrogate strings safely.
- Insert literary annotation newlines at the current caret, close same-file tabs
  by identity before deletion, and reject prereleases from the stable Homebrew cask.

### Changed

- Refine tables with theme-aware headers and grid lines, clearer focus and
  alignment states, bounded horizontal scrolling, and stable wrapping row/column
  controls with keyboard access.
- Keep tables at an independent compact 14px reading size when prose is enlarged;
  application zoom remains available. No-space inline bold boundaries are covered
  by mixed-prose editing regressions.

## [0.4.1] - 2026-07-20

### Fixed

- Inline math on long, wrapped, math-heavy lines now reveals every formula
  touched by a selection and lets ArrowLeft/ArrowRight and Shift+Arrow move
  through `$...$` source one character at a time instead of skipping rendered
  widgets. Source decoration fragments no longer create selection gaps.
- The editor's Block Type submenu now stays attached to its parent item at
  non-default application zoom, including viewport-aware left/right flipping
  and vertical clamping.

## [0.4.0] - 2026-07-20

### Added

- **Styled Copy for WeChat and Zhihu.** Convert a frozen selection or full
  document into sanitized rich HTML and plain text, preview target-specific
  formatting, resolve local images and Mermaid diagrams, and copy the final
  payload through the native clipboard without requiring an online publishing
  account.
- **Safe update-in-place publishing.** Ghost, self-hosted WordPress, and
  WordPress.com posts retain verified remote identity and revision state so
  repeat publishing updates the same post. Legacy posts can be bound or rebound
  explicitly, while conflict, not-found, overwrite, and New Copy paths remain
  visible and deliberate. Medium explains its create-only limitations.
- **Durable publishing drafts and covers.** Forms are restored per document and
  channel, cover images are stored as content-addressed project assets, and
  macOS Command+V image paste works directly in the cover control.
- **Editor structure commands.** Block type actions, selected-text quote
  conversion, and Tab/Shift+Tab hierarchy changes for quotes, lists, and tasks
  now preserve selections, CJK input, marker semantics, and one-step undo.
- **Managed filename controls.** Template-driven H1 naming now has persistent
  per-document ownership with explicit stop and re-enable actions.

### Changed

- File moves and renames now run as journaled lifecycle transactions that flush
  pending state, migrate draft/recovery/naming/publishing sidecars, retarget
  open tabs, preserve encoding state, and converge safely after partial failure.
- Project switching now establishes the destination watcher before committing
  the new workspace and reports watcher or path-retarget failures visibly.
- AI Agent session ownership, teardown, retry, project switching, and
  persistence are isolated so late output cannot cross project or session
  boundaries.
- Pandoc execution now uses bounded process, encoding, cancellation, timeout,
  cleanup, capability, and diagnostic contracts shared by export, publishing,
  and Styled Copy.
- Startup update checks now deduplicate concurrent work, honor skipped versions,
  remain silent for expected outcomes, and avoid loading updater support in
  portable mode.
- CI and release workflows use locked dependencies, pinned GitHub Actions,
  strict Rust checks, and a pinned Pandoc 3.10 contract matrix. Releases remain
  drafts until every platform artifact and updater manifest is reviewed.

### Fixed

- External changes now converge through notify and polling paths without
  replacing an active IME composition or an unsaved local buffer.
- Publish state-read failures no longer fall through to an accidental create,
  and local image reads reject traversal and symlink escapes.
- Export-owned temporary stylesheets are removed after expiry, cancellation, or
  validation failure.
- Editor context-menu cut, project-opening races, naming retries, publish mode
  transitions, cover preview rendering, and updater retry state are covered by
  deterministic regressions across Chromium, WebKit, Rust, and native macOS.

## [0.3.2] - 2026-06-30

### Added

- **Typora-style editable tables.** GFM tables now render as a styled table at
  all times and are edited *in place* — click a cell and type, and the table
  keeps its layout instead of dropping to raw `| --- |` markdown. Tab / Enter
  navigate between cells (Tab past the last cell appends a row), and both
  hover toolbars and a right-click menu insert/delete rows & columns and set
  column alignment. Edits are written back to the Markdown source on blur.

### Fixed

- **Files edited outside Novelist now reload automatically.** Previously an
  externally-changed file often needed a manual re-open. Two gaps were closed:
  single-file mode (a file opened without a project) started no watcher at all,
  and projects under a symlinked path (`/tmp`, `/var`, external drives, or
  iCloud "Desktop & Documents") had their macOS file-system events dropped. The
  watcher now follows the canonical path, and a 1-second polling fallback
  reloads any tracked open file as a universal safety net — without disturbing
  the editor on your own saves.

## [0.3.1] - 2026-06-25

### Added

- **Drag-to-split multi-panel editing.** The editor area is now a dynamic set of
  resizable columns instead of a fixed two-pane split. Drag a file from the
  sidebar or a tab onto a pane's left/right edge to open it in a new column, or
  its center to open/move it into that pane; reorder tabs within a pane and drag
  a tab out to a fresh column. Empty columns collapse automatically (up to four
  columns).
- **AI chat: assistant replies interleave text and tool-use cards in the order
  they streamed.** Text written before a tool call now renders above the card
  and text after it below, instead of grouping all text then all cards.

### Changed

- **Overlay auto-hiding scrollbars.** Scrollbars are now thin, rounded, themed,
  and transparent at rest — they fade in only while you hover a scroll area or
  are actively scrolling, so the writing surface stays clean.
- **The sidebar collapse handle is hidden until you hover the sidebar edge.**

### Fixed

- **Claude CLI detection on Windows.** Installations via volta / fnm / asdf /
  bun / nvm / npm-global / Homebrew were missed because the candidate paths
  looked for `claude` instead of `claude.exe`.
- **AI Agent (Codex): a large prompt could hang the turn.** The Codex backend
  now reads stdout while writing the prompt to stdin, avoiding a pipe deadlock.
- **Themed HTML export and the move-file palette work on Windows** (no more
  hardcoded `/tmp`; folder paths use a separator-agnostic dirname).
- **AI panel shortcuts** (new session / save chat) fire again while typing in
  the composer.
- **WebDAV auto-sync** starts correctly after a project is opened or switched.
- **File watcher** no longer stalls the runtime while hashing large changed
  files, and bounds the buffered size of AI HTTP responses.

## [0.3.0] - 2026-06-24

### Added

- **Open File command.** A dedicated "Open File" action (Cmd+Shift+O) opens a
  single file in the current pane, surfaced in the Welcome screen, the
  application menu, and the command palette. A companion "Open containing
  folder" command reveals the active file's directory.

### Changed

- **AI chat provider config redesigned into one unified list.** The built-in
  provider set is trimmed from seven to four (OpenAI, Anthropic, DeepSeek,
  Ollama); any other provider is added as a custom profile. Built-in and
  user-added profiles now share a single selectable chip list — the active one
  is highlighted, custom profiles can be renamed/deleted inline, and "+ Add
  profile" snapshots the current connection fields. This replaces the previous
  split between a provider-preset chip row and a separate profile dropdown, so
  custom configurations always appear alongside the defaults.

### Fixed

- **External edits now auto-refresh, including symlinked project locations.**
  macOS FSEvents reports fully canonicalized paths (`/private/…`, resolved
  symlinks) that didn't match the paths the app registered, so external changes
  to a project under iCloud / a symlinked or `/tmp` location silently failed to
  reload the open file or refresh the sidebar. Watcher events are now rewritten
  back onto the original watched-directory prefix, so edits made by other
  programs reload the open document and folder changes refresh the tree.
- **Customizable shortcuts no longer leak out of text inputs.** Tab-cycling and
  user shortcuts (close-tab, new-file, …) are suppressed while a non-editor
  text field is focused (the AI composer, dialog inputs), while the main
  editor's global shortcuts stay active.
- **Move/rename keeps non-UTF-8 encoding state.** Moving or renaming a file or
  folder now migrates the recorded text encoding for the whole affected
  subtree, and a move retargets open tabs and broadcasts the rename so other
  windows follow.
- **Writing stats work in single-file mode.** When a lone file (not a project)
  is open, the stats overview treats that file as the only chapter instead of
  failing to walk it as a directory.
- **Scrollbars follow the active theme.** Scrollbar colors are derived from
  each theme's palette rather than a fixed light-mode default.

## [0.2.11] - 2026-06-20

### Added

- **AI Agent: Codex backend.** The agent panel can now drive OpenAI's `codex`
  CLI as an alternative to Claude Code. Pick the backend in AI Agent settings
  (stamped onto new sessions); the app detects the `codex` binary, runs each
  turn as `codex exec --json`, resumes the conversation across turns by thread
  id, renders text replies + tool-use cards, and shows per-turn token usage.
  Act mode maps to Codex's `workspace-write` sandbox, Plan mode to `read-only`.

### Fixed

- **Editor: headings no longer go stale while editing a table in a long
  document.** The WYSIWYG decorator now rebuilds when the incremental parser
  advances the syntax tree (tree-only transactions), matching the table
  plugins — so on-screen headings near a table stay correctly rendered after
  background parsing completes.
- **Export works on a standalone file (no project open).** The format
  converter previously sourced its file list only from the open project, so
  exporting a file opened on its own failed with "no markdown files". It now
  falls back to the active tab's file when there's no project.

## [0.2.10] - 2026-06-17

### Added

- **AI chat: keyboard navigation for the `/` and `@` menus.** Arrow keys move
  the selection and Tab / Enter complete it, so picking a command or mention no
  longer requires the mouse. IME composition (CJK) is left untouched, and the
  Agent panel's Shift+Tab Plan/Act toggle still works.
- **AI chat: per-message Edit and Retry.** User messages can be edited and
  re-sent (discarding later turns); assistant replies can be regenerated. Both
  also offer Copy.
- **AI chat: Cursor-style accept/deny edit suggestions.** When the model
  proposes concrete text changes it emits structured ` ```novelist-edit `
  SEARCH/REPLACE blocks, rendered as word-diff cards with Accept / Reject /
  Accept all. Accepting applies the change to the active editor document; the
  protocol is appended to the system prompt so corrections come back as cards
  instead of a prose list.
- **AI chat: saved model profiles.** Save the current provider connection as a
  named profile, rename/delete it, and switch models from a picker in the chat
  header.

### Fixed

- **AI chat: the `/` and `@` popups now anchor to the typing caret** instead of
  rendering in a fixed block above the input.
- **AI Agent: "Unknown claude session" no longer breaks the session.** Re-spawns
  of a known session id now resume the CLI conversation (`--resume`) rather than
  re-creating it (which the CLI rejects, exiting instantly); a session-map race
  on spawn is closed and a failed send retries once after re-spawning.

## [0.2.9] - 2026-06-10

### Fixed

- **Windows: opening a file from Explorer or the `novelist` CLI no longer
  opens it in every window.** On Windows/WebView2, Tauri's `emit_to`
  broadcasts to all webviews instead of targeting one, so each open window ran
  its own routing round for the same external-open request — duplicating the
  file across windows. External-open events now carry the target window's
  label and other windows ignore them. Verified end-to-end on a real Windows
  machine via WebView2 remote debugging.
- **H1-driven filename sync (`{title}`) works again.** Two stacked bugs:
  the v0.2.6 release prep accidentally re-gated the rename on the legacy
  `auto_rename_from_h1` checkbox (which has had no Settings UI since the
  template became the gate), and the default template `第{N}章-{title}`
  renders placeholders (`第1章-Untitled.md`) the built-in pattern list never
  recognized — so out-of-the-box new files never followed their H1. The gate
  is back on "template contains `{title}`", and a template-derived matcher now
  fills the `{title}` slot from the H1 (`第1章-Untitled.md` + `# 开篇` →
  `第1章-开篇.md`).

### Changed

- Settings UI polish: dedicated toggle-switch component, settings search
  coverage, AI Talk / AI Agent settings tidy-up.
- Windows builds now use platform-appropriate UI labels and shortcut hints
  (e.g. "Show in Explorer", Ctrl-based keybinding hints) instead of
  macOS-flavored ones.

### Internal

- Repaired the tauri-specta typescript bindings codegen (broken by stricter
  serde validation): bumped tauri-specta to 2.0.0-rc.25, regenerated
  `commands.ts` (types with phase-asymmetric serde now split into
  `_Serialize`/`_Deserialize` variants), and made the app's tauri default
  features explicit.
- New contract tests pin the `target_label` wire key on all three
  external-open payloads; browser E2E now exercises the production default
  new-file template instead of a divergent mock default.

## [0.2.8] - 2026-05-28

### Fixed

- Made the left sidebar collapse/resize edge visually continuous with the
  sidebar surface, avoiding the detached tab-and-gap look in v0.2.7.

## [0.2.7] - 2026-05-27

### Added

- Added an explicit shared AI composer for AI Talk and AI Agent, with
  attachable editor selection context and removable context chips instead of
  hidden selection injection.
- Added a searchable `@` context picker for open files, project files, recent
  files, project metadata, active editor context, and current selection.
- Added AI Agent transcript context cleanup so attached files and snippets are
  summarized once and excluded from duplicated prior-turn payloads.
- Added Apply Changes V1 review cards for AI-proposed
  `novelist-change-set` JSON blocks, with per-file accept/reject controls and
  stale-original conflict detection.

### Changed

- AI Talk now treats highlighted editor text as an explicit attach suggestion
  instead of automatically sending every selection with the prompt.

### CI

- **Release workflow no longer dead-locks on a single failing matrix leg.**
  The `release` job's `if:` now wraps with `always()` so the implicit
  `success()` gate stops permanently skipping it when any one upstream
  platform fails (the case that left v0.2.4's macOS dmg out of the auto-
  published release until manual upload). Gate still requires at least one
  upstream build to succeed before publishing.
- **Intel macOS DMG cross-compiled from `macos-14` instead of `macos-13`.**
  GitHub-hosted Intel macOS runners are mid-retirement and queue for
  multiple hours; we now cross-compile `x86_64-apple-darwin` from the
  GitHub-hosted Apple Silicon runner via `rustup target add` +
  `tauri build --target x86_64-apple-darwin`. ARM mac still builds
  natively on the self-hosted runner.

## [0.2.6] - 2026-05-23

### Fixed

- Prevented close-tab, window-close, and project-switch flows from proceeding
  after a dirty file fails to save.
- Fixed empty-document saves so clearing a file writes the empty content
  instead of skipping the save path.
- Restored H1-driven filename sync for `Untitled {N}`-style templates and made
  the behavior respect the `auto_rename_from_h1` setting.
- Corrected first-launch and legacy auto-zoom behavior so OS-level DPI scaling
  is not compounded by Novelist's own zoom transform.
- Improved sidebar file-row sizing and font selection for readable CJK and
  non-monospace desktop navigation.
- Hardened startup/menu event listeners so async initialization failures are
  logged without breaking the app shell.
- Stabilized Vitest under Node 26 by providing a deterministic `localStorage`
  test setup.
- Fixed Rust clippy failures in async tests that mutate process-global test
  data directories.

## [0.2.4] - 2026-05-14

Major release adding **image hosting** and **publishing** — Novelist
can now upload images to your CDN of choice and push the active
Markdown document to your blog with one click.

本次 v0.2.4 主版本新增两套核心功能：图床上传与一键发布。可以把 Markdown
中的本地图片自动上传到你常用的图床（七牛、阿里云 OSS、S3、R2、imgur、
sm.ms 或自定义 HTTP 接口），并直接发布到 Ghost / WordPress / Medium。

### Added — Image hosting

- **Six built-in image-host providers** plus a minimal Custom HTTP
  endpoint:
  - **Qiniu Kodo** — HMAC-SHA1 upload-token, multipart POST
  - **Aliyun OSS** — HMAC-SHA1 header signature, virtual-hosted PUT
  - **Amazon S3** — manual SigV4 path-style PUT (works with Cloudflare
    R2 and MinIO via endpoint override)
  - **imgur** — Client-ID Bearer
  - **sm.ms** — optional API token, with `image_repeated` dedup
  - **Custom** — multipart POST with optional Bearer; response URL
    read from `url` or `data.url`
- **Settings → Image Hosts panel** — list, add/edit/delete, set active
  default, per-host Test button (uploads a 1×1 PNG to verify
  credentials without saving anything noisy)
- **Image context menu** — right-click any inline image with a local
  path → "Upload to host" replaces the Markdown URL in place
- **Upload all local images** — palette command iterates the
  document's image references, uploads each sequentially, applies all
  URL replacements in one CodeMirror transaction, and reports
  partial-failure status via toast
- **Optional auto-on-paste / auto-on-drop** — off by default. When
  enabled in settings, every pasted or dropped image immediately
  uploads to the active host
- **Date-prefixed object keys** for bucket-style hosts —
  `{yyyy}/{mm}/{dd}/{8-char-blake3}-{sanitized-name}.{ext}` keeps the
  remote bucket organized and collision-free
- **Plaintext credentials in global settings only** — per-project
  overrides are limited to the active-host pointer, so credentials
  never leak into project files that might end up in git

### Added — Publishing

- **Four publish platforms**, each as a self-contained adapter:
  - **Ghost** — Admin API key signed as 5-min HS256 JWT, posts via
    `?source=html` so we send HTML and Ghost converts to Lexical
    server-side
  - **WordPress (self-hosted)** — Application Passwords (HTTP Basic),
    full REST tag-name → ID resolution with auto-create, raw-body
    media upload
  - **WordPress.com** — OAuth2 personal access token (Bearer), same
    REST shape with `/sites/<id>` prefix
  - **Medium** — legacy Integration Token Bearer; native Markdown
    body, max-3 tag cap. *Note: Medium removed the Integration Token
    UI in late 2024; the API still accepts pre-existing tokens but
    new users typically cannot generate one.*
- **Editor share menu** — top-right share button with dropdown:
  *Upload Local Images to…* + one *Publish to <channel>* entry per
  configured channel (mweb-style, single discoverable entry point)
- **Publish dialog** with mweb-shaped fields: title (auto-prefilled
  from the document's H1), tags (chip input), excerpt, slug
  (auto-generated kebab-case), per-platform status dropdown, drag-drop
  cover image. Inline error on failure with retry; success banner with
  "Open in browser" action.
- **Pre-publish image upload** — local images in the body are uploaded
  to the publish target's own media endpoint and rewritten in the
  submitted body. No third-party CDN required for publishing. (If the
  user prefers their image host instead, they run *Upload Local Images
  to…* explicitly first.)
- **Settings → Publish panel** — per-channel CRUD, manual-paste auth
  for all four platforms, Test button does a 1×1 PNG smoke check.
- **Pandoc Markdown → HTML conversion** — used by Ghost / WordPress /
  WordPress.com; Medium consumes Markdown natively.
- **No update tracking** — every publish creates a new post.
  Re-publishing an edited document creates duplicates the user prunes
  manually on the platform side. (Front-matter ID writeback is
  intentionally out of scope for v0.2.4.)

### Added — UX polish

- **Bilingual command palette** — Cmd+Shift+P now shows the
  active-locale label large with the alternate-locale label as a small
  subscript below; the search matcher hits both. Lets a Chinese-locale
  user find "Toggle Outline" by typing either *outline* or *大纲*.
- **Double-click to rename** in the file tree — double-clicking a file
  row in the sidebar opens inline rename. Folder double-click still
  toggles expansion. Rename input now renders inline under the
  renamed node (previously rendered at the top of the sidebar).
- **Right-side panel shortcuts moved to Cmd+Shift+1/2/3/4** — outline,
  draft, snapshot, stats. Easier chord than Cmd+Alt. Note: macOS users
  may need to disable system screenshot shortcuts (Cmd+Shift+3/4) for
  4-position behavior. Toggle-template stays on Cmd+Alt+5 (Cmd+Shift+5
  is the macOS screenshot toolbar).
- **Drag files from the sidebar into a pane or split-right zone** —
  while dragging a leaf node the editor area shows two drop overlays
  (the active pane + a right-edge "split right" gutter); dropping
  opens the file in that pane. Tab bars accept the same payload.
- **Wrap long file names** — new Settings → Editor toggle keeps long
  file names on multiple lines instead of truncating to an ellipsis.
- **Edge-mounted sidebar toggle** — collapse/reopen the sidebar from a
  small ◁ / ▷ button on the resize handle, in addition to the
  existing keyboard shortcut.
- **Editor max-width is a slider + numeric input** (480–9999px)
  instead of a fixed dropdown.
- **Filename macros for new files** — `{yyyy}`, `{mm}`, `{dd}`,
  `{HH}`, `{MM}`, `{ss}` are expanded in the new-file template,
  with live previews under the setting.
- **Searchable Settings dialog** — top filter narrows visible panels
  and rows by label, hint, or keyword (Chinese aliases included).
- **Publish dialog polish** — paste-from-clipboard, Ghost tag
  autocomplete, redesigned pill-grid tag picker, native clipboard
  read, Test button that actually hits the platform, edit button +
  secret-reveal in the credential rows, fully localized.
- **`{title}`-only filename template** — new-file template now
  accepts `{title}` without a `{N}` counter slot (renders
  `Untitled.md` initially, then `Untitled 2.md`, `Untitled 3.md`
  on collision; H1 auto-rename replaces the whole stem). Typo
  tokens like `{cN}` or `{Title}` are still rejected so a misspelt
  placeholder doesn't silently become literal text.
- **Sort sidebar by creation time** — Sidebar view menu adds
  *Created (newest)* / *创建时间（最新）* and *Created (oldest)* /
  *创建时间（最早）* alongside the existing modified-time options.
  Filesystems that don't expose birth time fall back to mtime.
- **Command-palette shortcut chip uses the UI font** so Apple
  shortcut symbols (⇧⌘⌥⌃) render with the same stroke weight as
  the letter next to them.
- **Settings checkbox rows align with the first text line** — the
  wrap-filenames row in Settings → Editor previously floated its
  checkbox above the label baseline; it now lines up.
- **Sidebar folder right-click adds Expand All / Collapse All** —
  recursive (whole subtree), lazy-loaded BFS expand, collapse keeps
  the child cache so re-expand is instant. The same items also appear
  in the empty-area sidebar menu (operates on project root). See
  `docs/design-docs/ui-design.md` §3.2.3.

### Changed

- **Filename now follows the H1 heading on every save** (was first-save
  only). Manually renaming a file detaches the sync.
- **`{title}` in the new-file template implicitly opts in to H1
  rename-on-save.** The dedicated *Sync filename with H1 on save*
  checkbox is gone — its intent is now expressed by whether the
  template contains `{title}`. The shipped default
  (`第{N}章-{title}`) keeps the behavior on; remove `{title}` to
  opt out. Path A (placeholder first-time rename) and Path B (ongoing
  sync) both honor the new gate.
- **Sibling-aware new-file naming is always on.** The *Detect chapter
  pattern from folder* checkbox is gone — `inferNextName` always reads
  the folder so `{N}` slots pick the next free number; templates
  without `{N}` are unaffected.

### Fixed

- **Filename-macro tooltip (the `?` next to "默认文件名模板") opens
  rightward**, so content no longer clips against the panel's left
  edge when the trigger sits near it.

- **Numeric sidebar sort orders 第九 < 第十 < 第十一** and no
  longer misplaces files whose Chinese number is followed by extra
  characters like `第十章终稿.md`.
- **In-project search is now Unicode case-insensitive** and emits
  UTF-16 offsets, so highlights land on the right glyphs for CJK
  and Latin-with-diacritic queries; empty queries short-circuit
  instead of scanning the project.
- **File watcher refreshes the right parent on rename / delete**
  on Windows + macOS, emitting a separate `directory-changed`
  event and polling every 15s so the sidebar doesn't keep ghost
  rows around after a rename done in another window or by an
  external tool. `.canvas` and `.kanban` files now open via the
  same external open-file path as Markdown.
- **Plain folders without `.novelist/project.toml`** stay
  global-scoped — previously the app tried to write view settings
  into folders it had no project file in.
- **Save (Cmd+S) on a clean tab still runs the H1 → file-name
  auto-rename check** when no edits since the last save introduced
  a new H1.
- **External links open via tauri-plugin-shell** instead of the
  default WebKit navigation, so they actually open in the
  system browser.
- **Pandoc auto-discovery + user override** — no longer relies on
  the previously-bundled Pandoc binary; falls back to PATH probing
  with a manual override in Settings → Editor.

### Security

- **Template zip import** is now done via the `zip` crate (instead
  of shelling out to `unzip`), rejects symlinks, NUL bytes,
  path-traversal entries, and caps the archive at 2048 entries /
  50 MiB uncompressed. Template ids are validated to
  `[a-z0-9-]{1,96}` before they reach the filesystem.
- **WebDAV sync** validates remote file paths before downloading —
  absolute paths, `..` components, and dotfile-prefixed components
  are rejected, so a hostile server can't write above the project
  root.

### Platform

- **macOS bundle declares `CFBundleLocalizations` for `en` and
  `zh-Hans`** via the newly bundled `core/Info.plist`, so Chinese
  users get localized application menus and system dialogs.

### Removed

- **"Run Release Benchmark" command** — internal diagnostic, not
  user-facing. The regular performance benchmark stays available.
- **Settings → Editor → "Sync filename with H1 on save" checkbox** —
  the gate moved to the filename template (use `{title}`). Stored
  `auto_rename_from_h1` values in existing project configs are still
  parsed but no longer consulted.
- **Settings → Editor → "Auto-detect chapter pattern from folder"
  checkbox** — sibling-aware naming is now unconditional.

### Notes for developers

- The `tauri-specta` codegen pipeline is currently broken upstream
  (specta-serde rejects `skip_serializing_if` on existing
  `ProjectConfig` fields). New IPC commands and types in v0.2.4 are
  patched into `app/lib/ipc/commands.ts` manually. The file remains
  `@ts-nocheck` so this is type-safe at the consumer level. A
  follow-up release will restore auto-generation.
- E2E coverage for the new image-host and publish UIs is deferred.
  Rust + frontend unit coverage is comprehensive (over 1500 tests
  total); manual smoke-testing covers the UI surfaces for v0.2.4.

## [0.2.3] - 2026-05-03

Patch release. Three quality-of-life improvements that finally make
Novelist feel **at home in a terminal-driven workflow** while smoothing
out two long-standing rough edges (auto-update and chapter naming).

本次 patch 集中提升日常工作流的顺滑度：新增 `novelist` 命令行（仿 VS Code
`code`），重写自动更新流程（带真实重启），并把章节自动命名梳理成统一规则
（`{N}` 总是阿拉伯数字、`{CN}` 总是中文 一二三）。

### Added
- **`novelist` command-line entry point** — invoke files or folders from
  any terminal:
  - `novelist file.md` opens the file (in the existing single-file
    window if one is already open, otherwise a fresh window)
  - `novelist /path/to/project` always opens the folder in a **new
    window** (matches VS Code's "new window for folder" convention)
  - `novelist -n file.md` — force a new window even for files
  - `novelist -g file.md:42:5` — open and jump to line:col
  - `novelist --help` / `--version` — print and exit without launching
    the GUI
  - `tauri-plugin-single-instance` dedupes concurrent invocations so a
    second `novelist …` forwards its argv to the running instance
    instead of spawning a duplicate process
  - **Install command in palette** — *"Install 'novelist' Command in
    PATH"* symlinks the bundled shim to `/usr/local/bin/novelist` on
    macOS/Linux; on Windows the shim copies to
    `%LOCALAPPDATA%\Novelist\bin\novelist.cmd` and the dialog explains
    how to add that directory to `PATH`
- **Update banner + progress modal** — the silent startup-check no
  longer disappears. When a new version is found you see a
  bottom-right banner; clicking *Install* opens an in-app modal that
  shows download progress (bytes + %) → installing → *"Update
  installed. Restart now?"* with explicit *Restart Now* / *Restart
  Later* choices. Restart goes through `tauri-plugin-process::relaunch`
  (newly bundled).
- **`{CN}` chapter token** — Chinese-numeral form (一、二、三) now
  available as `{CN}` in the new-file template (e.g. `第{CN}章`)

### Changed
- **Default new-file template** is now `第{N}章-{title}` (was
  `Untitled {N}`). Existing user/project settings are not touched.
- **`{N}` is always Arabic** — the previous implicit "if template
  starts with `第`, default to Chinese" magic was removed. Use `{CN}`
  explicitly when you want Chinese numerals.
- **Updater UX strings** no longer claim "the app will restart
  automatically" — the new flow asks the user.

### Removed
- **Capital `{cN}` / financial Chinese (壹贰叁) numbering** — the
  upper-case Chinese-numeral style was unused in practice and
  removed. `{CN}` is now the single Chinese form (lowercase 一二三).
  Templates using the old `{cN}` token must switch to `{CN}`.

### Fixed
- Updater no longer silently fails to relaunch after install — the
  app actually exits and restarts on the new binary now.

### Frontend
- New `app/lib/services/cli-open.ts` — window-spawn routing for the
  `cli-open` event (folders → new window with `#project=…` URL
  fragment, files → reuse single-file window if available)
- New `app/lib/services/cli-shim.ts` — shim installer dialog flow
- New `app/lib/components/UpdateProgressModal.svelte` and
  `UpdateAvailableBanner.svelte`
- New `app/lib/stores/updater-state.svelte.ts` — rune state machine
  (`idle | available | downloading | installing | ready | error`)

### Backend
- New `core/src/services/cli.rs` — argv parser with 14 unit tests
  covering files, folders, `-h/-v/-n/-g`, relative paths, `--`, and
  Windows-style drive letters
- New `core/src/commands/cli_shim.rs` — `cli_shim_status` /
  `install_cli_shim` IPC commands
- `tauri-plugin-single-instance` registered first; callback parses
  argv with the same parser as cold start and emits `cli-open`
- `tauri-plugin-process` registered (used by updater for `relaunch()`)
- `bundled-cli/` resource ships the `novelist` POSIX shim and
  `novelist.cmd` Windows launcher

### Known follow-ups
- `--wait` / `$EDITOR` integration not yet implemented (would need
  backend tracking of tab close + IPC back to the shell shim)
- Windows shim install does not auto-edit `PATH` (manual step
  documented in the install dialog)

---

## [0.2.2] - 2026-04-27

Patch release. Focuses on **rounding out the two AI panels** introduced
in 0.2.0 — AI Talk and AI Agent both gain a shared composer scaffold
(slash commands, @-mention context, inline edit review) and
project-scoped persistence of sessions, skills, and memory. Also lands
a docs reorganisation, a unified verification harness, and the
project's first formal third-party / inspiration credits file.

本次 patch 主要补充 0.2.0 引入的两个 AI 面板:AI Talk 与 AI Agent 现在共享
统一的输入脚手架(斜杠命令 / @-mention 上下文 / 内联改写审阅),并将会话、
skill、memory 持久化到项目目录。此外完成文档结构整理、统一验证脚本,以及
首次提供正式的第三方致谢与设计灵感清单。

### Added
- **Shared AI composer scaffold** (`app/lib/components/ai-shared/`) —
  used by both AI Talk and AI Agent:
  - **Slash commands** (`/rewrite`, `/summarize`, `/continue`,
    `/translate`, `/line-edit`, `/brainstorm`, `/compact`, `/clear`,
    `/save`, `/plan`, `/act`) via `AiCommandMenu`
  - **@-mention picker** for current selection / current file /
    outline / project files / folder summaries via `AiMentionMenu`
  - **Context bar** (`AiContextBar`) for reviewing and pruning per-turn
    context items before sending
  - **Inline edit review** (`InlineEditReview`) with diff preview for
    rewrite-style commands (`diff.ts`)
  - **Built-in skills** plus project-scoped skills loaded from
    `.novelist/ai/skills/**/*.md`
- **Project-scoped AI persistence** (Rust core, `commands/ai_files.rs`) —
  path-validated and atomically written, with unit tests:
  - `list_ai_sessions`, `read_ai_session`, `write_ai_session`,
    `delete_ai_session` writing to `.novelist/ai/sessions/`
  - `list_ai_prompt_assets` reading `.novelist/ai/{commands,skills}/*.md`
  - `write_ai_memory` for `.novelist/ai/memory.md`
- **Unified verification harness** — `scripts/harness.sh` plus
  `pnpm verify:{quick,unit,coverage,e2e,rust,ci}` aliases mirroring CI
  gates locally
- **New unit suites** for `ai-agent` sessions, `ai-shared` context
  builder, and `ai-shared` diff helpers
- **`CREDITS.md`** — design inspiration and third-party software
  acknowledgements (see *Acknowledgements* below)

### Changed
- **AI Talk / AI Agent panels** now mount the shared context bar,
  command menu, mention menu, and inline review surfaces
- **AI Talk settings store** loads project preset / skill assets via
  the new prompt-asset commands
- **Documentation reorg** — legacy `docs/architecture/`, `docs/design/`,
  `docs/plans/`, and ad-hoc top-level design
  docs consolidated under `docs/{design-docs,exec-plans,product-specs,
  references,generated}/`. New top-level `ARCHITECTURE.md` and
  `docs/index.md` for navigation
- **CLAUDE.md / README.md** updated to point at the new docs layout
  and the new `CREDITS.md`

### Acknowledgements
The shared AI scaffold was inspired by two MIT-licensed projects whose
authors showed how an embedded AI agent can fit naturally inside a
writing tool. No code was vendored or forked from either project; these
are design references credited in good faith.

- [**claudian**](https://github.com/YishenTu/claudian) by *YishenTu* —
  embedded coding-agent UX inside an editor host
- [**obsidian-yolo**](https://github.com/Lapis0x0/obsidian-yolo) by
  *Lapis0x0* — agent-native chat + writing assistant integrated into
  a notes app

A complete list of design references and bundled third-party software
is in [`CREDITS.md`](CREDITS.md).

## [0.2.1] - 2026-04-23

Patch release. Startup performance and macOS chrome polish.

### Changed
- **Startup performance** — code-split heavy components, async i18n
  loading, view-fade transitions to mask first paint
- **Diagnostic instrumentation** — `log_startup_phase` plumbed through
  the boot path; tracing wired up on macOS

### Fixed
- **Window visibility on launch** — wired the missing `window.show`
  capability so the main window reliably surfaces after splash
- **macOS top-edge titlebar hairline** — tamed the 1px artefact under
  the unified titlebar

### Docs
- README aligned with novelist.dev messaging and v0.2.0 download links

## [0.2.0] - 2026-04-22

Second minor release. Focuses on AI-assisted writing (multi-session
AI Talk + AI Agent panels, prompt-preset library) and a hardened test
foundation (three-tier hierarchy, describe-tag discipline, coverage
campaign with enforced floors). Also ships a from-scratch SVG icon
system and a rewritten selection-background subsystem.

### Added
- **AI Talk** — multi-session chat panel with preset picker, per-session
  conversation state, save-as-Markdown to current project
- **AI Agent** — multi-session UI with per-session Claude CLI
  subprocess, save-chat-to-project action
- **Prompt preset manager** — full CRUD UI in Settings, stored per
  project; shared by Talk and Agent panels
- **Keyboard shortcuts for AI panels** — toggle / new-session / save-chat
  wired through the single `app-commands.ts` dispatch map
- **Icon system** — hand-rolled SVG component batch replacing emoji
  across the UI (Batch-1 spec in `docs/design/icon-batch-1-spec.md`)
- **Three-tier test hierarchy** — `tests/unit/`, `tests/integration/`,
  `tests/e2e/` split with vitest projects + fixtures skeleton
- **`[precision]` / `[contract]` / `[regression]` / `[smoke]`
  describe-tag convention** — documented in
  `docs/architecture/testing-precision.md`, applied to starter set
- **Coverage governance** — `@vitest/coverage-v8` pipeline, baseline
  capture, waiver registry (`tests/COVERAGE.md`), CI artifact upload
- **Enforced coverage floors** — stmt 73 / branch 67 / func 75 / line 75
  (campaign raised ~160 new tests across stores, composables, editor,
  services, utils, app-root)
- **Extracted pure decoration builders** — `buildSelectionDecorations`
  and friends exposed for precision-level unit testing

### Changed
- **Selection highlight rewrite** — three-layer paint system (line
  decoration + native `::selection` + suppression inside selected
  lines) with specificity override for CM6's `hideNativeSelection`
  internal theme. See the "Unified selection background" section of
  `docs/architecture/editor.md` before touching this subsystem
- **Test runtime split** — previous `tests/unit/**` reorganised; pure
  logic stays in unit, anything that boots a View or DOM moved to
  integration
- Runtime/integration-leaning suites migrated out of `unit/` per the
  new hierarchy spec

### Fixed
- **Partial-character selection color mismatch** — partial ranges and
  full-line ranges now render at the same 18% accent tint
- **Wrapped partial selection ragged right edge** — continuation rows
  of a wrapped selection now fill to the container right edge via
  native `::selection` instead of fragmented `<span>` backgrounds
- **Invisible partial selections** — overcome CM6's
  `hideNativeSelection` at `Prec.highest` by bumping our rule's CSS
  specificity to `(0,3,1)` plus `!important`
- **Precise character-range selection background** — earlier fix for
  the original paint-whole-line regression that motivated the
  test-hierarchy and precision-testing work

## [0.1.0] - 2026-04-17

First minor release. Consolidates all 0.0.5+ work into a feature-complete
baseline: restructured codebase, full plugin system, three-tier test suite,
and mature WYSIWYG editor.

### Added
- Complete Rust backend: plugin sandbox (QuickJS), rope-backed large-file
  support, FSEvent file watcher, writing-stats, snapshots, WebDAV sync
- Three-tier testing: 291 Vitest unit tests, 38 Playwright E2E specs, 161
  cargo tests (see `docs/development.md`)
- Plugin system with manifest, enable/disable, permission tiers; built-in
  canvas and mindmap plugins
- Split-pane editing with independent tab state per pane
- Notion-style project switcher (Cmd+1~9)
- Project-wide search (Cmd+Shift+F), multi-window (Cmd+Shift+N)
- Snapshot panel, stats panel, conflict dialog, virtual scrollbar
- i18n infrastructure (English, 简体中文)
- Styled DMG installer with new branding
- GitHub issue templates, PR template, CONTRIBUTING.md, CHANGELOG.md

### Changed
- Directory restructure: `src/` → `app/`, `src-tauri/` → `core/`;
  consolidated `design/` and `research/` into `docs/`
- Typora-style heading rendering with flat-size mode for > 5000-line files
- Tab key inserts configurable indentation (tab / 2 / 4 / 8 spaces)
- Image rendering now uses single block decoration (prevents height-map drift)
- Replaced CSS `zoom` with `transform: scale()` for CM6 coordinate correctness
- Security hardening: CSP, atomic writes, self-write suppression, zero warnings

### Fixed
- Scroll-click offset bug in large files (three-layer native scroll guard)
- Duplicate line-number gutter markers after block image decoration
- Cursor oscillation caused by cursor-dependent block decorations
- White-screen crashes now caught by ErrorBoundary

## [0.0.6] - 2026-04-13

### Added
- Single-file mode with scratch files (Cmd+N without project)
- Project remove functionality in sidebar and welcome screen
- Cmd+W close window, auto-save on tab switch
- Rename file shortcut (Cmd+Shift+R), Enter to rename in sidebar
- Playwright E2E testing infrastructure
- Updater i18n: all update dialogs now respect locale setting
- Close-tab dialog i18n: unsaved changes prompt uses locale

### Changed
- Editor read-only banner and split-chunks alert now use i18n
- Removed scroll diagnostic debug plugin from production builds
- Removed all debug console.log statements from production code
- Code robustness improvements across stores and components

### Fixed
- Hardcoded English strings in updater, close-tab dialog, and editor banner replaced with i18n keys

## [0.0.4] - 2026-04-12

### Changed
- Restructured project directories for clarity: `src/` -> `app/`, `src-tauri/` -> `core/`
- Consolidated documentation: `design/`, `docs/`, `research/` merged into `docs/`
- Separated build assets into `assets/` (DMG backgrounds, branding)

### Added
- CONTRIBUTING.md with development setup and guidelines
- CHANGELOG.md
- `.editorconfig` for consistent formatting
- GitHub issue and PR templates
- i18n support (English, Simplified Chinese)
- New app icon
- Plugin system with QuickJS sandbox
- Styled DMG installer with custom background

## [0.0.3] - 2026-04-09

### Added
- Tab key inserts indentation with configurable style (tab/2/4/8 spaces)
- Cmd+W closes tab with unsaved changes prompt
- Keyboard shortcut customization via Settings
- Theme system tests

### Fixed
- Sidebar font size increased by 2px for readability
- Heading line-height matched to body rhythm

## [0.0.2] - 2026-04-08

### Added
- Error boundary to prevent white-screen crashes
- Multi-window support (Cmd+Shift+N)
- Project-wide search (Cmd+Shift+F)
- File drag-and-drop (.md, .markdown, .txt)
- Undo history persistence across tab switches
- Auto-save with configurable interval (default 5 min)
- Theme transitions (smooth CSS animation)
- Status bar (file name, size, daily goal progress)
- Export with animated progress bar
- Content Security Policy
- CI/CD with GitHub Actions

### Fixed
- Recent projects list filters non-existent paths

## [0.0.1] - 2026-04-07

### Added
- Initial release
- WYSIWYG Markdown editing (Typora-style)
- GFM support (tables, strikethrough, task lists)
- Inline image preview
- Split view editing
- Draft notes panel
- Theme system (Light, Dark, Sepia, Nord, GitHub, Dracula)
- Outline panel with heading navigation
- Zen Mode with typewriter scrolling
- Command palette
- Export via Pandoc (HTML, PDF, DOCX, EPUB)
- File watching with conflict resolution
- CJK-aware word counting
- Large file support (4-tier performance system)
