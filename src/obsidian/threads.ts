// Threads in the editor: writing a message (留言给…, 回复这串) and accepting or
// rejecting suggestions. Where text goes is decided in core (compose.ts,
// threads.ts); here it becomes one edit, undone in one step.

import { Modal, Notice, Setting, type App } from "obsidian";
import type { EditorView } from "@codemirror/view";
import { composeMessage, replyInThread, replyModes, resolveEdits, suggestionAt, suggestionsOf, threadAt, type ComposeError, type MessageInsert, type ReplyMode, type Unrecorded } from "../core";
import { parseField } from "../cm6/editor";
import { t } from "../i18n";

/** A one-line box with a send button. Enter sends, except while an input method is composing. */
export class MessageModal extends Modal {
  private value = "";

  constructor(
    app: App,
    private title: string,
    private onSend: (text: string) => void,
  ) {
    super(app);
  }

  override onOpen() {
    this.setTitle(this.title);
    this.modalEl.addClass("rk-message-modal");
    const send = () => {
      if (!this.value.trim()) return;
      this.close();
      this.onSend(this.value);
    };
    new Setting(this.contentEl)
      .setClass("rk-message-row")
      .addText((text) => {
        text.setPlaceholder(t("输入留言")).onChange((v) => (this.value = v));
        text.inputEl.addEventListener("keydown", (e) => {
          if (e.key === "Enter" && !e.isComposing) {
            e.preventDefault();
            send();
          }
        });
        window.setTimeout(() => text.inputEl.focus(), 0);
      })
      .addButton((b) => b.setButtonText(t("发送")).setCta().onClick(send));
  }

  override onClose() {
    this.contentEl.empty();
  }
}

function composeErrorText(e: ComposeError): string {
  switch (e) {
    case "empty":
      return t("留言是空的");
    case "closer":
      return t("留言里不能有 <<}，它会让留言提前结束");
    case "multiline":
      return t("选区跨了行；留言和它标出的字须在同一行");
    case "inside":
      return t("这里不能留言：选区或光标在代码、链接、公式、留言或建议里，或不在正文行");
  }
}

function insert(view: EditorView, m: MessageInsert | ComposeError | null) {
  if (m === null) return;
  if (typeof m === "string") {
    new Notice(composeErrorText(m));
    return;
  }
  view.dispatch({ changes: m, selection: { anchor: m.cursor }, userEvent: "input.rakkan.thread", scrollIntoView: true });
  view.focus();
}

/**
 * 留言给 `key` (an agent), or a note to oneself without a key: asks for the words, then writes them on the
 * selection or after the cursor's sentence, as it is when they are sent.
 */
export function composeTo(app: App, view: EditorView, key: string | null, name: string) {
  const title = key ? t("留言给 {name}", { name }) : t("给自己备注");
  new MessageModal(app, title, (text) => {
    const sel = view.state.selection.main;
    insert(view, composeMessage(view.state.field(parseField), sel.from, sel.to, key, text));
  }).open();
}

/** Whether the cursor is in a thread. */
export function inThread(view: EditorView): boolean {
  return !!threadAt(view.state.field(parseField), view.state.selection.main.head);
}

/** The ways to reply in the thread at the cursor: reply and close when it is open, reopen and add when closed. */
export function modesHere(view: EditorView): ReplyMode[] {
  return replyModes(view.state.field(parseField), view.state.selection.main.head);
}

/** The name of a way to reply, as the menu, the command and the box's title say it. */
export function replyModeLabel(mode: ReplyMode): string {
  switch (mode) {
    case "reply":
      return t("回复这串");
    case "close":
      return t("回复并结束");
    case "reopen":
      return t("重新打开并回复");
    case "add":
      return t("补充一句");
  }
}

/** A message without a prefix in the thread the cursor is in, as `mode` says (compose.ts). */
export function replyHere(app: App, view: EditorView, mode: ReplyMode) {
  if (!modesHere(view).includes(mode)) {
    new Notice(inThread(view) ? t("这串留言的状态已经变了") : t("光标不在留言串里"));
    return;
  }
  new MessageModal(app, replyModeLabel(mode), (text) => {
    const r = view.state.field(parseField);
    const m = replyInThread(r, view.state.selection.main.head, text, mode);
    if (m === null) new Notice(t("光标不在留言串里"));
    else if (m === "state") new Notice(t("这串留言的状态已经变了"));
    else insert(view, m);
  }).open();
}

/** Whether the cursor is in a suggestion. */
export function inSuggestion(view: EditorView): boolean {
  return !!suggestionAt(view.state.field(parseField), view.state.selection.main.head);
}

function reportUnrecorded(list: Unrecorded[]) {
  const closer = list.filter((u) => u.reason === "closer").length;
  const lineBreak = list.length - closer;
  if (closer) new Notice(t("{n} 条修改记录未写入：其中的字含有 <<}，写进留言会让它提前结束", { n: closer }));
  if (lineBreak) new Notice(t("{n} 条修改记录未写入：其中的字含有换行", { n: lineBreak }));
}

/**
 * Accept or reject the suggestion at the cursor, or all suggestions in the note: one edit, undone in one
 * step. With `history`, each leaves a record at the end of its thread (保留修改记录).
 */
export function resolveInNote(view: EditorView, accept: boolean, scope: "here" | "all", history: boolean) {
  const r = view.state.field(parseField);
  let which: ((s: { from: number; to: number }) => boolean) | undefined;
  if (scope === "here") {
    const at = suggestionAt(r, view.state.selection.main.head);
    if (!at) {
      new Notice(t("光标不在建议里"));
      return;
    }
    which = (s) => s.from === at.from && s.to === at.to;
  }
  const { edits, unrecorded } = resolveEdits(r, accept, { which, history });
  if (!edits.length) {
    new Notice(t("本篇没有建议"));
    return;
  }
  view.dispatch({ changes: edits.map((e) => ({ from: e.from, to: e.to, insert: e.insert })), userEvent: "input.rakkan.thread", scrollIntoView: true });
  if (scope === "all") new Notice(t("已接受 {n} 条建议", { n: suggestionsOf(r).length }));
  reportUnrecorded(unrecorded);
}
