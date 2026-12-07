/**
 * Editor size tiers (see docs/design-docs/editor.md). Shared by Editor.svelte
 * and the agent bridge, which must not edit a read-only-tier document.
 */
export const FILE_SIZE_LARGE = 1024 * 1024; // 1MB — disable WYSIWYG
export const FILE_SIZE_READONLY = 3.5 * 1024 * 1024; // 3.5MB — read-only mode
export const LARGE_DOC_LINES = 5000;
