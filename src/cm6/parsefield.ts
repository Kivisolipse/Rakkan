// The parse of the current document, kept as editor state. Only depends on
// @codemirror/state, so logic built on it can run (and be tested) without a DOM.

import { StateField, type ChangeDesc, type Text } from "@codemirror/state";
import { Parser, type ChangedRange, type ParseResult } from "../core";

const parser = new Parser();

/** Incrementally update a `ParseResult` from a CM6 change set and new document. */
export function updateParse(prev: ParseResult, changes: ChangeDesc, newDoc: Text): ParseResult {
  const ranges: ChangedRange[] = [];
  changes.iterChangedRanges((fromA, toA, fromB, toB) => {
    ranges.push({ fromA, toA, fromB, toB });
  });
  if (!ranges.length) return prev;
  return parser.update(prev, ranges, newDoc);
}

export const parseField = StateField.define<ParseResult>({
  create: (s) => parser.parseDoc(s.doc),
  update: (v, tr) => (tr.docChanged ? updateParse(v, tr.changes, tr.state.doc) : v),
});
