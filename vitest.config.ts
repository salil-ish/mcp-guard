import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      "@shieldmcp/shared-types": fileURLToPath(new URL("./packages/shared-types/src/index.ts", import.meta.url)),
      "@shieldmcp/mcp-proxy": fileURLToPath(new URL("./packages/mcp-proxy/src/index.ts", import.meta.url)),
    },
  },
  test: {
    coverage: {
      include: ["src/**/*.ts", "packages/*/src/**/*.ts"],
    },
  },
});
