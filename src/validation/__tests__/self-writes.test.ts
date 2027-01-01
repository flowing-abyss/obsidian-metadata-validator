import type { TFile } from "obsidian";
import { describe, expect, it } from "vitest";
import { SelfWrites } from "../self-writes";

describe("SelfWrites", () => {
  it("matches the expected result only once, even after a rename", () => {
    const file = { path: "a.md" } as TFile;
    const writes = new SelfWrites();
    writes.mark(file, "fixed");
    file.path = "b.md";
    expect(writes.consume(file, "fixed")).toBe(true);
    expect(writes.consume(file, "fixed")).toBe(false);
  });

  it("never swallows a user edit coalesced with the plugin write", () => {
    const file = { path: "a.md" } as TFile;
    const writes = new SelfWrites();
    writes.mark(file, "fixed");
    expect(writes.consume(file, "other")).toBe(false);
    expect(writes.consume(file, "fixed")).toBe(false);
  });

  it("expires even an exact match", () => {
    let now = 0;
    const file = { path: "a.md" } as TFile;
    const writes = new SelfWrites(1000, () => now);
    writes.mark(file, "fixed");
    now = 1500;
    expect(writes.consume(file, "fixed")).toBe(false);
  });
});
