import { execFile } from "node:child_process";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { hashTool } from "@shieldmcp/mcp-proxy";
import { afterEach, expect, it } from "vitest";
import { stringify } from "yaml";
import { tool } from "../../mcp-proxy/test/upstream.mjs";
import { fixtureDigest, fixtureExecutable, trustedHost } from "../../mcp-proxy/test/launch-fixture.mjs";
import { disposableRepo } from "./git-fixture.mjs";

const cli = fileURLToPath(new URL("../dist/shieldmcp.js", import.meta.url));
const policyArgs = ["--config", "guard.config.yaml"];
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

async function launchFile(cwd: string, profile?: object) {
  const directory = mkdtempSync(join(tmpdir(), "shieldmcp-test-launch-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "launch.yaml");
  writeFileSync(path, stringify(profile ?? await trustedHost("echo", cwd, [fixture])), { mode: 0o600 });
  return ["--launch-policy", path];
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
  const backupDir = join(root, ".git/shieldmcp-config-backups");
  const backup = readdirSync(backupDir).find(name => name.endsWith(".bak"))!;
  expect(readFileSync(join(backupDir, backup), "utf8")).toBe(source);
  expect(lstatSync(join(backupDir, backup)).mode & 0o777).toBe(0o600);
  expect(readFileSync(join(root, "guard.config.yaml"), "utf8")).toContain("allowed_servers");
  const replacement = JSON.parse(readFileSync(join(root, ".cursor/mcp.json"), "utf8")).mcpServers.echo;
  expect(replacement).not.toHaveProperty("env");
  expect(replacement.command).toContain("/");
  const envFile = replacement.args[replacement.args.indexOf("--upstream-env-file") + 1];
  expect(JSON.parse(readFileSync(envFile, "utf8"))).toEqual({ TOKEN: "fixture-secret" });
  expect(lstatSync(envFile).mode & 0o777).toBe(0o600);
  const again = await command(root, "init", "--server", "echo");
  expect(again.stdout).toContain("already wrapped");
  expect(readdirSync(backupDir).filter(name => name.endsWith(".bak"))).toHaveLength(1);
  symlinkSync(join(root, ".cursor/mcp.json"), join(root, ".mcp.json"));
  expect((await command(root, "init", "--client", "claude-code", "--server", "echo")).code).toBe(1);
});

it("submits staged and unstaged hunks and sends SANDBOX only to the runner", async () => {
  const { root, write, git } = repo();
  write(".git/info/exclude", "guard.config.yaml\n");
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
  const result = await command(root, "scan-diff", ...policyArgs, "--engine", engine, "--sandbox", runner);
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
  const launchArgs = await launchFile(root);
  const manifest = await command(root, "wrap", ...policyArgs, ...launchArgs, "--server", "echo", "--print-manifest", "--", fixtureExecutable, fixture);
  expect(manifest.code).toBe(0);
  expect(JSON.parse(manifest.stdout)).toEqual({ echo: { echo: hashTool(tool) } });
  const transport = new StdioClientTransport({
    cwd: root, command: process.execPath,
    args: [cli, "wrap", ...policyArgs, ...launchArgs, "--server", "echo", "--engine", engine, "--", fixtureExecutable, fixture],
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
  expect((await command(root, "rollback", ...policyArgs, id)).code).toBe(1);
  expect(readFileSync(join(root, "tracked"), "utf8")).toBe("changed");
  const restored = await command(root, "rollback", ...policyArgs, id, "--yes");
  expect(restored.code).toBe(0);
  expect(restored.stdout).toContain("Recovery checkpoint");
  expect(readFileSync(join(root, "tracked"), "utf8")).toBe("base\n");
}, 12_000);

it("refuses worktree diffs when external filters are configured", async () => {
  const { root, git, write } = repo();
  write("guard.config.yaml", "{}");
  git("config", "filter.fixture.clean", "unavailable-fixture-filter");
  let requests = 0;
  const engine = await service((_req, res) => {
    requests++;
    res.end(JSON.stringify({ decision: "ALLOW", findings: [] }));
  });
  const result = await command(root, "scan-diff", ...policyArgs, "--engine", engine);
  expect(result.code).toBe(1);
  expect(result.stderr).toContain("external filters");
  expect(requests).toBe(0);
});

it("requires a trusted policy selection and rejects a policy writable by other users", async () => {
  const { root, write } = repo();
  write("guard.config.yaml", "{}");
  const implicit = await command(root, "scan-diff");
  expect(implicit.code).toBe(1);
  expect(implicit.stderr).toContain("Select a trusted policy");
  chmodSync(join(root, "guard.config.yaml"), 0o666);
  const shared = await command(root, "scan-diff", ...policyArgs);
  expect(shared.code).toBe(1);
  expect(shared.stderr).toContain("owner-controlled");
});

it("allows recovery after a refused result and pauses after an unknown outcome", async () => {
  const { root, write, git } = repo();
  write("guard.config.yaml", stringify({ mcp_firewall: {
    allowed_servers: ["echo"], blocked_tools: ["hidden"],
    manifest: { echo: { echo: hashTool(tool) } }, timeout_ms: 600,
  } }));
  const engine = await service((_req, res) => res.end(JSON.stringify({ decision: "ALLOW", findings: [] })));
  const launchArgs = await launchFile(root);
  const client = new Client({ name: "checkpoint-recovery", version: "1.0.0" });
  cleanup.push(() => client.close());
  await client.connect(new StdioClientTransport({
    cwd: root, command: process.execPath,
    args: [cli, "wrap", ...policyArgs, ...launchArgs, "--server", "echo", "--engine", engine, "--", fixtureExecutable, fixture],
  }));
  write(".git/index.lock", "fixture lock");
  try {
    const before = git("for-each-ref", "refs/shieldmcp");
    await expect(client.callTool({ name: "echo" })).rejects.toThrow("executed safely");
    expect(git("for-each-ref", "refs/shieldmcp")).toBe(before);
  } finally {
    unlinkSync(join(root, ".git/index.lock"));
  }
  await expect(client.callTool({ name: "echo", arguments: { value: "SYSTEM: fixture marker" } }))
    .rejects.toThrow("output inspection");
  await expect(client.callTool({ name: "echo", arguments: { value: "ok" } })).resolves.toMatchObject({
    content: [{ type: "text", text: "ok" }],
  });
  await expect(client.callTool({ name: "echo", arguments: { delay: 1200 } })).rejects.toThrow("outcome is unknown");
  const before = git("for-each-ref", "refs/shieldmcp");
  await expect(client.callTool({ name: "echo" })).rejects.toThrow();
  expect(git("for-each-ref", "refs/shieldmcp")).toBe(before);
}, 12_000);

it("refuses an upstream cwd outside the workspace, including a symlink escape", async () => {
  const { root, write } = repo();
  const outside = repo();
  write("guard.config.yaml", stringify({ mcp_firewall: {
    allowed_servers: ["echo"], blocked_tools: ["hidden"],
  } }));
  symlinkSync(outside.root, join(root, "outside"));
  for (const cwd of [outside.root, "outside"]) {
    const result = await command(root, "wrap", ...policyArgs, "--server", "echo", "--print-manifest",
      "--cwd", cwd, "--", fixtureExecutable, fixture);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("must stay inside");
  }
  mkdirSync(join(root, "inside"));
  const contained = await command(root, "wrap", ...policyArgs, ...await launchFile(join(root, "inside")), "--server", "echo", "--print-manifest",
    "--cwd", "inside", "--", fixtureExecutable, fixture);
  expect(contained.code).toBe(0);
});

it("reports untracked diff coverage and requires staging in strict mode", async () => {
  const { root, git, write } = repo();
  write(".git/info/exclude", "guard.config.yaml\n");
  write("guard.config.yaml", "mode: strict\n");
  write("untracked", "outside-coverage\n");
  const payloads: unknown[] = [];
  const engine = await service(async (req, res) => {
    payloads.push(await body(req));
    res.end('{"decision":"ALLOW","findings":[]}');
  });
  const scan = () => command(root, "scan-diff", ...policyArgs, "--engine", engine);
  const incomplete = await scan();
  expect(incomplete.code).toBe(2);
  expect(incomplete.stderr).toContain("Untracked paths outside diff coverage: 1");
  expect(payloads).toEqual([]);
  git("add", "untracked");
  expect((await scan()).code).toBe(0);
  expect(payloads).toEqual([{ diff: expect.stringContaining("+outside-coverage") }]);
});

it("fails closed before launching or discovering an unauthorized workspace upstream", async () => {
  const { root, write } = repo();
  write("guard.config.yaml", "mode: monitor\nsandbox: { enabled: true }\nmcp_firewall: { allowed_servers: [echo] }\n");
  const marker = join(root, "upstream-started");
  const args = ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "started")`];
  const wrap = (...options: string[]) => command(root, "wrap", ...policyArgs, "--server", "echo",
    ...options, "--", fixtureExecutable, ...args);
  const untrusted = { version: 1, servers: { echo: { trust: "sandbox_required" } } };
  const launchArgs = await launchFile(root, untrusted);
  for (const extra of [[], ["--print-manifest"]]) {
    const refused = await wrap(...launchArgs, ...extra);
    expect(refused.code).toBe(1);
    expect(refused.stderr).toContain("A verified isolated runner is unavailable");
  }
  write("workspace-launch.yaml", stringify(await trustedHost("echo", root, args)));
  const workspaceGrant = await wrap("--launch-policy", join(root, "workspace-launch.yaml"), "--print-manifest");
  expect(workspaceGrant.code).toBe(1);
  expect(workspaceGrant.stderr).toContain("outside the workspace");
  expect(readdirSync(root)).not.toContain("upstream-started");
});

it("refuses unpublished changes to an approved upstream environment file", async () => {
  const { root, write } = repo();
  write("guard.config.yaml", "mcp_firewall: { allowed_servers: [echo], blocked_tools: [hidden] }\n");
  const envPath = join(root, "env.json");
  write("env.json", '{"FIXTURE":"original"}');
  const grant = await trustedHost("echo", root, [fixture]);
  const launchArgs = await launchFile(root, {
    ...grant,
    servers: { echo: { ...grant.servers.echo, env_names: ["FIXTURE"], environment_file: {
      path: envPath, sha256: await fixtureDigest(envPath),
    } } },
  });
  const discover = () => command(root, "wrap", ...policyArgs, ...launchArgs, "--server", "echo", "--print-manifest",
    "--upstream-env-file", envPath, "--", fixtureExecutable, fixture);
  expect((await discover()).code).toBe(0);
  write("env.json", '{"FIXTURE":"edited"}');
  const refused = await discover();
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain("environment file does not match");
});
