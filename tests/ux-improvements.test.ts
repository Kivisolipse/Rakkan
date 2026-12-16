import { EditorSelection, EditorState, type TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { App, TFile } from "obsidian";
import { describe, expect, it, vi } from "vitest";
import { annotate } from "../src/cm6/annotate";
import { colorCss, colorVars, familyStyle } from "../src/cm6/colors";
import { parseField } from "../src/cm6/editor";
import { familySlug, normalizeStyle, parseExtraPrefixRules, parseModelStyleRules } from "../src/cm6/resolve";
import { emptyArchive, isValidKey, plainHash, serializeArchive, type Author } from "../src/core";
import { AuthorPickerModal, sanitizePickerKey } from "../src/obsidian/authors";
import { escapeBlockBody, pasteAsAI, shouldWrapAIBlock } from "../src/obsidian/commands";
import { detectFontMetadata } from "../src/obsidian/fontimport";
import { detectFontCollisions, previewSamples } from "../src/obsidian/handssettings";
import { htmlDocumentMeta } from "../src/obsidian/pdf";
import { RestoreArchiveModal, StripVaultModal } from "../src/obsidian/stripvault";
import { owners } from "./helpers";

function editorView(doc: string) {
  const first = doc.indexOf("|");
  const second = first >= 0 ? doc.indexOf("|", first + 1) : -1;
  const text = doc.replaceAll("|", "");
  const selection =
    second >= 0 ? EditorSelection.range(first, second - 1) : EditorSelection.cursor(Math.max(0, first));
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

  it("applies CommonMark backtick-info checks, 0-3 space && escaping, and skips $$ math blocks in escapeBlockBody", () => {
    // Backtick fence with backtick in info string is NOT a code fence -> following && IS escaped
    expect(escapeBlockBody("```foo`\n&&\n```")).toBe("```foo`\n\\&&\n```");
    expect(shouldWrapAIBlock("```foo`")).toBe(false);
    // Valid tilde fence allows ~ in info string -> inside is NOT escaped
    expect(escapeBlockBody("~~~foo~\n&&\n@@\n~~~")).toBe("~~~foo~\n&&\n@@\n~~~");
    // 0-3 leading spaces before && (followed by space or EOL) are escaped; 4+ spaces or &&& are not
    expect(escapeBlockBody("   && sig\n    &&\n&&&\n&&inline&&")).toBe("   \\&& sig\n    &&\n&&&\n&&inline&&");
    // Multi-line $$ ... $$ math blocks skip escaping; prose after closing $$ is escaped again
    expect(escapeBlockBody("$$\n&& a = 1\n@@\n$$\n&&")).toBe("$$\n&& a = 1\n@@\n$$\n\\&&");
  });

  it("refuses block wrapping when selection spans non-prose lines or lands inside an inline span", () => {
    // Multi-line selection crossing into a blockquote must not wrap in an AI block
    const vQuote = editorView("human |line\n> quoted |line");
    pasteAsAI(vQuote, "line 1\nline 2", "Claude");
    expect(vQuote.state.doc.toString()).not.toContain("&& Claude");

    // Multi-line selection crossing into a comment must not wrap in an AI block
    const vComment = editorView("human |line\n%%\ncomment |line\n%%");
    pasteAsAI(vComment, "line 1\nline 2", "Claude");
    expect(vComment.state.doc.toString()).not.toContain("&& Claude");

    // Cursor inside an existing inline AI span must not wrap in an AI block
    const vInsideSpan = editorView("prefix &&exi|sting&& suffix");
    pasteAsAI(vInsideSpan, "line 1\nline 2", "Claude");
    expect(vInsideSpan.state.doc.toString()).not.toContain("&& Claude");

    // Selection whose end falls inside an existing inline span must not wrap in an AI block
    const vEndInSpan = editorView("prefix |mid &&exi|sting&& suffix");
    pasteAsAI(vEndInSpan, "line 1\nline 2", "Claude");
    expect(vEndInSpan.state.doc.toString()).not.toContain("&& Claude");

    // Multi-line selection wholly in human prose DOES wrap in an AI block
    const vHuman = editorView("first |line\nsecond |line");
    pasteAsAI(vHuman, "line 1\nline 2", "Claude");
    expect(vHuman.state.doc.toString()).toContain("&& Claude\n\nline 1\nline 2\n\n&&");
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

  it("checks duplicate sanitized keys against all authors, not just filtered matches", () => {
    const authors: Author[] = [{ key: "john-doe", name: "John", kind: "human" }];
    const modal = new AuthorPickerModal({} as App, { authors: () => authors }, () => {});
    // Query "John Doe" does not match "john-doe" or "John" via substring search,
    // so filtered `found` is empty — yet sanitized key "john-doe" already exists in `all`.
    expect(modal.getSuggestions("John Doe")).toEqual([]);
    // A genuinely new sanitized key is appended
    expect(modal.getSuggestions("Jane Smith")).toEqual([{ key: "jane-smith", kind: "human" }]);
  });
});

describe("stripvault empty archive cleanup and discardStale guards", () => {
  function fakeEl() {
    const el: Record<string, unknown> = {
      disabled: false,
      empty() {},
      show() {},
      hide() {},
      setText() {},
      addEventListener() {},
      createDiv() {
        return fakeEl();
      },
      createEl() {
        return fakeEl();
      },
    };
    return el;
  }

  it("aborts StripVaultModal.run() before writeArchive when cancelled during readArchive", async () => {
    let resolveRead!: (v: string) => void;
    const archiveFile = { path: "rakkan-authorship.json" } as TFile;
    const create = vi.fn(async () => archiveFile);
    const modify = vi.fn(async () => {});
    const process = vi.fn(async () => {});
    const app = {
      vault: {
        getFileByPath: () => archiveFile,
        read: () => new Promise<string>((r) => (resolveRead = r)),
        create,
        modify,
        process,
      },
      fileManager: { trashFile: vi.fn(async () => {}) },
    } as unknown as App;

    const modal = new StripVaultModal(app, () => undefined) as unknown as {
      contentEl: unknown;
      abort: AbortController | null;
      run: (items: unknown[], go: unknown) => Promise<void>;
      renderSummary: (opts: unknown) => void;
    };
    modal.contentEl = fakeEl();
    const summarySpy = vi.fn();
    modal.renderSummary = summarySpy;

    const runPromise = modal.run(
      [{ file: { path: "a.md" }, text: "&&ai&&", note: { sha256: "h1", edits: [], plain: "ai" } }],
      fakeEl(),
    );
    modal.abort?.abort();
    resolveRead(serializeArchive(emptyArchive()));
    await runPromise;

    expect(create).not.toHaveBeenCalled();
    expect(modify).not.toHaveBeenCalled();
    expect(process).not.toHaveBeenCalled();
    expect(summarySpy).toHaveBeenCalledWith({
      done: 0,
      skipped: [],
      stopped: ["a.md"],
      archiveUpdated: true,
    });
  });

  it("trashes empty rakkan-authorship.json instead of writing an empty archive when no files were stripped", async () => {
    let disk: string | null = null;
    const archiveFile = { path: "rakkan-authorship.json" } as TFile;
    const create = vi.fn(async (_p: string, data: string) => {
      disk = data;
      return archiveFile;
    });
    const modify = vi.fn(async (_f: TFile, data: string) => {
      disk = data;
    });
    const trashFile = vi.fn(async () => {
      disk = null;
    });
    const app = {
      vault: {
        getFileByPath: (p: string) => (p === "rakkan-authorship.json" && disk !== null ? archiveFile : null),
        read: vi.fn(async () => disk ?? ""),
        create,
        modify,
        // Return different text so the note is skipped as modified-since-scan
        process: vi.fn(async (_f: TFile, fn: (t: string) => string) => fn("changed text")),
      },
      fileManager: { trashFile },
    } as unknown as App;

    const modal = new StripVaultModal(app, () => undefined) as unknown as {
      contentEl: unknown;
      run: (items: unknown[], go: unknown) => Promise<void>;
      renderSummary: (opts: unknown) => void;
    };
    modal.contentEl = fakeEl();
    const summarySpy = vi.fn();
    modal.renderSummary = summarySpy;

    await modal.run(
      [{ file: { path: "a.md" }, text: "&&ai&&", note: { sha256: plainHash("ai"), edits: [], plain: "ai" } }],
      fakeEl(),
    );

    expect(create).toHaveBeenCalledTimes(1);
    expect(modify).not.toHaveBeenCalled();
    expect(trashFile).toHaveBeenCalledWith(archiveFile);
    expect(summarySpy).toHaveBeenCalledWith({
      done: 0,
      skipped: ["a.md"],
      stopped: [],
      archiveUpdated: true,
    });
  });

  it("guards RestoreArchiveModal.discardStale() while running and avoids mutating archive.notes on write/trash failure", async () => {
    const keepEntry = { path: "keep.md", sha256: plainHash("keep"), edits: [] };
    const staleEntry = { path: "stale.md", sha256: plainHash("stale"), edits: [] };
    const archiveFile = { path: "rakkan-authorship.json" } as TFile;
    let disk = "";
    const modify = vi.fn<(_f: TFile, data: string) => Promise<void>>(async () => {
      throw new Error("disk full");
    });
    const trashFile = vi.fn(async () => {
      throw new Error("permission denied");
    });
    const app = {
      vault: {
        getFileByPath: () => archiveFile,
        read: vi.fn(async () => disk),
        modify,
        create: vi.fn(async (_p: string, data: string) => {
          disk = data;
          return archiveFile;
        }),
      },
      fileManager: { trashFile },
    } as unknown as App;

    const modal = new RestoreArchiveModal(app) as unknown as {
      contentEl: unknown;
      running: boolean;
      archive: ReturnType<typeof emptyArchive>;
      plan: { restore: unknown[]; changed: unknown[]; missing: unknown[]; ambiguous: unknown[] };
      discardStale: () => Promise<void>;
      render: () => void;
    };
    modal.contentEl = fakeEl();
    modal.render = vi.fn();
    modal.archive = { ...emptyArchive(), notes: [keepEntry, staleEntry] };
    modal.plan = { restore: [{ entry: keepEntry, path: "keep.md" }], changed: [staleEntry], missing: [], ambiguous: [] };

    // 1. Guard when running === true
    modal.running = true;
    await modal.discardStale();
    expect(modify).not.toHaveBeenCalled();
    expect(modal.archive.notes).toEqual([keepEntry, staleEntry]);

    // 2. writeArchive failure does NOT mutate archive.notes
    modal.running = false;
    await modal.discardStale();
    expect(modify).toHaveBeenCalledTimes(1);
    expect(modal.archive.notes).toEqual([keepEntry, staleEntry]);

    // 3. trashFile failure does NOT mutate archive.notes
    modal.archive = { ...emptyArchive(), notes: [staleEntry] };
    modal.plan = { restore: [], changed: [staleEntry], missing: [], ambiguous: [] };
    await modal.discardStale();
    expect(trashFile).toHaveBeenCalledTimes(1);
    expect(modal.archive.notes).toEqual([staleEntry]);

    // 4. Successful writeArchive updates archive.notes to kept entries
    modify.mockImplementationOnce(async (_f: TFile, data: string) => {
      disk = data;
    });
    modal.archive = { ...emptyArchive(), notes: [keepEntry, staleEntry] };
    modal.plan = { restore: [{ entry: keepEntry, path: "keep.md" }], changed: [staleEntry], missing: [], ambiguous: [] };
    await modal.discardStale();
    expect(modal.archive.notes).toEqual([keepEntry]);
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
