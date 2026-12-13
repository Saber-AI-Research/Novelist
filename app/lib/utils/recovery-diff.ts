import { buildWordDiff, type DiffPart } from '$lib/components/ai-shared/diff';

export interface RecoveryDiffRow {
  kind: 'context' | 'removed' | 'added';
  oldLine: number | null;
  newLine: number | null;
  text: string;
  spans?: DiffPart[];
}

export interface RecoveryDiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  rows: RecoveryDiffRow[];
}

export interface RecoveryDiffResult {
  hunks: RecoveryDiffHunk[];
  addedLines: number;
  removedLines: number;
}

const MAX_LINE_DP_CELLS = 2_000_000;
const MAX_INLINE_DIFF_CELLS = 400_000;

function splitNormalizedLines(text: string): string[] {
  const normalized = text.replace(/\r\n?/g, '\n');
  return normalized === '' ? [] : normalized.split('\n');
}

function attachInlineSpans(rows: RecoveryDiffRow[]): void {
  let i = 0;
  while (i < rows.length) {
    if (rows[i].kind !== 'removed') {
      i++;
      continue;
    }
    const remStart = i;
    while (i < rows.length && rows[i].kind === 'removed') i++;
    const remEnd = i;
    const addStart = i;
    while (i < rows.length && rows[i].kind === 'added') i++;
    const addEnd = i;

    const remCount = remEnd - remStart;
    const addCount = addEnd - addStart;
    if (remCount > 0 && remCount === addCount) {
      for (let k = 0; k < remCount; k++) {
        const remRow = rows[remStart + k];
        const addRow = rows[addStart + k];
        if ((remRow.text.length + 1) * (addRow.text.length + 1) <= MAX_INLINE_DIFF_CELLS) {
          const parts = buildWordDiff(remRow.text, addRow.text);
          remRow.spans = parts.filter((part) => part.kind !== 'added');
          addRow.spans = parts.filter((part) => part.kind !== 'removed');
        }
      }
    }
  }
}

/**
 * Build unified diff hunks between the current manuscript text and a crash-recovery draft,
 * including CJK-aware intra-line spans for matched 1-to-1 modified paragraphs/lines.
 */
export function buildRecoveryDiff(
  baseText: string,
  draftText: string,
  contextLines = 2,
): RecoveryDiffResult {
  const normBase = baseText.replace(/\r\n?/g, '\n');
  const normDraft = draftText.replace(/\r\n?/g, '\n');
  if (normBase === normDraft) {
    return { hunks: [], addedLines: 0, removedLines: 0 };
  }

  const aLines = splitNormalizedLines(normBase);
  const bLines = splitNormalizedLines(normDraft);

  let prefixLen = 0;
  while (
    prefixLen < aLines.length
    && prefixLen < bLines.length
    && aLines[prefixLen] === bLines[prefixLen]
  ) {
    prefixLen++;
  }

  let suffixLen = 0;
  while (
    suffixLen < aLines.length - prefixLen
    && suffixLen < bLines.length - prefixLen
    && aLines[aLines.length - 1 - suffixLen] === bLines[bLines.length - 1 - suffixLen]
  ) {
    suffixLen++;
  }

  const aMid = aLines.slice(prefixLen, aLines.length - suffixLen);
  const bMid = bLines.slice(prefixLen, bLines.length - suffixLen);

  const ops: RecoveryDiffRow[] = [];

  for (let i = 0; i < prefixLen; i++) {
    ops.push({
      kind: 'context',
      oldLine: i + 1,
      newLine: i + 1,
      text: aLines[i],
    });
  }

  const m = aMid.length;
  const n = bMid.length;
  if (m > 0 || n > 0) {
    if ((m + 1) * (n + 1) <= MAX_LINE_DP_CELLS) {
      const stride = n + 1;
      const dp = new Uint32Array((m + 1) * stride);
      for (let i = m - 1; i >= 0; i--) {
        const rowOff = i * stride;
        const nextRowOff = (i + 1) * stride;
        for (let j = n - 1; j >= 0; j--) {
          if (aMid[i] === bMid[j]) {
            dp[rowOff + j] = dp[nextRowOff + j + 1] + 1;
          } else {
            const down = dp[nextRowOff + j];
            const right = dp[rowOff + j + 1];
            dp[rowOff + j] = down >= right ? down : right;
          }
        }
      }

      let i = 0;
      let j = 0;
      while (i < m && j < n) {
        if (aMid[i] === bMid[j]) {
          ops.push({
            kind: 'context',
            oldLine: prefixLen + i + 1,
            newLine: prefixLen + j + 1,
            text: aMid[i],
          });
          i++;
          j++;
        } else if (dp[(i + 1) * stride + j] >= dp[i * stride + j + 1]) {
          ops.push({
            kind: 'removed',
            oldLine: prefixLen + i + 1,
            newLine: null,
            text: aMid[i],
          });
          i++;
        } else {
          ops.push({
            kind: 'added',
            oldLine: null,
            newLine: prefixLen + j + 1,
            text: bMid[j],
          });
          j++;
        }
      }
      while (i < m) {
        ops.push({
          kind: 'removed',
          oldLine: prefixLen + i + 1,
          newLine: null,
          text: aMid[i],
        });
        i++;
      }
      while (j < n) {
        ops.push({
          kind: 'added',
          oldLine: null,
          newLine: prefixLen + j + 1,
          text: bMid[j],
        });
        j++;
      }
    } else {
      for (let i = 0; i < m; i++) {
        ops.push({
          kind: 'removed',
          oldLine: prefixLen + i + 1,
          newLine: null,
          text: aMid[i],
        });
      }
      for (let j = 0; j < n; j++) {
        ops.push({
          kind: 'added',
          oldLine: null,
          newLine: prefixLen + j + 1,
          text: bMid[j],
        });
      }
    }
  }

  for (let k = 0; k < suffixLen; k++) {
    ops.push({
      kind: 'context',
      oldLine: aLines.length - suffixLen + k + 1,
      newLine: bLines.length - suffixLen + k + 1,
      text: aLines[aLines.length - suffixLen + k],
    });
  }

  let addedLines = 0;
  let removedLines = 0;
  const ctx = Math.max(0, Math.floor(contextLines));
  const windows: Array<{ start: number; end: number }> = [];

  for (let idx = 0; idx < ops.length; idx++) {
    const row = ops[idx];
    if (row.kind === 'context') continue;
    if (row.kind === 'added') addedLines++;
    else removedLines++;

    const winStart = Math.max(0, idx - ctx);
    const winEnd = Math.min(ops.length - 1, idx + ctx);
    const last = windows[windows.length - 1];
    if (last && winStart <= last.end + 1) {
      if (winEnd > last.end) last.end = winEnd;
    } else {
      windows.push({ start: winStart, end: winEnd });
    }
  }

  const hunks: RecoveryDiffHunk[] = windows.map(({ start, end }) => {
    const rows = ops.slice(start, end + 1);
    attachInlineSpans(rows);

    let oldStart: number | null = null;
    let oldCount = 0;
    let newStart: number | null = null;
    let newCount = 0;

    for (const r of rows) {
      if (r.oldLine !== null) {
        if (oldStart === null) oldStart = r.oldLine;
        oldCount++;
      }
      if (r.newLine !== null) {
        if (newStart === null) newStart = r.newLine;
        newCount++;
      }
    }

    if (oldStart === null) {
      let prevOld = 0;
      for (let p = start - 1; p >= 0; p--) {
        if (ops[p].oldLine !== null) {
          prevOld = ops[p].oldLine!;
          break;
        }
      }
      oldStart = prevOld + 1;
    }

    if (newStart === null) {
      let prevNew = 0;
      for (let p = start - 1; p >= 0; p--) {
        if (ops[p].newLine !== null) {
          prevNew = ops[p].newLine!;
          break;
        }
      }
      newStart = prevNew + 1;
    }

    return { oldStart, oldCount, newStart, newCount, rows };
  });

  return { hunks, addedLines, removedLines };
}
