// Hands in the app: the body classes and variables, the font faces, and the
// note's language on the containers that show it (the editor's content element,
// each section of a reading view). Removes all of it when unloaded.

import { Component, debounce, getLanguage, MarkdownView, normalizePath, type App, type MarkdownPostProcessorContext, type TAbstractFile } from "obsidian";
import type { Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { allGroupKeys, appNoteLang, DEFAULT_HANDS, frontmatterLang, frontmatterOf, frontmatterValue, handsBodyVars, handsCss, handsLangVars, normalizeLang, type HandsSettings } from "../cm6/hands";
import { HandsFonts } from "./fonts";
import { appDocuments } from "./windows";

const LANG_KEYS = allGroupKeys("lang");
/** How many sections a note may collect before those no longer rendered are forgotten. */
const PRUNE_EVERY = 256;

export class HandsView extends Component {
  private h: HandsSettings = DEFAULT_HANDS;
  private fonts: HandsFonts;
  private bodyKeys: string[] = [];
  /** The language of each editor document seen; rebuilt when the settings change. */
  private docLang = new WeakMap<Text, string | null>();
  private attrs = new Map<string, Record<string, string> | null>();
  /**
   * The rendered sections of each note, to give them a new language when its
   * frontmatter changes: a reading view redraws only the sections whose text
   * changed, and takes those out of view out of the document.
   */
  private sections = new Map<string, Set<WeakRef<HTMLElement>>>();
  private syncFontsSoon = debounce(() => void this.syncFonts(), 500, true);
  /** The language of a note that names none: the app's. */
  readonly appLang = appNoteLang(getLanguage());
  /** Windows that show Hands while it is off (the what's-new window). */
  private previews = 0;

  constructor(private app: App) {
    super();
    this.fonts = new HandsFonts(app);
  }

  /** The settings the fonts and the body variables follow: Hands on while a window previews it. Notes follow the settings. */
  private get shown(): HandsSettings {
    return this.previews > 0 && !this.h.enabled ? { ...this.h, enabled: true } : this.h;
  }

  /** While a window shows Hands, load its fonts and variables though Hands is off; notes stay as they are. */
  preview(on: boolean) {
    this.previews = Math.max(0, this.previews + (on ? 1 : -1));
    this.applyBody();
    void this.syncFonts();
  }

  override onload() {
    // The body text guard depends on the appearance settings, which raise css-change.
    this.registerEvent(this.app.workspace.on("css-change", () => this.applyBody()));
    this.registerEvent(this.app.workspace.on("window-open", (win) => {
      this.applyBody();
      void this.fonts.sync(this.shown, win.doc);
    }));
    this.registerEvent(this.app.workspace.on("window-close", (win) => this.fonts.drop(win.doc)));
    this.registerEvent(this.app.metadataCache.on("changed", (file, _data, cache) => this.relang(file.path, cache.frontmatter)));
    // A font file may arrive, change or go after the settings name it (Obsidian Sync, another app).
    const fontFile = (path: string) => this.shown.enabled && this.h.vaultFonts.some((f) => normalizePath(f.path) === path);
    const onFile = (file: TAbstractFile, old?: string) => {
      if (fontFile(file.path) || (old && fontFile(old))) this.syncFontsSoon();
    };
    this.registerEvent(this.app.vault.on("create", (file) => onFile(file)));
    this.registerEvent(this.app.vault.on("modify", (file) => onFile(file)));
    this.registerEvent(this.app.vault.on("delete", (file) => onFile(file)));
    this.registerEvent(this.app.vault.on("rename", (file, old) => {
      onFile(file, old);
      const refs = this.sections.get(old);
      if (!refs) return;
      this.sections.delete(old);
      this.sections.set(file.path, refs);
    }));
  }

  override onunload() {
    for (const doc of appDocuments(this.app)) {
      doc.body.removeClass("rk-hands", "rk-hands-text");
      doc.body.setCssProps(Object.fromEntries(this.bodyKeys.map((k) => [k, ""])));
      doc.querySelectorAll<HTMLElement>(".rk-lang").forEach((el) => this.clearLang(el));
    }
    this.bodyKeys = [];
    this.sections.clear();
    this.syncFontsSoon.cancel();
    this.fonts.clear();
  }

  /**
   * Take new settings: the body, the fonts, and the language variables of what
   * is on screen. Notes are not redrawn, so a section that had no language
   * (Hands was off, or the language field changed) gets one only when the caller
   * redraws.
   */
  set(h: HandsSettings) {
    this.h = h;
    this.docLang = new WeakMap();
    this.attrs.clear();
    this.applyBody();
    void this.syncFonts();
    for (const doc of this.documents()) {
      doc.querySelectorAll<HTMLElement>(".rk-lang:not(.cm-content)").forEach((el) => this.setLang(el, el.getAttribute("lang")));
    }
    // Editors ask for their attributes again on any update.
    this.app.workspace.iterateAllLeaves((leaf) => {
      if (leaf.view instanceof MarkdownView) (leaf.view.editor as unknown as { cm?: EditorView }).cm?.dispatch({});
    });
  }

  /** The app's windows and any other window that holds faces (the PDF export's, the settings window). */
  private documents(): Document[] {
    return [...new Set([...appDocuments(this.app), ...this.fonts.documents()])];
  }

  /** Load the faces the settings call for into every window; resolves once they have loaded. */
  async syncFonts(): Promise<void> {
    const h = this.shown;
    await Promise.all(this.documents().map((doc) => this.fonts.sync(h, doc)));
  }

  private applyBody() {
    const h = this.h;
    const vars = handsBodyVars(this.shown);
    const stale = this.bodyKeys.filter((k) => !(k in vars));
    // A text font chosen in Appearance stays.
    const text = h.enabled && h.bodyText && !textFontSet(this.app);
    for (const doc of appDocuments(this.app)) {
      doc.body.toggleClass("rk-hands", h.enabled);
      doc.body.toggleClass("rk-hands-text", text);
      doc.body.setCssProps({ ...vars, ...Object.fromEntries(stale.map((k) => [k, ""])) });
    }
    this.bodyKeys = Object.keys(vars);
  }

  /** What a container for a note in `lang` gets, as attributes. */
  private attrsFor(given: string | null): Record<string, string> | null {
    const lang = given ?? this.appLang;
    const key = lang ?? "";
    if (this.attrs.has(key)) return this.attrs.get(key) ?? null;
    const l = handsLangVars(this.h, lang);
    const out = l
      ? {
          lang: l.lang,
          class: "rk-lang",
          ...(Object.keys(l.vars).length ? { style: Object.entries(l.vars).map(([k, v]) => `${k}: ${v}`).join("; ") } : {}),
        }
      : null;
    this.attrs.set(key, out);
    return out;
  }

  /** For `EditorView.contentAttributes`: asked on every editor update, so it reads the frontmatter once per document. */
  editorAttrs = (view: EditorView): Record<string, string> | null => {
    if (!this.h.enabled) return null;
    const doc = view.state.doc;
    let lang = this.docLang.get(doc);
    if (lang === undefined) {
      lang = normalizeLang(frontmatterValue(frontmatterOf(doc.iterLines()), this.h.langKey));
      this.docLang.set(doc, lang);
    }
    return this.attrsFor(lang);
  };

  /** Give a rendered section the language of its note (an embed or a hover preview, its own note's). */
  section(el: HTMLElement, ctx: MarkdownPostProcessorContext) {
    if (!this.h.enabled) return;
    const fm: unknown = ctx.frontmatter ?? this.app.metadataCache.getCache(ctx.sourcePath)?.frontmatter;
    this.setLang(el, frontmatterLang(fm, this.h.langKey));
    let refs = this.sections.get(ctx.sourcePath);
    if (!refs) this.sections.set(ctx.sourcePath, (refs = new Set()));
    refs.add(new WeakRef(el));
    if (refs.size % PRUNE_EVERY === 0) for (const r of refs) if (!r.deref()) refs.delete(r);
  }

  /** The frontmatter of the note at `path` changed: give its rendered sections the language it now gives. */
  private relang(path: string, fm: unknown) {
    const refs = this.sections.get(path);
    if (!refs || !this.h.enabled) return;
    const lang = frontmatterLang(fm, this.h.langKey);
    for (const r of refs) {
      const el = r.deref();
      if (!el) refs.delete(r);
      else if (el.getAttribute("lang") !== (lang ?? this.appLang)) this.setLang(el, lang);
    }
    if (!refs.size) this.sections.delete(path);
  }

  /** Set or clear the language on any element: a section, the PDF export's page. */
  setLang(el: HTMLElement, lang: string | null) {
    const a = this.attrsFor(lang);
    if (!a) return this.clearLang(el);
    el.setAttr("lang", a.lang);
    el.addClass("rk-lang");
    const vars = handsLangVars(this.h, a.lang)?.vars ?? {};
    el.setCssProps({ ...Object.fromEntries(LANG_KEYS.map((k) => [k, ""])), ...vars });
  }

  private clearLang(el: HTMLElement) {
    el.removeAttribute("lang");
    el.removeClass("rk-lang");
    el.setCssProps(Object.fromEntries(LANG_KEYS.map((k) => [k, ""])));
  }

  /** Load the faces into another document (the PDF export's window); resolves once they have loaded. */
  prepare(doc: Document): Promise<void> {
    return this.fonts.sync(this.h, doc);
  }

  /** The language of the note at `path`, from the metadata cache. */
  langOf(path: string): string | null {
    return this.h.enabled ? frontmatterLang(this.app.metadataCache.getCache(path)?.frontmatter, this.h.langKey) : null;
  }

  /** Give an element (the PDF export's page) the language of the note at `path`. */
  noteLang(el: HTMLElement, path: string) {
    this.setLang(el, this.langOf(path));
  }

  /** For a page outside the app (the saved web page): the body classes as they are now, and the settings as CSS. */
  page(): { cls: string; css: string } {
    if (!this.h.enabled) return { cls: "", css: "" };
    return { cls: this.app.workspace.containerEl.doc.body.hasClass("rk-hands-text") ? "rk-hands rk-hands-text" : "rk-hands", css: handsCss(this.h, { langGroups: true }) };
  }
}

/** Whether a text font is chosen in Settings → Appearance; `"??"` is Obsidian's placeholder for none. */
export function textFontSet(app: App): boolean {
  const main = app.workspace.containerEl;
  const font = main.win.getComputedStyle(main.doc.body).getPropertyValue("--font-text-override").trim().replace(/^["']|["']$/g, "");
  return !!font && font !== "??";
}
