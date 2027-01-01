import { describe, expect, it } from "vitest";
import { parseManifest } from "../parser";

describe("parseManifest", () => {
  it("warns about malformed options instead of creating a misleading allow list", () => {
    const result = parseManifest(`---
fields:
  mood:
    type: select
    options: [calm, { value: null, label: None }]
---`);
    expect(result.parseError).toContain("mood");
    expect(result.fields?.mood?.options).toBeUndefined();
  });

  it("normalizes short options and preserves labels and descriptions", () => {
    const data = parseManifest(`---
fields:
  mood:
    type: multiselect
    options:
      - calm
      - focused
      - value: tired
        label: Tired
        description: Low energy
  score:
    type: select
    options: [0, false, { value: 2, label: Two }]
---`);
    expect(data.fields?.mood?.options).toEqual([
      { value: "calm" },
      { value: "focused" },
      { value: "tired", label: "Tired", description: "Low energy" },
    ]);
    expect(data.fields?.score?.options).toEqual([
      { value: "0" },
      { value: "false" },
      { value: "2", label: "Two" },
    ]);
  });

  it("parses valid frontmatter into ManifestData", () => {
    const raw = `---
name: book
target:
  query: '"Books/"'
fields:
  status:
    type: select
    required: true
    default: "to-read"
    options:
      - value: "📖"
        label: "In progress"
      - value: "✅"
        label: "Done"
  rating:
    type: number
    min: 1
    max: 5
---
Some body text here that should be ignored.`;

    const result = parseManifest(raw);

    expect(result.name).toBe("book");
    expect(result.target?.query).toBe('"Books/"');
    expect(result.fields?.status?.type).toBe("select");
    expect(result.fields?.status?.required).toBe(true);
    expect(result.fields?.status?.default).toBe("to-read");
    expect(Array.isArray(result.fields?.status?.options)).toBe(true);
    expect(result.fields?.rating?.min).toBe(1);
  });

  it("returns empty object for file with no frontmatter", () => {
    const result = parseManifest("Just a markdown file with no frontmatter.");
    expect(result).toEqual({});
  });

  it("returns empty object for file with empty frontmatter", () => {
    const result = parseManifest("---\n---\nBody text.");
    expect(result).toEqual({});
  });

  it("handles extends field", () => {
    const raw = `---
name: movie
extends: "schemas/resource"
fields:
  director:
    type: link
---`;
    const result = parseManifest(raw);
    expect(result.extends).toBe("schemas/resource");
    expect(result.fields?.director?.type).toBe("link");
  });

  it("handles js source in field", () => {
    const raw = `---
fields:
  author:
    type: link
    source:
      js: "return dv.pages()"
---`;
    const result = parseManifest(raw);
    expect(result.fields?.author?.source?.js).toBe("return dv.pages()");
  });

  it("parses minimal YAML with empty value as null", () => {
    const raw = `---
key:
---`;
    const result = parseManifest(raw);
    expect(result).toEqual({ key: null });
  });

  it("parses minimal YAML flow sequence", () => {
    const raw = `---
tags: [a, b, c]
---`;
    const result = parseManifest(raw);
    expect(result.tags).toEqual(["a", "b", "c"]);
  });

  it("parses array item with nested object in minimal YAML", () => {
    const raw = `---
items:
  - name: test
    value: 1
---`;
    const result = parseManifest(raw);
    expect(result.items).toEqual([{ name: "test", value: 1 }]);
  });

  it("parses empty array item followed by nested object", () => {
    const raw = `---
items:
  - 
    name: test
    value: 1
---`;
    const result = parseManifest(raw);
    expect(result.items).toEqual([{ name: "test", value: 1 }]);
  });

  it("parses array item with inline key and no extra indentation", () => {
    const raw = `---
items:
  - name: test
other: 1
---`;
    const result = parseManifest(raw);
    expect(result.items).toEqual([{ name: "test" }]);
    expect(result.other).toBe(1);
  });
});

describe("parseManifest with invalid YAML", () => {
  it("keeps fields via the fallback, drops rules and records the error", () => {
    const content = [
      "---",
      "name: broken",
      "fields:",
      "  status:",
      "    type: select",
      "rules:",
      "  - then:",
      "      set: { a: 1 }",
      "      set: { b: 2 }",
      "---",
    ].join("\n");
    const data = parseManifest(content);
    expect(data.name).toBe("broken");
    expect(data.fields?.status?.type).toBe("select");
    expect(data.rules).toBeUndefined();
    expect(typeof data.parseError).toBe("string");
    expect(data.parseError).not.toBe("");
  });
});
