import { Text } from '@codemirror/state';
import { describe, expect, it } from 'vitest';
import { CHUNK_MAX_BYTES, CHUNK_MAX_LINES, chunkDirectoryName, documentChunks } from '$lib/utils/document-chunks';

const doc = (source: string) => Text.of(source.split('\n'));

describe('[regression] editable document chunks', () => {
  it.each(['', '正文', '正文\n', '\n\n', '# 一\n第一章😀\n# 二\n末尾', '前言\n  # 标题\n段落'])('reconstructs the editor text exactly: %j', source => {
    expect([...documentChunks(doc(source))].join('')).toBe(source);
  });

  it('uses actual H1 boundaries and ignores heading-shaped text inside both fence styles', () => {
    const source = '# 一\n```md\n# 示例\n````\n~~~\n# 又一个示例\n~~~\n# 二\n末尾';
    const chunks = [...documentChunks(doc(source))];
    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toContain('# 示例');
    expect(chunks[0]).toContain('# 又一个示例');
    expect(chunks[1]).toBe('# 二\n末尾');
    expect(chunks.join('')).toBe(source);
  });

  it('bounds a long single CJK/emoji paragraph by UTF-8 bytes without breaking surrogate pairs', () => {
    const source = '中文😀𠮷'.repeat(50000);
    const chunks = [...documentChunks(doc(source))];
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('')).toBe(source);
    for (const part of chunks) {
      const encoded = new TextEncoder().encode(part);
      expect(encoded.byteLength).toBeLessThanOrEqual(CHUNK_MAX_BYTES);
      expect(new TextDecoder().decode(encoded)).toBe(part);
    }
  });

  it('caps long chapters even when headings exist and keeps every part below the tall tier', () => {
    const source = '# 一\n# 二\n' + '正文\n'.repeat(12000) + '末尾';
    const chunks = [...documentChunks(doc(source))];
    expect(chunks.join('')).toBe(source);
    expect(chunks.length).toBeGreaterThan(3);
    for (const part of chunks) expect(doc(part).lines).toBeLessThanOrEqual(CHUNK_MAX_LINES);
  });

  it('bounds both dimensions at Unicode and newline edges', () => {
    const source = '😀中\n𠮷A\n\n文😀';
    const chunks = [...documentChunks(doc(source), 4, 2)];
    expect(chunks.join('')).toBe(source);
    for (const part of chunks) {
      expect(new TextEncoder().encode(part).byteLength).toBeLessThanOrEqual(4);
      expect(doc(part).lines).toBeLessThanOrEqual(2);
    }
  });

  it('leaves byte room for directory suffixes while preserving CJK names', () => {
    expect(chunkDirectoryName('小说.MD')).toBe('小说-chunks');
    const name = chunkDirectoryName('章'.repeat(80) + '.md');
    expect(new TextEncoder().encode(name).byteLength).toBeLessThan(240);
    expect(name).not.toContain('�');
  });
});
