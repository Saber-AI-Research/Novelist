/** Local popovers/dialogs that App.svelte cannot observe directly. Command
 * shortcuts remain owned by the command registry; this only dismisses layers. */
const layers: Array<{ dismiss: () => void; priority: number }> = [];

export function registerBackLayer(dismiss: () => void, priority = 0): () => void {
  const layer = { dismiss, priority };
  layers.push(layer);
  return () => {
    const index = layers.indexOf(layer);
    if (index !== -1) layers.splice(index, 1);
  };
}

/** A busy dialog still consumes Back even when its safe close path waits. */
export function dismissTopBackLayer(): boolean {
  // Confirmation overlays can finish lazy-loading before their parent dialog.
  // Match their visual priority first, then opening order within that level.
  const top = layers.reduce<(typeof layers)[number] | undefined>(
    (current, layer) => !current || layer.priority >= current.priority ? layer : current, undefined,
  );
  if (!top) return false;
  top.dismiss();
  return true;
}
