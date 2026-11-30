// The README pictures of Hands, from demo-vault:
//   docs/images/hands-{en,zh}-{light,dark}.png, the main picture: one window, the note
//     as the earlier screenshots show it (colours, Hands off) on one side of a line
//     between two paragraphs, and with Hands on, AI text and quotes underlined, on the other;
//   docs/images/hands-fonts-{en,zh}-{light,dark}.png: the note with Hands on, a line of
//     each kind of author led out to the name of its typeface, to stand beside the
//     earlier screenshot.
//
// Runs Obsidian as scripts/obsidian.mjs does. The fonts are those installed on the
// machine; the Chinese pictures expect LXGW WenKai.
//
// Usage: npm run build && node scripts/hands-shots.mjs [path to Obsidian]
import { copyFileSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { demoObsidian, sleep } from "./obsidian.mjs";

/** The window, in CSS pixels, as in the earlier screenshots; captured at twice that. */
const WIDTH = 1080;
const HEIGHT = 640;
const SCALE = 2;
/** The picture, in pixels, and where the window starts, as in the earlier screenshots. */
const FRAME = { width: 2448, height: 1536, y: 128 };

/**
 * Each note: where the two halves meet (after this many paragraphs), whether the
 * colours are above, and the names written beside each kind of author.
 */
const SHOTS = [
  { lang: "zh", note: "赤壁赋.md", after: 2, colourFirst: true, names: { human: ["楷体", "人写"], ai: ["黑体", "AI"], quote: ["宋体", "引文"] } },
  { lang: "en", note: "April.md", after: 2, colourFirst: false, names: { human: ["Serif", "You"], ai: ["Sans-serif", "AI"], quote: ["Book face", "Quote"] } },
];
/** The two states: the settings of the earlier screenshots, and Hands with underlines. */
const COLOUR = { mode: "review", aiStyle: "color", quoteStyle: "color", familyStyle: { claude: "rainbow" }, hands: false };
const HANDS = { mode: "review", aiStyle: "underline", quoteStyle: "underline", familyStyle: {}, hands: true };

const UI = "system-ui, -apple-system, 'Segoe UI', 'Microsoft YaHei UI', sans-serif";
const STYLE = {
  light: {
    base: "#fbf7fa",
    glows: [
      [0.02, 0.55, 0.45, "232, 140, 110", 0.6],
      [0.5, -0.05, 0.4, "236, 170, 205", 0.55],
      [1.0, 0.5, 0.45, "150, 140, 232", 0.55],
      [0.5, 1.05, 0.45, "214, 128, 196", 0.5],
    ],
    shadow: "rgba(60, 30, 60, 0.22)",
    edge: "rgba(0, 0, 0, 0.08)",
    ink: "rgba(32, 20, 32, 0.88)",
    muted: "rgba(40, 24, 40, 0.5)",
    halo: "rgba(255, 255, 255, 0.9)",
    seam: "rgba(0, 0, 0, 0.16)",
    knob: "#ffffff",
    icon: "rgba(40, 24, 40, 0.6)",
    ui: UI,
  },
  dark: {
    base: "#110c11",
    glows: [
      [0.02, 0.55, 0.45, "150, 62, 30", 0.55],
      [0.5, -0.05, 0.4, "120, 40, 90", 0.45],
      [1.0, 0.5, 0.45, "92, 52, 150", 0.5],
      [0.5, 1.05, 0.45, "130, 36, 72", 0.5],
    ],
    shadow: "rgba(0, 0, 0, 0.6)",
    edge: "rgba(255, 255, 255, 0.08)",
    ink: "rgba(255, 255, 255, 0.88)",
    muted: "rgba(255, 255, 255, 0.52)",
    halo: "rgba(0, 0, 0, 0.4)",
    seam: "rgba(255, 255, 255, 0.2)",
    knob: "#2a2a2a",
    icon: "rgba(255, 255, 255, 0.7)",
    ui: UI,
  },
};

const obsidian = await demoObsidian({
  obsidian: process.argv[2],
  settings: { language: "zh", hands: { enabled: false, bodyText: true } },
  appearance: { baseFontSize: 17 },
  // The note's title as the Chinese screenshot shows it, and a language for the English one.
  prepare: (vault) => {
    copyFileSync(join(vault, "Red Cliff.md"), join(vault, "赤壁赋.md"));
    rmSync(join(vault, "Red Cliff.md"));
    writeFileSync(join(vault, "April.md"), `---\nlang: en\n---\n\n${readFileSync(join(vault, "April.md"), "utf8")}`);
  },
});

/** Apply a state's settings, redraw, capture the window and measure the note. */
async function capture(state) {
  await obsidian.configure(state);
  await sleep(1200);
  return { png: await obsidian.screenshot(), m: await obsidian.call(measure) };
}

try {
  for (const { lang, note, after, colourFirst, names } of SHOTS) {
    await obsidian.language(lang);
    await obsidian.viewport(WIDTH, HEIGHT, SCALE);
    await obsidian.open(note, "preview");
    for (const scheme of ["light", "dark"]) {
      await obsidian.theme(scheme);
      const colour = await capture(COLOUR);
      const hands = await capture(HANDS);
      const style = STYLE[scheme];

      // The halves meet between two paragraphs, where both states have the same gap.
      const cut = hands.m.gaps[after - 1];
      if (cut === undefined || Math.abs(colour.m.gaps[after - 1] - cut) > 2) throw new Error(`${note}: the paragraphs do not line up after ${after}`);
      const [top, bottom] = colourFirst ? [colour.png, hands.png] : [hands.png, colour.png];
      const from = hands.m.ribbon;
      const main = await obsidian.call(compose, { kind: "splice", frame: FRAME, style, top, bottom, cut, from, handle: Math.round((from + hands.m.left) / 2) });
      save(`docs/images/hands-${lang}-${scheme}.png`, main);

      const rows = ["human", "ai", "quote"].map((k) => ({ ...hands.m.rows[k], kind: names[k][0], role: names[k][1] })).sort((a, b) => a.y - b.y);
      const fonts = await obsidian.call(compose, { kind: "fonts", frame: FRAME, style, shot: hands.png, rows });
      save(`docs/images/hands-fonts-${lang}-${scheme}.png`, fonts);
    }
  }
} finally {
  await obsidian.close();
}

function save(out, b64) {
  writeFileSync(out, Buffer.from(b64, "base64"));
  console.log(out);
}

/**
 * In the page, in device pixels: the gaps between paragraphs, the left edge of the
 * text and of the ribbon, and for each kind of author the middle and the end of a
 * line of it, its font and its underline.
 */
function measure() {
  const dpr = devicePixelRatio;
  const px = (v) => Math.round(v * dpr);
  const sizer = document.querySelector(".workspace-leaf.mod-active .markdown-reading-view .markdown-preview-sizer");
  const skip = ".markdown-preview-pusher, .mod-header, .mod-footer, .mod-frontmatter, .inline-title, .metadata-container, .rk-sig";
  const blocks = [...sizer.children]
    .filter((el) => !el.matches(skip) && el.getBoundingClientRect().height > 0)
    .map((el) => el.firstElementChild ?? el);
  const rects = blocks.map((el) => el.getBoundingClientRect());
  const gaps = rects.slice(1).map((r, i) => px((rects[i].bottom + r.top) / 2));

  /** The first visible character in el that passes the test. */
  const first = (el, test = () => true) => {
    const walk = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    for (let n = walk.nextNode(); n; n = walk.nextNode()) {
      const i = n.data.search(/\S/);
      if (i < 0 || n.parentElement.closest(skip) || !test(n)) continue;
      const range = document.createRange();
      range.setStart(n, i);
      range.setEnd(n, i + 1);
      const r = range.getBoundingClientRect();
      if (r.height > 0) return { node: n, rect: r };
    }
    return null;
  };
  /** A kind of author: the line its first character is on, as far as the line's text goes. */
  const row = (hit, decorated) => {
    if (!hit) throw new Error("the note has no visible text of each kind of author");
    const mid = hit.rect.top + hit.rect.height / 2;
    const block = blocks.find((b) => b.contains(hit.node)) ?? hit.node.parentElement;
    const range = document.createRange();
    range.selectNodeContents(block);
    const end = Math.max(...[...range.getClientRects()].filter((r) => Math.abs(r.top + r.height / 2 - mid) < 6).map((r) => r.right));
    const font = getComputedStyle(hit.node.parentElement);
    const deco = getComputedStyle(decorated ?? hit.node.parentElement);
    return {
      y: px(mid),
      end: px(end),
      font: font.fontFamily,
      weight: font.fontWeight,
      line: deco.textDecorationLine.includes("underline") ? deco.textDecorationColor : null,
    };
  };
  const ai = [...sizer.querySelectorAll(".rk-ai")].sort((a, b) => b.textContent.length - a.textContent.length)[0];
  // A quote's first span can be empty.
  const quote = [...sizer.querySelectorAll(".rk-quote")].find((el) => first(el));
  return {
    gaps,
    left: px(Math.min(...rects.map((r) => r.left))),
    ribbon: px(document.querySelector(".workspace-ribbon.mod-left")?.getBoundingClientRect().right ?? 0),
    rows: {
      human: row(first(sizer, (n) => !n.parentElement.closest(".rk-ai, .rk-quote"))),
      ai: row(first(ai), ai),
      quote: row(first(quote), quote),
    },
  };
}

/** In the page: the picture, on the background of the earlier screenshots. */
async function compose(s) {
  const W = s.frame.width;
  const H = s.frame.height;
  const S = s.style;
  const load = async (png) => {
    const img = new Image();
    img.src = "data:image/png;base64," + png;
    await img.decode();
    return img;
  };
  const c = document.createElement("canvas");
  c.width = W;
  c.height = H;
  const g = c.getContext("2d");
  g.fillStyle = S.base;
  g.fillRect(0, 0, W, H);
  for (const [x, y, r, rgb, a] of S.glows) {
    const grad = g.createRadialGradient(x * W, y * H, 0, x * W, y * H, r * W);
    grad.addColorStop(0, `rgba(${rgb}, ${a})`);
    // To the same colour, transparent: towards transparent black the glow would go grey.
    grad.addColorStop(1, `rgba(${rgb}, 0)`);
    g.fillStyle = grad;
    g.fillRect(0, 0, W, H);
  }
  /** A window: shadow, rounded corners, a hairline edge; paint draws inside it. */
  const frame = (x, y, w, h, paint) => {
    const radius = 24;
    g.save();
    g.shadowColor = S.shadow;
    g.shadowBlur = 80;
    g.shadowOffsetY = 24;
    g.beginPath();
    g.roundRect(x, y, w, h, radius);
    g.fillStyle = "#000";
    g.fill();
    g.restore();
    g.save();
    g.beginPath();
    g.roundRect(x, y, w, h, radius);
    g.clip();
    paint();
    g.restore();
    g.beginPath();
    g.roundRect(x + 1, y + 1, w - 2, h - 2, radius);
    g.lineWidth = 2;
    g.strokeStyle = S.edge;
    g.stroke();
  };

  if (s.kind === "splice") {
    // One window, two states, joined by a line with a handle, as a comparison slider.
    const [top, bottom] = await Promise.all([load(s.top), load(s.bottom)]);
    const w = top.width;
    const h = top.height;
    const x = Math.round((W - w) / 2);
    const y = s.frame.y;
    frame(x, y, w, h, () => {
      g.drawImage(top, 0, 0, w, s.cut, x, y, w, s.cut);
      g.drawImage(bottom, 0, s.cut, w, h - s.cut, x, y + s.cut, w, h - s.cut);
      g.fillStyle = S.seam;
      g.fillRect(x + s.from, y + s.cut - 2, w - s.from, 4);
      const hx = x + s.handle;
      const hy = y + s.cut;
      const r = 30;
      g.save();
      g.shadowColor = S.shadow;
      g.shadowBlur = 24;
      g.shadowOffsetY = 6;
      g.beginPath();
      g.arc(hx, hy, r, 0, 2 * Math.PI);
      g.fillStyle = S.knob;
      g.fill();
      g.restore();
      g.beginPath();
      g.arc(hx, hy, r - 1.5, 0, 2 * Math.PI);
      g.lineWidth = 3;
      g.strokeStyle = S.seam;
      g.stroke();
      g.beginPath();
      g.moveTo(hx - 9, hy - 5);
      g.lineTo(hx, hy - 14);
      g.lineTo(hx + 9, hy - 5);
      g.moveTo(hx - 9, hy + 5);
      g.lineTo(hx, hy + 14);
      g.lineTo(hx + 9, hy + 5);
      g.lineWidth = 4;
      g.lineCap = "round";
      g.lineJoin = "round";
      g.strokeStyle = S.icon;
      g.stroke();
    });
    return c.toDataURL("image/png").slice("data:image/png;base64,".length);
  }

  // The window, and to its right the name of each typeface, in that typeface, led from its line.
  const img = await load(s.shot);
  const big = 76;
  const small = 36;
  const kindFont = (r) => `${r.weight} ${big}px ${r.font}`;
  const roleFont = `500 ${small}px ${S.ui}`;
  const sized = s.rows.map((r) => {
    g.font = kindFont(r);
    const kw = g.measureText(r.kind).width;
    g.font = roleFont;
    return { ...r, kw, w: kw + 20 + g.measureText(r.role).width };
  });
  const margin = 110;
  const gap = 90;
  const ww = Math.round(W - 2 * margin - gap - Math.max(...sized.map((r) => r.w)));
  const k = ww / img.width;
  const wh = Math.round(img.height * k);
  const x = margin;
  const y = Math.round((H - wh) / 2);
  frame(x, y, ww, wh, () => g.drawImage(img, x, y, ww, wh));
  const labelX = x + ww + gap;
  let prev = -Infinity;
  for (const r of sized) {
    const cy = y + r.y * k;
    const ly = Math.max(cy, prev + 110);
    prev = ly;
    const dx = x + r.end * k + 28;
    g.beginPath();
    g.moveTo(dx, cy);
    if (ly !== cy) g.lineTo(x + ww + 16, cy);
    g.lineTo(labelX - 28, ly);
    g.lineWidth = 2;
    g.strokeStyle = S.muted;
    g.stroke();
    g.beginPath();
    g.arc(dx, cy, 13, 0, 2 * Math.PI);
    g.fillStyle = S.halo;
    g.fill();
    g.beginPath();
    g.arc(dx, cy, 8, 0, 2 * Math.PI);
    g.fillStyle = S.ink;
    g.fill();
    const base = ly + big * 0.36;
    g.textBaseline = "alphabetic";
    g.font = kindFont(r);
    g.fillStyle = S.ink;
    g.fillText(r.kind, labelX, base);
    if (r.line) {
      g.fillStyle = r.line;
      g.fillRect(labelX, base + 18, r.kw, 6);
    }
    g.font = roleFont;
    g.fillStyle = S.muted;
    g.fillText(r.role, labelX + r.kw + 20, base);
  }
  return c.toDataURL("image/png").slice("data:image/png;base64,".length);
}
