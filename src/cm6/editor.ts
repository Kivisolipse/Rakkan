// Live preview: colour the text by author, hide markers and block lines away
// from the cursor, and keep attribution through copy and paste. Depends only on @codemirror/* so other CM6 hosts can reuse it.

import { ChangeSet, StateEffect, StateField, type EditorState, type Extension, type Range } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import {
  breakQuotes,
  keepOwners,
  keptOf,
  stripMarkers,
  type Attr,
  type InlineSpan,
  type Kept,
  type Owner,
  type ParseResult,
  type Segment,
} from "../core";
import { annotate, cleanupSpec, flushSpec, IME_PAUSE_MS, pendingField } from "./annotate";
import { parseField } from "./parsefield";
import { resolve, type Resolved, type StyleSettings } from "./resolve";
import { t } from "../i18n";

export interface RakkanEditorConfig {
  styles: () => StyleSettings;
  /** Hide markers away from the cursor (live preview). */
  hideMarkers: (state: EditorState) => boolean;
  stripOnCopy: () => boolean;
  /** Wrap what the user types inside AI regions in `@@…@@`. */
  autoAnnotate: () => boolean;
  /** Attributes for the content element (the note's language, for Hands); asked again on every update, so keep it cheap. */
  contentAttributes?: (view: EditorView) => Record<string, string> | null;
}

/** Dispatch to force a redraw after settings change. */
export const refreshEffect = StateEffect.define<null>();

export { parseField };

// ── Lookups cached per parse result ────────────────────────────────────

interface Index {
  resolved: Map<Attr, Resolved | null>;
  styles: StyleSettings | null;
}
const indexes = new WeakMap<ParseResult, Index>();

function indexOf(r: ParseResult, styles: StyleSettings): Index {
  let ix = indexes.get(r);
  if (!ix || ix.styles !== styles) {
    ix = { resolved: new Map(), styles };
    indexes.set(r, ix);
  }
  return ix;
}

/** First span whose `from` is `>= pos`. */
function firstSpan(spans: ReadonlyArray<InlineSpan>, pos: number): number {
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid].from < pos) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Marker start offset → span for spans overlapping the visible ranges. */
export function visibleSpanAt(state: EditorState, r: ParseResult, ranges: readonly { from: number; to: number }[]): Map<number, InlineSpan> {
  const spanAt = new Map<number, InlineSpan>();
  for (const vr of ranges) {
    // Inline spans never cross lines, so starting at vr.from's line start catches any enclosing span.
    const lineStart = state.doc.lineAt(vr.from).from;
    for (let i = firstSpan(r.spans, lineStart); i < r.spans.length; i++) {
      const s = r.spans[i];
      if (s.from >= vr.to) break;
      if (s.to <= vr.from) continue;
      spanAt.set(s.from, s);
      spanAt.set(s.contentTo, s);
      if (s.to > s.contentTo) {
        // Cite after the closing marker / quote, possibly after one space.
        const tail = state.sliceDoc(s.contentTo + 1, s.to);
        for (let k = 0; k < tail.length; k++) if (tail[k] === "[") spanAt.set(s.contentTo + 1 + k, s);
      }
    }
  }
  return spanAt;
}

function resolvedFor(ix: Index, r: ParseResult, attr: Attr, styles: StyleSettings) {
  if (!ix.resolved.has(attr)) ix.resolved.set(attr, resolve(attr, r, styles));
  return ix.resolved.get(attr)!;
}

/** First segment that ends after `pos`. */
function firstSegment(segs: Segment[], pos: number): number {
  let lo = 0;
  let hi = segs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (segs[mid].to <= pos) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** First line that ends after `pos`. */
function firstLineEndingAfter(lines: ParseResult["lines"], pos: number): number {
  let lo = 0;
  let hi = lines.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid].to <= pos) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** First span that starts at or after `pos`. */
function firstSpanStartingAt(spans: InlineSpan[], pos: number): number {
  let lo = 0;
  let hi = spans.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (spans[mid].from < pos) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// ── Decorations ─────────────────────────────────────────────────────────

const markCache = new Map<string, Decoration>();
const markDeco = (cls: string, title?: string, style?: string) => {
  const k = cls + "\u0000" + (title ?? "") + "\u0000" + (style ?? "");
  let d = markCache.get(k);
  if (!d) {
    const attributes: Record<string, string> = {};
    if (title) attributes.title = title;
    if (style) attributes.style = style;
    d = Decoration.mark({ class: cls, attributes });
    markCache.set(k, d);
  }
  return d;
};
const hidden = Decoration.replace({});

function touches(state: EditorState, from: number, to: number): boolean {
  for (const r of state.selection.ranges) if (r.from <= to && r.to >= from) return true;
  return false;
}

function build(view: EditorView, cfg: RakkanEditorConfig): DecorationSet {
  const { state } = view;
  const r = state.field(parseField);
  const styles = cfg.styles();
  const ix = indexOf(r, styles);
  const spanAt = visibleSpanAt(state, r, view.visibleRanges);
  const hide = cfg.hideMarkers(state);
  const out: Range<Decoration>[] = [];

  for (const vr of view.visibleRanges) {
    for (let i = firstSegment(r.segments, vr.from); i < r.segments.length; i++) {
      const s = r.segments[i];
      if (s.from >= vr.to) break;
      if (s.role === "text") {
        const res = resolvedFor(ix, r, s.attr, styles);
        if (!res) continue;
        let cls = res.cls;
        if (s.attr.kind === "human" && s.to - s.from === 1) cls += " rk-island-dot";
        out.push(markDeco(cls, undefined, res.style).range(s.from, s.to));
        continue;
      }
      if (s.role !== "mark") continue;
      switch (s.mark) {
        case "open":
        case "close":
        case "cite": {
          const span = spanAt.get(s.from);
          const show = !hide || !span || touches(state, span.from, span.to);
          out.push((show ? markDeco("rk-mark") : hidden).range(s.from, s.to));
          break;
        }
        case "block-open":
        case "block-close": {
          // Collapsed together with its blank lines by collapseField; only style it when shown.
          if (!collapsedAt(state, s.from)) out.push(markDeco("rk-mark rk-mark-block").range(s.from, s.to));
          break;
        }
        case "decl":
          out.push(
            markDeco(
              "rk-mark rk-decl",
              t("该代码块已启用 {mark} 标记，复制时自动移除", { mark: state.sliceDoc(s.from, s.to) }),
            ).range(s.from, s.to),
          );
          break;
      }
    }
  }

  for (const d of r.diagnostics) {
    if (d.to <= d.from) continue;
    if (!view.visibleRanges.some((vr) => d.from < vr.to && d.to > vr.from)) continue;
    out.push(markDeco("rk-warn", t(d.message)).range(d.from, d.to));
  }

  return Decoration.set(out, true);
}

function decorations(cfg: RakkanEditorConfig) {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      hide: boolean;
      constructor(view: EditorView) {
        this.hide = cfg.hideMarkers(view.state);
        this.decorations = build(view, cfg);
      }
      update(u: ViewUpdate) {
        const hide = cfg.hideMarkers(u.state);
        if (
          u.docChanged ||
          u.viewportChanged ||
          u.selectionSet ||
          hide !== this.hide ||
          u.transactions.some((t) => t.effects.some((e) => e.is(refreshEffect)))
        ) {
          this.hide = hide;
          this.decorations = build(u.view, cfg);
        }
      }
    },
    { decorations: (v) => v.decorations },
  );
}

// ── Copy and paste ──────────────────────────────────────────────────────

const MIME = "application/x-rakkan";

export interface ClipPayload {
  plain: string;
  /** One character per plain character: A (AI) or H (human). */
  owners: string;
  /** Author key for the AI characters (`[@key]`), when known. */
  key?: string;
  /** Author keys of the copied characters, as runs over `plain`: `[from, to, key]` (`&&x&&[@key]`). */
  keys?: Array<[number, number, string]>;
  /** The `[@key]` of each quote copied whole, and where in `plain` it goes back. */
  cites?: Array<[number, string]>;
}

const CITE = /^\[@[^\s[\]]+\]$/;

/** The text of `[from, to)` without markers, who owns each character, and the quotes' `[@key]`. */
export function rangePayload(r: ParseResult, from: number, to: number): ClipPayload {
  const st = stripMarkers(r, from, to);
  let owners = "";
  const keys: Array<[number, number, string]> = [];
  const segs = r.segments;
  let segIdx = st.map.length ? firstSegment(segs, st.map[0]) : segs.length;
  for (let i = 0; i < st.map.length; i++) {
    const pos = st.map[i];
    while (segIdx < segs.length && segs[segIdx].to <= pos) segIdx++;
    const s = segs[segIdx];
    const attr = s && s.from <= pos ? s.attr : null;
    owners += attr?.kind === "ai" ? "A" : "H";
    const key = attr && keptOf(attr).key;
    if (!key) continue;
    const last = keys[keys.length - 1];
    if (last && last[1] === i && last[2] === key) last[1] = i + 1;
    else keys.push([i, i + 1, key]);
  }
  // A quote keeps its source when both its quotation marks are copied, a cited blockquote when its `[@key]` line is.
  const placeOf = (pos: number) => {
    let lo = 0;
    let hi = st.map.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (st.map[mid] < pos) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  };
  const cites: Array<[number, string]> = [];
  const cite = (a: number, b: number) => cites.push([placeOf(a), r.text.slice(a, b)]);
  const quoteEnds = new Set<number>();
  // Spans never cross line boundaries, so any span with `to > from` starts at or after the start of the first line ending after `from`.
  const lineIdx = firstLineEndingAfter(r.lines, from);
  if (lineIdx < r.lines.length) {
    const spanStart = firstSpanStartingAt(r.spans, r.lines[lineIdx].from);
    for (let i = spanStart; i < r.spans.length; i++) {
      const q = r.spans[i];
      if (q.from >= to) break;
      if (q.type !== "quote") continue;
      if (q.to > from) quoteEnds.add(q.to);
      if (from <= q.from && q.contentTo < to) cite(r.text.indexOf("[@", q.contentTo), q.to);
    }
  }
  for (const c of r.claims) {
    if (c.cite.from < from || c.to >= to) continue;
    const inline = !r.text.slice(c.from, c.cite.from).includes("\n");
    if (inline ? from < c.from && c.to < to : from <= c.cite.from && c.cite.to <= to) cite(c.cite.from, c.cite.to);
  }
  for (let i = firstSegment(segs, from); i < segs.length; i++) {
    const s = segs[i];
    if (s.from >= to) break;
    if (s.mark === "cite" && s.attr.kind === "quote" && !quoteEnds.has(s.to) && from <= s.from && s.to <= to) {
      cite(s.from, s.to);
    }
  }
  cites.sort((a, b) => a[0] - b[0]);
  return { plain: st.text, owners, ...(keys.length ? { keys } : {}), ...(cites.length ? { cites } : {}) };
}

function copyHandler(cfg: RakkanEditorConfig, cut: boolean) {
  return (e: ClipboardEvent, view: EditorView) => {
    if (!cfg.stripOnCopy() || !e.clipboardData) return false;
    const ranges = view.state.selection.ranges.filter((rg) => !rg.empty);
    if (!ranges.length) return false;
    const r = view.state.field(parseField);
    const payload: ClipPayload = { plain: "", owners: "" };
    ranges.forEach((rg, n) => {
      if (n) {
        payload.plain += "\n";
        payload.owners += "H";
      }
      const p = rangePayload(r, rg.from, rg.to);
      const at = payload.plain.length;
      for (const [a, b, key] of p.keys ?? []) (payload.keys ??= []).push([a + at, b + at, key]);
      for (const [a, c] of p.cites ?? []) (payload.cites ??= []).push([a + at, c]);
      payload.plain += p.plain;
      payload.owners += p.owners;
    });
    const raw = ranges.map((rg) => view.state.sliceDoc(rg.from, rg.to)).join("\n");
    if (payload.plain === raw && !payload.owners.includes("A")) return false;
    e.clipboardData.setData("text/plain", payload.plain);
    e.clipboardData.setData(MIME, JSON.stringify(payload));
    lastCopy = payload;
    e.preventDefault();
    if (cut) view.dispatch(view.state.replaceSelection(""), { userEvent: "delete.cut", scrollIntoView: true });
    return true;
  };
}

/** iOS may drop custom clipboard formats; remember the last copy in memory. */
let lastCopy: ClipPayload | null = null;

/**
 * Insert `plain` at the selection and re-mark it according to `owners`, in one undo step. The characters
 * around it keep their owners, on every line the paste touches, and a quote copied whole gets its
 * `[@key]` back. A line that can't be marked (code, a cited blockquote) is pasted as plain text.
 */
export function pasteWithOwners(view: EditorView, payload: ClipPayload): { failed: number } {
  const { state } = view;
  const sel = state.selection.main;
  const r = state.field(parseField);
  const { plain } = payload;
  const keyAt = new Array<string | undefined>(plain.length);
  for (const [a, b, key] of payload.keys ?? []) for (let i = Math.max(a, 0); i < Math.min(b, plain.length); i++) keyAt[i] = key;
  const cites = (payload.cites ?? []).filter(([at, c]) => at >= 0 && at <= plain.length && CITE.test(c)).sort((a, b) => a[0] - b[0]);
  let insert = "";
  const owners: Array<Kept | undefined> = [];
  let next = 0;
  for (let i = 0; i <= plain.length; i++) {
    for (; next < cites.length && cites[next][0] === i; next++) {
      insert += cites[next][1];
      for (let k = 0; k < cites[next][1].length; k++) owners.push(undefined);
    }
    if (i === plain.length) break;
    insert += plain[i];
    const owner: Owner = payload.owners[i] === "A" ? "ai" : "human";
    // Text an AI edited can say which model did it: `&&x&&[@key]`.
    const key = keyAt[i] ?? (owner === "ai" ? payload.key : undefined);
    owners.push(key ? { owner, key } : { owner });
  }
  const { change, owners: own } = breakQuotes(r, { from: sel.from, to: sel.to, insert }, owners);
  const first = ChangeSet.of([change], state.doc.length);
  const mid = state.update({ changes: first, filter: false }).state;
  const kept = keepOwners(r, mid.field(parseField), change, (i) => own[i]);
  const rewrite = ChangeSet.of(kept.changes, mid.doc.length);
  // The end of the paste is a position in the intermediate document.
  const cursor = rewrite.mapPos(change.from + change.insert.length, 1);
  view.dispatch({ changes: first.compose(rewrite), selection: { anchor: cursor }, userEvent: "input.paste", scrollIntoView: true });
  return { failed: kept.failed.length };
}

function pasteHandler(e: ClipboardEvent, view: EditorView) {
  const data = e.clipboardData;
  if (!data) return false;
  const text = data.getData("text/plain");
  let payload: ClipPayload | null = null;
  try {
    const raw = data.getData(MIME);
    if (raw) payload = JSON.parse(raw) as ClipPayload;
  } catch {
    payload = null;
  }
  if (!payload && lastCopy && lastCopy.plain === text) payload = lastCopy;
  if (!payload || payload.plain !== text || payload.owners.length !== text.length) return false;
  e.preventDefault();
  pasteWithOwners(view, payload);
  return true;
}

// ── Collapsing block lines ──────────────────────────────────────────────

const BLANK = /^\s*$/;
const blockHidden = Decoration.replace({ block: true });

interface CollapsibleRange {
  from: number;
  to: number;
}

const collapsibleRangeCache = new WeakMap<ParseResult, CollapsibleRange[]>();

/**
 * Ranges to collapse away from the cursor: each block opener with the blank
 * lines after it, and each closer with the blank lines before it. The blank
 * line on the outer side stays as the paragraph break, so the text around a
 * block keeps its normal spacing.
 */
function collapsibleRanges(state: EditorState): CollapsibleRange[] {
  const r = state.field(parseField);
  const cached = collapsibleRangeCache.get(r);
  if (cached) return cached;
  const { doc } = state;
  const out: CollapsibleRange[] = [];
  const blank = (n: number) => BLANK.test(doc.line(n).text);
  for (const b of r.blocks) {
    const open = b.openLine + 1;
    const limit = b.closeLine !== null ? b.closeLine + 1 : b.lastLine + 1;
    let end = open;
    while (end + 1 < limit && blank(end + 1)) end++;
    out.push({ from: doc.line(open).from, to: doc.line(end).to });
    if (b.closeLine !== null) {
      const close = b.closeLine + 1;
      let start = close;
      while (start - 1 > end && blank(start - 1)) start--;
      out.push({ from: doc.line(start).from, to: doc.line(close).to });
    }
  }
  // Merge ranges that touch (an empty block collapses as one piece).
  out.sort((a, b) => a.from - b.from);
  const merged: CollapsibleRange[] = [];
  for (const x of out) {
    const last = merged[merged.length - 1];
    if (last && x.from <= last.to + 1) last.to = Math.max(last.to, x.to);
    else merged.push({ ...x });
  }
  collapsibleRangeCache.set(r, merged);
  return merged;
}

/** Sorted, deduplicated indices into `ranges` that touch any selection range. */
function touchedRangeIndices(state: EditorState, ranges: readonly CollapsibleRange[]): number[] {
  const touched: number[] = [];
  if (!ranges.length) return touched;
  const selRanges = state.selection.ranges;
  for (const sel of selRanges) {
    let lo = 0;
    let hi = ranges.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (ranges[mid].to < sel.from) lo = mid + 1;
      else hi = mid;
    }
    for (let i = lo; i < ranges.length && ranges[i].from <= sel.to; i++) {
      touched.push(i);
    }
  }
  if (touched.length > 1 && selRanges.length > 1) {
    touched.sort((a, b) => a - b);
    let w = 1;
    for (let i = 1; i < touched.length; i++) {
      if (touched[i] !== touched[w - 1]) touched[w++] = touched[i];
    }
    touched.length = w;
  }
  return touched;
}

function sameIndices(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function buildCollapseDecorations(ranges: readonly CollapsibleRange[], touched: readonly number[]): DecorationSet {
  const decos: Range<Decoration>[] = [];
  let t = 0;
  for (let i = 0; i < ranges.length; i++) {
    if (t < touched.length && touched[t] === i) {
      t++;
      continue;
    }
    decos.push(blockHidden.range(ranges[i].from, ranges[i].to));
  }
  return Decoration.set(decos);
}

const collapsedCache = new WeakMap<EditorState, DecorationSet>();

export function collapsedAt(state: EditorState, pos: number): boolean {
  const set = collapsedCache.get(state);
  if (!set) return false;
  let hit = false;
  set.between(pos, pos, () => {
    hit = true;
    return false;
  });
  return hit;
}

interface CollapseState {
  set: DecorationSet;
  hide: boolean;
  touched: number[];
}

function collapseField(cfg: RakkanEditorConfig) {
  const compute = (state: EditorState): CollapseState => {
    const hide = cfg.hideMarkers(state);
    if (!hide) {
      collapsedCache.set(state, Decoration.none);
      return { set: Decoration.none, hide: false, touched: [] };
    }
    const ranges = collapsibleRanges(state);
    const touched = touchedRangeIndices(state, ranges);
    const set = buildCollapseDecorations(ranges, touched);
    collapsedCache.set(state, set);
    return { set, hide: true, touched };
  };
  return StateField.define<CollapseState>({
    create: compute,
    update(prev, tr) {
      const hide = cfg.hideMarkers(tr.state);
      if (!hide) {
        if (!prev.hide) {
          collapsedCache.set(tr.state, prev.set);
          return prev;
        }
        collapsedCache.set(tr.state, Decoration.none);
        return { set: Decoration.none, hide: false, touched: [] };
      }
      const refreshed = tr.effects.some((e) => e.is(refreshEffect));
      if (prev.hide && !tr.docChanged && !tr.selection && !refreshed) {
        collapsedCache.set(tr.state, prev.set);
        return prev;
      }
      const ranges = collapsibleRanges(tr.state);
      const touched = touchedRangeIndices(tr.state, ranges);
      if (prev.hide && !tr.docChanged && !refreshed && sameIndices(touched, prev.touched)) {
        collapsedCache.set(tr.state, prev.set);
        return prev;
      }
      const set = buildCollapseDecorations(ranges, touched);
      collapsedCache.set(tr.state, set);
      return { set, hide: true, touched };
    },
    provide: (f) => EditorView.decorations.from(f, (v) => v.set),
  });
}

/**
 * Composed (IME) text is wrapped once the user pauses: the document is not
 * touched while a composition is running. Also flushed when the editor loses focus.
 */
function imeFlush(cfg: RakkanEditorConfig) {
  return ViewPlugin.fromClass(
    class {
      timer: number | undefined;
      constructor(readonly view: EditorView) {}
      schedule() {
        window.clearTimeout(this.timer);
        this.timer = window.setTimeout(() => this.flush(false), IME_PAUSE_MS);
      }
      flush(force: boolean) {
        window.clearTimeout(this.timer);
        if (this.view.composing && !force) {
          this.schedule();
          return;
        }
        const spec = flushSpec(this.view.state, { enabled: cfg.autoAnnotate });
        if (spec) this.view.dispatch(spec);
      }
      update(u: ViewUpdate) {
        if (u.docChanged && u.state.field(pendingField, false)?.length) this.schedule();
        // Undo does not pass through the transaction filter; tidy up afterwards.
        if (cfg.autoAnnotate() && u.transactions.some((t) => t.isUserEvent("undo"))) {
          const spec = cleanupSpec(u.state, u.changes);
          if (spec) {
            const { view } = this;
            queueMicrotask(() => {
              if (view.state === u.state) view.dispatch(spec);
            });
          }
        }
      }
      destroy() {
        window.clearTimeout(this.timer);
      }
    },
    {
      eventHandlers: {
        compositionend() {
          this.schedule();
        },
        blur() {
          this.flush(false);
        },
      },
    },
  );
}

/**
 * Tell the CSS where the text column is (its left edge and width in the
 * viewport), for styles whose colour follows the horizontal position.
 */
function columnAnchor() {
  return ViewPlugin.fromClass(
    class {
      private x = NaN;
      private w = NaN;
      constructor(readonly view: EditorView) {
        this.measure();
      }
      update(u: ViewUpdate) {
        // Scrolling changes the viewport but not where the column is; only a resize moves it.
        if (u.geometryChanged) this.measure();
      }
      measure() {
        const { view } = this;
        // iOS has no fixed backgrounds, so the CSS there ignores the column: nothing to measure.
        if (view.dom.ownerDocument.body.classList.contains("is-ios")) return;
        view.requestMeasure({
          key: this,
          read: () => {
            const r = view.contentDOM.getBoundingClientRect();
            return { x: r.left, w: r.width };
          },
          write: (m) => {
            // Rewriting the variables restyles every coloured span; skip it when nothing moved.
            if (m.x === this.x && m.w === this.w) return;
            this.x = m.x;
            this.w = m.w;
            view.dom.setCssProps({ "--rk-x": `${m.x}px`, "--rk-w": `${m.w}px` });
          },
        });
      }
    },
  );
}

export function rakkanEditor(cfg: RakkanEditorConfig): Extension {
  return [
    parseField,
    columnAnchor(),
    annotate({ enabled: cfg.autoAnnotate }),
    imeFlush(cfg),
    collapseField(cfg),
    decorations(cfg),
    cfg.contentAttributes ? EditorView.contentAttributes.of(cfg.contentAttributes) : [],
    EditorView.domEventHandlers({
      copy: copyHandler(cfg, false),
      cut: copyHandler(cfg, true),
      paste: pasteHandler,
    }),
  ];
}
