import { describe, it, expect } from 'vitest';
import {
  buildChatRequest,
  formatAiError,
  normalizeChatCompletionsUrl,
  parseChatChunk,
  parseChatDelta,
  requiresApiKey,
} from '$lib/components/ai-talk/openai';

describe('ai-talk OpenAI helpers', () => {
  it('builds a chat completions request with bearer auth + stream:true', () => {
    const req = buildChatRequest({
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-test',
      model: 'gpt-4o-mini',
      temperature: 0.5,
      messages: [{ role: 'user', content: 'hello' }],
    });
    expect(req.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(req.sse).toBe(true);
    expect(req.headers).toContainEqual(['Authorization', 'Bearer sk-test']);
    expect(req.headers).toContainEqual(['Content-Type', 'application/json']);
    const body = JSON.parse(req.body);
    expect(body).toMatchObject({
      model: 'gpt-4o-mini',
      temperature: 0.5,
      stream: true,
      messages: [{ role: 'user', content: 'hello' }],
    });
  });

  it('strips trailing slashes from the base URL', () => {
    const req = buildChatRequest({
      baseUrl: 'https://api.openai.com/v1//',
      apiKey: 'k',
      model: 'm',
      temperature: 0,
      messages: [],
    });
    expect(req.url).toBe('https://api.openai.com/v1/chat/completions');
  });

  it('extracts a delta text fragment from a chat completions chunk', () => {
    const chunk = JSON.stringify({
      choices: [{ delta: { content: 'hello ' } }],
    });
    expect(parseChatDelta(chunk)).toBe('hello ');
  });

  it('returns null for chunks without a text delta', () => {
    expect(parseChatDelta('')).toBeNull();
    expect(parseChatDelta('not json')).toBeNull();
    expect(parseChatDelta(JSON.stringify({ choices: [{ delta: { role: 'assistant' } }] }))).toBeNull();
    expect(parseChatDelta(JSON.stringify({ choices: [] }))).toBeNull();
  });

  describe('parseChatChunk (reasoning-aware)', () => {
    it('extracts answer content only', () => {
      const chunk = JSON.stringify({ choices: [{ delta: { content: 'hi' } }] });
      expect(parseChatChunk(chunk)).toEqual({ content: 'hi' });
    });

    it('extracts DeepSeek reasoning_content as reasoning', () => {
      const chunk = JSON.stringify({ choices: [{ delta: { reasoning_content: 'let me think' } }] });
      expect(parseChatChunk(chunk)).toEqual({ reasoning: 'let me think' });
    });

    it('extracts OpenRouter reasoning as reasoning', () => {
      const chunk = JSON.stringify({ choices: [{ delta: { reasoning: 'pondering' } }] });
      expect(parseChatChunk(chunk)).toEqual({ reasoning: 'pondering' });
    });

    it('extracts both content and reasoning from one delta', () => {
      const chunk = JSON.stringify({ choices: [{ delta: { content: 'A', reasoning_content: 'B' } }] });
      expect(parseChatChunk(chunk)).toEqual({ content: 'A', reasoning: 'B' });
    });

    it('returns null when neither field carries text', () => {
      expect(parseChatChunk('')).toBeNull();
      expect(parseChatChunk('not json')).toBeNull();
      expect(parseChatChunk(JSON.stringify({ choices: [{ delta: { role: 'assistant' } }] }))).toBeNull();
      expect(parseChatChunk(JSON.stringify({ choices: [{ delta: { content: '' } }] }))).toBeNull();
      expect(parseChatChunk(JSON.stringify({ choices: [] }))).toBeNull();
    });

    it('parseChatDelta ignores reasoning-only chunks (back-compat)', () => {
      expect(parseChatDelta(JSON.stringify({ choices: [{ delta: { reasoning_content: 'x' } }] }))).toBeNull();
    });

    it('extracts mid-stream SSE error messages', () => {
      expect(parseChatChunk(JSON.stringify({ error: { message: 'Rate limit exceeded' } }))).toEqual({
        error: 'Rate limit exceeded',
      });
      expect(parseChatChunk(JSON.stringify({ error: 'Upstream timeout' }))).toEqual({
        error: 'Upstream timeout',
      });
    });
  });

  describe('[precision] provider URL, key, and parameter normalization', () => {
    it('requires API key for remote hosts and allows keyless localhost', () => {
      expect(requiresApiKey('http://localhost:11434/v1')).toBe(false);
      expect(requiresApiKey('http://127.0.0.1:8080/v1')).toBe(false);
      expect(requiresApiKey('http://[::1]:11434/v1')).toBe(false);
      expect(requiresApiKey('https://api.openai.com/v1')).toBe(true);
      expect(requiresApiKey('')).toBe(true);
    });

    it('normalizes bare domains, versioned prefixes, and full endpoints without duplicating /chat/completions', () => {
      expect(normalizeChatCompletionsUrl('https://api.deepseek.com')).toBe('https://api.deepseek.com/v1/chat/completions');
      expect(normalizeChatCompletionsUrl('https://api.deepseek.com/')).toBe('https://api.deepseek.com/v1/chat/completions');
      expect(normalizeChatCompletionsUrl('https://api.openai.com/v1')).toBe('https://api.openai.com/v1/chat/completions');
      expect(normalizeChatCompletionsUrl('https://openrouter.ai/api/v1/')).toBe('https://openrouter.ai/api/v1/chat/completions');
      expect(normalizeChatCompletionsUrl('https://proxy.example/v1/chat/completions')).toBe('https://proxy.example/v1/chat/completions');
    });

    it('omits Authorization header when API key is blank', () => {
      const req = buildChatRequest({
        baseUrl: 'http://localhost:11434/v1',
        apiKey: '   ',
        model: 'llama3.2',
        temperature: 0.7,
        messages: [{ role: 'user', content: 'hi' }],
      });
      expect(req.headers).toEqual([['Content-Type', 'application/json']]);
    });

    it('omits temperature for reasoning o-series/gpt-5 models and clamps Anthropic to [0, 1]', () => {
      const o3 = buildChatRequest({
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'k',
        model: 'o3-mini',
        temperature: 0.7,
        messages: [],
      });
      expect(JSON.parse(o3.body).temperature).toBeUndefined();

      const gpt5 = buildChatRequest({
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'k',
        model: 'gpt-5',
        temperature: 0.7,
        messages: [],
      });
      expect(JSON.parse(gpt5.body).temperature).toBeUndefined();

      const claude = buildChatRequest({
        baseUrl: 'https://api.anthropic.com/v1',
        apiKey: 'k',
        model: 'claude-sonnet-4-5',
        temperature: 1.8,
        messages: [],
      });
      expect(JSON.parse(claude.body).temperature).toBe(1);
    });

    it('formats JSON and HTML API errors into clean messages', () => {
      expect(formatAiError(JSON.stringify({ error: { message: 'Invalid API key' } }), 401)).toBe('Invalid API key (HTTP 401)');
      expect(formatAiError('<!DOCTYPE html><html><body>502 Bad Gateway</body></html>', 502)).toBe(
        'Server returned an HTML error page (HTTP 502)',
      );
    });
  });
});
