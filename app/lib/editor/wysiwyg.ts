import { ViewPlugin, Decoration, type DecorationSet, EditorView, type ViewUpdate, WidgetType } from '@codemirror/view';
import { syntaxTree } from '@codemirror/language';
import {
  EditorSelection,
  EditorState,
  type Extension,
  type Range,
  StateEffect,
  StateField,
} from '@codemirror/state';
import { invoke } from '@tauri-apps/api/core';
import { open as shellOpen } from '@tauri-apps/plugin-shell';
import { imeComposingField } from './ime-guard';
import { rootScale } from './root-scale';
import { longPress } from '$lib/actions/long-press';
import { clampPopup } from '$lib/actions/clamp-to-viewport';
import { fileManagerLabel } from '$lib/utils/platform-labels';
import { platform } from '$lib/stores/platform.svelte';
import { readLocalImageDataUri } from '$lib/services/image-host';
import { pathJoin } from '$lib/utils/path';

function uint8ToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

const _imageCache = new Map<string, { dataUri: string; ts: number }>();
const IMAGE_CACHE_MAX = 64;
const IMAGE_CACHE_TTL = 30_000; // 30s — re-fetch if image file was replaced

function cacheImage(path: string, dataUri: string) {
  if (_imageCache.size >= IMAGE_CACHE_MAX) {
    const first = _imageCache.keys().next().value!;
    _imageCache.delete(first);
  }
  _imageCache.set(path, { dataUri, ts: Date.now() });
}

function getCachedImage(path: string): string | undefined {
  const entry = _imageCache.get(path);
  if (!entry) return undefined;
  if (Date.now() - entry.ts > IMAGE_CACHE_TTL) {
    _imageCache.delete(path);
    return undefined;
  }
  return entry.dataUri;
}

/* ── Positions that outlive an await (file writes, uploads) ── */

interface TrackedRange { from: number; to: number }

const trackRangeEffect = StateEffect.define<{ id: number } & TrackedRange>();
const untrackRangeEffect = StateEffect.define<number>();

/**
 * Ranges that must follow the document across an async gap: the source span
 * of an image link awaiting its upload, or a drop point awaiting the image
 * file writes. Mapped through every change, so the result lands on the same
 * text even if the user typed above it meanwhile. A span whose text was
 * deleted is dropped (the result is discarded); a point (from === to) moves.
 */
const trackedRangesField = StateField.define<ReadonlyMap<number, TrackedRange>>({
  create: () => new Map(),
  update(value, tr) {
    let next: Map<number, TrackedRange> | null = null;
    if (tr.docChanged && value.size > 0) {
      next = new Map();
      for (const [id, { from, to }] of value) {
        const mappedFrom = tr.changes.mapPos(from, 1);
        const mappedTo = from === to ? mappedFrom : tr.changes.mapPos(to, -1);
        if (from === to || mappedFrom < mappedTo) next.set(id, { from: mappedFrom, to: mappedTo });
      }
    }
    for (const effect of tr.effects) {
      if (effect.is(trackRangeEffect)) {
        next ??= new Map(value);
        next.set(effect.value.id, { from: effect.value.from, to: effect.value.to });
      } else if (effect.is(untrackRangeEffect)) {
        next ??= new Map(value);
        next.delete(effect.value);
      }
    }
    return next ?? value;
  },
});

let trackedRangeSeq = 0;

/** Start tracking [from, to] (in the current document); returns its id. */
function trackRange(view: EditorView, from: number, to: number): number {
  const id = ++trackedRangeSeq;
  view.dispatch({ effects: trackRangeEffect.of({ id, from, to }) });
  return id;
}

function trackedRange(view: EditorView, id: number): TrackedRange | undefined {
  return view.state.field(trackedRangesField, false)?.get(id);
}

/**
 * Replace the tracked link source `id` with `url` wherever it is now and
 * stop tracking it. Without a `url` (upload skipped or failed), or when the
 * user deleted the link meanwhile, the document is left alone.
 */
function settleLinkSource(view: EditorView, id: number, url: string | null): void {
  const span = trackedRange(view, id);
  if (!span) return;
  const effects = untrackRangeEffect.of(id);
  view.dispatch(url === null ? { effects } : { changes: { from: span.from, to: span.to, insert: url }, effects });
}

/** Offsets of the URL in the first `![alt](src)` of `text` whose URL is `src`. */
function findImageSource(text: string, src: string): TrackedRange | null {
  const re = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m[2] !== src) continue;
    const from = m.index + 2 + m[1].length + 2; // past `![alt](`
    return { from, to: from + src.length };
  }
  return null;
}

/**
 * Insert `![alt](src)` links (each followed by `after`) at `pos` in one
 * transaction, tracking every link's source span. Returns the ids in order.
 */
function insertTrackedImageLinks(
  view: EditorView,
  pos: number,
  links: ReadonlyArray<{ alt: string; src: string }>,
  after: string,
  extraEffects: readonly StateEffect<unknown>[] = [],
): number[] {
  let text = '';
  const ids: number[] = [];
  const effects: StateEffect<unknown>[] = [...extraEffects];
  for (const { alt, src } of links) {
    const from = pos + text.length + 2 + alt.length + 2; // past `![alt](`
    const id = ++trackedRangeSeq;
    ids.push(id);
    effects.push(trackRangeEffect.of({ id, from, to: from + src.length }));
    text += `![${alt}](${src})${after}`;
  }
  view.dispatch({ changes: { from: pos, insert: text }, selection: { anchor: pos + text.length }, effects });
  return ids;
}

/**
 * Widget that renders an inline image preview below the markdown line.
 * Local images are loaded through the window's Rust-owned image capability.
 */
class ImageWidget extends WidgetType {
  constructor(private src: string, private alt: string, private documentDir: string) {
    super();
  }

  toDOM(view: EditorView): HTMLElement {
    const wrapper = document.createElement('div');
    wrapper.className = 'cm-novelist-image-widget';

    const img = document.createElement('img');
    img.alt = this.alt;

    // After image loads, tell CM6 to re-measure the height map so that
    // posAtCoords (click → position) accounts for the actual image height
    // instead of the static estimatedHeight.
    img.onload = () => {
      // Force CM6 to fully re-measure block heights after async image load.
      // requestMeasure() alone may skip measureVisibleLineHeights if it
      // doesn't detect a contentDOM height change. A zero-effect dispatch
      // forces a full update cycle that re-reads all block widget heights.
      view.requestMeasure();
      view.dispatch({ effects: [] });
    };
    img.onerror = () => {
      wrapper.innerHTML = '';
      const err = document.createElement('span');
      err.className = 'cm-novelist-image-error';
      err.textContent = `Image not found: ${this.src}`;
      wrapper.appendChild(err);
      view.requestMeasure();
      view.dispatch({ effects: [] });
    };

    if (this.src.startsWith('http://') || this.src.startsWith('https://') || this.src.startsWith('data:')) {
      img.src = this.src;
    } else if (this.documentDir) {
      // Without a document directory (only before the editor learns its
      // file) a relative path cannot be resolved yet; render nothing rather
      // than a false "Image not found". The widget is rebuilt once it is set.
      const cacheKey = `${this.documentDir}\0${this.src}`;
      const cached = getCachedImage(cacheKey);
      if (cached) {
        img.src = cached;
      } else {
        readLocalImageDataUri(this.src, { baseDir: this.documentDir }).then(dataUri => {
          cacheImage(cacheKey, dataUri);
          img.src = dataUri;
        }).catch(() => {
          img.dispatchEvent(new Event('error'));
        });
      }
    }

    wrapper.appendChild(img);

    if (this.alt) {
      const caption = document.createElement('div');
      caption.className = 'cm-novelist-image-alt';
      caption.textContent = this.alt;
      wrapper.appendChild(caption);
    }

    const imgSrc = this.src;
    const imgAlt = this.alt;
    const documentDir = this.documentDir;
    const isLocalImg = !imgSrc.startsWith('http://') && !imgSrc.startsWith('https://') && !imgSrc.startsWith('data:');

    const openMenu = (clientX: number, clientY: number) => {
      if (!wrapper.isConnected) return;
      document.querySelectorAll('.cm-image-context-menu').forEach(el => el.remove());
      const pos = view.posAtDOM(wrapper);
      const line = view.state.doc.lineAt(pos);
      new ImageContextMenu(view, imgSrc, imgAlt, line.from, line.to, clientX, clientY, isLocalImg, documentDir);
    };
    // iOS raises no `contextmenu` for a long-press; Android does, and
    // `longPress` claims (prevents) it so the menu opens once.
    longPress(wrapper, { onLongPress: (e) => openMenu(e.clientX, e.clientY) });
    wrapper.addEventListener('contextmenu', (e) => {
      if (e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      openMenu(e.clientX, e.clientY);
    });

    return wrapper;
  }

  // No `updateDOM`: the DOM (image data, caption, context-menu closure) is
  // specific to src/alt/dir, so a different widget always gets fresh DOM.
  eq(other: ImageWidget): boolean {
    return this.src === other.src && this.alt === other.alt && this.documentDir === other.documentDir;
  }

  get estimatedHeight(): number { return 200; }
  ignoreEvent(event: Event): boolean {
    return event.type === 'contextmenu';
  }
}

class ImageContextMenu {
  private dom: HTMLElement | null = null;
  private cleanup: (() => void) | null = null;

  constructor(
    private view: EditorView,
    private imgSrc: string,
    private imgAlt: string,
    private lineFrom: number,
    private lineTo: number,
    clientX: number,
    clientY: number,
    private isLocal: boolean,
    private documentDir: string,
  ) {
    this.dom = document.createElement('div');
    this.dom.className = 'cm-image-context-menu';

    const items: { label: string; action: () => void; danger?: boolean; separator?: boolean }[] = [
      {
        label: 'Copy Image Path',
        action: () => {
          navigator.clipboard.writeText(this.imgSrc).catch(console.error);
          this.destroy();
        },
      },
    ];

    if (this.isLocal && this.documentDir) {
      // Mobile has no file manager to reveal into (`reveal_in_file_manager`
      // is unsupported there); the rest of the menu stays available.
      if (!platform.isMobile) {
        items.push({
          label: fileManagerLabel(),
          action: () => {
            const fullPath = pathJoin(this.documentDir, this.imgSrc);
            invoke('reveal_in_file_manager', { path: fullPath }).catch(console.error);
            this.destroy();
          },
        });
      }
      items.push({
        label: 'Upload to host',
        action: () => {
          this.uploadAndReplace().catch((e: unknown) => {
            console.error('image upload failed', e);
            const msg = e instanceof Error ? e.message : String(e);
            window.dispatchEvent(new CustomEvent('image-host-toast', { detail: { kind: 'error', message: msg } }));
          });
          this.destroy();
        },
      });
    }

    if (this.imgSrc.startsWith('http://') || this.imgSrc.startsWith('https://')) {
      items.push({
        label: 'Open in Browser',
        action: () => {
          // Tauri WKWebView blocks `window.open`; route through the shell plugin.
          shellOpen(this.imgSrc).catch(e => console.error('[editor] shell.open failed:', e));
          this.destroy();
        },
      });
    }

    items.push(
      { label: '', action: () => {}, separator: true },
      {
        label: 'Edit Caption',
        action: () => {
          const lineText = this.view.state.doc.sliceString(this.lineFrom, this.lineTo);
          const altStart = lineText.indexOf('![');
          if (altStart >= 0) {
            const from = this.lineFrom + altStart + 2;
            const closeBracket = lineText.indexOf(']', altStart);
            const to = closeBracket >= 0 ? this.lineFrom + closeBracket : from;
            this.view.dispatch({ selection: { anchor: from, head: to } });
            this.view.focus();
          }
          this.destroy();
        },
      },
      {
        label: 'Delete Image',
        danger: true,
        action: () => {
          const line = this.view.state.doc.lineAt(this.lineFrom);
          const deleteTo = Math.min(line.to + 1, this.view.state.doc.length);
          this.view.dispatch({ changes: { from: line.from, to: deleteTo } });
          this.destroy();
        },
      },
    );

    for (const item of items) {
      if (item.separator) {
        const sep = document.createElement('div');
        sep.className = 'cm-image-context-menu-separator';
        this.dom.appendChild(sep);
        continue;
      }
      const el = document.createElement('div');
      el.className = 'cm-image-context-menu-item' + (item.danger ? ' cm-image-context-menu-item-danger' : '');
      el.textContent = item.label;
      // Cancelling the press keeps the editor focus and selection. Act on
      // `click`: WebKit grants clipboard access to a finished tap only.
      el.addEventListener('mousedown', (e) => e.preventDefault());
      el.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        item.action();
      });
      this.dom.appendChild(el);
    }

    // The menu is position: fixed inside the zoomed (scaled) root, so its
    // offsets are layout coordinates: divide the scaled client coordinates.
    const scale = rootScale();
    this.dom.style.left = `${clientX / scale}px`;
    this.dom.style.top = `${clientY / scale}px`;
    document.body.appendChild(this.dom);

    clampPopup(this.dom);

    // A new press, not `mousedown`: lifting the finger of the long-press that
    // opened the menu may still synthesize mouse events on the image.
    const onPressOutside = (e: PointerEvent) => {
      if (this.dom && !this.dom.contains(e.target as Node)) {
        this.destroy();
      }
    };
    const onEscape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') this.destroy();
    };
    setTimeout(() => {
      if (!this.dom) return;
      document.addEventListener('pointerdown', onPressOutside, true);
      document.addEventListener('keydown', onEscape);
    }, 0);
    this.cleanup = () => {
      document.removeEventListener('pointerdown', onPressOutside, true);
      document.removeEventListener('keydown', onEscape);
    };
  }

  destroy() {
    this.cleanup?.();
    this.cleanup = null;
    if (this.dom) { this.dom.remove(); this.dom = null; }
  }

  /**
   * Upload the local image referenced by `this.imgSrc` to the active
   * host and rewrite the Markdown link in place. The link source is tracked
   * through edits made during the upload. Caller catches errors.
   */
  private async uploadAndReplace(): Promise<void> {
    const view = this.view;
    const line = view.state.doc.lineAt(Math.min(this.lineFrom, view.state.doc.length));
    const src = findImageSource(line.text, this.imgSrc);
    if (!src) return;
    const linkId = trackRange(view, line.from + src.from, line.from + src.to);
    let url: string | null = null;
    try {
      const { uploadImage } = await import('$lib/services/image-host');
      ({ url } = await uploadImage(this.imgSrc, { baseDir: this.documentDir }));
    } finally {
      settleLinkSource(view, linkId, url);
    }
    window.dispatchEvent(
      new CustomEvent('image-host-toast', {
        detail: { kind: 'success', message: `Uploaded to ${url}` },
      }),
    );
  }
}

/**
 * Widget that renders a visual checkbox for task list items.
 * Clicking toggles between [ ] and [x] in the document.
 */
class CheckboxWidget extends WidgetType {
  constructor(private checked: boolean, private pos: number) {
    super();
  }

  toDOM(view: EditorView): HTMLElement {
    const span = document.createElement('span');
    span.className = 'cm-novelist-checkbox-widget' + (this.checked ? ' cm-novelist-checkbox-widget-checked' : '');
    span.setAttribute('aria-checked', String(this.checked));
    span.setAttribute('role', 'checkbox');

    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('width', '16');
    svg.setAttribute('height', '16');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('fill', 'none');

    if (this.checked) {
      // Filled checkbox with checkmark
      const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      rect.setAttribute('x', '1');
      rect.setAttribute('y', '1');
      rect.setAttribute('width', '14');
      rect.setAttribute('height', '14');
      rect.setAttribute('rx', '3');
      rect.setAttribute('fill', 'var(--novelist-accent, #4a9eff)');
      svg.appendChild(rect);

      const check = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      check.setAttribute('d', 'M4.5 8L7 10.5L11.5 5.5');
      check.setAttribute('stroke', '#fff');
      check.setAttribute('stroke-width', '1.8');
      check.setAttribute('stroke-linecap', 'round');
      check.setAttribute('stroke-linejoin', 'round');
      svg.appendChild(check);
    } else {
      // Empty checkbox
      const rect = document.createElementNS('http://www.w3.org/2000/svg', 'rect');
      rect.setAttribute('x', '1.5');
      rect.setAttribute('y', '1.5');
      rect.setAttribute('width', '13');
      rect.setAttribute('height', '13');
      rect.setAttribute('rx', '2.5');
      rect.setAttribute('stroke', 'var(--novelist-text-secondary, #888)');
      rect.setAttribute('stroke-width', '1.2');
      svg.appendChild(rect);
    }

    span.appendChild(svg);

    // Toggle on click
    span.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const newText = this.checked ? '[ ]' : '[x]';
      view.dispatch({
        changes: { from: this.pos, to: this.pos + 3, insert: newText },
      });
    });

    return span;
  }

  eq(other: CheckboxWidget): boolean {
    return this.checked === other.checked && this.pos === other.pos;
  }

  ignoreEvent(event: Event): boolean {
    // Allow mousedown to pass through for toggling
    return event.type !== 'mousedown';
  }
}

/**
 * Reveal source across every selected logical line before editing starts.
 * A multi-line construct stays revealed while any of its lines is active.
 * Selection ranges are already sorted, so their expanded line ends are too.
 */
function activeLineRanges(state: EditorState): { from: number; to: number }[] {
  return state.selection.ranges.map(range => ({
    from: state.doc.lineAt(range.from).from,
    to: state.doc.lineAt(range.to).to,
  }));
}

function touchesActiveLine(ranges: readonly { from: number; to: number }[], from: number, to: number): boolean {
  let lo = 0, hi = ranges.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (ranges[mid].to < from) lo = mid + 1; else hi = mid;
  }
  return lo < ranges.length && ranges[lo].from <= to;
}

/**
 * Heading level name to CSS class mapping.
 */
const headingClasses: Record<string, string> = {
  ATXHeading1: 'cm-novelist-h1',
  ATXHeading2: 'cm-novelist-h2',
  ATXHeading3: 'cm-novelist-h3',
  ATXHeading4: 'cm-novelist-h4',
  ATXHeading5: 'cm-novelist-h5',
  ATXHeading6: 'cm-novelist-h6',
};

/**
 * Walk the visible syntax tree and build WYSIWYG decorations.
 */
/** Project directory for resolving relative image paths. Set by Editor.svelte. */
let _projectDir = '';
export function setWysiwygProjectDir(dir: string) { _projectDir = dir; }

export const imageDocumentDirEffect = StateEffect.define<string>();

export const imageDocumentDirField = StateField.define<string>({
  create: () => '',
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (effect.is(imageDocumentDirEffect)) return effect.value;
    }
    return value;
  },
});

export function setWysiwygImageDocumentDir(view: EditorView, dir: string) {
  if (view.state.field(imageDocumentDirField, false) === dir) return;
  view.dispatch({ effects: imageDocumentDirEffect.of(dir) });
}

/**
 * Initial document directory, set when the state is created so the first
 * image render can resolve relative paths (no dispatch during construction).
 */
export function wysiwygImageDocumentDir(dir: string): Extension {
  return imageDocumentDirField.init(() => dir);
}

/** Whether to render inline image previews. Set by Editor.svelte based on settings + project type. */
let _renderImages = true;
export function setWysiwygRenderImages(enabled: boolean) { _renderImages = enabled; }

/**
 * Build block-level image decorations from the full document syntax tree.
 * Provided via a StateField (direct DecorationSet) so CM6 accounts for
 * block widget heights in its height map — fixing click-position errors.
 *
 * Uses a single Decoration.replace({block: true, widget}) to replace the
 * entire image line (line.from..line.to) with the rendered image widget.
 * This produces one block entry in CM6's height map whose height equals
 * the rendered widget, so posAtCoords maps click coordinates correctly.
 *
 * Full-document scan is acceptable: WYSIWYG is only enabled for docs
 * < 5000 lines, and Image nodes are rare (typically 0-20 per doc).
 */
/**
 * Tracks the line number containing the cursor when that line has an Image
 * node — used to suppress block-image rendering so the user can edit the
 * markdown `![alt](url)` source (e.g. fix a broken path).
 *
 * Pointer-driven transactions (`select.pointer`) are filtered out so the
 * height map doesn't shift between mousedown and mouseup; the next
 * non-pointer transaction (keyboard nav, typing, focus) flips the state.
 */
export function computeCursorImageLine(state: EditorState): number | null {
  if (state.selection.ranges.length === 0) return null;
  const head = state.selection.main.head;
  const line = state.doc.lineAt(head);
  let found = false;
  syntaxTree(state).iterate({
    from: line.from,
    to: line.to,
    enter(node) {
      if (node.name === 'Image') { found = true; return false; }
    },
  });
  return found ? line.number : null;
}

export const cursorImageLineField = StateField.define<number | null>({
  // Initial state: render all images. The user has to explicitly move the
  // cursor onto an image line (via keyboard) for the widget to collapse —
  // avoids hiding the first image on doc-open when cursor defaults to pos 0.
  create() { return null; },
  update(value, tr) {
    if (tr.isUserEvent('select.pointer')) return value;
    if (tr.docChanged || tr.selection || syntaxTree(tr.state) !== syntaxTree(tr.startState)) {
      return computeCursorImageLine(tr.state);
    }
    return value;
  },
});

/** Subtrees that never contain an Image node; the full-document scan skips them. */
const NO_IMAGE_SUBTREES: Record<string, true> = {
  FencedCode: true, CodeBlock: true, InlineCode: true, HTMLBlock: true, CommentBlock: true,
  FrontMatter: true, DisplayMath: true, InlineMath: true, URL: true,
};

function buildImageBlockDecos(state: EditorState): DecorationSet {
  if (!_renderImages) return Decoration.none;
  const decos: Range<Decoration>[] = [];
  const imageDocumentDir = state.field(imageDocumentDirField, false) ?? '';
  const skipLine = state.field(cursorImageLineField, false);

  syntaxTree(state).iterate({
    enter(node) {
      if (node.name !== 'Image') return !NO_IMAGE_SUBTREES[node.name];

      const line = state.doc.lineAt(node.from);
      if (skipLine != null && line.number === skipLine) return false;

      let imgUrl = '';
      let imgAlt = '';
      const imgCursor = node.node.cursor();
      if (imgCursor.firstChild()) {
        do {
          if (imgCursor.name === 'URL') {
            imgUrl = state.doc.sliceString(imgCursor.from, imgCursor.to);
          }
        } while (imgCursor.nextSibling());
      }
      const fullText = state.doc.sliceString(node.from, node.to);
      const closeBracketIdx = fullText.indexOf(']');
      if (closeBracketIdx > 0) {
        imgAlt = fullText.slice(2, closeBracketIdx);
      }

      if (imgUrl) {
        decos.push(Decoration.replace({
            widget: new ImageWidget(imgUrl, imgAlt, imageDocumentDir),
          block: true,
        }).range(line.from, line.to));
      }
      return false;
    }
  });

  return Decoration.set(decos, true);
}

const imageBlockDecoField = StateField.define<DecorationSet>({
  create(state) { return buildImageBlockDecos(state); },
  update(value, tr) {
    if (tr.effects.some((effect) => effect.is(imageDocumentDirEffect))) {
      return buildImageBlockDecos(tr.state);
    }
    if (tr.docChanged) return buildImageBlockDecos(tr.state);
    if (tr.state.field(imeComposingField, false)) return value;
    // Rebuild when the incremental parser finishes.
    if (syntaxTree(tr.state) !== syntaxTree(tr.startState)) {
      return buildImageBlockDecos(tr.state);
    }
    // Rebuild when the cursor enters/leaves an image line. Pointer events
    // are filtered upstream in cursorImageLineField to avoid mousedown/
    // mouseup height-map shift.
    if (tr.state.field(cursorImageLineField) !== tr.startState.field(cursorImageLineField)) {
      return buildImageBlockDecos(tr.state);
    }
    return value;
  },
  provide: f => EditorView.decorations.from(f),
});

/**
 * Clamp a replace-decoration range to a single line.
 *
 * CM6 rejects `Decoration.replace` from a ViewPlugin when `to` extends past
 * the end of the line containing `from` ("Decorations that replace line
 * breaks may not be specified via plugins"). This helper guarantees the
 * invariant for every ViewPlugin-scoped replace in this file.
 *
 * Returns null when the clamped range is empty (caller should skip).
 */
function clampReplaceRange(
  state: EditorState,
  from: number,
  to: number,
): { from: number; to: number } | null {
  const lineEnd = state.doc.lineAt(from).to;
  const clamped = Math.min(to, lineEnd);
  if (clamped <= from) return null;
  return { from, to: clamped };
}

/** One line decoration per line touching [from, to]; callers pass the visible part of a block. */
function addLineDecos(state: EditorState, deco: Decoration, from: number, to: number, decos: Range<Decoration>[]) {
  for (let pos = from; pos <= to;) {
    const line = state.doc.lineAt(pos);
    decos.push(deco.range(line.from));
    pos = line.to + 1;
  }
}

function buildDecorations(view: EditorView): DecorationSet {
  const { state } = view;
  const decos: Range<Decoration>[] = [];
  const blockquoteLines = new Set<number>();
  const activeLines = activeLineRanges(state);

  for (const { from, to } of view.visibleRanges) {
    syntaxTree(state).iterate({
      from,
      to,
      enter(node) {
        const cursorInside = touchesActiveLine(activeLines, node.from, node.to);
        const markerClass = cursorInside ? 'cm-novelist-marker-visible' : 'cm-novelist-hidden';

        // --- ATX Headings ---
        // NOTE: Heading font-sizes are applied via syntaxHighlighting (setup.ts),
        // NOT via mark decorations here. This is critical: mark decorations only
        // cover visible ranges, so heading lines outside the viewport would lose
        // their font-size → CM6's cached line heights become stale → click-after-
        // scroll lands on the wrong line.  syntaxHighlighting is driven by the
        // incremental parser and applies consistently regardless of viewport.
        //
        // This block only handles marker hiding (# symbols + trailing space).
        if (node.name in headingClasses) {
          const headingNode = node.node;

          // HeaderMark also includes an optional closing hash run. Only the
          // opening mark owns the required separator before heading content.
          let openingMarkerEnd = node.from;
          const cursor = headingNode.cursor();
          if (cursor.firstChild()) {
            do {
              if (cursor.name === 'HeaderMark') {
                if (cursor.from < cursor.to) {
                  if (cursorInside) {
                    // Cursor on heading line: show markers with reduced opacity
                    decos.push(
                      Decoration.mark({ class: 'cm-novelist-marker-visible' }).range(cursor.from, cursor.to)
                    );
                  } else {
                    // Cursor elsewhere: collapse markers to zero width (Typora-style)
                    const r = clampReplaceRange(state, cursor.from, cursor.to);
                    if (r) decos.push(Decoration.replace({}).range(r.from, r.to));
                  }
                }
                if (cursor.from === node.from) openingMarkerEnd = cursor.to;
              }
            } while (cursor.nextSibling());
          }

          // Leave the active separator in the same text node as new content.
          // Marking it separately splits the first IME character off from its
          // native composition node. Extra spaces belong to the user's text.
          const lineEndPos = state.doc.lineAt(node.from).to;
          if (!cursorInside && openingMarkerEnd < lineEndPos) {
            const separator = state.doc.sliceString(openingMarkerEnd, openingMarkerEnd + 1);
            if (separator === ' ' || separator === '\t') {
              decos.push(Decoration.replace({}).range(openingMarkerEnd, openingMarkerEnd + 1));
            }
          }

          return false; // Don't descend further
        }

        // --- StrongEmphasis (bold) ---
        if (node.name === 'StrongEmphasis') {
          handleInlineMarkup(node.node, state, decos, markerClass, 'cm-novelist-bold', 'EmphasisMark');
          return false;
        }

        // --- Emphasis (italic) ---
        if (node.name === 'Emphasis') {
          handleInlineMarkup(node.node, state, decos, markerClass, 'cm-novelist-italic', 'EmphasisMark');
          return false;
        }

        // --- Strikethrough ---
        if (node.name === 'Strikethrough') {
          handleInlineMarkup(node.node, state, decos, markerClass, 'cm-novelist-strikethrough', 'StrikethroughMark');
          return false;
        }

        // --- InlineCode ---
        if (node.name === 'InlineCode') {
          handleInlineMarkup(node.node, state, decos, markerClass, 'cm-novelist-inline-code', 'CodeMark');
          return false;
        }

        // --- Link ---
        if (node.name === 'Link') {
          const linkNode = node.node;
          const cursor = linkNode.cursor();
          let linkTextFrom = -1;
          let linkTextTo = -1;
          let linkMarkCount = 0;

          if (cursor.firstChild()) {
            do {
              if (cursor.name === 'LinkMark') {
                if (cursor.from < cursor.to) {
                  if (cursorInside) {
                    // Cursor on link line: dim the marker with opacity so the
                    // user can still see/edit the syntax.
                    decos.push(
                      Decoration.mark({ class: 'cm-novelist-marker-visible' }).range(cursor.from, cursor.to)
                    );
                  } else {
                    // Cursor elsewhere: fully remove the bracket/paren from
                    // layout (otherwise `visibility: hidden` leaves a 1-char
                    // gap per `[`, `]`, `(`, `)` — 4 chars total per link).
                    const r = clampReplaceRange(state, cursor.from, cursor.to);
                    if (r) decos.push(Decoration.replace({}).range(r.from, r.to));
                  }
                }
                // First LinkMark is "[", second is "]" — use count instead of sliceString
                linkMarkCount++;
                if (linkMarkCount === 1) {
                  linkTextFrom = cursor.to;
                } else if (linkMarkCount === 2) {
                  linkTextTo = cursor.from;
                }
              } else if (cursor.name === 'URL') {
                if (cursor.from < cursor.to) {
                  if (cursorInside) {
                    decos.push(
                      Decoration.mark({ class: 'cm-novelist-marker-visible' }).range(cursor.from, cursor.to)
                    );
                  } else {
                    // URL is long — must truly remove from layout. Markdown
                    // inline links don't cross newlines; clamp is defensive.
                    const r = clampReplaceRange(state, cursor.from, cursor.to);
                    if (r) decos.push(Decoration.replace({}).range(r.from, r.to));
                  }
                }
              }
            } while (cursor.nextSibling());
          }

          // Style the link text
          if (linkTextFrom >= 0 && linkTextTo > linkTextFrom) {
            decos.push(
              Decoration.mark({ class: 'cm-novelist-link-text' }).range(linkTextFrom, linkTextTo)
            );
          }

          return false;
        }

        // --- Blockquote ---
        if (node.name === 'Blockquote') {
          // Line decorations only for the visible part of a long quote,
          // deduplicated across nested blockquotes.
          const visFrom = Math.max(node.from, from);
          const visTo = Math.min(node.to, to);
          for (let pos = visFrom; pos <= visTo;) {
            const line = state.doc.lineAt(pos);
            if (!blockquoteLines.has(line.number)) {
              blockquoteLines.add(line.number);
              decos.push(Decoration.line({ class: 'cm-novelist-blockquote-line' }).range(line.from));
            }
            pos = line.to + 1;
          }

          // Descend into children so QuoteMark at any nesting depth, lists,
          // headings, and inline formatting inside blockquotes are handled.
          return;
        }

        if (node.name === 'QuoteMark') {
          if (node.from < node.to) {
            if (cursorInside) {
              decos.push(
                Decoration.mark({ class: 'cm-novelist-marker-visible' }).range(node.from, node.to),
              );
            } else {
              const line = state.doc.lineAt(node.from);
              const isNested = state.doc.sliceString(line.from, node.from).includes('>');
              decos.push(
                Decoration.mark({
                  class: isNested ? 'cm-novelist-quote-nested' : 'cm-novelist-hidden',
                }).range(node.from, node.to),
              );
            }
          }
          return false;
        }

        // --- FencedCode ---
        if (node.name === 'FencedCode') {
          const fcNode = node.node;
          const fenceMarkerClass = markerClass;

          // Line decorations only for the visible part of a long code block
          addLineDecos(state, Decoration.line({ class: 'cm-novelist-codeblock-line' }),
            Math.max(node.from, from), Math.min(node.to, to), decos);

          // Hide the fence markers (``` lines) and CodeInfo
          const cursor = fcNode.cursor();
          if (cursor.firstChild()) {
            do {
              if (cursor.name === 'CodeMark' || cursor.name === 'CodeInfo') {
                if (cursor.from < cursor.to) {
                  decos.push(
                    Decoration.mark({ class: fenceMarkerClass }).range(cursor.from, cursor.to)
                  );
                }
              }
            } while (cursor.nextSibling());
          }

          return false;
        }

        // --- HorizontalRule ---
        if (node.name === 'HorizontalRule') {
          const line = state.doc.lineAt(node.from);
          decos.push(
            Decoration.line({ class: 'cm-novelist-hr-widget' }).range(line.from)
          );
          // Hide the actual markers (---, ***, ___) when cursor is outside
          if (!cursorInside && node.from < node.to) {
            decos.push(
              Decoration.mark({ class: 'cm-novelist-hidden' }).range(node.from, node.to)
            );
          } else if (cursorInside && node.from < node.to) {
            decos.push(
              Decoration.mark({ class: 'cm-novelist-marker-visible' }).range(node.from, node.to)
            );
          }
          return false;
        }

        // --- TaskMarker (checkbox in list items) ---
        if (node.name === 'TaskMarker') {
          if (node.from < node.to) {
            const text = state.doc.sliceString(node.from, node.to);
            const isChecked = text.includes('x') || text.includes('X');

            if (!cursorInside) {
              // Hide the ListMark ("- ") before the checkbox
              const listItem = node.node.parent;
              if (listItem) {
                const listMark = listItem.getChild('ListMark');
                if (listMark && listMark.from < listMark.to) {
                  const lm = clampReplaceRange(state, listMark.from, listMark.to);
                  if (lm) decos.push(Decoration.replace({}).range(lm.from, lm.to));
                  // Also hide whitespace between ListMark and TaskMarker
                  if (listMark.to < node.from) {
                    const gap = clampReplaceRange(state, listMark.to, node.from);
                    if (gap) decos.push(Decoration.replace({}).range(gap.from, gap.to));
                  }
                }
              }

              // Replace [ ]/[x] with a visual checkbox widget
              const cb = clampReplaceRange(state, node.from, node.to);
              if (cb) {
                decos.push(
                  Decoration.replace({
                    widget: new CheckboxWidget(isChecked, node.from),
                  }).range(cb.from, cb.to)
                );
              }

              // Apply strikethrough to the content after the checkbox for checked items
              if (isChecked && node.to < (node.node.parent?.to ?? node.to)) {
                const contentStart = node.to;
                const contentEnd = node.node.parent?.to ?? node.to;
                // Only apply on the first line of the list item
                const line = state.doc.lineAt(node.from);
                const lineContentEnd = Math.min(contentEnd, line.to);
                if (contentStart < lineContentEnd) {
                  decos.push(
                    Decoration.mark({ class: 'cm-novelist-task-checked' }).range(contentStart, lineContentEnd)
                  );
                }
              }
            } else {
              // Cursor on the line — show raw syntax with reduced opacity
              decos.push(
                Decoration.mark({ class: 'cm-novelist-marker-visible' }).range(node.from, node.to)
              );
            }
          }
          return false;
        }

        // --- Image ![alt](url) ---
        if (node.name === 'Image') {
          if (!_renderImages) {
            const fullText = state.doc.sliceString(node.from, node.to);
            const closeBracketIdx = fullText.indexOf(']');
            if (closeBracketIdx > 0) {
              const bangBracket = node.from;
              const altStart = node.from + 2;
              const altEnd = node.from + closeBracketIdx;
              if (bangBracket < altStart) {
                decos.push(Decoration.mark({ class: 'cm-novelist-hidden' }).range(bangBracket, altStart));
              }
              if (altStart < altEnd) {
                decos.push(Decoration.mark({ class: 'cm-novelist-image-inline' }).range(altStart, altEnd));
              }
              if (altEnd < node.to) {
                decos.push(Decoration.mark({ class: 'cm-novelist-hidden' }).range(altEnd, node.to));
              }
            }
          }
          return false;
        }

        // --- Table (GFM) — handled by table.ts plugin (rendered widget) ---
        if (node.name === 'Table') {
          return false; // Skip — table.ts handles all table decorations
        }

        // --- ==Highlight== ---
        if (node.name === 'Highlight') {
          handleInlineMarkup(node.node, state, decos, markerClass, 'cm-novelist-highlight', 'HighlightMark');
          return false;
        }

        // --- Footnote reference [^id] ---
        if (node.name === 'FootnoteReference') {
          if (node.from < node.to) {
            // Style the whole reference as superscript
            decos.push(
              Decoration.mark({ class: 'cm-novelist-footnote-ref' }).range(node.from, node.to)
            );
            // Hide the brackets and caret when cursor is not on the line
            const fnNode = node.node;
            const cursor = fnNode.cursor();
            if (cursor.firstChild()) {
              do {
                if (cursor.name === 'FootnoteMark') {
                  if (cursor.from < cursor.to) {
                    decos.push(
                      Decoration.mark({ class: markerClass }).range(cursor.from, cursor.to)
                    );
                  }
                }
              } while (cursor.nextSibling());
            }
          }
          return false;
        }

        // --- Footnote definition [^id]: text ---
        if (node.name === 'FootnoteDefinition') {
          addLineDecos(state, Decoration.line({ class: 'cm-novelist-footnote-def' }),
            Math.max(node.from, from), Math.min(node.to, to), decos);
          return false;
        }

        // --- YAML Front-matter ---
        if (node.name === 'FrontMatter') {
          addLineDecos(state, Decoration.line({ class: 'cm-novelist-frontmatter' }),
            Math.max(node.from, from), Math.min(node.to, to), decos);
          return false;
        }
      },
    });
  }

  return Decoration.set(decos, true);
}

/**
 * Helper for inline markup nodes (bold, italic, strikethrough, inline code).
 * Finds marker children, hides/reveals them, and applies content styling.
 *
 * When no selected line touches the node (`markerClass === 'cm-novelist-hidden'`)
 * we use `Decoration.replace({})` to fully collapse the `**` / `*` / `~~` /
 * `` ` `` markers. `visibility: hidden` would leave a per-marker horizontal
 * gap (e.g. `**姓名**` rendered as "  姓名  "), which users perceive as an
 * unwanted space. Headings/links already collapse their markers the same way.
 */
function handleInlineMarkup(
  syntaxNode: ReturnType<typeof syntaxTree>['topNode'],
  state: EditorState,
  decos: Range<Decoration>[],
  markerClass: string,
  contentClass: string,
  markerNodeName: string,
) {
  const cursor = syntaxNode.cursor();
  const collapse = markerClass === 'cm-novelist-hidden';

  if (cursor.firstChild()) {
    do {
      if (cursor.name === markerNodeName) {
        if (cursor.from < cursor.to) {
          if (collapse) {
            const r = clampReplaceRange(state, cursor.from, cursor.to);
            if (r) decos.push(Decoration.replace({}).range(r.from, r.to));
          } else {
            decos.push(
              Decoration.mark({ class: markerClass }).range(cursor.from, cursor.to)
            );
          }
        }
      }
    } while (cursor.nextSibling());
  }

  // Apply content style to the range between (or around) markers
  // For most inline markup, the content is the full node range
  if (syntaxNode.from < syntaxNode.to) {
    decos.push(
      Decoration.mark({ class: contentClass }).range(syntaxNode.from, syntaxNode.to)
    );
  }
}

/**
 * The WYSIWYG ViewPlugin. Rebuilds decorations on doc change, selection
 * change, or viewport change. Skips rebuilds during IME composition,
 * then forces a rebuild once composition ends.
 *
 * All rebuilds are synchronous — deferring to rAF causes CM6 to settle
 * scroll/layout before decoration changes take effect, leading to visible
 * jumps when heading font-sizes or hidden markers change line heights.
 */
class WysiwygPluginClass {
  decorations: DecorationSet;

  constructor(view: EditorView) {
    this.decorations = buildDecorations(view);
  }

  update(update: ViewUpdate) {
    const wasComposing = update.startState.field(imeComposingField, false);
    const isComposing = update.state.field(imeComposingField, false);

    if (isComposing) {
      if (update.docChanged) {
        // Preserve the native composition text node instead of rebuilding
        // marks against every provisional parse. Mapping alone is unsafe:
        // inserting a newline into a hidden URL/marker can make a replacement
        // cross a line break, which CM6 forbids for ViewPlugin decorations.
        // Reveal just those invalid replacements until composition settles.
        this.decorations = this.decorations.map(update.changes).update({
          filter: (from, to, value) => !value.point || to <= update.state.doc.lineAt(from).to,
        });
      }
      return;
    }

    // Selection changes must settle source visibility before the next input,
    // including range selections and moves within one logical line. Tree-only
    // updates also matter when the incremental parser finishes in the background.
    if (update.docChanged || update.selectionSet || update.viewportChanged || wasComposing ||
        syntaxTree(update.state) !== syntaxTree(update.startState)) {
      this.decorations = buildDecorations(update.view);
    }
  }
}

/**
 * Names of the inline syntax markers collapsed on inactive lines:
 * `**`, `*`, `~~`, `` ` ``, `==`.
 */
const INLINE_MARKER_NODES = new Set([
  'EmphasisMark',
  'CodeMark',
  'StrikethroughMark',
  'HighlightMark',
]);

/**
 * Walk forward over a run of inline markers starting exactly at `pos`,
 * returning the far edge of the run (or `pos` when there is none). Nested
 * markup (`***both***` parses as two adjacent `EmphasisMark`s) is consumed as
 * one run so the caret ends up outside the whole construct.
 */
function endOfMarkerRun(state: EditorState, pos: number): number {
  const lineEnd = state.doc.lineAt(pos).to;
  let at = pos;
  for (;;) {
    if (at >= lineEnd) return at;
    const node = syntaxTree(state).resolveInner(at, 1);
    if (!INLINE_MARKER_NODES.has(node.name) || node.from !== at || node.to <= at) return at;
    at = Math.min(node.to, lineEnd);
  }
}

/**
 * Keep the caret out of collapsed marker runs when it arrives by coordinates.
 *
 * Markers render at zero width on inactive lines, so a line ending in
 * `**加粗**` measures 11 columns but *paints* 7. CodeMirror maps a
 * vertical move or a click through the painted geometry, so aiming at the end
 * of that line lands the caret at column 9 — the near edge of the collapsed
 * `**`. The markers then reappear (the cursor is inside the node again) and
 * the caret is suddenly sitting before two asterisks it never asked for;
 * typing extends the bold run instead of following it.
 *
 * Snap those arrivals to the far edge of the marker run. Deliberately scoped
 * to carets that arrive from another line or from a pointer: within one line
 * the markers are already revealed, and stepping through them with the arrow
 * keys is how you edit them.
 */
export const markerBoundarySnap = EditorState.transactionFilter.of((tr) => {
  if (tr.docChanged || !tr.selection || tr.isUserEvent('input.type.compose') ||
      tr.startState.field(imeComposingField, false)) return tr;
  const fromPointer = tr.isUserEvent('select.pointer');
  const activeLines = activeLineRanges(tr.startState);

  let changed = false;
  const ranges = tr.selection.ranges.map((range, index) => {
    if (!range.empty) return range;
    const previous = tr.startState.selection.ranges[index] ?? tr.startState.selection.main;
    const previousLine = tr.startState.doc.lineAt(previous.head).number;
    const line = tr.startState.doc.lineAt(range.head);
    if (!fromPointer && line.number === previousLine) return range;
    const marker = syntaxTree(tr.startState).resolveInner(range.head, 1);
    if (marker.parent && touchesActiveLine(activeLines, marker.parent.from, marker.parent.to)) return range;
    const snapped = endOfMarkerRun(tr.startState, range.head);
    if (snapped === range.head) return range;
    changed = true;
    return EditorSelection.cursor(snapped, -1);
  });

  return changed
    ? [tr, { selection: EditorSelection.create(ranges, tr.selection.mainIndex) }]
    : tr;
});

export const wysiwygPlugin: Extension = [
  imageDocumentDirField,
  trackedRangesField,
  cursorImageLineField,
  imageBlockDecoField,
  markerBoundarySnap,
  ViewPlugin.fromClass(WysiwygPluginClass, {
    decorations: (v) => v.decorations,
  }),
];

/**
 * Cmd+Click on links to open in browser.
 * Walks the syntax tree at click position to find a Link node with URL child.
 */
export const linkClickPlugin = EditorView.domEventHandlers({
  click(event: MouseEvent, view: EditorView) {
    if (!(event.metaKey || event.ctrlKey)) return false;
    const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
    if (pos === null) return false;

    // Walk syntax tree at click position looking for a Link ancestor
    let url = '';
    syntaxTree(view.state).iterate({
      from: pos, to: pos,
      enter(node) {
        if (node.name === 'URL') {
          url = view.state.doc.sliceString(node.from, node.to);
        }
        if (node.name === 'Link' || node.name === 'Image') {
          // Continue into children to find URL
        }
      },
    });

    if (url) {
      // Ensure it has a protocol
      if (!/^https?:\/\//i.test(url)) {
        url = 'https://' + url;
      }
      // Tauri WKWebView blocks `window.open`; route through the shell plugin.
      shellOpen(url).catch(e => console.error('[editor] shell.open failed:', e));
      event.preventDefault();
      return true;
    }
    return false;
  },
});

/**
 * If auto-on-paste is enabled in settings AND an active host is configured,
 * upload the just-inserted local image and rewrite the tracked link source
 * `linkId` to the remote URL. The local file under `.novelist/images/` is
 * retained.
 */
async function maybeAutoUpload(
  view: EditorView,
  linkId: number,
  filename: string,
  mime: string,
  bytes: Uint8Array,
): Promise<void> {
  let url: string | null = null;
  try {
    const { commands } = await import('$lib/ipc/commands');
    const r = await commands.getImageHostSettings();
    if (r.status !== 'ok' || !r.data.auto_on_paste || !r.data.active_host_id) return;
    const { uploadInlineBytes } = await import('$lib/services/image-host');
    ({ url } = await uploadInlineBytes(bytes, filename, mime));
  } catch (e) {
    console.warn('[ImagePaste] auto-upload failed; keeping local link', e);
    window.dispatchEvent(
      new CustomEvent('image-host-toast', {
        detail: { kind: 'error', message: e instanceof Error ? e.message : String(e) },
      }),
    );
  } finally {
    settleLinkSource(view, linkId, url);
  }
  if (url !== null) {
    window.dispatchEvent(
      new CustomEvent('image-host-toast', {
        detail: { kind: 'success', message: `Uploaded to ${url}` },
      }),
    );
  }
}

async function writeProjectImage(projectDir: string, filename: string, bytes: Uint8Array): Promise<void> {
  await invoke('create_directory', {
    parentDir: `${projectDir}/.novelist`,
    name: 'images',
  }).catch(() => {});
  await invoke('write_binary_file', {
    path: `${projectDir}/.novelist/images/${filename}`,
    base64Data: uint8ToBase64(bytes),
  });
}

/**
 * Image paste/drop handler — save pasted or dropped images to
 * .novelist/images/ and insert markdown references.
 */
export const imagePastePlugin: Extension = [trackedRangesField, EditorView.domEventHandlers({
  paste(event: ClipboardEvent, view: EditorView) {
    const items = event.clipboardData?.items;
    if (!items || !_projectDir) return false;

    let hasImage = false;
    for (const item of items) {
      if (!item.type.startsWith('image/')) continue;
      hasImage = true;

      event.preventDefault();
      const file = item.getAsFile();
      if (!file) continue;

      const ext = file.type.split('/')[1] || 'png';
      const timestamp = Date.now();
      const filename = `paste-${timestamp}.${ext}`;
      const projectDir = _projectDir;

      (async () => {
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          await writeProjectImage(projectDir, filename, bytes);
          // The caret has moved along with any typing during the write.
          const [linkId] = insertTrackedImageLinks(
            view,
            view.state.selection.main.head,
            [{ alt: 'pasted image', src: `.novelist/images/${filename}` }],
            '',
          );
          await maybeAutoUpload(view, linkId, filename, file.type, bytes);
        } catch (err) {
          console.error('[ImagePaste] Failed:', err);
          const reader = new FileReader();
          reader.onload = () => {
            const dataUrl = reader.result as string;
            const pos = view.state.selection.main.head;
            const mdText = `![pasted image](${dataUrl})`;
            view.dispatch({
              changes: { from: pos, insert: mdText },
              selection: { anchor: pos + mdText.length },
            });
          };
          reader.readAsDataURL(file);
        }
      })();

      break;
    }
    return hasImage || undefined;
  },

  drop(event: DragEvent, view: EditorView) {
    const files = event.dataTransfer?.files;
    if (!files || files.length === 0 || !_projectDir) return false;

    const imageFiles = Array.from(files).filter(f => f.type.startsWith('image/'));
    if (imageFiles.length === 0) return false;

    event.preventDefault();
    const dropPos = view.posAtCoords({ x: event.clientX, y: event.clientY }) ?? view.state.selection.main.head;
    // Typing during the file writes must not leave the links at a stale offset.
    const dropId = trackRange(view, dropPos, dropPos);
    const projectDir = _projectDir;

    (async () => {
      const written: Array<{ alt: string; src: string; filename: string; mime: string; bytes: Uint8Array }> = [];
      for (const file of imageFiles) {
        const safeName = file.name.replace(/[^a-zA-Z0-9._-]/g, '_');
        const filename = `${Date.now()}-${safeName}`;
        try {
          const bytes = new Uint8Array(await file.arrayBuffer());
          await writeProjectImage(projectDir, filename, bytes);
          written.push({ alt: file.name, src: `.novelist/images/${filename}`, filename, mime: file.type, bytes });
        } catch (err) {
          console.error('[ImageDrop] Failed:', err);
        }
      }

      const pos = trackedRange(view, dropId)?.from ?? view.state.selection.main.head;
      const release = untrackRangeEffect.of(dropId);
      if (written.length === 0) {
        view.dispatch({ effects: release });
        return;
      }
      const linkIds = insertTrackedImageLinks(view, pos, written, '\n', [release]);
      // Auto-upload each dropped image (sequentially, after the bulk insert);
      // every link source is tracked, so earlier rewrites don't shift later ones.
      for (const [i, image] of written.entries()) {
        await maybeAutoUpload(view, linkIds[i], image.filename, image.mime, image.bytes);
      }
    })();

    return true;
  },
})];
