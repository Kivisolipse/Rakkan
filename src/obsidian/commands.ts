import { ChangeSet, type EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { keepOwners, minimalChange, scanInline, setOwner, stripMarkers, type Owner } from "../core";
import { parseField, pasteWithOwners } from "../cm6/editor";

type Change = { from: number; to: number; insert: string };

const BLANK = /^\s*$/;

/** A human line's `@@` escaped, as the line goes into an AI block: it was plain text there, and would mark an island here. */
function escapeIslands(line: string): string {
  let out = "";
  let at = 0;
  for (const t of scanInline(line, { ampLen: 2, atLen: 2, prose: true }).tokens) {
    if (t.type !== "at") continue;
    out += line.slice(at, t.from) + "\\";
    at = t.from;
  }
  return out + line.slice(at);
}

/**
 * Mark the selection as AI or human. Whole human paragraphs marked as AI
 * become a signed block; everything else is rewritten line by line.
 * Returns the number of lines that could not be rewritten (quotes, code).
 */
export function markSelection(view: EditorView, owner: Owner, signature: string): number {
  const { state } = view;
  const { doc } = state;
  const r = state.field(parseField);
  const changes: Change[] = [];
  let skipped = 0;

  for (const range of state.selection.ranges) {
    if (range.empty) continue;
    const first = doc.lineAt(range.from);
    let last = doc.lineAt(range.to);
    if (range.to === last.from && last.number > first.number) last = doc.line(last.number - 1);

    const lineNos: number[] = [];
    for (let n = first.number; n <= last.number; n++) lineNos.push(n);
    const wholeLines = range.from === first.from && range.to >= last.to;
    const allHumanProse = lineNos.every((n) => {
      const c = r.lineContexts[n - 1];
      return BLANK.test(doc.line(n).text) || (c.mode === "prose" && c.pair === "human" && c.prefix === 0);
    });

    if (owner === "ai" && wholeLines && allHumanProse && lineNos.some((n) => !BLANK.test(doc.line(n).text))) {
      // Turn the paragraphs into a signed block; inline markers inside would show literally, so strip them.
      for (const n of lineNos) {
        const line = doc.line(n);
        const plain = escapeIslands(stripMarkers(r, line.from, line.to).text);
        if (plain !== line.text) changes.push({ from: line.from, to: line.to, insert: plain });
      }
      const before = first.number > 1 && !BLANK.test(doc.line(first.number - 1).text) ? "\n" : "";
      const after = last.number < doc.lines && !BLANK.test(doc.line(last.number + 1).text) ? "\n" : "";
      changes.push({ from: first.from, to: first.from, insert: `${before}&& ${signature}\n\n` });
      changes.push({ from: last.to, to: last.to, insert: `\n\n&&${after}` });
      continue;
    }

    for (const n of lineNos) {
      const line = doc.line(n);
      const a = Math.max(range.from, line.from) - line.from;
      const b = Math.min(range.to, line.to) - line.from;
      if (b <= a) continue;
      const next = setOwner(line.text, r.lineContexts[n - 1], a, b, owner);
      if (next === null) {
        if (!BLANK.test(line.text.slice(a, b))) skipped++;
        continue;
      }
      const ch = minimalChange(line.text, next);
      if (ch) changes.push({ from: line.from + ch.from, to: line.from + ch.to, insert: ch.insert });
    }
  }

  if (changes.length) view.dispatch({ changes, userEvent: "input.rakkan", scrollIntoView: true });
  return skipped;
}

/**
 * Remove markers from the selection, or from the whole note when nothing is selected. What is selected
 * takes the owner of its region; the text around it keeps its owner, so no marker is left without its
 * pair. A block goes whole: a selection that holds one of its lines takes the other too.
 */
export function stripSelection(view: EditorView) {
  const { state } = view;
  const r = state.field(parseField);
  const ranges = state.selection.ranges.filter((x) => !x.empty);
  if (!ranges.length) {
    const ch = minimalChange(state.doc.toString(), stripMarkers(r).text);
    if (ch) view.dispatch({ changes: ch, userEvent: "input.rakkan.strip" });
    return;
  }
  const targets = ranges.map((x) => ({ from: x.from, to: x.to }));
  const holds = (l: number | null) => l !== null && ranges.some((x) => x.from < r.lines[l].to && x.to > r.lines[l].from);
  for (const b of r.blocks) {
    if (!holds(b.openLine) && !holds(b.closeLine)) continue;
    // Up to the line break and the blank line that go with the last line.
    const l = b.closeLine ?? b.lastLine;
    targets.push({ from: r.lines[b.openLine].from, to: r.lines[l + 2]?.from ?? r.lines[l + 1]?.from ?? r.lines[l].to });
  }
  targets.sort((a, b) => a.from - b.from);
  const merged: typeof targets = [];
  for (const t of targets) {
    const last = merged[merged.length - 1];
    if (last && t.from <= last.to) last.to = Math.max(last.to, t.to);
    else merged.push({ ...t });
  }
  // From the last range to the first, so each one is still where the parse says.
  let cur: EditorState = state;
  let all = ChangeSet.empty(state.doc.length);
  for (const t of merged.reverse()) {
    const insert = stripMarkers(r, t.from, t.to).text;
    if (insert === state.sliceDoc(t.from, t.to)) continue;
    const change = { from: t.from, to: t.to, insert };
    const step = ChangeSet.of([change], cur.doc.length);
    const next = cur.update({ changes: step, filter: false }).state;
    const fix = ChangeSet.of(keepOwners(cur.field(parseField), next.field(parseField), change).changes, next.doc.length);
    all = all.compose(step).compose(fix);
    cur = next.update({ changes: fix, filter: false }).state;
  }
  if (!all.empty) view.dispatch({ changes: all, userEvent: "input.rakkan.strip" });
}

/** Insert an empty signed block at the cursor, with the closing line already in place. */
export function insertBlock(view: EditorView, signature: string) {
  const { state } = view;
  const line = state.doc.lineAt(state.selection.main.head);
  const atEmpty = BLANK.test(line.text);
  const pos = atEmpty ? line.from : line.to;
  const lead = atEmpty ? (line.number > 1 && !BLANK.test(state.doc.line(line.number - 1).text) ? "\n" : "") : "\n\n";
  const open = `${lead}&& ${signature}\n\n`;
  const insert = `${open}\n\n&&\n`;
  view.dispatch({
    changes: { from: pos, to: atEmpty ? line.to : pos, insert },
    selection: { anchor: pos + open.length },
    userEvent: "input.rakkan",
    scrollIntoView: true,
  });
}

/** Add the blank lines that block lines require. */
export function fixBlankLines(view: EditorView): number {
  const { state } = view;
  const { doc } = state;
  const r = state.field(parseField);
  const changes: Change[] = [];
  for (const b of r.blocks) {
    for (const l of [b.openLine, b.closeLine]) {
      if (l === null) continue;
      const line = doc.line(l + 1);
      if (l > r.bodyStart && !BLANK.test(doc.line(line.number - 1).text))
        changes.push({ from: line.from, to: line.from, insert: "\n" });
      if (line.number < doc.lines && !BLANK.test(doc.line(line.number + 1).text))
        changes.push({ from: line.to, to: line.to, insert: "\n" });
    }
  }
  if (changes.length) view.dispatch({ changes, userEvent: "input.rakkan" });
  return changes.length;
}

const BLOCK_DELIM_RE = /^( {0,3})(&&(?=\s|$))/;
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const MATH_BLOCK_RE = /^[ \t]*\$\$/;

/** Escape `@@` islands and bare `&&` block lines inside pasted AI block content so the block cannot close early. */
export function escapeBlockBody(text: string): string {
  const lines = text.split("\n");
  let fenceChar = "";
  let fenceLen = 0;
  let inMath = false;
  return lines
    .map((line) => {
      if (fenceChar) {
        const fm = FENCE_RE.exec(line);
        if (fm && fm[1][0] === fenceChar && fm[1].length >= fenceLen && BLANK.test(fm[2])) {
          fenceChar = "";
          fenceLen = 0;
        }
        return line;
      }
      if (inMath) {
        if (line.includes("$$")) inMath = false;
        return line;
      }
      const fm = FENCE_RE.exec(line);
      if (fm && !(fm[1][0] === "`" && fm[2].includes("`"))) {
        fenceChar = fm[1][0];
        fenceLen = fm[1].length;
        return line;
      }
      const rest = line.trimStart();
      if (rest.startsWith("$$") && rest.indexOf("$$", 2) < 0) {
        inMath = true;
        return line;
      }
      const escapedAt = escapeIslands(line);
      return escapedAt.replace(BLOCK_DELIM_RE, "$1\\$2");
    })
    .join("\n");
}

/** Whether pasted text should be wrapped in a signed `&& signature` block instead of inline `&&…&&` spans. */
export function shouldWrapAIBlock(plain: string): boolean {
  if (plain.includes("\n")) return true;
  const fm = FENCE_RE.exec(plain);
  if (fm && !(fm[1][0] === "`" && fm[2].includes("`"))) return true;
  return MATH_BLOCK_RE.test(plain);
}

export function pasteAsAI(view: EditorView, text: string, signature?: string, key?: string): { failed: number } {
  const plain = text.replaceAll("\r\n", "\n");
  const sig = signature?.replaceAll("&&", "").trim();
  if (sig && shouldWrapAIBlock(plain)) {
    const { state } = view;
    const { doc } = state;
    const sel = state.selection.main;
    const r = state.field(parseField);
    const first = doc.lineAt(sel.from);
    const last = doc.lineAt(sel.to);
    const insideSpan = r.spans.some((s) => (s.from < sel.from && sel.from < s.to) || (s.from < sel.to && sel.to < s.to));
    let inHumanProse = !insideSpan;
    for (let lineNo = first.number; inHumanProse && lineNo <= last.number; lineNo++) {
      const c = r.lineContexts[lineNo - 1];
      if (!c || c.inComment || c.mode !== "prose" || c.pair !== "human" || c.prefix !== 0) {
        inHumanProse = false;
      }
    }
    if (inHumanProse) {
      const beforeOnLine = first.text.slice(0, sel.from - first.from);
      const afterOnLine = last.text.slice(sel.to - last.from);
      let lead = "";
      if (beforeOnLine.trim() !== "") {
        lead = "\n\n";
      } else if (first.number > 1 && !BLANK.test(doc.line(first.number - 1).text)) {
        lead = "\n";
      }
      let trail = "";
      if (afterOnLine.trim() !== "") {
        trail = "\n\n";
      } else if (last.number < doc.lines && !BLANK.test(doc.line(last.number + 1).text)) {
        trail = "\n";
      }
      const body = escapeBlockBody(plain);
      const insert = `${lead}&& ${sig}\n\n${body}\n\n&&${trail}`;
      const replaceFrom = beforeOnLine.trim() === "" ? first.from : sel.from;
      const replaceTo = afterOnLine.trim() === "" ? last.to : sel.to;
      const cursor = replaceFrom + insert.length - trail.length;
      view.dispatch({
        changes: { from: replaceFrom, to: replaceTo, insert },
        selection: { anchor: cursor },
        userEvent: "input.paste",
        scrollIntoView: true,
      });
      return { failed: 0 };
    }
  }
  return pasteWithOwners(view, { plain, owners: "A".repeat(plain.length), ...(key ? { key } : {}) });
}
