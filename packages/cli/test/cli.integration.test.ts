import { execFile } from "node:child_process";
import { lstatSync, mkdirSync, readdirSync, readFileSync, symlinkSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { hashTool } from "@shieldmcp/mcp-proxy";
import { afterEach, expect, it } from "vitest";
import { stringify } from "yaml";
import { tool } from "../../mcp-proxy/test/upstream.mjs";
import { disposableRepo } from "./git-fixture.mjs";

const cli = fileURLToPath(new URL("../dist/shieldmcp.js", import.meta.url));
const fixture = fileURLToPath(new URL("../../mcp-proxy/test/stdio-server.mjs", import.meta.url));
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

function repo() {
  const fixtureRepo = disposableRepo();
  cleanup.push(fixtureRepo.dispose);
  return fixtureRepo;
}

function command(cwd: string, ...args: string[]) {
  return new Promise<{ stdout: string; stderr: string; code: number | string }>(resolve => {
    execFile(process.execPath, [cli, ...args], { cwd, timeout: 8_000 }, (error, stdout, stderr) => {
      resolve({ stdout, stderr, code: error ? error.code ?? "terminated" : 0 });
    });
  });
}

async function service(handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(() => new Promise<void>(resolve => {
    server.close(() => resolve());
    server.closeAllConnections();
  }));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function body(req: AsyncIterable<Buffer>) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString());
}

it("creates policy and backs up the existing client config without logging credentials", async () => {
  const { root, write } = repo();
  mkdirSync(join(root, ".cursor"));
  const source = '{"mcpServers":{"echo":{"command":"node","env":{"TOKEN":"fixture-secret"}}}}\n';
  write(".cursor/mcp.json", source);
  const initialized = await command(root, "init", "--server", "echo");
  expect(initialized.code).toBe(0);
  expect(initialized.stdout + initialized.stderr).not.toContain("fixture-secret");
  const backup = readdirSync(join(root, ".cursor")).find(name => name.endsWith(".bak"))!;
  expect(readFileSync(join(root, ".cursor", backup), "utf8")).toBe(source);
  expect(lstatSync(join(root, ".cursor", backup)).mode & 0o777).toBe(0o600);
  expect(readFileSync(join(root, "guard.config.yaml"), "utf8")).toContain("allowed_servers");
  const again = await command(root, "init", "--server", "echo");
  expect(again.stdout).toContain("already wrapped");
  expect(readdirSync(join(root, ".cursor")).filter(name => name.endsWith(".bak"))).toHaveLength(1);
  symlinkSync(join(root, ".cursor/mcp.json"), join(root, ".mcp.json"));
  expect((await command(root, "init", "--client", "claude-code", "--server", "echo")).code).toBe(1);
});

it("submits staged and unstaged hunks and sends SANDBOX only to the runner", async () => {
  const { root, write, git } = repo();
  write("guard.config.yaml", "sandbox: { enabled: true }");
  write("tracked", "staged secret fixture\n");
  git("add", "tracked");
  write("tracked", "unstaged fixture\n");
  const requests: unknown[] = [];
  const engine = await service(async (req, res) => {
    requests.push([req.url, await body(req)]);
    res.end(JSON.stringify({ decision: "SANDBOX", findings: [] }));
  });
  const runner = await service(async (req, res) => {
    requests.push([req.url, await body(req)]);
    res.end(JSON.stringify({ status: "completed", result: null }));
  });
  const result = await command(root, "scan-diff", "--engine", engine, "--sandbox", runner);
  expect(result).toMatchObject({ code: 0, stdout: "SANDBOX (0 findings)\nSandbox completed.\n" });
  expect(result.stderr).toBe("");
  const [[enginePath, { diff }], [runnerPath, sandbox]] = requests as [[string, { diff: string }], [string, unknown]];
  expect(enginePath).toBe("/v1/analyze/diff");
  expect(diff).toContain("+staged secret fixture");
  expect(diff).toContain("+unstaged fixture");
  expect(runnerPath).toBe("/v1/sandbox/run");
  expect(sandbox).toEqual({ type: "diff", diff });
});

it("exposes MCP over stdio, checkpoints before forwarding and confirms rollback explicitly", async () => {
  const { root, write, git } = repo();
  write("guard.config.yaml", stringify({ mcp_firewall: {
    allowed_servers: ["echo"], blocked_tools: ["hidden"], manifest: { echo: { echo: hashTool(tool) } },
  } }));
  const engine = await service((_req, res) => res.end(JSON.stringify({ decision: "ALLOW", findings: [] })));
  const manifest = await command(root, "wrap", "--server", "echo", "--print-manifest", "--", process.execPath, fixture);
  expect(manifest.code).toBe(0);
  expect(JSON.parse(manifest.stdout)).toEqual({ echo: { echo: hashTool(tool) } });
  const transport = new StdioClientTransport({
    cwd: root, command: process.execPath,
    args: [cli, "wrap", "--server", "echo", "--engine", engine, "--", process.execPath, fixture],
    stderr: "pipe",
  });
  let diagnostics = "";
  transport.stderr?.on("data", chunk => { diagnostics += chunk; });
  const client = new Client({ name: "cli-test", version: "1.0.0" });
  cleanup.push(() => client.close());
  await client.connect(transport);
  const result = await client.callTool({ name: "echo", arguments: { value: "fixture-secret" } });
  expect(result.content).toEqual([{ type: "text", text: "fixture-secret" }]);
  expect(diagnostics).not.toContain("fixture-secret");
  const ref = git("for-each-ref", "--format=%(refname)", "refs/shieldmcp").trim();
  const id = ref.replace("refs/shieldmcp/cp-", "");
  expect(id).toMatch(/^\d{13}-[a-f0-9]{32}$/);
  await client.close();
  write("tracked", "changed");
  expect((await command(root, "rollback", id)).code).toBe(1);
  expect(readFileSync(join(root, "tracked"), "utf8")).toBe("changed");
  const restored = await command(root, "rollback", id, "--yes");
  expect(restored.code).toBe(0);
  expect(restored.stdout).toContain("Recovery checkpoint");
  expect(readFileSync(join(root, "tracked"), "utf8")).toBe("base\n");
}, 12_000);
