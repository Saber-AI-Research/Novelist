# Built-in document editors

## Routing and persistence

`app/lib/utils/file-types.ts` lists the formats accepted by the picker,
sidebar and drop handlers. `EditorPane.svelte` loads dedicated components
for `.canvas`, `.kanban`, `.litstudy` and `.novtrans`. A parse failure stays
inside the document view. The status bar shows cursor and word metrics only
for text editors.

`app/lib/components/chapters/chapter.svelte.ts` owns the lifetime of a study
or translation chapter. Tab changes, renames, reloads and project changes
create a fresh instance. Edits immediately reach every open copy of the
same path. `createStructuredTabSaver` delays the disk write by 400 ms and
flushes pending work on unmount. Explicit Save and Save All use the same
conditional writes and [conflict handling](file-lifecycle.md).

Navigation flushes dirty edits before opening a project-relative chapter.
A late read cannot switch a different project or replace the next active
tab in the same pane. Switching chapters cancels pending reference requests.
The editors inherit their typography and colours from the writing surface.

## Mindmap

Cmd+Shift+M opens `MindmapOverlay.svelte` for the active document. It renders
headings through markmap. `app/lib/utils/mindmap.ts` implements fold levels.

## Literary commentary projects

Choose Literary Commentary in New Project to import a book. The preview
scrolls separately from the import controls.

EPUB/TXT inspection and project mutations live in
`core/src/commands/literary_study.rs`. Imported chapters are stored below
`学习内容/`; `.novelist/literary-study.json` records source metadata and the
ordered chapter paths plus the selected import layout. The import dialog offers
two folder strategies (`by-volume` and `flat`) and two numbering strategies
(`global` and `per-volume`; flat layout always uses global numbering to prevent
collisions). By-volume import no longer creates a synthetic `章节/` directory:
unvolumed front matter lives directly under `学习内容/`, while real volumes get
stable numbered folders. Filename cleanup is enabled by default and removes
redundant leading forms such as `0004 第一章` or `第一卷` without changing the
chapter/volume titles stored inside `.litstudy` data. Bare structural headings
become a concise numbered filename such as `0004.litstudy`. Components are
UTF-8-byte bounded before writing so long CJK titles remain portable.

The native right panel reads a bounded overview through
`read_literary_study_overview`, and the built-in `StudyEditor.svelte` owns
transcription, inline comments, mistake markers and undo history.
The transparent input capture follows the rendered
caret so the operating-system IME candidate window opens beside the current
writing position. Pre-edit pinyin is never compared or saved;
`compositionend` is the authoritative transaction, so selecting a candidate
replaces the pinyin and commits the selected CJK text exactly once.

Pre-edit text renders in a **floating overlay pinned under the caret**, not
inline. It used to be an inline `<span>`, which meant every pinyin keystroke
re-flowed all the pending grey source after the caret — the whole page
appeared to shiver while composing. The overlay is `position: fixed`, so the
transcript behind it cannot move; `literary-editor.spec.ts` asserts
that the pending text's bounding box is pixel-identical before and after a
composition starts.

Transcription is the default interaction; a committed opening bracket enters
inline comment input, and only the matching closer returns to transcription.
Four pairs delimit comments (`CLOSER_FOR_OPENER` in `engine.ts`): `【】` and
`「」`, which Chinese IMEs emit for the bracket keys in full-width punctuation
mode, plus full-width `［］` and ASCII `[]` — what macOS Pinyin labels 中括号,
and what the same key yields in half-width punctuation mode or on an English
keyboard. Before square brackets were delimiters, that keystroke was recorded
as a red mistake. The `.litstudy` transcript is
plain text, so square brackets carry no Markdown meaning there; the main
Markdown editor has no comment mode and keeps `[text](url)` untouched.

Brackets opened inside a comment nest and stay comment text, so
`【此处「风骨」妙】` and `[见[链接](https://example.com)]` are each one comment;
the open-bracket stack (`CommentBrackets`) is carried across IME commits and
undo snapshots. A comment toggled on by the shortcut ends at any closer. A
commit that ends with a freshly opened empty pair (`「」`, as inserted by IMEs
and symbol keyboards that pair brackets with the caret between them) keeps the
comment open for the next input; an empty pair mid-commit, or a closer
committed on its own, still closes it. If the source itself expects an opening
bracket at the frontier, it remains transcribable as source; the check runs
after the earlier characters of the same commit have been transcribed, so
phrase and speech commits such as `「好」「妙」` see the right source position.
`Cmd/Ctrl+Shift+Enter` can explicitly toggle commentary at that position.
Every delimiter pair works when the caret is rewound into earlier text. IME
duplicate suppression compares the committed content, not merely
`insertFromComposition`, so a distinct punctuation commit immediately following
composition is retained. In WKWebView an IME commit arrives as an
`insertFromComposition` input while still composing, followed by
`compositionend`, which is the authoritative commit.

### The caret model

The document records only how far the source has been transcribed
(`sourceCursor`); the reader's own output lives entirely in `insertions`
anchored at source offsets. Editing used to happen exclusively at that
frontier, so arrow keys did nothing and there was no way to go back and
annotate a passage already copied.

`engine.ts` therefore layers a **caret index** over the model: a UTF-16
offset into the *rendered copied region* (source prefix plus every insertion
anchored inside it), where `0` is the top of the chapter and
`renderedLength(file)` is the frontier. It is view state, not document
state — the `.litstudy` schema is unchanged. `resolveCaret` maps an index
back to a `CaretAnchor`; `buildRenderPieces(file, caretIndex)` places the
caret marker and splits the piece around it, and every copied piece carries
`data-caret-start` so a click maps back to an index.

The editing rules follow from what the artefact *is*: the source is the
model being studied, so it is fixed.

| Caret position | Typing | Backspace |
|---|---|---|
| At the frontier | Matching source advances `sourceCursor`; anything else becomes a mistake mark | Deletes inline text, then un-transcribes source |
| Rewound | Always an insertion — commentary in comment mode, a mistake mark otherwise | Deletes insertion text only; **stops at the first source character** |

A rewound caret paints wider and amber to say that typing annotates rather
than transcribes, the footer swaps the progress readout for a "回改前文"
notice, and `Escape` returns to the frontier (after leaving comment mode, if
active). `↑`/`↓` use real geometry — the transcript wraps, so a logical line
spans many visual rows — probing `caretPositionFromPoint` a row at a time and
holding the original column so repeated presses travel straight down.

Backspace deletes the actual rendered tail, including comments after
returning to transcription; Option/Ctrl+Backspace and Command+Backspace
retain word/line deletion, while Command/Ctrl+Z and redo restore complete
input transactions (the caret index rides along in the undo snapshot).
Enter uses the same caret-aware committed-text path as typing: in an earlier
annotation it inserts there and preserves the transcription frontier. Native
IME Enter confirmation remains excluded, including keyCode 229.
Other system shortcuts are not intercepted.

`Tab` is the follow-along assist key: one press commits exactly the next
reference character as one ordinary edit, and holding it follows the
platform key-repeat rate. `Shift+Tab` fills in the rest of the current
sentence — stopping after the first terminator and absorbing trailing
closing punctuation — for a character the reader cannot produce without
holding the key down. `F6` remains wired as the original alias; it was the
only binding, but on a Mac keyboard it needs `Fn` to reach. Auto-typing
always appends at the frontier, so it returns the caret there first.

## Book translation projects

`create_book_translation_project` (`core/src/commands/book_translation.rs`)
turns an inspected EPUB/TXT (the same `inspect_literary_source` used by
literary projects) into `翻译内容/NNNN.novtrans` chapter files. Each non-empty
source line becomes one translation segment, because both importers emit one
paragraph per line. Project names follow the literary rule (one path
component, no separators) and the dialog derives the default from the book
title with `sanitizeFilenameStem`. Chapter JSON ends with a newline, matching
the serializer in `app/lib/components/chapters/model.ts`.

`TranslationEditor.svelte` holds back incoming pane changes during an IME
composition. The committed text is applied to the latest chapter. An
explicit reference request uses `app/lib/services/translation-reference.ts`
and the configured Google Cloud Translation or AI Talk credentials.
Responses are applied only to a current chapter with matching source text
and languages. Closing the editor aborts the request.

## Touch and narrow layouts

Boards, the mindmap overlay and chapter editors keep mouse and hardware-keyboard behaviour
unchanged; touch rules live under `@media (hover: none), (pointer: coarse)`
and narrow rules under width queries. Touch controls are at least 44px and
text fields at least 16px (iOS zooms the page when focusing a smaller field).

- **Gesture surfaces only** get `touch-action: none`: `.svelte-flow` and the
  markmap svg. Editable text never does; node textareas are their own scroll
  containers and keep native scrolling, caret placement and selection.
- **Focus inside the gesture.** Mobile keyboards open only for a focus made
  while the tap is being handled, so editors that appear on tap render with
  `flushSync()` and focus synchronously (canvas cards and group labels,
  kanban rename/add-card) instead of relying on `autofocus`.
- **Canvas**: a tap selects; a touch/pen tap on an already selected text card
  or group header edits it (`canvas/node-tap.ts`, unit-tested), while mouse
  editing stays on dblclick so a drag never opens an editor. With a selection
  the toolbar shows Delete, which goes through SvelteFlow `deleteElements`
  like the Delete key (connected edges too, saved by `ondelete`). Coarse
  pointers get `connectionRadius` 40 and 44px hit areas around connection and
  resize handles. Narrow rules are container queries on the canvas pane: below
  740px the minimap hides (it would sit under the toolbar), below 480px toolbar
  labels become accessible names only. New cards land at the centre of the
  canvas pane, not of the window. On mobile (`platform.isMobile`) "Link a
  note" never opens the system picker, whose sandbox copies or `content://`
  URIs are unreadable from the project: `CanvasNotePicker` browses
  `list_directory` from the project root (folders plus `.md`/`.markdown`/
  `.txt`, breadcrumb, up, cancel), reads the note first and creates no card
  when that fails (`tests/e2e/specs/mobile/canvas-note-picker.spec.ts`).
- **Canvas file references are project-relative.** Every note inside the open
  project (mobile picker, desktop dialog, sidebar drop) is stored in the card's
  `file` string relative to the project root with `/` separators, the JSON
  Canvas convention, and resolved against the current root at load
  (`canvas/file-ref.ts`). The same `.canvas` therefore works after an iOS
  container relocation, on another device's library root and in a synced or
  archived copy. Opening a canvas migrates absolute links into the current
  project to relative ones and saves. Paths outside the project (a desktop
  dialog pick elsewhere, URIs, an old device's root) stay verbatim as
  external references; they are never reinterpreted. Relative refs that climb
  out of the root (`..`) are never resolved. Because canvases arrive through
  sync, mobile reads only notes inside the open project
  (`canReadCanvasFile`): external paths, URIs and traversals show as
  unavailable without any `read_file`; desktop still reads external links.
- **Kanban**: both dnd zones use `delayTouchStart` (200 ms): moving sooner
  scrolls the board or column natively, holding lifts the card/column; mouse
  drags start immediately. svelte-dnd-action skips drag detection only when
  the press lands on the button itself, so button icons have
  `pointer-events: none`. Delete buttons are always visible on touch (focus
  reveals them on desktop), a touch tap on a column title renames it, and the
  board contains horizontal overscroll.
- **Mindmap overlay**: safe-area padding, a close button outside the
  wrapping action row, the minimap hidden by default at 600px and below, a
  touch/pen tap on a node label folds it (markmap's own target is a ~6px
  circle), and a refit on orientation change only.
- **Book translation** stacks each
  segment at 719px and below with the original above the translation box;
  its DOM order is source-first and wide layouts place the translation in the
  left grid column. Literary commentary shows a touch action bar (comment
  mode, next character, finish sentence, back to end, undo, redo) that calls
  the same handlers as the shortcuts, refuses to run during IME composition,
  and keeps the capture textarea focused (`mousedown` default prevented).
