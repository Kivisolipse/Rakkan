// What rakkan-mcp's rakkan_threads and rakkan_reply do to a note, without the
// files: the threads as an agent sees them, and a reply with edits, made
// directly or as suggestions by who wrote the words (threads §2, §3).

import type { Author } from "./authors";
import { scanInline } from "./inline";
import { parse } from "./parse";
import { signRevision } from "./sign";
import { stripMarkers } from "./strip";
import { stripThreads, suggestRevision, threadsOf, type AnchorOwner, type SuggestFailure, type Thread, type ThreadStatus } from "./threads";
import type { ParseResult } from "./types";

// ── Finding a passage ───────────────────────────────────────────────────

function hits(s: string, sub: string): number[] {
  const out: number[] = [];
  for (let i = s.indexOf(sub); i >= 0; i = s.indexOf(sub, i + 1)) out.push(i);
  return out;
}

const clip = (s: string, max = 60) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > max ? one.slice(0, max - 1) + "…" : one;
};

/** A passage that is not in the note once (not-found, ambiguous), or an empty one. */
export class LocateError extends Error {
  constructor(
    message: string,
    readonly kind: "not-found" | "ambiguous",
  ) {
    super(message);
  }
}

/** Where `oldText` is in the note: as written, or in the text without markers. */
export function locate(doc: string, oldText: string): { from: number; to: number } {
  if (!oldText) throw new LocateError("oldText is empty; copy the passage to replace from the note", "not-found");
  const unique = (found: number[]) => {
    if (found.length > 1) throw new LocateError(`oldText occurs ${found.length} times; include more of the text around it`, "ambiguous");
    return found.length === 1;
  };
  const raw = hits(doc, oldText);
  if (unique(raw)) return { from: raw[0], to: raw[0] + oldText.length };
  const plain = stripMarkers(parse(doc));
  for (const q of [oldText, stripMarkers(parse(oldText)).text]) {
    if (!q) continue;
    const found = hits(plain.text, q);
    if (unique(found)) return { from: plain.map[found[0]], to: plain.map[found[0] + q.length - 1] + 1 };
  }
  throw new LocateError(`oldText not found: «${clip(oldText)}»`, "not-found");
}

// ── Threads as an agent sees them ───────────────────────────────────────

export interface ThreadEntry {
  id: string;
  path: string;
  /** From 1, as an editor counts. */
  line: number;
  /** The headings the thread sits under, outermost first. */
  heading: string[];
  anchor: { text: string; owner: AnchorOwner };
  /** The paragraph without marks, messages or open suggestions (they read as the original). */
  paragraph: string;
  messages: Array<{ speaker: string; text: string; record?: "was" | "rejected" }>;
  to: string[];
  status: ThreadStatus;
}

export type StatusFilter = ThreadStatus | "all";

const HEADING_RE = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t]*$/;

/** The visible text of line `n`, after its `>` prefix. */
function lineText(r: ParseResult, n: number): string {
  const from = r.lines[n].from + r.lineContexts[n].prefix;
  return stripMarkers(r, from, r.lines[n].to).text;
}

function headingsAt(r: ParseResult, n: number): string[] {
  const stack: Array<{ level: number; text: string }> = [];
  for (let i = 0; i < n; i++) {
    if (r.lineContexts[i].mode !== "prose" || r.lineContexts[i].prefix) continue;
    const m = HEADING_RE.exec(lineText(r, i));
    if (!m) continue;
    const level = m[1].length;
    while (stack.length && stack[stack.length - 1].level >= level) stack.pop();
    stack.push({ level, text: stripThreads(m[2] ?? "").trim() });
  }
  return stack.map((h) => h.text);
}

function paragraphAt(r: ParseResult, n: number): string {
  const inPara = (i: number) => r.lineContexts[i]?.mode === "prose" && /\S/.test(lineText(r, i)) && !HEADING_RE.test(lineText(r, i));
  let a = n;
  let b = n;
  while (a > 0 && inPara(a - 1)) a--;
  while (b + 1 < r.lines.length && inPara(b + 1)) b++;
  const lines: string[] = [];
  for (let i = a; i <= b; i++) lines.push(r.text.slice(r.lines[i].from + r.lineContexts[i].prefix, r.lines[i].to));
  return stripMarkers(parse(stripThreads(lines.join("\n")))).text;
}

/**
 * The threads of a note for rakkan_threads (§3.1): those calling `to` (all, without it) in the states
 * `status` picks, `all` being every state of a talk. A note to oneself and a thread of records only are
 * no agent's business and never listed.
 */
export function threadEntries(path: string, text: string, opts: { book?: Record<string, Author>; to?: string; status?: StatusFilter } = {}): ThreadEntry[] {
  const r = parse(text);
  const status = opts.status ?? "waiting";
  const out: ThreadEntry[] = [];
  for (const t of threadsOf(r, opts.book)) {
    if (!t.status || t.status === "note") continue;
    if (status !== "all" && t.status !== status) continue;
    if (opts.to && !t.to.includes(opts.to)) continue;
    out.push({
      id: t.id,
      path,
      line: t.line + 1,
      heading: headingsAt(r, t.line),
      anchor: { text: t.anchor.text, owner: t.anchor.owner },
      paragraph: paragraphAt(r, t.line),
      messages: t.messages.map((m) => ({ speaker: m.record ? "human" : (m.speaker ?? "human"), text: m.text, ...(m.record ? { record: m.record } : {}) })),
      to: t.to,
      status: t.status,
    });
  }
  return out;
}

// ── A reply ─────────────────────────────────────────────────────────────

/**
 * How an edit went:
 * - direct: made directly and signed (AI text, or `direct` without keep-human);
 * - suggested: written as suggestions for the person to accept;
 * - failed: nothing made, for the reason in `kind`.
 */
export type EditOutcome =
  | { outcome: "direct"; changes: number; lineBreaks?: number }
  | { outcome: "suggested"; suggestions: number; direct: number; unhighlighted: number }
  | { outcome: "failed"; kind: FailKind; message: string };

/**
 * Why an edit failed: multiline (a line break added or removed in a person's words), code or link (a
 * change in code or a link's URL, where a suggestion would break what it suggests in), unwritable (where
 * a suggestion can't be read: a comment, the frontmatter), unmarked (Rakkan can't mark it as the
 * agent's), or not-found / ambiguous (oldText is not in the note once).
 */
export type FailKind = SuggestFailure | "code" | "link" | "not-found" | "ambiguous";

export interface ReplyOptions {
  /** The name the agent signs messages with: a key of the author book. */
  name: string;
  /** Its model ID, which signs its words in the note. */
  model: string;
  text: string;
  edits?: Array<{ oldText: string; newText: string }>;
  /** Change a person's words directly. Never with keep-human. */
  direct?: boolean;
  keepHuman?: boolean;
  book?: Record<string, Author>;
}

export type Replied =
  | { ok: true; text: string; thread: Thread; edits: EditOutcome[] }
  | { ok: false; error: string; edits: EditOutcome[] };

const FAILURE_HINT: Record<FailKind, string> = {
  multiline:
    "it adds or removes a line break in words a person wrote, which a suggestion can't hold. Split it into edits within one line each, or say it in your reply",
  code: "it changes code a person wrote, which a suggestion would break. Say it in your reply instead",
  link: "it changes the URL of a link a person wrote, which a suggestion would break. Say it in your reply instead",
  unwritable: "it falls where a suggestion can't be read (a comment, the frontmatter). Say it in your reply instead",
  unmarked: "Rakkan can't mark it as yours (a quote, code without a declaration, a link with two authors' words). Say it in your reply instead",
  "not-found": "",
  ambiguous: "",
};

/** Who wrote the words `[from, to)` of a note: AI when every visible character in it is an AI's. */
function aiWords(r: ParseResult, from: number, to: number): boolean {
  let any = false;
  for (const s of r.segments) {
    if (s.to <= from || s.from >= to || s.role !== "text") continue;
    for (let p = Math.max(s.from, from); p < Math.min(s.to, to); p++) {
      if (/\s/.test(r.text[p])) continue;
      if (s.attr.kind !== "ai") return false;
      any = true;
    }
  }
  return any;
}

/** Whether changing `a` into `b` touches code or a link's URL in `a`: the part that differs, or the point it goes in. */
function guarded(a: string, b: string): "code" | "link" | null {
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let q = 0;
  while (q < a.length - p && q < b.length - p && a[a.length - 1 - q] === b[b.length - 1 - q]) q++;
  const from = p;
  const to = a.length - q;
  const hit = (x: number, y: number) => (from < to ? from < y && x < to : x < from && from < y);
  const r = parse(a);
  for (let n = 0; n < r.lines.length; n++) {
    const line = r.lines[n];
    if (line.to < from || line.from > Math.max(to, from + 1)) continue;
    const c = r.lineContexts[n];
    if (c.mode === "code" || c.codeFence !== undefined) {
      if (hit(line.from, line.to + 1)) return "code";
      continue;
    }
    if (c.mode !== "prose") continue;
    const at = line.from + c.prefix;
    const scan = scanInline(r.text.slice(at, line.to), { ampLen: c.ampLen, atLen: c.atLen, prose: true, inComment: c.inComment });
    for (const k of scan.skips) {
      if ((k.type === "code" || k.type === "url") && hit(at + k.from, at + k.to)) return k.type === "code" ? "code" : "link";
    }
  }
  return null;
}

/**
 * Reply to the thread `id` of a note (§3.2): make the edits, each directly or as suggestions as §2 says,
 * then add `{>>name: text<<}` at the end of the thread. When an edit fails, nothing is written, and every
 * edit's outcome says what happened, so the agent can split it or say it in words.
 */
export function replyTo(note: string, id: string, o: ReplyOptions): Replied {
  const fail = (error: string, edits: EditOutcome[] = []): Replied => ({ ok: false, error, edits });
  const name = o.name.trim();
  if (!name || /[\s:：]/.test(name) || name === "was" || name === "rejected") return fail("name must be your key in the author book, without spaces or colons");
  if (!o.text.trim()) return fail("text is empty");
  if (o.text.includes("<<}")) return fail("text holds <<}, which would end the message early; leave it out");
  if (/[\r\n\u2028\u2029]/.test(o.text)) return fail("text runs over a line break; a message is one line (CriticMarkup opens and closes on one line)");
  if (!threadsOf(parse(note), o.book).some((t) => t.id === id)) return fail(`no thread ${id} in this note; list them again with rakkan_threads`);

  let doc = note;
  const outcomes: EditOutcome[] = [];
  let failed = false;
  const eol = note.includes("\r\n") ? "\r\n" : "\n";
  const asNote = (s: string) => s.replace(/\r\n|\r|\n/g, eol);
  for (const e of o.edits ?? []) {
    let at: { from: number; to: number };
    try {
      at = locate(doc, asNote(e.oldText));
    } catch (err) {
      const kind = err instanceof LocateError ? err.kind : "not-found";
      outcomes.push({ outcome: "failed", kind, message: (err as Error).message });
      failed = true;
      continue;
    }
    const revised = doc.slice(0, at.from) + asNote(e.newText) + doc.slice(at.to);
    const r = parse(doc);
    if (aiWords(r, at.from, at.to) || (o.direct && !o.keepHuman)) {
      const signed = signRevision(doc, revised, o.model);
      if (signed.rejected.length) {
        outcomes.push({ outcome: "failed", kind: "unmarked", message: FAILURE_HINT.unmarked });
        failed = true;
        continue;
      }
      outcomes.push({ outcome: "direct", changes: signed.changed });
      doc = signed.text;
      continue;
    }
    const guard = guarded(doc, revised);
    if (guard) {
      outcomes.push({ outcome: "failed", kind: guard, message: FAILURE_HINT[guard] });
      failed = true;
      continue;
    }
    const s = suggestRevision(doc, revised, o.model);
    if (!s.ok) {
      outcomes.push({ outcome: "failed", kind: s.reason, message: FAILURE_HINT[s.reason] });
      failed = true;
      continue;
    }
    outcomes.push({ outcome: "suggested", suggestions: s.count, direct: s.direct, unhighlighted: s.unhighlighted });
    doc = s.text;
  }
  if (failed) return fail("some edits could not be made; nothing was written", outcomes);

  // The thread again: the edits may have moved it, or taken its highlight. Its ID stays.
  const thread = threadsOf(parse(doc), o.book).find((t) => t.id === id);
  if (!thread) return fail(`the edits took thread ${id} apart; edit around its messages, not in them`, outcomes);
  const at = thread.range.to;
  const text = `${doc.slice(0, at)}{>>${name}: ${o.text.trim()}<<}${doc.slice(at)}`;
  return { ok: true, text, thread: threadsOf(parse(text), o.book).find((t) => t.id === id)!, edits: outcomes };
}
