import type { TranscriptSegment } from "./types";

type TimedSegment = Pick<TranscriptSegment, "start_ms" | "end_ms">;

/**
 * Find the active item in a start-time-sorted, non-overlapping transcript.
 * Playback calls this several times per second, so keep lookup logarithmic.
 */
export function findActiveSegmentIndex(
  segments: readonly TimedSegment[],
  currentMs: number,
): number {
  let low = 0;
  let high = segments.length - 1;

  while (low <= high) {
    const middle = low + Math.floor((high - low) / 2);
    if (segments[middle].start_ms <= currentMs) {
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }

  if (high < 0) return -1;
  const candidate = segments[high];
  return currentMs < candidate.end_ms ? high : -1;
}

const DEFAULT_MAX_CLAUSE_UNITS = 22;

/**
 * Estimate visual character width in CJK-equivalent units (1 CJK char = 1 unit, ASCII = 0.52 unit).
 */
export function captionVisualUnits(text: string): number {
  let units = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    units += code <= 0x00ff ? 0.52 : 1;
  }
  return units;
}

// Natural spoken Chinese discourse boundaries where unpunctuated ASR runs can break cleanly.
const SPOKEN_BREAK_RE =
  /(?=(?:其实|但是|但|所以|因为|如果|或是|或者|而且|然后|那么|比方说|比如说|就是说|也就是说|等于你|你会发现|你往往|我们可以|他们|你们|这个是|这是一个|这个能量|上面我|这是什么|这是指|它有|对应在))/g;

function splitLongUnpunctuatedClause(clause: string, maxUnits: number): string[] {
  const trimmed = clause.trim();
  if (captionVisualUnits(trimmed) <= maxUnits) return [trimmed];

  // 1. Try breaking at natural spoken Chinese markers first.
  const parts = trimmed
    .split(SPOKEN_BREAK_RE)
    .map((s) => s.trim())
    .filter(Boolean);

  if (parts.length > 1) {
    const merged: string[] = [];
    let current = "";
    for (const part of parts) {
      if (!current) {
        current = part;
      } else if (captionVisualUnits(current + part) <= maxUnits) {
        current += part;
      } else {
        merged.push(...splitChunkByLength(current, maxUnits));
        current = part;
      }
    }
    if (current) {
      merged.push(...splitChunkByLength(current, maxUnits));
    }
    return merged;
  }

  return splitChunkByLength(trimmed, maxUnits);
}

function splitChunkByLength(text: string, maxUnits: number): string[] {
  const totalUnits = captionVisualUnits(text);
  if (totalUnits <= maxUnits) return [text];

  // If text has spaces (e.g. English), split by words.
  if (/\s/.test(text)) {
    const words = text.split(/\s+/).filter(Boolean);
    if (words.length > 1) {
      const lines: string[] = [];
      let cur = "";
      for (const w of words) {
        const next = cur ? `${cur} ${w}` : w;
        if ( cur && captionVisualUnits(next) > maxUnits) {
          lines.push(cur);
          cur = w;
        } else {
          cur = next;
        }
      }
      if (cur) lines.push(cur);
      return lines;
    }
  }

  // Balanced character chunks so we don't leave a 2-char orphan at the end.
  const numChunks = Math.ceil(totalUnits / maxUnits);
  const charsPerChunk = Math.ceil(text.length / numChunks);
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += charsPerChunk) {
    const slice = text.slice(i, i + charsPerChunk).trim();
    if (slice) chunks.push(slice);
  }
  return chunks;
}

/**
 * Split a potentially long transcript segment into single-line clauses (each <= maxUnits).
 */
export function splitIntoCaptionClauses(
  text: string,
  maxUnits = DEFAULT_MAX_CLAUSE_UNITS,
): string[] {
  const trimmed = text.trim();
  if (!trimmed) return [];
  // Keep LaTeX math formulas intact.
  if (/\\[([]|\$/.test(trimmed)) return [trimmed];
  if (captionVisualUnits(trimmed) <= maxUnits) return [trimmed];

  // Step 1: Split by sentence/clause punctuation.
  const rawClauses = trimmed
    .split(/[，,。！？!?；;：:\n]+/)
    .map((s) => s.trim())
    .filter(Boolean);

  // Step 2: Split any still-overlong unpunctuated clauses.
  const subClauses: string[] = [];
  for (const raw of rawClauses) {
    subClauses.push(...splitLongUnpunctuatedClause(raw, maxUnits));
  }

  // Step 3: Merge tiny fragments (< 5 units) with neighbor if combined <= maxUnits.
  const result: string[] = [];
  for (const clause of subClauses) {
    if (result.length > 0) {
      const prev = result[result.length - 1];
      if (
        (captionVisualUnits(prev) < 5 || captionVisualUnits(clause) < 4) &&
        captionVisualUnits(`${prev}，${clause}`) <= maxUnits
      ) {
        result[result.length - 1] = `${prev}，${clause}`;
        continue;
      }
    }
    result.push(clause);
  }

  return result.length > 0 ? result : [trimmed];
}

/**
 * Resolve the single-line caption clause active at `currentMs` within a segment's [start_ms, end_ms].
 */
export function resolveActiveCaptionText(
  segment: Pick<TranscriptSegment, "start_ms" | "end_ms" | "text">,
  currentMs: number,
  maxUnits = DEFAULT_MAX_CLAUSE_UNITS,
): string {
  const clauses = splitIntoCaptionClauses(segment.text, maxUnits);
  if (clauses.length <= 1) return clauses[0] ?? "";

  const weights = clauses.map((c) => Math.max(captionVisualUnits(c), 1));
  const totalWeight = weights.reduce((acc, w) => acc + w, 0);
  const duration = Math.max(segment.end_ms - segment.start_ms, 1);
  const progress = Math.min(
    0.999999,
    Math.max(0, (currentMs - segment.start_ms) / duration),
  );
  const targetWeight = progress * totalWeight;

  let cumulative = 0;
  for (let i = 0; i < clauses.length; i++) {
    cumulative += weights[i];
    if (targetWeight <= cumulative) {
      return clauses[i];
    }
  }
  return clauses[clauses.length - 1];
}

