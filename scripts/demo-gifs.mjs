// The README animations, from demo-vault, as GIFs:
//   docs/images/demo-{en,zh}-{light,dark}.gif: a phrase marked as AI from the
//     right-click menu, a sentence typed at the end of an AI paragraph, then reading
//     view; Hands on, AI text and quotes underlined;
//   docs/images/hands-loop-{en,zh}-{light,dark}.gif: the note in reading view, in
//     colour and with Hands in turn.
//
// Runs Obsidian as scripts/obsidian.mjs does; the pointer is drawn into the page.
// Needs ffmpeg on the PATH. The fonts are those installed on the machine; the Chinese
// animations expect LXGW WenKai.
//
// Usage: npm run build && node scripts/demo-gifs.mjs [--only demo|loop] [path to Obsidian]
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { demoObsidian, sleep } from "./obsidian.mjs";

/** The window of the animation, in CSS pixels, one pixel each. */
const DEMO = { width: 1200, height: 850 };
/** The loop's window, and its larger text, so that the change of typeface shows. */
const LOOP = { width: 1200, height: 760, fontSize: 20 };

const COLOUR = { mode: "review", aiStyle: "color", quoteStyle: "color", familyStyle: { claude: "rainbow" }, hands: false };
const HANDS = { mode: "review", aiStyle: "underline", quoteStyle: "underline", familyStyle: {}, hands: true };

const red = readFileSync("demo-vault/Red Cliff.md", "utf8");
const april = `---\nlang: en\n---\n\n${readFileSync("demo-vault/April.md", "utf8")}`;
/**
 * Each note: in full, for the loop; as the animation starts, before the phrase is
 * marked and the sentence typed; what is selected, where the sentence goes, the
 * sentence, the menu item, and how long each typed character shows.
 */
const NOTES = [
  {
    lang: "zh",
    note: "赤壁赋.md",
    full: red,
    start: red
      .replace("@@飘飘乎如遗世独立，羽化而登仙。@@", "")
      .replace("&&其声呜呜然，如怨如慕，如泣如诉；&&[@gpt]", "其声呜呜然，如怨如慕，如泣如诉；")
      .replace(/(此非曹孟德之诗乎？)[^]*$/, "$1」\n"),
    select: "于是饮酒乐甚，扣舷而歌之。",
    after: "而不知其所止；",
    type: "飘飘乎如遗世独立，羽化而登仙。",
    menu: "标记为 AI 生成",
    typing: 90,
  },
  {
    lang: "en",
    note: "April.md",
    full: april,
    start: april.replace("&&Memory and desire&&[@gpt]", "Memory and desire").replace("@@You cannot value him alone;@@", "You cannot value him alone;"),
    select: "Memory and desire",
    after: "among the dead.",
    type: " I mean this as a principle of aesthetic, not merely historical, criticism.",
    menu: "Mark as AI-generated",
    typing: 45,
  },
];

const POINTER =
  '<svg xmlns="http://www.w3.org/2000/svg" width="22" height="30" viewBox="0 0 22 30"><path d="M1.5 1.5 L1.5 23 L7 17.8 L10.6 26.5 L14 25 L10.4 16.6 L18 16.6 Z" fill="#fff" stroke="#000" stroke-width="1.5" stroke-linejoin="round"/></svg>';

/** `--only demo` or `--only loop` makes one kind of animation. */
const args = process.argv.slice(2);
const only = args.includes("--only") ? args.splice(args.indexOf("--only"), 2)[1] : undefined;

const obsidian = await demoObsidian({
  obsidian: args[0],
  settings: { language: "zh", hands: { enabled: false, bodyText: true } },
  prepare: (vault) => {
    writeFileSync(join(vault, "赤壁赋.md"), NOTES[0].start);
    rmSync(join(vault, "Red Cliff.md"));
    writeFileSync(join(vault, "April.md"), NOTES[1].start);
  },
});

try {
  for (const n of NOTES) {
    await obsidian.language(n.lang);
    for (const scheme of ["light", "dark"]) {
      await obsidian.theme(scheme);
      await obsidian.viewport(DEMO.width, DEMO.height, 1);
      if (!only || only === "demo") gif(await demo(n), `docs/images/demo-${n.lang}-${scheme}.gif`);
      if (only === "demo") continue;
      await obsidian.viewport(LOOP.width, LOOP.height, 1);
      gif(await loop(n), `docs/images/hands-loop-${n.lang}-${scheme}.gif`);
    }
  }
} finally {
  await obsidian.close();
}

/** The frames of the animation: each a screenshot and how long it shows. */
async function demo(n) {
  await obsidian.run(`await app.vault.modify(app.vault.getAbstractFileByPath(${JSON.stringify(n.note)}), ${JSON.stringify(n.start)}); return true;`);
  await obsidian.configure(HANDS);
  await obsidian.open(n.note, "source");
  await obsidian.call(pointer, POINTER);
  await obsidian.run(`
    const e = app.workspace.getMostRecentLeaf().view.editor;
    e.focus();
    e.setCursor(e.offsetToPos(e.getValue().indexOf(${JSON.stringify(n.select)})));
    return true;`);
  await sleep(1200);

  const r = recorder();
  await r.jump({ x: DEMO.width * 0.55, y: DEMO.height * 0.62 });
  await r.hold(1200);
  const from = await obsidian.call(textAt, n.select, false);
  const to = await obsidian.call(textAt, n.select, true);
  await r.glide({ x: from.x + 1, y: from.y }, { steps: 16 });
  await r.down();
  await r.glide({ x: to.x - 1, y: to.y }, { steps: 12, drag: true });
  await r.up();
  await r.hold(400);
  await r.click("right");
  await sleep(300);
  await r.hold(500);
  await r.glide(await obsidian.call(menuItem, "Rakkan"), { steps: 10 });
  await sleep(400);
  await r.hold(400);
  await r.glide(await obsidian.call(menuItem, n.menu), { steps: 8 });
  await r.hold(200);
  await r.click();
  await sleep(400);
  await r.hold(1000);
  const end = await obsidian.call(textAt, n.after, true);
  await r.glide({ x: end.x + 2, y: end.y }, { steps: 14 });
  await r.click();
  await sleep(200);
  await r.hold(300);
  await r.type(n.type, n.typing);
  await r.hold(1000);
  const mode = await obsidian.call(modeButton);
  await r.glide(mode, { steps: 14 });
  await r.click();
  await sleep(700);
  // Off the button before its tooltip shows.
  await r.glide({ x: mode.x - 160, y: mode.y + 140 }, { steps: 8 });
  await r.hold(2400);
  return r.frames;
}

/** The frames of the loop: colour, Hands, and a short fade between them. */
async function loop(n) {
  await obsidian.run(`
    await app.vault.modify(app.vault.getAbstractFileByPath(${JSON.stringify(n.note)}), ${JSON.stringify(n.full)});
    document.getElementById("rk-demo-pointer")?.remove();
    document.body.style.setProperty("--font-text-size", "${LOOP.fontSize}px");
    return true;`);
  await obsidian.open(n.note, "preview");
  await obsidian.configure(COLOUR);
  await sleep(1200);
  const colour = await obsidian.screenshot();
  await obsidian.configure(HANDS);
  await sleep(1200);
  const hands = await obsidian.screenshot();
  await obsidian.run(`document.body.style.removeProperty("--font-text-size"); return true;`);
  // Every frame from the same canvas: ffmpeg starts its palette over when the pixel format changes.
  const mix = async (t, ms) => ({ png: await obsidian.call(blend, colour, hands, t), ms });
  const frames = [await mix(0, 1800)];
  for (let i = 1; i <= 5; i++) frames.push(await mix(i / 6, 40));
  frames.push(await mix(1, 1800));
  for (let i = 5; i >= 1; i--) frames.push(await mix(i / 6, 40));
  return frames;
}

/** Screenshots with durations, and a pointer the page sees as the mouse. */
function recorder() {
  const frames = [];
  let at = { x: 0, y: 0 };
  const place = (p) => obsidian.run(`document.getElementById("rk-demo-pointer").style.transform = "translate(${p.x}px, ${p.y}px)"; return true;`);
  const mouse = (type, extra = {}) => obsidian.send("Input.dispatchMouseEvent", { type, x: at.x, y: at.y, ...extra });
  const r = {
    frames,
    async hold(ms) {
      await sleep(60);
      frames.push({ png: await obsidian.screenshot(), ms });
    },
    async jump(p) {
      at = p;
      await place(p);
      await mouse("mouseMoved");
    },
    /** Glide to p, easing; the page sees the mouse only at the end, or at every step of a drag. */
    async glide(p, { steps = 14, drag = false } = {}) {
      const start = at;
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        const e = t < 0.5 ? 2 * t * t : 1 - (-2 * t + 2) ** 2 / 2;
        at = { x: start.x + (p.x - start.x) * e, y: start.y + (p.y - start.y) * e };
        await place(at);
        if (drag) await mouse("mouseMoved", { button: "left", buttons: 1 });
        else if (i === steps) await mouse("mouseMoved");
        await r.hold(40);
      }
    },
    down: (button = "left") => mouse("mousePressed", { button, buttons: button === "left" ? 1 : 2, clickCount: 1 }),
    up: (button = "left") => mouse("mouseReleased", { button, buttons: 0, clickCount: 1 }),
    async click(button = "left") {
      await r.down(button);
      await r.up(button);
    },
    async type(text, ms) {
      for (const ch of text) {
        await obsidian.send("Input.insertText", { text: ch });
        await r.hold(ms);
      }
    },
  };
  return r;
}

/** Frames to a looping GIF, one palette for all of them. */
function gif(frames, out) {
  const dir = mkdtempSync(join(tmpdir(), "rakkan-gif-"));
  try {
    const list = [];
    frames.forEach((f, i) => {
      const file = join(dir, `${String(i).padStart(4, "0")}.png`);
      writeFileSync(file, Buffer.from(f.png, "base64"));
      list.push(`file '${file.replaceAll("\\", "/")}'`, `duration ${f.ms / 1000}`);
    });
    // The concat demuxer keeps the last duration only when a file follows it.
    list.push(list.at(-2));
    writeFileSync(join(dir, "list.txt"), list.join("\n"));
    const filter = "split[a][b];[a]palettegen=stats_mode=full[p];[b][p]paletteuse=dither=none:diff_mode=rectangle";
    execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "concat", "-safe", "0", "-i", join(dir, "list.txt"), "-filter_complex", filter, "-fps_mode", "vfr", "-loop", "0", out]);
    console.log(out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// In the page.

/** The pointer, drawn over everything, and a caret that does not blink. */
function pointer(svg) {
  if (!document.getElementById("rk-demo-pointer")) {
    const el = document.createElement("div");
    el.id = "rk-demo-pointer";
    el.style.cssText = "position: fixed; left: 0; top: 0; z-index: 2147483647; pointer-events: none;";
    el.innerHTML = svg;
    document.body.appendChild(el);
  }
  if (!document.getElementById("rk-demo-style")) {
    const style = document.createElement("style");
    style.id = "rk-demo-style";
    style.textContent = ".cm-cursorLayer, .cm-cursor { animation: none !important; }";
    document.head.appendChild(style);
  }
  return true;
}

/** Where a piece of text starts or ends in the editor, in CSS pixels. */
function textAt(needle, end) {
  const cm = app.workspace.getMostRecentLeaf().view.editor.cm;
  const i = cm.state.doc.toString().indexOf(needle);
  if (i < 0) throw new Error(`not in the note: ${needle}`);
  const c = cm.coordsAtPos(end ? i + needle.length : i, end ? -1 : 1);
  return { x: end ? c.right : c.left, y: (c.top + c.bottom) / 2 };
}

/** A menu item by its title. */
function menuItem(title) {
  const el = [...document.querySelectorAll(".menu .menu-item")].find((e) => e.querySelector(".menu-item-title")?.textContent.trim() === title);
  if (!el) throw new Error(`no menu item: ${title}`);
  const r = el.getBoundingClientRect();
  return { x: r.left + Math.min(56, r.width / 3), y: r.top + r.height / 2 };
}

/** The button that switches the note to reading view. */
function modeButton() {
  const actions = document.querySelector(".workspace-leaf.mod-active .view-actions");
  const el = actions.querySelector(".view-action:has(svg.lucide-book-open)") ?? actions.querySelector(".view-action");
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
}

/** Two screenshots mixed, b over a at opacity t. */
async function blend(a, b, t) {
  const load = async (png) => {
    const img = new Image();
    img.src = "data:image/png;base64," + png;
    await img.decode();
    return img;
  };
  const [x, y] = await Promise.all([load(a), load(b)]);
  const c = document.createElement("canvas");
  c.width = x.width;
  c.height = x.height;
  const g = c.getContext("2d");
  g.drawImage(x, 0, 0);
  g.globalAlpha = t;
  g.drawImage(y, 0, 0);
  return c.toDataURL("image/png").slice("data:image/png;base64,".length);
}
