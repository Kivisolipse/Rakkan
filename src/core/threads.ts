// Threads: messages left in a note for an agent, and its replies, written in
// CriticMarkup on one line each (`{>>…<<}`), and suggestions (`{~~old~>new~~}`,
// `{++new++}`, `{--old--}`) for words a person wrote, which only the person
// can accept. The plugin and the MCP server share this code.

import { parseAuthor, type Author } from "./authors";
import { scanInline, type Critic, type Range } from "./inline";
import { indexAt, parse } from "./parse";
import { carry } from "./pasteedits";
import { signRevision, type Signed } from "./sign";
import { stripMarkers } from "./strip";
import { lineSyntax } from "./syntax";
import type { ParseResult } from "./types";

// ── CriticMarkup in a note ──────────────────────────────────────────────

/** Every CriticMarkup construct in the note's prose, with offsets in the note, in order. */
export function criticsOf(r: ParseResult): Array<Critic & { line: number }> {
  const out: Array<Critic & { line: number }> = [];
  for (let n = 0; n < r.lines.length; n++) {
    const c = r.lineContexts[n];
    if (c.mode !== "prose") continue;
    const from = r.lines[n].from + c.prefix;
    const content = r.text.slice(from, r.lines[n].to);
    if (!content.includes("{")) continue;
    const scan = scanInline(content, { ampLen: 2, atLen: 2, prose: true, inComment: c.inComment });
    const move = (x?: Range) => (x ? { from: from + x.from, to: from + x.to } : undefined);
    for (const k of scan.critics) {
      const m: Critic & { line: number } = { type: k.type, from: from + k.from, to: from + k.to, line: n };
      if (k.text) m.text = move(k.text);
      if (k.old) m.old = move(k.old);
      if (k.new) m.new = move(k.new);
      out.push(m);
    }
  }
  return out;
}

// ── Threads ─────────────────────────────────────────────────────────────

export type ThreadStatus = "waiting" | "replied" | "done" | "note";
export type AnchorOwner = "human" | "ai" | "mixed";

export interface Message {
  /** The whole `{>>…<<}`. */
  from: number;
  to: number;
  /** What stands between `{>>` and `<<}`, as written. */
  raw: string;
  /** The message without its speaker prefix. */
  text: string;
  /** The author key of the speaker prefix, or null: a message without one is the person's. */
  speaker: string | null;
  /** Whether an AI said it: its speaker is an AI in the author book. */
  agent: boolean;
  /** The agents a person's message calls with `@key`. */
  calls: string[];
  /** A record of an accepted (`was:`) or rejected (`rejected:`) suggestion, not part of the talk (§2.2). */
  record: "was" | "rejected" | null;
}

export interface Thread {
  /** sha1(first message as written + "\n" + n), first 8 hex digits; n counts earlier threads of the note that open the same way (§1.5). */
  id: string;
  /** Line (from 0) of the thread. */
  line: number;
  /** From the anchor's `{==` (or the first message) to the end of the last message. */
  range: Range;
  anchor: {
    /** The `{==…==}` text, or the sentence before the thread on its line. */
    from: number;
    to: number;
    /** As the original reads: suggestions in it read as the text they would replace. */
    text: string;
    /** Whether `{==…==}` marks it. */
    marked: boolean;
    /** Who wrote it, which says whether an agent may change it directly. */
    owner: AnchorOwner;
  };
  messages: Message[];
  /** The agents it is with: whom the person last called, or the agent that last spoke. */
  to: string[];
  /**
   * From the last message of the talk (§1.4). Null for a thread of records only, with no talk: it stays out
   * of the inbox and shows only in the history.
   */
  status: ThreadStatus | null;
}

/** The note's own definitions over the author book's (SPEC §4.3). */
function authorsOf(r: ParseResult, book: Record<string, Author>): Record<string, Author> {
  const out: Record<string, Author> = { ...book };
  for (const [key, raw] of Object.entries(r.definitions)) out[key] = parseAuthor(key, raw);
  return out;
}

/** `key:` or `key：` at the start of a message, where key (or a display name) is an author. */
function speakerOf(raw: string, authors: Record<string, Author>): { key: string; rest: string } | null {
  const body = raw.replace(/^[ \t]+/, "");
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch !== ":" && ch !== "：") continue;
    const name = body.slice(0, i);
    if (!name || /\s/.test(name) || RESERVED.has(name)) return null;
    const a = authors[name] ?? Object.values(authors).find((x) => x.name === name);
    if (a) return { key: a.key, rest: body.slice(i + 1).replace(/^[ \t]+/, "") };
  }
  return null;
}

const KEY_TAIL = /[A-Za-z0-9_-]/;

/** Prefixes of the records of accepted and rejected suggestions: never an author's key (§1.2). */
const RESERVED = new Set(["was", "rejected"]);
const RECORD_RE = /^[ \t]*(was|rejected)[:：][ \t]*/;

/** The AI keys a message calls with `@key`, in order, each once. */
function callsIn(text: string, agents: string[]): string[] {
  const out: string[] = [];
  for (let i = text.indexOf("@"); i >= 0; i = text.indexOf("@", i + 1)) {
    if (i > 0 && /[A-Za-z0-9_.@]/.test(text[i - 1])) continue; // an e-mail address, `@@`
    const key = agents.find((k) => text.startsWith(k, i + 1) && !KEY_TAIL.test(text[i + 1 + k.length] ?? ""));
    if (key && !out.includes(key)) out.push(key);
  }
  return out;
}

const SENTENCE_END = "。！？.!?";
/** Closing quotes and brackets: after a sentence end, they belong to the sentence before (there, `"` can only close). */
const CLOSERS = "」』”’)）】\"";

/** Suggestions in `[from, to)` read as the text they would replace; delimiters, highlights and messages left out. */
function originalOf(text: string, from: number, to: number, critics: Critic[]): { text: string; map: number[] } {
  let out = "";
  const map: number[] = [];
  const drop = new Uint8Array(to - from);
  const cut = (a: number, b: number) => {
    for (let k = Math.max(a, from); k < Math.min(b, to); k++) drop[k - from] = 1;
  };
  for (const c of critics) {
    if (c.to <= from || c.from >= to) continue;
    if (c.type === "comment" || c.type === "add") cut(c.from, c.to);
    else {
      const keep = c.text ?? c.old!;
      cut(c.from, keep.from);
      cut(keep.to, c.to);
    }
  }
  for (let k = from; k < to; k++) {
    if (drop[k - from]) continue;
    out += text[k];
    map.push(k);
  }
  return { text: out, map };
}

function ownerOf(r: ParseResult, from: number, to: number, critics: Critic[]): AnchorOwner {
  let human = false;
  let ai = false;
  const suggested = (pos: number) => critics.some((c) => c.new && pos >= c.new.from && pos < c.new.to);
  for (let i = indexAt(r.segments, from); i >= 0 && i < r.segments.length && r.segments[i].from < to; i++) {
    const s = r.segments[i];
    if (s.role !== "text") continue;
    for (let pos = Math.max(s.from, from); pos < Math.min(s.to, to); pos++) {
      if (/\s/.test(r.text[pos]) || suggested(pos)) continue;
      // Quoted words are no agent's to change either.
      if (s.attr.kind === "ai") ai = true;
      else human = true;
    }
  }
  return human && ai ? "mixed" : ai ? "ai" : "human";
}

/**
 * The threads in a parsed note. `book` is the author book; the note's own
 * definitions are read too. A message's speaker and the agents it calls are
 * known from the authors (SPEC threads §1.2, §1.3).
 */
export function threadsOf(r: ParseResult, book: Record<string, Author> = {}): Thread[] {
  const authors = authorsOf(r, book);
  const agents = Object.values(authors)
    .filter((a) => a.kind === "ai")
    .map((a) => a.key)
    .sort((x, y) => y.length - x.length);
  const critics = criticsOf(r);
  const out: Thread[] = [];
  for (let k = 0; k < critics.length; k++) {
    if (critics[k].type !== "comment") continue;
    const line = critics[k].line;
    // Messages next to each other, with nothing but spaces between, are one thread.
    const msgs = [critics[k]];
    while (
      k + 1 < critics.length &&
      critics[k + 1].type === "comment" &&
      critics[k + 1].line === line &&
      /^[ \t]*$/.test(r.text.slice(msgs[msgs.length - 1].to, critics[k + 1].from))
    )
      msgs.push(critics[++k]);
    const first = msgs[0];
    const lineCritics = critics.filter((c) => c.line === line);

    // The anchor: `{==…==}` right before the first message, or the sentence before it on its line.
    const hl = lineCritics.find((c) => c.type === "highlight" && c.to === first.from);
    let anchor: Thread["anchor"];
    if (hl) {
      const orig = originalOf(r.text, hl.text!.from, hl.text!.to, lineCritics);
      anchor = { from: hl.text!.from, to: hl.text!.to, text: orig.text, marked: true, owner: ownerOf(r, hl.text!.from, hl.text!.to, lineCritics) };
    } else {
      // From the end of what came before on the line (its leader, an earlier thread) up to this one.
      const content = r.lines[line].from + r.lineContexts[line].prefix;
      let start = content + (lineSyntax(r.text.slice(content, r.lines[line].to))[0]?.[0] === 0 ? lineSyntax(r.text.slice(content, r.lines[line].to))[0][1] : 0);
      for (const c of lineCritics) if (c.type === "comment" && c.to <= first.from && c.to > start) start = c.to;
      const orig = originalOf(r.text, start, first.from, lineCritics);
      let end = orig.text.length;
      while (end > 0 && /\s/.test(orig.text[end - 1])) end--;
      // A sentence starts after a sentence end and the closing quotes and brackets right after it, which are
      // the sentence's own. `。！？` end a sentence anywhere; `.!?` only before a space, so a URL or 3.14 does not.
      const starts = (s: number) => {
        let k = s - 1;
        while (k >= 0 && CLOSERS.includes(orig.text[k])) k--;
        if (k < 0) return false;
        const ch = orig.text[k];
        return "。！？".includes(ch) || (".!?".includes(ch) && (s >= end || /\s/.test(orig.text[s])));
      };
      let s = end;
      while (s > 0 && (SENTENCE_END.includes(orig.text[s - 1]) || CLOSERS.includes(orig.text[s - 1]))) s--;
      while (s > 0 && !starts(s)) s--;
      while (s < end && /\s/.test(orig.text[s])) s++;
      const from = s < end ? orig.map[s] : first.from;
      const to = s < end ? orig.map[end - 1] + 1 : first.from;
      anchor = { from, to, text: orig.text.slice(s, end), marked: false, owner: ownerOf(r, from, to, lineCritics) };
    }

    const messages: Message[] = msgs.map((c) => {
      const raw = r.text.slice(c.text!.from, c.text!.to);
      const rec = RECORD_RE.exec(raw);
      const record = rec ? (rec[1] as "was" | "rejected") : null;
      const sp = rec ? null : speakerOf(raw, authors);
      const agent = !!sp && authors[sp.key]?.kind === "ai";
      const text = rec ? raw.slice(rec[0].length) : sp ? sp.rest : raw.trim();
      return { from: c.from, to: c.to, raw, text, speaker: sp?.key ?? null, agent, calls: agent || rec ? [] : callsIn(text, agents), record };
    });

    // Whom it is with (§1.3), and its state from the last message of the talk, records left out (§1.4).
    const talk = messages.filter((m) => !m.record);
    let to: string[] = [];
    for (const m of talk) {
      if (m.agent) to = [m.speaker!];
      else if (m.calls.length) to = m.calls;
    }
    const last = talk[talk.length - 1];
    const status: ThreadStatus | null = !last ? null : last.agent ? "replied" : !to.length ? "note" : last.text === "✓" ? "done" : "waiting";

    out.push({
      id: "",
      line,
      range: { from: hl ? hl.from : first.from, to: messages[messages.length - 1].to },
      anchor,
      messages,
      to,
      status,
    });
  }
  const seen = new Map<string, number>();
  for (const t of out) {
    const first = t.messages[0].raw;
    const n = seen.get(first) ?? 0;
    seen.set(first, n + 1);
    t.id = threadId(first, n);
  }
  return out;
}

/** threadsOf for note text. */
export function parseThreads(text: string, book: Record<string, Author> = {}): Thread[] {
  return threadsOf(parse(text), book);
}

/**
 * A thread's ID (§1.5): its first message as written, and `n`, how many threads of the note before it
 * open with the same one. Neither the anchor (accepting a suggestion changes it) nor the path is in it.
 */
export function threadId(firstMessage: string, n: number): string {
  return sha1Hex(new TextEncoder().encode(`${firstMessage}\n${n}`)).slice(0, 8);
}

// ── Suggestions ─────────────────────────────────────────────────────────

export interface Suggestion {
  type: "sub" | "add" | "del";
  /** The whole construct. */
  from: number;
  to: number;
  line: number;
  /** The text it takes out, and the text it puts in (with its marks). */
  old: string;
  new: string;
}

export function suggestionsOf(r: ParseResult): Suggestion[] {
  return criticsOf(r)
    .filter((c) => c.type === "sub" || c.type === "add" || c.type === "del")
    .map((c) => ({
      type: c.type as Suggestion["type"],
      from: c.from,
      to: c.to,
      line: c.line,
      old: c.old ? r.text.slice(c.old.from, c.old.to) : "",
      new: c.new ? r.text.slice(c.new.from, c.new.to) : "",
    }));
}

export interface ResolveOptions {
  /** Which suggestions (all by default). */
  which?: (s: Suggestion) => boolean;
  /**
   * Keep a record (§2.2, the setting 「保留修改记录」): accepting adds `{>>was: old<<}`, rejecting adds
   * `{>>rejected: new<<}` (its words without marks) at the end of the thread whose anchor holds the
   * suggestion, or right after it, as a thread of its own, when none does. On by default.
   */
  history?: boolean;
}

export interface TextEdit {
  from: number;
  to: number;
  insert: string;
}

/**
 * The edits that accept or reject suggestions in a parsed note, in order and not overlapping, to be made
 * as one change (one undo step). Accepting keeps the new text, marks and all; rejecting puts back the old.
 */
/**
 * A record that could not be written, and why: its words hold `<<}`, which would end the message early
 * (closer), or a line break, which CriticMarkup can't hold (line-break). The suggestion is resolved all
 * the same; the caller says so (a Notice in the plugin, the reply in MCP), never leaves it out silently.
 */
export interface Unrecorded {
  suggestion: Suggestion;
  reason: "closer" | "line-break";
}

export interface Resolved {
  edits: TextEdit[];
  unrecorded: Unrecorded[];
}

export function resolveEdits(r: ParseResult, accept: boolean, opts: ResolveOptions = {}): Resolved {
  const which = opts.which ?? (() => true);
  const history = opts.history ?? true;
  const threads = history ? threadsOf(r) : [];
  const edits: TextEdit[] = [];
  const unrecorded: Unrecorded[] = [];
  for (const s of suggestionsOf(r)) {
    if (!which(s)) continue;
    edits.push({ from: s.from, to: s.to, insert: accept ? s.new : s.old });
    if (!history) continue;
    const words = accept ? s.old : stripMarkers(parse(s.new)).text;
    if (words.includes("<<}")) {
      unrecorded.push({ suggestion: s, reason: "closer" });
      continue;
    }
    if (/[\r\n]/.test(words)) {
      unrecorded.push({ suggestion: s, reason: "line-break" });
      continue;
    }
    const record = `{>>${accept ? "was" : "rejected"}: ${words}<<}`;
    const t = threads.find((x) => x.line === s.line && x.anchor.from <= s.from && s.to <= x.anchor.to);
    const at = t ? t.range.to : s.to;
    edits.push({ from: at, to: at, insert: record });
  }
  // Records go after the text they follow; a thread's records keep the order of their suggestions.
  return { edits: edits.map((e, k) => ({ e, k })).sort((a, b) => a.e.from - b.e.from || a.k - b.k).map((x) => x.e), unrecorded };
}

/** Make edits from resolveEdits (or any in order, not overlapping). */
export function applyEdits(text: string, edits: TextEdit[]): string {
  let out = "";
  let at = 0;
  for (const e of edits) {
    out += text.slice(at, e.from) + e.insert;
    at = e.to;
  }
  return out + text.slice(at);
}

/** `text` with suggestions accepted or rejected, and the records that could not be written (see resolveEdits). */
export function resolve(text: string, accept: boolean, opts: ResolveOptions = {}): { text: string; unrecorded: Unrecorded[] } {
  const { edits, unrecorded } = resolveEdits(parse(text), accept, opts);
  return { text: applyEdits(text, edits), unrecorded };
}

/** resolve, the text only: for callers that keep no record or report none. */
export function resolveSuggestions(text: string, accept: boolean, opts: ResolveOptions = {}): string {
  return resolve(text, accept, opts).text;
}

/** For each character of the note, whether stripThreads leaves it out (1) or keeps it (0). */
export function threadMask(r: ParseResult): Uint8Array {
  const drop = new Uint8Array(r.text.length);
  for (const c of criticsOf(r)) {
    if (c.type === "comment" || c.type === "add") drop.fill(1, c.from, c.to);
    else {
      const keep = c.text ?? c.old!;
      drop.fill(1, c.from, keep.from);
      drop.fill(1, keep.to, c.to);
    }
  }
  return drop;
}

/**
 * The note as it reads for others (§2.3): every message and record left out, `{==` `==}` dropped around
 * the words they mark, and suggestions not yet decided read as rejected, so words the person did not accept
 * show nowhere. Rakkan's own marks are left for the exporter.
 */
export function stripThreads(text: string): string {
  const r = parse(text);
  const critics = criticsOf(r);
  return critics.length ? originalOf(text, 0, text.length, critics).text : text;
}

/**
 * Why a change could not be written as suggestions:
 * - multiline: it adds or removes a line break in words a person wrote (CriticMarkup opens and closes on one line);
 * - unwritable: it falls where CriticMarkup can't be read (code, a link's address…);
 * - unmarked: signing it directly leaves part of it out (signRevision's `rejected`).
 */
export type SuggestFailure = "multiline" | "unwritable" | "unmarked";

export type Suggested =
  | {
      ok: true;
      /** The note with the change written as suggestions. */
      text: string;
      /** The note once they are all accepted: what signing the change directly writes. */
      accepted: string;
      /**
       * The note once they are all rejected: the original, but for the highlights the change touched, whose
       * `{==` `==}` are gone (the suggestion marks the place now), and changes over a line break in AI text,
       * which are made directly.
       */
      rejected: string;
      /** How many suggestions were written. */
      count: number;
      /** How many changes were made directly: over a line break, in AI text only. */
      direct: number;
      /** How many highlights lost their delimiters. */
      unhighlighted: number;
      signed: Signed;
    }
  | { ok: false; reason: SuggestFailure; signed: Signed };

interface Aligned {
  /** For each character, its partner on the other side, or -1 where it changed. */
  pairO: Int32Array;
  pairS: Int32Array;
}

/** Autolinks `<https://…>`, angle brackets included: a suggestion takes one whole, or it stops being a link. */
function autolinksOf(r: ParseResult): Range[] {
  const out: Range[] = [];
  for (let n = 0; n < r.lines.length; n++) {
    const c = r.lineContexts[n];
    if (c.mode !== "prose") continue;
    const from = r.lines[n].from + c.prefix;
    const content = r.text.slice(from, r.lines[n].to);
    if (!content.includes("<")) continue;
    for (const k of scanInline(content, { ampLen: c.ampLen, atLen: c.atLen, prose: true, inComment: c.inComment }).skips) {
      if (k.type === "url" && content[k.from - 1] === "<" && content[k.to] === ">") out.push({ from: from + k.from - 1, to: from + k.to + 1 });
    }
  }
  return out;
}

/**
 * signRevision's own diff between `O` and `S` (character by character in CJK, word by word in Latin text),
 * widened so that no stretch splits a span or quote with its markers and cite, a message or suggestion
 * already there, or a highlight's delimiters: one a change touches goes into the stretch whole, on both sides.
 */
function align(O: string, S: string): Aligned {
  const pairO = new Int32Array(O.length).fill(-1);
  const pairS = new Int32Array(S.length).fill(-1);
  carry(O, "H".repeat(O.length), S).from.forEach((i, j) => {
    if (i >= 0) {
      pairO[i] = j;
      pairS[j] = i;
    }
  });
  const atoms = (r: ParseResult): Range[] => [
    ...r.spans.map((x) => ({ from: x.from, to: x.to })),
    ...criticsOf(r).flatMap((c) =>
      c.type === "highlight"
        ? [
            { from: c.from, to: c.text!.from },
            { from: c.text!.to, to: c.to },
          ]
        : [{ from: c.from, to: c.to }],
    ),
    ...autolinksOf(r),
  ];
  const atomsO = atoms(parse(O));
  const atomsS = atoms(parse(S));
  const release = (a: Range, self: Int32Array, other: Int32Array) => {
    let any = false;
    for (let k = a.from; k < a.to; k++) {
      if (self[k] < 0) continue;
      other[self[k]] = -1;
      self[k] = -1;
      any = true;
    }
    return any;
  };
  for (let again = true; again; ) {
    again = false;
    for (const a of atomsO) if (touched(a, pairO) && release(a, pairO, pairS)) again = true;
    for (const a of atomsS) if (touched(a, pairS) && release(a, pairS, pairO)) again = true;
  }
  return { pairO, pairS };
}

/** Whether a change falls in `a`: a character of it changed, or something went in between two of them. */
function touched(a: Range, self: Int32Array): boolean {
  for (let k = a.from; k < a.to; k++) {
    if (self[k] < 0) return true;
    if (k > a.from && self[k - 1] >= 0 && self[k] !== self[k - 1] + 1) return true;
  }
  return false;
}

/** The changed stretches, in order: `O[i, i2)` became `S[j, j2)`. */
function stretches(O: string, S: string, { pairO, pairS }: Aligned): Array<{ i: number; i2: number; j: number; j2: number }> {
  const out: Array<{ i: number; i2: number; j: number; j2: number }> = [];
  let i = 0;
  let j = 0;
  while (i < O.length || j < S.length) {
    if (i < O.length && j < S.length && pairO[i] === j) {
      i++;
      j++;
      continue;
    }
    let i2 = i;
    while (i2 < O.length && pairO[i2] < 0) i2++;
    let j2 = j;
    while (j2 < S.length && pairS[j2] < 0) j2++;
    out.push({ i, i2, j, j2 });
    i = i2;
    j = j2;
  }
  return out;
}

/** Whether the words around `[from, to)` of a parsed note are all an AI's: those in it, or, with none, those next to it. */
function aiOnly(r: ParseResult, from: number, to: number): boolean {
  const visible = (pos: number) => {
    const s = r.segments[indexAt(r.segments, pos)];
    return s && s.role === "text" && !/\s/.test(r.text[pos]) ? s : undefined;
  };
  let seen = false;
  for (let pos = from; pos < to; pos++) {
    const s = visible(pos);
    if (!s) continue;
    if (s.attr.kind !== "ai") return false;
    seen = true;
  }
  if (seen) return true;
  let before = from - 1;
  while (before >= 0 && !visible(before)) before--;
  let after = to;
  while (after < r.text.length && !visible(after)) after++;
  const sides = [before >= 0 ? visible(before) : undefined, after < r.text.length ? visible(after) : undefined].filter((s) => s);
  return sides.length > 0 && sides.every((s) => s!.attr.kind === "ai");
}

/** `text` without the characters of `drop` (sorted, apart). */
function without(text: string, drop: Range[]): string {
  let out = "";
  let at = 0;
  for (const d of drop) {
    out += text.slice(at, d.from);
    at = d.to;
  }
  return out + text.slice(at);
}

/**
 * Write what `revised` changed in `original` as suggestions by the model `key` (§2): each changed stretch
 * becomes `{~~old~>new~~}`, `{++new++}` or `{--old--}`, the new text marked as signRevision marks it, the
 * words that were kept left outside. Accepting them all gives what signing the change directly writes;
 * rejecting them all gives the original back (see `rejected`). Nothing nests: a highlight the change touches
 * loses its `{==` `==}`. A change that adds or removes a line break can't be a suggestion: in AI text it is
 * made directly, in words a person wrote it is refused.
 */
export function suggestRevision(original: string, revised: string, key?: string): Suggested {
  // Highlights the change touches: their delimiters go, from the original and from the revision alike.
  let O = original;
  let rev = revised;
  const first = signRevision(O, rev, key);
  const al0 = align(O, first.text);
  const drop = criticsOf(parse(O))
    .filter((c) => c.type === "highlight" && touched({ from: c.text!.from - 1, to: c.text!.to + 1 }, al0.pairO))
    .flatMap((c) => [
      { from: c.from, to: c.text!.from },
      { from: c.text!.to, to: c.to },
    ]);
  if (drop.length) {
    // Through the alignment, which keeps a message whole: a plain diff could pair a message's `{` with a
    // highlight's. Then signed again from what the revision shows, so the marks come out as signing writes them.
    const inDrop = (i: number) => drop.some((d) => i >= d.from && i < d.to);
    let raw = "";
    for (let j = 0; j < first.text.length; j++) if (!(al0.pairS[j] >= 0 && inDrop(al0.pairS[j]))) raw += first.text[j];
    rev = stripMarkers(parse(raw)).text;
    O = without(O, drop);
  }

  const signed = drop.length ? signRevision(O, rev, key) : first;
  if (signed.rejected.length) return { ok: false, reason: "unmarked", signed };
  const S = signed.text;
  const before = parse(O);
  let text = "";
  let rejected = "";
  let direct = 0;
  const written: Array<{ from: number; to: number }> = [];
  let at = 0;
  for (const { i, i2, j, j2 } of stretches(O, S, align(O, S))) {
    text += O.slice(at, i);
    rejected += O.slice(at, i);
    at = i2;
    const old = O.slice(i, i2);
    const neu = S.slice(j, j2);
    if (/[\r\n]/.test(old + neu)) {
      if (!aiOnly(before, i, i2)) return { ok: false, reason: "multiline", signed };
      text += neu;
      rejected += neu;
      direct++;
      continue;
    }
    const piece = !old ? `{++${neu}++}` : !neu ? `{--${old}--}` : `{~~${old}~>${neu}~~}`;
    written.push({ from: text.length, to: text.length + piece.length });
    text += piece;
    rejected += old;
  }
  text += O.slice(at);
  rejected += O.slice(at);

  // Each must read back as written, and nothing else may: otherwise it is not written at all.
  const found = suggestionsOf(parse(text));
  const ours = new Set(written.map((w) => `${w.from}:${w.to}`));
  const mine = (s: Suggestion) => ours.has(`${s.from}:${s.to}`);
  if (
    found.filter(mine).length !== written.length ||
    resolveSuggestions(text, true, { which: mine, history: false }) !== S ||
    resolveSuggestions(text, false, { which: mine, history: false }) !== rejected
  )
    return { ok: false, reason: "unwritable", signed };
  return { ok: true, text, accepted: S, rejected, count: written.length, direct, unhighlighted: drop.length / 2, signed };
}

// ── SHA-1 ───────────────────────────────────────────────────────────────

/** SHA-1 of `data` as lowercase hex (pure, so it works wherever the plugin does). An ID, not a seal. */
export function sha1Hex(data: Uint8Array): string {
  const h = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0]);
  const padded = new Uint8Array(((data.length + 9 + 63) >> 6) << 6);
  padded.set(data);
  padded[data.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor((data.length * 8) / 0x100000000));
  view.setUint32(padded.length - 4, (data.length * 8) >>> 0);
  const w = new Uint32Array(80);
  const rotl = (x: number, n: number) => (x << n) | (x >>> (32 - n));
  for (let off = 0; off < padded.length; off += 64) {
    for (let t = 0; t < 16; t++) w[t] = view.getUint32(off + t * 4);
    for (let t = 16; t < 80; t++) w[t] = rotl(w[t - 3] ^ w[t - 8] ^ w[t - 14] ^ w[t - 16], 1);
    let [a, b, c, d, e] = h;
    for (let t = 0; t < 80; t++) {
      const f = t < 20 ? (b & c) | (~b & d) : t < 40 ? b ^ c ^ d : t < 60 ? (b & c) | (b & d) | (c & d) : b ^ c ^ d;
      const k = t < 20 ? 0x5a827999 : t < 40 ? 0x6ed9eba1 : t < 60 ? 0x8f1bbcdc : 0xca62c1d6;
      const tmp = (rotl(a, 5) + f + e + k + w[t]) | 0;
      e = d;
      d = c;
      c = rotl(b, 30);
      b = a;
      a = tmp;
    }
    h[0] += a;
    h[1] += b;
    h[2] += c;
    h[3] += d;
    h[4] += e;
  }
  return Array.from(h, (x) => x.toString(16).padStart(8, "0")).join("");
}
