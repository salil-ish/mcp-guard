import { parse } from "smol-toml";
import { expect, it } from "vitest";
import { mergeClientConfig } from "../src/client-config.js";

const policy = "/project/guard.config.yaml";
const workspace = "/project";
const envFile = "/private/upstream.json";

it("preserves Cursor entries and moves explicit upstream args behind the argument separator", () => {
  const input = JSON.stringify({
    extra: "keep",
    mcpServers: {
      original: { command: "node", args: ["fixture.mjs", "contains; space"], env: { FIXTURE: "secret" } },
      another: { command: "other" },
    },
  });
  const upstream = { path: envFile };
  const next = mergeClientConfig(input, "cursor", "original", policy, workspace, [], upstream)!;
  const object = JSON.parse(next);
  expect(object.extra).toBe("keep");
  expect(object.mcpServers.another).toEqual({ command: "other" });
  expect(object.mcpServers.original).toEqual({
    command: "shieldmcp",
    args: ["wrap", "--config", policy, "--workspace", workspace, "--server", "original", "--upstream-env-file", envFile, "--", "node", "fixture.mjs", "contains; space"],
  });
  expect(upstream).toEqual({ path: envFile, values: { FIXTURE: "secret" } });
  expect(mergeClientConfig(next, "cursor", "original", policy, workspace, [], { path: envFile })).toBeUndefined();
});

it("supports Claude Code stdio and preserves Codex TOML settings and inherited environment", () => {
  const claude = JSON.parse(mergeClientConfig(undefined, "claude-code", "echo", policy, workspace, ["node", "echo.mjs"], { path: envFile })!);
  expect(claude.mcpServers.echo).toMatchObject({ command: "shieldmcp", type: "stdio" });
  const toml = [
    'model = "custom"',
    'number = 9223372036854775807',
    '[mcp_servers.echo]',
    'command = "node"',
    'args = ["echo.mjs"]',
    'cwd = "./tools"',
    'env_vars = ["TOKEN"]',
    '[mcp_servers.other]',
    'url = "https://example.invalid"',
  ].join("\n");
  const codex = parse(mergeClientConfig(toml, "codex", "echo", policy, workspace, [], { path: envFile })!, { integersAsBigInt: "asNeeded" });
  expect(codex.number).toBe(9223372036854775807n);
  expect(codex).toMatchObject({ model: "custom", mcp_servers: {
    echo: { command: "shieldmcp" }, other: { url: "https://example.invalid" },
  } });
  expect((codex.mcp_servers as Record<string, unknown>).echo).not.toHaveProperty("env_vars");
  expect((codex.mcp_servers as Record<string, unknown>).echo).not.toHaveProperty("cwd");
  expect(codex.mcp_servers).toMatchObject({ echo: {
    args: ["wrap", "--config", policy, "--workspace", workspace, "--server", "echo", "--pass-env", "TOKEN", "--cwd", "./tools", "--", "node", "echo.mjs"],
  } });
});

it("rejects duplicate JSON keys, malformed configs and conflicting transport rewrites", () => {
  expect(() => mergeClientConfig('{"mcpServers":{},"mcpServers":{}}', "cursor", "echo", policy, workspace, ["node"], { path: envFile })).toThrow("parse");
  expect(() => mergeClientConfig("broken = [", "codex", "echo", policy, workspace, ["node"], { path: envFile })).toThrow("parse");
  expect(() => mergeClientConfig('{"mcpServers":{"echo":{"url":"https://example.invalid"}}}', "cursor", "echo", policy, workspace, [], { path: envFile })).toThrow("stdio");
});

it("requires manual wrapping for environment settings that affect the wrapper itself", () => {
  const input = JSON.stringify({ mcpServers: { echo: { command: "node", env: { NODE_OPTIONS: "--no-warnings" } } } });
  expect(() => mergeClientConfig(input, "cursor", "echo", policy, workspace, [], { path: envFile })).toThrow("process-control");
});
