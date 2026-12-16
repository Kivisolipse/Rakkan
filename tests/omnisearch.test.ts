import { afterEach, describe, expect, it, vi } from "vitest";
import type { App, TFile } from "obsidian";

vi.mock("obsidian", () => ({
  Component: class Component {
    private cleanups: Array<() => void> = [];
    register(cb: () => void) {
      this.cleanups.push(cb);
    }
    load() {
      this.onload();
    }
    unload() {
      this.onunload();
      for (const cb of this.cleanups.splice(0)) cb();
    }
    onload() {}
    onunload() {}
  },
}));

import { OmnisearchCompat } from "../src/obsidian/omnisearch";

interface Deferred<T = void> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeFiles(count: number): TFile[] {
  return Array.from({ length: count }, (_, i) => ({ path: `note-${String(i).padStart(4, "0")}.md` }) as TFile);
}

async function flushMicrotasks(turns = 10) {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

interface HarnessOptions {
  files: TFile[];
  cachedRead: (file: TFile) => Promise<string>;
  addFromPaths?: (paths: string[]) => Promise<void>;
}

function createHarness(options: HarnessOptions) {
  const callbacks = new Set<() => void>();
  const addedCalls: string[][] = [];
  const addFromPaths =
    options.addFromPaths ??
    (async (paths: string[]) => {
      addedCalls.push(paths);
    });

  vi.stubGlobal("window", {
    omnisearch: {
      registerOnIndexed(cb: () => void) {
        callbacks.add(cb);
      },
      unregisterOnIndexed(cb: () => void) {
        callbacks.delete(cb);
      },
    },
  });

  const plugin = {
    searchEngine: {
      tokenizer: {
        tokenizeWords: (text: string) => text.split(/\s+/).filter(Boolean),
        tokenizeTokens: (text: string) => text.split(/\s+/).filter(Boolean),
      },
      addFromPaths,
    },
    textProcessor: {
      getMatches: () => [],
      makeExcerpt: (content: string) => content,
      highlightText: (text: string) => text,
    },
  };

  const app = {
    workspace: {
      onLayoutReady(cb: () => void) {
        cb();
      },
    },
    vault: {
      getMarkdownFiles: () => options.files,
      cachedRead: options.cachedRead,
    },
    plugins: {
      getPlugin: (id: string) => (id === "omnisearch" ? plugin : undefined),
    },
  } as unknown as App;

  const compat = new OmnisearchCompat(app);
  compat.load();

  return {
    compat,
    addedCalls,
    callbacks,
    fireIndexed() {
      for (const cb of [...callbacks]) cb();
    },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("OmnisearchCompat reindex", () => {
  it("caps concurrent cachedRead calls at 16 and preserves input file order", async () => {
    const files = makeFiles(50);
    let inFlight = 0;
    let maxInFlight = 0;
    const done = deferred<void>();

    const harness = createHarness({
      files,
      cachedRead: async (file) => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        const idx = Number(file.path.slice(5, 9));
        // Earlier files resolve slower than later files to test deterministic output order.
        await new Promise((r) => setTimeout(r, (files.length - idx) % 7));
        inFlight--;
        return idx % 3 === 0 ? `text &&marked ${idx}&&` : `plain ${idx}`;
      },
      addFromPaths: async (paths) => {
        harness.addedCalls.push(paths);
        done.resolve();
      },
    });

    harness.fireIndexed();
    await done.promise;

    expect(maxInFlight).toBe(16);
    const expected = files.filter((_, i) => i % 3 === 0).map((f) => f.path);
    expect(harness.addedCalls).toEqual([expected]);
  });

  it("handles empty vaults and vaults smaller than 16 files without calling addFromPaths when unmarked", async () => {
    const readEmpty = vi.fn(async () => "&&marked&&");
    const empty = createHarness({ files: [], cachedRead: readEmpty });
    empty.fireIndexed();
    await flushMicrotasks();
    expect(readEmpty).not.toHaveBeenCalled();
    expect(empty.addedCalls).toEqual([]);

    let inFlight = 0;
    let maxInFlight = 0;
    const smallFiles = makeFiles(5);
    const small = createHarness({
      files: smallFiles,
      cachedRead: async () => {
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 5));
        inFlight--;
        return "no markers here";
      },
    });
    small.fireIndexed();
    await new Promise((r) => setTimeout(r, 30));
    expect(maxInFlight).toBe(5);
    expect(small.addedCalls).toEqual([]);
  });

  it("skips a file whose cachedRead rejects without aborting remaining reads or sticking the guard", async () => {
    const files = makeFiles(20);
    let calls = 0;
    let scanDone = deferred<void>();

    const harness = createHarness({
      files,
      cachedRead: async (file) => {
        const idx = Number(file.path.slice(5, 9));
        if (idx === 4) throw new Error("ENOENT: deleted mid-scan");
        return idx % 2 === 0 ? `&&ai ${idx}&&` : "human";
      },
      addFromPaths: async (paths) => {
        calls++;
        harness.addedCalls.push(paths);
        scanDone.resolve();
      },
    });

    harness.fireIndexed();
    await scanDone.promise;

    const expected = files.filter((_, i) => i % 2 === 0 && i !== 4).map((f) => f.path);
    expect(harness.addedCalls).toEqual([expected]);

    // Verify in-flight guard was reset and a subsequent onIndexed event runs cleanly.
    scanDone = deferred<void>();
    harness.fireIndexed();
    await scanDone.promise;
    expect(calls).toBe(2);
  });

  it("coalesces overlapping onIndexed events so at most one scan runs at a time", async () => {
    const files = makeFiles(4);
    const gates: Array<Deferred<string>> = [];
    let activeScans = 0;
    let maxActiveScans = 0;
    let completedScans = 0;
    const secondScanDone = deferred<void>();

    const harness = createHarness({
      files,
      cachedRead: (file) => {
        if (file.path === files[0].path) {
          activeScans++;
          maxActiveScans = Math.max(maxActiveScans, activeScans);
        }
        const gate = deferred<string>();
        gates.push(gate);
        return gate.promise;
      },
      addFromPaths: async (paths) => {
        harness.addedCalls.push(paths);
        activeScans--;
        completedScans++;
        if (completedScans === 2) secondScanDone.resolve();
      },
    });

    // Fire 4 overlapping events before the first scan finishes.
    harness.fireIndexed();
    harness.fireIndexed();
    harness.fireIndexed();
    harness.fireIndexed();
    await flushMicrotasks();

    // Only the first scan's 4 reads should be in flight.
    expect(gates).toHaveLength(4);
    expect(maxActiveScans).toBe(1);

    // Resolve the first scan's reads.
    for (const gate of gates.splice(0)) gate.resolve("&&marked&&");
    await flushMicrotasks();

    // Exactly one coalesced rerun should now be in flight.
    expect(gates).toHaveLength(4);
    expect(maxActiveScans).toBe(1);

    for (const gate of gates.splice(0)) gate.resolve("&&marked&&");
    await secondScanDone.promise;
    await flushMicrotasks();

    // No third scan should start.
    expect(gates).toHaveLength(0);
    expect(completedScans).toBe(2);
    expect(maxActiveScans).toBe(1);
    expect(harness.addedCalls).toEqual([
      files.map((f) => f.path),
      files.map((f) => f.path),
    ]);
  });

  it("stops remaining reads, cancels pending reruns, and skips addFromPaths on onunload", async () => {
    const files = makeFiles(40);
    const gates: Array<Deferred<string>> = [];
    const readPaths: string[] = [];

    const harness = createHarness({
      files,
      cachedRead: (file) => {
        readPaths.push(file.path);
        const gate = deferred<string>();
        gates.push(gate);
        return gate.promise;
      },
    });

    harness.fireIndexed();
    // Queue a coalesced rerun while the first scan is in flight.
    harness.fireIndexed();
    await flushMicrotasks();

    // Exactly 16 initial workers should have started reading.
    expect(readPaths).toHaveLength(16);

    // Unload mid-scan and release the 16 in-flight reads.
    harness.compat.unload();
    expect(harness.callbacks.size).toBe(0);

    for (const gate of gates.splice(0)) gate.resolve("&&marked&&");
    await flushMicrotasks();

    // Remaining 24 files must not be read, pending rerun must not start, and addFromPaths must not be called.
    expect(readPaths).toHaveLength(16);
    expect(harness.addedCalls).toEqual([]);
  });

  it("scans simulated async reads well below sequential wall-clock time", async () => {
    const fileCount = 160;
    const perReadMs = 5;
    const files = makeFiles(fileCount);
    const done = deferred<void>();

    const harness = createHarness({
      files,
      cachedRead: async (file) => {
        await new Promise((r) => setTimeout(r, perReadMs));
        return file.path.endsWith("0.md") ? "&&marked&&" : "plain";
      },
      addFromPaths: async (paths) => {
        harness.addedCalls.push(paths);
        done.resolve();
      },
    });

    const t0 = performance.now();
    harness.fireIndexed();
    await done.promise;
    const elapsedMs = performance.now() - t0;

    // Sequential would take >= 160 * 5 = 800 ms; 16-way concurrency takes ~50 ms.
    expect(elapsedMs).toBeLessThan(350);
    expect(harness.addedCalls[0]).toHaveLength(16);
  });
});
