import { editorLivePreviewField, getLanguage, MarkdownView, MenuItem, normalizePath, Notice, Platform, Plugin, TFile, type Component, type Editor, type Menu } from "obsidian";
import { ChangeSet } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { diffChanges, insertQuote, isValidKey, Parser, parseAuthor, parseSignature, quoteText, setBookColor, signRevision, trimPaste, type Author, type ParseResult } from "./core";
import { parseField, rakkanEditor, refreshEffect } from "./cm6/editor";
import { STYLES, type StyleSettings } from "./cm6/resolve";
import { processSection, stopCodeObservers } from "./obsidian/reading";
import { processWithoutLines } from "./obsidian/embeds";
import { DEFAULT_SETTINGS, RakkanSettingTab, type RakkanSettings } from "./obsidian/settings";
import { colorVars, DEFAULT_COLORS, isSafeFamilyId, validColor, type ColorPair } from "./cm6/colors";
import { DEFAULT_HANDS, loadHands } from "./cm6/hands";
import { importFonts } from "./obsidian/fontimport";
import { HandsView, textFontSet } from "./obsidian/hands";
import { hasHandsLook, NOTICE_ID, NOTICE_KEY, NoticeModal } from "./obsidian/whatsnew";
import { appDocuments } from "./obsidian/windows";
import { DiagnosticsModal, statusText } from "./obsidian/statusbar";
import { NativeSearch } from "./obsidian/search";
import { NoteSearchModal, PlainNotes, VaultSearchModal } from "./obsidian/searchwindow";
import { OmnisearchCompat } from "./obsidian/omnisearch";
import { liveMath } from "./obsidian/mathview";
import { liveCodeCopy } from "./obsidian/codecopy";
import { AuthorsModal } from "./obsidian/authorsmodal";
import { AuthorPickerModal, AuthorSuggest, createBook, loadBook } from "./obsidian/authors";
import { exportPdf, PdfModal, previewPdf, type PdfOptions } from "./obsidian/pdf";
import { exportNote, importIA, type ExportKind } from "./obsidian/export";
import { RestoreArchiveModal, StripVaultModal } from "./obsidian/stripvault";
import { publishCss, writePublishCss } from "./obsidian/publish";
import { fixBlankLines, insertBlock, markSelection, pasteAsAI, stripSelection } from "./obsidian/commands";
import { clarifyAtCursor, gotoNextMixedQuote } from "./obsidian/clarify";
import { setLanguage, t } from "./i18n";

const cmOf = (editor: Editor) => (editor as unknown as { cm?: EditorView }).cm ?? null;

export default class RakkanPlugin extends Plugin {
  override settings: RakkanSettings = { ...DEFAULT_SETTINGS };
  /** Immutable snapshot handed to renderers; replaced on every settings change. */
  private styleSnapshot: StyleSettings = { ...DEFAULT_SETTINGS, authors: {} };
  /** The author book. */
  authors: Record<string, Author> = {};
  /** The colour variables set on the body, to clear what is no longer set. */
  private colorKeys: string[] = [];
  private statusEl: HTMLElement | null = null;
  private fallbackParser = new Parser();
  /** The search parts that follow the settings: native toggles or none, Omnisearch compatibility or none. */
  private nativeSearch: NativeSearch | null = null;
  private omnisearchCompat: OmnisearchCompat | null = null;
  private plainNotes = new PlainNotes(this.app);
  /** Hands: the body classes, the font faces, the note's language on its containers. */
  private hands = new HandsView(this.app);
  /** No saved settings when the plugin loaded: a first install. */
  private fresh = false;
  /** Settings saved before Hands existed, given the Hands look when the plugin loaded. */
  private upgraded = false;

  override async onload() {
    await this.loadSettings();
    await this.reloadBook();

    this.addChild(this.hands);
    this.applyAppearance();
    // The colours differ between the light and the dark theme.
    this.registerEvent(this.app.workspace.on("css-change", () => this.applyBody()));
    this.registerEvent(this.app.workspace.on("window-open", (win) => this.applyBody([win.doc])));

    this.registerEditorExtension(
      rakkanEditor({
        styles: () => this.styleSnapshot,
        hideMarkers: (state) => this.settings.hideMarkers && (state.field(editorLivePreviewField, false) ?? false),
        stripOnCopy: () => this.settings.stripOnCopy,
        autoAnnotate: () => this.settings.autoAnnotate,
        contentAttributes: this.hands.editorAttrs,
      }),
    );
    this.registerEditorExtension([liveMath(() => this.styleSnapshot), liveCodeCopy()]);
    this.applySearch();

    // Colours that follow the horizontal position need to know where the reading column is.
    let anchorFrame = 0;
    const anchorSoon = () => {
      window.cancelAnimationFrame(anchorFrame);
      anchorFrame = window.requestAnimationFrame(() => this.anchorReading());
    };
    this.register(() => window.cancelAnimationFrame(anchorFrame));
    this.registerMarkdownPostProcessor((el, ctx) => {
      // PDF export renders the pieces itself and colours them with their real lines.
      if (el.closest(".rk-export")) return;
      const deps = { styles: () => this.styleSnapshot };
      this.hands.section(el, ctx);
      if (ctx.getSectionInfo(el)) {
        processSection(el, ctx, deps);
        anchorSoon();
        return;
      }
      // Embeds and previews come without lines: find the pieces in the note.
      return Promise.resolve(processWithoutLines(this.app, el, ctx, deps)).then(anchorSoon);
    }, 100);
    this.registerDomEvent(window, "resize", anchorSoon);
    this.registerEvent(this.app.workspace.on("layout-change", anchorSoon));
    this.registerEvent(this.app.workspace.on("resize", anchorSoon));

    this.statusEl = this.addStatusBarItem();
    this.statusEl.addClass("rk-status", "mod-clickable");
    this.statusEl.setAttribute("role", "button");
    this.statusEl.setAttribute("tabindex", "0");
    this.statusEl.addEventListener("click", () => this.openDiagnostics());
    this.statusEl.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        this.openDiagnostics();
      }
    });
    const refreshStatus = () => this.updateStatus();
    this.registerEvent(this.app.workspace.on("active-leaf-change", refreshStatus));
    this.registerEvent(this.app.workspace.on("layout-change", refreshStatus));
    let timer: number | undefined;
    this.registerEvent(
      this.app.workspace.on("editor-change", () => {
        window.clearTimeout(timer);
        timer = window.setTimeout(refreshStatus, 250);
      }),
    );
    this.register(() => window.clearTimeout(timer));
    this.app.workspace.onLayoutReady(() => {
      refreshStatus();
      // Reading views restored before the plugin loaded were rendered without it.
      this.refresh();
      this.showNotice();
    });

    // Re-read the author book when its note changes.
    const bookEvent = (file: { path: string }) => {
      if (file.path === this.settings.bookPath) void this.reloadBook().then(() => this.refresh());
    };
    this.registerEvent(this.app.vault.on("modify", bookEvent));
    this.registerEvent(this.app.vault.on("create", bookEvent));
    this.registerEvent(this.app.vault.on("delete", bookEvent));
    this.registerEvent(this.app.vault.on("rename", (file, old) => {
      bookEvent(file);
      bookEvent({ path: old });
    }));

    this.registerEditorSuggest(new AuthorSuggest(this.app, { authors: () => Object.values(this.allAuthors()) }));

    this.addSettingTab(new RakkanSettingTab(this.app, this));
    this.addCommands();
    this.registerEvent(this.app.workspace.on("editor-menu", (menu, editor) => this.buildMenu(menu, editor)));
    // The three-dot menu of a note (reading view included) and the file explorer's right-click menu.
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu, file) => {
        if (!(file instanceof TFile) || file.extension !== "md") return;
        const label = Platform.isDesktopApp ? t("导出为 PDF（Rakkan）…") : t("导出为 HTML（Rakkan）…");
        menu.addItem((item) => item.setTitle(label).setIcon("file-output").setSection("action").onClick(() => this.openPdfExport(file)));
      }),
    );
  }

  private addCommands() {
    const withView = (fn: (view: EditorView) => void) => (editor: Editor) => {
      const view = cmOf(editor);
      if (view) fn(view);
    };

    this.addCommand({
      id: "mark-ai",
      name: t("标记为 AI 生成"),
      editorCallback: withView((view) => this.markAs(view, "ai")),
    });
    this.addCommand({
      id: "mark-human",
      name: t("标记为原创"),
      editorCallback: withView((view) => this.markAs(view, "human")),
    });
    this.addCommand({
      id: "strip-markers",
      name: t("移除标记（选区或整篇）"),
      editorCallback: withView((view) => stripSelection(view)),
    });
    this.addCommand({
      id: "insert-block",
      name: t("插入 AI 块"),
      editorCallback: withView((view) => insertBlock(view, this.settings.defaultSignature)),
    });
    this.addCommand({
      id: "fix-blank-lines",
      name: t("补全块开合行的空行"),
      editorCallback: withView((view) => {
        const n = fixBlankLines(view);
        new Notice(n ? t("已补全 {n} 个空行", { n }) : t("开合行前后均已有空行"));
      }),
    });
    this.addCommand({
      id: "paste-as-quote",
      name: t("粘贴为引用"),
      editorCallback: (editor) => this.pasteAsQuote(editor),
    });
    this.addCommand({
      id: "clarify-quote",
      name: t("澄清引文"),
      editorCallback: withView((view) => this.clarifyQuote(view)),
    });
    this.addCommand({
      id: "next-unclarified-quote",
      name: t("跳到下一处待澄清的引文"),
      editorCallback: withView((view) => gotoNextMixedQuote(view)),
    });
    this.addCommand({
      id: "paste-edits",
      name: t("粘贴修改（仅将改动处标记为模型所写）"),
      editorCallback: (editor) => {
        const view = cmOf(editor);
        if (view) this.pasteEdits(view);
      },
    });
    this.addCommand({
      id: "manage-authors",
      name: t("管理作者"),
      callback: () => this.openAuthors(),
    });
    this.addCommand({
      id: "create-book",
      name: t("新建署名簿"),
      callback: () => void this.createBookNote(),
    });
    this.addCommand({
      id: "paste-as-ai",
      name: t("粘贴为 AI 生成"),
      editorCallback: withView((view) => void this.pasteAsAIFromClipboard(view)),
    });
    const exports: Array<[ExportKind, string]> = [
      ["plain", t("导出为新笔记：移除标记")],
      ["pandoc", t("导出为新笔记：Pandoc 格式")],
      ["ia", t("导出为新笔记：iA 标注格式")],
      ["publish", t("导出为新笔记：Obsidian Publish 用（带样式类）")],
    ];
    for (const [kind, name] of exports) {
      this.addCommand({
        id: "export-" + kind,
        name,
        checkCallback: (checking) => {
          const file = this.app.workspace.getActiveFile();
          if (!file || file.extension !== "md") return false;
          if (!checking) void this.readNote(file).then((text) => exportNote(this.app, file, text, kind, this.allAuthors(), this.settings.extraPrefixes, this.styleSnapshot));
          return true;
        },
      });
    }
    // Works in reading view too, which the editor commands do not.
    this.addCommand({
      id: "export-pdf",
      name: Platform.isDesktopApp ? t("导出为 PDF…") : t("导出为 HTML…"),
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || file.extension !== "md") return false;
        if (!checking) this.openPdfExport(file);
        return true;
      },
    });
    this.addCommand({
      id: "write-publish-css",
      name: t("生成 Obsidian Publish 样式（publish.css）"),
      callback: () => void this.writePublishStyles(),
    });
    this.addCommand({
      id: "restore-archive",
      name: t("从署名存档恢复标记"),
      callback: () => this.openRestoreArchive(),
    });
    this.addCommand({
      id: "import-ia",
      name: t("从 iA 标注转换（当前笔记）"),
      editorCallback: (editor) => importIA(this.app, editor, this.authors),
    });
    this.addCommand({
      id: "toggle-mode",
      name: t("切换写作 / 审阅显示"),
      callback: async () => {
        this.settings.mode = this.settings.mode === "review" ? "writing" : "review";
        await this.saveSettings();
        new Notice(this.settings.mode === "review" ? t("审阅显示") : t("写作显示"));
      },
    });
    this.addCommand({
      id: "search-ignore-format",
      name: t("搜索（忽略格式）"),
      callback: () => {
        const editor = this.app.workspace.getActiveViewOfType(MarkdownView)?.editor;
        const selected = editor?.getSelection().split("\n")[0] ?? "";
        // Rakkan's window also stands in when Obsidian's search is turned off.
        if (!this.nativeSearch?.open(selected)) new VaultSearchModal(this.app, this.plainNotes, selected).open();
      },
    });
    this.addCommand({
      id: "find-in-note-ignore-format",
      name: t("在当前笔记中查找（忽略格式）"),
      checkCallback: (checking) => {
        const view = this.app.workspace.getActiveViewOfType(MarkdownView);
        if (!view) return false;
        if (checking) return true;
        if (this.nativeSearch) void this.nativeSearch.find(view);
        else new NoteSearchModal(this.app, view).open();
        return true;
      },
    });
    this.addCommand({
      id: "show-diagnostics",
      name: t("查看提醒"),
      callback: () => this.openDiagnostics(),
    });
    this.addCommand({
      id: "show-notice",
      name: t("新功能介绍"),
      callback: () => this.openNotice(),
    });
  }

  private markAs(view: EditorView, owner: "ai" | "human") {
    const skipped = markSelection(view, owner, this.settings.defaultSignature);
    if (skipped) new Notice(t("{n} 行含引用或代码，未作改动", { n: skipped }));
  }

  private clarifyQuote(view: EditorView) {
    clarifyAtCursor(this.app, view, {
      nameOf: (key) => this.allAuthors()[key]?.name,
      blockOpener: () => this.settings.defaultSignature,
    });
  }

  private resolveDefaultAuthorKey(): string | undefined {
    const raw = this.settings.defaultSignature.trim();
    if (!raw) return undefined;
    const authors = this.allAuthors();
    if (raw.startsWith("@")) {
      const k = raw.slice(1);
      if (authors[k]) return k;
    }
    if (authors[raw]) return raw;
    const sig = parseSignature(raw);
    const list = Object.values(authors);
    if (sig.id) {
      const byId = list.find((a) => a.id?.toLowerCase() === sig.id?.toLowerCase());
      if (byId) return byId.key;
    }
    if (sig.name) {
      const byName = list.find((a) => a.name?.toLowerCase() === sig.name?.toLowerCase());
      if (byName) return byName.key;
    }
    return undefined;
  }

  private async pasteAsAIFromClipboard(view: EditorView) {
    try {
      const text = await navigator.clipboard.readText();
      if (!text.trim()) {
        new Notice(t("剪贴板为空"));
        return;
      }
      const key = this.resolveDefaultAuthorKey();
      const { failed } = pasteAsAI(view, text, this.settings.defaultSignature, key);
      if (failed > 0) {
        new Notice(t("{n} 行含引用或代码，未能标记为 AI", { n: failed }));
      }
    } catch {
      new Notice(t("无法读取剪贴板"));
    }
  }

  private pasteAsQuote(editor: Editor) {
    void navigator.clipboard
      .readText()
      .then((text) => {
        if (!text.trim()) {
          new Notice(t("剪贴板为空"));
          return;
        }
        new AuthorPickerModal(this.app, { authors: () => Object.values(this.allAuthors()) }, (key) => {
          if (!isValidKey(key)) {
            new Notice(t("无效的作者 key，未粘贴引用"));
            return;
          }
          let quoted: string;
          try {
            quoted = quoteText(text, key);
          } catch {
            new Notice(t("无效的作者 key，未粘贴引用"));
            return;
          }
          if (!quoted) return;
          // One line stays in the line; a cited blockquote is a paragraph of its own.
          const lead = quoted.startsWith(">") && editor.getCursor("from").ch !== 0 ? "\n\n" : "";
          const ins = quoted.startsWith(">") ? `${lead}${quoted}\n` : quoted;
          // The person gives the quote: in AI text it is written as confirmed, not as the model's citation.
          const doc = editor.getValue();
          const from = editor.posToOffset(editor.getCursor("from"));
          const to = editor.posToOffset(editor.getCursor("to"));
          const c = insertQuote(doc, from, to, ins, { blockOpener: this.settings.defaultSignature });
          editor.transaction({ changes: [{ from: editor.offsetToPos(c.from), to: editor.offsetToPos(c.to), text: c.insert }] });
          // `cursor` is an offset in the note as it is now.
          editor.setCursor(editor.offsetToPos(c.cursor));
        }).open();
      })
      .catch(() => new Notice(t("无法读取剪贴板")));
  }

  /** The note's text, with unsaved edits: they are in the editor, not on disk yet. */
  private async readNote(file: TFile): Promise<string> {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    return view?.file?.path === file.path && view.getMode() === "source" ? view.editor.getValue() : await this.app.vault.read(file);
  }

  /** The PDF export dialog for `file`, from whatever view shows it. */
  openPdfExport(file: TFile) {
    const pdfDeps = () => ({ styles: () => this.styleSnapshot, colors: () => this.settings, nameOf: (key: string) => this.allAuthors()[key]?.name, hands: this.hands });
    const read = () => this.readNote(file);
    const run = async (o: PdfOptions) => {
      const css = await this.app.vault.adapter.read(normalizePath(`${this.manifest.dir}/styles.css`)).catch(() => "");
      await exportPdf(this.app, file, await read(), o, pdfDeps(), css);
    };
    new PdfModal(
      this.app,
      file,
      this.settings.pdf,
      (o) => {
        this.settings.pdf = o;
        void this.saveSettings();
      },
      run,
      async (o) => previewPdf(this.app, file, await read(), o, pdfDeps(), () => void run(o)),
    ).open();
  }

  /** Right-click menu: Rakkan ▸ the editing actions (a flat list where submenus are not available). */
  private buildMenu(menu: Menu, editor: Editor) {
    const view = cmOf(editor);
    if (!view) return;
    const entries: Array<{ title: string; icon: string; run: () => void }> = [];
    if (!view.state.selection.main.empty) {
      entries.push(
        { title: t("标记为 AI 生成"), icon: "bot", run: () => this.markAs(view, "ai") },
        { title: t("标记为原创"), icon: "user", run: () => this.markAs(view, "human") },
        { title: t("粘贴修改"), icon: "diff", run: () => this.pasteEdits(view) },
        { title: t("移除选区的标记"), icon: "eraser", run: () => stripSelection(view) },
      );
    }
    entries.push(
      { title: t("粘贴为 AI 生成"), icon: "clipboard-paste", run: () => void this.pasteAsAIFromClipboard(view) },
      { title: t("粘贴为引用"), icon: "quote", run: () => this.pasteAsQuote(editor) },
      { title: t("澄清引文"), icon: "message-square-quote", run: () => this.clarifyQuote(view) },
      { title: t("插入 AI 块"), icon: "square-plus", run: () => insertBlock(view, this.settings.defaultSignature) },
      {
        title: Platform.isDesktopApp ? t("导出为 PDF…") : t("导出为 HTML…"),
        icon: "file-output",
        run: () => {
          const f = this.app.workspace.getActiveFile();
          if (f) this.openPdfExport(f);
        },
      },
    );

    // setSubmenu exists in the app but not in the published typings.
    const hasSubmenu = typeof (MenuItem.prototype as unknown as { setSubmenu?: unknown }).setSubmenu === "function";
    if (!hasSubmenu) {
      menu.addSeparator();
      for (const e of entries) menu.addItem((i) => i.setTitle(`Rakkan · ${e.title}`).setIcon(e.icon).onClick(e.run));
      return;
    }
    menu.addItem((item) => {
      item.setTitle("Rakkan").setIcon("stamp").setSection("rakkan");
      const sub = (item as unknown as { setSubmenu(): Menu }).setSubmenu();
      for (const e of entries) sub.addItem((i) => i.setTitle(e.title).setIcon(e.icon).onClick(e.run));
    });
  }

  /**
   * The selection is the original text, the clipboard its edited version: only
   * the words that changed are attributed to the AI (and the model, if chosen).
   * The note is signed as `rakkan sign` signs an agent's revision.
   */
  private pasteEdits(view: EditorView) {
    const sel = view.state.selection.main;
    if (sel.empty) {
      new Notice(t("请先选中被修改的原文，再运行此命令"));
      return;
    }
    const { from, to } = sel;
    const r = view.state.field(parseField);
    const lineHit = (l: number | null) => l !== null && r.lines[l].from < to && r.lines[l].to > from;
    if (r.blocks.some((b) => lineHit(b.openLine) || lineHit(b.closeLine))) {
      new Notice(t("选区包含 AI 块的开合行，请仅选择正文"));
      return;
    }
    if (r.segments.some((s) => s.attr.kind === "quote" && s.from < to && s.to > from)) {
      new Notice(t("选区包含引用，粘贴修改会丢失出处，请避开引用"));
      return;
    }
    const original = view.state.sliceDoc(from, to);
    void navigator.clipboard
      .readText()
      .then((text) => {
        if (!text.trim()) {
          new Notice(t("剪贴板为空"));
          return;
        }
        new AuthorPickerModal(
          this.app,
          { authors: () => Object.values(this.allAuthors()).filter((a) => a.kind === "ai") },
          (key) => {
            if (key && !isValidKey(key)) {
              new Notice(t("无效的作者 key，未标记改动"));
              return;
            }
            if (view.state.sliceDoc(from, to) !== original) {
              new Notice(t("选择作者期间原文已改动，请重试"));
              return;
            }
            const doc = view.state.doc.toString();
            const res = signRevision(doc, doc.slice(0, from) + trimPaste(original, text) + doc.slice(to), key || undefined);
            if (!res.changed) {
              new Notice(t("未发现改动"));
              return;
            }
            if (res.text !== doc) {
              const changes = ChangeSet.of(diffChanges(doc, res.text), doc.length);
              view.dispatch({ changes, selection: { anchor: changes.mapPos(to, 1) }, userEvent: "input.paste", scrollIntoView: true });
              new Notice(t("已标记 {n} 处改动", { n: res.changed }));
            }
            // What sign can't mark it doesn't take: those lines keep the original.
            if (res.rejected.length) new Notice(t("{n} 处改动含引用或代码，无法标记，已保留原文", { n: res.rejected.length }));
            if (res.foreign.length) new Notice(t("{n} 行的改动在其他模型署名的 AI 块里，算作该模型所写", { n: res.foreign.length }));
            if (res.tasks.length) new Notice(t("{n} 个任务的勾选状态被改动，勾选者不会记录", { n: res.tasks.length }));
          },
          t("不标注模型"),
        ).open();
      })
      .catch(() => new Notice(t("无法读取剪贴板")));
  }

  private currentResult(): ParseResult | null {
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    if (!view) return null;
    const cm = cmOf(view.editor);
    const fromEditor = cm?.state.field(parseField, false);
    return fromEditor ?? this.fallbackParser.parse(view.getViewData());
  }

  private openDiagnostics() {
    this.updateStatus();
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    const result = this.currentResult();
    new DiagnosticsModal(this.app, result, this.allAuthors(result), view, () => {
      this.updateStatus();
      return this.currentResult();
    }).open();
  }

  updateStatus() {
    if (!this.statusEl) return;
    const r = this.settings.showStatusBar ? this.currentResult() : null;
    const { text, title } = r ? statusText(r, this.allAuthors(r)) : { text: "", title: "" };
    this.statusEl.setText(text);
    this.statusEl.setAttribute("aria-label", title);
    this.statusEl.toggleClass("rk-status-warn", !!r?.diagnostics.length);
    this.statusEl.toggle(!!text);
  }

  /** The book, overlaid with the current note's own definitions. */
  private authorMap(r: ParseResult | null): Record<string, Author> {
    const out = { ...this.authors };
    for (const [key, raw] of Object.entries(r?.definitions ?? {})) out[key] = parseAuthor(key, raw, this.settings.extraPrefixes);
    return out;
  }

  allAuthors(r: ParseResult | null = this.currentResult()): Record<string, Author> {
    return this.authorMap(r);
  }

  async reloadBook() {
    this.authors = await loadBook(this.app, this.settings.bookPath, this.settings.extraPrefixes);
    this.applyAppearance();
  }

  /** Write an author's colour into its line of the book (the note stays the source of truth). */
  /** Rewrite the author book note and read it back; false when there is no book yet. */
  async editBook(change: (text: string) => string): Promise<boolean> {
    const file = this.app.vault.getAbstractFileByPath(this.settings.bookPath);
    if (!(file instanceof TFile)) {
      new Notice(t("请先新建署名簿"));
      return false;
    }
    await this.app.vault.process(file, change);
    await this.reloadBook();
    this.refresh();
    return true;
  }

  async setAuthorColor(key: string, color: string | null, color2: string | null = null) {
    await this.editBook((text) => setBookColor(text, key, color, color2));
  }

  /** The dialog that removes every marker from every note, before the plugin is uninstalled. */
  openStripVault() {
    new StripVaultModal(this.app, (key) => this.allAuthors()[key]?.name).open();
  }

  /** Put back the markers the authorship archive holds. */
  openRestoreArchive() {
    new RestoreArchiveModal(this.app).open();
  }

  openAuthors() {
    new AuthorsModal(this.app, {
      authors: () => Object.values(this.authors),
      extraPrefixes: () => this.settings.extraPrefixes,
      hasBook: () => this.app.vault.getAbstractFileByPath(this.settings.bookPath) instanceof TFile,
      createBook: async () => {
        await createBook(this.app, this.settings.bookPath);
        await this.reloadBook();
        this.refresh();
      },
      editBook: (change) => this.editBook(change),
      setColor: (key, color, color2) => this.setAuthorColor(key, color, color2),
    }).open();
  }

  /** Open the book note, creating it first when it does not exist. */
  async openBookNote() {
    const file = this.app.vault.getAbstractFileByPath(this.settings.bookPath);
    if (file instanceof TFile) await this.app.workspace.getLeaf(false).openFile(file);
    else await this.createBookNote();
  }

  /** Colours for a published site, written into publish.css at the vault root. */
  async writePublishStyles() {
    const css = await this.app.vault.adapter.read(normalizePath(`${this.manifest.dir}/styles.css`)).catch(() => "");
    await writePublishCss(this.app, publishCss(this.settings, this.allAuthors(), css));
  }

  async createBookNote() {
    const file = await createBook(this.app, this.settings.bookPath);
    await this.app.workspace.getLeaf(false).openFile(file);
  }

  private anchorReading() {
    // iOS has no fixed backgrounds, so the CSS there ignores the column.
    if (Platform.isIosApp) return;
    for (const doc of appDocuments(this.app)) {
      doc.querySelectorAll<HTMLElement>(".markdown-preview-sizer").forEach((el) => {
        const r = el.getBoundingClientRect();
        const x = `${r.left}px`;
        const w = `${r.width}px`;
        if (el.style.getPropertyValue("--rk-x") === x && el.style.getPropertyValue("--rk-w") === w) return;
        el.setCssProps({ "--rk-x": x, "--rk-w": w });
      });
    }
  }

  private applyAppearance() {
    this.styleSnapshot = { ...(JSON.parse(JSON.stringify(this.settings)) as Omit<StyleSettings, "authors">), authors: this.authors };
    this.applyBody();
    this.hands.set(this.settings.hands);
  }

  /** The mode classes and the colour variables for the current theme, on the body of each window. */
  private applyBody(docs = appDocuments(this.app)) {
    const vars = colorVars(this.settings, this.app.workspace.containerEl.doc.body.hasClass("theme-dark"));
    const stale = this.colorKeys.filter((k) => !(k in vars));
    for (const doc of docs) {
      doc.body.setCssProps({ ...vars, ...Object.fromEntries(stale.map((k) => [k, ""])) });
      doc.body.toggleClass("rk-mode-writing", this.settings.mode === "writing");
      doc.body.toggleClass("rk-mode-review", this.settings.mode === "review");
    }
    this.colorKeys = Object.keys(vars);
  }

  /** Redraw editors and reading views after a settings change. */
  refresh() {
    this.applyAppearance();
    this.app.workspace.iterateAllLeaves((leaf) => {
      if (!(leaf.view instanceof MarkdownView)) return;
      cmOf(leaf.view.editor)?.dispatch({ effects: refreshEffect.of(null) });
      leaf.view.previewMode?.rerender(true);
    });
    this.updateStatus();
  }

  override onunload() {
    stopCodeObservers();
    for (const doc of appDocuments(this.app)) {
      doc.body.removeClass("rk-mode-writing", "rk-mode-review");
      doc.body.setCssProps(Object.fromEntries(this.colorKeys.map((k) => [k, ""])));
    }
  }

  async loadSettings() {
    const saved = (await this.loadData()) as Partial<RakkanSettings> | null;
    this.fresh = !saved;
    this.upgraded = !!saved && saved.hands == null;
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...saved,
      // Pre-Hands vaults keep their existing look intact until the user opts in via NoticeModal.
      hands: loadHands(saved?.hands ?? (this.upgraded ? DEFAULT_HANDS : DEFAULT_SETTINGS.hands)),
    };
    setLanguage(this.settings.language, getLanguage());
    // Drop style names that no longer exist (the old background styles).
    const s = this.settings;
    const ok = (v: string) => (STYLES as readonly string[]).includes(v);
    if (!ok(s.aiStyle)) s.aiStyle = DEFAULT_SETTINGS.aiStyle;
    if (!ok(s.quoteStyle)) s.quoteStyle = DEFAULT_SETTINGS.quoteStyle;
    if (s.forceStyle && !ok(s.forceStyle)) s.forceStyle = "";
    s.bookPath = normalizePath((typeof s.bookPath === "string" && s.bookPath.trim()) || DEFAULT_SETTINGS.bookPath);
    for (const m of [s.familyStyle, s.modelStyle]) for (const k of Object.keys(m)) if (!ok(m[k])) delete m[k];
    s.extraPrefixes = Array.isArray(s.extraPrefixes)
      ? s.extraPrefixes.filter((e) => !!e && typeof e.prefix === "string" && isSafeFamilyId(e.family))
      : [];
    const cleanColors: Record<string, ColorPair> = {};
    if (s.colors && typeof s.colors === "object" && !Array.isArray(s.colors)) {
      for (const [id, pair] of Object.entries(s.colors)) {
        if (!isSafeFamilyId(id) || !pair || typeof pair !== "object") continue;
        const d = DEFAULT_COLORS[id] ?? DEFAULT_COLORS.generic;
        const light = validColor(pair.light);
        const dark = validColor(pair.dark);
        if (!light && !dark) continue;
        const next: ColorPair = { light: light ?? d.light, dark: dark ?? d.dark };
        const light2 = validColor(pair.light2);
        const dark2 = validColor(pair.dark2);
        if (light2) next.light2 = light2;
        if (dark2) next.dark2 = dark2;
        cleanColors[id] = next;
      }
    }
    s.colors = cleanColors;
    s.writingStrength =
      typeof s.writingStrength === "number" && Number.isFinite(s.writingStrength)
        ? Math.min(1, Math.max(0, s.writingStrength))
        : DEFAULT_SETTINGS.writingStrength;
    s.sourceOpacity =
      typeof s.sourceOpacity === "number" && Number.isFinite(s.sourceOpacity)
        ? Math.min(1, Math.max(0, s.sourceOpacity))
        : DEFAULT_SETTINGS.sourceOpacity;
  }

  /** data.json changed on disk (Obsidian Sync brought another device's settings): apply them without a restart. */
  override async onExternalSettingsChange() {
    await this.loadSettings();
    await this.reloadBook();
    this.applySearch();
    this.refresh();
  }

  /** Load the search parts the settings ask for, unloading the others. */
  applySearch() {
    this.nativeSearch = this.keep(
      this.nativeSearch,
      this.settings.searchMode === "native",
      () =>
        new NativeSearch(
          this.app,
          () => this.settings.searchIgnoreFormat,
          async (on) => {
            this.settings.searchIgnoreFormat = on;
            await this.saveData(this.settings);
          },
        ),
    );
    this.omnisearchCompat = this.keep(this.omnisearchCompat, this.settings.omnisearchCompat, () => new OmnisearchCompat(this.app));
  }

  /** `child`, loaded when `want` (made by `make` if there is none yet); otherwise unloaded, and null. */
  private keep<T extends Component>(child: T | null, want: boolean, make: () => T): T | null {
    if (want) return child ?? this.addChild(make());
    if (child) this.removeChild(child);
    return null;
  }

  /**
   * Once per notice on each device: on a first install, after an update that gave the settings the Hands look, or after
   * an update to a look the settings do not already give.
   * Kept in the device's storage, not in data.json: nothing is written unless asked, so a phone that has not yet
   * received the synced settings cannot send its defaults over another device's.
   */
  private showNotice() {
    const s = this.settings;
    if (this.app.loadLocalStorage(NOTICE_KEY) === NOTICE_ID) return;
    this.app.saveLocalStorage(NOTICE_KEY, NOTICE_ID);
    if (s.notices && (this.fresh || this.upgraded || !hasHandsLook(s))) this.openNotice(this.fresh);
  }

  openNotice(fresh = false) {
    new NoticeModal(this.app, {
      fresh,
      upgraded: this.upgraded,
      settings: this.settings,
      authors: this.authors,
      textFontSet: textFontSet(this.app),
      importFonts: (doc) => this.importFonts(doc),
      save: () => this.saveSettings(),
      saveHands: () => this.saveHands(),
      preview: (on) => this.hands.preview(on),
    }).open();
  }

  /** Ask for font files on the device, put them in the vault for Hands, and load them; returns the families added. */
  async importFonts(doc: Document): Promise<string[]> {
    const added = await importFonts(this.app, this.settings.hands, doc);
    if (!added.length) return added;
    try {
      await this.saveHands();
      await this.hands.syncFonts();
    } catch (e) {
      console.error("Rakkan: imported fonts could not be saved or loaded", e);
    }
    return added;
  }

  async saveSettings() {
    await this.saveData(this.settings);
    this.refresh();
  }

  /** Load the Hands font faces into a window the workspace does not know of (the settings window). */
  prepareHands(doc: Document): Promise<void> {
    return this.hands.prepare(doc);
  }

  /** Save after a Hands change that fonts and variables carry on their own, without redrawing every note. */
  async saveHands() {
    await this.saveData(this.settings);
    this.applyAppearance();
  }
}
