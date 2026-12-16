import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { App, TFile } from "obsidian";
import { findLoose, looseRegex } from "../src/core";
import { PlainNotes, VaultSearchModal, type NoteResult } from "../src/obsidian/searchwindow";

// Provide a minimal window timer shim for Node/Vitest (Obsidian plugin code uses window.setTimeout).
if (typeof globalThis.window === "undefined") {
  (globalThis as unknown as { window: typeof globalThis }).window = globalThis;
}

interface MockFile {
  path: string;
  basename: string;
  stat: { mtime: number };
}

function makeFile(path: string, mtime: number): TFile {
  const name = path.split("/").pop() ?? path;
  const basename = name.endsWith(".md") ? name.slice(0, -3) : name;
  const file: MockFile = { path, basename, stat: { mtime } };
  return file as unknown as TFile;
}

function makeApp(filesRef: { files: TFile[] }, contents: Map<string, string>, readFn?: (file: TFile) => Promise<string>): App {
  return {
    vault: {
      getMarkdownFiles: () => filesRef.files,
      cachedRead: readFn ?? ((file: TFile) => Promise.resolve(contents.get(file.path) ?? "")),
    },
  } as unknown as App;
}

/** Exact reference implementation matching the pre-optimization VaultSearchModal.getSuggestions(). */
function referenceSearch(notes: Array<{ file: TFile; text: string }>, query: string): NoteResult[] {
  const phrase = query.trim();
  const words = phrase.split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const wordRes = words.map((w) => looseRegex(w, "i"));
  const phraseRe = looseRegex(phrase, "i");
  const out: NoteResult[] = [];
  for (const { file, text } of notes) {
    const title = file.basename;
    if (!wordRes.every((re) => re.test(title) || re.test(text))) continue;
    const hits = findLoose(text, phrase);
    const term = hits.length ? phrase : words[0];
    const at = hits[0] ?? findLoose(text, term, 1)[0];
    out.push({ file, text, hit: at ? { term, ...at } : null, count: hits.length, score: (phraseRe.test(title) ? 1000 : 0) + hits.length });
  }
  return out.sort((a, b) => b.score - a.score || b.file.stat.mtime - a.file.stat.mtime);
}

describe("PlainNotes", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("caps concurrent cachedRead calls and yields to the event loop on a 2,000-note cold load", async () => {
    const files: TFile[] = [];
    const contents = new Map<string, string>();
    for (let i = 0; i < 2000; i++) {
      const f = makeFile(`notes/note-${i}.md`, 1000 + i);
      files.push(f);
      contents.set(f.path, `Plain note ${i} about vault search performance.`);
    }

    let inFlight = 0;
    let peakInFlight = 0;
    let completed = 0;
    let yieldedBeforeDone = false;

    const app = makeApp({ files }, contents, async (file) => {
      inFlight++;
      if (inFlight > peakInFlight) peakInFlight = inFlight;
      await Promise.resolve();
      inFlight--;
      completed++;
      return contents.get(file.path) ?? "";
    });

    const plainNotes = new PlainNotes(app, { concurrency: 12, yieldBatchSize: 24 });
    const timer = new Promise<void>((resolve) => {
      setTimeout(() => {
        if (completed > 0 && completed < 2000) yieldedBeforeDone = true;
        resolve();
      }, 0);
    });

    const result = await plainNotes.all();
    await timer;

    expect(result).toHaveLength(2000);
    expect(peakInFlight).toBeLessThanOrEqual(12);
    expect(peakInFlight).toBeGreaterThan(1);
    expect(yieldedBeforeDone).toBe(true);
  });

  it("reuses the cached snapshot on warm calls with zero Map rebuilds and zero Promise.all allocations", async () => {
    const files = [makeFile("a.md", 100), makeFile("b.md", 200)];
    const contents = new Map([
      ["a.md", "Hello world"],
      ["b.md", "Another **formatted** note"],
    ]);
    const readSpy = vi.fn((file: TFile) => Promise.resolve(contents.get(file.path) ?? ""));
    const app = makeApp({ files }, contents, readSpy);
    const plainNotes = new PlainNotes(app);

    const first = await plainNotes.all();
    expect(readSpy).toHaveBeenCalledTimes(2);
    expect(first[0].hasGap).toBe(false);
    expect(first[0].lower).toBe("hello world");
    expect(first[1].hasGap).toBe(true);

    const promiseAllSpy = vi.spyOn(Promise, "all");
    const second = await plainNotes.all();
    expect(second).toBe(first);
    expect(readSpy).toHaveBeenCalledTimes(2);
    expect(promiseAllSpy).not.toHaveBeenCalled();
  });

  it("handles modified mtime (in-place mutation), added, deleted, and renamed files incrementally", async () => {
    const fileA = makeFile("a.md", 100);
    const fileB = makeFile("b.md", 200);
    const filesRef = { files: [fileA, fileB] };
    const contents = new Map([
      ["a.md", "Original A"],
      ["b.md", "Original B"],
    ]);
    const readSpy = vi.fn((file: TFile) => Promise.resolve(contents.get(file.path) ?? ""));
    const app = makeApp(filesRef, contents, readSpy);
    const plainNotes = new PlainNotes(app);

    await plainNotes.all();
    expect(readSpy).toHaveBeenCalledTimes(2);

    // Mutate mtime in place on the same TFile object.
    fileA.stat.mtime = 300;
    contents.set("a.md", "Updated &&A&&");
    const afterModify = await plainNotes.all();
    expect(readSpy).toHaveBeenCalledTimes(3);
    expect(afterModify.find((n) => n.file.path === "a.md")?.text).toBe("Updated A");
    expect(afterModify.find((n) => n.file.path === "a.md")?.hasGap).toBe(false);

    // Add a new file C.
    const fileC = makeFile("c.md", 400);
    contents.set("c.md", "Brand new C");
    filesRef.files = [fileA, fileB, fileC];
    const afterAdd = await plainNotes.all();
    expect(readSpy).toHaveBeenCalledTimes(4);
    expect(afterAdd.map((n) => n.file.path)).toEqual(["a.md", "b.md", "c.md"]);

    // Delete B and rename C -> D.
    const fileD = makeFile("d.md", 400);
    contents.delete("b.md");
    contents.set("d.md", "Renamed D");
    filesRef.files = [fileA, fileD];
    const afterDeleteRename = await plainNotes.all();
    expect(readSpy).toHaveBeenCalledTimes(5);
    expect(afterDeleteRename.map((n) => n.file.path)).toEqual(["a.md", "d.md"]);
    expect(afterDeleteRename[1].text).toBe("Renamed D");
  });

  it("records hasGap=true for length-changing case folds and falls back to empty text on read error", async () => {
    const fileUnicode = makeFile("tr.md", 10);
    const fileErr = makeFile("err.md", 20);
    const contents = new Map([["tr.md", "İstanbul city"]]);
    const app = makeApp({ files: [fileUnicode, fileErr] }, contents, (file) => {
      if (file.path === "err.md") return Promise.reject(new Error("read failed"));
      return Promise.resolve(contents.get(file.path) ?? "");
    });
    const notes = await new PlainNotes(app).all();
    expect(notes[0].hasGap).toBe(true);
    expect(notes[1].text).toBe("");
    expect(notes[1].hasGap).toBe(false);
  });
});

describe("VaultSearchModal", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("matches reference behavior across plain, Rakkan-marked, Markdown-formatted, multi-word, CJK, and title-only notes", async () => {
    const fixtures: Array<[string, number, string]> = [
      ["plain-match.md", 100, "Vault search is fast. Another vault search here."],
      ["newline-phrase.md", 150, "This vault\nsearch spans a newline and vault   search spans spaces."],
      ["rakkan-marked.md", 200, "介绍分页@@机制@@的段落，以及 &&vault&&[@claude] search 和 &&AI 写的&&句子。"],
      ["markdown-formatted.md", 250, "Using **va**ult ==sea==rch with `code` and [[分页]]机制 and 分**页**机制."],
      ["words-apart.md", 300, "Vault appears first, then much later search appears."],
      ["vault search.md", 350, "Body does not contain the phrase, only title does."],
      ["title-and-body.md", 400, "Title has no match, body has a.b and c++."],
      ["分页机制.md", 450, "正文里没有这个词。"],
      ["turkish.md", 500, "İstanbul has a dotted capital I."],
      ["no-match.md", 550, "Completely unrelated content."],
    ];

    const files = fixtures.map(([path, mtime]) => makeFile(path, mtime));
    const contents = new Map(fixtures.map(([path, , text]) => [path, text]));
    const app = makeApp({ files }, contents);
    const plainNotes = new PlainNotes(app);
    const loaded = await plainNotes.all();
    const modal = new VaultSearchModal(app, plainNotes, "", 0);

    const queries = ["vault search", "vault   search", "vault", "分页机制", "分页 机制", "AI 写的", "a.b", "c++", "istanbul", "i", "nonexistent", "   "];

    for (const q of queries) {
      const actual = await modal.getSuggestions(q);
      const expected = referenceSearch(loaded, q);
      expect(actual, `query: ${JSON.stringify(q)}`).toEqual(expected);
    }
  });

  it("compiles at most one RegExp per query word and one per phrase regardless of vault size", async () => {
    const files: TFile[] = [];
    const contents = new Map<string, string>();
    for (let i = 0; i < 300; i++) {
      const f = makeFile(`doc-${i}.md`, 1000 + i);
      files.push(f);
      // Mix of plain notes and Markdown-formatted notes.
      contents.set(f.path, i % 3 === 0 ? `Note ${i} with **vault** ==search== engine` : `Note ${i} with vault search engine`);
    }
    const app = makeApp({ files }, contents);
    const plainNotes = new PlainNotes(app);
    await plainNotes.all();
    const modal = new VaultSearchModal(app, plainNotes, "", 0);

    const RealRegExp = globalThis.RegExp;
    let compiledCount = 0;
    const RegExpProxy = new Proxy(RealRegExp, {
      construct(target, args: [string | RegExp, string?], newTarget) {
        compiledCount++;
        return Reflect.construct(target, args, newTarget) as RegExp;
      },
    });
    vi.stubGlobal("RegExp", RegExpProxy);
    try {
      // Single-word query: at most 1 RegExp total.
      compiledCount = 0;
      const single = await modal.getSuggestions("vault");
      expect(single).toHaveLength(300);
      expect(compiledCount).toBeLessThanOrEqual(1);

      // Three-word query: at most 3 word regexes + 1 phrase regex = 4 RegExps total.
      compiledCount = 0;
      const multi = await modal.getSuggestions("vault search engine");
      expect(multi).toHaveLength(300);
      expect(compiledCount).toBeLessThanOrEqual(4);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("debounces rapid keystrokes and cancels stale async completions", async () => {
    const files = [makeFile("alpha.md", 100), makeFile("beta.md", 200)];
    const contents = new Map([
      ["alpha.md", "alpha content"],
      ["beta.md", "beta content"],
    ]);
    const app = makeApp({ files }, contents);
    const plainNotes = new PlainNotes(app);
    const allSpy = vi.spyOn(plainNotes, "all");

    const modal = new VaultSearchModal(app, plainNotes, "", 25);
    const p1 = modal.getSuggestions("a");
    const p2 = modal.getSuggestions("al");
    const p3 = modal.getSuggestions("alpha");
    const [, , r3] = await Promise.all([p1, p2, p3]);

    expect(allSpy).toHaveBeenCalledTimes(1);
    expect(r3.map((r) => r.file.path)).toEqual(["alpha.md"]);

    // Out-of-order async completion: call 1 resolves AFTER call 2.
    let resolveSlow!: (v: Awaited<ReturnType<PlainNotes["all"]>>) => void;
    const loaded = await plainNotes.all();
    let call = 0;
    allSpy.mockImplementation(() => {
      call++;
      if (call === 1) {
        return new Promise((resolve) => {
          resolveSlow = resolve;
        });
      }
      return Promise.resolve(loaded);
    });

    const noDebounceModal = new VaultSearchModal(app, plainNotes, "", 0);
    const stalePromise = noDebounceModal.getSuggestions("alpha");
    const latestPromise = noDebounceModal.getSuggestions("beta");
    const latestResults = await latestPromise;
    expect(latestResults.map((r) => r.file.path)).toEqual(["beta.md"]);

    // Now the earlier slow call resolves: it must NOT return stale "alpha" results.
    resolveSlow(loaded);
    const staleResults = await stalePromise;
    expect(staleResults.map((r) => r.file.path)).toEqual(["beta.md"]);

    // Empty query clears results immediately and cancels pending debounce.
    const emptyRes = await modal.getSuggestions("   ");
    expect(emptyRes).toEqual([]);
    modal.onClose();
  });
});
