import type { PlatformCapabilities } from '$lib/ipc/commands';

/**
 * Platform capabilities + responsive shell layout.
 *
 * Native facts (OS, which desktop-only features exist) come from the
 * `get_platform_capabilities` IPC and are fetched once in `main.ts` BEFORE
 * the app mounts. There is deliberately no silent desktop fallback: reading
 * a capability before `initPlatform()` resolved throws, and a failed fetch
 * shows an explicit startup error instead of running desktop code paths on a
 * phone.
 *
 * Layout is derived from the window size, never from the user agent. Desktop
 * windows are phone < 768px, otherwise desktop, so a normal desktop window
 * keeps the docked sidebar/split/vertical rail it always had. Phones and
 * tablets are phone < 672px, otherwise tablet: however wide an iPad gets it
 * keeps the touch shell, whose dialogs and panels follow the on-screen
 * keyboard.
 */

export type FormFactor = 'phone' | 'tablet' | 'desktop';
export type BooleanCapability =
  | 'native_menu'
  | 'multi_window'
  | 'pick_directory'
  | 'external_processes'
  | 'self_update'
  | 'cli_shim'
  | 'agent_bridge'
  | 'file_watcher'
  | 'plugin_install';

export const PHONE_MAX_WIDTH = 767;
/**
 * Mobile phone/tablet boundary. Sits between the widest phone-class window
 * (iPhone SE landscape, 667) and the narrowest one that has room for the
 * tablet shell (half of a 13" iPad, 678; iPad mini portrait is 744).
 */
export const MOBILE_PHONE_MAX_WIDTH = 671;
/** Smallest screen side of a tablet-class device (iPad mini: 744; phones stay under 480). */
const TABLET_DEVICE_MIN_SCREEN = 600;
/** Tablets narrower than this (iPad portrait) keep the sidebar as a drawer. */
export const TABLET_DOCKED_SIDEBAR_MIN_WIDTH = 1024;
/** Visual-viewport shrink beyond this is treated as an on-screen keyboard. */
const KEYBOARD_MIN_INSET = 120;
/**
 * With the keyboard up, a landscape iPad keeps roughly 350–420px. Below this
 * the secondary bars would leave only two or three lines of text.
 */
const SHORT_VIEWPORT_MAX_HEIGHT = 500;

/**
 * Shell layout for a platform/width pair. Mobile never reaches the desktop
 * layout, not even on a 13" iPad in landscape; desktop windows only collapse
 * to the phone shell below 768px.
 */
export function shellLayoutFor(isMobile: boolean, width: number): FormFactor {
  if (isMobile) return width <= MOBILE_PHONE_MAX_WIDTH ? 'phone' : 'tablet';
  return width <= PHONE_MAX_WIDTH ? 'phone' : 'desktop';
}

/**
 * Height hidden by the on-screen keyboard.
 *
 * iOS never resizes the layout viewport for the keyboard, so the difference
 * to the visual viewport is the keyboard and nothing else. Comparing against
 * an earlier, taller window (which Android needs, because it resizes the
 * window itself) would report a shortened Stage Manager window as a keyboard.
 */
export function keyboardInsetFor(
  os: PlatformCapabilities['os'],
  sizes: { innerHeight: number; visibleHeight: number; baselineHeight: number },
): number {
  const full = os === 'ios' ? sizes.innerHeight : sizes.baselineHeight;
  return Math.max(0, Math.round(full - sizes.visibleHeight));
}

class PlatformStore {
  #capabilities = $state<PlatformCapabilities | null>(null);
  viewportWidth = $state(typeof window === 'undefined' ? 1280 : window.innerWidth);
  /** Height of the visible viewport (excludes an on-screen keyboard). */
  viewportHeight = $state(typeof window === 'undefined' ? 800 : window.innerHeight);
  /** Pixels hidden by an on-screen keyboard (0 when closed). */
  keyboardInset = $state(0);
  /**
   * Mobile project library root (`get_library_path`), resolved during
   * `initPlatform`. Null on desktop, where projects live anywhere. The iOS
   * container path changes across updates, so persisted per-project state
   * is keyed relative to this root.
   */
  libraryRoot = $state<string | null>(null);
  /**
   * The last pointer was a mouse or trackpad. Drives the pointer-only paths a
   * touch must not trigger (HTML5 drag, secondary-click menus) on iPads that
   * switch between fingers and a Magic Keyboard within one session.
   */
  mousePointer = $state(false);

  get ready(): boolean {
    return this.#capabilities !== null;
  }

  get capabilities(): PlatformCapabilities {
    const caps = this.#capabilities;
    if (!caps) throw new Error('Platform capabilities were read before initPlatform() completed');
    return caps;
  }

  get os(): PlatformCapabilities['os'] { return this.capabilities.os; }
  get isMobile(): boolean { return this.capabilities.is_mobile; }
  get isIos(): boolean { return this.capabilities.os === 'ios'; }
  get isAndroid(): boolean { return this.capabilities.os === 'android'; }

  /** Whether a desktop-only feature exists on this platform. */
  can(capability: BooleanCapability): boolean {
    return this.capabilities[capability];
  }

  /**
   * Export formats offered here: Pandoc `export_project` formats on desktop,
   * `export_library_document` formats (markdown/html) on mobile. Pick the
   * command by `can('external_processes')`, not by this list.
   */
  get exportFormats(): readonly string[] {
    return this.capabilities.export_formats;
  }

  /** Effective shell layout (see `shellLayoutFor`). */
  get layout(): FormFactor {
    return shellLayoutFor(this.isMobile, this.viewportWidth);
  }

  /**
   * Touch shell: top toolbar, horizontal panel strip and format bar replace
   * the native menu / 20px vertical rail. Always on for mobile; on desktop
   * only for phone-narrow windows.
   */
  get touchShell(): boolean {
    return this.isMobile || this.layout === 'phone';
  }

  /** Sidebar renders as a dismissible overlay drawer instead of docking. */
  get sidebarDrawer(): boolean {
    const layout = this.layout;
    return layout === 'phone'
      || (layout === 'tablet' && this.viewportWidth < TABLET_DOCKED_SIDEBAR_MIN_WIDTH);
  }

  /** Only the active editor pane is rendered (no visible split columns). */
  get singlePane(): boolean {
    return this.layout !== 'desktop';
  }

  /**
   * HTML5 drag is offered to mice and trackpads only: a touch long-press would
   * lift a draggable row instead of opening its menu.
   */
  get rowDragAvailable(): boolean {
    return !this.isMobile || this.mousePointer;
  }

  /** Split view is a desktop-window feature. */
  get splitAvailable(): boolean {
    return !this.isMobile && this.layout === 'desktop';
  }

  get keyboardOpen(): boolean {
    return this.isMobile && this.keyboardInset > KEYBOARD_MIN_INSET;
  }

  /** The keyboard leaves so little height that secondary bars must yield. */
  get keyboardCramped(): boolean {
    return this.keyboardOpen && this.viewportHeight < SHORT_VIEWPORT_MAX_HEIGHT;
  }

  /**
   * Whether a plain Enter came from a hardware keyboard, where it should
   * submit instead of inserting a line break. On-screen keyboards either shrink
   * the viewport or report no physical key.
   */
  isHardwareEnter(event: Pick<KeyboardEvent, 'key' | 'code'>): boolean {
    if (event.key !== 'Enter') return false;
    if (!this.isMobile) return true;
    return !this.keyboardOpen && (event.code === 'Enter' || event.code === 'NumpadEnter');
  }

  /** @internal Set once by `initPlatform`; tests may inject fixtures. */
  setCapabilities(capabilities: PlatformCapabilities) {
    this.#capabilities = capabilities;
  }
}

export const platform = new PlatformStore();

let viewportTrackingStarted = false;

/**
 * Tracks window + visual viewport size. The visible height and top offset are
 * exported as CSS variables so the mobile shell sits above the on-screen
 * keyboard (iOS keeps the layout viewport full height and only shrinks the
 * visual viewport; Android usually resizes the window — both are handled by
 * comparing against the tallest height seen at the current width).
 */
function startViewportTracking() {
  if (viewportTrackingStarted || typeof window === 'undefined') return;
  viewportTrackingStarted = true;
  const root = document.documentElement;
  let baselineWidth = window.innerWidth;
  let baselineHeight = window.innerHeight;
  let frame = 0;

  const measure = () => {
    frame = 0;
    const vv = window.visualViewport;
    const width = window.innerWidth;
    const visibleHeight = vv?.height ?? window.innerHeight;
    const top = vv?.offsetTop ?? 0;
    if (width !== baselineWidth) {
      // Rotation / window resize: start a fresh baseline for this width.
      baselineWidth = width;
      baselineHeight = Math.max(window.innerHeight, visibleHeight);
    } else {
      baselineHeight = Math.max(baselineHeight, window.innerHeight, visibleHeight);
    }
    platform.viewportWidth = width;
    platform.viewportHeight = visibleHeight;
    platform.keyboardInset = keyboardInsetFor(platform.os, {
      innerHeight: window.innerHeight,
      visibleHeight,
      baselineHeight,
    });
    root.style.setProperty('--novelist-vv-height', `${visibleHeight}px`);
    root.style.setProperty('--novelist-vv-top', `${top}px`);
    root.style.setProperty('--novelist-keyboard-inset', `${platform.keyboardOpen ? platform.keyboardInset : 0}px`);
    root.dataset.layout = platform.layout;
    root.dataset.keyboard = platform.keyboardOpen ? 'open' : 'closed';
    root.dataset.keyboardCramped = String(platform.keyboardCramped);
    // Screen, not window: an iPad window in Split View is still an iPad.
    root.dataset.tabletDevice = String(
      platform.isMobile && Math.min(window.screen.width, window.screen.height) >= TABLET_DEVICE_MIN_SCREEN,
    );
  };
  const schedule = () => {
    if (frame) return;
    frame = requestAnimationFrame(measure);
  };

  window.addEventListener('resize', schedule);
  window.addEventListener('orientationchange', schedule);
  window.visualViewport?.addEventListener('resize', schedule);
  window.visualViewport?.addEventListener('scroll', schedule);
  measure();

  // Hovering already identifies a trackpad, so rows are draggable before the
  // press that starts a drag; a finger switches back before its long-press.
  const trackPointer = (event: PointerEvent) => {
    platform.mousePointer = event.pointerType === 'mouse';
  };
  for (const type of ['pointermove', 'pointerdown'] as const) {
    window.addEventListener(type, trackPointer, { capture: true, passive: true });
  }
}

/**
 * Fetch native capabilities and start viewport tracking. Must resolve before
 * `mount(App)`. Rejects (no fallback) when the backend cannot answer.
 */
export async function initPlatform(): Promise<void> {
  // Dynamic on purpose: tests/setup.ts imports this store before test files
  // register `vi.mock('$lib/ipc/commands')`; a static import would pin the
  // real IPC module for every unit test.
  const { commands } = await import('$lib/ipc/commands');
  const capabilities = await commands.getPlatformCapabilities();
  if (!capabilities || typeof capabilities.is_mobile !== 'boolean' || typeof capabilities.os !== 'string') {
    throw new Error('get_platform_capabilities returned an invalid payload');
  }
  platform.setCapabilities(capabilities);
  if (capabilities.is_mobile) {
    const library = await commands.getLibraryPath();
    if (library.status === 'error') throw new Error(`get_library_path failed: ${library.error}`);
    platform.libraryRoot = library.data;
  }
  const root = document.documentElement;
  root.dataset.os = capabilities.os;
  root.dataset.mobile = String(capabilities.is_mobile);
  startViewportTracking();
}
