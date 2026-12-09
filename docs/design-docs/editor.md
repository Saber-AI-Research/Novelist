# Editor (CodeMirror 6) Architecture

Novelist's editor is CodeMirror 6 with extensive custom decoration and
interaction work. These invariants have been stabilized through real
regressions — preserve them when touching anything under `app/lib/editor/`.

## Mobile keyboard caret visibility

Async file-open focus uses `focusOpenedEditor` in both the editor mount and the
desktop sidebar's already-open-tab path. It respects another text input and
visible modal/menu layers; inert drawers do not count as open layers. The
editor cancels its pending autofocus frame on view cleanup and checks the
captured view identity before focusing. A late read must not reopen the
keyboard behind Settings or commit a sidebar rename by stealing its focus.

`app/lib/editor/mobile-caret-viewport.ts` observes the editor scroller's size
and visual viewport resize/scroll events on mobile. After layout, a CodeMirror
measure request checks the focused prose caret against the intersection of the
scroller and visible viewport, then adjusts only the scroller's `scrollTop`.
This covers Android WebView resize and visual-viewport-only keyboard changes,
including keyboard candidate-panel height changes. It never dispatches a
transaction or rewrites the native selection during composition, and ignores
embedded editing hosts such as table cells. It is included in normal/tall and
large editable extension sets; observers/listeners are removed on destruction.

Browser regression: `tests/e2e/specs/mobile/keyboard-caret.spec.ts` checks both
resize paths, continued CJK text insertion, focus retention and keyboard close.
These geometry simulations do not replace real Android IME acceptance.

## Zen line focus

`app/lib/editor/zen.ts` provides `typewriterPlugin` and `lineFocusPlugin`.
Typewriter scrolling centers the caret after selection/document changes and
cancels its pending animation frame on destruction. Line focus dims visible
logical lines other than the caret's current line. Its decorations are built
synchronously during updates; moving within the same logical line skips a
rebuild, while document or viewport changes rebuild the visible range.

## Large file handling — four tiers

Four modes, picked by file size and line count:

- **Normal** (< 1MB, ≤ 5000 lines): Full WYSIWYG + stats.
- **Tall doc** (< 1MB, > 5000 lines): No WYSIWYG decorations, flat heading
  sizes — prevents CM6 height-map drift that causes click-after-scroll jump
  bugs.
- **Large** (1-3.5MB): Stripped editable extensions, reduced stat frequency.
- **Huge** (≥ 3.5MB): Stripped read-only CodeMirror state.

**Why tall-doc mode exists**: CM6 estimates heights for off-screen lines.
WYSIWYG decorations (heading font-size changes, blockquote styling, etc.)
only apply within the viewport. The difference between estimated and actual
heights accumulates as the user scrolls, causing `posAtCoords` (click →
document position) to land on the wrong line. For documents > 5000 lines,
this drift becomes user-visible. The fix: disable all height-changing
decorations and use uniform heading font sizes via
`flatNovelistHighlightStyle` in `app/lib/editor/setup.ts`.

Huge-file scroll stabilizer: see `docs/design-docs/scroll-stabilizer-bug.md`
for the three-layer native guard that prevents catastrophic `scrollTop`
jumps after scrollbar-drag in 150k+ line files.

### Split large documents into editable files

`documentChunks` consumes the captured immutable CodeMirror `Text` lazily.
It prefers ATX H1 boundaries outside ordinary fenced blocks, then limits every
part to 512 KiB of UTF-8 text and 5000 logical lines. This also bounds a single
very long CJK paragraph and a long chapter despite existing H1 headings. No
surrogate pair is split; joining the parts reproduces the editor text exactly,
including its final newline state. New files use UTF-8 and the editor's line
endings; the source file is never rewritten. A hard size boundary may divide
Markdown syntax across files, so this is a text split rather than an AST export.

`services/document-split.ts` publishes complete parts using the existing native
`create_file_with_body` operation. Collisions receive unique names; the returned
paths and actual destination directory are authoritative. Publication stops
at the first error and reports the exact completed count, leaving those files
available. A retry creates another directory rather than removing or replacing
partial output. The editor snapshots the source and destination before async
work, disables duplicate activation, and reports success/partial failure in
the read-only banner instead of a blocking success alert. It refreshes only
the still-current project.

Source splitting has focused unit and browser coverage (including mobile
widths); simulated file metadata selects the read-only UI in browser fixtures.
Those fixtures are not a native large-file performance benchmark.

## CM6 block widget decorations (images)

Image rendering uses `Decoration.replace({block: true, widget})` via a
`StateField` in `app/lib/editor/wysiwyg.ts`. Key lessons learned:

- **Use single block replace, not widget+hide**: A single
  `Decoration.replace({block: true, widget}).range(line.from, line.to)`
  produces one height-map entry. The old approach (3 decorations: widget +
  line class + inline replace) created misaligned height-map entries causing
  `posAtCoords` click offsets proportional to image height.
- **Cursor-line toggle is allowed, but pointer events must be filtered**:
  The image widget collapses when the cursor enters its line (so the user
  can edit `![alt](url)` source — e.g. fix a broken path). Implemented via
  `cursorImageLineField`. The earlier rule "must NOT toggle on cursor
  position" was rooted in a real regression: toggling during a click
  (`select.pointer` events) shifts the height map between mousedown and
  mouseup, causing infinite cursor oscillation. The current implementation
  filters out `select.pointer` transactions, so the widget only collapses
  on keyboard nav / typing / focus events — never mid-click. Initial state
  is `null` so doc-open with cursor at pos 0 doesn't hide the first image.
- **Block decorations must be provided via StateField**: Only
  `StateField.provide(f => EditorView.decorations.from(f))` makes CM6
  account for block widget heights in its height map. `ViewPlugin`
  decorations don't.
- **No CSS vertical margin on block widgets**: CM6 cannot see CSS margin.
  Use `padding` inside the widget instead.
- **CSS `zoom` breaks CM6**: The app's zoom feature must use
  `transform: scale()` (which CM6 detects via `scaleX`/`scaleY`), NOT
  `document.documentElement.style.zoom` (which CM6 doesn't understand). CSS
  zoom causes `posAtCoords` to return wrong positions because
  `getBoundingClientRect` and internal height-map coordinates become
  inconsistent. See `app/lib/stores/ui.svelte.ts` `setZoom()`.
- **`requestMeasure()` after async image load**: When image loads
  asynchronously, call `view.requestMeasure()` followed by
  `view.dispatch({ effects: [] })` to force CM6 to re-measure block heights.
  `requestMeasure()` alone may skip height measurement if `contentDOMHeight`
  hasn't visibly changed.
- **No duplicate gutter markers**: With `Decoration.replace({block: true})`,
  CM6's line number gutter automatically generates a line number for the
  replaced range. Do NOT add a `lineNumberWidgetMarker` — it creates
  duplicate line numbers.
- **No `updateDOM` on `ImageWidget`**: CM6's widget cache hands a cached DOM
  to any widget of the same class whose `updateDOM` returns true. Image DOM
  (loaded data, caption, context-menu closure) is specific to src/alt/dir, so
  a different image must always get fresh DOM.
- **Document directory at state creation**: `createEditorExtensions` takes
  `imageDocumentDir`, which initialises `imageDocumentDirField`. Widgets with
  no directory yet render nothing (never a false "Image not found") and never
  dispatch from `toDOM`.
- **Async results land on tracked positions**: paste, drop and "Upload to
  host" await file writes and network uploads. The drop point and every
  inserted link's source span are tracked in `trackedRangesField`, mapped
  through every change, and settled by id; a link deleted meanwhile is left
  alone. Never carry a raw offset (or a running sum of inserted lengths)
  across an `await`. Upload-all (`app-commands.ts`) recomputes its matches on
  the live document after the uploads.
- **Menus at app zoom**: the image context menu and the slash menu are
  `position: fixed` inside the scaled root; client coordinates are divided by
  `rootScale()` (`root-scale.ts`) before being written to `left`/`top`.

Regression coverage: `tests/integration/editor/image-rendering.test.ts`
(widget DOM per image, document directory, multi-image drop with
auto-upload, typing during writes/uploads, context-menu upload and zoom).

## Inline math editing

`app/lib/editor/math.ts` renders `$...$` as inline replacement widgets only
while no selection interacts with the formula. Preserve these interaction
rules:

- A collapsed cursor at either `$` delimiter counts as inside the formula.
  This lets the first ArrowLeft/ArrowRight key reveal source before the next
  key moves through it.
- A non-empty selection reveals every formula it overlaps, not only the
  formula containing the selection head. A Shift+Arrow endpoint sitting on a
  delimiter also reveals that formula.
- Selection-only updates may skip decoration rebuilds only when neither the
  old nor new selection touches a cached math range. Comparing only cursor
  line numbers breaks same-line navigation between rendered formulas.
- `.cm-novelist-math-source` must not have horizontal padding. CodeMirror can
  split a mark decoration around nested delimiter marks and visual line wraps;
  padding on every split fragment creates gaps and selection artifacts.
- KaTeX loads lazily, so the first document shows `$…$` placeholders. Widget
  `eq` includes whether KaTeX was loaded, and the load dispatches
  `katexLoadedEffect` to every view with the math extension (all split
  panes), which rebuilds both the block field and the inline plugin.
- A KaTeX failure renders the formula via `textContent`, never `innerHTML`.

Runtime coverage lives in
`tests/integration/editor/wysiwyg-runtime.test.ts` and
`tests/integration/editor/math-runtime.test.ts`; WebKit keyboard and computed
style coverage lives in `tests/e2e/specs/editor.spec.ts`.

## Editable tables (Typora-style)

`app/lib/editor/table.ts`. GFM tables are **always** rendered as a styled
`<table>` widget (block `Decoration.replace` via `tableBlockDecoField`,
StateField — block decos must not come from a ViewPlugin). Unlike math/mermaid,
the cursor entering the table does **not** reveal raw markdown: cells are
`contenteditable` and edited in place. Hard-won details:

- **Cell editing is an isolated island.** Cells are `contenteditable=true`
  inside a `contenteditable=false` wrapper; `ignoreEvent()` returns `true` so
  CM6 doesn't process widget events. Keyboard/input events that originate in a
  cell are `stopPropagation()`-ed at the wrapper so CM6's keymap/input handling
  never fires. **`Mod+A` must be handled manually** (select the cell's
  contents): WebKit's native select-all otherwise targets the outer
  `.cm-content` editing host, selecting the whole document and stealing focus.
  **App shortcuts escape the island**: a Mod+key other than the cell's native
  editing keys (A/C/V/X/Z/Y) first commits pending cell text, then bubbles to
  the window handler (Cmd+S saves what was typed). That handler treats a cell
  (a `contenteditable` host other than `.cm-content`) as a non-editor input,
  so editor formatting commands never act on the main selection.
- **Commit timing.** Edits commit back to the markdown source on `focusout`
  that leaves the table (and on `Escape`), before app shortcuts, and
  immediately on any structural change — but focus/Escape commits happen
  **only after an `input` event in a cell**. Clicking into a hand-aligned
  table and out again must not reformat it, dirty the file or add an undo
  step. `commitFromDom` reads cell text via `cellDomToMarkdown`, keeps
  alignments from the current source, and dispatches one replace transaction.
  Blur commits run after DOM reconciliation; composition commits wait until
  the final native input following `compositionend` has settled. Enter, Tab,
  Escape and structural actions never consume IME candidate keys.
- **Safe table exit.** Escape commits and places the caret in real editable
  prose in one transaction, never at the replaced table boundary. Preserve
  a blank separator before that paragraph and before following content;
  terminal tables gain a separated paragraph so the next Chinese input
  cannot become another table row.
- **DOM owns editing state.** `tableOwners` retains the listener owner's
  composition, focus and menu state when `updateDOM` reuses the widget DOM.
  Only changed, non-focused/non-composing cell content is patched; unchanged
  cells can contain local edits that have not committed yet. A shape change
  rebuilds DOM; per-EditorView pending focus is mapped through transactions
  and restored in a microtask after reconciliation, without stealing newer
  focus from another surface.
- **Range is resolved fresh, never stored.** `currentTableRange` uses
  connected `view.posAtDOM(tableEl)` and the current block-decoration ranges,
  accepting either replacement edge after edits shift positions.
- **Serialization is compact** (`| a | b |`, no column realignment) for clean
  diffs; literal `|` in a cell is escaped to `\|`. Structural ops
  (`insertRow`/`deleteRow`/`insertColumn`/`deleteColumn`/`setAlignment`) are
  pure model transforms. Reserved, wrapping row/column controls sit above a
  horizontally scrollable table; focusing cells must not move surrounding
  prose. Block spacing uses padding, never unmeasured vertical margins.
  Controls use existing theme tokens, disabled deletion states, alignment
  pressed states and visible focus. Alt+F10 reaches controls; Shift+F10 opens
  the shared context menu, whose arrows and Escape retain keyboard access.
- **Table typography is independent of prose size.** Cells use
  `--novelist-table-font-size` (14px by default), a 1.5 line height and compact
  padding. Enlarging editor prose must not inflate every column. Application
  zoom still scales tables; wide content scrolls within the table, whose
  inline-size containment prevents expansion of CodeMirror's flex content.

Coverage: pure logic in `tests/unit/editor/table.test.ts` (parse, serialize,
DOM→markdown, model ops); commit rules and shortcut propagation in
`tests/integration/editor/table-runtime.test.ts`; browser interaction in
`table-edit.spec.ts` covers commit, composition ordering/DOM reuse, separated
CJK prose, repeated row and column edits, focus restoration, and
compact-window/zoom geometry.

## Slash command menu

Notion-style `/` block-insertion menu, implemented in
`app/lib/editor/slash-commands.ts`. Three extensions cooperate:

- `slashMenuField` (`StateField<SlashMenuState | null>`) — source of truth.
  Mutated only via the `showSlashMenu` `StateEffect`. Doc-change path
  re-maps `pos` and drops the field if the `/` is deleted or the preceding
  context is no longer line-start-only-whitespace. Every doc or selection
  change also drops it once the caret leaves the slash line (e.g. Enter on
  `/xyz` with no match), and with no matches ArrowUp/Down are not consumed.
- `slashTriggerHandler` (`EditorView.inputHandler`) — fast path. When text
  is `/` or full-width `／` (U+FF0F) and the prefix on the current line
  trims to empty, it dispatches a single transaction that inserts `/`,
  advances the cursor, and emits the `showSlashMenu` effect.
- `slashMenuPlugin` (`ViewPlugin`) — owns the widget DOM. Creates a
  `SlashMenuWidget` when the field becomes active; updates the filter query
  as the user types; destroys the widget on `destroy()` or when the field
  clears. Also contains the IME fallback: when a transaction changes the
  doc, no field is set, and the char before the cursor is `/` / `／` at
  line start, the plugin schedules (via `queueMicrotask`) a
  `showSlashMenu` dispatch.
- `slashKeyHandler` (`EditorView.domEventHandlers` wrapped in
  `Prec.highest`) — consumes ArrowUp/Down/Enter/Tab/Escape while the menu
  is open. **Precedence matters**: `defaultKeymap` binds arrows to
  `cursorLineUp/Down`, and without `Prec.highest` the keymap wins and the
  cursor moves instead of the menu selection. Regression test:
  `tests/integration/editor/slash-runtime.test.ts` "ArrowDown moves selection in
  menu without moving editor cursor".

### Widget positioning

**Must not be synchronous inside `update()`**, and direction is chosen
*before* the menu becomes visible:

- The plugin runs before CM6's measure/layout cycle, so
  `view.coordsAtPos(slashPos)` on a just-inserted character can return
  `null`. The original implementation called `destroy()` on null —
  resulting in the menu being created and immediately removed, with no
  visible response to the user.
- Fix: `SlashMenuWidget` appends with `visibility: hidden`, then calls
  `view.requestMeasure({read, write})` to resolve coords in the next read
  phase. If `coordsAtPos` is still null, we retry up to 5 rAF frames
  (covers WKWebView cases where the first measure races the inserted
  glyph). Fallback side `-1` (one char left of `/`) is tried to cover
  end-of-doc / EOL associativity.
- Flip direction in `applyPosition` (no post-hoc re-clamp): measure the
  hidden menu, then pick below-cursor if `spaceBelow ≥ menuH + gap`,
  otherwise above-cursor, otherwise whichever side has more room with a
  viewport clamp. All decisions made before `visibility: visible` is
  flipped so there's no one-frame flash at the wrong position.
  `updateQuery` re-runs positioning because filtering the item list
  changes `menuH`. Geometry is computed in scaled viewport coordinates and
  divided by `rootScale()` when written (app zoom is a root transform).

Trigger rule is intentionally restrictive — `/` only fires when everything
before it on the line is whitespace. If a looser (Notion-style mid-line)
trigger is needed, relax the `textBefore.trim() !== ''` guard in both
`slashTriggerHandler` and the `slashMenuPlugin` fallback.

i18n labels flow through `setSlashCommandI18n(Map<id, {label, description}>)`;
`Editor.svelte.onMount` populates the map from the current locale. Keys live
under `slash.*` in `app/lib/i18n/locales/*.ts`.

Icons are inline SVG strings (24×24 viewBox, `currentColor` stroke) defined
at the top of `slash-commands.ts` and rendered via `innerHTML` into
`.cm-slash-menu-icon`. CSS (`wysiwyg.css`) sizes the child `<svg>` to 20×20
and swaps the icon color to `--novelist-accent` on the selected row. No
emoji — keeps rendering consistent across locales and WebKit font fallbacks.

Tests: `tests/integration/editor/slash-runtime.test.ts` builds a real
`EditorView` to exercise the trigger, fallback, widget lifecycle
(hidden-until-positioned, no self-destroy on null coords), and keyboard close
behavior.

## Unified selection background

**Do not touch without reading this section end-to-end.** This subsystem
has been broken and repaired three times (2026-04-17, 2026-04-21a,
2026-04-21b) and each regression came from a plausible-looking edit that
missed one of the invariants below.

### Why we don't use CM6's default selection paint

CM6's built-in `drawSelection` computes the selection rectangles in
`rectanglesForRange` (in `@codemirror/view/dist/index.cjs`) using:

```
leftSide = contentRect.left + parseInt(firstLine.paddingLeft)
```

That adds only the **`.cm-line`** padding to the `.cm-content` rect's
left. Our theme puts horizontal padding on `.cm-content` (`3rem 1.5rem`),
**not** on `.cm-line` (which only has `0 0.25rem`). So `leftSide` lands
~24px to the left of where the actual text starts. First/last-line rects
use `coordsAtPos` (i.e. the real glyph position), so those align with
the text — middle-line "between" rects use `leftSide` and don't. The
result is a ~19px stair-step on the left edge of any multi-line
selection, most visible across heading lines because the height deltas
make the offset obvious. For that reason `.cm-selectionBackground` is
forced `transparent !important` in the theme; those rects must never
render. `selection-geometry.spec.ts` guards this invariant.

### The three-layer paint system

Selection backgrounds are painted from three coordinated places:

1. **`.cm-line.cm-novelist-selected-line`** (line decoration emitted by
   `app/lib/editor/selection-line.ts`) — covers **fully-covered logical
   lines**: middle lines of a multi-line selection, empty lines inside a
   range, and single-line selections whose extent equals the whole line.
   Paints `18%` accent across the entire `.cm-line` div, so empty lines
   and wrapped full lines are continuous rectangles.

2. **Native browser `::selection`** (theme rule in
   `app/lib/editor/setup.ts`) — covers **partial ranges**: the first /
   last line of a multi-line selection when the caret stops mid-line,
   and any single-line partial selection. Painted at `18%` accent too.
   This must be native `::selection` (not `Decoration.mark`) because
   browsers render `::selection` via the text engine, so on a logical
   line that wraps into several visual rows the continuation rows fill
   to the container's right edge — a wrap-aware behavior an inline-span
   background cannot reproduce (a `<span>` background ends at the last
   glyph of each wrapped fragment, producing a ragged per-word look).

3. **Suppression inside fully-selected lines** — `::selection` is
   forced `transparent` inside `.cm-line.cm-novelist-selected-line` to
   prevent layer 1 and layer 2 from stacking on characters of a fully
   selected line (which would tint glyphs ~33% while the rest of the
   line is still 18%, making "selected text" look brighter than the
   whitespace around it).

All three use the same 18% accent tint — so partial, full, and
mixed multi-line selections settle at one visually identical color.

### The CSS specificity trap

`drawSelection` installs an internal extension called
`hideNativeSelection` at **`Prec.highest`** that emits:

```
.cm-theme_<hash> .cm-line ::selection { background-color: transparent !important }
```

Specificity is `(0,2,1)` and `!important` is set. A naïve theme rule of
just `'::selection': { ... }` scopes to `.cm-theme_<hash> ::selection`
→ `(0,1,1)` and loses. Our rule **must** outrank it, so we write:

```
'.cm-content .cm-line ::selection, .cm-content .cm-line::selection': {
  backgroundColor: '… 18% …!important',
}
```

The extra `.cm-content` ancestor takes specificity to `(0,3,1)` and the
`!important` ties the tiebreak. The suppression rule for fully-selected
lines adds one more class (`.cm-novelist-selected-line`) for `(0,4,1)`,
so it beats our own "paint" rule.

**If you simplify the selector, CM6's `hideNativeSelection` will silently
reclaim `::selection` and partial selections will render invisible.**
Verify by opening the devtools Styles pane on a `.cm-line` inside a
selection: you should see our rule winning.

### Invariants — things that must stay true

| # | Invariant | Guard |
|---|-----------|-------|
| 1 | `.cm-selectionBackground` computes to a fully transparent color | `selection-geometry.spec.ts` → `native drawSelection backgrounds are suppressed` |
| 2 | Every `.cm-novelist-selected-line` element shares one left x-coordinate | `selection-geometry.spec.ts` → `all selected-line backgrounds share a single left x-coordinate` |
| 3 | Partial single-line selections produce a visible `::selection` paint (not transparent) | `selection-geometry.spec.ts` → `partial single-line selection paints a non-transparent ::selection` |
| 4 | Partial-and-full selections produce the same computed RGB background on selected pixels | `selection-geometry.spec.ts` → `partial and full-line selection tints match` |
| 5 | A multi-row wrapped partial selection fills each non-terminal visual row to the container's right edge | `selection-geometry.spec.ts` → `wrapped partial selection fills continuation rows` |
| 6 | `buildSelectionDecorations` emits line decorations **only** for fully-covered lines | `tests/unit/editor/selection-line.test.ts` |

### Where to change things

- **Decoration logic (what lines get a line deco):**
  `app/lib/editor/selection-line.ts` — pure builder
  `buildSelectionDecorations(doc, selection)` is unit-tested in
  `tests/unit/editor/selection-line.test.ts` with
  `[precision][regression]` tag.
- **Selection colors / CSS selectors / specificity:** the `novelistTheme`
  block in `app/lib/editor/setup.ts` around lines 295–335. All three
  paint layers and their specificity notes live there in one span so
  changes stay coordinated.
- **Visual / geometry assertions:**
  `tests/e2e/specs/selection-geometry.spec.ts` — runs against a real
  browser so CSS specificity wars are actually observable.

### Why not revert to `Decoration.mark` for partial lines?

We tried. An inline `<span>` wrapping the selected text with a
background works for unwrapped lines, but on any logical line that
wraps across visual rows the background box ends at each wrap's last
glyph instead of the container's right edge, so a long partial
selection looks like a stack of ragged per-word ribbons. CSS
`box-decoration-break: clone` and pseudo-element tricks don't fix this —
inline fragment backgrounds are fundamentally glyph-bound. Native
`::selection` is the only mechanism that paints the full continuation
row, so that's what we use.

## Inline marker caret boundaries

Inline markup markers (`**`, `*`, `~~`, `` ` ``, `==`) collapse with
`Decoration.replace({})` on inactive logical lines. `activeLineRanges` and
`touchesActiveLine` reveal source for every selected line, including whole
multiline constructs that intersect it. Selection changes settle decoration
visibility before typing; moving elsewhere on the same line must not defer a
width/wrap change to the next keystroke. Inactive markers still occupy no
visible gap.

### The bug that motivated `markerBoundarySnap`

Collapsing changes a line's **painted** width without changing its
**measured** width. A line reading `前面的文字**加粗**` is 11 columns of
document but paints 7 columns of glyphs while the cursor is elsewhere.
CodeMirror resolves coordinate-based caret placement — clicks and
vertical arrow moves — against the painted geometry, so:

- Clicking past the visible end of that line landed the caret at column
  9, the near edge of the collapsed `**`, not at column 11.
- A single Down-then-Up round trip moved the caret from column 11 to
  column 9 **without the user pressing anything horizontal**: the goal
  column was captured while the markers were revealed, then mapped back
  into the line after it had shrunk.

In both cases the markers then reappear (the caret is inside the node
again), so the caret visibly sits before two asterisks it never asked
for, and the next keystroke extends the bold run instead of following
it. That is the "cursor jumps when a line ends in bold" report.

### The fix

`markerBoundarySnap` (a `EditorState.transactionFilter` in `wysiwyg.ts`)
walks forward from the landing position over any run of marker nodes
that starts exactly there — consuming nested runs, so `***both***`
resolves past the whole construct — and moves the caret to the far edge.

It is **scoped deliberately**: only collapsed markers reached from a
different line or pointer selection are snapped. Already-visible markers,
nonempty selections and active composition remain untouched. ArrowLeft must
still edit source one character at a time.

### Invariants — things that must stay true

| # | Invariant | Guard |
|---|-----------|-------|
| 1 | Clicking past a line-ending marker run types *after* it, for bold / italic / code / strikethrough | `marker-boundary.spec.ts` → `clicking past a line-ending … run types after it` |
| 2 | A Down/Up round trip leaves the caret column unchanged on a line ending in markup | `marker-boundary.spec.ts` → `a Down/Up round trip leaves the caret at the end of a bold line` |
| 3 | ArrowLeft still steps character-by-character through markers revealed on the caret's own line | `marker-boundary.spec.ts` → `arrow keys still step through markers that are revealed on the caret line` |

### Where to change things

- **Which node names count as markers:** `INLINE_MARKER_NODES` in
  `app/lib/editor/wysiwyg.ts`. Adding a new collapsed marker type means
  adding it here too, or it inherits the original bug.
- **When the snap applies:** the `fromPointer` / line-number guard in
  `markerBoundarySnap`. Widening it to all selection changes breaks
  in-line horizontal navigation (invariant 3).

### IME and heading text-node continuity

`ime-guard.ts` owns one settle timer per EditorView, cancelling it when a new
composition begins or the extension/view is destroyed. A stale end event
must not release a newer composition or notify deferred file watchers.

During composition, WYSIWYG decorations map through document changes rather
than rebuilding against provisional syntax. Any mapped point replacement
that crosses a newline is removed, keeping every line editable and avoiding
CM6's cross-line ViewPlugin replacement error. Rebuild once composition
settles, including incremental-parser-only updates.

The required separator after `##` stays plain editable text while the line
is active, contiguous with the first composed character. Inactive headings
collapse only their required first separator; extra content whitespace is
preserved. Blockquote lines keep upright prose typography (`font-style: normal`),
reveal `QuoteMark` only on active/selected logical lines, render inactive nested
`>` markers as inner vertical quote bars without dropping text-node continuity
after `> `, keep multi-paragraph clipboard pastes inside the active blockquote
depth (`blockquotePasteSpec` / `blockquotePasteHandler` shared with context-menu
`paste()`), and exit/unnest empty quote lines on `Enter` while continuing
multi-paragraph quotes on `Shift+Enter`. Runtime regressions in `wysiwyg-runtime.test.ts` cover exact CJK
source/caret, text-node continuity, provisional markup, newline mapping and
overlapping/destroyed composition sessions. Browser `insertText` tests do not
by themselves prove an operating-system input method's candidate lifecycle.

## Block transforms and structural hierarchy

Block formatting is one command surface backed by
`app/lib/editor/block-transform.ts`. The 12 targets are **Paragraph**,
**Heading 1** through **Heading 6**, **Quote**, **Unordered List**,
**Ordered List**, **Task List**, and **Fenced Code**. Their stable command IDs
are registered once in `app/lib/app-commands.ts`; the command palette, editor
context menu, native menu bridge, and global shortcut router dispatch command
IDs through `commandRegistry.execute()` rather than maintaining parallel
handlers. Block commands without an assigned shortcut remain registry commands;
the routing architecture does not imply an undocumented shortcut.

Selected-`>` interception and structural Tab/Shift+Tab are installed in the
normal, tall-document, and editable large-file extension sets. Large-file mode
keeps its parser/WYSIWYG/slash-menu omissions, but includes the constant-time
IME guard and the local structural handlers; structural hierarchy remains
before generic `indentWithTab`. The optional slash-menu field lookup is closed
when that extension is absent. Huge read-only mode omits all editing handlers.
Saved editor states are root-reconfigured with the current tier extensions
before restoration, preserving history without carrying stale editing handlers
across normal/large/read-only boundaries.

The following table is the durable behavior contract. Test titles are quoted
exactly so changes can be audited against executable coverage.

| Area | Contract | Automated guards |
|---|---|---|
| Command surface | Every target has one stable `editor-block-*` registration. Palette and context-menu actions invoke the same transform and each command action executes the registry once. A transforming palette action has one document-changing dispatch; a context-menu action first makes a selection-only dispatch to restore its snapshot, then the transform dispatches once. No-op and IME-refused transforms do not dispatch a document change. | `tests/unit/app-commands.test.ts` - `registers every BlockTransformTarget under one stable command id exactly once`, `%s passes the active EditorView to target %s`; `tests/e2e/specs/command-palette.spec.ts` - `Convert to Task List matches the context command without duplicate dispatch @task23`, `Enter dispatches the selected Block Type command through the registry exactly once`; `tests/unit/composables/menu-events.test.ts` - `dispatches the payload command ID through commandRegistry.execute`; `tests/unit/composables/app-shortcuts.test.ts` - `Cmd+B dispatches the bold formatting command` |
| Logical-line selection | A cursor acts on its current logical line. A nonempty partial, reversed, CJK, or multi-range selection expands to every touched logical line, deduplicates overlaps, maps every anchor/head while preserving direction and `mainIndex`, and leaves untouching lines unchanged. | `tests/unit/editor/block-transform.test.ts` - `expands partial selections to touched full lines`, `maps CJK selection positions through inserted block prefixes`, `deduplicates touched lines across multiple ranges`, `maps all selection ranges and preserves mainIndex for multi-range edits`, `preserves reversed anchor/head direction while mapping selections` |
| Normalize or toggle | Mixed paragraph/heading/quote/list/task lines first lose prefixes recognized by the transform parser, then receive the requested target without content loss. Only when every selected nonblank line already matches the requested non-paragraph target does that target toggle the selection to paragraphs. Paragraph removes the recognized prefixes. Empty-document paragraph is a no-op. | `tests/unit/editor/block-transform.test.ts` - `toggles an all-target heading selection back to paragraphs`, `toggles an all-target %s selection back to paragraphs`, `normalizes mixed block types to the requested heading without content loss`, `converts any supported block target back to paragraph text`, `returns null for an empty document no-op cursor selection` |
| Indentation, markers, and blanks | Prefix recognition consumes zero or more leading quote markers, then at most one heading marker and one task, unordered, or ordered-list marker, in that order. Indentation attached to a recognized list/task marker is retained separately from the removable marker and checkbox: list-family conversions and all-target paragraph toggles preserve it. Other content whitespace and lines outside the touched set are not silently rewritten. Non-code transforms leave blank lines blank. Unordered-list normalization preserves existing `-`, `*`, or `+` markers. Ordered lists renumber from `1` per contiguous nonblank selected group. Task-list normalization preserves an existing checkbox state and a compatible `-` or `*` marker from task/UL input; unsupported `+` or markerless input deterministically receives `-`, and non-task input receives an unchecked box. This transform rule does not make `+` eligible for structural Tab hierarchy. | `tests/unit/editor/block-transform.test.ts` - `peels nested quote/list/task prefixes while preserving list indentation for paragraph`, `normalizes nested quote/list/task content to a task list without losing text`, `keeps blank lines unprefixed for non-code transforms`, `preserves existing unordered markers when normalizing mixed lines to unordered list`, `renumbers ordered lists deterministically per contiguous nonblank group`, `preserves existing task checkbox state when normalizing to task list`, `preserves supported markers, checkbox state, and indentation in mixed task-list normalization`, `uses the unchecked dash fallback for unsupported or markerless mixed task-list input`, `preserves supported task markers and indentation when converting tasks to unordered list`, `preserves indentation when an all-target %s selection toggles to paragraph`; `tests/integration/editor/block-transform-runtime.test.ts` - `preserves mixed task markers, check state, indentation, and partial CJK selection through one undo` |
| Fenced code | Fenced Code wraps each selected contiguous line group with a backtick fence longer than any run in its body. A selection inside one unindented backtick or tilde block recognized by the transform parser unwraps only that enclosing block; a closing fence is not an opener and plain text between adjacent blocks is not absorbed. | `tests/unit/editor/block-transform.test.ts` - `wraps selected lines in a safe fenced code block`, `toggles an existing fenced code block back to its body`, `unwraps a tilde fenced block with a longer compatible closing fence`, `does not treat a closing fence line as an opener`, `does not unwrap across plain text between fenced blocks`, `unwraps only the adjacent fenced block containing the selection` |
| Transaction, IME, and undo | A transform dispatches one CodeMirror transaction. Active IME composition returns `false` without changing document or selection; after composition settles, the command may run. One undo restores the exact source and selection, including multi-range direction and `mainIndex`. | `tests/integration/editor/block-transform-runtime.test.ts` - `dispatches one undoable transaction and restores source plus selection`, `unwraps code fences with one undo restoring all ranges and mainIndex`, `refuses to dispatch while IME composition is active, then runs after composition ends` |
| Selected `>` input | Exact `>` input is intercepted only when CodeMirror's input-handler `from/to` replacement range is nonempty. That provided range alone chooses touched whole lines; unrelated live selections are not transform targets. CodeMirror's canonical selection mapping preserves direction, `mainIndex`, range metadata, and endpoint association through the one transaction. Selected CJK text, focus, and one-step undo remain intact. Collapsed `>` typing and any other replacement text follow ordinary CodeMirror input. Active IME composition and an open slash menu bypass interception. | `tests/integration/editor/structural-hierarchy-runtime.test.ts` - `converts exact selected > replacement to quotes without deleting selected CJK text`, `uses the nonempty input replacement range instead of an unrelated current selection`, `does not intercept a collapsed input range because another selection is nonempty`, `transforms only the provided range while mapping every current selection range`, `keeps an unrelated forward selection outside an inserted quote at its endpoint`, `keeps an unrelated reversed selection outside an inserted quote at its endpoint`, `ignores ordinary replacement text and empty-selection > typing`, `lets CodeMirror apply ordinary replacement and collapsed > input`, `bypasses selected > conversion during IME composition`, `bypasses selected > conversion while the slash menu is open`, `wires selected > conversion in normal editor setup`, `wires selected > conversion in tall editor setup`, `wires selected > conversion in large editor setup`, `reconfigures saved state across editable and read-only structural mode boundaries`, `keeps structural input and hierarchy disabled in huge read-only setup`; `tests/e2e/specs/editor-context-menu.spec.ts` - `typing > over selected CJK text converts whole lines and preserves focus @task23` |
| Structural Tab / Shift+Tab | Before generic `indentWithTab`, Tab nests touched Quote lines by adding one quote level and nests `-`/`*` unordered and task lines by two spaces; Shift+Tab removes one level. A cursor affects its current line, and a selection acts only when every touched nonblank line is supported. Markers and checkbox state are preserved. Ordered lists, `+` lists, plain text, mixed structural/plain selections, and an open slash menu fall through to existing handling. Outdent at the hierarchy floor is a no-op with no transaction. | `tests/integration/editor/structural-hierarchy-runtime.test.ts` - `nests and unnests quote, unordered, and task lines while preserving markers and checkboxes`, `nests selected structural lines as one undoable transaction`, `uses current-line behavior for cursor Tab and has a deterministic Shift+Tab floor`, `falls through for ordered lists, plus-marker lists, ordinary text, and mixed selections`, `bypasses structural Tab while slash menu is open`, `bypasses structural Tab during IME composition and resumes after composition ends`, `maps multi-range selections through one structural transaction`, `keeps a forward hierarchy range outside the next line's inserted indent`, `keeps a reversed hierarchy range outside the next line's inserted indent`, `keeps structural hierarchy ahead of generic Tab in normal editor setup`, `keeps structural hierarchy ahead of generic Tab in tall editor setup`, `keeps structural hierarchy ahead of generic Tab in large editor setup`, `routes ordered, plus, and plain Tab through generic indent in normal editor setup`, `routes ordered, plus, and plain Tab through generic indent in tall editor setup`, `routes ordered, plus, and plain Tab through generic indent in large editor setup`, `keeps structural input and hierarchy disabled in huge read-only setup`; `tests/e2e/specs/editor-context-menu.spec.ts` - `Tab and Shift+Tab preserve list and task hierarchy selection and focus @task23` |
| Context-menu restoration | The context menu snapshots `{from, to}` when opened. Before a block command executes it restores that forward range, dispatches through the registry, then restores editor focus. Unit and mocked-browser tests model the live range collapsing after right-click. One undo restores the tested pre-command text and forward selection; anchor/head direction is not retained by the snapshot. | `tests/unit/composables/editor-context-menu.test.ts` - `restores the snapshot range before dispatching the registered command`; `tests/e2e/specs/editor-context-menu.spec.ts` - `Block Type > Quote restores a three-line CJK selection and remains one-step undoable @task23` |

Do not describe block commands as unconditional toggles: mixed selections
normalize to the requested target. Do not intercept ordered-list or ordinary
text Tab in the structural hierarchy extension; their behavior belongs to the
later generic CodeMirror keymaps.

Both selected-`>` and structural hierarchy implementations check active IME
and open-slash-menu state before dispatch. The regression matrix independently
covers all four combinations: selected `>` during IME and while slash-open,
plus structural Tab during IME and while slash-open.

## Delete Paragraph command

`editor-delete-paragraph` is registered only in `app/lib/app-commands.ts` and
calls `app/lib/editor/delete-paragraph.ts`. With a cursor, the command removes
the enclosing Markdown `Paragraph` syntax node; syntax-free editor tiers and
non-paragraph blocks fall back to the current logical line. A nonempty or
multi-range selection expands to every touched paragraph/line, merges overlaps,
and dispatches one undoable transaction. One adjacent separator is consumed so
the surrounding paragraph spacing remains stable. The command is a no-op for
empty/read-only documents and while IME composition is active, and it restores
editor focus after a successful command-palette action.

Pure range behavior is covered by
`tests/unit/editor/delete-paragraph.test.ts`; focus, one-step undo, transaction
count, and IME refusal/resume are covered by
`tests/integration/editor/delete-paragraph-runtime.test.ts`. Browser command
registration and CJK execution are covered in `command-palette.spec.ts`.

## Editor right-click menu

Right-clicking inside `.cm-content` shows a styled custom menu that matches
the app theme instead of the native WKWebView "Reload / Inspect Element"
menu. Lives in `app/lib/composables/editor-context-menu.svelte.ts`
(post-2026-04-20; previously inline in `App.svelte`) with aliases that let
App's markup stay byte-identical. Renders with the shared `.context-menu` /
`.context-menu-item` classes (promoted to `app/app.css` so the styling also
applies in zen mode, where `Sidebar.svelte` isn't mounted). The menu shows
Cut / Copy / Copy-as-Rich-Text / Copy-as-Plain-Text when a selection
exists, plus Paste / Select All in every state.

Two subtleties:

- **Snapshot the selection range at menu-open time.** WKWebView's
  right-click mousedown can collapse or move the CM selection before the
  user clicks a menu item, so the composable stores `{from, to}` captured
  in the `oncontextmenu` handler. Cut/Copy read from that snapshot;
  Copy-as-Rich/Plain go through `editorCtx.runCommand(id)`, which restores
  the snapshot selection before invoking the existing `copy-rich-text` /
  `copy-plain-text` command-palette handlers.
- **Other editable surfaces keep the native menu.** The window-level
  `oncontextmenu` only intercepts `.cm-content`; `input`, `textarea`, and
  other `contenteditable` widgets still get the OS text menu so
  spell-check / Look Up stay available. All non-editable chrome continues
  to have the native menu suppressed.
- **Submenu positioning uses unscaled layout coordinates.** App zoom is a
  `transform: scale(...)` on the root element. `getBoundingClientRect()`
  returns scaled viewport coordinates, while `position: fixed` offsets inside
  that transformed root are applied in pre-transform coordinates. The Block
  Type submenu divides trigger geometry, measured submenu size, and visual
  viewport bounds by the root scale before choosing right/left placement and
  clamping. Feeding scaled rectangles directly back into `left`/`top` makes
  the submenu drift away from its trigger at non-default zoom.

Regression coverage: `tests/e2e/specs/editor-context-menu.spec.ts`
(selection-state item visibility, Esc/outside-click dismissal, Select All
behavior, Cut actually mutating the doc, zoom-aware Block Type submenu
geometry, and non-editor chrome not opening the editor menu).

### Mobile (iOS / Android)

On mobile (`platform.isMobile`) App.svelte does not intercept `contextmenu`
at all: long-press selection handles and the system text callout (copy,
paste, look up, dictation) stay native, and the custom editor menu above is
never shown. Block types, rich/plain copy and the rest stay reachable
through the command palette and the touch format bar below. The image
widget menu still opens on Android long-press (Android fires
`contextmenu`; iOS does not); there it omits "Reveal in file manager"
(unsupported on mobile) and activates items on `pointerdown` so touch, pen
and mouse behave alike. Guarded by
`tests/integration/editor/image-rendering.test.ts`
(`never offers Reveal in file manager on mobile`).

### Touch format bar

`app/lib/components/FormatToolbar.svelte` renders in the touch shell
(mobile, or desktop windows narrower than 768px): on phones while the
editor has focus, on tablets whenever an editor is open. Every button runs
a registered command id through `commandRegistry.execute()` — undo/redo
(`editor-undo`, `editor-redo`, lazily loading `@codemirror/commands`),
heading, bold, italic, quote and list block transforms, `「」`
(`editor-cjk-quotes`), strikethrough, inline code and link — so the bar,
the palette and external-keyboard shortcuts share one handler. The bar
cancels `pointerdown`/`mousedown` so the editor keeps focus, caret and the
on-screen keyboard; if a WebView still moves focus, the handler restores it.
Block transforms keep their IME refusal; inline wraps dispatched while an
Android keyboard is mid-composition still need real-device verification.

## Editor formatting helpers

Pure functions of `EditorView` in `app/lib/editor/formatting.ts`:
`wrapSelection(view, before, after)`, `toggleWrap(view, marker)`,
`toggleLinePrefix(view, prefix)`. Used by the bold/italic/link/heading/
code/strikethrough keyboard shortcuts and palette commands. `toggleWrap`
handles three cases (marker inside selection → strip; marker just outside
selection → strip; otherwise wrap), with a special-case for single `*` to
avoid splitting `**bold**` runs. The new selection is always the old one
mapped through the built `ChangeSet` (`changes.mapPos`), never offset
arithmetic: a caret right after `**x**` or at column 0 of a heading must stay
on the same text. Only `#{1,6}` followed by a space/tab or line end is a
heading marker; `#hashtag`, `#话题#` and `#1` are content (same rule in
`block-transform.ts`).
