import { Annotation } from '@codemirror/state';

/**
 * Annotation used to mark a transaction as a remote change from another pane.
 * Prevents infinite propagation loops and excludes from undo history.
 */
export const remoteChangeAnnotation = Annotation.define<boolean>();

/**
 * Marks an edit made by an external agent through the live bridge
 * (`services/agent-bridge.ts`). Such edits stay undoable but are not the
 * author's writing, so writing statistics skip them.
 */
export const agentEditAnnotation = Annotation.define<boolean>();
