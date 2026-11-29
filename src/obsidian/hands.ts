// Hands in the app: the body classes and variables, the font faces, and the
// note's language on the containers that show it (the editor's content element,
// each section of a reading view). Removes all of it when unloaded.

import { Component, MarkdownView, type App, type MarkdownPostProcessorContext } from "obsidian";
import type { Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { allGroupKeys, DEFAULT_HANDS, frontmatterLang, frontmatterValue, handsBodyVars, handsCss, handsLangVars, normalizeLang, type HandsSettings } from "../cm6/hands";
import { HandsFonts } from "./fonts";

/** How much of a note is read for its frontmatter while typing. */
const HEAD = 4096;
const LANG_KEYS = allGroupKeys("lang");

export class HandsView extends Component {
  private h: HandsSettings = DEFAULT_HANDS;
  private fonts: HandsFonts;
  private bodyKeys: string[] = [];
  /** The language of each editor document seen; rebuilt when the settings change. */
  private docLang = new WeakMap<Text, string | null>();
  private attrs = new Map<string, Record<string, string> | null>();

  constructor(private app: App) {
    super();
    this.fonts = new HandsFonts(app);
  }

  override onload() {
    // The body text guard depends on the appearance settings, which raise css-change.
    this.registerEvent(this.app.workspace.on("css-change", () => this.applyBody()));
    this.registerEvent(this.app.workspace.on("window-open", (win) => {
      this.applyBody();
      void this.fonts.sync(this.h, win.doc);
    }));
    this.registerEvent(this.app.workspace.on("window-close", (win) => this.fonts.drop(win.doc)));
  }

  override onunload() {
    for (const doc of this.docs()) {
      doc.body.removeClass("rk-hands", "rk-hands-text");
      doc.body.setCssProps(Object.fromEntries(this.bodyKeys.map((k) => [k, ""])));
      doc.querySelectorAll<HTMLElement>(".rk-lang").forEach((el) => this.clearLang(el));
    }
    this.bodyKeys = [];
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
    for (const doc of new Set([...this.docs(), ...this.fonts.documents()])) {
      void this.fonts.sync(h, doc);
      doc.querySelectorAll<HTMLElement>(".rk-lang:not(.cm-content)").forEach((el) => this.setLang(el, el.getAttribute("lang")));
    }
    // Editors ask for their attributes again on any update.
    this.app.workspace.iterateAllLeaves((leaf) => {
      if (leaf.view instanceof MarkdownView) (leaf.view.editor as unknown as { cm?: EditorView }).cm?.dispatch({});
    });
  }

  /** The documents of the main window and every popout. */
  private docs(): Document[] {
    const out = new Set<Document>([this.app.workspace.containerEl.doc]);
    this.app.workspace.iterateAllLeaves((leaf) => out.add(leaf.view.containerEl.doc));
    return [...out];
  }

  private applyBody() {
    const h = this.h;
    const vars = handsBodyVars(h);
    const stale = this.bodyKeys.filter((k) => !(k in vars));
    // A text font chosen in Appearance stays; `"??"` is Obsidian's placeholder for none.
    const main = this.app.workspace.containerEl;
    const override = main.win.getComputedStyle(main.doc.body).getPropertyValue("--font-text-override").trim().replace(/^["']|["']$/g, "");
    const text = h.enabled && h.bodyText && (!override || override === "??");
    for (const doc of this.docs()) {
      doc.body.toggleClass("rk-hands", h.enabled);
      doc.body.toggleClass("rk-hands-text", text);
      doc.body.setCssProps({ ...vars, ...Object.fromEntries(stale.map((k) => [k, ""])) });
    }
    this.bodyKeys = Object.keys(vars);
  }

  /** What a container for a note in `lang` gets, as attributes. */
  private attrsFor(lang: string | null): Record<string, string> | null {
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
      lang = normalizeLang(frontmatterValue(doc.sliceString(0, Math.min(doc.length, HEAD)), this.h.langKey));
      this.docLang.set(doc, lang);
    }
    return this.attrsFor(lang);
  };

  /** Give a rendered section the language of its note (an embed or a hover preview, its own note's). */
  section(el: HTMLElement, ctx: MarkdownPostProcessorContext) {
    if (!this.h.enabled) return;
    const fm: unknown = ctx.frontmatter ?? this.app.metadataCache.getCache(ctx.sourcePath)?.frontmatter;
    this.setLang(el, frontmatterLang(fm, this.h.langKey));
  }

  /** Set or clear the language on any element: a section, the PDF export's page. */
  setLang(el: HTMLElement, lang: string | null) {
    const a = this.attrsFor(lang);
    if (!a) return this.clearLang(el);
    el.setAttr("lang", a.lang);
    el.addClass("rk-lang");
    const vars = handsLangVars(this.h, lang)?.vars ?? {};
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
