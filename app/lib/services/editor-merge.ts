import { invoke } from '@tauri-apps/api/core';

/** One CodeMirror replacement; offsets are UTF-16 positions in `ours`. */
export type TextEdit = { from: number; to: number; insert: string };

/**
 * Three-way merge of a newer disk version (`theirs`) into an editor's unsaved
 * text (`ours`), both derived from `base`. Returns the edits that turn `ours`
 * into the merged text, or null when the edits overlap (a real conflict) or
 * the backend cannot merge (e.g. a build without sync support).
 */
export async function mergeEditorText(base: string, ours: string, theirs: string): Promise<TextEdit[] | null> {
  try {
    return await invoke<TextEdit[] | null>('merge_editor_text', { base, ours, theirs });
  } catch (error) {
    console.warn('[editor-merge] merge unavailable:', error);
    return null;
  }
}
