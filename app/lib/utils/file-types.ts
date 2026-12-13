const STRUCTURED_EXTENSIONS = ['canvas', 'kanban', 'litstudy', 'novtrans'];
export const OPENABLE_EXTENSIONS = ['md', 'markdown', 'txt', 'json', 'jsonl', 'csv', ...STRUCTURED_EXTENSIONS];

export function isStructuredFile(path: string): boolean {
  const lower = path.toLowerCase();
  return STRUCTURED_EXTENSIONS.some(ext => lower.endsWith('.' + ext));
}

export function isOpenablePath(path: string): boolean {
  const lower = path.toLowerCase();
  return OPENABLE_EXTENSIONS.some(ext => lower.endsWith('.' + ext));
}
