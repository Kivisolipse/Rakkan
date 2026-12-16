import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import readline from "node:readline";
import esbuild from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

interface ToolCallResult {
  content: Array<{ type: string; text?: string }>;
  isError?: boolean;
}

interface JsonRpcResponse {
  jsonrpc: string;
  id: number | string;
  result?: ToolCallResult;
  error?: { code: number; message: string };
}

const ROOT = resolve(import.meta.dirname, "..");

const MOCK_FS_SERVER = `
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import readline from "node:readline";

const root = process.argv[2];
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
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
    const { name, arguments: args } = msg.params;
    const file = join(root, args.path);
    if (name === "read_text_file") {
      const text = readFileSync(file, "utf8");
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text }] },
      }) + "\\n");
      return;
    }
    if (name === "write_file") {
      writeFileSync(file, args.content, "utf8");
      process.stdout.write(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { content: [{ type: "text", text: "ok" }] },
      }) + "\\n");
      return;
    }
  }
});
`;

class McpHarness {
  private child: ChildProcessWithoutNullStreams;
  private pending = new Map<number, (msg: JsonRpcResponse) => void>();
  private nextId = 0;

  constructor(bundlePath: string, mockPath: string, vaultDir: string, flags: string[]) {
    this.child = spawn(process.execPath, [bundlePath, ...flags, "--", process.execPath, mockPath, vaultDir], {
      stdio: ["pipe", "pipe", "pipe"],
    });
    readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity }).on("line", (line) => {
      const msg = JSON.parse(line) as JsonRpcResponse;
      const resolvePending = typeof msg.id === "number" ? this.pending.get(msg.id) : undefined;
      if (resolvePending && typeof msg.id === "number") {
        this.pending.delete(msg.id);
        resolvePending(msg);
      }
    });
  }

  callSign(path: string, edits: Array<{ oldText: string; newText: string }>, model = "test-model"): Promise<ToolCallResult> {
    const id = ++this.nextId;
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        rejectPromise(new Error("timed out waiting for rakkan_sign response"));
      }, 5000);
      this.pending.set(id, (msg) => {
        clearTimeout(timer);
        if (msg.error) rejectPromise(new Error(msg.error.message));
        else resolvePromise(msg.result!);
      });
      this.child.stdin.write(
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          method: "tools/call",
          params: { name: "rakkan_sign", arguments: { path, model, edits } },
        }) + "\n",
      );
    });
  }

  async close(): Promise<void> {
    this.child.stdin.end();
    await new Promise<void>((resolvePromise) => {
      if (this.child.exitCode !== null) resolvePromise();
      else this.child.once("exit", () => resolvePromise());
    });
  }
}

describe("rakkan-mcp --keep-human with astral Unicode", () => {
  let workDir: string;
  let bundlePath: string;
  let mockPath: string;
  let mcp: McpHarness;

  beforeAll(async () => {
    workDir = mkdtempSync(join(tmpdir(), "rakkan-mcp-test-"));
    bundlePath = join(workDir, "rakkan-mcp.mjs");
    mockPath = join(workDir, "mock-fs.mjs");
    await esbuild.build({
      entryPoints: [resolve("mcp/server.ts")],
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      logLevel: "silent",
      outfile: bundlePath,
    });
    writeFileSync(mockPath, MOCK_FS_SERVER, "utf8");
    mcp = new McpHarness(bundlePath, mockPath, workDir, ["--keep-human"]);
  });

  afterAll(async () => {
    await mcp?.close();
    if (workDir) rmSync(workDir, { recursive: true, force: true });
  });

  it("rejects replacing human text preceded by AI-authored emojis", async () => {
    const note = `&&${"😀".repeat(18)}&& human-marker-text`;
    const file = join(workDir, "ai-emojis.md");
    writeFileSync(file, note, "utf8");

    const res = await mcp.callSign("ai-emojis.md", [{ oldText: "human-marker-text", newText: "replaced-by-ai" }]);
    expect(res.isError).toBe(true);
    expect(res.content[0]?.text).toContain("17 human-written characters");
    expect(readFileSync(file, "utf8")).toBe(note);
  });

  it("counts each human-authored emoji as one character and rejects deleting it", async () => {
    const note = "😀 human";
    const file = join(workDir, "human-emoji.md");
    writeFileSync(file, note, "utf8");

    const deleteEmoji = await mcp.callSign("human-emoji.md", [{ oldText: "😀 human", newText: "human" }]);
    expect(deleteEmoji.isError).toBe(true);
    expect(deleteEmoji.content[0]?.text).toContain("1 human-written character.");
    expect(readFileSync(file, "utf8")).toBe(note);

    const deleteAfterEmoji = await mcp.callSign("human-emoji.md", [{ oldText: "human", newText: "robot" }]);
    expect(deleteAfterEmoji.isError).toBe(true);
    expect(deleteAfterEmoji.content[0]?.text).toContain("5 human-written characters");
    expect(readFileSync(file, "utf8")).toBe(note);
  });

  it("rejects deleting or replacing human text with CJK Extension B characters", async () => {
    const aiPrefix = "&&𠀀𠀁𠀂𠀃𠀄𠀅&& 𪛖human";
    const file = join(workDir, "cjk-ext-b.md");
    writeFileSync(file, aiPrefix, "utf8");

    const replaceAll = await mcp.callSign("cjk-ext-b.md", [{ oldText: "𪛖human", newText: "ai" }]);
    expect(replaceAll.isError).toBe(true);
    expect(replaceAll.content[0]?.text).toContain("6 human-written characters");
    expect(readFileSync(file, "utf8")).toBe(aiPrefix);

    const deleteAstralOnly = await mcp.callSign("cjk-ext-b.md", [{ oldText: "𪛖human", newText: "human" }]);
    expect(deleteAstralOnly.isError).toBe(true);
    expect(deleteAstralOnly.content[0]?.text).toContain("1 human-written character.");
    expect(readFileSync(file, "utf8")).toBe(aiPrefix);
  });

  it("allows prepending astral AI text next to unchanged human text", async () => {
    const note = "human-marker-text";
    const file = join(workDir, "prepend-astral.md");
    writeFileSync(file, note, "utf8");

    const res = await mcp.callSign("prepend-astral.md", [{ oldText: "human-marker-text", newText: "😀😀𠀀 human-marker-text" }]);
    expect(res.isError).toBeFalsy();
    expect(readFileSync(file, "utf8")).toBe("&&😀😀𠀀&&[@test-model] human-marker-text");
  });

  it("allows editing AI-authored astral text while leaving human text unchanged", async () => {
    const note = "&&😀😀𠀀&&[@test-model] 𪛖human";
    const file = join(workDir, "edit-ai-astral.md");
    writeFileSync(file, note, "utf8");

    const res = await mcp.callSign("edit-ai-astral.md", [{ oldText: "😀😀𠀀", newText: "🎉𠀁" }]);
    expect(res.isError).toBeFalsy();
    expect(readFileSync(file, "utf8")).toBe("&&🎉𠀁&&[@test-model] 𪛖human");
  });
});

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

describe("rakkan-mcp handler dispatch", () => {
  let tempDir = "";
  let proxyOut = "";
  let mockServerPath = "";

  function runProxy(messages: unknown[]): Promise<{ code: number | null; responses: JsonRpcResponse[]; stderr: string }> {
    return new Promise((resolvePromise, reject) => {
      const child = spawn(process.execPath, [proxyOut, "--", process.execPath, mockServerPath], {
        stdio: ["pipe", "pipe", "pipe"],
      });
      const responses: JsonRpcResponse[] = [];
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
            responses.push(JSON.parse(line) as JsonRpcResponse);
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
          responses.push(JSON.parse(buffer) as JsonRpcResponse);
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

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), "rakkan-mcp-dispatch-test-"));
    proxyOut = join(tempDir, "rakkan-mcp.mjs");
    mockServerPath = join(tempDir, "mock-inner-mcp.mjs");
    await esbuild.build({
      entryPoints: [join(ROOT, "mcp", "server.ts")],
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      banner: { js: "#!/usr/bin/env node" },
      logLevel: "warning",
      outfile: proxyOut,
    });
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
