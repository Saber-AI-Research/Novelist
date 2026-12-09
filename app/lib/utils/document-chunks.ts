import type { Text } from '@codemirror/state';

// Stay below both the large-file and tall-document editor tiers.
export const CHUNK_MAX_BYTES = 512 * 1024;
export const CHUNK_MAX_LINES = 5000;

function utf8Width(codePoint: number): number {
  return codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;
}

/** Lossless, lazy chunks of the editor's immutable text; never splits a surrogate pair. */
export function* documentChunks(doc: Text, maxBytes = CHUNK_MAX_BYTES, maxLines = CHUNK_MAX_LINES): Generator<string> {
  if (!Number.isInteger(maxBytes) || maxBytes < 4 || !Number.isInteger(maxLines) || maxLines < 2) {
    throw new RangeError('Chunk limits must fit one Unicode character and one line break');
  }
  let parts: string[] = [];
  let bytes = 0;
  let lines = 1;
  let lineNumber = 0;
  let fence: { char: string; length: number } | null = null;
  const flush = () => {
    const content = parts.join('');
    parts = [];
    bytes = 0;
    lines = 1;
    return content;
  };
  for (const line of doc.iterLines()) {
    const hasBreak = ++lineNumber < doc.lines;
    const heading = !fence && /^ {0,3}#(?:[ \t]+|$)/.test(line);
    if (bytes && (heading || lines + Number(hasBreak) > maxLines)) yield flush();
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (marker) {
      const char = marker[1][0];
      const tail = line.slice(marker[0].length);
      if (fence) {
        if (char === fence.char && marker[1].length >= fence.length && !tail.trim()) fence = null;
      } else if (char !== '`' || !tail.includes('`')) {
        fence = { char, length: marker[1].length };
      }
    }
    let start = 0;
    for (let offset = 0; offset < line.length;) {
      const codePoint = line.codePointAt(offset)!;
      const width = utf8Width(codePoint);
      if (bytes + width > maxBytes) {
        parts.push(line.slice(start, offset));
        yield flush();
        start = offset;
      }
      bytes += width;
      offset += codePoint > 0xffff ? 2 : 1;
    }
    if (start < line.length) parts.push(line.slice(start));
    if (hasBreak) {
      if (bytes === maxBytes) yield flush();
      parts.push('\n');
      bytes++;
      lines++;
    }
  }
  if (bytes) yield flush();
}

/** Leave room for the suffix and native collision counters, including CJK names. */
export function chunkDirectoryName(filename: string): string {
  const base = filename.replace(/\.[^.]+$/, '') || 'split';
  let prefix = '';
  let bytes = 0;
  for (const char of base) {
    const width = utf8Width(char.codePointAt(0)!);
    if (bytes + width > 220) break;
    prefix += char;
    bytes += width;
  }
  return `${prefix || 'split'}-chunks`;
}
