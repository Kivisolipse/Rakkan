import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    {
      name: "obsidian-stub",
      enforce: "pre",
      resolveId(id) {
        if (id === "obsidian") return "\0obsidian";
      },
      load(id) {
        if (id === "\0obsidian") return "export class Component {}";
      },
    },
  ],
  test: { include: ["tests/**/*.test.ts"] },
});
