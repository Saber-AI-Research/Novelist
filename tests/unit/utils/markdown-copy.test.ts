import { describe, it, expect } from 'vitest';
import { markdownToHtml, markdownToPlainText } from '$lib/utils/markdown-copy';

function expectHtmlContains(rows: Array<[string, string[]]>) {
  for (const [md, fragments] of rows) {
    const html = markdownToHtml(md);
    for (const fragment of fragments) expect.soft(html, JSON.stringify(md)).toContain(fragment);
  }
}

function expectHtml(rows: Array<[string, string]>) {
  for (const [md, expected] of rows) {
    expect.soft(markdownToHtml(md), JSON.stringify(md)).toBe(expected);
  }
}

describe('markdownToHtml', () => {
  it('renders block structure', () => {
    expectHtmlContains([
      ['# Title', ['<h1>Title</h1>']],
      ['## Subtitle', ['<h2>Subtitle</h2>']],
      ['### H3', ['<h3>H3</h3>']],
      ['# **Bold** Title', ['<h1><strong>Bold</strong> Title</h1>']],
      ['> quoted text', ['<blockquote>quoted text</blockquote>']],
      ['>引用一\n> > 引用二', ['<blockquote>引用一<br>引用二</blockquote>']],
      ['> 第一段\n>\n> 第二段', ['<blockquote>第一段<br><br>第二段</blockquote>']],
      ['- item 1\n- item 2', ['<ul>', '<li>item 1</li>', '<li>item 2</li>', '</ul>']],
      ['1. first\n2. second', ['<ol>', '<li>first</li>', '<li>second</li>', '</ol>']],
      ['- bullet\n1. numbered', ['<ul>', '</ul>', '<ol>', '</ol>']],
      ['Hello world', ['<p>Hello world</p>']],
      ['line 1\n\nline 2', ['<br>']],
    ]);
  });

  it('renders inline emphasis', () => {
    expectHtmlContains([
      ['**bold**', ['<strong>bold</strong>']],
      ['__bold__', ['<strong>bold</strong>']],
      ['*italic*', ['<em>italic</em>']],
      ['***both***', ['<strong><em>both</em></strong>']],
      ['~~deleted~~', ['<del>deleted</del>']],
    ]);
  });

  it('keeps inline code contents literal instead of applying emphasis', () => {
    expectHtmlContains([['use `code` here', ['<code>code</code>']]]);
    expectHtml([['`**not bold**`', '<p><code>**not bold**</code></p>']]);
  });

  it('escapes HTML-significant characters in prose and inline code', () => {
    expectHtml([
      ['if a<b && c>d', '<p>if a&lt;b &amp;&amp; c&gt;d</p>'],
      ['use `Vec<String>` here', '<p>use <code>Vec&lt;String&gt;</code> here</p>'],
      ['<script>alert(1)</script>', '<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>'],
    ]);
  });

  it('renders http(s) links with escaped targets and no titles', () => {
    expectHtmlContains([['[click](https://example.com)', ['<a href="https://example.com">click</a>']]]);
    expectHtml([
      ['[a](https://e.com/?q="x"&y=1 "Title")', '<p><a href="https://e.com/?q=&quot;x&quot;&amp;y=1">a</a></p>'],
      // emphasis rules must not rewrite underscores inside link targets
      ['[章节](https://e.com/_a_/b)', '<p><a href="https://e.com/_a_/b">章节</a></p>'],
    ]);
  });

  it('drops non-http link targets but keeps their text', () => {
    expectHtml([
      ['[点我](javascript:alert(1))', '<p>点我)</p>'],
      ['[x](data:text/html,hi)', '<p>x</p>'],
    ]);
  });
});

describe('markdownToPlainText', () => {
  it('strips heading, emphasis, code, link, quote, and list markers', () => {
    for (const [md, expected] of [
      ['# Title', 'Title'],
      ['### Deep Heading', 'Deep Heading'],
      ['**bold**', 'bold'],
      ['__bold__', 'bold'],
      ['*italic*', 'italic'],
      ['***both***', 'both'],
      ['~~deleted~~', 'deleted'],
      ['use `code` here', 'use code here'],
      ['[click](https://example.com)', 'click'],
      ['> quoted', 'quoted'],
      ['>引用', '引用'],
      ['> > nested', 'nested'],
      ['> # Quoted Title', 'Quoted Title'],
      ['> - Quoted Item', 'Quoted Item'],
      ['- item', 'item'],
      ['* item', 'item'],
      ['+ item', 'item'],
      ['1. first', 'first'],
      ['10. tenth', 'tenth'],
    ]) {
      expect.soft(markdownToPlainText(md), JSON.stringify(md)).toBe(expected);
    }
  });

  it('handles complex mixed content', () => {
    const md = '# **Bold Title**\n\n> A *quote* with `code`';
    const plain = markdownToPlainText(md);
    expect(plain).toContain('Bold Title');
    expect(plain).toContain('A quote with code');
    expect(plain).not.toContain('#');
    expect(plain).not.toContain('**');
    expect(plain).not.toContain('*');
    expect(plain).not.toContain('`');
    expect(plain).not.toContain('>');
  });
});
