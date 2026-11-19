// Writing a message into a note from the plugin: on a selection, after the
// sentence the cursor is in, or at the end of the thread it is in (threads §4.1).

import type { Author } from "./authors";
import { scanInline, type Range } from "./inline";
import { suggestionsOf, threadsOf, type Suggestion, type Thread } from "./threads";
import type { ParseResult } from "./types";

export interface MessageInsert {
  from: number;
  to: number;
  insert: string;
  /** Where the cursor goes: after the message. */
  cursor: number;
}

/**
 * Why a message can't go where it was asked:
 * - empty: nothing to say;
 * - closer: the text holds `<<}`, which would end the message early;
 * - multiline: the selection runs over a line break (a message and its highlight stay on one line);
 * - inside: the place is no prose line, or cuts through code, a link, math, a message or a suggestion.
 */
export type ComposeError = "empty" | "closer" | "multiline" | "inside";

const SENTENCE_END = "。！？.!?";
const CLOSERS = "」』”’)）】\"";

/** The words of a message on one line: line breaks become spaces. */
function oneLine(text: string): string {
  return text.replace(/\s*[\r\n\u2028\u2029]+\s*/g, " ").trim();
}

/** `@key words` for an agent, the words alone for a note to oneself; the call is not doubled. */
export function messageBody(key: string | null, text: string): string | ComposeError {
  const words = oneLine(text);
  if (!words) return "empty";
  if (words.includes("<<}")) return "closer";
  if (!key) return words;
  return words.startsWith(`@${key}`) ? words : `@${key} ${words}`;
}

/** The line holding `pos`. */
function lineOf(r: ParseResult, pos: number): number {
  let lo = 0;
  let hi = r.lines.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (r.lines[mid].from <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** What a message can't cut through on line `n`: code, links, math, comments and CriticMarkup, as absolute ranges. */
function atomsOn(r: ParseResult, n: number): Range[] {
  const c = r.lineContexts[n];
  const from = r.lines[n].from + c.prefix;
  const scan = scanInline(r.text.slice(from, r.lines[n].to), { ampLen: c.ampLen, atLen: c.atLen, prose: true, inComment: c.inComment });
  return [...scan.skips, ...scan.critics].map((k) => ({ from: from + k.from, to: from + k.to }));
}

const strictlyIn = (pos: number, a: Range) => a.from < pos && pos < a.to;

/**
 * A new thread: on the selection `[from, to)` as `{==…==}{>>body<<}`, or with an empty selection after the
 * sentence the cursor is in (its end mark and any closing quotes or brackets; the line's end without one).
 * Placed right after a thread, the message joins it as its last.
 */
export function composeMessage(r: ParseResult, from: number, to: number, key: string | null, text: string): MessageInsert | ComposeError {
  const body = messageBody(key, text);
  if (body === "empty" || body === "closer" || body === "multiline" || body === "inside") return body;
  const n = lineOf(r, from);
  const line = r.lines[n];
  const c = r.lineContexts[n];
  if (c.mode !== "prose" || from < line.from + c.prefix) return "inside";
  const atoms = atomsOn(r, n);
  const message = `{>>${body}<<}`;

  if (to > from) {
    if (to > line.to) return "multiline";
    if (atoms.some((a) => strictlyIn(from, a) || strictlyIn(to, a) || (from <= a.from && a.to <= to && a.to > a.from))) return "inside";
    const insert = `{==${r.text.slice(from, to)}==}${message}`;
    return { from, to, insert, cursor: from + insert.length };
  }

  let end = -1;
  for (let i = from; i < line.to && end < 0; i++) {
    const a = atoms.find((x) => x.from <= i && i < x.to);
    if (a) {
      i = a.to - 1;
      continue;
    }
    const ch = r.text[i];
    if (!SENTENCE_END.includes(ch)) continue;
    // A full stop in ASCII ends a sentence before a space, the line's end or a closing mark (not in 3.14 or e.g.).
    const next = r.text[i + 1] ?? "\n";
    if (".!?".includes(ch) && i + 1 < line.to && !/\s/.test(next) && !CLOSERS.includes(next) && next !== "{" && next !== "&" && next !== "@") continue;
    end = i + 1;
  }
  if (end < 0) {
    end = line.to;
    while (end > from && /[ \t]/.test(r.text[end - 1])) end--;
  }
  // Past closing quotes and brackets, the markers that close a span here, and a thread already there.
  for (let moved = true; moved; ) {
    moved = false;
    while (end < line.to && CLOSERS.includes(r.text[end])) {
      end++;
      moved = true;
    }
    for (const s of r.spans) {
      if (s.contentTo === end && s.to > end && s.to <= line.to) {
        end = s.to;
        moved = true;
      }
    }
  }
  const here = threadsOf(r).find((t) => t.range.from <= end && end <= t.range.to && lineOf(r, t.range.from) === n);
  if (here) end = here.range.to;
  return { from: end, to: end, insert: message, cursor: end + message.length };
}

/** The thread whose messages hold `pos` (its ends included). */
export function threadAt(r: ParseResult, pos: number, book?: Record<string, Author>): Thread | undefined {
  return threadsOf(r, book).find((t) => t.range.from <= pos && pos <= t.range.to);
}

/** Whether a thread is closed: its last message, records left aside, is `✓`. Who it calls doesn't matter here. */
export function threadClosed(t: Thread): boolean {
  for (let i = t.messages.length - 1; i >= 0; i--) if (!t.messages[i].record) return t.messages[i].text === "✓";
  return false;
}

/**
 * How a reply goes into a thread, by the rule that a thread whose last message is `✓` is closed:
 * - reply (回复这串): at the end of an open thread; it calls the agent again;
 * - close (回复并结束): at the end of an open thread, followed by `{>>✓<<}`; no agent is called;
 * - reopen (重新打开并回复): after the `✓` of a closed thread, which opens it again;
 * - add (补充一句): before the last `✓` of a closed thread, which stays closed.
 */
export type ReplyMode = "reply" | "close" | "reopen" | "add";

/** The modes for the thread at `pos`: reply and close when it is open, reopen and add when it is closed. */
export function replyModes(r: ParseResult, pos: number): ReplyMode[] {
  const t = threadAt(r, pos);
  if (!t) return [];
  return threadClosed(t) ? ["reopen", "add"] : ["reply", "close"];
}

/** A message without a prefix in the thread at `pos`, as `mode` says; "state" when the mode doesn't fit the thread. */
export function replyInThread(r: ParseResult, pos: number, text: string, mode: ReplyMode = "reply"): MessageInsert | ComposeError | "state" | null {
  const t = threadAt(r, pos);
  if (!t) return null;
  const closed = threadClosed(t);
  if (closed !== (mode === "reopen" || mode === "add")) return "state";
  const body = messageBody(null, text);
  if (body === "empty" || body === "closer" || body === "multiline" || body === "inside") return body;
  const message = `{>>${body}<<}`;
  if (mode === "add") {
    let tick = t.messages.length - 1;
    while (t.messages[tick].record) tick--;
    const at = t.messages[tick].from;
    return { from: at, to: at, insert: message, cursor: at + message.length };
  }
  const insert = mode === "close" ? `${message}{>>✓<<}` : message;
  return { from: t.range.to, to: t.range.to, insert, cursor: t.range.to + insert.length };
}

/** The suggestion at `pos`, its delimiters included. */
export function suggestionAt(r: ParseResult, pos: number): Suggestion | undefined {
  return suggestionsOf(r).find((s) => s.from <= pos && pos <= s.to);
}
