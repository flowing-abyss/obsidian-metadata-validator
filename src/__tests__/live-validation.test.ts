import { App, type PluginManifest, type TFile } from "obsidian";
import { afterEach, describe, expect, it, vi } from "vitest";
import MetadataValidatorPlugin from "../main";
import { SidebarPanel, SIDEBAR_PANEL_TYPE } from "../ui/sidebar-panel";
import { ValidationEngine } from "../validation/engine";
import { PropertyDecorator } from "../ui/decorator";
import type { PluginSettings } from "../settings";

const manifest = `---
name: Projects
target:
  query: "#project"
fields:
  status:
    type: select
    options: [{ value: open }, { value: closed }]
---`;
const schemaPath = "schemas/projects/manifest.md";

let loaded: MetadataValidatorPlugin | undefined;

async function setup(settings: Partial<PluginSettings> = {}) {
  vi.useFakeTimers();
  document.body.innerHTML = `
    <div class="metadata-property" data-property-key="status">
      <div class="metadata-property-key">status</div>
    </div>
    <div class="nav-file-title" data-path="A.md"></div>`;
  const app = App.createConfigured__({
    files: {
      [schemaPath]: manifest,
      "A.md": "",
      "B.md": "",
    },
  });
  const a = app.vault.getFileByPath("A.md")!;
  const b = app.vault.getFileByPath("B.md")!;
  const panel = new SidebarPanel(app.workspace.getLeaf(true));
  const active = vi.spyOn(app.workspace, "getActiveFile").mockReturnValue(a);
  vi.spyOn(app.workspace, "getLeavesOfType").mockImplementation((type) =>
    type === SIDEBAR_PANEL_TYPE ? [{ view: panel }] : []
  );
  let ready!: () => Promise<void>;
  vi.spyOn(app.workspace, "onLayoutReady").mockImplementation((fn) => {
    ready = fn;
  });
  const data = new Map([
    [a.path, { status: "open", tags: ["project"] }],
    [b.path, { status: "closed", tags: ["project"] }],
  ]);
  vi.spyOn(app.metadataCache, "getFileCache").mockImplementation((file: TFile) => ({
    frontmatter: data.get(file.path),
  }));
  function change(file: TFile, status: string, tags = ["project"]) {
    const frontmatter = { status, tags };
    data.set(file.path, frontmatter);
    app.metadataCache.trigger("changed", file, "", { frontmatter });
  }
  const validate = vi.spyOn(ValidationEngine.prototype, "validate");
  const decorate = vi.spyOn(PropertyDecorator.prototype, "decorateAll");
  const plugin = new MetadataValidatorPlugin(app, { id: "metadata-validator" } as PluginManifest);
  loaded = plugin;
  plugin.load();
  await vi.waitFor(() => expect(ready).toBeDefined());
  Object.assign(plugin.settings, settings);
  await ready();
  await vi.dynamicImportSettled();
  await vi.advanceTimersByTimeAsync(100);
  validate.mockClear();
  decorate.mockClear();
  return { app, plugin, a, b, change, active, validate, decorate, panel, content: panel.contentEl };
}

afterEach(() => {
  loaded?.unload();
  loaded = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe("live validation in an open note", () => {
  it("finishes a vault scan when Obsidian stops sending animation frames", async () => {
    const { plugin } = await setup();
    vi.spyOn(window, "requestAnimationFrame").mockReturnValue(42);
    const complete = vi.fn();
    const scan = plugin["scanVaultForSidebar"]().then(complete);
    await vi.advanceTimersByTimeAsync(250);
    expect(complete).toHaveBeenCalledWith(
      expect.objectContaining({ stats: expect.objectContaining({ total: 2 }) })
    );
    await scan;
  });

  it.each([true, false])(
    "updates properties, badges and the panel together with save %s",
    async (enableOnSave) => {
      const { a, change, content, validate } = await setup({ enableOnSave });
      change(a, "bad");
      await vi.advanceTimersByTimeAsync(60);
      const icon = document.querySelector("[data-mv-validator]");
      expect(icon).not.toBeNull();
      expect(content.textContent).toContain('"bad"');
      expect(document.querySelector(".mv-badge-error")).not.toBeNull();
      await vi.advanceTimersByTimeAsync(1100);
      expect(validate).toHaveBeenCalledTimes(enableOnSave ? 2 : 1);
      expect(document.querySelector("[data-mv-validator]")).toBe(icon);
      change(a, "closed");
      await vi.advanceTimersByTimeAsync(60);
      expect(content.querySelector(".mv-sidebar-row")).toBeNull();
      expect(document.querySelector("[data-mv-validator]")).toBeNull();
      expect(document.querySelector(".mv-badge-valid")).not.toBeNull();
    }
  );

  it("removes all decorations when an edit drops the matching tag", async () => {
    const { a, change, content } = await setup();
    change(a, "bad");
    await vi.advanceTimersByTimeAsync(1100);
    expect(document.querySelector("[data-mv-validator]")).not.toBeNull();
    change(a, "bad", []);
    await vi.advanceTimersByTimeAsync(60);
    expect(
      document.querySelector("[data-mv-validator], [data-mv-picker], .mv-explorer-badge")
    ).toBeNull();
    expect(content.querySelector(".mv-sidebar-row")).toBeNull();
  });

  it("keeps background results out of the active note and avoids repainting it", async () => {
    const { b, change, content, decorate } = await setup();
    change(b, "bad");
    await vi.advanceTimersByTimeAsync(1200);
    expect(content.querySelector(".mv-sidebar-filename")?.textContent).toBe("A");
    expect(decorate).not.toHaveBeenCalled();
  });

  it("skips a body edit and validates only the final save in a burst", async () => {
    const { a, change, validate, decorate } = await setup();
    change(a, "open");
    await vi.advanceTimersByTimeAsync(1200);
    expect(decorate).not.toHaveBeenCalled();
    expect(validate).not.toHaveBeenCalled();
    change(a, "bad");
    change(a, "worse");
    change(a, "closed");
    await vi.advanceTimersByTimeAsync(1200);
    expect(validate).toHaveBeenCalledTimes(2);
  });

  it("refreshes the panel with inline icons disabled", async () => {
    const { a, change, content } = await setup({
      showInlineErrors: false,
      enableOnSave: false,
    });
    change(a, "bad");
    await vi.advanceTimersByTimeAsync(60);
    expect(content.textContent).toContain('"bad"');
    expect(document.querySelector("[data-mv-picker], [data-mv-validator]")).toBeNull();
  });
  it("keeps the vault scan and action buttons mounted while editing", async () => {
    const { a, content, change, panel } = await setup();
    panel.showVaultScan({
      stats: { total: 2000, errors: 0, warnings: 0, noSchema: 0 },
      reports: [],
      scannedAt: Date.now(),
    });
    const scan = content.querySelector(".mv-vault-stats");
    const button = content.querySelector(".mv-scan-btn");
    expect(scan).not.toBeNull();
    change(a, "bad");
    await vi.advanceTimersByTimeAsync(60);
    expect(content.querySelector(".mv-vault-stats")).toBe(scan);
    expect(content.querySelector(".mv-scan-btn")).toBe(button);
    const issue = content.querySelector(".mv-sidebar-row");
    await vi.advanceTimersByTimeAsync(1100);
    expect(content.querySelector(".mv-sidebar-row")).toBe(issue);
  });

  it("discards a pending save when a newer edit arrives", async () => {
    const { a, content, change, validate, app } = await setup();
    change(a, "bad");
    await vi.advanceTimersByTimeAsync(60);
    let finish!: () => void;
    validate.mockImplementationOnce(async (_file, fm) => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      fm.status = "old";
      return [
        {
          field: "status",
          severity: "info",
          rule: "rules",
          manifestPath: schemaPath,
          autoFixed: true,
          message: "old",
        },
      ];
    });
    const write = vi.spyOn(app.fileManager, "processFrontMatter");
    await vi.advanceTimersByTimeAsync(1000);
    change(a, "new");
    await vi.advanceTimersByTimeAsync(60);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(write).not.toHaveBeenCalled();
    expect(content.textContent).toContain('"new"');
  });

  it("tracks schema edits, removal and recreation without reopening the note", async () => {
    const { app, content } = await setup({ enableOnSave: false });
    const file = app.vault.getFileByPath(schemaPath)!;
    await app.vault.modify(file, manifest.replace("value: open", "value: pending"));
    await vi.advanceTimersByTimeAsync(60);
    expect(content.textContent).toContain('"open"');
    expect(document.querySelector("[data-mv-validator]")).not.toBeNull();
    await app.vault.rename(file, "schemas/projects/old.md");
    await vi.advanceTimersByTimeAsync(60);
    expect(document.querySelector("[data-mv-picker]")).toBeNull();
    await app.vault.rename(file, schemaPath);
    await vi.advanceTimersByTimeAsync(60);
    expect(document.querySelector("[data-mv-validator]")).not.toBeNull();
    await app.vault.delete(file);
    await vi.advanceTimersByTimeAsync(60);
    expect(document.querySelector("[data-mv-picker]")).toBeNull();
    await app.vault.create(schemaPath, manifest);
    await vi.advanceTimersByTimeAsync(60);
    expect(document.querySelector("[data-mv-picker]")).not.toBeNull();
    expect(document.querySelector("[data-mv-validator]")).toBeNull();
  });
  it("shares one live check between a Bases row and native Properties", async () => {
    const { a, change, validate } = await setup({ enableOnSave: false });
    document.body.insertAdjacentHTML(
      "beforeend",
      `
        <div class="bases-view"><div class="bases-tr">
          <div class="bases-td" data-property="file.name"><a data-href="A.md">A</a></div>
          <div class="bases-td" data-property="note.status">open</div>
        </div></div>`
    );
    await vi.advanceTimersByTimeAsync(80);
    validate.mockClear();
    change(a, "bad");
    await vi.advanceTimersByTimeAsync(80);
    expect(document.querySelector(".mv-bases-error")).not.toBeNull();
    expect(document.querySelector("[data-mv-validator]")).not.toBeNull();
    expect(validate).toHaveBeenCalledOnce();
    change(a, "closed");
    await vi.advanceTimersByTimeAsync(80);
    expect(document.querySelector(".mv-bases-error, [data-mv-validator]")).toBeNull();
    expect(validate).toHaveBeenCalledTimes(2);
  });
  it("does not paint an obsolete async preview when a user immediately reverts", async () => {
    const { a, content, change, validate } = await setup({ enableOnSave: false });
    let finish!: () => void;
    validate.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return [
        {
          field: "status",
          severity: "error",
          rule: "options",
          manifestPath: schemaPath,
          autoFixed: false,
          message: "old",
        },
      ];
    });
    change(a, "stale");
    await vi.advanceTimersByTimeAsync(60);
    change(a, "open");
    finish();
    await vi.advanceTimersByTimeAsync(100);
    expect(content.querySelector(".mv-sidebar-row")).toBeNull();
    expect(document.querySelector("[data-mv-validator]")).toBeNull();
  });

  it("clears the current note section after switching to a non Markdown file", async () => {
    const { active, content, app } = await setup();
    const file = await app.vault.create("Test.base", "");
    active.mockReturnValue(file);
    app.workspace.trigger("file-open", file);
    await vi.advanceTimersByTimeAsync(25);
    expect(content.querySelector(".mv-sidebar-filename")).toBeNull();
    expect(document.querySelector("[data-mv-picker]")).toBeNull();
  });
  it("does not apply pending fixes under the previous path after a rename", async () => {
    const { a, content, app, validate, change } = await setup();
    change(a, "bad");
    await vi.advanceTimersByTimeAsync(60);
    let finish!: () => void;
    validate.mockImplementationOnce(async (_file, fm) => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      fm.status = "old";
      return [
        {
          field: "status",
          severity: "info",
          rule: "rules",
          manifestPath: schemaPath,
          autoFixed: true,
          message: "old",
        },
      ];
    });
    const write = vi.spyOn(app.fileManager, "processFrontMatter");
    await vi.advanceTimersByTimeAsync(1000);
    await app.vault.rename(a, "Moved.md");
    change(a, "bad");
    await vi.advanceTimersByTimeAsync(60);
    finish();
    await vi.advanceTimersByTimeAsync(0);
    expect(write).not.toHaveBeenCalled();
    expect(content.querySelector(".mv-sidebar-filename")?.textContent).toBe("Moved");
    expect(content.textContent).toContain('"bad"');
  });

  it("uses a completed save check for a Bases row still waiting on its own check", async () => {
    const { a, change, validate } = await setup();
    document.body.insertAdjacentHTML(
      "beforeend",
      `
        <div class="bases-view"><div class="bases-tr">
          <div class="bases-td" data-property="file.name"><a data-href="A.md">A</a></div>
          <div class="bases-td" data-property="note.status">open</div>
        </div></div>`
    );
    await vi.advanceTimersByTimeAsync(80);
    let finish!: () => void;
    validate.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return [];
    });
    change(a, "bad");
    await vi.advanceTimersByTimeAsync(1200);
    finish();
    await vi.advanceTimersByTimeAsync(100);
    expect(document.querySelector("[data-mv-validator]")).not.toBeNull();
    expect(document.querySelector(".mv-bases-error")).not.toBeNull();
  });

  it("does not validate a Base or schema file with the manual command", async () => {
    const { plugin, app, active, validate } = await setup();
    const file = await app.vault.create("Test.base", "");
    const resolve = vi.spyOn(plugin.resolver, "resolveForNote");
    for (const target of [file, app.vault.getFileByPath(schemaPath)!]) {
      active.mockReturnValue(target);
      await plugin.commands__.get("validate-current-note")!.callback!();
    }
    expect(resolve).not.toHaveBeenCalled();
    expect(validate).not.toHaveBeenCalled();
  });

  it("keeps a schema deletion that happens during a full reload", async () => {
    const { plugin, app } = await setup();
    let finish!: (value: string) => void;
    vi.spyOn(app.vault, "cachedRead").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    const reload = plugin.reloadSchemas();
    await app.vault.delete(app.vault.getFileByPath(schemaPath)!);
    finish(manifest);
    await reload;
    expect(plugin.cache.getAll()).toHaveLength(0);
  });
  it("refreshes an open link when its target appears, moves or disappears", async () => {
    const { a, content, app, change } = await setup({ enableOnSave: false });
    await app.vault.modify(
      app.vault.getFileByPath(schemaPath)!,
      manifest.replace(/type: select[^]*?\n---/, "type: link\n---")
    );
    vi.spyOn(app.metadataCache, "getFirstLinkpathDest").mockImplementation((name: string) =>
      app.vault.getFileByPath(name + ".md")
    );
    change(a, "[[Target|Link]]");
    await vi.advanceTimersByTimeAsync(80);
    expect(content.textContent).toContain("non-existent");
    const target = await app.vault.create("Target.md", "");
    await vi.advanceTimersByTimeAsync(80);
    expect(content.querySelector(".mv-sidebar-row")).toBeNull();
    await app.vault.rename(target, "Elsewhere.md");
    await vi.advanceTimersByTimeAsync(80);
    expect(content.textContent).toContain("non-existent");
    await app.vault.rename(target, "Target.md");
    await vi.advanceTimersByTimeAsync(80);
    expect(content.querySelector(".mv-sidebar-row")).toBeNull();
    await app.vault.delete(target);
    await vi.advanceTimersByTimeAsync(80);
    expect(document.querySelector("[data-mv-validator]")).not.toBeNull();
  });

  it("keeps Properties working when Bases is disabled mid check", async () => {
    const { plugin, a, change, validate } = await setup({ enableOnSave: false });
    let finish!: () => void;
    validate.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return [
        {
          field: "status",
          severity: "error",
          rule: "options",
          manifestPath: schemaPath,
          autoFixed: false,
          message: "bad",
        },
      ];
    });
    change(a, "bad");
    await vi.advanceTimersByTimeAsync(60);
    plugin.toggleBasesValidator(false);
    finish();
    await vi.advanceTimersByTimeAsync(80);
    expect(document.querySelector("[data-mv-validator]")).not.toBeNull();
  });
  it("discards a pending check when a missing link starts resolving", async () => {
    const { app, a, content, change, validate } = await setup();
    await app.vault.modify(
      app.vault.getFileByPath(schemaPath)!,
      manifest.replace(/type: select[^]*?\n---/, "type: link\n---")
    );
    vi.spyOn(app.metadataCache, "getFirstLinkpathDest").mockImplementation((name: string) =>
      app.vault.getFileByPath(name + ".md")
    );
    change(a, "[[Target]]");
    await vi.advanceTimersByTimeAsync(80);
    let finish!: () => void;
    validate.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return [
        {
          field: "status",
          severity: "error",
          rule: "link-exists",
          manifestPath: schemaPath,
          autoFixed: false,
          message: "old",
        },
      ];
    });
    await vi.advanceTimersByTimeAsync(1000);
    await app.vault.create("Target.md", "");
    await vi.advanceTimersByTimeAsync(80);
    finish();
    await vi.advanceTimersByTimeAsync(30);
    expect(content.querySelector(".mv-sidebar-row")).toBeNull();
    expect(document.querySelector("[data-mv-validator]")).toBeNull();
  });
});
