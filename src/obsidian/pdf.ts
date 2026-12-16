// PDF export of our own. Obsidian's built-in export renders the note without
// saying which source lines a piece came from, so the colouring that depends on
// it (AI blocks, code, block lines) is lost, and it has no room for options of
// ours. This does what the built-in export does, with the pieces rendered one
// by one and coloured with their real lines:
//   - open a hidden window with the app's styles,
//   - render the note into it,
//   - ask the app's main process to print that window to a file.

import { Component, MarkdownRenderer, Modal, normalizePath, Notice, Platform, Setting, type App, type MarkdownPostProcessorContext, type TFile } from "obsidian";
import { exportPlain, parse, splitSections, type ParseResult } from "../core";
import { colorCss, colorVars, type ColorSettings } from "../cm6/colors";
import { processSection, type ReadingDeps } from "./reading";
import { language, t } from "../i18n";
import { hint } from "./hint";
import { showValue } from "./settingrow";

export interface PdfOptions {
  /** `color`: AI text in its colours. `plain`: no colours and no markers at all. */
  content: "color" | "plain";
  includeName: boolean;
  pageSize: "A3" | "A4" | "A5" | "Legal" | "Letter" | "Tabloid";
  landscape: boolean;
  /** Electron margin types as Obsidian names them: 0 default, 1 none, 2 minimal. */
  margin: "0" | "1" | "2";
  /** Percent, 10–100. */
  scale: number;
  /** Page numbers in the footer. */
  pageNumbers: boolean;
  /** A short summary of who wrote how much, after the text. */
  summary: boolean;
}

/** What the PDF export needs from the plugin besides the reading view's. */
export interface PdfDeps extends ReadingDeps {
  /** The colour settings: the page is printed in the light theme, whatever the app shows. */
  colors(): ColorSettings;
  /** Display name of a `[@key]` author, when the author book knows it. */
  nameOf?: (key: string) => string | undefined;
  hands?: PdfHands;
}

/** What Hands gives an exported page. */
export interface PdfHands {
  /** Load the font faces into the print window's document. */
  prepare(doc: Document): Promise<void>;
  /** Give the page the language of the note at `path`. */
  noteLang(el: HTMLElement, path: string): void;
  /** For a page outside the app: the body classes, and the settings as CSS (no font files). */
  page(): { cls: string; css: string };
}

export const DEFAULT_PDF: PdfOptions = {
  content: "color",
  includeName: true,
  pageSize: "A4",
  landscape: false,
  margin: "0",
  scale: 100,
  pageNumbers: true,
  summary: false,
};

/** Page sizes in inches. */
const PAGES: Record<PdfOptions["pageSize"], [number, number]> = {
  A3: [11.69, 16.54],
  A4: [8.27, 11.69],
  A5: [5.83, 8.27],
  Legal: [8.5, 14],
  Letter: [8.5, 11],
  Tabloid: [11, 17],
};
/** Margins in inches for the three choices (the dialog's 默认, 无, 最小). */
const MARGINS: Record<PdfOptions["margin"], number> = { "0": 0.6, "1": 0, "2": 0.2 };

interface ElectronLike {
  ipcRenderer: { once(channel: string, fn: () => void): void; send(channel: string, data: unknown): void };
  remote?: {
    dialog: { showSaveDialog(o: object): Promise<{ canceled: boolean; filePath?: string }> };
    getCurrentWindow?(): { show(): void; focus(): void };
    BrowserWindow?: { getAllWindows(): Array<{ getTitle(): string; show(): void; focus(): void }> };
  };
}

const electronOf = (win: Window): ElectronLike | null => {
  const w = win as unknown as { electron?: ElectronLike; require?: (m: string) => unknown };
  return w.electron ?? (w.require?.("electron") as ElectronLike | undefined) ?? null;
};

export class PdfModal extends Modal {
  private o: PdfOptions;

  constructor(
    app: App,
    private file: TFile,
    initial: PdfOptions,
    private save: (o: PdfOptions) => void,
    private run: (o: PdfOptions) => Promise<void>,
    private preview: (o: PdfOptions) => Promise<void>,
  ) {
    super(app);
    this.o = { ...DEFAULT_PDF, ...initial };
  }

  override onOpen() {
    const { contentEl, titleEl } = this;
    const desktop = Platform.isDesktopApp;
    this.modalEl.addClass("mod-narrow");
    titleEl.setText(desktop ? t("导出为 PDF") : t("导出为 HTML"));
    contentEl.createEl("p", {
      cls: "u-muted",
      text: desktop
        ? t("把「{name}」导出为 PDF。", { name: this.file.basename })
        : t("把「{name}」保存为 HTML 文件，之后可在浏览器中打开并打印为 PDF。", { name: this.file.basename }),
    });

    new Setting(contentEl)
      .setName(t("内容"))
      .then((row) => hint(row, t("带颜色：AI 文字按模型着色，不显示标记。纯文字：无颜色，无标记。")))
      .addDropdown((d) =>
        d
          .addOption("color", t("带颜色"))
          .addOption("plain", t("纯文字"))
          .setValue(this.o.content)
          .onChange((v) => (this.o.content = v as PdfOptions["content"])),
      );
    new Setting(contentEl).setName(t("笔记名作标题")).addToggle((t) => t.setValue(this.o.includeName).onChange((v) => (this.o.includeName = v)));
    if (desktop) {
      new Setting(contentEl).setName(t("页面尺寸")).addDropdown((d) => {
        for (const s of ["A3", "A4", "A5", "Legal", "Letter", "Tabloid"]) d.addOption(s, s);
        d.setValue(this.o.pageSize).onChange((v) => (this.o.pageSize = v as PdfOptions["pageSize"]));
      });
      new Setting(contentEl).setName(t("横向打印")).addToggle((t) => t.setValue(this.o.landscape).onChange((v) => (this.o.landscape = v)));
      new Setting(contentEl).setName(t("页边距")).addDropdown((d) =>
        d
          .addOption("0", t("默认"))
          .addOption("2", t("最小"))
          .addOption("1", t("无"))
          .setValue(this.o.margin)
          .onChange((v) => (this.o.margin = v as PdfOptions["margin"])),
      );
      new Setting(contentEl).setName(t("页码")).addToggle((t) => t.setValue(this.o.pageNumbers).onChange((v) => (this.o.pageNumbers = v)));
    }
    new Setting(contentEl)
      .setName(t("文末署名统计"))
      .then((row) => hint(row, t("原创、AI 生成（按模型）与引用各自的字数。")))
      .addToggle((t) => t.setValue(this.o.summary).onChange((v) => (this.o.summary = v)));
    if (desktop) {
      new Setting(contentEl)
        .setName(t("缩放比例"))
        .addSlider((s) => showValue(s).setLimits(10, 100, 1).setValue(this.o.scale).onChange((v) => (this.o.scale = v)));
    }

    const actions = new Setting(contentEl);
    if (desktop) {
      actions.addButton((b) =>
        b.setButtonText(t("预览")).onClick(async () => {
          this.save(this.o);
          await this.preview(this.o);
        }),
      );
    }
    actions
      .addButton((b) =>
        b
          .setButtonText(desktop ? t("导出") : t("导出 HTML"))
          .setCta()
          .onClick(async () => {
            this.save(this.o);
            this.close();
            await this.run(this.o);
          }),
      )
      .addButton((b) => b.setButtonText(t("取消")).onClick(() => this.close()));
  }

  override onClose() {
    this.contentEl.empty();
  }
}

/**
 * The app adds helpers (createDiv, addClass, …) to the DOM of its own window; a
 * window opened here has none, so copy over what the app added: whatever the
 * prototypes of this window have that the new window's lack.
 */
function installHelpers(win: Window) {
  const here = window as unknown as Record<string, { prototype?: object } & object>;
  const there = win as unknown as Record<string, { prototype?: object } & object>;
  const copy = (from: object | undefined, to: object | undefined) => {
    if (!from || !to) return;
    for (const name of Object.getOwnPropertyNames(from)) {
      if (name in to) continue;
      const d = Object.getOwnPropertyDescriptor(from, name);
      if (d) {
        try {
          Object.defineProperty(to, name, d);
        } catch {
          /* a property that cannot be defined is not one of the app's */
        }
      }
    }
  };
  for (const n of ["Node", "Element", "HTMLElement", "SVGElement", "DocumentFragment", "Document", "String", "Array", "Number"]) {
    copy(here[n]?.prototype, there[n]?.prototype);
  }
  copy(here.Math, there.Math);
  for (const n of ["createEl", "createDiv", "createSpan", "createSvg", "createFragment", "sleep", "nextFrame"]) {
    const f = (window as unknown as Record<string, unknown>)[n];
    if (typeof f === "function" && !((win as unknown as Record<string, unknown>)[n])) (win as unknown as Record<string, unknown>)[n] = f;
  }
}

/** The app opens such windows hidden. Show this one, by whichever route the app allows. */
function showWindow(win: Window, title: string) {
  const tries: Array<() => void> = [
    () => {
      const own = electronOf(win)?.remote?.getCurrentWindow?.();
      if (!own) throw new Error("the new window has no remote");
      own.show();
    },
    () => {
      const found = electronOf(window)?.remote?.BrowserWindow?.getAllWindows().find((w) => w.getTitle() === title);
      if (!found) throw new Error("no window titled " + title);
      found.show();
      found.focus();
    },
    () => win.focus(),
  ];
  for (const t of tries) {
    try {
      t();
      return;
    } catch (e) {
      console.debug("Rakkan: could not show the preview window this way", e);
    }
  }
}

/** A window that looks like the app's main window, in light theme; hidden unless it is a preview. */
function openPrintWindow(app: App, title: string, visible = false, width = 900): Window | null {
  // The app creates every such window hidden and leaves showing it to whoever asked for it.
  const win = window.open("about:blank", "_blank", visible ? `popup,width=${width},height=900` : "popup,hide=true");
  if (!win) return null;
  installHelpers(win);
  const doc = win.document;
  const main = app.workspace.containerEl.doc;
  doc.title = title;
  doc.head.createEl("base", { attr: { href: location.href } });
  for (const node of Array.from(main.head.querySelectorAll("style, link[rel=stylesheet]"))) doc.head.appendChild(node.cloneNode(true));
  for (const a of Array.from(main.documentElement.attributes)) doc.documentElement.setAttribute(a.name, a.value);
  for (const a of Array.from(main.body.attributes)) doc.body.setAttribute(a.name, a.value);
  doc.body.classList.remove("theme-dark");
  doc.body.classList.add("theme-light");
  if (visible) showWindow(win, title);
  return win;
}

const sleep = (ms: number) => new Promise((r) => window.setTimeout(r, ms));

/** Render the note into `into`, the way the reading view would show it. */
async function renderNote(app: App, file: TFile, text: string, o: PdfOptions, into: HTMLElement, owner: Component, deps: PdfDeps) {
  if (o.includeName) into.createEl("h1", { text: file.basename });
  if (o.content === "plain") {
    const holder = into.createDiv("rk-export");
    await MarkdownRenderer.render(app, withoutFrontmatter(exportPlain(text, { nameOf: deps.nameOf })), holder, file.path, owner);
    if (o.summary) addSummary(into, text, deps);
    return;
  }
  const r = parse(text);
  const lines = text.split("\n");
  const notes = footnotesOf(lines, r);
  for (const s of splitSections(r)) {
    if (notes.defLines.has(s.lineStart)) continue;
    // `rk-export` keeps the reading view's own post-processor out of it: it would not know the lines.
    const holder = into.createDiv("rk-export");
    const chunk = lines.slice(s.lineStart, s.lineEnd + 1).map((l, k) => (r.lineContexts[s.lineStart + k]?.codeFence === undefined ? notes.refer(l) : l));
    await MarkdownRenderer.render(app, chunk.join("\n"), holder, file.path, owner);
    const ctx = {
      sourcePath: file.path,
      getSectionInfo: () => ({ text, lineStart: s.lineStart, lineEnd: s.lineEnd }),
    } as unknown as MarkdownPostProcessorContext;
    processSection(holder, ctx, deps);
  }
  // Footnotes are numbered across the whole note and collected at the end, since each piece was rendered alone.
  if (notes.order.length) {
    const holder = into.createDiv("rk-export rk-footnotes");
    holder.createEl("hr");
    await MarkdownRenderer.render(app, notes.order.map((label, i) => `${i + 1}. ${notes.defs.get(label)}`).join("\n"), holder, file.path, owner);
  }
  if (o.summary) addSummary(into, text, deps);
}

const FOOTNOTE_DEF = /^\[\^([^\]\s]+)\]:[ \t]*(.*)$/;

/** The note's footnotes: their texts, the lines that define them, and a function that numbers references in a line. */
function footnotesOf(lines: string[], r: ParseResult) {
  const defs = new Map<string, string>();
  const defLines = new Set<number>();
  let current: string | null = null;
  lines.forEach((line, i) => {
    if (r.lineContexts[i]?.codeFence !== undefined) return;
    const m = FOOTNOTE_DEF.exec(line);
    if (m) {
      current = m[1];
      defs.set(current, m[2]);
      defLines.add(i);
    } else if (current && /^(?: {4}|\t)\S/.test(line)) {
      defs.set(current, defs.get(current) + " " + line.trim());
      defLines.add(i);
    } else if (line.trim() !== "") current = null;
  });
  const order: string[] = [];
  const refer = (line: string) =>
    line.replace(/\[\^([^\]\s]+)\](?!:)/g, (all, label: string) => {
      if (!defs.has(label)) return all;
      let n = order.indexOf(label);
      if (n < 0) n = order.push(label) - 1;
      return `<sup>${n + 1}</sup>`;
    });
  return { defs, defLines, order, refer };
}

/** Who wrote how much, as a small table after the text. */
function addSummary(into: HTMLElement, text: string, deps: PdfDeps) {
  const { stats } = parse(text);
  const total = stats.human + stats.ai + stats.quote;
  if (!total) return;
  const box = into.createDiv("rk-export rk-summary");
  box.createEl("h2", { text: t("署名") });
  const table = box.createEl("table");
  const row = (name: string, n: number) => {
    const tr = table.createEl("tr");
    tr.createEl("td", { text: name });
    tr.createEl("td", { text: t("{n} 字", { n: n.toLocaleString() }) });
    tr.createEl("td", { text: `${Math.round((n / total) * 100)}%` });
  };
  row(t("原创"), stats.human);
  for (const [who, n] of Object.entries(stats.aiByAuthor).sort((a, b) => b[1] - a[1])) row(t("AI · {name}", { name: deps.nameOf?.(who) ?? who }), n);
  for (const [key, n] of Object.entries(stats.quoteByKey).sort((a, b) => b[1] - a[1])) row(t("引用 · {name}", { name: deps.nameOf?.(key) ?? (key || t("无出处")) }), n);
}

function withoutFrontmatter(text: string): string {
  const m = /^---[ \t]*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(text);
  return m ? text.slice(m[0].length) : text;
}

const RAINBOW: Array<[number, string]> = [
  [0, "#f0883a"],
  [0.22, "#ec5f55"],
  [0.42, "#dc3f77"],
  [0.62, "#bd57cc"],
  [0.82, "#8f6fe8"],
  [1, "#6f86f2"],
];

const rgb = (hex: string): [number, number, number] => {
  const h = hex.trim().replace("#", "");
  const f = h.length === 3 ? [...h].map((c) => c + c).join("") : h;
  return [parseInt(f.slice(0, 2), 16), parseInt(f.slice(2, 4), 16), parseInt(f.slice(4, 6), 16)];
};

function sample(stops: Array<[number, string]>, t: number): string {
  const x = Math.min(1, Math.max(0, t));
  let k = 0;
  while (k < stops.length - 2 && x > stops[k + 1][0]) k++;
  const [t0, c0] = stops[k];
  const [t1, c1] = stops[k + 1];
  const u = t1 === t0 ? 0 : (x - t0) / (t1 - t0);
  const a = rgb(c0);
  const b = rgb(c1);
  return "#" + [0, 1, 2].map((i) => Math.round(a[i] + (b[i] - a[i]) * u).toString(16).padStart(2, "0")).join("");
}

/**
 * A printed page cannot clip a gradient to text reliably, so give every
 * character of rainbow and gradient text the colour it would have: a rainbow
 * by where the character sits across the page, a gradient by how far along its
 * phrase it is. The colours end up as plain text colour, which stays text in the PDF.
 */
async function paintGradients(view: HTMLElement, progress?: (done: number, total: number) => void) {
  const doc = view.ownerDocument;
  const box = view.getBoundingClientRect();
  const left = box.left;
  const width = box.width || 1;
  const range = doc.createRange();
  const isSpace = (c: string) => c.trim() === "";
  const elements = Array.from(view.querySelectorAll<HTMLElement>(".rk-style-rainbow, .rk-style-gradient"));
  let handled = 0;
  for (const el of elements) {
    // Long notes take a while: let the app breathe and say how far along it is.
    if (handled++ % 20 === 0) {
      progress?.(handled - 1, elements.length);
      await sleep(0);
    }
    const rainbow = el.classList.contains("rk-style-rainbow");
    const css = doc.defaultView!.getComputedStyle(el);
    const c1 = css.getPropertyValue("--rk-c").trim() || "#8b5cf6";
    const c2 = css.getPropertyValue("--rk-c2").trim() || c1;
    const stops: Array<[number, string]> = rainbow
      ? RAINBOW
      : [
          [0, c1],
          [1, c2],
        ];

    const nodes: Text[] = [];
    const walker = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!n.parentElement?.closest(".rk-code-island")) nodes.push(n as Text);
    }
    const total = nodes.reduce((n, t) => n + t.data.length, 0) || 1;
    let seen = 0;
    // Measure first, change after: replacing nodes moves the layout under the ranges.
    const plans = nodes.map((node) => {
      const colors: Array<string | null> = [];
      for (let i = 0; i < node.data.length; i++) {
        let t: number;
        if (rainbow) {
          range.setStart(node, i);
          range.setEnd(node, i + 1);
          const r = range.getBoundingClientRect();
          t = (r.left + r.width / 2 - left) / width;
        } else {
          t = (seen + i) / Math.max(1, total - 1);
        }
        colors.push(isSpace(node.data[i]) ? null : sample(stops, t));
      }
      seen += node.data.length;
      return { node, colors };
    });
    for (const { node, colors } of plans) {
      const frag = createFragment();
      for (let i = 0; i < node.data.length; i++) {
        // One span per character: the colour changes with every one.
        const c = colors[i];
        if (c === null) frag.append(node.data[i]);
        else frag.createSpan({ text: node.data[i] }).style.setProperty("color", c, "important");
      }
      node.replaceWith(frag);
    }
    el.addClass("rk-painted");
  }
}

/**
 * Lay the note out in `win` exactly as wide as the printed page, so the
 * positions measured here are the printed ones. `preview` draws where the pages end.
 */
async function layoutPage(
  win: Window,
  app: App,
  file: TFile,
  text: string,
  o: PdfOptions,
  owner: Component,
  deps: PdfDeps,
  notice: Notice | null,
  /** Set for a preview: what the preview's export button does. */
  preview?: () => void,
) {
  await sleep(200);
  // The window copied the app's colour variables, which may be the dark theme's.
  win.document.body.setCssProps(colorVars(deps.colors(), false));
  const [pw, ph] = PAGES[o.pageSize];
  const margin = MARGINS[o.margin];
  const scale = Math.min(2, Math.max(0.1, o.scale / 100));
  const [pageW, pageH] = o.landscape ? [ph, pw] : [pw, ph];
  const contentPx = Math.floor(((pageW - 2 * margin) * 96) / scale);
  const pagePx = Math.floor(((pageH - 2 * margin) * 96) / scale);
  // The layout is in styles.css, which the window copied; it takes the sizes from here.
  win.document.body.addClass("rk-print-window");
  win.document.body.toggleClass("rk-print-preview", !!preview);
  win.document.body.setCssProps({
    "--rk-print-width": `${contentPx}px`,
    "--rk-print-page": `${pagePx}px`,
    "--rk-print-margin": `${Math.round((margin * 96) / scale)}px`,
  });
  const print = win.document.body.createDiv("print");
  const view = print.createDiv({ cls: ["markdown-preview-view", "markdown-rendered"] });
  // The window copied the body's Hands classes and variables, but font faces belong to a document.
  deps.hands?.noteLang(view, file.path);
  await deps.hands?.prepare(win.document);
  await renderNote(app, file, text, o, view, owner, deps);
  await sleep(400);
  if (o.content === "color") await paintGradients(view, (done, all) => notice?.setMessage(t("正在为彩虹字着色… {done} / {all}", { done, all })));
  if (preview) addPreviewBar(win, file.basename, Math.max(1, Math.ceil(print.scrollHeight / (pagePx + 2 * Math.round((margin * 96) / scale)))), preview);
  return { view, margin, scale, contentPx };
}

/** Ask for a place to save the file, render, and print. */
export async function exportPdf(app: App, file: TFile, text: string, o: PdfOptions, deps: PdfDeps, css: string) {
  if (!Platform.isDesktopApp) {
    await exportHtml(app, file, text, o, deps, css);
    return;
  }
  const mainElectron = electronOf(window);
  if (!mainElectron?.remote) {
    new Notice(t("当前版本的 Obsidian 不允许插件调用保存对话框，无法导出"));
    return;
  }
  const picked = await mainElectron.remote.dialog.showSaveDialog({
    defaultPath: file.basename + ".pdf",
    filters: [
      { name: "PDF Files", extensions: ["pdf"] },
      { name: "All Files", extensions: ["*"] },
    ],
    properties: ["showOverwriteConfirmation"],
  });
  if (picked.canceled || !picked.filePath) return;

  const win = openPrintWindow(app, file.basename);
  if (!win) {
    new Notice(t("无法打开用于打印的隐藏窗口"));
    return;
  }
  const notice = new Notice(t("正在准备 PDF…"), 0);
  const owner = new Component();
  owner.load();
  try {
    const { margin, scale } = await layoutPage(win, app, file, text, o, owner, deps, notice);

    const electron = electronOf(win);
    if (!electron) throw new Error("no electron in the print window");
    const options: Record<string, unknown> = {
      includeName: o.includeName,
      pageSize: o.pageSize,
      landscape: o.landscape,
      scaleFactor: o.scale,
      scale,
      printBackground: true,
      margins: { top: margin, left: margin, bottom: margin, right: margin },
      ...(o.pageNumbers
        ? {
            displayHeaderFooter: true,
            headerTemplate: "<span></span>",
            footerTemplate:
              '<div style="width:100%;text-align:center;font-size:9px;color:#888;"><span class="pageNumber"></span> / <span class="totalPages"></span></div>',
          }
        : {}),
      open: true,
      filepath: picked.filePath,
    };
    await new Promise<void>((done) => {
      electron.ipcRenderer.once("print-to-pdf", () => done());
      electron.ipcRenderer.send("print-to-pdf", options);
    });
    new Notice(t("PDF 已保存：{path}", { path: picked.filePath }));
  } catch (e) {
    console.error(e);
    new Notice(t("导出 PDF 失败，详见开发者工具控制台"));
  } finally {
    notice.hide();
    owner.unload();
    win.close();
  }
}

/** The preview window has no frame of its own to close it by: a bar to drag it by, and a close button. */
function addPreviewBar(win: Window, name: string, pages: number, onExport: () => void) {
  const bar = win.document.body.createDiv("rk-bar");
  bar.createSpan({ cls: "rk-title", text: t("{name} · 预览 · 约 {pages} 页（红线标出每页结束的位置）", { name, pages }) });
  bar.createEl("button", { cls: "rk-primary", text: t("导出") }).addEventListener("click", () => {
    win.close();
    onExport();
  });
  bar.createEl("button", { text: t("关闭（Esc）") }).addEventListener("click", () => win.close());
  win.addEventListener("keydown", (e) => {
    if (e.key === "Escape") win.close();
  });
}

/** Show the pages in a window of their own, the red lines where one ends, before saving anything. */
export async function previewPdf(app: App, file: TFile, text: string, o: PdfOptions, deps: PdfDeps, onExport: () => void) {
  if (!Platform.isDesktopApp) {
    new Notice(t("预览仅支持桌面端"));
    return;
  }
  const [pw, ph] = PAGES[o.pageSize];
  const pageW = (o.landscape ? ph : pw) * 96;
  const win = openPrintWindow(app, t("{name}（预览）", { name: file.basename }), true, Math.round(Math.min(1400, Math.max(500, pageW + 60))));
  if (!win) {
    new Notice(t("无法打开预览窗口"));
    return;
  }
  const notice = new Notice(t("正在准备预览…"), 0);
  const owner = new Component();
  owner.load();
  win.addEventListener("pagehide", () => owner.unload());
  try {
    await layoutPage(win, app, file, text, o, owner, deps, notice, onExport);
  } catch (e) {
    console.error(e);
    new Notice(t("预览失败，详见开发者工具控制台"));
    win.close();
  } finally {
    notice.hide();
  }
}

/** Escape any case-insensitive `</style` sequence so embedded CSS cannot terminate a `<style>` element. */
export function escapeStyleContent(css: string): string {
  return css.replace(/<\/(style)/gi, "\\3c /$1");
}

/** Resolve HTML root `lang` attribute and base body font stack for exported HTML. */
export function htmlDocumentMeta(noteLang: string | null | undefined, uiLang: string): { htmlLang: string; bodyFont: string } {
  const raw = (noteLang?.trim() || uiLang || "en").replace(/[^A-Za-z0-9-]/g, "");
  const htmlLang = raw || "en";
  const bodyFont = htmlLang.toLowerCase().startsWith("zh")
    ? 'system-ui, "PingFang SC", "Microsoft YaHei", sans-serif'
    : "system-ui, sans-serif";
  return { htmlLang, bodyFont };
}

/**
 * Where there is no way to print to a file (phones), write a page that opens in
 * any browser, which can print or save it as a PDF from there.
 */
async function exportHtml(app: App, file: TFile, text: string, o: PdfOptions, deps: PdfDeps, css: string) {
  const notice = new Notice(t("正在准备 HTML…"), 0);
  const owner = new Component();
  owner.load();
  const holder = activeDocument.body.createDiv("markdown-preview-view markdown-rendered rk-offscreen");
  try {
    await renderNote(app, file, text, o, holder, owner, deps);
    await sleep(300);
    const colors = colorCss(deps.colors());
    const hands = deps.hands?.page() ?? { cls: "", css: "" };
    deps.hands?.noteLang(holder, file.path);
    const holderLang = holder.getAttribute("lang");
    const lang = hands.cls ? holderLang : null;
    const { htmlLang, bodyFont } = htmlDocumentMeta(holderLang, language());
    // The language group's variables as the app chose them, not as the page's rules would match the tag.
    const langVars: string[] = [];
    for (let i = 0; lang && i < holder.style.length; i++) {
      const k = holder.style.item(i);
      if (k.startsWith("--rk-lang-")) langVars.push(`${k}: ${holder.style.getPropertyValue(k)}`);
    }
    const langStyle = langVars.join("; ").replaceAll("&", "&amp;").replaceAll('"', "&quot;");
    const title = file.basename.replace(/[<&]/g, "");
    const page = [
      "<!doctype html>",
      `<html lang="${htmlLang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">`,
      `<title>${title}</title>`,
      "<style>",
      `body { font: 16px/1.7 ${bodyFont}; max-width: 760px; margin: 2em auto; padding: 0 1em; color: #222; background: #fff; }`,
      "pre { background: #f5f5f5; padding: .6em .8em; overflow-x: auto; border-radius: 4px; }",
      "blockquote { border-left: 3px solid #bbb; margin-left: 0; padding-left: 1em; color: #555; }",
      "table { border-collapse: collapse; } td, th { border: 1px solid #ccc; padding: .2em .6em; }",
      "img { max-width: 100%; }",
      escapeStyleContent(colors),
      escapeStyleContent(css),
      escapeStyleContent(hands.css),
      "/* Fixed backgrounds do not print: a rainbow runs across its own phrase. */",
      ".rk-style-rainbow { background-attachment: scroll !important; background-size: 100% 100% !important; background-position: 0 0 !important; }",
      "</style></head>",
      `<body class="theme-light${hands.cls ? " " + hands.cls : ""}"><div class="markdown-rendered${lang ? ` rk-lang" lang="${lang}` : ""}"${langStyle ? ` style="${langStyle}"` : ""}>${holder.innerHTML}</div></body></html>`,
    ].join("\n");
    const dir = file.parent && file.parent.path !== "/" ? file.parent.path + "/" : "";
    let path = normalizePath(`${dir}${file.basename}.html`);
    for (let n = 2; app.vault.getAbstractFileByPath(path); n++) path = normalizePath(`${dir}${file.basename} ${n}.html`);
    await app.vault.create(path, page);
    new Notice(t("当前设备无法直接生成 PDF，已保存为网页：{path}。请用浏览器打开，选择「打印 → 存为 PDF」", { path }), 10000);
  } catch (e) {
    console.error(e);
    new Notice(t("导出 HTML 失败，请重试或检查库存储权限与空间。"));
  } finally {
    notice.hide();
    holder.remove();
    owner.unload();
  }
}
