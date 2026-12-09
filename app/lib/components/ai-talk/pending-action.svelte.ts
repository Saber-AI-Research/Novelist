import type { EditorSnapshot } from './host';

export type PendingAiTalkSelection = {
  snapshot: EditorSnapshot;
  prompt?: string;
  nonce: number;
};

class PendingAiTalkActionStore {
  pendingSelection = $state<PendingAiTalkSelection | null>(null);
  #nonce = 0;

  queueSelection(snapshot: EditorSnapshot, prompt?: string) {
    this.#nonce += 1;
    this.pendingSelection = { snapshot, prompt, nonce: this.#nonce };
  }

  consumeSelection(): PendingAiTalkSelection | null {
    const current = this.pendingSelection;
    this.pendingSelection = null;
    return current;
  }
}

export const pendingAiTalkAction = new PendingAiTalkActionStore();
