import { describe, expect, it } from "vitest";
import { colorCss } from "../src/cm6/colors";
import { handsCss, loadHands } from "../src/cm6/hands";
import { DEFAULT_PDF, escapeStyleContent, exportPdf } from "../src/obsidian/pdf";
import { publishCss } from "../src/obsidian/publish";
import { DEFAULT_SETTINGS } from "../src/obsidian/settings";

const COLOR_CANARY = '<span data-rk-canary="color"></span>';
const HANDS_CANARY = '<span data-rk-canary="hands"></span>';
const CSS_INJECT_CANARY = "body { --rk-injected: 1; }";

describe("CSS export security", () => {
  it("escapes case-insensitive closing style sequences in escapeStyleContent", () => {
    expect(escapeStyleContent("body { color: red; }")).toBe("body { color: red; }");
    expect(escapeStyleContent(`a </style>${COLOR_CANARY}<style>`)).not.toMatch(/<\/style/i);
    expect(escapeStyleContent("a </STYLE> b </Style > c")).not.toMatch(/<\/style/i);
    expect(escapeStyleContent("a </style>")).toBe("a \\3c /style>");
  });

  it("blocks style breakouts and CSS injection in colorCss, handsCss, and publishCss", () => {
    const cCss = colorCss({
      ...DEFAULT_SETTINGS,
      colors: { claude: { light: `#000; } ${CSS_INJECT_CANARY} </style>${COLOR_CANARY}<style>body { color: #000`, dark: "#000" } },
      extraPrefixes: [{ prefix: "bad", family: `x { } ${CSS_INJECT_CANARY}` }],
    });
    const loadedHands = loadHands({
      enabled: true,
      groups: { default: { human: { stack: `serif; } </style>${HANDS_CANARY}<style>` }, ai: { stack: "" }, quote: { stack: "" } } },
    });
    const hCss = handsCss(loadedHands, { langGroups: true });
    const pubCss = publishCss(
      {
        ...DEFAULT_SETTINGS,
        colors: { claude: { light: `#000; } ${CSS_INJECT_CANARY}`, dark: "#000" } },
        hands: loadedHands,
      },
      {
        evil: { key: "evil", kind: "human", color: `#000; } ${CSS_INJECT_CANARY}` },
      },
      "",
    );

    for (const out of [cCss, hCss, pubCss]) {
      expect(out).not.toMatch(/<\/style/i);
      expect(out).not.toContain(COLOR_CANARY);
      expect(out).not.toContain(HANDS_CANARY);
      expect(out).not.toContain(CSS_INJECT_CANARY);
    }
  });

  it("prevents closing style breakouts in mobile exportHtml output even with hostile CSS", async () => {
    const created: Array<{ path: string; content: string }> = [];
    const fakeNode = () => ({
      innerHTML: "",
      style: { length: 0, item: () => "", getPropertyValue: () => "" },
      getAttribute: () => null,
      createDiv: (): unknown => fakeNode(),
      createEl: (): unknown => fakeNode(),
      querySelector: () => null,
      querySelectorAll: () => [],
      remove: () => {},
    });
    const fakeHolder = fakeNode();
    const prevDoc = (globalThis as Record<string, unknown>).activeDocument;
    const prevWin = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).activeDocument = {
      body: { createDiv: () => fakeHolder },
    };
    (globalThis as Record<string, unknown>).window = {
      setTimeout: (fn: () => void) => {
        fn();
        return 0;
      },
    };

    try {
      const app = {
        vault: {
          getAbstractFileByPath: () => null,
          create: async (path: string, content: string) => {
            created.push({ path, content });
          },
        },
      };
      const file = { path: "note.md", basename: "note", parent: { path: "/" } };
      const maliciousColors = {
        ...DEFAULT_SETTINGS,
        colors: { claude: { light: `#000; } ${CSS_INJECT_CANARY} </style>${COLOR_CANARY}<style>body { color: #000`, dark: "#000" } },
        extraPrefixes: [],
      };
      const loadedHands = loadHands({
        enabled: true,
        groups: { default: { human: { stack: `serif; } </style>${HANDS_CANARY}<style>` }, ai: { stack: "" }, quote: { stack: "" } } },
      });
      await exportPdf(
        app as never,
        file as never,
        "hello",
        { ...DEFAULT_PDF, content: "plain" },
        {
          styles: () => ({ ...DEFAULT_SETTINGS, authors: {} }),
          colors: () => maliciousColors,
          hands: {
            prepare: async () => {},
            noteLang: () => {},
            page: () => ({ cls: "rk-hands", css: handsCss(loadedHands, { langGroups: true }) }),
          },
        },
        `/* plugin css </STYLE>${COLOR_CANARY} */`,
      );
      expect(created).toHaveLength(1);
      const html = created[0].content;
      const styleStart = html.indexOf("<style>");
      const styleEnd = html.indexOf("</style>");
      expect(styleStart).toBeGreaterThan(-1);
      expect(styleEnd).toBeGreaterThan(styleStart);
      const styleBody = html.slice(styleStart + "<style>".length, styleEnd);
      // Only the real closing </style> terminates the style block; no unescaped </style inside.
      expect(styleBody).not.toMatch(/<\/style/i);
      expect(html).not.toContain(CSS_INJECT_CANARY);
      expect(html).not.toContain(HANDS_CANARY);
      // The closing style tag in plugin css was escaped, so it remains inside <style> rather than breaking out.
      expect(html.slice(styleEnd + "</style>".length)).not.toContain(COLOR_CANARY);
    } finally {
      (globalThis as Record<string, unknown>).activeDocument = prevDoc;
      (globalThis as Record<string, unknown>).window = prevWin;
    }
  });
});
