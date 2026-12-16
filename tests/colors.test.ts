import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { colorCss, colorVars, DEFAULT_COLORS, familyStyle, styleVars } from "../src/cm6/colors";

const settings = { colors: { gpt: { light: "#111111", dark: "#222222" } }, extraPrefixes: [{ prefix: "ernie", family: "ernie" }] };

describe("colours", () => {
  it("maps every built-in family in styles.css, as the exported stylesheet does", () => {
    const css = readFileSync("styles.css", "utf8");
    const rules = colorCss({ colors: {}, extraPrefixes: [] }).split("\n").slice(2);
    expect(rules).toHaveLength(Object.keys(DEFAULT_COLORS).length);
    for (const rule of rules) expect(css).toContain(rule);
  });

  it("sets each family's colours for the theme, the user's own first", () => {
    const light = colorVars(settings, false);
    const dark = colorVars(settings, true);
    expect(light["--rk-c-claude"]).toBe(DEFAULT_COLORS.claude.light);
    expect(dark["--rk-c-claude"]).toBe(DEFAULT_COLORS.claude.dark);
    expect(light["--rk-c2-gemini"]).toBe(DEFAULT_COLORS.gemini.light2);
    expect([light["--rk-c-gpt"], light["--rk-c2-gpt"], dark["--rk-c-gpt"]]).toEqual(["#111111", "#111111", "#222222"]);
    // Every built-in family has a gradient: its second colour differs from its first.
    const plain = { colors: {}, extraPrefixes: [] };
    for (const dk of [false, true]) {
      const v = colorVars(plain, dk);
      for (const id of Object.keys(DEFAULT_COLORS)) expect(v[`--rk-c2-${id}`]).not.toBe(v[`--rk-c-${id}`]);
    }
    // A colour the user set with a second one ends its gradient there.
    const own = colorVars({ ...settings, colors: { claude: { light: "#111111", dark: "#222222", light2: "#333333", dark2: "#444444" } } }, true);
    expect([own["--rk-c-claude"], own["--rk-c2-claude"]]).toEqual(["#222222", "#444444"]);
    // A family added in the settings takes the generic colour until given its own.
    expect(light["--rk-c-ernie"]).toBe(DEFAULT_COLORS.generic.light);
  });

  it("reads an inline style back as properties", () => {
    expect(styleVars(familyStyle("ernie"))).toEqual({ "--rk-c": "var(--rk-c-ernie)", "--rk-c2": "var(--rk-c2-ernie)" });
    expect(styleVars(undefined)).toEqual({});
  });

  it("rejects invalid hex colours and unsafe family identifiers, falling back to defaults", () => {
    const payload = '#000; } body { --rk-injected: 1; } </style><span data-rk-canary="color"></span><style>body { color: #000';
    const unsafe = {
      colors: {
        claude: { light: payload, dark: "rgb(0,0,0)", light2: "red; }", dark2: "#abc" },
        gpt: { light: "#123", dark: "#456789" },
      },
      extraPrefixes: [
        { prefix: "ok", family: "my-family-2" },
        { prefix: "bad", family: 'evil { color: red } </style><script>' },
      ],
      writingStrength: "0.5; } body { color: red }" as unknown as number,
      sourceOpacity: Number.NaN,
    };
    const light = colorVars(unsafe, false);
    const dark = colorVars(unsafe, true);
    expect(light["--rk-c-claude"]).toBe(DEFAULT_COLORS.claude.light);
    expect(light["--rk-c2-claude"]).toBe(DEFAULT_COLORS.claude.light2);
    expect(dark["--rk-c-claude"]).toBe(DEFAULT_COLORS.claude.dark);
    expect(dark["--rk-c2-claude"]).toBe("#abc");
    expect(light["--rk-c-gpt"]).toBe("#123");
    expect(dark["--rk-c-gpt"]).toBe("#456789");
    expect(light["--rk-writing-strength"]).toBe("0.35");
    expect(light["--rk-source-opacity"]).toBe("0.72");
    expect(light["--rk-c-my-family-2"]).toBe(DEFAULT_COLORS.generic.light);
    expect(familyStyle('evil } </style>')).toBe("");

    const css = colorCss(unsafe);
    expect(css).not.toContain("</style>");
    expect(css).not.toContain("data-rk-canary");
    expect(css).not.toContain("--rk-injected");
    expect(css).not.toContain("evil");
    expect(css).toContain(".rk-fam-my-family-2");
  });
});
