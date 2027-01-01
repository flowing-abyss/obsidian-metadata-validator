import type { App, TFile } from "obsidian";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { bumpSourceRevision, resolveSource, resolveSourceWithStatus } from "../source-resolver";

// Resolved sources are memoised per vault revision; every test starts from a fresh vault.
beforeEach(() => bumpSourceRevision());

type MockTFile = TFile;

function makeTFile(path: string): MockTFile {
  const dotIndex = path.lastIndexOf(".");
  const basename = dotIndex >= 0 ? path.slice(path.lastIndexOf("/") + 1, dotIndex) : path;
  const extension = dotIndex >= 0 ? path.slice(dotIndex + 1) : "";
  return { path, basename, extension } as unknown as MockTFile;
}

function makeApp(files: Array<{ path: string; tags: string[]; fm: Record<string, unknown> }>): App {
  const tfiles = files.map((f) => makeTFile(f.path));

  return {
    vault: { getMarkdownFiles: () => tfiles },
    metadataCache: {
      getFileCache: (f: TFile) => {
        const found = files.find((x) => x.path === f.path);
        if (!found) return null;
        return {
          frontmatter: found.fm,
          tags: found.tags.map((tag) => ({ tag, position: {} })),
        };
      },
    },
  } as unknown as App;
}

function makeAppWithDataview(
  files: Array<{ path: string; tags: string[]; fm: Record<string, unknown> }>
): App {
  const app = makeApp(files) as unknown as Record<string, unknown>;
  app.plugins = {
    plugins: {
      dataview: {
        api: {
          page: () => null,
        },
      },
    },
  };
  return app as unknown as App;
}

describe("resolveSource", () => {
  it("preserves descriptions from note metadata and grouped JavaScript results", async () => {
    const app = makeAppWithDataview([
      { path: "People/Alice.md", tags: [], fm: { description: "  Writes books.  " } },
      { path: "People/Bob.md", tags: [], fm: { description: { invalid: true } } },
    ]);
    const notes = await resolveSource({ folder: "People/" }, app, null);
    expect(notes[0]?.description).toBe("Writes books.");
    expect(notes[1]?.description).toBeUndefined();
    const grouped = await resolveSource(
      {
        js: `return [{ group: "People", type: "select", options: [{ value: "Alice", description: "Writes books." }] }];`,
      },
      app,
      null,
      true
    );
    expect(grouped[0]).toMatchObject({
      value: "Alice",
      description: "Writes books.",
      group: "People",
      type: "select",
    });
  });
  it("filters by folder", async () => {
    const app = makeApp([
      { path: "People/Alice.md", tags: [], fm: {} },
      { path: "People/Bob.md", tags: [], fm: {} },
      { path: "Books/Dune.md", tags: [], fm: {} },
    ]);

    const result = await resolveSource({ folder: "People/" }, app, null, true);
    expect(result.map((r) => r.value).sort()).toEqual(["Alice", "Bob"]);
  });

  it("matches scalar frontmatter tags and inline tags with either tag spelling", async () => {
    const app = makeApp([
      { path: "Notes/A.md", tags: [], fm: { tags: "person" } },
      { path: "Notes/B.md", tags: ["#person"], fm: {} },
      { path: "Notes/C.md", tags: [], fm: { tags: "personal" } },
    ]);
    for (const source of [{ tag: "person" }, { tag: "#person" }, { query: "#person" }]) {
      expect((await resolveSource(source, app, null)).map((r) => r.value)).toEqual(["A", "B"]);
    }
  });

  it("does not cache a resolution that finished after the vault changed", async () => {
    const note = { path: "Notes/A.md", tags: ["#person"], fm: {} };
    const app = makeApp([note]);
    const source = { query: "#person" };
    const pending = resolveSource(source, app, null);
    note.tags = [];
    bumpSourceRevision();
    await pending;
    expect(await resolveSource(source, app, null)).toEqual([]);
  });

  it("filters by tag", async () => {
    const app = makeApp([
      { path: "Notes/A.md", tags: ["#person"], fm: {} },
      { path: "Notes/B.md", tags: ["#book"], fm: {} },
    ]);

    const result = await resolveSource({ tag: "#person" }, app, null, true);
    expect(result.map((r) => r.value)).toEqual(["A"]);
  });

  it("filters by frontmatter property", async () => {
    const app = makeApp([
      {
        path: "People/Alice.md",
        tags: [],
        fm: { type: "person", active: "true" },
      },
      { path: "People/Bob.md", tags: [], fm: { type: "org" } },
    ]);

    const result = await resolveSource({ property: { type: "person" } }, app, null, true);
    expect(result.map((r) => r.value)).toEqual(["Alice"]);
  });

  it("combines folder + property with AND", async () => {
    const app = makeApp([
      { path: "People/Alice.md", tags: [], fm: { type: "person" } },
      { path: "People/Corp.md", tags: [], fm: { type: "org" } },
      { path: "Books/Some.md", tags: [], fm: { type: "person" } },
    ]);

    const result = await resolveSource(
      { folder: "People/", property: { type: "person" } },
      app,
      null,
      true
    );
    expect(result.map((r) => r.value)).toEqual(["Alice"]);
  });

  it("supports grouped JS source output", async () => {
    const app = makeAppWithDataview([]);

    const result = await resolveSource(
      {
        js: `
          return [
            {
              group: "Status",
              type: "select",
              options: [
                { value: "draft", label: "Draft" },
                { value: "published", label: "Published" }
              ]
            },
            {
              group: "Category",
              type: "multiselect",
              options: [
                { value: "dev", label: "Dev" }
              ]
            }
          ];
        `,
      },
      app,
      null,
      true
    );

    expect(result).toEqual([
      { value: "draft", label: "Draft", group: "Status", type: "select" },
      {
        value: "published",
        label: "Published",
        group: "Status",
        type: "select",
      },
      { value: "dev", label: "Dev", group: "Category", type: "multiselect" },
    ]);
  });

  it("supports mixed grouped and flat JS source output", async () => {
    const app = makeAppWithDataview([]);

    const result = await resolveSource(
      {
        js: `
          return [
            { value: "ungrouped", label: "Ungrouped" },
            {
              group: "Status",
              options: [
                { value: "draft", label: "Draft" }
              ]
            }
          ];
        `,
      },
      app,
      null,
      true
    );

    expect(result).toEqual([
      {
        value: "ungrouped",
        label: "Ungrouped",
        group: undefined,
        type: undefined,
      },
      { value: "draft", label: "Draft", group: "Status", type: undefined },
    ]);
  });

  it("filters by query source", async () => {
    const app = makeApp([
      { path: "Notes/A.md", tags: ["#article"], fm: {} },
      { path: "Notes/B.md", tags: ["#book"], fm: {} },
    ]);

    const result = await resolveSource({ query: "#article" }, app, null, true);
    expect(result.map((r) => r.value)).toEqual(["A"]);
  });

  it("returns empty array when source has no matching conditions", async () => {
    const app = makeApp([{ path: "Notes/A.md", tags: [], fm: {} }]);

    const result = await resolveSource({}, app, null, true);
    expect(result).toEqual([]);
  });

  it("returns empty array when JS source throws", async () => {
    const app = makeAppWithDataview([]);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await resolveSource({ js: "throw new Error('bad')" }, app, null, true);
    expect(result).toEqual([]);
    expect(errorSpy).toHaveBeenCalled();
    errorSpy.mockRestore();
  });

  it("JS source with flat string array", async () => {
    const app = makeAppWithDataview([]);

    const result = await resolveSource(
      {
        js: `return ["a", "b", "c"];`,
      },
      app,
      null,
      true
    );

    expect(result).toEqual([
      { value: "a", label: "a", group: undefined, type: undefined },
      { value: "b", label: "b", group: undefined, type: undefined },
      { value: "c", label: "c", group: undefined, type: undefined },
    ]);
  });

  it("JS source returns empty for string result", async () => {
    const app = makeAppWithDataview([]);

    const result = await resolveSource(
      {
        js: `return "just a string";`,
      },
      app,
      null,
      true
    );

    expect(result).toEqual([]);
  });

  it("JS source handles Set iterable", async () => {
    const app = makeAppWithDataview([]);

    const result = await resolveSource(
      {
        js: `return new Set(["a", "b"]);`,
      },
      app,
      null,
      true
    );

    expect(result.map((r) => r.value).sort()).toEqual(["a", "b"]);
  });

  it("coerceToString handles number and boolean values", async () => {
    const app = makeAppWithDataview([]);

    const result = await resolveSource(
      {
        js: `return [{ value: 42, label: true }];`,
      },
      app,
      null,
      true
    );

    expect(result).toEqual([{ value: "42", label: "true", group: undefined, type: undefined }]);
  });

  it("normalizeSelectionType handles unknown type strings", async () => {
    const app = makeAppWithDataview([]);

    const result = await resolveSource(
      {
        js: `return [{ value: "a", type: "unknown" }];`,
      },
      app,
      null,
      true
    );

    expect(result[0]?.type).toBeUndefined();
  });

  it("optionFromUnknown handles object without value property", async () => {
    const app = makeAppWithDataview([]);

    const result = await resolveSource(
      {
        js: `return [{ label: "OnlyLabel" }];`,
      },
      app,
      null,
      true
    );

    expect(result[0]?.value).toBe("");
    expect(result[0]?.label).toBe("OnlyLabel");
  });

  it("handles dataview page() throwing", async () => {
    const app = makeApp([]) as unknown as Record<string, unknown>;
    app.plugins = {
      plugins: {
        dataview: {
          api: {
            page: () => {
              throw new Error("dv fail");
            },
          },
        },
      },
    };

    const result = await resolveSource(
      { js: `return ["a"];` },
      app as unknown as App,
      makeTFile("Notes/A.md"),
      true
    );
    expect(result.map((r) => r.value)).toEqual(["a"]);
  });

  it("coerceToString handles null and undefined values", async () => {
    const app = makeAppWithDataview([]);

    const result = await resolveSource(
      {
        js: `return [{ value: null, label: undefined }];`,
      },
      app,
      null,
      true
    );

    expect(result[0]?.value).toBe("");
    expect(result[0]?.label).toBe("");
  });

  it("coerceToString handles DataView Link object", async () => {
    const app = makeAppWithDataview([]);

    const result = await resolveSource(
      {
        js: `return [{ value: { path: "People/Alice.md" } }];`,
      },
      app,
      null,
      true
    );

    expect(result[0]?.value).toBe("Alice");
  });

  it("coerceToString handles plain object without path", async () => {
    const app = makeAppWithDataview([]);

    const result = await resolveSource(
      {
        js: `return [{ value: { foo: "bar" } }];`,
      },
      app,
      null,
      true
    );

    expect(result[0]?.value).toBe("");
  });

  it("returns empty array when JS source is disabled", async () => {
    const app = makeAppWithDataview([]);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const result = await resolveSource({ js: `return ["a"];` }, app, null, false);
    expect(result).toEqual([]);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it("distinguishes a disabled JS source from a resolved empty source", async () => {
    const app = makeAppWithDataview([]);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

    const disabled = await resolveSourceWithStatus({ js: `return ["a"];` }, app, null, false);
    const empty = await resolveSourceWithStatus({ folder: "Missing/" }, app, null, false);

    expect(disabled.status).toBe("disabled");
    expect(disabled.options).toEqual([]);
    expect(empty.status).toBe("resolved");
    expect(empty.options).toEqual([]);
    warnSpy.mockRestore();
  });

  it("reports a failed JS source separately from an empty result", async () => {
    const app = makeAppWithDataview([]);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = await resolveSourceWithStatus(
      { js: `throw new Error("broken source");` },
      app,
      null,
      true
    );

    expect(result).toMatchObject({
      options: [],
      status: "error",
      message: "broken source",
    });
    errorSpy.mockRestore();
  });
});

describe("source cache", () => {
  function cachingApp(files: Array<{ path: string; basename: string }>) {
    const getMarkdownFiles = vi.fn(() => files);
    const app = {
      vault: { getMarkdownFiles },
      metadataCache: {
        getFileCache: () => ({ frontmatter: { tags: ["book"] } }),
      },
    } as unknown as App;
    return { app, getMarkdownFiles };
  }

  it("resolves a query source once per vault revision", async () => {
    bumpSourceRevision();
    const { app, getMarkdownFiles } = cachingApp([{ path: "a.md", basename: "a" }]);
    const source = { query: "#book" };
    const first = await resolveSourceWithStatus(source, app, null);
    const second = await resolveSourceWithStatus(source, app, null);
    expect(first.options.map((o) => o.value)).toEqual(["a"]);
    expect(second).toBe(first);
    expect(getMarkdownFiles).toHaveBeenCalledTimes(1);

    bumpSourceRevision();
    await resolveSourceWithStatus(source, app, null);
    expect(getMarkdownFiles).toHaveBeenCalledTimes(2);
  });

  it("keys js sources by the current file and does not cache failures", async () => {
    bumpSourceRevision();
    const { app } = cachingApp([]);
    const fileA = { path: "a.md", basename: "a" } as TFile;
    const fileB = { path: "b.md", basename: "b" } as TFile;
    const source = { js: "return [currentFile.path]" };
    const a = await resolveSourceWithStatus(source, app, fileA, true);
    const b = await resolveSourceWithStatus(source, app, fileB, true);
    expect(a.options.map((o) => o.value)).toEqual(["a.md"]);
    expect(b.options.map((o) => o.value)).toEqual(["b.md"]);

    const disabled = await resolveSourceWithStatus(source, app, fileA, false);
    expect(disabled.status).toBe("disabled");
    const enabledAgain = await resolveSourceWithStatus(source, app, fileA, true);
    expect(enabledAgain.status).toBe("resolved");
  });
});
