import type { Block, LineInfo, ParseResult, Segment } from "./types";

export interface Stripped {
  text: string;
  /** map[i] = offset in the source of output character i; -1 when it is not from the source (see plainWithMap). */
  map: number[];
}

/** The first character of the text without markers at or after source `offset`. */
export function plainIndex(p: Stripped, offset: number): number {
  let lo = 0;
  let hi = p.map.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (p.map[mid] < offset) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

const BLANK_RE = /^\s*$/;

/** First segment whose `to` is strictly greater than `pos`. */
function firstSegmentEndingAfter(segs: readonly Segment[], pos: number): number {
  let lo = 0;
  let hi = segs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (segs[mid].to <= pos) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Upper bound (exclusive) of offsets that a block's open/close line removal can drop. */
function blockDropEnd(lines: readonly LineInfo[], b: Block): number {
  const l = b.closeLine ?? b.openLine;
  return lines[l + 2]?.from ?? lines[l + 1]?.from ?? lines[l].to;
}

/** First block whose drop range can extend past `pos`. */
function firstBlockEndingAfter(lines: readonly LineInfo[], blocks: readonly Block[], pos: number): number {
  let lo = 0;
  let hi = blocks.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (blockDropEnd(lines, blocks[mid]) <= pos) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Whether `text` may hold markers. Every marker has `&&`, `@@` or a citation's `[@`; text without them strips to itself. */
export function mayHaveMarkers(text: string): boolean {
  return /&&|@@|\[@/.test(text);
}

/**
 * Remove Rakkan markers from `[from, to)` of the parsed text. Everything else
 * (other Markdown, code, math, comments) is kept byte for byte. Block lines are
 * removed together with their line break and one surrounding blank line.
 */
export function stripMarkers(r: ParseResult, from = 0, to = r.text.length): Stripped {
  const len = Math.max(0, to - from);
  if (len === 0) return { text: "", map: [] };
  const { text, lines, segments, blocks } = r;
  const drop = new Uint8Array(len);
  for (let i = firstSegmentEndingAfter(segments, from); i < segments.length; i++) {
    const s = segments[i];
    if (s.from >= to) break;
    if (s.role !== "mark") continue;
    const start = s.from < from ? from : s.from;
    const end = s.to > to ? to : s.to;
    for (let k = start; k < end; k++) drop[k - from] = 1;
    // The space that set a declaration apart from the info string goes with it.
    if (s.mark === "decl" && s.from > from && s.from > 0 && text[s.from - 1] === " ") {
      drop[s.from - 1 - from] = 1;
    }
  }
  for (let i = firstBlockEndingAfter(lines, blocks, from); i < blocks.length; i++) {
    const b = blocks[i];
    if (lines[b.openLine].to >= to) break;
    for (const l of [b.openLine, b.closeLine]) {
      if (l === null) continue;
      const line = lines[l];
      const next = lines[l + 1];
      if (!next) continue;
      const maxEnd = lines[l + 2] ? lines[l + 2].from : next.from;
      if (line.to >= to || maxEnd <= from) continue;
      const brStart = line.to < from ? from : line.to;
      const brEnd = next.from > to ? to : next.from;
      for (let k = brStart; k < brEnd; k++) drop[k - from] = 1; // the line break, \r\n, \r or \n
      if (next.from < to && lines[l + 2]) {
        const prev = lines[l - 1];
        const prevBlank = !prev || BLANK_RE.test(text.slice(prev.from, prev.to));
        const nextBlank = BLANK_RE.test(text.slice(next.from, next.to));
        if (prevBlank && nextBlank) {
          const blStart = next.from < from ? from : next.from;
          const blEnd = lines[l + 2].from > to ? to : lines[l + 2].from;
          for (let k = blStart; k < blEnd; k++) drop[k - from] = 1;
        }
      }
    }
  }
  let out = "";
  const map: number[] = [];
  for (let k = from; k < to; k++) {
    if (drop[k - from]) continue;
    out += text[k];
    map.push(k);
  }
  return { text: out, map };
}

/**
 * The content lines of the fenced block (code or formula) opened on
 * `fenceLine`, as source ranges. In a blockquote each range starts after the
 * quote markers (`> `) the fence line has, as the rendered block does.
 */
export function fenceLines(r: ParseResult, fenceLine: number): Array<{ from: number; to: number }> {
  const open = r.lines[fenceLine];
  const depth = /^[ \t]*(?:>[ \t]?)*/.exec(r.text.slice(open.from, open.to))![0].split(">").length - 1;
  const quote = new RegExp(`^(?:[ \\t]*>[ \\t]?){0,${depth}}`);
  const out: Array<{ from: number; to: number }> = [];
  for (let i = fenceLine + 1; i < r.lineContexts.length && r.lineContexts[i].codeFence === fenceLine; i++) {
    const { from, to } = r.lines[i];
    out.push({ from: depth ? from + quote.exec(r.text.slice(from, to))![0].length : from, to });
  }
  return out;
}

/**
 * The content of the fenced code block opened on `fenceLine`: as written, and
 * with the markers a declaration turned on removed. Null for an empty block.
 */
export function codeBlockText(r: ParseResult, fenceLine: number): { plain: string; raw: string } | null {
  const lines = fenceLines(r, fenceLine);
  if (!lines.length) return null;
  const { text, segments } = r;
  const plainParts: string[] = [];
  const rawParts: string[] = [];
  let segIdx = firstSegmentEndingAfter(segments, lines[0].from);
  for (let i = 0; i < lines.length; i++) {
    const { from, to } = lines[i];
    const rawLine = text.slice(from, to);
    rawParts.push(rawLine);
    while (segIdx < segments.length && segments[segIdx].to <= from) segIdx++;
    let pos = from;
    let linePlain = "";
    let hasMark = false;
    while (segIdx < segments.length && segments[segIdx].from < to) {
      const s = segments[segIdx];
      if (s.role === "mark") {
        hasMark = true;
        if (s.from > pos) linePlain += text.slice(pos, s.from);
        if (s.to > pos) pos = s.to;
      }
      if (s.to <= to) segIdx++;
      else break;
    }
    if (!hasMark) {
      plainParts.push(rawLine);
    } else {
      if (pos < to) linePlain += text.slice(pos, to);
      plainParts.push(linePlain);
    }
  }
  return { plain: plainParts.join("\n"), raw: rawParts.join("\n") };
}
