// Removing every Rakkan marker from the vault, for someone about to stop using
// the plugin, and putting them back. Before any note changes, where its markers
// were goes into the authorship archive at the root of the vault; a note left
// unchanged since can have them back exactly.

import { Modal, Notice, normalizePath, setIcon, type App, type TFile } from "obsidian";
import {
  archiveNote,
  ARCHIVE_PATH,
  emptyArchive,
  mayHaveMarkers,
  parseArchive,
  planRestore,
  plainHash,
  restoreNote,
  serializeArchive,
  type Archive,
  type ArchivedNote,
  type ArchiveEntry,
  type RestorePlan,
} from "../core";
import { t } from "../i18n";

const archivePath = () => normalizePath(ARCHIVE_PATH);

/** The archive, null when there is none, or "unreadable". */
async function readArchive(app: App): Promise<Archive | null | "unreadable"> {
  const file = app.vault.getFileByPath(archivePath());
  if (!file) return null;
  return parseArchive(await app.vault.read(file)) ?? "unreadable";
}

/** Write the archive and read it back; false when what is on disk is not what was meant. */
async function writeArchive(app: App, archive: Archive): Promise<boolean> {
  const path = archivePath();
  try {
    const data = serializeArchive(archive);
    const existing = app.vault.getFileByPath(path);
    const file = existing ?? (await app.vault.create(path, data));
    if (existing) await app.vault.modify(file, data);
    const back = parseArchive(await app.vault.read(file));
    return back?.notes.length === archive.notes.length;
  } catch {
    return false;
  }
}

function checkbox(parent: HTMLElement, text: string, cls = "rk-strip-check"): HTMLInputElement {
  const label = parent.createEl("label", { cls });
  const box = label.createEl("input", { type: "checkbox" });
  label.createSpan({ text });
  return box;
}

interface Item {
  file: TFile;
  /** The note as scanned; it is only changed if it is still this. */
  text: string;
  note: ArchivedNote;
  box?: HTMLInputElement;
}

function collapsiblePaths(parent: HTMLElement, title: string, rows: string[], open = false) {
  if (!rows.length) return;
  const d = parent.createEl("details", { cls: "rk-strip-group" });
  d.open = open;
  d.createEl("summary", { text: title });
  const list = d.createEl("ul", { cls: "rk-strip-list" });
  for (const r of rows) list.createEl("li", { text: r });
}

export class StripVaultModal extends Modal {
  private items: Item[] = [];
  private unsupported: string[] = [];
  private running = false;
  private closed = false;
  private abort: AbortController | null = null;
  private cancelBtn: HTMLButtonElement | null = null;
  private statusEl: HTMLElement | null = null;

  constructor(
    app: App,
    private nameOf: (key: string) => string | undefined,
  ) {
    super(app);
  }

  override onOpen() {
    this.closed = false;
    this.modalEl.addClass("rk-strip-modal");
    this.setTitle(t("从整个库中移除标记"));
    this.scope.register([], "Escape", () => {
      if (this.running) {
        this.requestStop();
        return false;
      }
      return undefined;
    });
    const status = this.contentEl.createEl("p", { cls: "rk-strip-progress", text: t("正在扫描库中的笔记…") });
    this.abort = new AbortController();
    void this.scan(status, this.abort.signal).then(() => {
      if (!this.closed && !this.abort?.signal.aborted) this.render();
    });
  }

  override close() {
    if (this.running) {
      this.requestStop();
      return;
    }
    super.close();
  }

  private requestStop() {
    if (!this.running) return;
    this.abort?.abort();
    if (this.cancelBtn) {
      this.cancelBtn.disabled = true;
      this.cancelBtn.setText(t("正在停止…"));
    }
    if (this.statusEl) {
      this.statusEl.setText(t("正在等待当前文件写入完成后停止…"));
    }
  }

  private async scan(status: HTMLElement, signal: AbortSignal) {
    const items: Item[] = [];
    const unsupported: string[] = [];
    const files = this.app.vault.getMarkdownFiles();
    for (let i = 0; i < files.length; i++) {
      if (signal.aborted || this.closed) return;
      if (i % 10 === 0 || i === files.length - 1) {
        status.setText(t("正在扫描库中的笔记… {i} / {n}", { i: i + 1, n: files.length }));
      }
      const file = files[i];
      const text = await this.app.vault.cachedRead(file);
      if (signal.aborted || this.closed) return;
      if (!mayHaveMarkers(text)) continue;
      try {
        const note = archiveNote(text, { nameOf: this.nameOf });
        if (note) items.push({ file, text, note });
      } catch {
        // Its markers could not be recorded exactly, so it is left alone.
        unsupported.push(file.path);
      }
    }
    this.items = items.sort((a, b) => a.file.path.localeCompare(b.file.path));
    this.unsupported = unsupported.sort((a, b) => a.localeCompare(b));
  }

  private render() {
    const el = this.contentEl;
    el.empty();
    if (!this.items.length) {
      if (this.unsupported.length) {
        el.createEl("p", {
          cls: "rk-strip-warning",
          text: t("库中没有可自动移除标记的笔记，但有 {n} 篇笔记含有无法完整记录的标记，未被修改。", { n: this.unsupported.length }),
        });
        collapsiblePaths(el, t("无法完整记录的笔记：{n} 篇", { n: this.unsupported.length }), this.unsupported, true);
      } else {
        el.createEl("p", { text: t("库中没有含 Rakkan 标记的笔记。") });
      }
      const buttons = el.createDiv({ cls: "modal-button-container" });
      buttons.createEl("button", { text: t("关闭"), attr: { type: "button" } }).addEventListener("click", () => this.close());
      return;
    }

    el.createEl("p", { cls: "rk-strip-warning", text: t("移除后修改过的笔记，标记将永久丢失。") });
    el.createEl("p", {
      text: t("以下 {n} 篇笔记含有 Rakkan 标记。勾选的笔记将被改写：删除全部 && 与 @@ 标记、AI 块的开合行和代码块上的声明，引用末尾的 [@key] 改为「— 名字」。其余 Markdown 不变。", {
        n: this.items.length,
      }),
    });
    el.createEl("p", {
      text: t("改写前，各笔记的标记位置将写入库根目录的 {path}（不含正文）。之后可用命令「从署名存档恢复标记」恢复，前提是笔记在此期间未经修改。请勿删除该文件。", {
        path: archivePath(),
      }),
    });

    const refreshPicker = this.picker(el, () => update());
    if (this.unsupported.length) {
      el.createEl("p", { cls: "rk-strip-note", text: t("另有 {n} 篇笔记的标记无法完整记录，不会被修改。", { n: this.unsupported.length }) });
      collapsiblePaths(el, t("无法完整记录的笔记：{n} 篇", { n: this.unsupported.length }), this.unsupported);
    }
    el.createEl("p", { cls: "rk-strip-note", text: t("仅卸载插件不会修改任何笔记，标记将以原文保留，重新安装后即可恢复显示。") });

    const lost = checkbox(el, t("我确认：移除后修改过的笔记，署名信息无法恢复。"));
    const backup = checkbox(el, t("我确认：已对本库做好备份。"));
    const vault = this.app.vault.getName();
    el.createEl("p", { text: t("请输入库名称「{name}」以确认：", { name: vault }) });
    const input = el.createEl("input", { type: "text", cls: "rk-strip-input", attr: { spellcheck: "false", autocomplete: "off" } });
    this.statusEl = el.createEl("p", { cls: "rk-strip-progress" });
    this.statusEl.hide();

    const buttons = el.createDiv({ cls: "modal-button-container" });
    const go = buttons.createEl("button", { cls: "mod-warning", attr: { type: "button" } });
    const cancel = buttons.createEl("button", { text: t("取消"), attr: { type: "button" } });
    this.cancelBtn = cancel;
    cancel.addEventListener("click", () => this.close());

    const chosen = () => this.items.filter((i) => i.box?.checked);
    const update = () => {
      const n = chosen().length;
      refreshPicker();
      go.setText(t("移除 {n} 篇笔记中的标记", { n }));
      go.disabled = this.running || !n || !lost.checked || !backup.checked || input.value.trim() !== vault;
    };
    for (const c of [lost, backup, input]) c.addEventListener("input", update);
    update();
    go.addEventListener("click", () => {
      if (!go.disabled) void this.run(chosen(), go);
    });
  }

  /**
   * The notes to choose from, by folder, with a filter on the path. "Select
   * all" and a folder's box act on the notes the filter shows; a note hidden
   * by the filter keeps its tick. Returns what redraws the boxes and counts.
   */
  private picker(el: HTMLElement, changed: () => void): () => void {
    const filter = el.createEl("input", { type: "search", cls: "rk-strip-filter", attr: { placeholder: t("按路径筛选") } });
    const head = el.createDiv({ cls: "rk-strip-head" });
    const all = checkbox(head, t("全选"), "rk-strip-check rk-strip-all");
    const tally = head.createSpan({ cls: "rk-strip-count" });
    const list = el.createDiv({ cls: "rk-strip-list" });

    const byFolder = new Map<string, Item[]>();
    for (const item of this.items) {
      const folder = item.file.parent?.path ?? "/";
      byFolder.set(folder, [...(byFolder.get(folder) ?? []), item]);
    }
    const startOpen = this.items.length <= 30;
    const groups = [...byFolder.entries()]
      .sort(([a], [b]) => (a === "/" ? -1 : b === "/" ? 1 : a.localeCompare(b)))
      .map(([folder, items]) => {
        const wrap = list.createDiv({ cls: "rk-strip-folder" });
        const header = wrap.createDiv({ cls: "rk-strip-row rk-strip-folder-row" });
        const toggle = header.createSpan({ cls: "rk-strip-toggle" });
        const box = header.createEl("input", { type: "checkbox" });
        const name = header.createSpan({ cls: "rk-strip-path", text: folder === "/" ? t("库根目录") : folder });
        const count = header.createSpan({ cls: "rk-strip-count" });
        const body = wrap.createDiv({ cls: "rk-strip-items" });
        const rows = items.map((item) => {
          const row = body.createEl("label", { cls: "rk-strip-row" });
          item.box = row.createEl("input", { type: "checkbox" });
          item.box.checked = true;
          row.createSpan({ cls: "rk-strip-path", text: item.file.name });
          row.createSpan({ cls: "rk-strip-count", text: t("{n} 处", { n: item.note.edits.length }) });
          return { item, row };
        });
        const g = { items, rows, wrap, box, toggle, count, body, open: startOpen };
        for (const target of [toggle, name])
          target.addEventListener("click", () => {
            g.open = !g.open;
            refresh();
          });
        box.addEventListener("change", () => {
          for (const i of visible(items)) i.box!.checked = box.checked;
        });
        return g;
      });

    const query = () => filter.value.trim().toLowerCase();
    const visible = (items: Item[]) => items.filter((i) => !query() || i.file.path.toLowerCase().includes(query()));
    const mark = (box: HTMLInputElement, items: Item[]) => {
      const on = items.filter((i) => i.box!.checked).length;
      box.checked = items.length > 0 && on === items.length;
      box.indeterminate = on > 0 && on < items.length;
    };
    const refresh = () => {
      const filtering = query() !== "";
      for (const g of groups) {
        const shown = visible(g.items);
        g.wrap.toggle(shown.length > 0);
        for (const r of g.rows) r.row.toggle(shown.includes(r.item));
        const open = filtering || g.open;
        g.body.toggle(open);
        setIcon(g.toggle, open ? "chevron-down" : "chevron-right");
        mark(g.box, shown);
        g.count.setText(t("{n} / {m} 篇", { n: g.items.filter((i) => i.box!.checked).length, m: g.items.length }));
      }
      mark(all, visible(this.items));
      tally.setText(t("已选 {n} / 共 {m} 篇", { n: this.items.filter((i) => i.box!.checked).length, m: this.items.length }));
    };

    all.addEventListener("change", () => {
      for (const i of visible(this.items)) i.box!.checked = all.checked;
      changed();
    });
    list.addEventListener("change", changed);
    filter.addEventListener("input", changed);
    return refresh;
  }

  private renderSummary(opts: { error?: string; done: number; skipped: string[]; stopped: string[]; archiveUpdated: boolean }) {
    const el = this.contentEl;
    el.empty();
    const box = el.createDiv({ cls: "rk-strip-summary" });
    if (opts.error) {
      box.createEl("p", { cls: "rk-strip-warning", text: opts.error });
    } else if (opts.stopped.length) {
      box.createEl("p", { text: t("已停止：已移除 {n} 篇笔记中的标记，其余 {m} 篇未处理。署名存档位于 {path}。", { n: opts.done, m: opts.stopped.length, path: archivePath() }) });
    } else {
      box.createEl("p", { text: t("已移除 {n} 篇笔记中的标记，署名存档位于 {path}。", { n: opts.done, path: archivePath() }) });
    }
    if (!opts.archiveUpdated) {
      box.createEl("p", { cls: "rk-strip-warning", text: t("署名存档未能更新，其中可能仍含未修改的条目。") });
    }
    collapsiblePaths(box, t("未修改（扫描后被编辑或写入失败）：{n} 篇", { n: opts.skipped.length }), opts.skipped, true);
    collapsiblePaths(box, t("已停止而未处理：{n} 篇", { n: opts.stopped.length }), opts.stopped);
    const buttons = el.createDiv({ cls: "modal-button-container" });
    buttons.createEl("button", { cls: "mod-cta", text: t("关闭"), attr: { type: "button" } }).addEventListener("click", () => this.close());
  }

  private async run(items: Item[], go: HTMLButtonElement) {
    this.running = true;
    this.abort = new AbortController();
    const { signal } = this.abort;
    go.disabled = true;
    if (this.cancelBtn) this.cancelBtn.setText(t("停止"));
    this.statusEl?.show();

    const finishError = (error: string) => {
      this.running = false;
      this.renderSummary({ error, done: 0, skipped: [], stopped: [], archiveUpdated: true });
    };

    // The archive first: no note loses its markers before they are on disk.
    const existing = await readArchive(this.app);
    if (existing === "unreadable") return finishError(t("{path} 无法读取，未修改任何笔记。请先移走或修复该文件。", { path: archivePath() }));
    if (signal.aborted) {
      this.running = false;
      this.renderSummary({
        done: 0,
        skipped: [],
        stopped: items.map((i) => i.file.path),
        archiveUpdated: true,
      });
      return;
    }
    const archive = existing ?? emptyArchive();
    const entries = new Map<Item, ArchiveEntry>();
    for (const i of items) entries.set(i, { path: i.file.path, sha256: i.note.sha256, edits: i.note.edits });
    archive.notes.push(...entries.values());
    if (!(await writeArchive(this.app, archive))) return finishError(t("署名存档写入失败，未修改任何笔记。"));

    let done = 0;
    const skipped: Item[] = [];
    const stopped: Item[] = [];
    for (let n = 0; n < items.length; n++) {
      if (signal.aborted) {
        stopped.push(...items.slice(n));
        break;
      }
      const item = items[n];
      const progressText = t("正在处理 {i} / {n}…", { i: n + 1, n: items.length });
      go.setText(progressText);
      this.statusEl?.setText(progressText);
      let changed = false;
      try {
        await this.app.vault.process(item.file, (text) => {
          // Edited since the scan: the archive entry is not for this text.
          if (text !== item.text) return text;
          changed = true;
          return item.note.plain;
        });
      } catch {
        changed = false;
      }
      if (changed) done++;
      else skipped.push(item);
    }

    const untouched = [...skipped, ...stopped];
    let archiveUpdated = true;
    if (untouched.length) {
      const drop = new Set(untouched.map((i) => entries.get(i)));
      archive.notes = archive.notes.filter((e) => !drop.has(e));
      if (archive.notes.length) {
        archiveUpdated = await writeArchive(this.app, archive);
      } else {
        const file = this.app.vault.getFileByPath(archivePath());
        if (file) await this.app.fileManager.trashFile(file).catch(() => (archiveUpdated = false));
      }
    }
    this.running = false;
    this.renderSummary({
      done,
      skipped: skipped.map((i) => i.file.path),
      stopped: stopped.map((i) => i.file.path),
      archiveUpdated,
    });
  }

  override onClose() {
    this.closed = true;
    this.abort?.abort();
    this.contentEl.empty();
  }
}

export class RestoreArchiveModal extends Modal {
  private archive!: Archive;
  private plan!: RestorePlan;
  private running = false;
  private closed = false;
  private abort: AbortController | null = null;
  private cancelBtn: HTMLButtonElement | null = null;
  private statusEl: HTMLElement | null = null;
  private confirmBox: HTMLElement | null = null;

  override onOpen() {
    this.closed = false;
    this.modalEl.addClass("rk-strip-modal");
    this.setTitle(t("从署名存档恢复标记"));
    this.scope.register([], "Escape", () => {
      if (this.running) {
        this.requestStop();
        return false;
      }
      return undefined;
    });
    const status = this.contentEl.createEl("p", { cls: "rk-strip-progress", text: t("正在读取署名存档…") });
    this.abort = new AbortController();
    void this.load(status, this.abort.signal);
  }

  override close() {
    if (this.running) {
      this.requestStop();
      return;
    }
    super.close();
  }

  private requestStop() {
    if (!this.running) return;
    this.abort?.abort();
    if (this.cancelBtn) {
      this.cancelBtn.disabled = true;
      this.cancelBtn.setText(t("正在停止…"));
    }
    if (this.statusEl) {
      this.statusEl.setText(t("正在等待当前文件写入完成后停止…"));
    }
  }

  private async load(status: HTMLElement, signal: AbortSignal) {
    const el = this.contentEl;
    const archive = await readArchive(this.app);
    if (signal.aborted || this.closed) return;
    if (archive === null || archive === "unreadable") {
      el.empty();
      el.createEl("p", {
        text: archive === null ? t("库根目录没有署名存档（{path}）。", { path: archivePath() }) : t("{path} 无法读取：格式不符或已损坏。", { path: archivePath() }),
      });
      const buttons = el.createDiv({ cls: "modal-button-container" });
      buttons.createEl("button", { text: t("关闭"), attr: { type: "button" } }).addEventListener("click", () => this.close());
      return;
    }
    const notes: Array<{ path: string; hash: string }> = [];
    const files = this.app.vault.getMarkdownFiles();
    for (let i = 0; i < files.length; i++) {
      if (signal.aborted || this.closed) return;
      if (i % 10 === 0 || i === files.length - 1) {
        status.setText(t("正在扫描库中的笔记… {i} / {n}", { i: i + 1, n: files.length }));
      }
      const file = files[i];
      notes.push({ path: file.path, hash: plainHash(await this.app.vault.cachedRead(file)) });
    }
    if (signal.aborted || this.closed) return;
    this.archive = archive;
    this.plan = planRestore(archive, notes);
    this.render();
  }

  private group(title: string, rows: string[], open = false) {
    collapsiblePaths(this.contentEl, title, rows, open);
  }

  private render() {
    const el = this.contentEl;
    const { plan } = this;
    el.empty();
    el.createEl("p", { text: t("存档中共有 {n} 篇笔记的署名信息。", { n: this.archive.notes.length }) });
    const moved = (r: RestorePlan["restore"][number]) => (r.path === r.entry.path ? r.path : t("{path}（原为 {old}）", { path: r.path, old: r.entry.path }));
    this.group(t("可恢复：{n} 篇", { n: plan.restore.length }), plan.restore.map(moved), true);
    this.group(t("移除后已修改，无法恢复：{n} 篇", { n: plan.changed.length }), plan.changed.map((e) => e.path));
    this.group(t("未找到对应笔记：{n} 篇", { n: plan.missing.length }), plan.missing.map((e) => e.path));
    this.group(t("多篇笔记内容相同，无法确定对应关系：{n} 篇", { n: plan.ambiguous.length }), plan.ambiguous.map((e) => e.path));

    const staleCount = plan.changed.length + plan.missing.length + plan.ambiguous.length;
    if (staleCount > 0) {
      el.createEl("p", { cls: "rk-strip-note", text: t("无法恢复的条目保留在存档中。") });
    }

    const confirmBox = el.createDiv({ cls: "rk-strip-confirm" });
    confirmBox.hide();
    this.confirmBox = confirmBox;

    this.statusEl = el.createEl("p", { cls: "rk-strip-progress" });
    this.statusEl.hide();

    const buttons = el.createDiv({ cls: "modal-button-container" });
    if (staleCount > 0) {
      const discard = buttons.createEl("button", { cls: "mod-warning", text: t("丢弃无法恢复的条目"), attr: { type: "button" } });
      discard.addEventListener("click", () => {
        if (this.running) return;
        confirmBox.empty();
        confirmBox.show();
        confirmBox.createEl("p", {
          cls: "rk-strip-warning",
          text:
            plan.restore.length === 0
              ? t("确认丢弃这 {n} 条无法恢复的记录？存档清空后将移至回收站。", { n: staleCount })
              : t("确认丢弃这 {n} 条无法恢复的记录？其余 {m} 条可恢复记录会保留在存档中。", { n: staleCount, m: plan.restore.length }),
        });
        const confirmRow = confirmBox.createDiv({ cls: "rk-strip-confirm-actions" });
        const yes = confirmRow.createEl("button", { cls: "mod-warning", text: t("确认丢弃"), attr: { type: "button" } });
        const no = confirmRow.createEl("button", { text: t("取消"), attr: { type: "button" } });
        no.addEventListener("click", () => confirmBox.hide());
        yes.addEventListener("click", () => void this.discardStale());
      });
    }

    const go = buttons.createEl("button", { cls: "mod-cta", text: t("恢复 {n} 篇笔记的标记", { n: plan.restore.length }), attr: { type: "button" } });
    go.disabled = !plan.restore.length;
    const cancel = buttons.createEl("button", { text: t("取消"), attr: { type: "button" } });
    this.cancelBtn = cancel;
    cancel.addEventListener("click", () => this.close());
    go.addEventListener("click", () => {
      if (!this.running && plan.restore.length) void this.run(go);
    });
  }

  private async discardStale() {
    if (this.running) return;
    const stale = new Set<ArchiveEntry>([...this.plan.changed, ...this.plan.missing, ...this.plan.ambiguous]);
    const kept = this.archive.notes.filter((e) => !stale.has(e));
    let ok = true;
    if (kept.length) {
      ok = await writeArchive(this.app, { ...this.archive, notes: kept });
      if (ok) {
        this.archive.notes = kept;
        this.plan = { restore: this.plan.restore, changed: [], missing: [], ambiguous: [] };
        new Notice(t("已丢弃 {n} 条无法恢复的存档记录", { n: stale.size }));
        this.render();
      } else {
        new Notice(t("署名存档未能更新，请重试"));
      }
      return;
    }
    const file = this.app.vault.getFileByPath(archivePath());
    if (file) await this.app.fileManager.trashFile(file).catch(() => (ok = false));
    if (ok) {
      this.archive.notes = [];
      this.plan = { restore: [], changed: [], missing: [], ambiguous: [] };
      const el = this.contentEl;
      el.empty();
      el.createEl("p", { text: t("已丢弃 {n} 条无法恢复的记录，署名存档已移至回收站。", { n: stale.size }) });
      const buttons = el.createDiv({ cls: "modal-button-container" });
      buttons.createEl("button", { cls: "mod-cta", text: t("关闭"), attr: { type: "button" } }).addEventListener("click", () => this.close());
    } else {
      new Notice(t("署名存档未能删除，请手动移走"));
    }
  }

  private renderSummary(opts: { restored: number; failed: string[]; stopped: string[]; remaining: number; trashed: boolean; archiveOk: boolean }) {
    const el = this.contentEl;
    el.empty();
    const box = el.createDiv({ cls: "rk-strip-summary" });
    const parts = [t("已恢复 {n} 篇笔记的标记", { n: opts.restored })];
    if (opts.stopped.length) parts.push(t("已停止，其余 {m} 篇未处理", { m: opts.stopped.length }));
    if (opts.remaining) parts.push(t("{m} 篇仍保留在存档中", { m: opts.remaining }));
    else if (opts.trashed) parts.push(t("署名存档已删除"));
    box.createEl("p", { text: parts.join(t("，")) });
    if (!opts.archiveOk) {
      box.createEl("p", { cls: "rk-strip-warning", text: t("署名存档未能更新，其中仍含已恢复的条目") });
    }
    collapsiblePaths(box, t("恢复失败或文件已变化：{n} 篇", { n: opts.failed.length }), opts.failed, true);
    collapsiblePaths(box, t("已停止而未处理：{n} 篇", { n: opts.stopped.length }), opts.stopped);
    const buttons = el.createDiv({ cls: "modal-button-container" });
    buttons.createEl("button", { cls: "mod-cta", text: t("关闭"), attr: { type: "button" } }).addEventListener("click", () => this.close());
  }

  private async run(go: HTMLButtonElement) {
    this.running = true;
    this.confirmBox?.hide();
    this.abort = new AbortController();
    const { signal } = this.abort;
    go.disabled = true;
    if (this.cancelBtn) this.cancelBtn.setText(t("停止"));
    this.statusEl?.show();

    const restored = new Set<ArchiveEntry>();
    const failed: string[] = [];
    const stopped: string[] = [];
    for (let n = 0; n < this.plan.restore.length; n++) {
      if (signal.aborted) {
        stopped.push(...this.plan.restore.slice(n).map((r) => r.path));
        break;
      }
      const { entry, path } = this.plan.restore[n];
      const progressText = t("正在处理 {i} / {n}…", { i: n + 1, n: this.plan.restore.length });
      go.setText(progressText);
      this.statusEl?.setText(progressText);
      const file = this.app.vault.getFileByPath(path);
      if (!file) {
        failed.push(path);
        continue;
      }
      let ok = false;
      try {
        await this.app.vault.process(file, (text) => {
          const out = restoreNote(text, entry);
          if (out === null) return text;
          ok = true;
          return out;
        });
      } catch {
        ok = false;
      }
      if (ok) restored.add(entry);
      else failed.push(path);
    }

    this.archive.notes = this.archive.notes.filter((e) => !restored.has(e));
    let archiveOk = true;
    let trashed = false;
    if (this.archive.notes.length) {
      archiveOk = await writeArchive(this.app, this.archive);
    } else {
      // The user's choice of trash applies: the system's, the vault's .trash, or none.
      const file = this.app.vault.getFileByPath(archivePath());
      if (file) {
        await this.app.fileManager
          .trashFile(file)
          .then(() => (trashed = true))
          .catch(() => (archiveOk = false));
      }
    }
    this.running = false;
    this.renderSummary({
      restored: restored.size,
      failed,
      stopped,
      remaining: this.archive.notes.length,
      trashed,
      archiveOk,
    });
  }

  override onClose() {
    this.closed = true;
    this.abort?.abort();
    this.contentEl.empty();
  }
}
