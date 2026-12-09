/**
 * Minimal helpers for the OpenAI Chat Completions API (or any compatible
 * endpoint that mirrors the same SSE shape: vLLM, Ollama-OAI, LM Studio, etc).
 */

export type ChatMessage = { role: 'system' | 'user' | 'assistant'; content: string };

export type ChatRequestArgs = {
  baseUrl: string;
  apiKey: string;
  model: string;
  temperature: number;
  messages: ChatMessage[];
  stream?: boolean;
  maxTokens?: number;
};

const LOCAL_NO_KEY_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

export function requiresApiKey(baseUrl: string): boolean {
  const trimmed = baseUrl.trim();
  if (!trimmed) return true;
  try {
    const parsed = new URL(trimmed);
    return !LOCAL_NO_KEY_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return true;
  }
}

export function normalizeChatCompletionsUrl(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim().replace(/\/+$/, '');
  if (!trimmed) return '/chat/completions';
  if (trimmed.endsWith('/chat/completions')) return trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.pathname === '' || parsed.pathname === '/') {
      return `${trimmed}/v1/chat/completions`;
    }
  } catch {
    // Preserve relative or non-standard base URLs by appending `/chat/completions`.
  }
  return `${trimmed}/chat/completions`;
}

function resolveTemperature(baseUrl: string, model: string, temperature: number): number | undefined {
  const modelTrim = model.trim();
  if (/^(o1|o3|o4|gpt-5)(-|$)/i.test(modelTrim)) {
    return undefined;
  }
  const finite = Number.isFinite(temperature) ? temperature : 0.7;
  if (/anthropic\.com/i.test(baseUrl) || /^claude-/i.test(modelTrim)) {
    return Math.max(0, Math.min(1, finite));
  }
  return finite;
}

export function buildChatRequest(args: ChatRequestArgs): {
  url: string;
  headers: [string, string][];
  body: string;
  sse: boolean;
} {
  const stream = args.stream ?? true;
  const headers: [string, string][] = [['Content-Type', 'application/json']];
  if (args.apiKey.trim().length > 0) {
    headers.push(['Authorization', `Bearer ${args.apiKey}`]);
  }
  const payload: Record<string, unknown> = {
    model: args.model,
    messages: args.messages,
    stream,
  };
  const temp = resolveTemperature(args.baseUrl, args.model, args.temperature);
  if (temp !== undefined) {
    payload.temperature = temp;
  }
  if (args.maxTokens !== undefined) {
    payload.max_tokens = args.maxTokens;
  }
  return {
    url: normalizeChatCompletionsUrl(args.baseUrl),
    headers,
    body: JSON.stringify(payload),
    sse: stream,
  };
}

/** A single streamed delta: answer text, reasoning ("thinking") text, or mid-stream error. */
export type ChatDelta = { content?: string; reasoning?: string; error?: string };

/**
 * Parse a single SSE `data:` payload from a chat completions stream into its
 * answer text, reasoning text, or mid-stream error. Reasoning models stream
 * chain-of-thought separately — DeepSeek uses `delta.reasoning_content`,
 * OpenRouter uses `delta.reasoning` — often leaving `delta.content` null until
 * the answer phase. Returns `null` only when none of those fields carry text.
 */
export function parseChatChunk(jsonChunk: string): ChatDelta | null {
  if (!jsonChunk) return null;
  let parsed: {
    choices?: Array<{ delta?: { content?: string; reasoning_content?: string; reasoning?: string } }>;
    error?: unknown;
  };
  try {
    parsed = JSON.parse(jsonChunk);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const out: ChatDelta = {};
  if (typeof parsed.error === 'string' && parsed.error.trim()) {
    out.error = parsed.error.trim();
  } else if (
    parsed.error
    && typeof parsed.error === 'object'
    && 'message' in parsed.error
    && typeof (parsed.error as { message?: unknown }).message === 'string'
  ) {
    const msg = (parsed.error as { message: string }).message.trim();
    if (msg) out.error = msg;
  }
  const delta = parsed.choices?.[0]?.delta;
  if (delta) {
    if (typeof delta.content === 'string' && delta.content) out.content = delta.content;
    const reasoning = delta.reasoning_content ?? delta.reasoning;
    if (typeof reasoning === 'string' && reasoning) out.reasoning = reasoning;
  }
  return out.content === undefined && out.reasoning === undefined && out.error === undefined ? null : out;
}

/**
 * Unwrap OpenAI/Anthropic/proxy JSON or HTML error bodies into a concise,
 * single-line human-readable message with an optional HTTP status suffix.
 */
export function formatAiError(rawMessage: string, status?: number): string {
  let detail = rawMessage.trim();
  try {
    const parsed: unknown = JSON.parse(detail);
    if (parsed && typeof parsed === 'object') {
      const record = parsed as Record<string, unknown>;
      const err = record.error;
      const extracted =
        typeof err === 'string'
          ? err
          : err && typeof err === 'object' && typeof (err as Record<string, unknown>).message === 'string'
            ? ((err as Record<string, unknown>).message as string)
            : typeof record.message === 'string'
              ? record.message
              : typeof record.detail === 'string'
                ? record.detail
                : null;
      if (extracted && extracted.trim()) detail = extracted.trim();
    }
  } catch {
    // Raw plain text or HTML.
  }
  if (/^\s*<(?:!doctype|html)\b/i.test(detail)) {
    detail = 'Server returned an HTML error page';
  }
  detail = detail.replace(/\s+/g, ' ').trim();
  if (detail.length > 320) detail = `${detail.slice(0, 320)}…`;
  if (!detail && status !== undefined) return `HTTP ${status}`;
  if (status !== undefined && !detail.includes(String(status))) {
    return `${detail} (HTTP ${status})`;
  }
  return detail || 'Request failed';
}

/**
 * Back-compat helper: the answer-text fragment only (ignores reasoning).
 */
export function parseChatDelta(jsonChunk: string): string | null {
  return parseChatChunk(jsonChunk)?.content ?? null;
}
