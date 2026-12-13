# Design

Last updated: 2026-11-16

Novelist should feel like a quiet writing desk: direct, fast, and visually
stable. The product should make long writing sessions easier without hiding
the fact that the document is plain Markdown.

## Interaction Principles

- First screen is a usable writing/project surface, not a marketing page.
- Writer controls should be discoverable through menus, command palette, and
  visible panels.
- Keep core writing controls close to the editor: file tree, tabs, outline,
  status, templates, and export.
- Avoid layout shifts in editor and tool surfaces.
- Keep CJK text readable and measurable in every mode.

## Visual Principles

- Prefer restrained desktop density over decorative layouts.
- Use icons and compact buttons for tool actions.
- Use clear text labels when the action is destructive, rare, or ambiguous.
- Avoid one-note palettes and oversized decorative sections inside the app.
- Preserve the user's content as the visual focus.

## Product Surface That Must Stay Visible

- Canvas, kanban, mindmap, templates, chapter editors, snapshots, stats, and
  export are core product features.
- Do not hide or demote them without explicit product approval.

See also [design-docs/core-beliefs.md](design-docs/core-beliefs.md).

## Shared controls and touch layouts

All built-in themes keep secondary and status text readable against their panel
surfaces. Primary buttons use `--novelist-on-accent`; the foreground is derived
from the accent luminance rather than assuming white text on every dark theme.
Imported themes may override that token. Error and success states use semantic
colors. Keyboard focus stays visible, and reduced-motion preferences remove
nonessential transitions.

Settings uses the same three sync tabs on desktop, phone and tablet: WebDAV,
this project, and optional account configuration. Tabs support arrow keys,
Home/End, and one tab stop. Encryption is optional; legacy key migration stays
in the compatibility section. Shared touch controls use a platform token:
48px on Android and 44px on iOS. The writing toolbar, tab close, share action,
panel controls and settings use it while keeping desktop density compact.
The phone status row stays on one line with the filename allowed to truncate.
Android system font changes update the existing WebView immediately, preserving
the editor and avoiding an Activity restart.

Local share/publish layers register a safe dismissal callback in `back-layers`;
App routes Android Back and Escape to the top registered layer before its
ordinary navigation. A publish close waits for its draft persistence path and
keeps focus inside the dialog. File loading must respect focus already moved
into another dialog. Phone publishing controls use the same touch target token
and the visible viewport height when a keyboard is present.
