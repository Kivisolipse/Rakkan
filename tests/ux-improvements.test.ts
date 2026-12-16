import { EditorSelection, EditorState, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { describe, expect, it } from "vitest";
import { annotate } from "../src/cm6/annotate";
import { colorCss, colorVars, familyStyle } from "../src/cm6/colors";
import { parseField } from "../src/cm6/editor";
import { familySlug, normalizeStyle, parseExtraPrefixRules, parseModelStyleRules } from "../src/cm6/resolve";
import { isValidKey } from "../src/core";
import { sanitizePickerKey } from "../src/obsidian/authors";
import { escapeBlockBody, pasteAsAI, shouldWrapAIBlock } from "../src/obsidian/commands";
import { detectFontMetadata } from "../src/obsidian/fontimport";
import { detectFontCollisions, previewSamples } from "../src/obsidian/handssettings";
import { htmlDocumentMeta } from "../src/obsidian/pdf";
import { owners } from "./helpers";

function editorView(doc: string) {
  const text = doc.replace("|", "");
  const selection = EditorSelection.cursor(Math.max(0, doc.indexOf("|")));
  const v = {
    state: EditorState.create({ doc: text, selection, extensions: [parseField, annotate({ enabled: () => true })] }),
    dispatch(...specs: TransactionSpec[]) {
      v.state = v.state.update(...specs).state;
    },
  };
  return v as unknown as EditorView & { state: EditorState };
}

describe("model family rules and Unicode slugs", () => {
  it("normalises colour as an alias for color", () => {
    expect(normalizeStyle("colour")).toBe("color");
    expect(normalizeStyle("COLOR")).toBe("color");
    expect(normalizeStyle("gradient")).toBe("gradient");
    expect(normalizeStyle("rainbow")).toBe("rainbow");
    expect(normalizeStyle("underline")).toBe("underline");
    expect(normalizeStyle("none")).toBe("none");
    expect(normalizeStyle("sparkles")).toBeNull();
  });

  it("produces CSS-safe slugs for ASCII, Unicode, and punctuation-only family names", () => {
    expect(familySlug("ERNIE")).toBe("ernie");
    expect(familySlug("My Family")).toBe("my-family");
    expect(familySlug("文心")).toBe("文心");
    const punct = familySlug("!!!");
    expect(punct).toMatch(/^custom-[0-9a-z]+$/);
    expect(familySlug("!!!")).toBe(punct);
    // Unicode family slugs work in colorVars, familyStyle, and colorCss
    const vars = colorVars({ colors: { 文心: { light: "#123456", dark: "#abcdef" } }, extraPrefixes: [{ prefix: "ernie", family: "文心" }] }, false);
    expect(vars["--rk-c-文心"]).toBe("#123456");
    expect(familyStyle("文心")).toBe("--rk-c: var(--rk-c-文心); --rk-c2: var(--rk-c2-文心);");
    expect(colorCss({ colors: {}, extraPrefixes: [{ prefix: "ernie", family: "文心" }] })).toContain(".rk-fam-文心");
  });

  it("validates per-model style rules and accepts colour", () => {
    const res = parseModelStyleRules("gpt-5 = colour\n@claude = gradient\nbadline\n= rainbow\nfoo = invalid\n");
    expect(res.rules).toEqual({ "gpt-5": "color", "@claude": "gradient" });
    expect(res.errors).toEqual([
      { line: 3, kind: "missing-eq" },
      { line: 4, kind: "missing-key" },
      { line: 5, kind: "bad-style", token: "invalid" },
    ]);
  });

  it("validates custom family prefix rules and detects duplicates", () => {
    const res = parseExtraPrefixRules("ernie = 文心\nERNIE = ERNIE\nnoequals\n= fam\npfx =\n");
    expect(res.prefixes).toEqual([{ prefix: "ernie", family: "文心", label: "文心" }]);
    expect(res.errors).toEqual([
      { line: 2, kind: "duplicate-prefix", token: "ERNIE" },
      { line: 3, kind: "missing-eq" },
      { line: 4, kind: "missing-key" },
      { line: 5, kind: "missing-label" },
    ]);
  });
});

describe("AI paste block wrapping and escaping", () => {
  it("escapes standalone && and @@ lines in block bodies", () => {
    expect(escapeBlockBody("hello\n&&\n@@\n  &&\nworld")).toBe("hello\n\\&&\n\\@@\n  \\&&\nworld");
  });

  it("decides when pasted text requires an AI block", () => {
    expect(shouldWrapAIBlock("short sentence")).toBe(false);
    expect(shouldWrapAIBlock("line 1\nline 2")).toBe(true);
    expect(shouldWrapAIBlock("```ts\nconst x = 1;\n```")).toBe(true);
    expect(shouldWrapAIBlock("$$E=mc^2$$")).toBe(true);
  });

  it("wraps multi-line and code pastes in an AI block when a signature is supplied", () => {
    const v = editorView("前文\n\n|");
    const res = pasteAsAI(v, "第一行\n```ts\nconst x = 1;\n```\n&&\n第二行", "Claude (claude-opus-5-5)");
    expect(res.failed).toBe(0);
    const out = v.state.doc.toString();
    expect(out).toContain("&& Claude (claude-opus-5-5)\n\n第一行\n```ts\nconst x = 1;\n```\n\\&&\n第二行\n\n&&");
    expect(owners(out).some((o) => o.startsWith("A:"))).toBe(true);
  });

  it("adds [@key] attribution to single-line inline AI pastes when key is provided", () => {
    const v = editorView("前文 |");
    const res = pasteAsAI(v, "一句话", "Claude (claude-opus-5-5)", "claude");
    expect(res.failed).toBe(0);
    expect(v.state.doc.toString()).toBe("前文 &&一句话&&[@claude]");
  });

  it("reports failed lines when inline pasting fenced code without a signature", () => {
    const v = editorView("前\n\n|");
    const res = pasteAsAI(v, "a\n```\ncode\n```\nb");
    expect(res.failed).toBeGreaterThan(0);
  });
});

describe("author key validation and picker sanitization", () => {
  it("validates keys with KEY_RE", () => {
    expect(isValidKey("claude")).toBe(true);
    expect(isValidKey("张三")).toBe(true);
    expect(isValidKey("gpt-5_mini")).toBe(true);
    expect(isValidKey("")).toBe(false);
    expect(isValidKey("John Doe")).toBe(false);
    expect(isValidKey("@alice")).toBe(false);
    expect(isValidKey("bad]key")).toBe(false);
  });

  it("sanitizes raw picker queries into valid keys", () => {
    expect(sanitizePickerKey("John Doe")).toBe("john-doe");
    expect(sanitizePickerKey("  @Ada Lovelace  ")).toBe("ada-lovelace");
    expect(sanitizePickerKey("[a b]")).toBe("a-b");
    expect(sanitizePickerKey("anthropic/claude")).toBe("anthropic/claude");
    expect(sanitizePickerKey("文心")).toBe("文心");
    expect(sanitizePickerKey("  [@]  ")).toBeNull();
  });
});

describe("HTML export metadata", () => {
  it("sets language and font stack according to note or UI language", () => {
    const enMeta = htmlDocumentMeta(null, "en");
    expect(enMeta.htmlLang).toBe("en");
    expect(enMeta.bodyFont).toContain("sans-serif");
    expect(enMeta.bodyFont).not.toContain("PingFang SC");

    const zhMeta = htmlDocumentMeta("zh-Hans", "en");
    expect(zhMeta.htmlLang).toBe("zh-Hans");
    expect(zhMeta.bodyFont).toContain("PingFang SC");

    const zhUiMeta = htmlDocumentMeta(null, "zh");
    expect(zhUiMeta.htmlLang).toBe("zh");
    expect(zhUiMeta.bodyFont).toContain("PingFang SC");
  });
});

describe("Hands preview samples, collision detection, and WOFF2 fallback", () => {
  it("prepends a dynamic sample row when editing a custom language group", () => {
    expect(previewSamples("default").map((s) => s.lang)).toEqual(["zh-Hans", "ja", "en", "ko"]);
    expect(previewSamples("ja").map((s) => s.lang)).toEqual(["zh-Hans", "ja", "en", "ko"]);
    const custom = previewSamples("zh-Hant");
    expect(custom.map((s) => s.lang)).toEqual(["zh-Hant", "zh-Hans", "ja", "en", "ko"]);
    expect(custom[0].text).toContain("覺");
    const fr = previewSamples("fr");
    expect(fr[0].lang).toBe("fr");
    expect(fr[0].text).toContain("Longtemps");
  });

  it("detects human===ai, human===quote, and ai===quote collisions", () => {
    expect(detectFontCollisions("English", { human: "Sans", ai: "Sans", quote: "Serif" })).toHaveLength(1);
    expect(detectFontCollisions("English", { human: "Serif", ai: "Sans", quote: "Serif" })).toHaveLength(1);
    const aiQuote = detectFontCollisions("English", { human: "Kaiti", ai: "Sans", quote: "Sans" });
    expect(aiQuote).toHaveLength(1);
    expect(aiQuote[0]).toMatch(/AI/);
    expect(detectFontCollisions("English", { human: "Same", ai: "Same", quote: "Same" })).toHaveLength(3);
    expect(detectFontCollisions("English", { human: "Kaiti", ai: "Sans", quote: "Serif" })).toEqual([]);
  });

  it("marks WOFF2 files as filename-fallback metadata", async () => {
    const woff2 = Buffer.from("wOF2\0\0\0\0\0\0\0\0");
    const buf = woff2.buffer.slice(woff2.byteOffset, woff2.byteOffset + woff2.byteLength) as ArrayBuffer;
    const meta = await detectFontMetadata(buf, "LXGW-WenKai");
    expect(meta.info.family).toBe("LXGW-WenKai");
    expect(meta.usedFallback).toBe(true);
  });
});
