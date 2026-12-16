import { parseLine, scanInline, type LineCtx, type LineResult } from "./inline";
import { parseSignature, signatureLabel } from "./signature";
import { lineSyntax } from "./syntax";
import type {
  Attr,
  Block,
  Claim,
  Diagnostic,
  LineContext,
  LineInfo,
  MarkType,
  ParseResult,
  Role,
  Segment,
  Stats,
} from "./types";

const HUMAN: Attr = Object.freeze({ kind: "human", explicit: false });

type LineType =
  | "meta"
  | "fence" // opening or closing fence line
  | "code" // content of a fenced code block
  | "plain" // math block lines
  | "block-open"
  | "block-close"
  | "prose";

interface LineStruct {
  type: LineType;
  block: number | null;
  inComment: boolean;
  amp: number; // declared marker lengths inside code
  at: number;
  /** For code lines: the line of the opening fence. */
  fenceLine?: number;
  /** For fence lines: [from, to) ranges of declaration words. */
  decls?: Array<[number, number]>;
  quoteKey?: string;
  /** Length of the `>` container prefix to treat as syntax. */
  prefix: number;
  /** For the last line of a cited blockquote: where `[@key]` sits. */
  citeLine?: [number, number];
}

const FENCE_RE = /^(`{3,}|~{3,})([^]*)$/; // U+2028 ends no line, so `.` would miss it
/** The key runs to the first whitespace, less one colon at its end (SPEC §4.3), so `@doe:2006: …` defines `doe:2006`. */
const DEF_RE = /^(?:[-*+]\s+)?@([^\s[\]]+):\s+(.*)$/;
const BLANK_RE = /^\s*$/;

/** Leading whitespace and `>` markers (blockquotes, callouts, list indentation). */
function containerPrefix(line: string): number {
  let i = 0;
  while (i < line.length) {
    const c = line[i];
    if (c === " " || c === "\t" || c === ">") i++;
    else break;
  }
  return i;
}

/** Only the `>` part, plus one following space, for display as syntax. */
function quotePrefix(line: string): number {
  let i = 0;
  while (i < 3 && line[i] === " ") i++;
  if (line[i] !== ">") return 0;
  while (i < line.length && (line[i] === ">" || line[i] === " " || line[i] === "\t")) i++;
  return i;
}

/** `&& sig` → opener, `&&` → closer, else null. Up to 3 spaces of indent. */
export function blockLine(line: string): { type: "open"; sig: string } | { type: "close" } | null {
  let i = 0;
  while (i < 3 && line[i] === " ") i++;
  if (line[i] !== "&" || line[i + 1] !== "&" || line[i + 2] === "&") return null;
  const rest = line.slice(i + 2);
  if (BLANK_RE.test(rest)) return { type: "close" };
  if (rest[0] !== " " && rest[0] !== "\t" && rest[0] !== "\u3000") return null;
  if (pairIn(rest)) return null;
  return { type: "open", sig: unescapePairs(rest.trim()) };
}

/** `\&&` reads `&&`; every other backslash stays as written. */
function unescapePairs(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\" && s[i + 1] === "&" && s[i + 2] === "&") continue;
    out += s[i];
    if (s[i] === "\\") out += s[++i] ?? "";
  }
  return out;
}

/** Whether `s` holds `&&` (or a longer run) that no backslash escapes, read as in prose (SPEC §3.1). */
function pairIn(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (s[i] === "\\") {
      if (s[i + 1] === "&") while (s[i + 1] === "&") i++;
      else i++;
    } else if (s[i] === "&" && s[i + 1] === "&") return true;
  }
  return false;
}

/** What isn't counted (SPEC \u00a77): whitespace, and characters that show nothing (a BOM, zero-width spaces, joiners). */
export const UNCOUNTED = /^[\p{White_Space}\p{Default_Ignorable_Code_Point}]$/u;

let codePointsCalls = 0;
let fullParseCalls = 0;

/** @internal Counters used by performance regression tests. */
export const _perfCounters = {
  get codePoints() {
    return codePointsCalls;
  },
  get fullParse() {
    return fullParseCalls;
  },
  reset() {
    codePointsCalls = 0;
    fullParseCalls = 0;
  },
};

function codePoints(s: string, from: number, to: number): number {
  codePointsCalls++;
  let count = 0;
  for (let i = from; i < to; ) {
    const cp = s.codePointAt(i)!;
    const len = cp > 0xffff ? 2 : 1;
    const ch = len === 1 ? s[i] : s.slice(i, i + 2);
    if (!UNCOUNTED.test(ch)) count++;
    i += len;
  }
  return count;
}

function emptyStats(): Stats {
  return { human: 0, ai: 0, quote: 0, aiByAuthor: {}, quoteByKey: {} };
}

/** Minimal line-accessible document interface (satisfied by CodeMirror 6 `Text`). */
export interface DocLike {
  readonly length: number;
  readonly lines: number;
  line(n: number): { readonly from: number; readonly to: number; readonly text: string };
  lineAt(pos: number): { readonly number: number; readonly from: number; readonly to: number; readonly text: string };
  sliceString(from: number, to?: number): string;
  toString(): string;
}

/** A changed range in old/new document coordinates. */
export interface ChangedRange {
  fromA: number;
  toA: number;
  fromB: number;
  toB: number;
}

interface FenceState {
  readonly char: string;
  readonly len: number;
  readonly amp: number;
  readonly at: number;
  readonly line: number;
}

interface PassAState {
  readonly fence: FenceState | null;
  readonly math: boolean;
  readonly mathAt: number;
  readonly mathLine: number;
  readonly inComment: boolean;
  readonly openBlock: number | null;
}

interface LineStats {
  human: number;
  aiBlock: number;
  aiByKey: Record<string, number> | null;
  quoteByKey: Record<string, number> | null;
}

interface ParseMeta {
  doc: DocLike | null;
  text: string | null;
  textLength: number;
  bodyEnd: number;
  defStart: number;
  lastContentLine: number;
  firstLineIsFrontmatterOpener: boolean;
  hasUnclosedBlock: boolean;
  hasUnclosedFence: boolean;
  unclosedFenceLine: number;
  structs: LineStruct[];
  endStates: PassAState[];
  blockAttr: Attr[];
  lineStats: Array<LineStats | null>;
  stats: Stats | null;
}

const metas = new WeakMap<ParseResult, ParseMeta>();

/** Slice `[from, to)` from a ParseResult without flattening a CM6 rope when available. */
export function sliceResult(r: ParseResult, from: number, to: number): string {
  const m = metas.get(r);
  if (m?.doc) return m.doc.sliceString(from, to);
  return r.text.slice(from, to);
}

function lineTextOf(m: ParseMeta, r: ParseResult, idx: number): string {
  if (m.doc) return m.doc.line(idx + 1).text;
  const l = r.lines[idx];
  return (m.text ?? r.text).slice(l.from, l.to);
}

function firstIndexFromGte(arr: ReadonlyArray<{ from: number }>, target: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid].from < target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function firstIndexFromGt(arr: ReadonlyArray<{ from: number }>, target: number): number {
  let lo = 0;
  let hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid].from <= target) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function lineIndexAt(lines: ReadonlyArray<LineInfo>, pos: number): number {
  let lo = 0;
  let hi = lines.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lines[mid].from <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function computeLineStats(
  r: ParseResult,
  m: ParseMeta,
  lineIdx: number,
  segStart: number,
): { stats: LineStats; nextSeg: number } {
  const line = r.lines[lineIdx];
  const segs = r.segments;
  let i = segStart;
  while (i < segs.length && segs[i].from < line.from) i++;
  let human = 0;
  let aiBlock = 0;
  let aiByKey: Record<string, number> | null = null;
  let quoteByKey: Record<string, number> | null = null;
  let lineStr: string | null = null;
  while (i < segs.length && segs[i].from < line.to) {
    const s = segs[i++];
    if (s.role !== "text") continue;
    if (lineStr === null) lineStr = lineTextOf(m, r, lineIdx);
    const n = codePoints(lineStr, s.from - line.from, s.to - line.from);
    if (!n) continue;
    const a = s.attr;
    if (a.kind === "human") human += n;
    else if (a.kind === "ai") {
      if (a.key) {
        const label = `@${a.key}`;
        if (!aiByKey) aiByKey = {};
        aiByKey[label] = (aiByKey[label] ?? 0) + n;
      } else if (a.block !== undefined) {
        aiBlock += n;
      } else {
        if (!aiByKey) aiByKey = {};
        aiByKey["AI"] = (aiByKey["AI"] ?? 0) + n;
      }
    } else {
      const k = a.key ?? "";
      if (!quoteByKey) quoteByKey = {};
      quoteByKey[k] = (quoteByKey[k] ?? 0) + n;
    }
  }
  return { stats: { human, aiBlock, aiByKey, quoteByKey }, nextSeg: i };
}

function materializeStats(r: ParseResult, m: ParseMeta): Stats {
  if (m.stats) return m.stats;
  const stats = emptyStats();
  const N = r.lines.length;
  const blockLabels = r.blocks.map((b) => signatureLabel(b.signature));
  let segCursor = 0;
  for (let i = 0; i < N; i++) {
    let ls = m.lineStats[i];
    if (ls === null) {
      if (segCursor < r.segments.length && r.segments[segCursor].from < r.lines[i].from) {
        segCursor = firstIndexFromGte(r.segments, r.lines[i].from);
      }
      const res = computeLineStats(r, m, i, segCursor);
      ls = res.stats;
      segCursor = res.nextSeg;
      m.lineStats[i] = ls;
    }
    stats.human += ls.human;
    if (ls.aiBlock) {
      stats.ai += ls.aiBlock;
      const bIdx = m.structs[i].block;
      const label = bIdx !== null ? blockLabels[bIdx] : "AI";
      stats.aiByAuthor[label] = (stats.aiByAuthor[label] ?? 0) + ls.aiBlock;
    }
    if (ls.aiByKey) {
      for (const label in ls.aiByKey) {
        const n = ls.aiByKey[label];
        stats.ai += n;
        stats.aiByAuthor[label] = (stats.aiByAuthor[label] ?? 0) + n;
      }
    }
    if (ls.quoteByKey) {
      for (const k in ls.quoteByKey) {
        const n = ls.quoteByKey[k];
        stats.quote += n;
        stats.quoteByKey[k] = (stats.quoteByKey[k] ?? 0) + n;
      }
    }
  }
  m.stats = stats;
  return stats;
}

function makeParseResult(
  fields: Omit<ParseResult, "text" | "stats">,
  meta: ParseMeta,
): ParseResult {
  const result = {
    get text(): string {
      if (meta.text === null) meta.text = meta.doc ? meta.doc.toString() : "";
      return meta.text;
    },
    lines: fields.lines,
    lineContexts: fields.lineContexts,
    segments: fields.segments,
    spans: fields.spans,
    claims: fields.claims,
    blocks: fields.blocks,
    diagnostics: fields.diagnostics,
    definitions: fields.definitions,
    get stats(): Stats {
      return materializeStats(result, meta);
    },
    bodyStart: fields.bodyStart,
  };
  metas.set(result, meta);
  return result;
}

function isQuotedStruct(st: LineStruct, text: string): boolean {
  if (st.inComment) return false;
  if (st.type === "prose") return st.prefix > 0;
  return (st.type === "fence" || st.type === "code" || st.type === "plain") && quotePrefix(text) > 0;
}

export class Parser {
  private memo = new Map<string, LineResult>();
  private commentMemo = new Map<string, boolean>();
  private syntaxMemo = new Map<string, Array<[number, number]>>();

  /** Drop cached line results (they are rebuilt on demand). */
  clear() {
    this.memo.clear();
    this.commentMemo.clear();
    this.syntaxMemo.clear();
  }

  private parseLineCached(text: string, ctx: LineCtx): LineResult {
    const key =
      `${ctx.mode}|${ctx.pair}|${ctx.base.kind}|${ctx.base.key ?? ""}|${ctx.base.block ?? ""}|` +
      `${ctx.ampLen}|${ctx.atLen}|${ctx.inComment ? 1 : 0}\u0000${text}`;
    let r = this.memo.get(key);
    if (!r) {
      if (this.memo.size > 50000) this.memo.clear();
      r = parseLine(text, ctx);
      this.memo.set(key, r);
    }
    return r;
  }

  private endsInComment(text: string, inComment: boolean): boolean {
    if (!inComment && !text.includes("%%")) return false;
    if (inComment && !text.includes("%%")) return true;
    const key = (inComment ? "1" : "0") + text;
    let r = this.commentMemo.get(key);
    if (r === undefined) {
      if (this.commentMemo.size > 20000) this.commentMemo.clear();
      r = scanInline(text, { ampLen: 2, atLen: 2, prose: true, inComment }).endsInComment;
      this.commentMemo.set(key, r);
    }
    return r;
  }

  private lineSyntaxCached(content: string): Array<[number, number]> {
    let r = this.syntaxMemo.get(content);
    if (r === undefined) {
      if (this.syntaxMemo.size > 20000) this.syntaxMemo.clear();
      r = lineSyntax(content);
      this.syntaxMemo.set(content, r);
    }
    return r;
  }

  private parseFull(lines: LineInfo[], lineText: string[], doc: DocLike | null, rawText: string | null, textLength: number): ParseResult {
    fullParseCalls++;
    const N = lines.length;
    const diagnostics: Diagnostic[] = [];
    const diag = (line: number, from: number, to: number, code: Diagnostic["code"], message: string) =>
      diagnostics.push({ line, from, to, code, message });

    // ── Global regions: frontmatter, iA annotation block, trailing definitions ──
    const firstLineIsFrontmatterOpener = N > 0 && lineText[0].trimEnd() === "---";
    let bodyStart = 0;
    if (N > 1 && firstLineIsFrontmatterOpener) {
      for (let i = 1; i < N; i++) {
        const t = lineText[i].trimEnd();
        if (t === "---" || t === "...") {
          bodyStart = i + 1;
          break;
        }
      }
    }
    let bodyEnd = N;
    for (let i = N - 2; i >= bodyStart; i--) {
      if (lineText[i].trimEnd() === "---" && lineText[i + 1].startsWith("Annotations:")) {
        bodyEnd = i;
        break;
      }
    }
    const definitions: Record<string, string> = {};
    let defStart = bodyEnd;
    {
      let i = bodyEnd - 1;
      let sawDef = false;
      while (i >= bodyStart) {
        const t = lineText[i];
        if (BLANK_RE.test(t)) {
          i--;
          continue;
        }
        const m = DEF_RE.exec(t);
        if (!m) break;
        sawDef = true;
        definitions[m[1]] ??= m[2].trim();
        defStart = i;
        i--;
      }
      if (!sawDef) defStart = bodyEnd;
    }
    let lastContentLine = -1;
    for (let i = defStart - 1; i >= bodyStart; i--) {
      if (!BLANK_RE.test(lineText[i])) {
        lastContentLine = i;
        break;
      }
    }

    // ── Pass A: structure ──
    const structs = new Array<LineStruct>(N);
    const endStates = new Array<PassAState>(N);
    const blocks: Block[] = [];
    let fence: FenceState | null = null;
    let math = false;
    // A math block that declares `@@` after a LaTeX comment sign (`$$ %@@`) takes islands, like a declared code block.
    let mathAt = 0;
    let mathLine = -1;
    let inComment = false;
    let open: Block | null = null;

    const closeBlock = (lastLine: number, closeLine: number | null) => {
      if (!open) return;
      open.lastLine = lastLine;
      open.closeLine = closeLine;
      open.to = lines[lastLine].to;
      open = null;
    };

    const snapState = (): PassAState => ({
      fence,
      math,
      mathAt,
      mathLine,
      inComment,
      openBlock: open ? open.index : null,
    });

    for (let i = 0; i < N; i++) {
      const t = lineText[i];
      const base: LineStruct = { type: "prose", block: open?.index ?? null, inComment, amp: 0, at: 0, prefix: 0 };
      if (i < bodyStart || i >= defStart) {
        structs[i] = { ...base, type: "meta", block: null };
        endStates[i] = snapState();
        continue;
      }

      if (fence) {
        const rest = t.slice(containerPrefix(t));
        const m = FENCE_RE.exec(rest);
        if (m && m[1][0] === fence.char && m[1].length >= fence.len && BLANK_RE.test(m[2])) {
          structs[i] = { ...base, type: "fence" };
          fence = null;
        } else {
          structs[i] = { ...base, type: "code", amp: fence.amp, at: fence.at, fenceLine: fence.line };
        }
        endStates[i] = snapState();
        continue;
      }

      if (math) {
        if (mathAt && t.slice(containerPrefix(t)).trim() === "$$") {
          structs[i] = { ...base, type: "fence" };
          math = false;
          mathAt = 0;
          endStates[i] = snapState();
          continue;
        }
        structs[i] = mathAt ? { ...base, type: "code", amp: 0, at: mathAt, fenceLine: mathLine } : { ...base, type: "plain" };
        if (t.includes("$$")) {
          math = false;
          mathAt = 0;
        }
        endStates[i] = snapState();
        continue;
      }

      if (inComment) {
        structs[i] = { ...base };
        inComment = this.endsInComment(t, true);
        endStates[i] = snapState();
        continue;
      }

      const bl = blockLine(t);
      if (bl?.type === "open") {
        if (open) {
          diag(i, lines[i].from, lines[i].to, "implicit-close", "上一个 AI 块缺少结尾 &&，已在此处结束");
          closeBlock(i - 1, null);
        }
        const b: Block = {
          index: blocks.length,
          signature: parseSignature(bl.sig),
          openLine: i,
          closeLine: null,
          lastLine: N - 1,
          from: lines[i].from,
          to: lines[N - 1].to,
        };
        blocks.push(b);
        open = b;
        structs[i] = { ...base, type: "block-open", block: b.index };
        endStates[i] = snapState();
        continue;
      }
      if (bl?.type === "close") {
        if (open) {
          structs[i] = { ...base, type: "block-close", block: open.index };
          closeBlock(i, i);
        } else {
          diag(i, lines[i].from, lines[i].to, "lone-closer", "此 && 之前没有带署名的开头，按原样显示");
          structs[i] = { ...base };
        }
        endStates[i] = snapState();
        continue;
      }

      const cp = containerPrefix(t);
      const rest = t.slice(cp);
      const fm = FENCE_RE.exec(rest);
      if (fm && !(fm[1][0] === "`" && fm[2].includes("`"))) {
        const info = fm[2];
        let amp = 0;
        let at = 0;
        const decls: Array<[number, number]> = [];
        const infoStart = cp + fm[1].length;
        const wordRe = /\S+/g;
        let wm: RegExpExecArray | null;
        while ((wm = wordRe.exec(info))) {
          const w = wm[0];
          if (/^&{2,}$/.test(w)) amp = w.length;
          else if (/^@{2,}$/.test(w)) at = w.length;
          else continue;
          decls.push([infoStart + wm.index, infoStart + wm.index + w.length]);
        }
        fence = { char: fm[1][0], len: fm[1].length, amp, at, line: i };
        structs[i] = { ...base, type: "fence", decls };
        endStates[i] = snapState();
        continue;
      }

      if (rest.startsWith("$$") && rest.indexOf("$$", 2) < 0) {
        math = true;
        const md = /^\$\$[ \t]*(%(@{2,}))[ \t]*$/.exec(rest);
        if (md) {
          mathAt = md[2].length;
          mathLine = i;
          const start = cp + rest.indexOf("%");
          structs[i] = { ...base, type: "fence", decls: [[start, start + md[1].length]] };
        } else structs[i] = { ...base, type: "plain" };
        endStates[i] = snapState();
        continue;
      }

      structs[i] = { ...base, prefix: quotePrefix(t) };
      inComment = this.endsInComment(t, false);
      endStates[i] = snapState();
    }

    const hasUnclosedFence = fence !== null;
    const unclosedFenceLine = fence ? fence.line : -1;
    if (fence) {
      const l = fence.line;
      diag(l, lines[l].from, lines[l].to, "unclosed-fence", "代码围栏未闭合：其后的署名标记全部失效");
    }

    const hasUnclosedBlock = open !== null;
    if (open) {
      // An opener that never gets closed stays literal.
      const b = open;
      diag(b.openLine, lines[b.openLine].from, lines[b.openLine].to, "unclosed-block", "AI 块缺少结尾 &&，按原样显示");
      blocks.pop();
      structs[b.openLine] = { ...structs[b.openLine], type: "prose", block: null, prefix: 0 };
      for (let i = b.openLine; i < N; i++) if (structs[i].block === b.index) structs[i].block = null;
      open = null;
    }

    for (const b of blocks) {
      for (const l of [b.openLine, b.closeLine]) {
        if (l === null) continue;
        // No table can swallow a line right below the frontmatter, so it needs no blank line above.
        const prevBad = l > bodyStart && !BLANK_RE.test(lineText[l - 1]);
        const nextBad = l < N - 1 && !BLANK_RE.test(lineText[l + 1]);
        if (prevBad || nextBad) {
          diag(l, lines[l].from, lines[l].to, "blank-line", "&& 所在行的前后需各有一个空行");
        }
      }
    }

    // ── Pass B: blockquotes whose last line is `[@key]` ──
    // Code and math inside the blockquote belong to it too.
    const quoted = (k: number) => isQuotedStruct(structs[k], lineText[k]);
    const claims: Claim[] = [];
    for (let i = 0; i < N; i++) {
      if (!quoted(i)) continue;
      let j = i;
      while (j + 1 < N && quoted(j + 1)) j++;
      const content = lineText[j].slice(structs[j].prefix);
      const m = structs[j].type === "prose" ? /^\[@([^\s[\]]+)\]\s*$/.exec(content) : null;
      if (m && j > i) {
        const from = structs[j].prefix;
        structs[j].citeLine = [from, from + m[0].trimEnd().length];
        // A `[@key]` line in an AI block is the model's: a claim, and the lines stay the block's (SPEC §4.4).
        if (structs[j].block !== null) {
          const cite = lines[j].from + from;
          claims.push({ from: lines[i].from, to: lines[j - 1].to, key: m[1], cite: { from: cite, to: cite + m[1].length + 3 } });
        } else for (let k = i; k <= j; k++) structs[k].quoteKey = m[1];
      }
      i = j;
    }

    // ── Pass C: inline ──
    const segments: Segment[] = [];
    const spans: ParseResult["spans"] = [];
    const blockAttr = blocks.map((b) => Object.freeze({ kind: "ai", block: b.index, explicit: false }) as Attr);
    const lineContexts = new Array<LineContext>(N);

    for (let i = 0; i < N; i++) {
      this.emitLine(i, lines[i], lineText[i], structs[i], blockAttr, lineContexts, segments, spans, claims, diagnostics);
    }

    diagnostics.sort((a, b) => a.from - b.from);
    claims.sort((x, y) => x.from - y.from);

    const lineStats = new Array<LineStats | null>(N).fill(null);
    const meta: ParseMeta = {
      doc,
      text: rawText,
      textLength,
      bodyEnd,
      defStart,
      lastContentLine,
      firstLineIsFrontmatterOpener,
      hasUnclosedBlock,
      hasUnclosedFence,
      unclosedFenceLine,
      structs,
      endStates,
      blockAttr,
      lineStats,
      stats: null,
    };
    return makeParseResult({ lines, lineContexts, segments, spans, claims, blocks, diagnostics, definitions, bodyStart }, meta);
  }

  private emitLine(
    i: number,
    line: LineInfo,
    t: string,
    st: LineStruct,
    blockAttr: Attr[],
    lineContexts: LineContext[],
    segments: Segment[],
    spans: ParseResult["spans"],
    claims: Claim[],
    diagnostics: Diagnostic[],
  ) {
    const push = (from: number, to: number, role: Role, attr: Attr, mark?: MarkType) => {
      if (to <= from) return;
      const s: Segment = { from, to, role, attr };
      if (mark) s.mark = mark;
      segments.push(s);
    };
    const { from, to } = line;
    const outer = st.block !== null ? blockAttr[st.block] : HUMAN;
    // Code, math and fences in a cited blockquote take the quote's author, as its prose does.
    const base: Attr =
      st.quoteKey !== undefined && st.type !== "prose"
        ? { kind: "quote", key: st.quoteKey, explicit: true, ...(st.block !== null ? { block: st.block } : {}) }
        : outer;
    // The `> ` before a code or math line is syntax, as it is before prose.
    const qp = st.type === "code" || st.type === "plain" ? quotePrefix(t) : 0;
    const blockPair = st.block !== null ? "ai-block" : "human";
    // Declared code in a cited blockquote follows the quote's rules: `@@` marks the person's own words.
    const codePair = st.quoteKey !== undefined ? "quote" : blockPair;
    lineContexts[i] = {
      mode: st.type === "prose" && !st.citeLine ? "prose" : st.type === "code" && (st.amp || st.at) ? "code" : "other",
      base: st.type === "meta" ? HUMAN : base,
      pair: codePair,
      prefix: 0,
      inComment: st.inComment,
      ampLen: st.type === "code" ? st.amp : 2,
      atLen: st.type === "code" ? st.at : 2,
      ...(st.fenceLine !== undefined ? { codeFence: st.fenceLine } : {}),
    };
    switch (st.type) {
      case "meta":
        push(from, to, "meta", HUMAN);
        return;
      case "block-open":
        push(from, to, "mark", base, "block-open");
        return;
      case "block-close":
        push(from, to, "mark", base, "block-close");
        return;
      case "fence": {
        let p = from;
        for (const [a, b] of st.decls ?? []) {
          push(p, from + a, "syntax", base);
          push(from + a, from + b, "mark", base, "decl");
          p = from + b;
        }
        push(p, to, "syntax", base);
        return;
      }
      case "plain":
        push(from, from + qp, "syntax", base);
        push(from + qp, to, "text", base);
        return;
      case "code": {
        if (st.amp === 0 && st.at === 0) {
          push(from, from + qp, "syntax", base);
          push(from + qp, to, "text", base);
          return;
        }
        push(from, from + qp, "syntax", base);
        const r = this.parseLineCached(t.slice(qp), {
          base,
          pair: codePair,
          mode: "code",
          ampLen: st.amp,
          atLen: st.at,
          inComment: false,
        });
        const o = from + qp;
        for (const s of r.segments) push(o + s.from, o + s.to, s.role, s.attr, s.mark);
        for (const s of r.spans) spans.push({ ...s, from: o + s.from, to: o + s.to, contentFrom: o + s.contentFrom, contentTo: o + s.contentTo });
        return;
      }
      case "prose": {
        let lineBase = base;
        let pair: LineCtx["pair"] = st.block !== null ? "ai-block" : "human";
        if (st.quoteKey !== undefined) {
          lineBase = { kind: "quote", key: st.quoteKey, explicit: true };
          if (st.block !== null) lineBase.block = st.block;
          pair = "quote";
        }
        const pre = st.inComment ? 0 : st.prefix;
        lineContexts[i].base = lineBase;
        lineContexts[i].pair = pair;
        lineContexts[i].prefix = pre;
        push(from, from + pre, "syntax", lineBase);
        if (st.citeLine) {
          push(from + st.citeLine[0], from + st.citeLine[1], "mark", lineBase, "cite");
          push(from + st.citeLine[1], to, "text", lineBase);
          return;
        }
        const content = t.slice(pre);
        const r = this.parseLineCached(content, {
          base: lineBase,
          pair,
          mode: "prose",
          ampLen: 2,
          atLen: 2,
          inComment: st.inComment,
        });
        const o = from + pre;
        // Leaders, table pipes and delimiter rows are syntax: not counted, no one's (§7).
        const cuts = st.inComment ? [] : this.lineSyntaxCached(content);
        for (const s of r.segments) {
          if (s.role !== "text" || !cuts.length) {
            push(o + s.from, o + s.to, s.role, s.attr, s.mark);
            continue;
          }
          let at = s.from;
          for (const [a, b] of cuts) {
            if (b <= at || a >= s.to) continue;
            if (a > at) push(o + at, o + a, "text", s.attr);
            at = Math.min(b, s.to);
            push(o + Math.max(a, s.from), o + at, "syntax", s.attr);
          }
          if (at < s.to) push(o + at, o + s.to, "text", s.attr);
        }
        for (const s of r.spans) spans.push({ ...s, from: o + s.from, to: o + s.to, contentFrom: o + s.contentFrom, contentTo: o + s.contentTo });
        for (const c of r.claims) claims.push({ ...c, from: o + c.from, to: o + c.to, cite: { from: o + c.cite.from, to: o + c.cite.to } });
        for (const d of r.diagnostics) diagnostics.push({ line: i, from: o + d.from, to: o + d.to, code: d.code, message: d.message });
        return;
      }
    }
  }

  parse(text: string): ParseResult {
    // A line ends at \r\n, \r or \n, as in CommonMark; the text itself is left as it is.
    const lines: LineInfo[] = [];
    const lineText: string[] = [];
    const eol = /\r\n?|\n/g;
    let offset = 0;
    for (let m = eol.exec(text); ; m = eol.exec(text)) {
      const end = m ? m.index : text.length;
      lines.push({ from: offset, to: end });
      lineText.push(text.slice(offset, end));
      if (!m) break;
      offset = end + m[0].length;
    }
    return this.parseFull(lines, lineText, null, text, text.length);
  }

  parseDoc(doc: DocLike): ParseResult {
    const N = doc.lines;
    const lines = new Array<LineInfo>(N);
    const lineText = new Array<string>(N);
    for (let i = 0; i < N; i++) {
      const l = doc.line(i + 1);
      lines[i] = { from: l.from, to: l.to };
      lineText[i] = l.text;
    }
    return this.parseFull(lines, lineText, doc, null, doc.length);
  }

  /**
   * Incrementally update a previous `ParseResult` using changed ranges and line-level document access.
   * Falls back to `parseDoc(newDoc)` when edits touch global regions or unclosed blocks.
   */
  update(prev: ParseResult, changes: readonly ChangedRange[], newDoc: DocLike): ParseResult {
    const prevMeta = metas.get(prev);
    if (!prevMeta || !changes.length) return this.parseDoc(newDoc);
    if (prevMeta.hasUnclosedBlock) return this.parseDoc(newDoc);

    const oldN = prev.lines.length;
    const newN = newDoc.lines;
    const lineDelta = newN - oldN;
    const charDelta = newDoc.length - prevMeta.textLength;

    let minFromA = Infinity;
    let maxToA = -1;
    let minFromB = Infinity;
    let maxToB = -1;
    for (const c of changes) {
      if (c.fromA < minFromA) minFromA = c.fromA;
      if (c.toA > maxToA) maxToA = c.toA;
      if (c.fromB < minFromB) minFromB = c.fromB;
      if (c.toB > maxToB) maxToB = c.toB;
    }

    const firstChangedOld = lineIndexAt(prev.lines, Math.min(minFromA, prevMeta.textLength));
    const lastChangedOld = lineIndexAt(prev.lines, Math.min(maxToA, prevMeta.textLength));
    const firstChangedNew = newDoc.lineAt(Math.min(minFromB, newDoc.length)).number - 1;
    const lastChangedNew = newDoc.lineAt(Math.min(maxToB, newDoc.length)).number - 1;

    // ── Global region fallbacks ──
    const bodyStart = prev.bodyStart;
    if (
      firstChangedOld === 0 ||
      firstChangedNew === 0 ||
      firstChangedOld < bodyStart ||
      (bodyStart === 0 && prevMeta.firstLineIsFrontmatterOpener)
    ) {
      return this.parseDoc(newDoc);
    }

    if (prevMeta.hasUnclosedFence && lastChangedOld >= prevMeta.unclosedFenceLine) {
      return this.parseDoc(newDoc);
    }

    // iA annotation block: touching near bodyEnd or creating `---\nAnnotations:`
    if (lastChangedOld >= prevMeta.bodyEnd - 1 && prevMeta.bodyEnd < oldN) {
      return this.parseDoc(newDoc);
    }
    const newBodyEnd = prevMeta.bodyEnd + lineDelta;
    const newDefStart = prevMeta.defStart + lineDelta;

    // Trailing definitions: touching existing definitions
    if (prevMeta.defStart < prevMeta.bodyEnd && lastChangedOld >= prevMeta.defStart) {
      return this.parseDoc(newDoc);
    }

    // Check edited lines (and immediate neighbors) for iA block or DEF_RE triggers
    const checkStart = Math.max(bodyStart, firstChangedNew - 1);
    const checkEnd = Math.min(newN - 1, lastChangedNew + 1);
    for (let i = checkStart; i <= checkEnd; i++) {
      const t = newDoc.line(i + 1).text;
      if (t.trimEnd() === "---" && i + 1 < newN && newDoc.line(i + 2).text.startsWith("Annotations:")) {
        return this.parseDoc(newDoc);
      }
      if (i >= firstChangedNew && i <= lastChangedNew && DEF_RE.test(t)) {
        return this.parseDoc(newDoc);
      }
    }

    // If the edit touched at or after the last non-blank body line, verify it didn't expose a trailing definition
    let newLastContentLine = prevMeta.lastContentLine;
    if (lastChangedOld >= prevMeta.lastContentLine) {
      newLastContentLine = -1;
      for (let i = newDefStart - 1; i >= bodyStart; i--) {
        const t = newDoc.line(i + 1).text;
        if (BLANK_RE.test(t)) continue;
        if (DEF_RE.test(t)) return this.parseDoc(newDoc);
        newLastContentLine = i;
        break;
      }
    } else if (lastChangedOld < prevMeta.lastContentLine) {
      newLastContentLine = prevMeta.lastContentLine + lineDelta;
    }

    // ── Expand dirty window upward ──
    // Include one line above for `blank-line` diagnostics, then expand over any preceding quoted lines for Pass B.
    let dirtyStart = Math.max(bodyStart, firstChangedOld - 1);
    while (dirtyStart > bodyStart && isQuotedStruct(prevMeta.structs[dirtyStart - 1], lineTextOf(prevMeta, prev, dirtyStart - 1))) {
      dirtyStart--;
    }

    // ── Pass A on dirty window, expanding downward until state matches prev ──
    const minEndNew = Math.min(newDefStart - 1, lastChangedNew + 1);
    if (dirtyStart > newDefStart - 1) return this.parseDoc(newDoc);

    const enterState: PassAState =
      dirtyStart > 0
        ? prevMeta.endStates[dirtyStart - 1]
        : { fence: null, math: false, mathAt: 0, mathLine: -1, inComment: false, openBlock: null };

    // Blocks strictly before dirtyStart
    let blocksBeforeCount = 0;
    {
      let lo = 0;
      let hi = prev.blocks.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (prev.blocks[mid].openLine < dirtyStart) lo = mid + 1;
        else hi = mid;
      }
      blocksBeforeCount = lo;
    }

    let open: Block | null = null;
    let clonedOpenBlock: Block | null = null;
    if (enterState.openBlock !== null) {
      const orig = prev.blocks[enterState.openBlock];
      clonedOpenBlock = { ...orig };
      open = clonedOpenBlock;
    }

    let fence: FenceState | null = enterState.fence;
    let math = enterState.math;
    let mathAt = enterState.mathAt;
    let mathLine = enterState.mathLine;
    let inComment = enterState.inComment;

    const blocksMid: Block[] = [];
    const midLines: LineInfo[] = [];
    const midTexts: string[] = [];
    const midStructs: LineStruct[] = [];
    const midEndStates: PassAState[] = [];
    const midDiagnostics: Diagnostic[] = [];

    const diag = (line: number, from: number, to: number, code: Diagnostic["code"], message: string) =>
      midDiagnostics.push({ line, from, to, code, message });

    const closeBlock = (lastLine: number, closeLine: number | null) => {
      if (!open) return;
      open.lastLine = lastLine;
      open.closeLine = closeLine;
      const l = newDoc.line(lastLine + 1);
      open.to = l.to;
      open = null;
    };

    const snapState = (): PassAState => ({
      fence,
      math,
      mathAt,
      mathLine,
      inComment,
      openBlock: open ? open.index : null,
    });

    const statesMatch = (oldIdx: number): boolean => {
      const ps = prevMeta.endStates[oldIdx];
      if (inComment !== ps.inComment) return false;
      if (math !== ps.math || mathAt !== ps.mathAt) return false;
      if (math && mathAt > 0) {
        if (mathLine >= dirtyStart || mathLine !== ps.mathLine) return false;
      }
      if (fence === null) {
        if (ps.fence !== null) return false;
      } else {
        if (
          ps.fence === null ||
          fence.line >= dirtyStart ||
          fence.line !== ps.fence.line ||
          fence.char !== ps.fence.char ||
          fence.len !== ps.fence.len ||
          fence.amp !== ps.fence.amp ||
          fence.at !== ps.fence.at
        ) {
          return false;
        }
      }
      if (open === null) {
        if (ps.openBlock !== null) return false;
      } else {
        if (ps.openBlock === null || open.openLine >= dirtyStart || open.openLine !== prev.blocks[ps.openBlock].openLine) {
          return false;
        }
      }
      return true;
    };

    let endNew = dirtyStart - 1;
    for (let i = dirtyStart; i < newDefStart; i++) {
      const dl = newDoc.line(i + 1);
      const li: LineInfo = { from: dl.from, to: dl.to };
      const t = dl.text;
      midLines.push(li);
      midTexts.push(t);
      endNew = i;

      const base: LineStruct = { type: "prose", block: open?.index ?? null, inComment, amp: 0, at: 0, prefix: 0 };
      let st: LineStruct;

      if (fence) {
        const rest = t.slice(containerPrefix(t));
        const m = FENCE_RE.exec(rest);
        if (m && m[1][0] === fence.char && m[1].length >= fence.len && BLANK_RE.test(m[2])) {
          st = { ...base, type: "fence" };
          fence = null;
        } else {
          st = { ...base, type: "code", amp: fence.amp, at: fence.at, fenceLine: fence.line };
        }
      } else if (math) {
        if (mathAt && t.slice(containerPrefix(t)).trim() === "$$") {
          st = { ...base, type: "fence" };
          math = false;
          mathAt = 0;
        } else {
          st = mathAt ? { ...base, type: "code", amp: 0, at: mathAt, fenceLine: mathLine } : { ...base, type: "plain" };
          if (t.includes("$$")) {
            math = false;
            mathAt = 0;
          }
        }
      } else if (inComment) {
        st = { ...base };
        inComment = this.endsInComment(t, true);
      } else {
        const bl = blockLine(t);
        if (bl?.type === "open") {
          if (open) {
            diag(i, li.from, li.to, "implicit-close", "上一个 AI 块缺少结尾 &&，已在此处结束");
            closeBlock(i - 1, null);
          }
          const b: Block = {
            index: blocksBeforeCount + blocksMid.length,
            signature: parseSignature(bl.sig),
            openLine: i,
            closeLine: null,
            lastLine: newN - 1,
            from: li.from,
            to: newDoc.line(newN).to,
          };
          blocksMid.push(b);
          open = b;
          st = { ...base, type: "block-open", block: b.index };
        } else if (bl?.type === "close") {
          if (open) {
            st = { ...base, type: "block-close", block: open.index };
            closeBlock(i, i);
          } else {
            diag(i, li.from, li.to, "lone-closer", "此 && 之前没有带署名的开头，按原样显示");
            st = { ...base };
          }
        } else {
          const cp = containerPrefix(t);
          const rest = t.slice(cp);
          const fm = FENCE_RE.exec(rest);
          if (fm && !(fm[1][0] === "`" && fm[2].includes("`"))) {
            const info = fm[2];
            let amp = 0;
            let at = 0;
            const decls: Array<[number, number]> = [];
            const infoStart = cp + fm[1].length;
            const wordRe = /\S+/g;
            let wm: RegExpExecArray | null;
            while ((wm = wordRe.exec(info))) {
              const w = wm[0];
              if (/^&{2,}$/.test(w)) amp = w.length;
              else if (/^@{2,}$/.test(w)) at = w.length;
              else continue;
              decls.push([infoStart + wm.index, infoStart + wm.index + w.length]);
            }
            fence = { char: fm[1][0], len: fm[1].length, amp, at, line: i };
            st = { ...base, type: "fence", decls };
          } else if (rest.startsWith("$$") && rest.indexOf("$$", 2) < 0) {
            math = true;
            const md = /^\$\$[ \t]*(%(@{2,}))[ \t]*$/.exec(rest);
            if (md) {
              mathAt = md[2].length;
              mathLine = i;
              const start = cp + rest.indexOf("%");
              st = { ...base, type: "fence", decls: [[start, start + md[1].length]] };
            } else st = { ...base, type: "plain" };
          } else {
            st = { ...base, prefix: quotePrefix(t) };
            inComment = this.endsInComment(t, false);
          }
        }
      }

      midStructs.push(st);
      midEndStates.push(snapState());

      if (i >= minEndNew) {
        const oldIdx = i - lineDelta;
        if (oldIdx >= 0 && oldIdx < prevMeta.defStart && statesMatch(oldIdx)) {
          // Also ensure we don't stop mid-blockquote (Pass B) or right before a block line whose blank-line diag could change
          const nextNew = i + 1;
          const nextOld = oldIdx + 1;
          if (nextNew < newDefStart && nextOld < prevMeta.defStart) {
            const nextPrevSt = prevMeta.structs[nextOld];
            const nextText = newDoc.line(nextNew + 1).text;
            const nextQuotedPrev = isQuotedStruct(nextPrevSt, lineTextOf(prevMeta, prev, nextOld));
            const nextQuotedNew = isQuotedStruct(nextPrevSt, nextText);
            const nextIsBlockLine = nextPrevSt.type === "block-open" || nextPrevSt.type === "block-close";
            if (!nextQuotedPrev && !nextQuotedNew && !nextIsBlockLine) {
              break;
            }
          } else {
            break;
          }
        }
      }
    }

    const endOld = endNew - lineDelta;
    // If we hit the end of body with an unclosed block, unclosed fence, or changed comment state before trailing meta lines, fall back
    if (endNew === newDefStart - 1) {
      if (
        open !== null ||
        fence !== null ||
        (newDefStart < newN && prevMeta.defStart > 0 && inComment !== prevMeta.endStates[prevMeta.defStart - 1].inComment)
      ) {
        return this.parseDoc(newDoc);
      }
    } else if (endOld < 0 || endOld >= prevMeta.defStart || !statesMatch(endOld)) {
      return this.parseDoc(newDoc);
    }

    // If the open block from before dirtyStart is still open at endNew, update its end coordinates from prev
    if (open !== null && clonedOpenBlock !== null && open === clonedOpenBlock) {
      const orig = prev.blocks[enterState.openBlock!];
      clonedOpenBlock.closeLine = orig.closeLine !== null ? orig.closeLine + lineDelta : null;
      clonedOpenBlock.lastLine = orig.lastLine + lineDelta;
      clonedOpenBlock.to = orig.to + charDelta;
    }

    // Blank-line diagnostics for block-open / block-close lines inside [dirtyStart .. endNew]
    const midLen = midStructs.length;
    for (let k = 0; k < midLen; k++) {
      const st = midStructs[k];
      if (st.type !== "block-open" && st.type !== "block-close") continue;
      const l = dirtyStart + k;
      const prevBad = l > bodyStart && !BLANK_RE.test(k > 0 ? midTexts[k - 1] : newDoc.line(l).text);
      const nextBad = l < newN - 1 && !BLANK_RE.test(k + 1 < midLen ? midTexts[k + 1] : newDoc.line(l + 2).text);
      if (prevBad || nextBad) {
        diag(l, midLines[k].from, midLines[k].to, "blank-line", "&& 所在行的前后需各有一个空行");
      }
    }

    // ── Pass B on dirty window ──
    const midClaims: Claim[] = [];
    for (let k = 0; k < midLen; k++) {
      if (!isQuotedStruct(midStructs[k], midTexts[k])) continue;
      let j = k;
      while (j + 1 < midLen && isQuotedStruct(midStructs[j + 1], midTexts[j + 1])) j++;
      const content = midTexts[j].slice(midStructs[j].prefix);
      const m = midStructs[j].type === "prose" ? /^\[@([^\s[\]]+)\]\s*$/.exec(content) : null;
      if (m && j > k) {
        const from = midStructs[j].prefix;
        midStructs[j].citeLine = [from, from + m[0].trimEnd().length];
        if (midStructs[j].block !== null) {
          const cite = midLines[j].from + from;
          midClaims.push({
            from: midLines[k].from,
            to: midLines[j - 1].to,
            key: m[1],
            cite: { from: cite, to: cite + m[1].length + 3 },
          });
        } else {
          for (let x = k; x <= j; x++) midStructs[x].quoteKey = m[1];
        }
      }
      k = j;
    }

    // ── Splice blocks ──
    let firstAfterBlockIdx = blocksBeforeCount;
    while (firstAfterBlockIdx < prev.blocks.length && prev.blocks[firstAfterBlockIdx].openLine <= endOld) {
      firstAfterBlockIdx++;
    }
    const blocksAfterCount = prev.blocks.length - firstAfterBlockIdx;
    const totalBlocks = blocksBeforeCount + blocksMid.length + blocksAfterCount;
    const blockDelta = blocksBeforeCount + blocksMid.length - firstAfterBlockIdx;
    const blocks = new Array<Block>(totalBlocks);
    const blockAttr = new Array<Attr>(totalBlocks);

    for (let i = 0; i < blocksBeforeCount; i++) {
      blocks[i] = i === enterState.openBlock && clonedOpenBlock ? clonedOpenBlock : prev.blocks[i];
      blockAttr[i] = prevMeta.blockAttr[i];
    }
    for (let i = 0; i < blocksMid.length; i++) {
      const b = blocksMid[i];
      blocks[blocksBeforeCount + i] = b;
      blockAttr[blocksBeforeCount + i] = Object.freeze({ kind: "ai", block: b.index, explicit: false });
    }
    for (let i = 0; i < blocksAfterCount; i++) {
      const b = prev.blocks[firstAfterBlockIdx + i];
      const nb: Block =
        blockDelta === 0 && lineDelta === 0 && charDelta === 0
          ? b
          : {
              index: b.index + blockDelta,
              signature: b.signature,
              openLine: b.openLine + lineDelta,
              closeLine: b.closeLine !== null ? b.closeLine + lineDelta : null,
              lastLine: b.lastLine + lineDelta,
              from: b.from + charDelta,
              to: b.to + charDelta,
            };
      blocks[blocksBeforeCount + blocksMid.length + i] = nb;
      blockAttr[blocksBeforeCount + blocksMid.length + i] =
        blockDelta === 0
          ? prevMeta.blockAttr[firstAfterBlockIdx + i]
          : Object.freeze({ kind: "ai", block: nb.index, explicit: false });
    }

    // ── Pass C on dirty window + splice lines/lineContexts/structs/endStates/lineStats ──
    const afterStartOld = endOld + 1;
    const afterLineCount = oldN - afterStartOld;
    const lines = new Array<LineInfo>(newN);
    const lineContexts = new Array<LineContext>(newN);
    const structs = new Array<LineStruct>(newN);
    const endStates = new Array<PassAState>(newN);
    const lineStats = new Array<LineStats | null>(newN);

    for (let i = 0; i < dirtyStart; i++) {
      lines[i] = prev.lines[i];
      lineContexts[i] = prev.lineContexts[i];
      structs[i] = prevMeta.structs[i];
      endStates[i] = prevMeta.endStates[i];
      lineStats[i] = prevMeta.lineStats[i];
    }

    const midSegments: Segment[] = [];
    const midSpans: ParseResult["spans"] = [];
    for (let k = 0; k < midLen; k++) {
      const idx = dirtyStart + k;
      lines[idx] = midLines[k];
      structs[idx] = midStructs[k];
      endStates[idx] = midEndStates[k];
      lineStats[idx] = null;
      this.emitLine(
        idx,
        midLines[k],
        midTexts[k],
        midStructs[k],
        blockAttr,
        lineContexts,
        midSegments,
        midSpans,
        midClaims,
        midDiagnostics,
      );
    }

    const shiftAttr = (a: Attr): Attr => {
      if (blockDelta === 0 || a.block === undefined) return a;
      if (a === prevMeta.blockAttr[a.block]) return blockAttr[a.block + blockDelta];
      return { ...a, block: a.block + blockDelta };
    };

    const fenceShiftCache = new Map<FenceState, FenceState>();
    const shiftFence = (f: FenceState | null): FenceState | null => {
      if (f === null || lineDelta === 0 || f.line <= endOld) return f;
      let sf = fenceShiftCache.get(f);
      if (!sf) {
        sf = { char: f.char, len: f.len, amp: f.amp, at: f.at, line: f.line + lineDelta };
        fenceShiftCache.set(f, sf);
      }
      return sf;
    };

    for (let j = 0; j < afterLineCount; j++) {
      const oi = afterStartOld + j;
      const ni = endNew + 1 + j;
      const ol = prev.lines[oi];
      lines[ni] = charDelta === 0 ? ol : { from: ol.from + charDelta, to: ol.to + charDelta };

      const olc = prev.lineContexts[oi];
      const needFenceShift = lineDelta !== 0 && olc.codeFence !== undefined && olc.codeFence > endOld;
      const needBlockShift = blockDelta !== 0 && olc.base.block !== undefined;
      lineContexts[ni] =
        needFenceShift || needBlockShift
          ? {
              mode: olc.mode,
              base: needBlockShift ? shiftAttr(olc.base) : olc.base,
              pair: olc.pair,
              prefix: olc.prefix,
              inComment: olc.inComment,
              ampLen: olc.ampLen,
              atLen: olc.atLen,
              ...(olc.codeFence !== undefined ? { codeFence: needFenceShift ? olc.codeFence + lineDelta : olc.codeFence } : {}),
            }
          : olc;

      const ost = prevMeta.structs[oi];
      const stFenceShift = lineDelta !== 0 && ost.fenceLine !== undefined && ost.fenceLine > endOld;
      const stBlockShift = blockDelta !== 0 && ost.block !== null;
      structs[ni] =
        stFenceShift || stBlockShift
          ? {
              ...ost,
              block: stBlockShift && ost.block !== null ? ost.block + blockDelta : ost.block,
              ...(stFenceShift && ost.fenceLine !== undefined ? { fenceLine: ost.fenceLine + lineDelta } : {}),
            }
          : ost;

      const oes = prevMeta.endStates[oi];
      const esFenceShift = lineDelta !== 0 && oes.fence !== null && oes.fence.line > endOld;
      const esMathShift = lineDelta !== 0 && oes.math && oes.mathAt > 0 && oes.mathLine > endOld;
      const esBlockShift = blockDelta !== 0 && oes.openBlock !== null;
      endStates[ni] =
        esFenceShift || esMathShift || esBlockShift
          ? {
              fence: esFenceShift ? shiftFence(oes.fence) : oes.fence,
              math: oes.math,
              mathAt: oes.mathAt,
              mathLine: esMathShift ? oes.mathLine + lineDelta : oes.mathLine,
              inComment: oes.inComment,
              openBlock: esBlockShift && oes.openBlock !== null ? oes.openBlock + blockDelta : oes.openBlock,
            }
          : oes;

      lineStats[ni] = prevMeta.lineStats[oi];
    }

    // ── Splice segments ──
    const oldDirtyFrom = prev.lines[dirtyStart].from;
    const oldDirtyTo = prev.lines[endOld].to;
    const segBeforeEnd = firstIndexFromGte(prev.segments, oldDirtyFrom);
    const segAfterStart = endOld === oldN - 1 ? prev.segments.length : firstIndexFromGt(prev.segments, oldDirtyTo);
    const segAfterCount = prev.segments.length - segAfterStart;
    const segments = new Array<Segment>(segBeforeEnd + midSegments.length + segAfterCount);
    for (let i = 0; i < segBeforeEnd; i++) segments[i] = prev.segments[i];
    for (let i = 0; i < midSegments.length; i++) segments[segBeforeEnd + i] = midSegments[i];
    const segOff = segBeforeEnd + midSegments.length;
    if (charDelta === 0 && blockDelta === 0) {
      for (let i = 0; i < segAfterCount; i++) segments[segOff + i] = prev.segments[segAfterStart + i];
    } else {
      for (let i = 0; i < segAfterCount; i++) {
        const s = prev.segments[segAfterStart + i];
        const attr = blockDelta === 0 ? s.attr : shiftAttr(s.attr);
        const ns: Segment = { from: s.from + charDelta, to: s.to + charDelta, role: s.role, attr };
        if (s.mark) ns.mark = s.mark;
        segments[segOff + i] = ns;
      }
    }

    // ── Splice spans ──
    const spanBeforeEnd = firstIndexFromGte(prev.spans, oldDirtyFrom);
    const spanAfterStart = endOld === oldN - 1 ? prev.spans.length : firstIndexFromGt(prev.spans, oldDirtyTo);
    const spanAfterCount = prev.spans.length - spanAfterStart;
    const spans = new Array<ParseResult["spans"][number]>(spanBeforeEnd + midSpans.length + spanAfterCount);
    for (let i = 0; i < spanBeforeEnd; i++) spans[i] = prev.spans[i];
    for (let i = 0; i < midSpans.length; i++) spans[spanBeforeEnd + i] = midSpans[i];
    const spanOff = spanBeforeEnd + midSpans.length;
    if (charDelta === 0 && blockDelta === 0) {
      for (let i = 0; i < spanAfterCount; i++) spans[spanOff + i] = prev.spans[spanAfterStart + i];
    } else {
      for (let i = 0; i < spanAfterCount; i++) {
        const s = prev.spans[spanAfterStart + i];
        spans[spanOff + i] = {
          from: s.from + charDelta,
          to: s.to + charDelta,
          contentFrom: s.contentFrom + charDelta,
          contentTo: s.contentTo + charDelta,
          attr: blockDelta === 0 ? s.attr : shiftAttr(s.attr),
          type: s.type,
        };
      }
    }

    // ── Splice claims ──
    midClaims.sort((x, y) => x.from - y.from);
    const claimBeforeEnd = firstIndexFromGte(prev.claims, oldDirtyFrom);
    const claimAfterStart = endOld === oldN - 1 ? prev.claims.length : firstIndexFromGt(prev.claims, oldDirtyTo);
    const claimAfterCount = prev.claims.length - claimAfterStart;
    const claims = new Array<Claim>(claimBeforeEnd + midClaims.length + claimAfterCount);
    for (let i = 0; i < claimBeforeEnd; i++) claims[i] = prev.claims[i];
    for (let i = 0; i < midClaims.length; i++) claims[claimBeforeEnd + i] = midClaims[i];
    const claimOff = claimBeforeEnd + midClaims.length;
    if (charDelta === 0) {
      for (let i = 0; i < claimAfterCount; i++) claims[claimOff + i] = prev.claims[claimAfterStart + i];
    } else {
      for (let i = 0; i < claimAfterCount; i++) {
        const c = prev.claims[claimAfterStart + i];
        claims[claimOff + i] = {
          from: c.from + charDelta,
          to: c.to + charDelta,
          key: c.key,
          cite: { from: c.cite.from + charDelta, to: c.cite.to + charDelta },
        };
      }
    }

    // ── Splice diagnostics ──
    midDiagnostics.sort((a, b) => a.from - b.from);
    const diagnostics: Diagnostic[] = [];
    for (const d of prev.diagnostics) {
      if (d.line < dirtyStart) diagnostics.push(d);
    }
    for (const d of midDiagnostics) diagnostics.push(d);
    for (const d of prev.diagnostics) {
      if (d.line > endOld) {
        diagnostics.push(
          lineDelta === 0 && charDelta === 0
            ? d
            : { line: d.line + lineDelta, from: d.from + charDelta, to: d.to + charDelta, code: d.code, message: d.message },
        );
      }
    }

    const meta: ParseMeta = {
      doc: newDoc,
      text: null,
      textLength: newDoc.length,
      bodyEnd: newBodyEnd,
      defStart: newDefStart,
      lastContentLine: newLastContentLine,
      firstLineIsFrontmatterOpener: prevMeta.firstLineIsFrontmatterOpener,
      hasUnclosedBlock: false,
      hasUnclosedFence: prevMeta.hasUnclosedFence,
      unclosedFenceLine: prevMeta.hasUnclosedFence ? prevMeta.unclosedFenceLine + lineDelta : -1,
      structs,
      endStates,
      blockAttr,
      lineStats,
      stats: null,
    };
    return makeParseResult(
      { lines, lineContexts, segments, spans, claims, blocks, diagnostics, definitions: prev.definitions, bodyStart },
      meta,
    );
  }
}

/** Index of the item holding `pos` in sorted, non-overlapping ranges, or -1. */
export function indexAt(ranges: ReadonlyArray<{ from: number; to: number }>, pos: number, inclusiveEnd = false): number {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const r = ranges[mid];
    if (pos < r.from) hi = mid - 1;
    else if (pos > r.to || (pos === r.to && !inclusiveEnd)) lo = mid + 1;
    else return mid;
  }
  return -1;
}

export function parse(text: string): ParseResult {
  return new Parser().parse(text);
}
