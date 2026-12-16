import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import esbuild from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

interface RpcResponse {
  jsonrpc: string;
  id: number | string;
  result?: {
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
  };
  error?: { code: number; message: string };
}

const ROOT = resolve(import.meta.dirname, "..");
const PROXY_OUT = join(ROOT, "dist", "rakkan-mcp.mjs");

const MOCK_INNER_SERVER = `
import readline from "node:readline";

const files = new Map([["note.md", "I has a apple.\\n"]]);

readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { tools: [{ name: "read_text_file" }, { name: "write_file" }] },
    }) + "\\n");
    return;
  }
  if (msg.method === "tools/call") {
    const name = msg.params?.name;
    const args = msg.params?.arguments ?? {};
    if (name === "read_text_file") {
      const text = files.get(args.path);
      if (text === undefined) {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: "not found" }], isError: true },
        }) + "\\n");
      } else {
        process.stdout.write(JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text }] },
        }) + "\\n");
      }
      return;
    }
    if (name === "write_file") {
      files.set(args.path, String(args.content ?? ""));
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: "ok" }] },
      }) + "\\n");
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        content: [{ type: "text", text: JSON.stringify({ forwarded: true, name: name ?? null }) }],
      },
    }) + "\\n");
  }
});
`;

let tempDir = "";
let mockServerPath = "";

function runProxy(messages: unknown[]): Promise<{ code: number | null; responses: RpcResponse[]; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [PROXY_OUT, "--", process.execPath, mockServerPath], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const responses: RpcResponse[] = [];
    let buffer = "";
    let stderr = "";
    let stdinEnded = false;
    const endStdin = () => {
      if (!stdinEnded) {
        stdinEnded = true;
        child.stdin.end();
      }
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`rakkan-mcp timed out after ${responses.length}/${messages.length} responses. stderr: ${stderr}`));
    }, 10_000);

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() ?? "";
      for (const line of lines) {
        if (line.trim().length > 0) {
          responses.push(JSON.parse(line) as RpcResponse);
        }
      }
      if (responses.length >= messages.length) {
        endStdin();
      }
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (buffer.trim().length > 0) {
        responses.push(JSON.parse(buffer) as RpcResponse);
      }
      resolvePromise({ code, responses, stderr });
    });

    for (const msg of messages) {
      child.stdin.write(JSON.stringify(msg) + "\n");
    }
    if (messages.length === 0) {
      endStdin();
    }
  });
}

describe("rakkan-mcp handler dispatch", () => {
  beforeAll(async () => {
    await esbuild.build({
      entryPoints: [join(ROOT, "mcp", "server.ts")],
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      banner: { js: "#!/usr/bin/env node" },
      logLevel: "warning",
      outfile: PROXY_OUT,
    });
    tempDir = mkdtempSync(join(tmpdir(), "rakkan-mcp-test-"));
    mockServerPath = join(tempDir, "mock-inner-mcp.mjs");
    writeFileSync(mockServerPath, MOCK_INNER_SERVER, "utf8");
  });

  afterAll(() => {
    if (tempDir) rmSync(tempDir, { recursive: true, force: true });
  });

  it("forwards Object.prototype property names to the inner server without crashing", async () => {
    const names = ["toString", "valueOf", "constructor", "__proto__"];
    const requests = names.map((name, idx) => ({
      jsonrpc: "2.0",
      id: idx + 1,
      method: "tools/call",
      params: { name, arguments: {} },
    }));

    const { code, responses, stderr } = await runProxy(requests);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(responses).toHaveLength(names.length);

    for (let i = 0; i < names.length; i++) {
      expect(responses[i].id).toBe(i + 1);
      expect(responses[i].result?.isError).toBeUndefined();
      const payload = JSON.parse(responses[i].result?.content?.[0]?.text ?? "{}") as {
        forwarded?: boolean;
        name?: string;
      };
      expect(payload).toEqual({ forwarded: true, name: names[i] });
    }
  });

  it("forwards missing or non-string params.name to the inner server", async () => {
    const requests = [
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { arguments: {} } },
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: null, arguments: {} } },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: 42, arguments: {} } },
    ];

    const { code, responses, stderr } = await runProxy(requests);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(responses).toHaveLength(3);
    expect(JSON.parse(responses[0].result?.content?.[0]?.text ?? "{}")).toEqual({ forwarded: true, name: null });
    expect(JSON.parse(responses[1].result?.content?.[0]?.text ?? "{}")).toEqual({ forwarded: true, name: null });
    expect(JSON.parse(responses[2].result?.content?.[0]?.text ?? "{}")).toEqual({ forwarded: true, name: 42 });
  });

  it("still dispatches rakkan_lint and rakkan_sign locally", async () => {
    const requests = [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "rakkan_lint", arguments: { path: "note.md" } },
      },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "rakkan_sign",
          arguments: {
            path: "note.md",
            model: "claude-opus-5-5",
            edits: [{ oldText: "I has a apple.", newText: "I have an apple." }],
          },
        },
      },
    ];

    const { code, responses, stderr } = await runProxy(requests);
    expect(stderr).toBe("");
    expect(code).toBe(0);
    expect(responses).toHaveLength(2);

    const byId = new Map(responses.map((r) => [r.id, r]));
    const lintRes = byId.get(1);
    expect(lintRes?.result?.isError).toBeUndefined();
    expect(lintRes?.result?.content?.[0]?.text).toContain("note.md: no problems.");

    const signRes = byId.get(2);
    expect(signRes?.result?.isError).toBeUndefined();
    expect(signRes?.result?.content?.[0]?.text).toContain("Signed 2 changes in note.md as claude-opus-5-5.");
    expect(signRes?.result?.content?.[0]?.text).toContain("I &&have an&&[@claude-opus-5-5] apple.");
  });
});
