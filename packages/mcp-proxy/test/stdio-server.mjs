import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { upstream } from "./upstream.mjs";

await upstream().connect(new StdioServerTransport());
