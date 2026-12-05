import { describe, it, expect } from "vitest";
import { classifyFileSize, FileSize } from "$lib/editor/large-file";

describe("classifyFileSize", () => {
  it("classifies by the 1MB Large and 3.5MB read-only Huge boundaries", () => {
    const MB = 1024 * 1024;
    for (const [bytes, expected] of [
      [0, FileSize.Normal],
      [100, FileSize.Normal],
      [512 * 1024, FileSize.Normal],
      [MB - 1, FileSize.Normal],
      [MB, FileSize.Large],
      [MB + 1, FileSize.Large],
      [3.5 * MB - 1, FileSize.Large],
      [3.5 * MB, FileSize.Huge],
      [10 * MB, FileSize.Huge],
      [100 * MB, FileSize.Huge],
    ] as const) {
      expect.soft(classifyFileSize(bytes), `${bytes} bytes`).toBe(expected);
    }
  });
});
