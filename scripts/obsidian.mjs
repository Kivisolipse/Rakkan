// Obsidian with a throwaway profile on a temporary copy of demo-vault, the plugin
// installed, driven over the DevTools protocol; for the README pictures. No vault of
// yours is opened, and the profile and the copy are removed afterwards.
import { spawn } from "node:child_process";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const DEFAULT_PATH =
  { win32: "C:\\Program Files\\Obsidian\\Obsidian.exe", darwin: "/Applications/Obsidian.app/Contents/MacOS/Obsidian" }[process.platform] ?? "obsidian";

/**
 * Start Obsidian on a copy of demo-vault.
 * @param {object} o
 * @param {string} [o.obsidian] the executable
 * @param {number} [o.port] the DevTools port
 * @param {object} [o.settings] the plugin's data.json
 * @param {object} [o.appearance] the vault's appearance.json
 * @param {(vault: string) => void} [o.prepare] changes to the copy before it opens
 */
export async function demoObsidian({ obsidian = DEFAULT_PATH, port = 9333, settings = {}, appearance = {}, prepare = () => {} } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), "rakkan-shots-"));
  const vault = join(tmp, "vault");
  cpSync("demo-vault", vault, { recursive: true, filter: (src) => !/[\\/]\.obsidian[\\/](plugins|workspace)/.test(src) });
  const plugin = join(vault, ".obsidian", "plugins", "rakkan");
  mkdirSync(plugin, { recursive: true });
  for (const f of ["main.js", "manifest.json", "styles.css"]) copyFileSync(f, join(plugin, f));
  // No what's-new window over the pictures, unless the settings ask for it.
  writeFileSync(join(plugin, "data.json"), JSON.stringify({ notices: false, ...settings }));
  writeFileSync(join(vault, ".obsidian", "community-plugins.json"), JSON.stringify(["rakkan"]));
  writeFileSync(join(vault, ".obsidian", "app.json"), JSON.stringify({ propertiesInDocument: "hidden" }));
  writeFileSync(join(vault, ".obsidian", "appearance.json"), JSON.stringify(appearance));
  prepare(vault);
  const profile = join(tmp, "profile");
  mkdirSync(profile);
  writeFileSync(join(profile, "obsidian.json"), JSON.stringify({ vaults: { rakkanshots000001: { path: vault, ts: Date.now(), open: true } } }));
  const child = spawn(obsidian, [`--user-data-dir=${profile}`, `--remote-debugging-port=${port}`], { stdio: "ignore" });

  const close = async () => {
    ws?.close();
    child.kill();
    await sleep(1500);
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  };

  let ws;
  try {
    let page;
    for (let i = 0; i < 120 && !page; i++) {
      try {
        const pages = await (await fetch(`http://127.0.0.1:${port}/json`)).json();
        page = pages.find((p) => p.type === "page" && p.url.includes("obsidian.md/index.html"));
      } catch {
        // Not listening yet.
      }
      if (!page) await sleep(500);
    }
    if (!page) throw new Error("Obsidian did not start");
    ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r) => ws.addEventListener("open", r, { once: true }));
  } catch (e) {
    await close();
    throw e;
  }

  let id = 0;
  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const my = ++id;
      const on = (ev) => {
        const m = JSON.parse(ev.data);
        if (m.id !== my) return;
        ws.removeEventListener("message", on);
        if (m.error) reject(new Error(`${method}: ${m.error.message}`));
        else resolve(m.result);
      };
      ws.addEventListener("message", on);
      ws.send(JSON.stringify({ id: my, method, params }));
    });
  /** Run the body of an async function in the page and return its JSON result. */
  const run = async (body) => {
    const r = await send("Runtime.evaluate", { expression: `(async () => { ${body} })()`, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value;
  };
  /** Run a function in the page with JSON arguments. */
  const call = (fn, ...args) => run(`return (${fn.toString()})(...${JSON.stringify(args)});`);

  /** Wait for the vault, answer the question whether to trust it, and quieten the window. */
  const ready = async () => {
    for (let i = 0; !(await run("return !!window.app?.workspace?.layoutReady").catch(() => false)); i++) {
      if (i > 120) throw new Error("the vault did not open");
      await sleep(500);
    }
    // A vault with plugins opens with a question whether to trust it; this copy is ours.
    await run(`
      for (let i = 0; i < 12 && !document.querySelector(".modal-container"); i++) await new Promise((r) => setTimeout(r, 250));
      document.querySelectorAll(".modal-container :is(.modal-close-button, .modal-header-button)").forEach((b) => b.click());
      if (!app.plugins.isEnabled()) await app.plugins.setEnable(true);
      await app.plugins.enablePlugin("rakkan");
      // The status bar shows only Rakkan's count.
      for (const id of ["word-count", "backlink", "sync", "outgoing-link", "properties"]) app.internalPlugins.getPluginById(id)?.disable(true);
      app.workspace.leftSplit.collapse();
      app.workspace.rightSplit.collapse();
      return true;`);
  };

  /** Obsidian's language and the plugin's; Obsidian reloads for a new one. */
  const language = async (lang) => {
    if ((await run(`return localStorage.getItem("language") ?? "";`)) !== lang) {
      await run(`localStorage.setItem("language", ${JSON.stringify(lang)}); setTimeout(() => location.reload(), 100); return true;`);
      await sleep(2500);
      await ready();
    }
    await run(`
      const p = app.plugins.plugins.rakkan;
      p.settings.language = ${JSON.stringify(lang)};
      await p.saveData(p.settings);
      await app.plugins.disablePlugin("rakkan");
      await app.plugins.enablePlugin("rakkan");
      return true;`);
  };

  /** Merge into the plugin's settings and redraw. */
  const configure = async ({ hands, ...rest }) => {
    await run(`
      const p = app.plugins.plugins.rakkan;
      Object.assign(p.settings, ${JSON.stringify(rest)});
      ${hands === undefined ? "" : `p.settings.hands = { ...p.settings.hands, enabled: ${hands} };`}
      await p.saveSettings();
      await document.fonts.ready;
      return true;`);
  };

  /** Open a note in the only tab, in reading view or live preview. */
  const open = async (note, mode) => {
    await run(`
      const leaves = app.workspace.getLeavesOfType("markdown");
      leaves.slice(1).forEach((l) => l.detach());
      const leaf = leaves[0] ?? app.workspace.getLeaf(false);
      await leaf.openFile(app.vault.getAbstractFileByPath(${JSON.stringify(note)}), { state: ${JSON.stringify(mode === "preview" ? { mode: "preview" } : { mode: "source", source: false })} });
      app.workspace.setActiveLeaf(leaf, { focus: true });
      return true;`);
  };

  const theme = (scheme) => run(`app.changeTheme(${JSON.stringify(scheme === "dark" ? "obsidian" : "moonstone")}); return true;`);
  const viewport = async (width, height, deviceScaleFactor) => {
    await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor, mobile: false });
    await send("Emulation.setFocusEmulationEnabled", { enabled: true });
  };
  const screenshot = async () => (await send("Page.captureScreenshot", { format: "png" })).data;

  try {
    await ready();
  } catch (e) {
    await close();
    throw e;
  }
  return { vault, send, run, call, language, configure, open, theme, viewport, screenshot, close };
}
