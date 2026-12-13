import type { Text } from '@codemirror/state';
import { commands } from '$lib/ipc/commands';
import { t } from '$lib/i18n';
import { chunkDirectoryName, documentChunks } from '$lib/utils/document-chunks';

export interface DocumentSplitResult {
  directory: string | null;
  files: string[];
  error: string | null;
}

/** Capture source/parent before calling. Completed files survive a partial failure. */
export async function splitDocument(parent: string, filename: string, doc: Text): Promise<DocumentSplitResult> {
  const result: DocumentSplitResult = { directory: null, files: [], error: null };
  try {
    if (!doc.length) throw new Error(t('editor.splitEmpty'));
    const created = await commands.createDirectory(parent, chunkDirectoryName(filename));
    if (created.status !== 'ok') throw new Error(created.error);
    result.directory = created.data;
    for (const content of documentChunks(doc)) {
      const name = `part-${String(result.files.length + 1).padStart(3, '0')}.md`;
      // This existing native operation publishes the complete body without
      // replacing a collision. Never create an empty file then overwrite a
      // guessed path; the native allocator may return a different filename.
      const file = await commands.createFileWithBody(result.directory, name, content);
      if (file.status !== 'ok') throw new Error(file.error);
      result.files.push(file.data);
    }
  } catch (failure) {
    result.error = failure instanceof Error ? failure.message : String(failure);
  }
  return result;
}
