import { describe, it, expect, beforeEach } from 'vitest';
import {
  aiTalkAutoClose,
  aiTalkSessions,
  autoCloseIdleMs,
  partitionIdleSessions,
  sessionLastUsedAt,
  DEFAULT_AI_TALK_AUTO_CLOSE,
  type TalkSession,
} from '$lib/components/ai-talk/sessions.svelte';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const NOW = 1_800_000_000_000;

function session(id: string, updatedAt: number, extra: Partial<TalkSession> = {}): TalkSession {
  return { id, title: id, createdAt: updatedAt, updatedAt, messages: [], ...extra };
}

describe('[unit] AI Talk auto-close', () => {
  beforeEach(() => {
    localStorage.clear();
    aiTalkSessions.sessions = [];
    aiTalkSessions.activeId = null;
    aiTalkAutoClose.value = DEFAULT_AI_TALK_AUTO_CLOSE;
  });

  it('defaults to never (opt-in) and maps every option', () => {
    expect(DEFAULT_AI_TALK_AUTO_CLOSE).toBe('never');
    expect(aiTalkAutoClose.idleMs).toBeNull();
    expect(autoCloseIdleMs('3d')).toBe(3 * DAY);
    expect(autoCloseIdleMs('1h')).toBe(HOUR);
    expect(autoCloseIdleMs('1d')).toBe(DAY);
    expect(autoCloseIdleMs('7d')).toBe(7 * DAY);
    expect(autoCloseIdleMs('never')).toBeNull();
  });

  it('persists the chosen window and ignores unknown values', () => {
    aiTalkAutoClose.set('7d');
    expect(localStorage.getItem('novelist:ai-talk:auto-close:v1')).toBe('7d');
    aiTalkAutoClose.set('2w' as never);
    expect(aiTalkAutoClose.value).toBe('7d');
  });

  it('counts opening a chat as use', () => {
    expect(sessionLastUsedAt(session('a', NOW - 5 * DAY, { lastOpenedAt: NOW - HOUR }))).toBe(NOW - HOUR);
  });

  it('partitions idle sessions and never closes kept ids', () => {
    const sessions = [session('fresh', NOW - DAY), session('old', NOW - 4 * DAY), session('pinned', NOW - 9 * DAY)];
    const { kept, closed } = partitionIdleSessions(sessions, 3 * DAY, NOW, new Set(['pinned']));
    expect(kept.map((s) => s.id)).toEqual(['fresh', 'pinned']);
    expect(closed.map((s) => s.id)).toEqual(['old']);
    expect(partitionIdleSessions(sessions, null, NOW).closed).toEqual([]);
  });

  it('closeIdle removes idle chats but keeps the active one', () => {
    aiTalkSessions.sessions = [session('active', NOW - 10 * DAY), session('idle', NOW - 4 * DAY), session('recent', NOW - HOUR)];
    aiTalkSessions.activeId = 'active';
    const closed = aiTalkSessions.closeIdle(3 * DAY, NOW);
    expect(closed).toEqual(['idle']);
    expect(aiTalkSessions.sessions.map((s) => s.id)).toEqual(['active', 'recent']);
    expect(aiTalkSessions.activeId).toBe('active');
    expect(aiTalkSessions.closeIdle(null, NOW)).toEqual([]);
  });

  it('touch() keeps a switched-to chat alive', () => {
    aiTalkSessions.sessions = [session('a', NOW - 4 * DAY), session('b', NOW - 4 * DAY)];
    aiTalkSessions.activeId = 'b';
    aiTalkSessions.touch('a', NOW - HOUR);
    expect(aiTalkSessions.closeIdle(3 * DAY, NOW)).toEqual([]);
  });

  it('remembers each project active chat before applying idle cleanup after A → B → A', () => {
    const a = session('active-a', NOW - 10 * DAY);
    const b = session('active-b', NOW);
    aiTalkSessions.enterScope('/a', [a], a.id);
    aiTalkSessions.releaseScope();
    aiTalkSessions.enterScope('/b', [b], b.id);
    aiTalkSessions.releaseScope();
    const preferred = aiTalkSessions.activeIdForProject('/a', b.id);
    const result = partitionIdleSessions([a], 3 * DAY, NOW, new Set(preferred ? [preferred] : []));
    expect(result.closed).toEqual([]);
    aiTalkSessions.enterScope('/a', result.kept, b.id);
    expect(aiTalkSessions.activeId).toBe(a.id);
    aiTalkSessions.releaseScope();
  });

  it('enterScope prefers the caller choice, then the remembered chat, then the newest', () => {
    const one = session('one', NOW);
    const two = session('two', NOW);
    aiTalkSessions.enterScope('/p', [one, two], 'two');
    aiTalkSessions.releaseScope();
    // Caller's existing choice wins over the remembered 'two'.
    aiTalkSessions.enterScope('/p', [one, two], 'one');
    expect(aiTalkSessions.activeId).toBe('one');
    aiTalkSessions.releaseScope();
    // Caller's id is gone: fall back to the remembered chat ('one').
    aiTalkSessions.enterScope('/p', [two, one], 'missing');
    expect(aiTalkSessions.activeId).toBe('one');
    aiTalkSessions.releaseScope();
    // Remembered chat is gone too: fall back to the newest.
    aiTalkSessions.enterScope('/p', [two], 'missing');
    expect(aiTalkSessions.activeId).toBe('two');
    aiTalkSessions.releaseScope();
  });
});
