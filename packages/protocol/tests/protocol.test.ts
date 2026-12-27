import { describe, expect, it } from "vite-plus/test";
import { EMPTY_LEDGER, TOOL_CAPABILITIES } from "../src/index.ts";

describe("protocol constants", () => {
  it("starts with an empty versioned ledger", () => {
    expect(EMPTY_LEDGER).toEqual({ version: 1, assignments: {}, surfaces: {}, approvals: {} });
    expect(TOOL_CAPABILITIES).toEqual(["read", "write", "edit", "bash"]);
  });
});
