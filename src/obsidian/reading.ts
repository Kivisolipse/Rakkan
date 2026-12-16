// Reading view: colour rendered sections. Block membership comes from the
// source (getSectionInfo); inline markers are found in the rendered text, with
// code and math elements standing in as single placeholder characters.

import { MarkdownRenderChild, type MarkdownPostProcessorContext } from "obsidian";
import { Parser, fenceLines, parseLine, scanInline, type Attr, type LineContext, type ParseResult, type Segment } from "../core";
import { styleVars } from "../cm6/colors";
import { resolve, type Resolved, type StyleSettings } from "../cm6/resolve";
import { takeOverCopyButton } from "./codecopy";
import { opensFormula, styleMath } from "./mathview";
import { t } from "../i18n";

const HUMAN: Attr = { kind: "human", explicit: false };
const PLACEHOLDER = "￼";
const LEAF = "p, li, h1, h2, h3, h4, h5, h6, td, th, dt, dd, .callout-title-inner, figcaption";
const SKIP = "pre, .math, mjx-container, .frontmatter, .internal-embed, .markdown-embed, .rk-done";
const ATOMIC = "code, .math, mjx-container, img, .internal-embed";

const parser = new Parser();
const PARSE_CACHE_MAX = 16;
const parseCache = new Map<string, ParseResult>();

export function parseCached(text: string): ParseResult {
  const hit = parseCache.get(text);
  if (hit) {
    parseCache.delete(text);
    parseCache.set(text, hit);
    return hit;
  }
  const result = parser.parse(text);
  if (parseCache.size >= PARSE_CACHE_MAX) {
    const oldest = parseCache.keys().next().value;
    if (oldest !== undefined) parseCache.delete(oldest);
  }
  parseCache.set(text, result);
  return result;
}

/** First segment with `s.from >= pos` in sorted, non-overlapping `segments`, or undefined. */
function firstSegmentFrom(segments: readonly Segment[], pos: number): Segment | undefined {
  let lo = 0;
  let hi = segments.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (segments[mid].from < pos) lo = mid + 1;
    else hi = mid;
  }
  return segments[lo];
}

/** Slice of sorted, non-overlapping `segments` overlapping `[from, to)`. */
function segmentsOverlapping(segments: readonly Segment[], from: number, to: number): Segment[] {
  if (from >= to || !segments.length) return [];
  let lo = 0;
  let hi = segments.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (segments[mid].to <= from) lo = mid + 1;
    else hi = mid;
  }
  let end = lo;
  hi = segments.length;
  while (end < hi) {
    const mid = (end + hi) >>> 1;
    if (segments[mid].from < to) end = mid + 1;
    else hi = mid;
  }
  return segments.slice(lo, end);
}

interface Item {
  node: Node;
  start: number;
  len: number;
}

interface Group {
  root: Element;
  items: Item[];
  text: string;
}

function collectGroups(el: HTMLElement): Group[] {
  const groups = new Map<Element, Group>();
  const order: Group[] = [];
  const groupFor = (n: Node): Group => {
    const parent = n.parentElement!;
    const root = (parent.closest(LEAF) && el.contains(parent.closest(LEAF)) ? parent.closest(LEAF) : el) as Element;
    let g = groups.get(root);
    if (!g) {
      g = { root, items: [], text: "" };
      groups.set(root, g);
      order.push(g);
    }
    return g;
  };
  const walk = (node: Node) => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.nodeType === Node.TEXT_NODE) {
        const t = child.textContent ?? "";
        if (!t) continue;
        const g = groupFor(child);
        // Markers on either side of an element's edge were apart in the source, with syntax between
        // (`&&[链接&&我&&](u)&&`): a placeholder keeps them from reading as one run.
        const last = g.items[g.items.length - 1];
        const end = g.text[g.text.length - 1];
        if (last && last.node.parentElement !== child.parentElement && (end === "&" || end === "@") && t[0] === end) g.text += PLACEHOLDER;
        g.items.push({ node: child, start: g.text.length, len: t.length });
        g.text += t;
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        const e = child as Element;
        if (e.matches(SKIP)) continue;
        if (e.matches(ATOMIC)) {
          const g = groupFor(e);
          g.items.push({ node: e, start: g.text.length, len: 1 });
          g.text += PLACEHOLDER;
          continue;
        }
        walk(e);
      }
    }
  };
  walk(el);
  return order;
}

const MARK = "rk-mark";

type Piece = { a: number; b: number; cls: string; title?: string; style?: string };

/**
 * Wrap `[a, b)` of a text node in a span, or cut it out when it is a marker:
 * the page then holds only what it shows, so finding in it (Ctrl+F) and
 * copying from it never meet markers. Pieces must be sorted and disjoint.
 */
function wrapText(node: Text, pieces: Piece[]) {
  for (let k = pieces.length - 1; k >= 0; k--) {
    const { a, b, cls, title, style } = pieces[k];
    if (b < node.length) node.splitText(b);
    const mid = a > 0 ? node.splitText(a) : node;
    if (cls === MARK) {
      mid.remove();
      continue;
    }
    const span = createSpan({ cls, attr: title ? { "aria-label": title } : {} });
    span.setCssProps(styleVars(style));
    mid.parentNode!.insertBefore(span, mid);
    span.appendChild(mid);
  }
}

/**
 * Runs of `&` / `@` in the section source that were escaped with a backslash;
 * rendering consumes the backslash, so the DOM alone cannot tell.
 */
function escapedRunFlags(source: string[]): boolean[] | null {
  if (!source.some((l) => /\\[&@]/.test(l))) return null;
  const flags: boolean[] = [];
  for (const line of source) {
    const scan = scanInline(line, { ampLen: 2, atLen: 2, prose: true });
    const runs = [...scan.tokens, ...scan.literals].sort((x, y) => x.from - y.from);
    for (const r of runs) flags.push(line[r.from - 1] === "\\");
  }
  return flags;
}

function domRuns(text: string): number[] {
  const out: number[] = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i];
    if (c === "&" || c === "@") {
      out.push(i);
      while (i < text.length && text[i] === c) i++;
    } else i++;
  }
  return out;
}

export interface ReadingDeps {
  styles(): StyleSettings;
}

/** Whether `line` opens a fenced code block: a fence after any blockquote markers, outside code. */
function opensFence(doc: ParseResult, line: number): boolean {
  const l = doc.lines[line];
  return !!l && doc.lineContexts[line]?.codeFence === undefined && /^[ \t>]*(?:`{3,}|~{3,})/.test(doc.text.slice(l.from, l.to));
}

/** The first line from `from` to `to` that `opens`, or -1. A section (a callout, say) may start before its first block. */
function firstOpening(doc: ParseResult, from: number, to: number, opens: (doc: ParseResult, line: number) => boolean): number {
  for (let l = from; l <= to; l++) if (opens(doc, l)) return l;
  return -1;
}

interface Cut {
  from: number;
  to: number;
  drop: boolean;
}

/** Cut the dropped ranges out of the text nodes and wrap the others (coordinates of the joined text). */
function wrapCuts(codeEl: Element, nodes: Text[], cuts: Cut[]) {
  let start = 0;
  for (const node of nodes) {
    const len = node.data.length;
    const stop = start + len;
    const mine = cuts.filter((c) => c.to > start && c.from < stop).sort((a, b) => a.from - b.from);
    if (mine.length) {
      const frag = createFragment();
      let cur = start;
      for (const c of mine) {
        const a = Math.max(c.from, start);
        const b = Math.min(c.to, stop);
        if (a > cur) frag.append(node.data.slice(cur - start, a - start));
        if (!c.drop && b > a) {
          frag.createSpan({ cls: "rk rk-island rk-code-island", text: node.data.slice(a - start, b - start), attr: { title: t("原创") } });
        }
        cur = Math.max(cur, b);
      }
      if (cur < stop) frag.append(node.data.slice(cur - start));
      node.replaceWith(frag);
    }
    start = stop;
  }
}

/** Observers that keep code islands in place; the plugin stops those still running when it unloads. */
const codeObservers = new Set<MutationObserver>();

export function stopCodeObservers() {
  for (const o of codeObservers) o.disconnect();
  codeObservers.clear();
}

/**
 * Rendered code shows its source, markers included. Take the declared markers
 * out of the text and, in an AI block (`block`), colour what they enclose.
 * Obsidian highlights code after this runs (and at start-up, only once the
 * language has loaded), replacing the element's classes and children, so watch
 * the element and redo it when that happens.
 */
function renderCodeIslands(pre: HTMLElement, doc: ParseResult, fenceLine: number, block: Resolved | null, ctx: MarkdownPostProcessorContext) {
  const codeEl = pre.querySelector("code");
  if (!codeEl) return;
  const lines = fenceLines(doc, fenceLine);
  if (!lines.length) return;

  // The code as rendered (its lines joined, without a blockquote's markers),
  // and where the markers and islands are in it.
  const segs = segmentsOverlapping(doc.segments, lines[0].from, lines[lines.length - 1].to);
  let raw = "";
  const rawCuts: Cut[] = [];
  let segIdx = 0;
  lines.forEach(({ from, to }, k) => {
    if (k) raw += "\n";
    const at = raw.length - from;
    while (segIdx < segs.length && segs[segIdx].to <= from) segIdx++;
    for (let j = segIdx; j < segs.length && segs[j].from < to; j++) {
      const seg = segs[j];
      const cut = { from: Math.max(seg.from, from) + at, to: Math.min(seg.to, to) + at };
      if (seg.role === "mark" && (seg.mark === "open" || seg.mark === "close")) rawCuts.push({ ...cut, drop: true });
      else if (block && seg.role === "text" && seg.attr.kind === "human") rawCuts.push({ ...cut, drop: false });
    }
    raw += doc.text.slice(from, to);
  });
  if (!rawCuts.some((c) => c.drop)) return;

  // The same islands in the text once the markers are gone.
  const dropped: Cut[] = [];
  const plainCuts: Cut[] = [];
  let droppedLen = 0;
  for (const c of rawCuts) {
    if (c.drop) {
      dropped.push(c);
      droppedLen += c.to - c.from;
    } else {
      plainCuts.push({ from: c.from - droppedLen, to: c.to - droppedLen, drop: false });
    }
  }
  let plain = "";
  let cursor = 0;
  for (const c of dropped) {
    if (c.from > cursor) plain += raw.slice(cursor, c.from);
    if (c.to > cursor) cursor = c.to;
  }
  if (cursor < raw.length) plain += raw.slice(cursor);

  const apply = () => {
    // The block's AI colour covers the code, and the user's islands stand out in the normal text colour.
    if (block) {
      codeEl.addClasses([...block.cls.split(" "), "rk-code-text"]);
      codeEl.setCssProps(styleVars(block.style));
    }
    const nodes: Text[] = [];
    const walker = codeEl.doc.createTreeWalker(codeEl, NodeFilter.SHOW_TEXT);
    let joined = "";
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      nodes.push(n as Text);
      joined += (n as Text).data;
    }
    if (joined.startsWith(raw)) wrapCuts(codeEl, nodes, rawCuts);
    else if (joined.startsWith(plain) && !codeEl.querySelector(".rk-code-island")) wrapCuts(codeEl, nodes, plainCuts);
  };

  apply();
  // Without a section to outlive (an export renders once), there is nothing to keep in place.
  if (typeof ctx.addChild !== "function") return;
  const observer = new MutationObserver(() => {
    observer.disconnect();
    apply();
    watch();
  });
  const watch = () => observer.observe(codeEl, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
  watch();
  codeObservers.add(observer);
  const child = new MarkdownRenderChild(codeEl);
  child.register(() => {
    observer.disconnect();
    codeObservers.delete(observer);
  });
  ctx.addChild(child);
}

export function processSection(el: HTMLElement, ctx: MarkdownPostProcessorContext, deps: ReadingDeps) {
  const styles = deps.styles();
  const info = ctx.getSectionInfo(el);
  let doc: ParseResult | null = null;
  let lc: LineContext | null = null;
  let sectionSource: string[] = [];
  let codePre: HTMLElement | null = null;
  let fenceLine = -1;

  if (info) {
    doc = parseCached(info.text);
    const { lineStart, lineEnd } = info;
    const start = Math.max(0, lineStart);
    const end = Math.min(doc.lines.length - 1, lineEnd);
    for (let l = start; l <= end; l++) {
      const line = doc.lines[l];
      sectionSource.push(doc.text.slice(line.from, line.to));
    }
    const pre = el.querySelector("pre");
    fenceLine = pre ? firstOpening(doc, lineStart, lineEnd, opensFence) : -1;
    if (pre && fenceLine >= 0) {
      takeOverCopyButton(pre, doc, fenceLine);
      codePre = pre;
    }

    // Block lines are syntax only: take them out.
    if (lineStart === lineEnd) {
      const line = doc.lines[lineStart];
      if (line) {
        const first = firstSegmentFrom(doc.segments, line.from);
        if (
          first &&
          first.to <= line.to + 1 &&
          first.role === "mark" &&
          (first.mark === "block-open" || first.mark === "block-close")
        ) {
          el.addClass("rk-block-line", "rk-done");
          el.empty();
          return;
        }
      }
    }

    for (let l = lineStart; l <= lineEnd; l++) {
      const c = doc.lineContexts[l];
      if (c && c.mode === "prose") {
        lc = c;
        break;
      }
    }
    lc ??= doc.lineContexts[lineStart] ?? null;
  }

  const base = lc?.base ?? HUMAN;
  const pair = lc?.pair ?? "human";
  const blockRes =
    doc && base.block !== undefined && doc.blocks[base.block] ? resolve({ kind: "ai", block: base.block, explicit: false }, doc, styles) : null;

  if (blockRes) {
    el.addClass("rk-in-block");
    el.querySelectorAll("pre").forEach((pre) => {
      pre.addClass(...blockRes.cls.split(" "), "rk-code");
      pre.setCssProps(styleVars(blockRes.style));
    });
  }
  if (codePre && doc) renderCodeIslands(codePre, doc, fenceLine, blockRes, ctx);

  // A formula inside an AI block is the AI's, apart from the islands it declares.
  const mathEl = el.querySelector<HTMLElement>(".math.math-block");
  if (mathEl && doc && info) {
    const line = firstOpening(doc, info.lineStart, info.lineEnd, opensFormula);
    styleMath(mathEl, doc, line >= 0 ? line : info.lineStart, styles);
  }

  const docLike = doc ?? { blocks: [], definitions: {} };
  const groups = collectGroups(el);

  // Escapes: map source runs onto rendered runs when the counts agree.
  const flags = escapedRunFlags(sectionSource);
  const literalByGroup = new Map<Group, Set<number>>();
  if (flags) {
    const all: Array<[Group, number]> = [];
    for (const g of groups) for (const p of domRuns(g.text)) all.push([g, p]);
    if (all.length === flags.length) {
      all.forEach(([g, p], k) => {
        if (!flags[k]) return;
        let set = literalByGroup.get(g);
        if (!set) literalByGroup.set(g, (set = new Set()));
        set.add(p);
      });
    }
  }

  for (const g of groups) {
    if (!g.text) continue;
    const r = parseLine(g.text, {
      base,
      pair,
      mode: "prose",
      ampLen: 2,
      atLen: 2,
      inComment: false,
      rendered: true,
      literalRuns: literalByGroup.get(g),
    });

    // A cited blockquote ends with a bare `[@key]` line.
    const ranges: Array<{ from: number; to: number; cls: string; title?: string; style?: string }> = [];
    let citeRange: { from: number; to: number; cls: string } | null = null;
    if (base.kind === "quote" && base.key) {
      const m = new RegExp(`\\[@${base.key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\]\\s*$`).exec(g.text);
      if (m) citeRange = { from: m.index, to: m.index + m[0].length, cls: MARK };
    }
    for (const s of r.segments) {
      if (citeRange && s.from >= citeRange.from && s.to <= citeRange.to) continue;
      if (s.role === "mark") {
        ranges.push({ from: s.from, to: s.to, cls: MARK });
      } else if (s.role === "text") {
        const res = resolve(s.attr, docLike, styles);
        if (res) {
          let cls = res.cls;
          if (s.attr.kind === "human" && s.to - s.from === 1) cls += " rk-island-dot";
          ranges.push({ from: s.from, to: s.to, cls, title: res.label, style: res.style });
        }
      }
    }
    if (citeRange) ranges.push(citeRange);
    if (!ranges.length) continue;
    if (citeRange && ranges.length > 1 && ranges[ranges.length - 2].from > citeRange.from) {
      ranges.sort((a, b) => a.from - b.from);
    }

    // Distribute ranges over the group's nodes.
    const perNode = new Map<Text, Piece[]>();
    let rIdx = 0;
    for (const it of g.items) {
      const itEnd = it.start + it.len;
      while (rIdx < ranges.length && ranges[rIdx].to <= it.start) rIdx++;
      for (let j = rIdx; j < ranges.length && ranges[j].from < itEnd; j++) {
        const rg = ranges[j];
        if (rg.to <= it.start) continue;
        if (it.node.nodeType !== Node.TEXT_NODE) {
          (it.node as HTMLElement).addClasses(rg.cls.split(" "));
          (it.node as HTMLElement).setCssProps(styleVars(rg.style));
          continue;
        }
        let list = perNode.get(it.node as Text);
        if (!list) perNode.set(it.node as Text, (list = []));
        list.push({
          a: Math.max(rg.from, it.start) - it.start,
          b: Math.min(rg.to, itEnd) - it.start,
          cls: rg.cls,
          style: rg.style,
          title: rg.title,
        });
      }
    }
    for (const [node, pieces] of perNode) wrapText(node, pieces);
  }
}
