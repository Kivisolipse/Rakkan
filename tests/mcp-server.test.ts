import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import esbuild from "esbuild";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: {
    content?: Array<{ type: string; text?: string }>;
    isError?: boolean;
    tools?: Array<{ name: string }>;
    [key: string]: unknown;
  };
  error?: { code: number; message: string };
}

const MOCK_FS_SERVER = `
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";

const root = path.resolve(process.argv[2]);
const logFile = process.argv[3];

function logCall(name, args) {
  if (logFile) fs.appendFileSync(logFile, JSON.stringify({ name, args }) + "\\n");
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\\n");
}

function ok(id, text) {
  send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });
}

function fail(id, text) {
  send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text }], isError: true } });
}

function resolveTarget(p) {
  return path.isAbsolute(p) ? p : path.resolve(root, p);
}

readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  const handle = (m) => {
    if (m.method === "initialize") {
      send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mock-fs", version: "1.0.0" } } });
      return;
    }
    if (m.method === "tools/list") {
      send({
        jsonrpc: "2.0",
        id: m.id,
        result: {
          tools: [
            { name: "read_text_file" },
            { name: "read_file" },
            { name: "read_multiple_files" },
            { name: "write_file" },
            { name: "edit_file" },
            { name: "move_file" },
            { name: "delete_file" },
            { name: "list_directory" },
            { name: "directory_tree" },
            { name: "search_files" },
          ],
        },
      });
      return;
    }
    if (m.method === "tools/call") {
      const name = m.params?.name;
      const args = m.params?.arguments ?? {};
      logCall(name, args);
      try {
        if (name === "read_text_file" || name === "read_file") {
          ok(m.id, fs.readFileSync(resolveTarget(args.path), "utf8"));
        } else if (name === "read_multiple_files") {
          const texts = (args.paths ?? []).map((p) => p + ":\\n" + fs.readFileSync(resolveTarget(p), "utf8"));
          ok(m.id, texts.join("\\n---\\n"));
        } else if (name === "write_file") {
          const target = resolveTarget(args.path);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, args.content, "utf8");
          ok(m.id, "wrote " + args.path);
        } else if (name === "edit_file") {
          const target = resolveTarget(args.path);
          let txt = fs.readFileSync(target, "utf8");
          for (const e of args.edits ?? []) txt = txt.replace(e.oldText, e.newText);
          fs.writeFileSync(target, txt, "utf8");
          ok(m.id, "edited " + args.path);
        } else if (name === "move_file") {
          fs.renameSync(resolveTarget(args.source), resolveTarget(args.destination));
          ok(m.id, "moved");
        } else if (name === "delete_file") {
          fs.unlinkSync(resolveTarget(args.path));
          ok(m.id, "deleted");
        } else if (name === "list_directory") {
          const entries = fs.readdirSync(resolveTarget(args.path ?? "."), { withFileTypes: true });
          const lines = entries.map((e) => (e.isDirectory() ? "[DIR] " : "[FILE] ") + e.name);
          ok(m.id, lines.join("\\n"));
        } else if (name === "directory_tree") {
          const build = (dir) =>
            fs.readdirSync(dir, { withFileTypes: true }).map((e) =>
              e.isDirectory()
                ? { name: e.name, type: "directory", children: build(path.join(dir, e.name)) }
                : { name: e.name, type: "file" },
            );
          ok(m.id, JSON.stringify(build(resolveTarget(args.path ?? ".")), null, 2));
        } else if (name === "search_files") {
          const results = [];
          const walk = (dir, rel) => {
            for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
              const nextRel = rel ? rel + "/" + e.name : e.name;
              if (e.isDirectory()) walk(path.join(dir, e.name), nextRel);
              else if (!args.pattern || nextRel.includes(args.pattern)) results.push(nextRel);
            }
          };
          walk(resolveTarget(args.path ?? "."), "");
          ok(m.id, results.join("\\n"));
        } else {
          fail(m.id, "unknown tool: " + name);
        }
      } catch (err) {
        fail(m.id, err instanceof Error ? err.message : String(err));
      }
    }
  };
  if (Array.isArray(msg)) {
    for (const item of msg) handle(item);
  } else {
    handle(msg);
  }
});
`;

class McpClient {
  private proc: ChildProcessWithoutNullStreams;
  private queue: Array<unknown> = [];
  private waiters: Array<(msg: unknown) => void> = [];

  constructor(bundlePath: string, flags: string[], mockScript: string, vaultDir: string, logFile: string, cwd: string) {
    this.proc = spawn(process.execPath, [bundlePath, ...flags, "--", process.execPath, mockScript, vaultDir, logFile], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
    });
    readline.createInterface({ input: this.proc.stdout, crlfDelay: Infinity }).on("line", (line) => {
      if (!line.trim()) return;
      const parsed = JSON.parse(line) as unknown;
      const waiter = this.waiters.shift();
      if (waiter) waiter(parsed);
      else this.queue.push(parsed);
    });
  }

  sendRaw(payload: unknown): void {
    this.proc.stdin.write(JSON.stringify(payload) + "\n");
  }

  nextMessage(timeoutMs = 5000): Promise<unknown> {
    if (this.queue.length > 0) return Promise.resolve(this.queue.shift()!);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Timed out waiting for MCP response")), timeoutMs);
      this.waiters.push((msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
    });
  }

  async request(payload: unknown): Promise<unknown> {
    this.sendRaw(payload);
    return this.nextMessage();
  }

  async close(): Promise<void> {
    this.proc.stdin.end();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.proc.kill("SIGKILL");
        resolve();
      }, 2000);
      this.proc.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

describe("rakkan-mcp proxy policy enforcement", () => {
  let buildDir: string;
  let bundlePath: string;
  let mockScript: string;
  let workDir: string;
  let vaultDir: string;
  let logFile: string;
  let activeClients: McpClient[] = [];

  beforeAll(async () => {
    buildDir = fs.mkdtempSync(path.join(os.tmpdir(), "rakkan-mcp-build-"));
    bundlePath = path.join(buildDir, "rakkan-mcp.mjs");
    mockScript = path.join(buildDir, "mock-fs-mcp.mjs");
    fs.writeFileSync(mockScript, MOCK_FS_SERVER, "utf8");
    await esbuild.build({
      entryPoints: [path.resolve("mcp/server.ts")],
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      outfile: bundlePath,
    });
  });

  afterAll(() => {
    fs.rmSync(buildDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), "rakkan-mcp-work-"));
    vaultDir = path.join(workDir, "vault");
    logFile = path.join(workDir, "child-calls.jsonl");
    fs.mkdirSync(path.join(vaultDir, "private", "diary"), { recursive: true });
    fs.writeFileSync(path.join(vaultDir, "private", "canary.md"), "TOP_SECRET_CANARY\n", "utf8");
    fs.writeFileSync(path.join(vaultDir, "private", "diary", "canary.md"), "DIARY_SECRET_CANARY\n", "utf8");
    fs.writeFileSync(path.join(vaultDir, "note.md"), "Original human prose.\n", "utf8");
    fs.writeFileSync(path.join(vaultDir, "config.json"), '{"ok":true}\n', "utf8");
    fs.symlinkSync(path.join(vaultDir, "private", "canary.md"), path.join(vaultDir, "link-to-private.md"));
    fs.symlinkSync(path.join(vaultDir, "private"), path.join(vaultDir, "link-to-private-dir"));
    activeClients = [];
  });

  afterEach(async () => {
    for (const c of activeClients) await c.close();
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  function spawnProxy(flags: string[]): McpClient {
    // Pass relative "vault" from workDir, matching the CLI invocation in the spec.
    const client = new McpClient(bundlePath, flags, mockScript, "vault", logFile, workDir);
    activeClients.push(client);
    return client;
  }

  function childCalls(): Array<{ name: string; args: Record<string, unknown> }> {
    if (!fs.existsSync(logFile)) return [];
    return fs
      .readFileSync(logFile, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as { name: string; args: Record<string, unknown> });
  }

  it("blocks all five bypass vectors from the verification spec", async () => {
    const client = spawnProxy(["--keep-human", "--deny-dir", "private"]);

    // 1. Inner read_text_file on denied directory
    const r1 = (await client.request({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "read_text_file", arguments: { path: "private/canary.md" } },
    })) as JsonRpcMessage;
    expect(r1.id).toBe(1);
    expect(r1.result?.isError).toBe(true);
    expect(childCalls().filter((c) => c.name === "read_text_file" && c.args.path === "private/canary.md")).toHaveLength(0);

    // 2. Inner write_file overwriting human text under --keep-human
    const r2 = (await client.request({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "write_file", arguments: { path: "note.md", content: "overwritten-human-text" } },
    })) as JsonRpcMessage;
    expect(r2.id).toBe(2);
    expect(r2.result?.isError).toBe(true);
    expect(fs.readFileSync(path.join(vaultDir, "note.md"), "utf8")).toBe("Original human prose.\n");
    expect(childCalls().filter((c) => c.name === "write_file")).toHaveLength(0);

    // 3. JSON-RPC batch array targeting denied directory
    const r3 = (await client.request([
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "read_text_file", arguments: { path: "private/canary.md" } },
      },
    ])) as JsonRpcMessage[];
    expect(Array.isArray(r3)).toBe(true);
    expect(r3[0].id).toBe(3);
    expect(r3[0].result?.isError).toBe(true);
    expect(childCalls().filter((c) => c.name === "read_text_file" && c.args.path === "private/canary.md")).toHaveLength(0);

    // 4. rakkan_lint on symlink pointing into denied directory
    const r4 = (await client.request({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "rakkan_lint", arguments: { path: "link-to-private.md" } },
    })) as JsonRpcMessage;
    expect(r4.id).toBe(4);
    expect(r4.result?.isError).toBe(true);
    expect(childCalls().filter((c) => c.args.path === "link-to-private.md")).toHaveLength(0);

    // 5. Multi-segment --deny-dir private/diary
    const client2 = spawnProxy(["--deny-dir", "private/diary"]);
    const r5 = (await client2.request({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "rakkan_lint", arguments: { path: "private/diary/canary.md" } },
    })) as JsonRpcMessage;
    expect(r5.id).toBe(5);
    expect(r5.result?.isError).toBe(true);
    expect(childCalls().filter((c) => c.args.path === "private/diary/canary.md")).toHaveLength(0);
  });

  it("blocks denied paths across read_file, write_file, edit_file, move_file, and read_multiple_files", async () => {
    const client = spawnProxy(["--deny-dir", "private"]);

    const deniedCalls = [
      { name: "read_file", arguments: { path: "private/canary.md" } },
      { name: "write_file", arguments: { path: "link-to-private-dir/new.md", content: "hi" } },
      { name: "edit_file", arguments: { path: "Private/canary.md", edits: [{ oldText: "TOP", newText: "X" }] } },
      { name: "move_file", arguments: { source: "note.md", destination: "private/moved.md" } },
      { name: "move_file", arguments: { source: "private/canary.md", destination: "leaked.md" } },
      { name: "read_multiple_files", arguments: { paths: ["note.md", "private/canary.md"] } },
    ];

    for (let i = 0; i < deniedCalls.length; i++) {
      const res = (await client.request({
        jsonrpc: "2.0",
        id: 100 + i,
        method: "tools/call",
        params: deniedCalls[i],
      })) as JsonRpcMessage;
      expect(res.result?.isError).toBe(true);
    }
    expect(childCalls()).toHaveLength(0);
  });

  it("enforces --keep-human on edit_file and move_file while allowing human-preserving write_file and new files", async () => {
    const client = spawnProxy(["--keep-human"]);

    // edit_file on existing Markdown note is rejected with instruction to use rakkan_sign
    const editRes = (await client.request({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: { name: "edit_file", arguments: { path: "note.md", edits: [{ oldText: "Original", newText: "Changed" }] } },
    })) as JsonRpcMessage;
    expect(editRes.result?.isError).toBe(true);
    expect(editRes.result?.content?.[0]?.text).toContain("rakkan_sign");

    // move_file on Markdown note is rejected with instruction to use rakkan_sign
    const moveRes = (await client.request({
      jsonrpc: "2.0",
      id: 11,
      method: "tools/call",
      params: { name: "move_file", arguments: { source: "note.md", destination: "moved.md" } },
    })) as JsonRpcMessage;
    expect(moveRes.result?.isError).toBe(true);
    expect(moveRes.result?.content?.[0]?.text).toContain("rakkan_sign");

    // write_file preserving all human text succeeds
    const preserveRes = (await client.request({
      jsonrpc: "2.0",
      id: 12,
      method: "tools/call",
      params: { name: "write_file", arguments: { path: "note.md", content: "Original human prose.\n&&Added by AI.&&[@gpt-5]\n" } },
    })) as JsonRpcMessage;
    expect(preserveRes.result?.isError).toBeUndefined();
    expect(fs.readFileSync(path.join(vaultDir, "note.md"), "utf8")).toContain("Added by AI.");

    // write_file creating a brand-new note succeeds
    const newFileRes = (await client.request({
      jsonrpc: "2.0",
      id: 13,
      method: "tools/call",
      params: { name: "write_file", arguments: { path: "brand-new.md", content: "&&Fresh note&&[@gpt-5]\n" } },
    })) as JsonRpcMessage;
    expect(newFileRes.result?.isError).toBeUndefined();
    expect(fs.readFileSync(path.join(vaultDir, "brand-new.md"), "utf8")).toBe("&&Fresh note&&[@gpt-5]\n");
  });

  it("rejects write_file re-attributing human text as AI under --keep-human", async () => {
    const client = spawnProxy(["--keep-human"]);

    const inlineWrapRes = (await client.request({
      jsonrpc: "2.0",
      id: 40,
      method: "tools/call",
      params: { name: "write_file", arguments: { path: "note.md", content: "&&Original human prose.&&[@gpt-5]\n" } },
    })) as JsonRpcMessage;
    expect(inlineWrapRes.result?.isError).toBe(true);
    expect(fs.readFileSync(path.join(vaultDir, "note.md"), "utf8")).toBe("Original human prose.\n");

    const blockWrapRes = (await client.request({
      jsonrpc: "2.0",
      id: 41,
      method: "tools/call",
      params: { name: "write_file", arguments: { path: "note.md", content: "&& GPT (gpt-5)\n\nOriginal human prose.\n\n&&\n" } },
    })) as JsonRpcMessage;
    expect(blockWrapRes.result?.isError).toBe(true);
    expect(fs.readFileSync(path.join(vaultDir, "note.md"), "utf8")).toBe("Original human prose.\n");
    expect(childCalls().filter((c) => c.name === "write_file")).toHaveLength(0);
  });

  it("blocks extensionless symlinks pointing to Markdown notes for edit_file, move_file, and delete_file under --keep-human", async () => {
    fs.symlinkSync(path.join(vaultDir, "note.md"), path.join(vaultDir, "alias"));
    const client = spawnProxy(["--keep-human"]);

    const editRes = (await client.request({
      jsonrpc: "2.0",
      id: 50,
      method: "tools/call",
      params: { name: "edit_file", arguments: { path: "alias", edits: [{ oldText: "Original", newText: "Changed" }] } },
    })) as JsonRpcMessage;
    expect(editRes.result?.isError).toBe(true);

    const moveSrcRes = (await client.request({
      jsonrpc: "2.0",
      id: 51,
      method: "tools/call",
      params: { name: "move_file", arguments: { source: "alias", destination: "other" } },
    })) as JsonRpcMessage;
    expect(moveSrcRes.result?.isError).toBe(true);

    const moveDstRes = (await client.request({
      jsonrpc: "2.0",
      id: 52,
      method: "tools/call",
      params: { name: "move_file", arguments: { source: "config.json", destination: "alias" } },
    })) as JsonRpcMessage;
    expect(moveDstRes.result?.isError).toBe(true);

    const deleteRes = (await client.request({
      jsonrpc: "2.0",
      id: 53,
      method: "tools/call",
      params: { name: "delete_file", arguments: { path: "alias" } },
    })) as JsonRpcMessage;
    expect(deleteRes.result?.isError).toBe(true);

    expect(fs.readFileSync(path.join(vaultDir, "note.md"), "utf8")).toBe("Original human prose.\n");
    expect(childCalls()).toHaveLength(0);
  });

  it("filters denied entries from list_directory, directory_tree, and search_files", async () => {
    const client = spawnProxy(["--deny-dir", "private"]);

    const listRes = (await client.request({
      jsonrpc: "2.0",
      id: 20,
      method: "tools/call",
      params: { name: "list_directory", arguments: { path: "." } },
    })) as JsonRpcMessage;
    const listText = listRes.result?.content?.[0]?.text ?? "";
    expect(listText).toContain("note.md");
    expect(listText).not.toContain("private");
    expect(listText).not.toContain("link-to-private.md");

    const treeRes = (await client.request({
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name: "directory_tree", arguments: { path: "." } },
    })) as JsonRpcMessage;
    const treeText = treeRes.result?.content?.[0]?.text ?? "";
    expect(treeText).toContain("note.md");
    expect(treeText).not.toContain("private");

    const searchRes = (await client.request({
      jsonrpc: "2.0",
      id: 22,
      method: "tools/call",
      params: { name: "search_files", arguments: { path: ".", pattern: ".md" } },
    })) as JsonRpcMessage;
    const searchText = searchRes.result?.content?.[0]?.text ?? "";
    expect(searchText).toContain("note.md");
    expect(searchText).not.toContain("canary.md");
  });

  it("preserves normal rakkan_sign, rakkan_lint, non-denied reads, and mixed batches", async () => {
    const client = spawnProxy(["--keep-human", "--deny-dir", "private"]);

    // Normal non-denied read
    const readRes = (await client.request({
      jsonrpc: "2.0",
      id: 30,
      method: "tools/call",
      params: { name: "read_text_file", arguments: { path: "note.md" } },
    })) as JsonRpcMessage;
    expect(readRes.result?.isError).toBeUndefined();
    expect(readRes.result?.content?.[0]?.text).toBe("Original human prose.\n");

    // Normal rakkan_lint
    const lintRes = (await client.request({
      jsonrpc: "2.0",
      id: 31,
      method: "tools/call",
      params: { name: "rakkan_lint", arguments: { path: "note.md" } },
    })) as JsonRpcMessage;
    expect(lintRes.result?.isError).toBeUndefined();
    expect(lintRes.result?.content?.[0]?.text).toContain("no problems");

    // Normal rakkan_sign adding AI words without deleting human text
    const signRes = (await client.request({
      jsonrpc: "2.0",
      id: 32,
      method: "tools/call",
      params: {
        name: "rakkan_sign",
        arguments: {
          path: "note.md",
          model: "claude-opus-5-5",
          edits: [{ oldText: "Original human prose.", newText: "Original human prose. Added sentence." }],
        },
      },
    })) as JsonRpcMessage;
    expect(signRes.result?.isError).toBeUndefined();
    expect(fs.readFileSync(path.join(vaultDir, "note.md"), "utf8")).toContain("&&Added sentence.&&[@claude-opus-5-5]");

    // Mixed batch: one allowed call + one denied call
    const batchRes = (await client.request([
      { jsonrpc: "2.0", id: 33, method: "tools/call", params: { name: "read_text_file", arguments: { path: "note.md" } } },
      { jsonrpc: "2.0", id: 34, method: "tools/call", params: { name: "read_text_file", arguments: { path: "private/canary.md" } } },
    ])) as JsonRpcMessage[];
    expect(batchRes).toHaveLength(2);
    expect(batchRes[0].id).toBe(33);
    expect(batchRes[0].result?.isError).toBeUndefined();
    expect(batchRes[1].id).toBe(34);
    expect(batchRes[1].result?.isError).toBe(true);
  });
});
