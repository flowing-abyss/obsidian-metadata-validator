import { DisplayValidation } from "../display-validation";
import { type App, Modal, type TFile } from "obsidian";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginSettings } from "../../settings";
import type { ResolvedSchema, ValidationResult } from "../../types";
import type { SchemaResolver } from "../../schema/resolver";
import type { ValidationEngine } from "../../validation/engine";
import { PropertyDecorator } from "../decorator";

function makeFile(path: string): TFile {
  const parts = path.split("/");
  const name = parts[parts.length - 1] ?? path;
  return {
    path,
    basename: name.replace(/\.md$/, ""),
    extension: "md",
  } as TFile;
}

function makeSchema(manifestPath: string): ResolvedSchema {
  return {
    manifestPath,
    rules: [],
    parseErrors: [],
    linkDependencies: [],
    inheritanceChain: [manifestPath],
    name: manifestPath.split("/").at(-2) ?? "schema",
    priority: 0,
    target: {},
    fields: {
      tags: { type: "multiselect" },
    },
    formatting: {},
  };
}

function makeDecoratorContext(results: ValidationResult[] = []) {
  let activeFile = makeFile("Notes/first.md");

  const frontmatterByPath = new Map<string, Record<string, unknown>>([
    [activeFile.path, { tags: ["first"] }],
    ["Notes/second.md", { tags: ["second"] }],
    ["Notes/no-schema.md", { tags: ["orphan"] }],
  ]);

  const schemaByPath = new Map<string, ResolvedSchema | null>([
    [activeFile.path, makeSchema("schemas/first/manifest.md")],
    ["Notes/second.md", makeSchema("schemas/second/manifest.md")],
    ["Notes/no-schema.md", null],
  ]);

  const app = {
    workspace: {
      containerEl: document.body,
      iterateAllLeaves: vi.fn(),
      getActiveFile: vi.fn(() => activeFile),
    },
    metadataCache: {
      getFileCache: vi.fn((file: TFile) => ({
        frontmatter: frontmatterByPath.get(file.path) ?? {},
      })),
    },
  } as unknown as App;

  const resolver = {
    resolveForNote: vi.fn((file: TFile) => schemaByPath.get(file.path) ?? null),
  } as unknown as SchemaResolver;

  const engine = {
    validate: vi.fn().mockResolvedValue(results),
  } as unknown as ValidationEngine;

  const settings = {
    showInlineErrors: true,
  } as PluginSettings;

  const decorator = new PropertyDecorator(
    app,
    new DisplayValidation(app, resolver, engine),
    settings
  );

  return {
    decorator,
    app,
    engine,
    resolver,
    setActiveFile: (path: string) => {
      activeFile = makeFile(path);
    },
  };
}

function renderPropertyRow(): void {
  document.body.innerHTML = `
    <div class="metadata-property" data-property-key="tags">
      <div class="metadata-property-key">tags</div>
    </div>
  `;
}

describe("PropertyDecorator", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("decorates late property rows after switching to a popout and back", async () => {
    const { decorator } = makeDecoratorContext();
    const popout = document.implementation.createHTMLDocument("Popout");
    decorator.attach();
    try {
      for (const doc of [popout, document]) {
        vi.stubGlobal("activeDocument", doc);
        await decorator.decorateAll();
        const row = doc.body.createDiv({
          cls: "metadata-property",
          attr: { "data-property-key": "tags" },
        });
        row.createDiv("metadata-property-key");
        await vi.waitFor(() => expect(row.querySelector("[data-mv-picker]")).not.toBeNull());
      }
    } finally {
      decorator.detach();
    }
  });

  it("replaces picker button context when the active note changes but the row DOM is reused", async () => {
    const { decorator, setActiveFile } = makeDecoratorContext();
    renderPropertyRow();

    await decorator.decorateAll();

    const firstButton = document.querySelector<HTMLElement>("[data-mv-picker='true']");
    expect(firstButton).not.toBeNull();
    expect(firstButton?.getAttribute("data-mv-picker-context")).toContain("Notes/first.md");
    expect(firstButton?.hasAttribute("aria-label")).toBe(false);
    expect(firstButton?.textContent).toContain("Edit tags");

    setActiveFile("Notes/second.md");
    await decorator.decorateAll();

    const secondButton = document.querySelector<HTMLElement>("[data-mv-picker='true']");
    expect(secondButton).not.toBeNull();
    expect(secondButton).not.toBe(firstButton);
    expect(secondButton?.getAttribute("data-mv-picker-context")).toContain("Notes/second.md");
    expect(secondButton?.getAttribute("data-mv-picker-context")).toContain(
      "schemas/second/manifest.md"
    );
  });

  it("clears stale picker icons when switching to a note without a matching schema", async () => {
    const { decorator, setActiveFile } = makeDecoratorContext();
    renderPropertyRow();

    await decorator.decorateAll();
    expect(document.querySelector("[data-mv-picker='true']")).not.toBeNull();
    expect(document.querySelector(".metadata-property")?.classList.contains("mv-has-picker")).toBe(
      true
    );

    setActiveFile("Notes/no-schema.md");
    await decorator.decorateAll();

    expect(document.querySelector("[data-mv-picker='true']")).toBeNull();
    expect(document.querySelector(".metadata-property")?.classList.contains("mv-has-picker")).toBe(
      false
    );
  });

  it("creates a validator icon and opens the tooltip for invalid metadata", async () => {
    const results: ValidationResult[] = [
      {
        field: "tags",
        severity: "error",
        message: "Invalid tags.",
        rule: "options",
        manifestPath: "schemas/first/manifest.md",
        autoFixed: false,
      },
    ];
    const { decorator } = makeDecoratorContext(results);
    renderPropertyRow();

    await decorator.decorateAll();

    const icon = document.querySelector<HTMLElement>("[data-mv-validator='true']");
    expect(icon).not.toBeNull();

    icon?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    await vi.waitFor(() => {
      expect(document.getElementById("mv-validator-tooltip")).not.toBeNull();
    });
    document.querySelector(".metadata-property")?.remove();
    await decorator.decorateAll();
    expect(document.getElementById("mv-validator-tooltip")).toBeNull();
    decorator.detach();
  });

  it("cleans icons in the original window and cancels pending tooltips after focus moves", async () => {
    const { decorator } = makeDecoratorContext([
      {
        field: "tags",
        severity: "error",
        message: "Bad",
        rule: "options",
        manifestPath: "schema.md",
        autoFixed: false,
      },
    ]);
    renderPropertyRow();
    await decorator.decorateAll();
    const icon = document.querySelector<HTMLElement>("[data-mv-validator]")!;
    icon.click();
    const other = document.implementation.createHTMLDocument("Popout");
    vi.stubGlobal("activeDocument", other);
    decorator.detach();
    await vi.dynamicImportSettled();
    expect(document.querySelector("[data-mv-validator], [data-mv-picker]")).toBeNull();
    expect(document.getElementById("mv-validator-tooltip")).toBeNull();
    expect(other.getElementById("mv-validator-tooltip")).toBeNull();
  });

  it("does not replace the current note's picker with a previous note's pending result", async () => {
    const { decorator, engine, setActiveFile } = makeDecoratorContext();
    renderPropertyRow();
    let finish!: (results: ValidationResult[]) => void;
    vi.mocked(engine.validate).mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const first = decorator.decorateAll();
    setActiveFile("Notes/second.md");
    await decorator.decorateAll();
    finish([]);
    await first;
    expect(
      document.querySelector("[data-mv-picker]")?.getAttribute("data-mv-picker-context")
    ).toContain("Notes/second.md");
    decorator.detach();
  });

  it("shares pending display validation between overlapping redraws", async () => {
    const { decorator, engine } = makeDecoratorContext();
    renderPropertyRow();
    await Promise.all([decorator.decorateAll(), decorator.decorateAll()]);
    expect(engine.validate).toHaveBeenCalledOnce();
    expect(document.querySelector("[data-mv-picker]")).not.toBeNull();
    decorator.detach();
  });

  it("updates a reused row when only its key attribute changes", async () => {
    const { decorator } = makeDecoratorContext();
    renderPropertyRow();
    decorator.attach();
    try {
      await decorator.decorateAll();
      const row = document.querySelector(".metadata-property")!;
      row.setAttribute("data-property-key", "unknown");
      await vi.waitFor(() => expect(row.querySelector("[data-mv-picker]")).toBeNull());
      row.setAttribute("data-property-key", "tags");
      await vi.waitFor(() => expect(row.querySelector("[data-mv-picker]")).not.toBeNull());
    } finally {
      decorator.detach();
    }
  });

  it("does not bind the active file's controls to another pane", async () => {
    const { decorator, app } = makeDecoratorContext();
    renderPropertyRow();
    const other = document.body.createDiv();
    other.append(document.querySelector(".metadata-property")!.cloneNode(true));
    vi.mocked(app.workspace.iterateAllLeaves).mockImplementation((visit) => {
      visit({ view: { containerEl: other, file: makeFile("Other.md") } });
    });
    await decorator.decorateAll();
    expect(document.querySelector("[data-mv-picker]")).not.toBeNull();
    expect(other.querySelector("[data-mv-picker]")).toBeNull();
    decorator.detach();
  });

  describe.each(["select", "date"] as const)("%s editor loading", (type) => {
    async function setup() {
      const context = makeDecoratorContext();
      vi.mocked(context.resolver.resolveForNote).mockReturnValue({
        ...makeSchema("schemas/first/manifest.md"),
        fields: { tags: { type } },
      });
      renderPropertyRow();
      await context.decorator.decorateAll();
      const open = vi.spyOn(Modal.prototype, "open").mockImplementation(() => {});
      const button = document.querySelector<HTMLElement>("[data-mv-picker]")!;
      return { ...context, open, button };
    }

    it.each(["detach", "note change"])("does not open an editor after %s", async (operation) => {
      const { decorator, setActiveFile, button, open } = await setup();
      button.click();
      if (operation === "detach") decorator.detach();
      else {
        setActiveFile("Notes/second.md");
        await decorator.decorateAll();
      }
      await vi.dynamicImportSettled();
      expect(open).not.toHaveBeenCalled();
      decorator.detach();
    });

    it("opens the editor while its button remains current", async () => {
      const { decorator, button, open } = await setup();
      button.click();
      await vi.dynamicImportSettled();
      expect(open).toHaveBeenCalledOnce();
      decorator.detach();
    });
  });
});
