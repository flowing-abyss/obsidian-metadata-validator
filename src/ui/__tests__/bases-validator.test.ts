import { DisplayValidation } from "../display-validation";
import { type App, Events, TFile } from "obsidian";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PluginSettings } from "../../settings";
import type { ResolvedSchema, ValidationResult } from "../../types";
import type { SchemaResolver } from "../../schema/resolver";
import type { ValidationEngine } from "../../validation/engine";
import { BasesValidator } from "../bases-validator";

const validators: BasesValidator[] = [];

function makeWorkspace() {
  const events = new Events();
  return Object.assign(events, {
    containerEl: document.body,
    iterateAllLeaves: vi.fn(),
  });
}

const error: ValidationResult = {
  field: "status",
  severity: "error",
  message: "Invalid option.",
  rule: "options",
  manifestPath: "schemas/proj/manifest.md",
  autoFixed: false,
};

// ── DOM helpers ──────────────────────────────────────────────

function makeFile(path: string): TFile {
  return TFile.create__({} as never, path);
}

function makeSchema(): ResolvedSchema {
  return {
    manifestPath: "schemas/proj/manifest.md",
    rules: [],
    parseErrors: [],
    linkDependencies: [],
    inheritanceChain: ["schemas/proj/manifest.md"],
    name: "proj",
    priority: 0,
    target: {},
    fields: { status: { type: "select" }, rating: { type: "number", required: true } },
    formatting: {},
  };
}

function renderBasesRow(filePath: string, cells: Record<string, string>): void {
  const cellsHtml = Object.entries(cells)
    .map(([prop, content]) => `<td class="bases-td" data-property="note.${prop}">${content}</td>`)
    .join("");
  document.body.innerHTML = `
    <div class="bases-view">
      <table>
        <tbody>
          <tr class="bases-tr">
            <td class="bases-td" data-property="file.name">
              <a data-href="${filePath}">${filePath}</a>
            </td>
            ${cellsHtml}
          </tr>
        </tbody>
      </table>
    </div>
  `;
}

function makeContext(
  results: ValidationResult[] = [],
  schema: ResolvedSchema | null = makeSchema()
) {
  const file = makeFile("Notes/proj.md");

  const app = {
    workspace: makeWorkspace(),
    vault: {
      getAbstractFileByPath: vi.fn((_path: string) => file),
    },
    metadataCache: {
      getFileCache: vi.fn(() => ({ frontmatter: { status: "draft", rating: null } })),
      on: vi.fn(() => ({})),
      offref: vi.fn(),
    },
  } as unknown as App;

  const resolver = {
    resolveForNote: vi.fn(() => schema),
  } as unknown as SchemaResolver;

  const engine = {
    validate: vi.fn().mockResolvedValue(results),
  } as unknown as ValidationEngine;

  const settings = { showBasesErrors: true } as PluginSettings;

  const validator = new BasesValidator(app, new DisplayValidation(app, resolver, engine), settings);
  validators.push(validator);
  validator.attach();

  return { validator, app, engine };
}

// ── Tests ────────────────────────────────────────────────────

describe("BasesValidator", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  afterEach(() => {
    for (const validator of validators.splice(0)) validator.detach();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("does not rescan an existing embedded table on the first keystroke", async () => {
    vi.useFakeTimers();
    renderBasesRow("Notes/proj.md", { status: "draft" });
    const editor = document.body.createDiv("cm-content");
    const line = editor.createDiv("cm-line");
    editor.append(document.querySelector(".bases-view")!);
    const { validator } = makeContext([error]);
    await vi.runAllTimersAsync();
    const scan = vi.spyOn(validator, "decorateBases");
    line.textContent = "First edit";
    await vi.runAllTimersAsync();
    expect(scan).not.toHaveBeenCalled();
  });

  it("detects a Bases view moved from another window after the initial scan", async () => {
    vi.useFakeTimers();
    renderBasesRow("Notes/proj.md", { status: "draft" });
    const frame = document.body.appendChild(document.createElement("iframe"));
    const wrapper = frame.contentDocument!.createElement("div");
    wrapper.append(document.querySelector(".bases-view")!);
    const { engine } = makeContext([error]);
    await vi.runAllTimersAsync();
    expect(engine.validate).not.toHaveBeenCalled();

    document.body.append(wrapper);
    await vi.runAllTimersAsync();
    expect(wrapper.querySelector(".mv-bases-error")).not.toBeNull();
  });

  it("applies mv-bases-error to a cell with an error result", async () => {
    const results: ValidationResult[] = [
      {
        field: "status",
        severity: "error",
        message: "Invalid option.",
        rule: "options",
        manifestPath: "schemas/proj/manifest.md",
        autoFixed: false,
      },
    ];
    renderBasesRow("Notes/proj.md", { status: "draft" });

    const { validator } = makeContext(results);
    await validator.decorateBases();

    const cell = document.querySelector<HTMLElement>(".bases-td[data-property='note.status']");
    expect(cell?.classList.contains("mv-bases-error")).toBe(true);
    expect(cell?.classList.contains("mv-bases-warning")).toBe(false);
  });

  it("applies mv-bases-warning to a cell with a warning result", async () => {
    const results: ValidationResult[] = [
      {
        field: "status",
        severity: "warning",
        message: "Soft warning.",
        rule: "options",
        manifestPath: "schemas/proj/manifest.md",
        autoFixed: false,
      },
    ];
    renderBasesRow("Notes/proj.md", { status: "draft" });

    const { validator } = makeContext(results);
    await validator.decorateBases();

    const cell = document.querySelector<HTMLElement>(".bases-td[data-property='note.status']");
    expect(cell?.classList.contains("mv-bases-warning")).toBe(true);
    expect(cell?.classList.contains("mv-bases-error")).toBe(false);
  });

  it("keeps validation on rows whose file-name cell is outside the horizontal viewport", async () => {
    renderBasesRow("Notes/proj.md", { status: "draft" });
    const { validator, app, engine } = makeContext([
      {
        field: "status",
        severity: "error",
        message: "Invalid option.",
        rule: "options",
        manifestPath: "schemas/proj/manifest.md",
        autoFixed: false,
      },
    ]);
    const row = document.querySelector<HTMLElement>(".bases-tr")!;
    const file = app.vault.getAbstractFileByPath("Notes/proj.md");
    Object.assign(app.vault, {
      _: {
        "config-changed": [
          {
            ctx: {
              viewContainerEl: row.closest(".bases-view"),
              view: { rows: [{ el: row, entry: { file } }] },
            },
          },
        ],
      },
    });
    row.querySelector('[data-property="file.name"]')!.remove();

    await validator.decorateBases();

    expect(engine.validate).toHaveBeenCalledWith(file, expect.any(Object), expect.any(Object), {
      skipRules: true,
    });
    expect(row.querySelector(".mv-bases-error")?.getAttribute("data-property")).toBe("note.status");
  });

  it("prefers mv-bases-error over mv-bases-warning when both exist on same field", async () => {
    const results: ValidationResult[] = [
      {
        field: "status",
        severity: "warning",
        message: "Warning.",
        rule: "options",
        manifestPath: "schemas/proj/manifest.md",
        autoFixed: false,
      },
      {
        field: "status",
        severity: "error",
        message: "Error.",
        rule: "required",
        manifestPath: "schemas/proj/manifest.md",
        autoFixed: false,
      },
    ];
    renderBasesRow("Notes/proj.md", { status: "draft" });

    const { validator } = makeContext(results);
    await validator.decorateBases();

    const cell = document.querySelector<HTMLElement>(".bases-td[data-property='note.status']");
    expect(cell?.classList.contains("mv-bases-error")).toBe(true);
    expect(cell?.classList.contains("mv-bases-warning")).toBe(false);
  });

  it("applies no class to a cell that is not in the results", async () => {
    const results: ValidationResult[] = [
      {
        field: "rating",
        severity: "error",
        message: "Required.",
        rule: "required",
        manifestPath: "schemas/proj/manifest.md",
        autoFixed: false,
      },
    ];
    renderBasesRow("Notes/proj.md", { status: "Active", rating: "" });

    const { validator } = makeContext(results);
    await validator.decorateBases();

    const statusCell = document.querySelector<HTMLElement>(
      ".bases-td[data-property='note.status']"
    );
    expect(statusCell?.classList.contains("mv-bases-error")).toBe(false);
    expect(statusCell?.classList.contains("mv-bases-warning")).toBe(false);
  });

  it("skips cells for autoFixed results", async () => {
    const results: ValidationResult[] = [
      {
        field: "status",
        severity: "info",
        message: "Auto-corrected.",
        rule: "fixed",
        manifestPath: "schemas/proj/manifest.md",
        autoFixed: true,
      },
    ];
    renderBasesRow("Notes/proj.md", { status: "draft" });

    const { validator } = makeContext(results);
    await validator.decorateBases();

    const cell = document.querySelector<HTMLElement>(".bases-td[data-property='note.status']");
    expect(cell?.classList.contains("mv-bases-error")).toBe(false);
    expect(cell?.classList.contains("mv-bases-warning")).toBe(false);
  });

  it("does nothing when showBasesErrors is false", async () => {
    const results: ValidationResult[] = [
      {
        field: "status",
        severity: "error",
        message: "Error.",
        rule: "options",
        manifestPath: "schemas/proj/manifest.md",
        autoFixed: false,
      },
    ];
    renderBasesRow("Notes/proj.md", { status: "draft" });

    const { validator } = makeContext(results);
    (validator as unknown as { settings: PluginSettings }).settings.showBasesErrors = false;
    await validator.decorateBases();

    const cell = document.querySelector<HTMLElement>(".bases-td[data-property='note.status']");
    expect(cell?.classList.contains("mv-bases-error")).toBe(false);
  });

  it("skips rows with no resolvable file path", async () => {
    document.body.innerHTML = `
      <div class="bases-view">
        <table><tbody>
          <tr class="bases-tr">
            <td class="bases-td" data-property="file.name"><span>no link</span></td>
            <td class="bases-td" data-property="note.status">draft</td>
          </tr>
        </tbody></table>
      </div>
    `;
    const { validator, engine } = makeContext([]);
    await validator.decorateBases();
    expect(engine.validate).not.toHaveBeenCalled();
  });

  it("caches validation results and only calls engine once per fmHash", async () => {
    const results: ValidationResult[] = [];
    renderBasesRow("Notes/proj.md", { status: "Active" });

    const { validator, engine } = makeContext(results);
    await validator.decorateBases();
    await validator.decorateBases();

    expect(engine.validate).toHaveBeenCalledTimes(1);
  });

  it("discards validation that started before the schema was refreshed", async () => {
    vi.useFakeTimers();
    renderBasesRow("Notes/proj.md", { status: "Active" });
    const { validator, engine } = makeContext([]);
    let finish!: (value: ValidationResult[]) => void;
    vi.mocked(engine.validate).mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    const pending = validator.decorateBases();
    validator.refresh();
    await vi.advanceTimersByTimeAsync(60);
    finish([error]);
    await pending;
    expect(document.querySelector(".mv-bases-error")).toBeNull();
  });

  it("re-validates after cache is cleared for a file", async () => {
    const results: ValidationResult[] = [];
    renderBasesRow("Notes/proj.md", { status: "Active" });

    const { validator, engine } = makeContext(results);
    await validator.decorateBases();
    validator.invalidate("Notes/proj.md");
    await validator.decorateBases();

    expect(engine.validate).toHaveBeenCalledTimes(2);
  });

  it("clearAll removes indicator classes from all cells", async () => {
    const results: ValidationResult[] = [
      {
        field: "status",
        severity: "error",
        message: "Error.",
        rule: "options",
        manifestPath: "schemas/proj/manifest.md",
        autoFixed: false,
      },
    ];
    renderBasesRow("Notes/proj.md", { status: "draft" });

    const { validator } = makeContext(results);
    await validator.decorateBases();

    const cell = document.querySelector<HTMLElement>(".bases-td[data-property='note.status']");
    expect(cell?.classList.contains("mv-bases-error")).toBe(true);

    validator.clearAll();
    expect(cell?.classList.contains("mv-bases-error")).toBe(false);
  });

  it("opens the validator tooltip when hovering an invalid cell", async () => {
    const results: ValidationResult[] = [
      {
        field: "status",
        severity: "error",
        message: "Invalid option.",
        rule: "options",
        manifestPath: "schemas/proj/manifest.md",
        autoFixed: false,
      },
    ];
    renderBasesRow("Notes/proj.md", { status: "draft" });

    const { validator } = makeContext(results);
    await validator.decorateBases();

    const cell = document.querySelector<HTMLElement>(".bases-td[data-property='note.status']");
    cell?.dispatchEvent(new MouseEvent("mouseenter", { bubbles: true }));

    await vi.dynamicImportSettled();
    expect(document.getElementById("mv-validator-tooltip")).not.toBeNull();
  });

  it("closes a tooltip when a virtualized row disappears without mouseleave", async () => {
    renderBasesRow("Notes/proj.md", { status: "draft" });
    const { validator } = makeContext([error]);
    await validator.decorateBases();
    const cell = document.querySelector<HTMLElement>("[data-property='note.status']")!;
    cell.dispatchEvent(new MouseEvent("mouseenter"));
    await vi.dynamicImportSettled();
    expect(document.getElementById("mv-validator-tooltip")?.textContent).toContain(error.message);
    cell.closest(".bases-tr")!.remove();
    await Promise.resolve();
    expect(document.getElementById("mv-validator-tooltip")).toBeNull();
  });

  it("redecorates only rows for the file scheduled by the plugin", async () => {
    vi.useFakeTimers();
    const fileA = makeFile("Notes/a.md");
    const fileB = makeFile("Notes/b.md");
    document.body.innerHTML = `
      <div class="bases-view"><table><tbody>
        <tr class="bases-tr">
          <td class="bases-td" data-property="file.name"><a data-href="Notes/a.md">a</a></td>
          <td class="bases-td" data-property="note.status">draft</td>
        </tr>
        <tr class="bases-tr">
          <td class="bases-td" data-property="file.name"><a data-href="Notes/b.md">b</a></td>
          <td class="bases-td" data-property="note.status">draft</td>
        </tr>
      </tbody></table></div>
    `;

    const app = {
      workspace: makeWorkspace(),
      vault: {
        getAbstractFileByPath: vi.fn((path: string) => (path === fileA.path ? fileA : fileB)),
      },
      metadataCache: {
        getFileCache: () => ({ frontmatter: { status: "draft" } }),
      },
    } as unknown as App;
    const resolver = {
      resolveForNote: vi.fn(() => makeSchema()),
    } as unknown as SchemaResolver;
    const engine = {
      validate: vi.fn().mockResolvedValue([]),
    } as unknown as ValidationEngine;
    const validator = new BasesValidator(app, new DisplayValidation(app, resolver, engine), {
      showBasesErrors: true,
    } as PluginSettings);

    validator.attach();
    try {
      await vi.runAllTimersAsync();
      expect(engine.validate).toHaveBeenCalledTimes(2);
      vi.mocked(engine.validate).mockClear();

      validator.invalidate(fileA.path);
      validator.scheduleFile(fileA.path);
      await vi.runAllTimersAsync();

      expect(engine.validate).toHaveBeenCalledOnce();
      expect(engine.validate).toHaveBeenCalledWith(fileA, expect.any(Object), expect.any(Object), {
        skipRules: true,
      });
    } finally {
      validator.detach();
      vi.useRealTimers();
    }
  });

  it("redecorates only the row affected by a Bases DOM mutation", async () => {
    vi.useFakeTimers();
    const fileA = makeFile("Notes/a.md");
    const fileB = makeFile("Notes/b.md");
    document.body.innerHTML = `
      <div class="bases-view"><table><tbody>
        <tr class="bases-tr" data-row="a">
          <td class="bases-td" data-property="file.name"><a data-href="Notes/a.md">a</a></td>
          <td class="bases-td" data-property="note.status">draft</td>
        </tr>
        <tr class="bases-tr" data-row="b">
          <td class="bases-td" data-property="file.name"><a data-href="Notes/b.md">b</a></td>
          <td class="bases-td" data-property="note.status">draft</td>
        </tr>
      </tbody></table></div>
    `;
    const app = {
      workspace: makeWorkspace(),
      vault: {
        getAbstractFileByPath: vi.fn((path: string) => (path === fileA.path ? fileA : fileB)),
      },
      metadataCache: {
        getFileCache: () => ({ frontmatter: { status: "draft" } }),
        on: vi.fn(() => ({})),
        offref: vi.fn(),
      },
    } as unknown as App;
    const resolver = {
      resolveForNote: vi.fn(() => makeSchema()),
    } as unknown as SchemaResolver;
    const engine = {
      validate: vi.fn().mockResolvedValue([]),
    } as unknown as ValidationEngine;
    const validator = new BasesValidator(app, new DisplayValidation(app, resolver, engine), {
      showBasesErrors: true,
    } as PluginSettings);

    validator.attach();
    try {
      await vi.runAllTimersAsync();
      vi.mocked(resolver.resolveForNote).mockClear();

      document
        .querySelector<HTMLElement>("[data-row='a'] .bases-td[data-property='note.status']")
        ?.append(document.createElement("span"));
      await Promise.resolve();
      await vi.runAllTimersAsync();

      expect(resolver.resolveForNote).not.toHaveBeenCalled();
      expect(app.vault.getAbstractFileByPath).toHaveBeenLastCalledWith(fileA.path);
    } finally {
      validator.detach();
      vi.useRealTimers();
    }
  });

  it("does not mutate class attributes when indicator state is unchanged", async () => {
    renderBasesRow("Notes/proj.md", { status: "draft" });
    const { validator } = makeContext([]);
    const cell = document.querySelector<HTMLElement>(".bases-td[data-property='note.status']");
    if (!cell) throw new Error("status cell was not rendered");
    let classMutations = 0;
    const observer = new MutationObserver((mutations) => {
      classMutations += mutations.filter((m) => m.attributeName === "class").length;
    });
    observer.observe(cell, { attributes: true, attributeFilter: ["class"] });

    await validator.decorateBases();
    await validator.decorateBases();
    await Promise.resolve();
    observer.disconnect();

    expect(classMutations).toBe(0);
  });

  it("clears a stale indicator when virtual scroll reuses a cell for a non-note property", async () => {
    const results: ValidationResult[] = [
      {
        field: "status",
        severity: "error",
        message: "Invalid option.",
        rule: "options",
        manifestPath: "schemas/proj/manifest.md",
        autoFixed: false,
      },
    ];
    renderBasesRow("Notes/proj.md", { status: "draft" });
    const { validator } = makeContext(results);
    await validator.decorateBases();
    const cell = document.querySelector<HTMLElement>(".bases-td[data-property='note.status']");
    expect(cell?.classList.contains("mv-bases-error")).toBe(true);

    cell?.setAttribute("data-property", "formula.status");
    await validator.decorateBases();

    expect(cell?.classList.contains("mv-bases-error")).toBe(false);
  });

  it("attaches one observer and leaves metadata events to the plugin", () => {
    const observe = vi.spyOn(MutationObserver.prototype, "observe");
    const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
    const { validator, app } = makeContext();
    validator.attach();
    validator.attach();
    expect(app.metadataCache.on).not.toHaveBeenCalled();
    expect(observe).toHaveBeenCalledOnce();
    validator.detach();
    expect(disconnect).toHaveBeenCalledOnce();
  });

  it("does not restore indicators or handlers when validation resolves after detach", async () => {
    renderBasesRow("Notes/proj.md", { status: "draft" });
    const { validator, engine } = makeContext();
    let finish!: (results: ValidationResult[]) => void;
    vi.mocked(engine.validate).mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const cell = document.querySelector<HTMLElement>("[data-property='note.status']")!;
    const add = vi.spyOn(cell, "addEventListener");
    const pending = validator.decorateBases();
    validator.detach();
    finish([error]);
    await pending;
    expect(cell.classList.contains("mv-bases-error")).toBe(false);
    expect(add).not.toHaveBeenCalled();
  });

  it("ignores validation from an earlier attachment after attaching again", async () => {
    renderBasesRow("Notes/proj.md", { status: "draft" });
    const { validator, engine } = makeContext();
    let finish!: (results: ValidationResult[]) => void;
    vi.mocked(engine.validate).mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const pending = validator.decorateBases();
    validator.detach();
    validator.attach();
    await validator.decorateBases();
    finish([error]);
    await pending;
    expect(document.querySelector(".mv-bases-error")).toBeNull();
    await validator.decorateBases();
    expect(document.querySelector(".mv-bases-error")).toBeNull();
  });

  it.each(["leave", "detach"])("does not open a pending tooltip after %s", async (operation) => {
    renderBasesRow("Notes/proj.md", { status: "draft" });
    const { validator } = makeContext([error]);
    await validator.decorateBases();
    const cell = document.querySelector<HTMLElement>("[data-property='note.status']")!;
    cell.dispatchEvent(new MouseEvent("mouseenter"));
    if (operation === "leave") cell.dispatchEvent(new MouseEvent("mouseleave"));
    else validator.detach();
    await vi.dynamicImportSettled();
    expect(document.getElementById("mv-validator-tooltip")).toBeNull();
  });

  it("decorates and cleans up each workspace window independently", async () => {
    renderBasesRow("Notes/proj.md", { status: "draft" });
    const other = document.implementation.createHTMLDocument("Popout");
    other.body.innerHTML = document.body.innerHTML;
    Object.defineProperty(other, "defaultView", { value: window });
    const { validator, app } = makeContext([error]);
    const disconnect = vi.spyOn(MutationObserver.prototype, "disconnect");
    app.workspace.trigger("window-open", { doc: other });
    await validator.decorateBases();
    const cell = other.querySelector<HTMLElement>("[data-property='note.status']")!;
    expect(cell.classList.contains("mv-bases-error")).toBe(true);
    cell.dispatchEvent(new MouseEvent("mouseenter"));
    await vi.dynamicImportSettled();
    expect(other.getElementById("mv-validator-tooltip")).not.toBeNull();
    app.workspace.trigger("window-close", { doc: other });
    expect(disconnect).toHaveBeenCalledOnce();
    expect(other.querySelector(".mv-bases-error")).toBeNull();
    expect(other.getElementById("mv-validator-tooltip")).toBeNull();
    expect(document.querySelector(".mv-bases-error")).not.toBeNull();
    cell.dispatchEvent(new MouseEvent("mouseenter"));
    await vi.dynamicImportSettled();
    expect(other.getElementById("mv-validator-tooltip")).toBeNull();
    validator.detach();
    expect(disconnect).toHaveBeenCalledTimes(2);
    expect(document.querySelector(".mv-bases-error")).toBeNull();
  });

  it("discards validation that completes after its window closes", async () => {
    renderBasesRow("Notes/proj.md", { status: "draft" });
    const other = document.implementation.createHTMLDocument("Popout");
    other.body.innerHTML = document.body.innerHTML;
    document.body.replaceChildren();
    const { validator, app, engine } = makeContext();
    app.workspace.trigger("window-open", { doc: other });
    let finish!: (results: ValidationResult[]) => void;
    vi.mocked(engine.validate).mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const pending = validator.decorateBases();
    app.workspace.trigger("window-close", { doc: other });
    finish([error]);
    await pending;
    expect(other.querySelector(".mv-bases-error")).toBeNull();
  });

  it("does not overwrite a newer result when older frontmatter validation finishes last", async () => {
    renderBasesRow("Notes/proj.md", { status: "draft" });
    const { validator, app, engine } = makeContext();
    let finish!: (results: ValidationResult[]) => void;
    vi.mocked(engine.validate).mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const pending = validator.decorateBases();
    vi.mocked(app.metadataCache.getFileCache).mockReturnValue({ frontmatter: { status: "valid" } });
    validator.invalidate("Notes/proj.md");
    await validator.decorateBases();
    finish([error]);
    await pending;
    expect(document.querySelector(".mv-bases-error")).toBeNull();
  });
});
