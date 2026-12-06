import { describe, it, expect } from "vitest";
import { Guard } from "../src/index.js";

describe("package entry point", () => {
  it("exports a working Guard from the public entry point", () => {
    const verdict = new Guard().inspect("Query returned 42 rows.");
    expect(verdict.safe).toBe(true);
    expect(verdict.findings).toHaveLength(0);
  });
});
