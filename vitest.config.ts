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
        if (id === "\0obsidian") {
          return "export class Component {}\nexport class MarkdownView {}\nexport class Notice {}\nexport function setIcon() {}\nexport function setTooltip() {}\n";
        }
      },
    },
  ],
  test: { include: ["tests/**/*.test.ts"] },
});
