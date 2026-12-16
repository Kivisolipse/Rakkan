export interface TextEdit {
  from: number;
  to: number;
  insert: string;
}

/**
 * Whether `edits` is already ordered for a forward pass: non-decreasing `from`,
 * with insertions (`to === from`) before replacements (`to > from`) at the same offset.
 */
function isForwardOrdered(edits: ReadonlyArray<TextEdit>): boolean {
  for (let i = 1; i < edits.length; i++) {
    const prev = edits[i - 1];
    const curr = edits[i];
    if (curr.from < prev.from) return false;
    if (curr.from === prev.from && curr.to === curr.from && prev.to > prev.from) return false;
  }
  return true;
}

/**
 * Apply offset edits to `text` in a single forward chunk-join pass.
 * When an insertion (`to === from`) and a replacement (`to > from`) share an offset,
 * the insertion lands before the replacement, matching back-to-front application.
 */
export function applyEdits(text: string, edits: ReadonlyArray<TextEdit>): string {
  if (edits.length === 0) return text;
  const ordered = isForwardOrdered(edits)
    ? edits
    : [...edits].sort((a, b) => a.from - b.from || (a.to > a.from ? 1 : 0) - (b.to > b.from ? 1 : 0));
  const chunks: string[] = [];
  let cursor = 0;
  for (const e of ordered) {
    if (e.from > cursor) chunks.push(text.slice(cursor, e.from));
    if (e.insert.length > 0) chunks.push(e.insert);
    if (e.to > cursor) cursor = e.to;
  }
  if (cursor < text.length) chunks.push(text.slice(cursor));
  return chunks.join("");
}
