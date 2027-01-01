import { parse } from "smol-toml";
import { expect, it } from "vitest";
import { mergeClientConfig } from "../src/client-config.js";

const policy = "/project/guard.config.yaml";
const workspace = "/project";

it("preserves Cursor entries and moves explicit upstream args behind the argument separator", () => {
  const input = JSON.stringify({
    extra: "keep",
    mcpServers: {
      original: { command: "node", args: ["fixture.mjs", "contains; space"], env: { FIXTURE: "secret" } },
      another: { command: "other" },
    },
  });
  const next = mergeClientConfig(input, "cursor", "original", policy, workspace, [])!;
  const object = JSON.parse(next);
  expect(object.extra).toBe("keep");
  expect(object.mcpServers.another).toEqual({ command: "other" });
  expect(object.mcpServers.original).toEqual({
    command: "shieldmcp", env: { FIXTURE: "secret" },
    args: ["wrap", "--config", policy, "--workspace", workspace, "--server", "original", "--pass-env", "FIXTURE", "--", "node", "fixture.mjs", "contains; space"],
  });
  expect(mergeClientConfig(next, "cursor", "original", policy, workspace, [])).toBeUndefined();
});

it("supports Claude Code stdio and preserves Codex TOML settings and inherited environment", () => {
  const claude = JSON.parse(mergeClientConfig(undefined, "claude-code", "echo", policy, workspace, ["node", "echo.mjs"])!);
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
  const codex = parse(mergeClientConfig(toml, "codex", "echo", policy, workspace, [])!, { integersAsBigInt: "asNeeded" });
  expect(codex.number).toBe(9223372036854775807n);
  expect(codex).toMatchObject({ model: "custom", mcp_servers: {
    echo: { command: "shieldmcp", cwd: "./tools", env_vars: ["TOKEN"] }, other: { url: "https://example.invalid" },
  } });
  expect(codex.mcp_servers).toMatchObject({ echo: {
    args: ["wrap", "--config", policy, "--workspace", workspace, "--server", "echo", "--pass-env", "TOKEN", "--cwd", "./tools", "--", "node", "echo.mjs"],
  } });
});

it("rejects duplicate JSON keys, malformed configs and conflicting transport rewrites", () => {
  expect(() => mergeClientConfig('{"mcpServers":{},"mcpServers":{}}', "cursor", "echo", policy, workspace, ["node"])).toThrow("parse");
  expect(() => mergeClientConfig("broken = [", "codex", "echo", policy, workspace, ["node"])).toThrow("parse");
  expect(() => mergeClientConfig('{"mcpServers":{"echo":{"url":"https://example.invalid"}}}', "cursor", "echo", policy, workspace, [])).toThrow("stdio");
});
