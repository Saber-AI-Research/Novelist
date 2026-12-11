/**
 * Per-project book identity metadata (series eyebrow, display title, subtitle,
 * author, optional cover data URL) plus reactive daily writing total.
 *
 * Book metadata is presentation-only and persists locally per project path
 * under `novelist:book-meta:<dirPath>` so existing `.novelist/project.toml`
 * schemas stay untouched.
 */
import { commands } from '$lib/ipc/commands';

export interface BookMeta {
  series: string;
  title: string;
  subtitle: string;
  author: string;
  coverDataUrl: string | null;
}

const BOOK_META_PREFIX = 'novelist:book-meta:';

const EMPTY_META: BookMeta = {
  series: '',
  title: '',
  subtitle: '',
  author: '',
  coverDataUrl: null,
};

function readMeta(projectDir: string | null): BookMeta {
  if (!projectDir || typeof localStorage === 'undefined') return { ...EMPTY_META };
  try {
    const raw = localStorage.getItem(`${BOOK_META_PREFIX}${projectDir}`);
    if (!raw) return { ...EMPTY_META };
    const parsed = JSON.parse(raw) as Partial<BookMeta>;
    return {
      series: typeof parsed.series === 'string' ? parsed.series : '',
      title: typeof parsed.title === 'string' ? parsed.title : '',
      subtitle: typeof parsed.subtitle === 'string' ? parsed.subtitle : '',
      author: typeof parsed.author === 'string' ? parsed.author : '',
      coverDataUrl: typeof parsed.coverDataUrl === 'string' ? parsed.coverDataUrl : null,
    };
  } catch {
    return { ...EMPTY_META };
  }
}

function writeMeta(projectDir: string, meta: BookMeta): void {
  if (typeof localStorage === 'undefined') return;
  try {
    const isEmpty =
      !meta.series && !meta.title && !meta.subtitle && !meta.author && !meta.coverDataUrl;
    const key = `${BOOK_META_PREFIX}${projectDir}`;
    if (isEmpty) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(meta));
  } catch {
    // Quota or private-browsing storage failure should never interrupt writing.
  }
}

class BookMetaStore {
  #projectDir: string | null = null;
  #generation = 0;
  meta = $state<BookMeta>({ ...EMPTY_META });
  todayWords = $state<number>(0);

  loadForProject(projectDir: string | null): void {
    if (projectDir !== this.#projectDir) {
      this.#projectDir = projectDir;
      this.#generation++;
      this.meta = readMeta(projectDir);
      this.todayWords = 0;
    }
    void this.refreshTodayWords(projectDir);
  }

  update(patch: Partial<BookMeta>): void {
    const dir = this.#projectDir;
    if (!dir) return;
    const next: BookMeta = {
      series: patch.series !== undefined ? patch.series : this.meta.series,
      title: patch.title !== undefined ? patch.title : this.meta.title,
      subtitle: patch.subtitle !== undefined ? patch.subtitle : this.meta.subtitle,
      author: patch.author !== undefined ? patch.author : this.meta.author,
      coverDataUrl: patch.coverDataUrl !== undefined ? patch.coverDataUrl : this.meta.coverDataUrl,
    };
    this.meta = next;
    writeMeta(dir, next);
  }

  reset(): void {
    const dir = this.#projectDir;
    this.meta = { ...EMPTY_META };
    if (dir) writeMeta(dir, this.meta);
  }

  addSessionWords(delta: number): void {
    if (delta > 0 && Number.isFinite(delta)) {
      this.todayWords += Math.round(delta);
    }
  }

  async refreshTodayWords(projectDir: string | null = this.#projectDir): Promise<void> {
    if (!projectDir) {
      this.todayWords = 0;
      return;
    }
    const generation = this.#generation;
    try {
      const result = await commands.getWritingStats(projectDir);
      if (generation !== this.#generation || result.status !== 'ok') return;
      this.todayWords = Math.max(0, result.data.today_words ?? 0);
    } catch {
      // Non-Tauri test environments may not implement get_writing_stats.
    }
  }
}

export const bookMetaStore = new BookMetaStore();

/** Format word count compactly for sidebar chapter rows (e.g. 942, 1.5k). */
export function formatCompactWordCount(count: number): string {
  if (!Number.isFinite(count) || count < 0) return '0';
  if (count < 1000) return String(Math.round(count));
  const k = count / 1000;
  return `${k.toFixed(1).replace(/\.0$/, '')}k`;
}
