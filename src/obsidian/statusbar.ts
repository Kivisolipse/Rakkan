import { App, MarkdownView, Modal, Notice } from "obsidian";
import type { EditorView } from "@codemirror/view";
import { escapeMathDelimiters, parse, type Author, type Diagnostic, type ParseResult } from "../core";
import { t } from "../i18n";

const pct = (n: number, total: number) => `${Math.round((n / total) * 100)}%`;

export function statusText(r: ParseResult, authors: Record<string, Author> = {}): { text: string; title: string } {
  const nameOf = (key: string) => (authors[key]?.name ?? (key ? "@" + key : ""));
  const { human, ai, quote, aiByAuthor, quoteByKey } = r.stats;
  const total = human + ai + quote;
  if (!total) return { text: "", title: "" };
  const parts = [t("原创 {x}", { x: pct(human, total) }), t("AI {x}", { x: pct(ai, total) })];
  if (quote) parts.push(t("引用 {x}", { x: pct(quote, total) }));
  if (r.diagnostics.length) parts.push(`⚠ ${r.diagnostics.length}`);
  const lines = [t("原创 {n} 字", { n: human })];
  for (const [who, n] of Object.entries(aiByAuthor).sort((a, b) => b[1] - a[1]))
    lines.push(t("{name} {n} 字", { name: who.startsWith("@") ? nameOf(who.slice(1)) : who, n }));
  for (const [key, n] of Object.entries(quoteByKey).sort((a, b) => b[1] - a[1]))
    lines.push(t("引用 {name} {n} 字", { name: nameOf(key), n }));
  if (r.diagnostics.length) lines.push(t("{n} 处提醒（点击查看）", { n: r.diagnostics.length }));
  return { text: parts.join(" · "), title: lines.join("\n") };
}

export class DiagnosticsModal extends Modal {
  constructor(
    app: App,
    private result: ParseResult | null,
    private authors: Record<string, Author>,
    private view: MarkdownView | null,
    private reparse?: () => ParseResult | null,
  ) {
    super(app);
  }

  override onOpen() {
    this.modalEl.addClass("rk-diag-modal");
    this.setTitle(t("署名概览与提醒"));
    this.render();
  }

  private async ensureSourceMode(): Promise<MarkdownView | null> {
    const view = this.view;
    if (!view) {
      new Notice(t("当前没有打开的 Markdown 笔记"));
      return null;
    }
    if (view.getMode() !== "source") {
      const state = view.leaf.getViewState();
      await view.leaf.setViewState({
        ...state,
        state: { ...(state.state ?? {}), mode: "source" },
      });
    }
    return view;
  }

  private render() {
    const { contentEl } = this;
    contentEl.empty();
    const r = this.result;

    // ── Authorship breakdown ─────────────────────────────────────────
    const breakdown = contentEl.createDiv({ cls: "rk-breakdown" });
    breakdown.createEl("h3", { text: t("署名统计") });
    if (r) {
      const { human, ai, quote, aiByAuthor, quoteByKey } = r.stats;
      const total = human + ai + quote;
      if (total > 0) {
        const bar = breakdown.createDiv({ cls: "rk-breakdown-bar", attr: { role: "img", "aria-label": statusText(r, this.authors).text } });
        const addSeg = (cls: string, count: number) => {
          if (!count) return;
          const seg = bar.createDiv({ cls: `rk-breakdown-seg ${cls}` });
          seg.setCssProps({ "--rk-seg-pct": `${(count / total) * 100}%` });
        };
        addSeg("rk-breakdown-seg-human", human);
        addSeg("rk-breakdown-seg-ai", ai);
        addSeg("rk-breakdown-seg-quote", quote);

        const list = breakdown.createDiv({ cls: "rk-breakdown-list" });
        const nameOf = (key: string) => (this.authors[key]?.name ?? (key ? `@${key}` : t("无出处")));
        const addRow = (dotCls: string, label: string, count: number) => {
          const row = list.createDiv({ cls: "rk-breakdown-row" });
          row.createSpan({ cls: `rk-breakdown-dot ${dotCls}` });
          row.createSpan({ cls: "rk-breakdown-name", text: label });
          row.createSpan({ cls: "rk-breakdown-count", text: t("{n} 字", { n: count.toLocaleString() }) });
          row.createSpan({ cls: "rk-breakdown-pct", text: pct(count, total) });
        };
        addRow("rk-breakdown-seg-human", t("原创"), human);
        for (const [who, n] of Object.entries(aiByAuthor).sort((a, b) => b[1] - a[1])) {
          const label = who.startsWith("@") ? nameOf(who.slice(1)) : who;
          addRow("rk-breakdown-seg-ai", t("AI · {name}", { name: label }), n);
        }
        for (const [key, n] of Object.entries(quoteByKey).sort((a, b) => b[1] - a[1])) {
          addRow("rk-breakdown-seg-quote", t("引用 · {name}", { name: nameOf(key) }), n);
        }
      } else {
        breakdown.createEl("p", { cls: "rk-diag-muted", text: t("当前笔记暂无正文内容。") });
      }
    } else {
      breakdown.createEl("p", { cls: "rk-diag-muted", text: t("当前没有打开的 Markdown 笔记。") });
    }

    // ── Diagnostics / warnings ───────────────────────────────────────
    const items: Diagnostic[] = r?.diagnostics ?? [];
    const diagSection = contentEl.createDiv({ cls: "rk-diag-section" });
    diagSection.createEl("h3", { text: t("落款提醒") });
    if (!items.length) {
      diagSection.createEl("p", { cls: "rk-diag-clean", text: t("没有提醒。") });
      return;
    }
    const list = diagSection.createEl("ul", { cls: "rk-diagnostics" });
    for (const d of items) {
      const li = list.createEl("li");
      const textWrap = li.createSpan({ cls: "rk-diag-text" });
      const link = textWrap.createEl("a", { text: t("第 {n} 行", { n: d.line + 1 }), href: "#" });
      textWrap.appendText(t("：") + t(d.message));
      link.addEventListener("click", (e) => {
        e.preventDefault();
        void this.ensureSourceMode().then((view) => {
          const editor = view?.editor;
          if (!editor) return;
          editor.setCursor({ line: d.line, ch: 0 });
          editor.scrollIntoView({ from: { line: d.line, ch: 0 }, to: { line: d.line, ch: 0 } }, true);
          this.close();
        });
      });
      if (d.code === "mixed-quote") {
        const go = li.createEl("button", { text: t("澄清引文"), cls: "rk-fix", attr: { type: "button" } });
        go.addEventListener("click", () => {
          void this.ensureSourceMode().then((view) => {
            const cm = (view?.editor as unknown as { cm?: EditorView } | undefined)?.cm;
            if (!cm) return;
            cm.dispatch({ selection: { anchor: d.from + 1 }, scrollIntoView: true });
            this.close();
            (this.app as unknown as { commands?: { executeCommandById?(id: string): boolean } }).commands?.executeCommandById?.("rakkan:clarify-quote");
          });
        });
      }
      if (d.code === "math-swallow") {
        const fix = li.createEl("button", { text: t("改成 \\$"), cls: "rk-fix", attr: { type: "button" } });
        fix.addEventListener("click", () => {
          void this.ensureSourceMode().then((view) => {
            const cm = (view?.editor as unknown as { cm?: EditorView } | undefined)?.cm;
            if (!cm) return;
            const changes = escapeMathDelimiters(cm.state.doc.toString(), d);
            if (changes.length) cm.dispatch({ changes, userEvent: "input.rakkan" });
            this.result = this.reparse?.() ?? parse(cm.state.doc.toString());
            this.render();
          });
        });
      }
    }
  }

  override onClose() {
    this.contentEl.empty();
  }
}
