// rakkan-mcp: the rakkan command's sign and lint as MCP tools, in front of a
// filesystem MCP server.
//
//   rakkan-mcp [--keep-human] [--deny-dir NAME]... [--book PATH] -- <command> [args...]
//
// Starts <command> as a stdio MCP server and passes every message through,
// adding two tools to its list:
//
//   rakkan_sign  edit a note and mark exactly what changed, as `rakkan sign` does
//   rakkan_lint  what `rakkan lint` reports, with the note's authorship shares
//
// Notes are read and written through the wrapped server's own read_text_file
// and write_file, so its allowed directories and filters apply. The agent
// skill in skills/rakkan describes how agents sign; the server's instructions
// say the same in short.

import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { carryOwners, lint, mayHaveMarkers, parse, parseAuthor, parseBook, signRevision, stripMarkers, type Author, type ParseResult, type Stripped } from "../src/core";
import { setLanguage, t } from "../src/i18n";
import {
  classifyMutatingTool,
  createDenyChecker,
  extractPaths,
  filterDeniedListing,
  isListingTool,
  isMarkdownTarget,
  isNotFoundError,
  resolveCandidateRoots,
} from "./policy";

setLanguage("en");

// ── Types & Tools ───────────────────────────────────────────────────────

type Id = string | number;
interface Message {
  jsonrpc?: string;
  id?: Id;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { code: number; message: string };
}

const SKILL = "https://github.com/Kivisolipse/Rakkan/blob/main/skills/rakkan/SKILL.md";

function buildInstructions(keepHuman: boolean): string {
  return [
    `Notes here are signed with Rakkan markers (${SKILL}): unmarked text is human, so every word you write carries a mark and every mark already there survives your edit. Sign with your model ID as the API spells it, e.g. claude-opus-5-5.`,
    "New paragraphs: put them in an AI block of your own, a line `&& Name (model-id)` before and a line `&&` after, each with a blank line around it (none needed above the opener right below the frontmatter). Blocks don't nest; a list or blockquote goes inside the block whole.",
    "Changing someone else's words: use rakkan_sign with plain newText; it marks exactly the characters you changed and keeps every other author's marks. A few words of your own inside their text may also be marked by hand as `&&words&&[@model-id]`.",
    "Keep every existing mark: `&&`, `@@…@@` (the author's own words inside AI text), block lines, `[@key]` and definition lines at the end of a note. Quote word for word as `「…」[@key]`.",
    "Before you finish, run rakkan_lint on each note you wrote and fix the problems your edit caused.",
    keepHuman ? "Human-written text is kept as written here: rakkan_sign refuses edits that delete or replace it, so add your words next to it." : "",
    "If the folder has an AGENTS.md, it sets local rules, such as the name to sign blocks with.",
  ]
    .filter(Boolean)
    .join("\n");
}

function buildRakkanTools(keepHuman: boolean) {
  return [
    {
      name: "rakkan_sign",
      title: "Edit and sign (Rakkan)",
      description:
        "Edit a Markdown note and let Rakkan mark exactly the characters you changed as your model's, like `rakkan sign`: words you kept keep their author, `@@` islands and other models' [@key] included, even where your newText dropped their markers. Write newText as plain words; a new paragraph may come in your own AI block. Use this instead of edit_file to change prose that someone else wrote. Changes it can't mark (in quotes, code) are not made: those lines keep the original, and the report says what you wrote there. It also reports changes that landed in another model's AI block." +
        (keepHuman ? " Human-written text cannot be deleted or replaced here." : ""),
      inputSchema: {
        type: "object",
        properties: {
          path: { type: "string", description: "The note to edit." },
          edits: {
            type: "array",
            description: "Replacements, applied in order to the note as it reads after the previous one.",
            items: {
              type: "object",
              properties: {
                oldText: { type: "string", description: "The passage to replace, copied from the note. Markers may be included or left out. It must occur once." },
                newText: { type: "string", description: "What the passage should read, in plain words." },
              },
              required: ["oldText", "newText"],
            },
          },
          model: { type: "string", description: "Your model ID as your provider's API spells it, e.g. claude-opus-5-5. If you don't know it, your model family (Claude, GPT, …)." },
          name: { type: "string", description: "The name you sign blocks with, if the folder's rules give you one. An AI block signed with this name and no model ID counts as yours." },
          dryRun: { type: "boolean", description: "Show the result without writing it.", default: false },
        },
        required: ["path", "edits", "model"],
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    {
      name: "rakkan_lint",
      title: "Lint (Rakkan)",
      description:
        "Check a note's Rakkan markers, like `rakkan lint`: AI blocks without a closer or blank lines, markers without a partner or that do nothing where they are, [@key] that neither the note nor the author book defines, markers swallowed by math, code spans over lines (Rakkan reads a line at a time). Prints line:column, a code and a message for each problem, then the share of human, AI and quoted text and the AI text by author. Run it on every note you wrote before you finish.",
      inputSchema: {
        type: "object",
        properties: { path: { type: "string", description: "The note to check." } },
        required: ["path"],
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
  ];
}


function countOf(s: string, sub: string): number[] {
  const hits: number[] = [];
  for (let i = s.indexOf(sub); i >= 0; i = s.indexOf(sub, i + 1)) hits.push(i);
  return hits;
}

const clip = (s: string, max = 60) => {
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > max ? one.slice(0, max - 1) + "…" : one;
};

/** Where `oldText` is in the note: as written, or in the text without markers. */
export function locate(doc: string, oldText: string, stripped?: Stripped | (() => Stripped)): { from: number; to: number } {
  if (!oldText) throw new Error("oldText is empty; copy the passage to replace from the note");
  const unique = (hits: number[]) => {
    if (hits.length > 1) throw new Error(`oldText occurs ${hits.length} times; include more of the text around it`);
    return hits.length === 1;
  };
  const raw = countOf(doc, oldText);
  if (unique(raw)) return { from: raw[0], to: raw[0] + oldText.length };
  const plain = typeof stripped === "function" ? stripped() : (stripped ?? stripMarkers(parse(doc)));
  const matchInPlain = (q: string) => {
    if (!q) return null;
    const hits = countOf(plain.text, q);
    return unique(hits) ? { from: plain.map[hits[0]], to: plain.map[hits[0] + q.length - 1] + 1 } : null;
  };
  const direct = matchInPlain(oldText);
  if (direct) return direct;
  if (mayHaveMarkers(oldText)) {
    const strippedOld = stripMarkers(parse(oldText)).text;
    if (strippedOld && strippedOld !== oldText) {
      const hit = matchInPlain(strippedOld);
      if (hit) return hit;
    }
  }
  throw new Error(`oldText not found: «${clip(oldText)}»`);
}

/** One code per character of the note without markers: H for human-written text, x for anything else. */
function humanCodes(r: ParseResult, map: number[]): string {
  const kind = new Uint8Array(r.text.length);
  for (const s of r.segments) if (s.role === "text" && s.attr.kind === "human") kind.fill(1, s.from, s.to);
  return map.map((pos) => (kind[pos] ? "H" : "x")).join("");
}

/** Human-written characters (not whitespace) that `revised` no longer has. */
export function humanLost(
  original: ParseResult,
  revised: ParseResult,
  originalStripped?: Stripped,
  revisedStripped?: Stripped,
  requireHumanAttribution = false,
): number {
  const a = originalStripped ?? stripMarkers(original);
  const b = revisedStripped ?? stripMarkers(revised);
  const codes = humanCodes(original, a.map);
  const carried = carryOwners(a.text, codes, b.text);
  const revisedCodes = requireHumanAttribution ? humanCodes(revised, b.map) : null;
  const count = (text: string, owners: string, actual?: string | null) => {
    let n = 0;
    let off = 0;
    for (const ch of text) {
      if (owners[off] === "H" && (!actual || actual[off] === "H") && /\S/.test(ch)) n++;
      off += ch.length;
    }
    return n;
  };
  return Math.max(0, count(a.text, codes) - count(b.text, carried.owners, revisedCodes));
}

const pct = (n: number, total: number) => (total ? `${Math.round((n / total) * 1000) / 10}%` : "-");

function lintLines(r: ParseResult, book: Record<string, Author>): string[] {
  return lint(r, book).map((i) => `- ${i.line + 1}:${i.from - r.lines[i.line].from + 1}  ${i.code}  ${t(i.message, i.vars)}`);
}

/** Count non-whitespace Unicode code points in `text[from..to)` in a single pass without allocations. */
export function countNonSpace(text: string, from: number, to: number): number {
  let n = 0;
  for (let i = from; i < to; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < to) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
      n++;
      continue;
    }
    if (code <= 0x20) {
      if (code !== 0x20 && (code < 0x09 || code > 0x0d)) n++;
      continue;
    }
    if (code < 0x7f) {
      n++;
      continue;
    }
    if (
      code !== 0x00a0 &&
      code !== 0x1680 &&
      (code < 0x2000 || code > 0x200a) &&
      code !== 0x2028 &&
      code !== 0x2029 &&
      code !== 0x202f &&
      code !== 0x205f &&
      code !== 0x3000 &&
      code !== 0xfeff
    ) {
      n++;
    }
  }
  return n;
}

export function shares(r: ParseResult): string[] {
  const { human, ai, quote, quoteByKey } = r.stats;
  const total = human + ai + quote;
  const out = [`Human ${pct(human, total)} · AI ${pct(ai, total)} · quotes ${pct(quote, total)} (${total} characters)`];
  // AI text by who signed it: the block signature, or the author behind `[@key]`.
  const by = new Map<string, number>();
  const labels = new Map<string, string>();
  for (const s of r.segments) {
    if (s.role !== "text" || s.attr.kind !== "ai") continue;
    const a = s.attr;
    let who = "AI";
    if (a.key) {
      let label = labels.get(a.key);
      if (label === undefined) {
        const def = r.definitions[a.key];
        const au = def ? parseAuthor(a.key, def) : undefined;
        label = au?.name && au.id ? `${au.name} (${au.id})` : (au?.name ?? au?.id ?? a.key);
        labels.set(a.key, label);
      }
      who = label;
    } else if (a.block !== undefined) who = r.blocks[a.block]?.signature.raw ?? "AI";
    const n = countNonSpace(r.text, s.from, s.to);
    if (n) by.set(who, (by.get(who) ?? 0) + n);
  }
  const authors = [...by].sort((x, y) => y[1] - x[1]);
  if (authors.length) out.push(`AI by author: ${authors.map(([k, n]) => `${k} ${n}`).join(", ")}`);
  const quotes = Object.entries(quoteByKey).sort((x, y) => y[1] - x[1]);
  if (quotes.length) out.push(`Quotes by source: ${quotes.map(([k, n]) => `${k} ${n}`).join(", ")}`);
  return out;
}

export interface RakkanHandlerDeps {
  readNote: (path: string) => Promise<string>;
  writeNote: (path: string, content: string) => Promise<void>;
  loadBook: () => Promise<Record<string, Author>>;
  keepHuman?: boolean;
  denyDirs?: string[];
  denied?: (path: string) => string | null;
}

export function createHandlers(deps: RakkanHandlerDeps): Record<string, (args: Record<string, unknown>) => Promise<string>> {
  const { readNote, writeNote, loadBook, keepHuman = false, denyDirs = [] } = deps;
  const isDenied = deps.denied ?? createDenyChecker(denyDirs);

  async function rakkanSign(args: Record<string, unknown>): Promise<string> {
    const path = String(args.path ?? "");
    const block = isDenied(path);
    if (block) throw new Error(block);
    const edits = args.edits as Array<{ oldText: string; newText: string }> | undefined;
    if (!Array.isArray(edits) || !edits.length) throw new Error("edits must be a non-empty array of { oldText, newText }");
    if (edits.some((e) => typeof e?.oldText !== "string" || typeof e?.newText !== "string")) throw new Error("every edit needs oldText and newText strings");
    const model = typeof args.model === "string" ? args.model.trim() : "";
    if (!model || /[\s[\]]/.test(model)) throw new Error("model must be your model ID without spaces or brackets, e.g. claude-opus-5-5");
    const name = typeof args.name === "string" ? args.name.trim() : "";
    const dryRun = args.dryRun === true;

    const beforePromise = readNote(path);
    const bookPromise = loadBook();
    bookPromise.catch(() => {});
    const before = await beforePromise;
    // The note is signed as it is, line ends and all (SPEC §3): only the edits take the note's line end.
    const original = before;
    const eol = before.includes("\r\n") ? "\r\n" : "\n";
    const asNote = (s: string) => s.replace(/\r\n|\r|\n/g, eol);

    let originalParsed: ParseResult | undefined;
    let originalStripped: Stripped | undefined;
    const getOriginalParsed = () => (originalParsed ??= parse(original));
    const getOriginalStripped = () => (originalStripped ??= stripMarkers(getOriginalParsed()));

    let revised = original;
    let revisedParsed: ParseResult | undefined;
    let revisedStripped: Stripped | undefined;
    const getRevisedParsed = () => (revised === original ? getOriginalParsed() : (revisedParsed ??= parse(revised)));
    const getRevisedStripped = () => (revised === original ? getOriginalStripped() : (revisedStripped ??= stripMarkers(getRevisedParsed())));

    edits.forEach((e, i) => {
      try {
        let at: { from: number; to: number };
        const normalizedOld = asNote(e.oldText);
        try {
          at = locate(revised, normalizedOld, getRevisedStripped);
        } catch (err) {
          if (normalizedOld === e.oldText) throw err;
          at = locate(revised, e.oldText, getRevisedStripped);
        }
        const next = revised.slice(0, at.from) + asNote(e.newText) + revised.slice(at.to);
        if (next !== revised) {
          revised = next;
          revisedParsed = undefined;
          revisedStripped = undefined;
        }
      } catch (err) {
        throw new Error(`edit ${i + 1}: ${(err as Error).message}. Nothing was written.`);
      }
    });
    if (keepHuman) {
      const lost = humanLost(getOriginalParsed(), getRevisedParsed(), getOriginalStripped(), getRevisedStripped());
      if (lost) {
        throw new Error(
          `these edits would delete or replace ${lost} human-written character${lost > 1 ? "s" : ""}. Human text is kept as written here: leave it and add your words next to it. Nothing was written.`,
        );
      }
    }
    const signed = signRevision(original, revised, model, {
      before: getOriginalParsed(),
      after: getRevisedParsed(),
      beforeStripped: getOriginalStripped(),
      afterStripped: getRevisedStripped(),
    });
    let signedParsed: ParseResult | undefined =
      signed.text === revised ? getRevisedParsed() : signed.text === original ? getOriginalParsed() : undefined;
    const getSignedParsed = () => (signedParsed ??= parse(signed.text));
    // A block signed with the agent's own name and no model ID (written before IDs were recorded) is the agent's own.
    if (name && signed.foreign.length) {
      const r = getSignedParsed();
      signed.foreign = signed.foreign.filter((n) => {
        const b = r.blocks.find((x) => x.openLine < n && n <= x.lastLine);
        return !(b && !b.signature.id && b.signature.name === name);
      });
    }
    const result = signed.text;
    if (result === before && !signed.rejected.length) return `No changes: the edits leave ${path} as it is.`;
    if (!dryRun) {
      const now = await readNote(path);
      if (now !== before) throw new Error(`${path} changed while the edit was being signed; read it again and retry. Nothing was written.`);
      await writeNote(path, result);
    }

    const out = [`${dryRun ? "Dry run: would sign" : "Signed"} ${signed.changed} change${signed.changed === 1 ? "" : "s"} in ${path} as ${model}.`];
    const notes = [
      ...signed.rejected.map((g) => {
        const what = g.count ? `the original line${g.count === 1 ? " was" : "s were"} kept here` : "the lines you added here were left out";
        const msg = `Your change here holds a quote, code, or a link with two authors' words, which sign can't mark, so ${what}. You wrote: ${JSON.stringify(g.revised)}. To make it, write it by hand with edit_file, marking your words as &&words&&[@${model}], then run rakkan_lint.`;
        return [g.line, "unmarked", msg] as const;
      }),
      ...signed.foreign.map((n) => [n, "foreign-block", "Your changes here are inside an AI block another model signed, so they count as that model's."] as const),
      ...signed.tasks.map((n) => [n, "task", "You ticked or unticked this task. A task's box is syntax, so who ticked it isn't recorded: tell the person."] as const),
    ].sort((x, y) => x[0] - y[0]);
    if (notes.length) out.push(...notes.map(([n, code, msg]) => `- ${n + 1}  ${code}  ${msg}`));
    const book = await bookPromise;
    const issues = lintLines(getSignedParsed(), book);
    const had = lintLines(getOriginalParsed(), book).length;
    out.push(issues.length ? `Lint (${had} before the edit):` : "Lint: no problems.", ...issues);
    out.push("", "```diff", diff(original, signed.text), "```");
    return out.join("\n");
  }

  async function rakkanLint(args: Record<string, unknown>): Promise<string> {
    const path = String(args.path ?? "");
    const block = isDenied(path);
    if (block) throw new Error(block);
    const [note, book] = await Promise.all([readNote(path), loadBook()]);
    const r = parse(note);
    const issues = lintLines(r, book);
    return [`${path}: ${issues.length ? `${issues.length} problem${issues.length > 1 ? "s" : ""}` : "no problems"}.`, ...issues, ...shares(r)].join("\n");
  }

  return {
    rakkan_sign: rakkanSign,
    rakkan_lint: rakkanLint,
  };
}

/** A unified diff of the lines that differ, in hunks with two lines of context. */
function diff(a: string, b: string): string {
  const x = a.split("\n");
  const y = b.split("\n");
  let s = 0;
  while (s < x.length && s < y.length && x[s] === y[s]) s++;
  let ex = x.length;
  let ey = y.length;
  while (ex > s && ey > s && x[ex - 1] === y[ey - 1]) {
    ex--;
    ey--;
  }
  const xs = x.slice(s, ex);
  const ys = y.slice(s, ey);
  const n = xs.length;
  const m = ys.length;
  // Every line as [kind, text, old line, new line] (1-based).
  type Op = [" " | "-" | "+", string, number, number];
  const ops: Op[] = [];
  for (let k = 0; k < s; k++) ops.push([" ", x[k], k + 1, k + 1]);
  let i = 0;
  let j = 0;
  if (n * m <= 250_000) {
    const dp = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
    for (let p = n - 1; p >= 0; p--) for (let q = m - 1; q >= 0; q--) dp[p][q] = xs[p] === ys[q] ? dp[p + 1][q + 1] + 1 : Math.max(dp[p + 1][q], dp[p][q + 1]);
    while (i < n || j < m) {
      if (i < n && j < m && xs[i] === ys[j]) {
        ops.push([" ", xs[i], s + i + 1, s + j + 1]);
        i++;
        j++;
      } else if (i < n && (j === m || dp[i + 1][j] >= dp[i][j + 1])) {
        ops.push(["-", xs[i], s + i + 1, s + j + 1]);
        i++;
      } else {
        ops.push(["+", ys[j], s + i + 1, s + j + 1]);
        j++;
      }
    }
  } else {
    for (; i < n; i++) ops.push(["-", xs[i], s + i + 1, s + 1]);
    for (; j < m; j++) ops.push(["+", ys[j], s + n + 1, s + j + 1]);
  }
  for (let k = ex; k < x.length; k++) ops.push([" ", x[k], k + 1, ey + (k - ex) + 1]);

  const CONTEXT = 2;
  const out: string[] = [];
  for (let k = 0; k < ops.length; ) {
    if (ops[k][0] === " ") {
      k++;
      continue;
    }
    const from = Math.max(0, k - CONTEXT);
    let to = k;
    // Extend over changes, joining the next one when the gap is short.
    while (to < ops.length) {
      if (ops[to][0] !== " ") {
        to++;
        continue;
      }
      let gap = to;
      while (gap < ops.length && ops[gap][0] === " ") gap++;
      if (gap < ops.length && gap - to <= CONTEXT * 2) to = gap;
      else break;
    }
    const end = Math.min(ops.length, to + CONTEXT);
    const hunk = ops.slice(from, end);
    const oldLen = hunk.filter((o) => o[0] !== "+").length;
    const newLen = hunk.filter((o) => o[0] !== "-").length;
    out.push(`@@ -${hunk[0][2]},${oldLen} +${hunk[0][3]},${newLen} @@`, ...hunk.map((o) => o[0] + o[1]));
    k = end;
  }
  return out.join("\n");
}

// ── Routing & CLI Entrypoint ────────────────────────────────────────────

function main() {
  const argv = process.argv.slice(2);
  const sep = argv.indexOf("--");
  if (sep < 0 || sep === argv.length - 1) {
    process.stderr.write("usage: rakkan-mcp [--keep-human] [--deny-dir NAME]... [--book PATH] -- <command> [args...]\n");
    process.exit(2);
  }
  const own = argv.slice(0, sep);
  const [command, ...commandArgs] = argv.slice(sep + 1);
  const keepHuman = own.includes("--keep-human");
  const denyDirs: string[] = [];
  let bookPath: string | undefined;
  for (let i = 0; i < own.length; i++) {
    if (own[i] === "--deny-dir" && own[i + 1]) denyDirs.push(own[++i]);
    else if (own[i] === "--book" && own[i + 1]) bookPath = own[++i];
  }

  const child = spawn(command, commandArgs, { stdio: ["pipe", "pipe", "inherit"] });
  child.on("exit", (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
  child.on("error", (e) => {
    process.stderr.write(`rakkan-mcp: cannot start ${command}: ${e.message}\n`);
    process.exit(1);
  });
  for (const s of ["SIGTERM", "SIGINT"] as const) process.on(s, () => child.kill(s));

  const toChild = (line: string) => child.stdin.write(line + "\n");
  const toParent = (line: string) => process.stdout.write(line + "\n");
  const idKey = (id: Id) => JSON.stringify(id);

  const pending = new Map<string, { resolve: (m: Message) => void }>();
  const listing = new Set<string>();
  const initializing = new Set<string>();
  const listingCalls = new Map<string, { toolName: string; basePath: string }>();
  let innerTools: Set<string> | null = null;
  let innerToolsPromise: Promise<Set<string>> | null = null;
  let seq = 0;

  function request(method: string, params: Record<string, unknown>): Promise<Message> {
    const id = `rakkan:${++seq}`;
    return new Promise((resolve) => {
      pending.set(idKey(id), { resolve });
      toChild(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  async function callInner(name: string, args: Record<string, unknown>): Promise<string> {
    const m = await request("tools/call", { name, arguments: args });
    if (m.error) throw new Error(m.error.message);
    const res = m.result as { content?: Array<{ type: string; text?: string }>; isError?: boolean; structuredContent?: { content?: unknown } };
    const text = (res.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("");
    if (res.isError) throw new Error(text || `${name} failed`);
    return typeof res.structuredContent?.content === "string" ? res.structuredContent.content : text;
  }

  async function tools(): Promise<Set<string>> {
    if (innerTools) return innerTools;
    innerToolsPromise ??= request("tools/list", {}).then((m) => {
      innerTools = new Set(((m.result?.tools as Array<{ name: string }>) ?? []).map((t) => t.name));
      return innerTools;
    });
    return innerToolsPromise;
  }

  async function readNote(path: string): Promise<string> {
    const have = await tools();
    return callInner(have.has("read_text_file") || !have.has("read_file") ? "read_text_file" : "read_file", { path });
  }

  async function writeNote(path: string, content: string): Promise<void> {
    await callInner("write_file", { path, content });
  }

  async function loadBook(): Promise<Record<string, Author>> {
    if (!bookPath) return {};
    try {
      return parseBook(await readNote(bookPath));
    } catch {
      return {};
    }
  }

  const candidateRoots = resolveCandidateRoots(commandArgs);
  const denied = createDenyChecker(denyDirs, { baseDirs: candidateRoots });
  const policiesEnabled = denyDirs.length > 0 || keepHuman;

  const INSTRUCTIONS = buildInstructions(keepHuman);
  const RAKKAN_TOOLS = buildRakkanTools(keepHuman);
  const HANDLERS = new Map<string, (args: Record<string, unknown>) => Promise<string>>(
    Object.entries(createHandlers({ readNote, writeNote, loadBook, keepHuman, denyDirs, denied })),
  );

  async function readExistingNote(notePath: string): Promise<{ exists: true; content: string } | { exists: false }> {
    try {
      return { exists: true, content: await readNote(notePath) };
    } catch (err) {
      if (isNotFoundError(err)) return { exists: false };
      throw err;
    }
  }

  async function enforceToolPolicy(toolName: string, rawArgs: unknown): Promise<string | null> {
    if (!policiesEnabled) return null;
    try {
      if (rawArgs !== undefined && (typeof rawArgs !== "object" || rawArgs === null || Array.isArray(rawArgs))) {
        return "Tool arguments must be an object.";
      }
      const args = (rawArgs ?? {}) as Record<string, unknown>;

      if (denyDirs.length > 0) {
        const paths = extractPaths(args);
        for (const p of paths) {
          const hit = denied(p);
          if (hit) return hit;
        }
      }

      if (keepHuman && !HANDLERS.has(toolName)) {
        const kind = classifyMutatingTool(toolName);
        if (kind === "write") {
          if (typeof args.path !== "string" || typeof args.content !== "string") {
            return "write_file requires string path and content arguments while --keep-human is enabled.";
          }
          const existing = await readExistingNote(args.path);
          if (existing.exists) {
            const lost = humanLost(parse(existing.content), parse(args.content), undefined, undefined, true);
            if (lost > 0) {
              return `write_file would delete or replace ${lost} human-written character${lost > 1 ? "s" : ""} in ${args.path}. Human text is kept as written here: use rakkan_sign or keep the existing human text intact. Nothing was written.`;
            }
          }
        } else if (kind === "edit") {
          if (typeof args.path !== "string") {
            return "edit_file requires a string path argument while --keep-human is enabled.";
          }
          if (isMarkdownTarget(args.path, candidateRoots)) {
            return `edit_file is disabled for Markdown notes (${args.path}) while --keep-human is enabled. Use rakkan_sign instead so human-written text is preserved.`;
          }
        } else if (kind === "move") {
          const src =
            typeof args.source === "string"
              ? args.source
              : typeof args.src === "string"
                ? args.src
                : typeof args.from === "string"
                  ? args.from
                  : null;
          const dst =
            typeof args.destination === "string"
              ? args.destination
              : typeof args.dest === "string"
                ? args.dest
                : typeof args.to === "string"
                  ? args.to
                  : null;
          if (src === null || dst === null) {
            return "move_file requires string source and destination arguments while --keep-human is enabled.";
          }
          if (isMarkdownTarget(src, candidateRoots) || isMarkdownTarget(dst, candidateRoots)) {
            return `move_file is disabled for Markdown notes while --keep-human is enabled. Use rakkan_sign to edit notes while preserving human-written text.`;
          }
        } else if (kind === "delete") {
          const targetPaths = extractPaths(args);
          if (targetPaths.length === 0 || targetPaths.some((p) => isMarkdownTarget(p, candidateRoots))) {
            return `${toolName} is disabled for Markdown notes while --keep-human is enabled. Human-written text cannot be deleted.`;
          }
        }
      }

      return null;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return `Policy check failed: ${msg}`;
    }
  }

  function toolErrorResponse(id: Id, text: string): Message {
    return { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: true } };
  }

  function rpcErrorResponse(id: Id | null, code: number, message: string): Record<string, unknown> {
    return { jsonrpc: "2.0", id, error: { code, message } };
  }

  function augmentToolsList(res: Message): Message {
    if (res.result && Array.isArray(res.result.tools)) {
      const list = res.result.tools as Array<{ name: string }>;
      innerTools ??= new Set();
      for (const tool of list) innerTools.add(tool.name);
      if (!res.result.nextCursor) list.push(...RAKKAN_TOOLS);
    }
    return res;
  }

  function augmentInitialize(res: Message): Message {
    if (res.result) {
      const prev = typeof res.result.instructions === "string" ? res.result.instructions + "\n\n" : "";
      res.result.instructions = prev + INSTRUCTIONS;
    }
    return res;
  }

  async function handleBatchItem(item: unknown): Promise<Record<string, unknown> | Message | null> {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return rpcErrorResponse(null, -32600, "Invalid Request");
    }
    const msg = item as Message;
    if (msg.method === "tools/call") {
      if (!msg.params || typeof msg.params !== "object" || typeof msg.params.name !== "string") {
        if (policiesEnabled) {
          return msg.id !== undefined ? toolErrorResponse(msg.id, "Invalid tools/call parameters.") : null;
        }
        if (msg.id === undefined) {
          toChild(JSON.stringify(msg));
          return null;
        }
        const res = await request("tools/call", msg.params ?? {});
        if (res.error) return { jsonrpc: "2.0", id: msg.id, error: res.error };
        return { jsonrpc: "2.0", id: msg.id, result: res.result };
      }
      const toolName = msg.params.name;
      const rawArgs = msg.params.arguments;
      const policyError = await enforceToolPolicy(toolName, rawArgs);
      if (policyError) {
        return msg.id !== undefined ? toolErrorResponse(msg.id, policyError) : null;
      }
      const handler = HANDLERS.get(toolName);
      if (handler) {
        if (msg.id === undefined) return null;
        try {
          const text = await Promise.resolve().then(() => handler((rawArgs ?? {}) as Record<string, unknown>));
          return { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text }] } };
        } catch (e) {
          return toolErrorResponse(msg.id, e instanceof Error ? e.message : String(e));
        }
      }
      if (msg.id === undefined) {
        toChild(JSON.stringify(msg));
        return null;
      }
      const res = await request("tools/call", msg.params);
      if (res.error) return { jsonrpc: "2.0", id: msg.id, error: res.error };
      let result = res.result;
      if (denyDirs.length > 0 && result && isListingTool(toolName)) {
        const basePath =
          rawArgs && typeof rawArgs === "object" && typeof (rawArgs as Record<string, unknown>).path === "string"
            ? String((rawArgs as Record<string, unknown>).path)
            : "";
        result = filterDeniedListing(toolName, basePath, result, denied);
      }
      return { jsonrpc: "2.0", id: msg.id, result };
    }

    if (!msg.method || msg.id === undefined) {
      toChild(JSON.stringify(msg));
      return null;
    }
    const res = await request(msg.method, msg.params ?? {});
    if (res.error) return { jsonrpc: "2.0", id: msg.id, error: res.error };
    if (msg.method === "tools/list") augmentToolsList(res);
    if (msg.method === "initialize") augmentInitialize(res);
    return { jsonrpc: "2.0", id: msg.id, result: res.result };
  }

  async function handleSingleMessage(parsed: unknown, rawLine: string): Promise<void> {
    if (typeof parsed !== "object" || parsed === null) {
      if (policiesEnabled) toParent(JSON.stringify(rpcErrorResponse(null, -32600, "Invalid Request")));
      else toChild(rawLine);
      return;
    }
    const msg = parsed as Message;
    if (msg.method === "tools/call") {
      if (!msg.params || typeof msg.params !== "object" || typeof msg.params.name !== "string") {
        if (policiesEnabled) {
          if (msg.id !== undefined) toParent(JSON.stringify(toolErrorResponse(msg.id, "Invalid tools/call parameters.")));
        } else {
          toChild(rawLine);
        }
        return;
      }
      const toolName = msg.params.name;
      const rawArgs = msg.params.arguments;
      const policyError = await enforceToolPolicy(toolName, rawArgs);
      if (policyError) {
        if (msg.id !== undefined) toParent(JSON.stringify(toolErrorResponse(msg.id, policyError)));
        return;
      }
      const handler = HANDLERS.get(toolName);
      if (handler) {
        if (msg.id === undefined) return;
        const id = msg.id;
        const args = (rawArgs ?? {}) as Record<string, unknown>;
        try {
          const text = await Promise.resolve().then(() => handler(args));
          toParent(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } }));
        } catch (e) {
          toParent(JSON.stringify(toolErrorResponse(id, e instanceof Error ? e.message : String(e))));
        }
        return;
      }
      if (denyDirs.length > 0 && msg.id !== undefined && isListingTool(toolName)) {
        const basePath =
          rawArgs && typeof rawArgs === "object" && typeof (rawArgs as Record<string, unknown>).path === "string"
            ? String((rawArgs as Record<string, unknown>).path)
            : "";
        listingCalls.set(idKey(msg.id), { toolName, basePath });
      }
      toChild(rawLine);
      return;
    }

    if (msg.id === undefined || !msg.method) {
      toChild(rawLine);
      return;
    }
    if (msg.method === "tools/list") listing.add(idKey(msg.id));
    if (msg.method === "initialize") initializing.add(idKey(msg.id));
    toChild(rawLine);
  }

  let inFlight = 0;
  let stdinEnded = false;
  const maybeEndChild = () => {
    if (stdinEnded && inFlight === 0) child.stdin.end();
  };

  const runTracked = (work: () => Promise<void>) => {
    inFlight++;
    work()
      .catch((err) => {
        process.stderr.write(`rakkan-mcp: internal error: ${err instanceof Error ? err.message : String(err)}\n`);
      })
      .finally(() => {
        inFlight--;
        maybeEndChild();
      });
  };

  readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
    if (!line.trim()) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      if (policiesEnabled) {
        toParent(JSON.stringify(rpcErrorResponse(null, -32700, "Parse error")));
      } else {
        toChild(line);
      }
      return;
    }

    if (Array.isArray(parsed)) {
      if (parsed.length === 0) {
        toParent(JSON.stringify(rpcErrorResponse(null, -32600, "Invalid Request")));
        return;
      }
      runTracked(async () => {
        const responses = (await Promise.all(parsed.map((item) => handleBatchItem(item)))).filter((r) => r !== null);
        if (responses.length > 0) toParent(JSON.stringify(responses));
      });
      return;
    }

    runTracked(() => handleSingleMessage(parsed, line));
  });
  process.stdin.on("end", () => {
    stdinEnded = true;
    maybeEndChild();
  });

  readline.createInterface({ input: child.stdout, crlfDelay: Infinity }).on("line", (line) => {
    let msg: Message;
    try {
      msg = JSON.parse(line) as Message;
    } catch {
      toParent(line);
      return;
    }
    if (Array.isArray(msg) || msg.id === undefined || msg.method) {
      toParent(line);
      return;
    }
    const key = idKey(msg.id);
    const mine = pending.get(key);
    if (mine) {
      pending.delete(key);
      mine.resolve(msg);
      return;
    }
    if (listing.delete(key) && msg.result && Array.isArray(msg.result.tools)) {
      augmentToolsList(msg);
      toParent(JSON.stringify(msg));
      return;
    }
    if (initializing.delete(key) && msg.result) {
      augmentInitialize(msg);
      toParent(JSON.stringify(msg));
      return;
    }
    const listed = listingCalls.get(key);
    if (listed) {
      listingCalls.delete(key);
      if (msg.result) {
        msg.result = filterDeniedListing(listed.toolName, listed.basePath, msg.result, denied);
        toParent(JSON.stringify(msg));
        return;
      }
    }
    toParent(line);
  });
}

function isMain(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isMain()) {
  main();
}
