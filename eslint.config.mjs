// The plugin is linted with Obsidian's own rules. The CLI, the MCP server, the
// build and test scripts run in Node and are not plugin code.
import { defineConfig, globalIgnores } from "eslint/config";
import obsidianmd from "eslint-plugin-obsidianmd";

export default defineConfig([
  globalIgnores([
    "node_modules",
    "dist",
    "main.js",
    "esbuild.config.mjs",
    "vitest.config.ts",
    "cli",
    "mcp",
    "scripts",
    "tests",
    "skills",
    "clipper",
    "pandoc",
    "demo-vault",
    "docs",
    "handoff-*",
  ]),
  ...obsidianmd.configs.recommended,
  {
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ["eslint.config.*"],
        },
      },
    },
  },
]);
