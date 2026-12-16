// Rakkan's own search window, for when Obsidian's search boxes are left alone:
// one for the vault, one for the current note. Notes are searched with their
// markers removed, so a word split by markers is one word; a hit opens the note
// with the hit selected in the source.

import { Keymap, MarkdownView, Platform, SuggestModal, type App, type TFile } from "obsidian";
import { excerpt, findPlain, findWithRegex, looseRegex, mayHaveMarkers, parse, stripMarkers, type PlainHit, type Stripped } from "../core";
import { t } from "../i18n";

/** The note without markers; most notes have none and are kept as read. */
const plainText = (source: string) => (mayHaveMarkers(source) ? stripMarkers(parse(source)).text : source);

/** Characters that may appear inside `GAP` in `looseRegexSource`. */
const GAP_CHAR_RE = /[@&*=~`[\]]/;

const DEFAULT_READ_CONCURRENCY = 12;
const DEFAULT_YIELD_BATCH_SIZE = 24;
const DEFAULT_DEBOUNCE_MS = 50;

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => window.setTimeout(resolve, 0));

export interface PlainNote {
  file: TFile;
  mtime: number;
  text: string;
  lower: string;
  hasGap: boolean;
}

export interface PlainNotesOptions {
  concurrency?: number;
  yieldBatchSize?: number;
}

interface CacheEntry {
  mtime: number;
  note?: PlainNote;
  loading?: Promise<PlainNote>;
}

function buildPlainNote(file: TFile, mtime: number, source: string): PlainNote {
  const text = plainText(source);
  const lower = text.toLowerCase();
  const hasGap = lower.length !== text.length || GAP_CHAR_RE.test(text);
  return { file, mtime, text, lower, hasGap };
}

/** The notes without markers, kept until a note changes. Only the text is kept: hits are mapped to the source when one is opened. */
export class PlainNotes {
  private cache = new Map<string, CacheEntry>();
  private snapshot: PlainNote[] | null = null;
  private loadVersion = 0;
  private queue: Array<() => Promise<void>> = [];
  private queueHead = 0;
  private activeWorkers = 0;
  private processedSinceYield = 0;
  private yieldPromise: Promise<void> | null = null;
  private readonly concurrency: number;
  private readonly yieldBatchSize: number;

  constructor(
    private app: App,
    options?: PlainNotesOptions,
  ) {
    this.concurrency = Math.max(1, options?.concurrency ?? DEFAULT_READ_CONCURRENCY);
    this.yieldBatchSize = Math.max(1, options?.yieldBatchSize ?? DEFAULT_YIELD_BATCH_SIZE);
  }

  /** Every note, read once with bounded concurrency and reused while unchanged. */
  async all(): Promise<PlainNote[]> {
    const files = this.app.vault.getMarkdownFiles();
    const snap = this.snapshot;
    if (snap && snap.length === files.length) {
      let unchanged = true;
      for (let i = 0; i < files.length; i++) {
        if (snap[i].file.path !== files[i].path || snap[i].mtime !== files[i].stat.mtime) {
          unchanged = false;
          break;
        }
      }
      if (unchanged) {
        for (let i = 0; i < files.length; i++) {
          if (snap[i].file !== files[i]) snap[i].file = files[i];
        }
        return snap;
      }
    }

    const version = ++this.loadVersion;
    const hadCached = this.cache.size > 0;
    const currentPaths = hadCached ? new Set<string>() : null;
    const nextSnapshot = new Array<PlainNote>(files.length);
    const pending: Array<{ index: number; promise: Promise<PlainNote> }> = [];

    for (let i = 0; i < files.length; i++) {
      const file = files[i];
      const { path } = file;
      const mtime = file.stat.mtime;
      if (currentPaths) currentPaths.add(path);

      const existing = this.cache.get(path);
      if (existing && existing.mtime === mtime) {
        if (existing.note) {
          if (existing.note.file !== file) existing.note.file = file;
          nextSnapshot[i] = existing.note;
        } else if (existing.loading) {
          pending.push({ index: i, promise: existing.loading });
        }
      } else {
        const loading = this.enqueueRead(file, mtime);
        pending.push({ index: i, promise: loading });
      }
    }

    if (currentPaths) {
      for (const path of this.cache.keys()) {
        if (!currentPaths.has(path)) this.cache.delete(path);
      }
    }

    if (pending.length > 0) {
      const resolved = await Promise.all(pending.map((p) => p.promise));
      for (let i = 0; i < pending.length; i++) {
        nextSnapshot[pending[i].index] = resolved[i];
      }
    }

    if (version === this.loadVersion) {
      this.snapshot = nextSnapshot;
    }
    return nextSnapshot;
  }

  private enqueueRead(file: TFile, mtime: number): Promise<PlainNote> {
    let resolveNote!: (note: PlainNote) => void;
    const loading = new Promise<PlainNote>((resolve) => {
      resolveNote = resolve;
    });
    const entry: CacheEntry = { mtime, loading };
    this.cache.set(file.path, entry);

    this.queue.push(async () => {
      let source = "";
      try {
        source = await this.app.vault.cachedRead(file);
      } catch {
        source = "";
      }
      const note = buildPlainNote(file, mtime, source);
      if (this.cache.get(file.path) === entry) {
        entry.note = note;
        entry.loading = undefined;
      }
      resolveNote(note);
    });

    this.pumpQueue();
    return loading;
  }

  private pumpQueue(): void {
    while (this.activeWorkers < this.concurrency && this.queueHead < this.queue.length) {
      void this.runWorker();
    }
  }

  private async runWorker(): Promise<void> {
    this.activeWorkers++;
    try {
      while (this.queueHead < this.queue.length) {
        const job = this.queue[this.queueHead++];
        if (this.queueHead === this.queue.length) {
          this.queue.length = 0;
          this.queueHead = 0;
        }
        await job();
        this.processedSinceYield++;
        if (this.processedSinceYield >= this.yieldBatchSize && this.queueHead < this.queue.length) {
          this.processedSinceYield = 0;
          if (!this.yieldPromise) {
            this.yieldPromise = yieldToEventLoop().finally(() => {
              this.yieldPromise = null;
            });
          }
        }
        if (this.yieldPromise) await this.yieldPromise;
      }
    } finally {
      this.activeWorkers--;
      if (this.queueHead < this.queue.length) this.pumpQueue();
    }
  }
}

function isWhitespaceCode(code: number, text: string, index: number): boolean {
  if (code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11) return true;
  return code >= 128 && /\s/.test(text[index]);
}

function matchSingleWordFast(lower: string, needle: string, limit: number): { count: number; first?: { from: number; to: number } } {
  let count = 0;
  let first: { from: number; to: number } | undefined;
  let pos = 0;
  const len = needle.length;
  while (count < limit) {
    const idx = lower.indexOf(needle, pos);
    if (idx < 0) break;
    if (count === 0) first = { from: idx, to: idx + len };
    count++;
    pos = idx + len;
  }
  return { count, first };
}

function matchPhraseFast(lower: string, wordsLower: readonly string[], limit: number): { count: number; first?: { from: number; to: number } } {
  const firstWord = wordsLower[0];
  const firstLen = firstWord.length;
  const textLen = lower.length;
  let count = 0;
  let first: { from: number; to: number } | undefined;
  let pos = 0;
  while (count < limit) {
    const idx = lower.indexOf(firstWord, pos);
    if (idx < 0) break;
    let cur = idx + firstLen;
    let matched = true;
    for (let w = 1; w < wordsLower.length; w++) {
      const wsStart = cur;
      while (cur < textLen && isWhitespaceCode(lower.charCodeAt(cur), lower, cur)) cur++;
      if (cur === wsStart || !lower.startsWith(wordsLower[w], cur)) {
        matched = false;
        break;
      }
      cur += wordsLower[w].length;
    }
    if (matched) {
      if (count === 0) first = { from: idx, to: cur };
      count++;
      pos = cur;
    } else {
      pos = idx + 1;
    }
  }
  return { count, first };
}

/** Select [from, to) of the note's source in editing view; reading view scrolls to its line. */
function selectRange(view: MarkdownView, from: number, to: number) {
  const { editor } = view;
  const a = editor.offsetToPos(from);
  if (view.getMode() !== "source") {
    view.setEphemeralState({ line: a.line });
    return;
  }
  const b = editor.offsetToPos(to);
  editor.setSelection(a, b);
  editor.scrollIntoView({ from: a, to: b }, true);
  editor.focus();
}

function renderExcerpt(el: HTMLElement, text: string, from: number, to: number) {
  const ex = excerpt(text, from, to);
  el.appendText(ex.before);
  el.createSpan({ cls: "suggestion-highlight", text: ex.hit });
  el.appendText(ex.after);
}

// As Obsidian writes it (on iOS too, which it counts as macOS).
const MOD_ENTER = Platform.isMacOS ? "⌘ ↵" : "ctrl ↵";

export interface NoteResult {
  file: TFile;
  /** The note without markers. */
  text: string;
  /** The first hit of the whole query, or of its first word, in `text`; null when only the title matches. */
  hit: { term: string; from: number; to: number } | null;
  count: number;
  score: number;
}

export class VaultSearchModal extends SuggestModal<NoteResult> {
  private querySeq = 0;
  private debounceTimer: number | null = null;
  private pendingDebounceResolve: (() => void) | null = null;
  private lastResults: NoteResult[] = [];

  constructor(
    app: App,
    private notes: PlainNotes,
    private initial = "",
    private debounceMs = DEFAULT_DEBOUNCE_MS,
  ) {
    super(app);
    this.limit = 50;
    this.emptyStateText = t("没有找到匹配的笔记");
    this.setPlaceholder(t("搜索（忽略格式）"));
    this.setInstructions([
      { command: "↑↓", purpose: t("选择") },
      { command: "↵", purpose: t("打开") },
      { command: MOD_ENTER, purpose: t("在新标签页打开") },
      { command: "esc", purpose: t("关闭窗口") },
    ]);
    this.scope.register(["Mod"], "Enter", (e) => {
      this.selectActiveSuggestion(e);
      return false;
    });
  }

  override onOpen() {
    void super.onOpen();
    if (this.initial) {
      this.inputEl.value = this.initial;
      this.inputEl.dispatchEvent(new Event("input"));
    }
  }

  override onClose() {
    this.querySeq++;
    this.cancelDebounce();
    super.onClose();
  }

  private cancelDebounce() {
    if (this.debounceTimer !== null) {
      window.clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.pendingDebounceResolve) {
      const resolve = this.pendingDebounceResolve;
      this.pendingDebounceResolve = null;
      resolve();
    }
  }

  private waitForDebounce(): Promise<void> {
    this.cancelDebounce();
    return new Promise<void>((resolve) => {
      this.pendingDebounceResolve = resolve;
      this.debounceTimer = window.setTimeout(() => {
        this.debounceTimer = null;
        this.pendingDebounceResolve = null;
        resolve();
      }, this.debounceMs);
    });
  }

  /** Every word must appear in the title or the note; the whole query, as a phrase, ranks higher. */
  async getSuggestions(query: string): Promise<NoteResult[]> {
    const seq = ++this.querySeq;
    const phrase = query.trim();
    const words = phrase.split(/\s+/).filter(Boolean);
    if (!words.length) {
      this.cancelDebounce();
      this.lastResults = [];
      return [];
    }

    if (this.debounceMs > 0) {
      await this.waitForDebounce();
      if (seq !== this.querySeq) return this.lastResults;
    }

    const notes = await this.notes.all();
    if (seq !== this.querySeq) return this.lastResults;

    const wordsLower = words.map((w) => w.toLowerCase());
    const singleWord = words.length === 1;
    const queryFastCase = words.every((w, i) => w.length === wordsLower[i].length);

    let phraseRe: RegExp | undefined;
    const getPhraseRe = (): RegExp => (phraseRe ??= looseRegex(phrase, "gi"));
    const wordRes = new Array<RegExp | undefined>(words.length);
    const getWordRe = (i: number): RegExp => {
      if (singleWord) return getPhraseRe();
      return (wordRes[i] ??= looseRegex(words[i], "i"));
    };
    const testWord = (i: number, value: string): boolean => {
      const re = getWordRe(i);
      if (re.global) re.lastIndex = 0;
      return re.test(value);
    };

    const out: NoteResult[] = [];
    for (const note of notes) {
      const { file, text, lower, hasGap } = note;
      const title = file.basename;
      const noteFast = queryFastCase && !hasGap;
      let titleLower: string | undefined;
      let titleFast: boolean | undefined;

      const ensureTitleMeta = () => {
        if (titleLower === undefined) {
          titleLower = title.toLowerCase();
          titleFast = queryFastCase && titleLower.length === title.length && !GAP_CHAR_RE.test(title);
        }
      };

      let allMatch = true;
      for (let i = 0; i < words.length; i++) {
        const inBody = noteFast ? lower.includes(wordsLower[i]) : testWord(i, text);
        if (inBody) continue;
        ensureTitleMeta();
        const inTitle = titleFast ? titleLower!.includes(wordsLower[i]) : testWord(i, title);
        if (!inTitle) {
          allMatch = false;
          break;
        }
      }
      if (!allMatch) continue;

      let count: number;
      let first: { from: number; to: number } | undefined;
      if (noteFast) {
        const matched = singleWord ? matchSingleWordFast(lower, wordsLower[0], 1000) : matchPhraseFast(lower, wordsLower, 1000);
        count = matched.count;
        first = matched.first;
      } else {
        const hits = findWithRegex(text, getPhraseRe(), 1000);
        count = hits.length;
        first = hits[0];
      }

      const term = count ? phrase : words[0];
      let at = first;
      if (!at && !singleWord) {
        if (noteFast) {
          const idx = lower.indexOf(wordsLower[0]);
          if (idx >= 0) at = { from: idx, to: idx + wordsLower[0].length };
        } else {
          at = findWithRegex(text, getWordRe(0), 1)[0];
        }
      }

      ensureTitleMeta();
      let titleHasPhrase: boolean;
      if (titleFast) {
        titleHasPhrase = singleWord ? titleLower!.includes(wordsLower[0]) : matchPhraseFast(titleLower!, wordsLower, 1).count > 0;
      } else {
        const re = getPhraseRe();
        re.lastIndex = 0;
        titleHasPhrase = re.test(title);
      }

      out.push({ file, text, hit: at ? { term, ...at } : null, count, score: (titleHasPhrase ? 1000 : 0) + count });
    }
    out.sort((a, b) => b.score - a.score || b.file.stat.mtime - a.file.stat.mtime);
    this.lastResults = out;
    return out;
  }

  renderSuggestion(r: NoteResult, el: HTMLElement) {
    el.addClass("mod-complex");
    const content = el.createDiv("suggestion-content");
    content.createDiv({ cls: "suggestion-title", text: r.file.basename });
    if (r.hit) renderExcerpt(content.createDiv("suggestion-note"), r.text, r.hit.from, r.hit.to);
    else if (r.file.parent && !r.file.parent.isRoot()) content.createDiv({ cls: "suggestion-note", text: r.file.parent.path });
    if (r.count > 1) el.createDiv("suggestion-aux").createSpan({ cls: "suggestion-flair", text: String(r.count) });
  }

  onChooseSuggestion(r: NoteResult, evt: MouseEvent | KeyboardEvent) {
    void this.openResult(r, evt);
  }

  private async openResult(r: NoteResult, evt: MouseEvent | KeyboardEvent) {
    const leaf = this.app.workspace.getLeaf(Keymap.isModEvent(evt));
    await leaf.openFile(r.file, { active: true });
    // Find the hit again in the note as opened, and select it there.
    const { view } = leaf;
    if (!r.hit || !(view instanceof MarkdownView)) return;
    const hit = findPlain(stripMarkers(parse(view.editor.getValue())), r.hit.term, 1)[0];
    if (hit) selectRange(view, hit.from, hit.to);
  }
}

export class NoteSearchModal extends SuggestModal<PlainHit> {
  private plain: Stripped;

  constructor(
    app: App,
    private view: MarkdownView,
  ) {
    super(app);
    this.plain = stripMarkers(parse(view.editor.getValue()));
    this.limit = 200;
    this.emptyStateText = t("没有找到");
    this.setPlaceholder(t("在当前笔记中查找（忽略格式）"));
    this.setInstructions([
      { command: "↑↓", purpose: t("选择") },
      { command: "↵", purpose: t("跳转") },
      { command: "esc", purpose: t("关闭窗口") },
    ]);
  }

  getSuggestions(query: string): PlainHit[] {
    return findPlain(this.plain, query, this.limit);
  }

  renderSuggestion(hit: PlainHit, el: HTMLElement) {
    el.addClass("mod-complex");
    renderExcerpt(el.createDiv("suggestion-content").createDiv("suggestion-title"), this.plain.text, hit.plainFrom, hit.plainTo);
    const line = this.view.editor.offsetToPos(hit.from).line + 1;
    el.createDiv("suggestion-aux").createSpan({ cls: "suggestion-flair", text: t("第 {n} 行", { n: line }) });
  }

  onChooseSuggestion(hit: PlainHit) {
    selectRange(this.view, hit.from, hit.to);
  }
}
