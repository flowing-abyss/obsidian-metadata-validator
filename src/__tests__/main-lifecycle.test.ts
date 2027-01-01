import type { App, PluginManifest, TFile } from "obsidian";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import MetadataValidatorPlugin from "../main";
import { ManifestCache } from "../manifest/cache";
import { SchemaResolver } from "../schema/resolver";
import { CssInjector } from "../ui/css-injector";
import { PropertyDecorator } from "../ui/decorator";
import { ExplorerBadges } from "../ui/explorer-badges";
import * as noteValidation from "../validation/validate-note";
import type { ResolvedSchema } from "../types";

const lazy = vi.hoisted(() => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  return { gate, release, decoratorAttach: vi.fn(), validatorAttach: vi.fn() };
});
vi.mock("../ui/bases-decorator", async () => {
  await lazy.gate;
  return {
    BasesDecorator: class {
      attach = lazy.decoratorAttach;
      detach = vi.fn();
    },
  };
});
vi.mock("../ui/bases-validator", async () => {
  await lazy.gate;
  return {
    BasesValidator: class {
      attach = lazy.validatorAttach;
      detach = vi.fn();
    },
  };
});

describe("plugin startup cancellation", () => {
  beforeEach(() => vi.spyOn(CssInjector.prototype, "update").mockImplementation(() => {}));
  afterEach(() => vi.restoreAllMocks());

  function setup() {
    let ready!: () => Promise<void>;
    const app = {
      viewRegistry: { registerView: vi.fn(), unregisterView: vi.fn() },
      workspace: {
        layoutReady: false,
        containerEl: document.body,
        iterateAllLeaves: vi.fn(),
        onLayoutReady: (callback: () => Promise<void>) => (ready = callback),
        getActiveFile: () => null,
        getLeavesOfType: () => [],
        on: vi.fn(),
      },
      vault: { on: vi.fn() },
      metadataCache: { on: vi.fn(), getFileCache: () => ({ frontmatter: {} }) },
    } as unknown as App;
    const plugin = new MetadataValidatorPlugin(app, { id: "metadata-validator" } as PluginManifest);
    // The strict mock throws on absent fields instead of returning undefined.
    Object.assign(plugin, {
      cache: undefined,
      decorator: undefined,
      cssInjector: undefined,
      badges: undefined,
    });
    return { plugin, app, ready: () => ready() };
  }

  it("restores the sidebar without starting settings or schema I/O before layout", async () => {
    const { plugin, app, ready } = setup();
    const settings = vi.spyOn(plugin, "loadSettings");
    const load = vi.spyOn(ManifestCache.prototype, "load").mockResolvedValue();
    await plugin.onload();
    expect(app.viewRegistry.registerView).toHaveBeenCalledOnce();
    expect(settings).not.toHaveBeenCalled();
    expect(load).not.toHaveBeenCalled();
    plugin.onunload();
    await ready();
    expect(settings).not.toHaveBeenCalled();
  });

  it("stops startup if unloaded while settings are loading", async () => {
    const { plugin, ready } = setup();
    let finish!: () => void;
    vi.spyOn(plugin, "loadSettings").mockReturnValue(new Promise((resolve) => (finish = resolve)));
    await plugin.onload();
    const loading = ready();
    expect(() => plugin.onunload()).not.toThrow();
    finish();
    await loading;
    expect(plugin.cache).toBeUndefined();
  });

  it("ignores layout-ready callbacks delivered after unload", async () => {
    const { plugin, ready } = setup();
    const load = vi.spyOn(ManifestCache.prototype, "load").mockResolvedValue();
    await plugin.onload();
    plugin.onunload();
    await ready();
    expect(load).not.toHaveBeenCalled();
  });

  it("does not attach UI or register events after schema loading finishes on an unloaded plugin", async () => {
    const { plugin, app, ready } = setup();
    let finish!: () => void;
    vi.spyOn(ManifestCache.prototype, "load").mockReturnValue(
      new Promise((resolve) => (finish = resolve))
    );
    const rebuild = vi.spyOn(SchemaResolver.prototype, "rebuild");
    const attach = vi.spyOn(PropertyDecorator.prototype, "attach");
    const command = vi.spyOn(plugin, "addCommand");
    await plugin.onload();
    const layout = ready();
    await vi.waitFor(() => expect(ManifestCache.prototype.load).toHaveBeenCalledOnce());
    plugin.onunload();
    finish();
    await layout;
    expect(rebuild).not.toHaveBeenCalled();
    expect(attach).not.toHaveBeenCalled();
    expect(command).not.toHaveBeenCalled();
    expect(app.vault.on).not.toHaveBeenCalled();
  });

  it("does not attach lazy Bases integrations when their imports finish after unload", async () => {
    const { plugin, ready } = setup();
    vi.spyOn(ManifestCache.prototype, "load").mockResolvedValue();
    vi.spyOn(SchemaResolver.prototype, "rebuild").mockImplementation(() => {});
    vi.spyOn(PropertyDecorator.prototype, "attach").mockImplementation(() => {});
    vi.spyOn(PropertyDecorator.prototype, "decorateNow").mockImplementation(() => {});
    await plugin.onload();
    await ready();
    plugin.onunload();
    lazy.release();
    await vi.dynamicImportSettled();
    expect(lazy.decoratorAttach).not.toHaveBeenCalled();
    expect(lazy.validatorAttach).not.toHaveBeenCalled();
  });

  it("does not redraw badges or properties when note validation completes after unload", async () => {
    const { plugin, ready } = setup();
    vi.spyOn(ManifestCache.prototype, "load").mockResolvedValue();
    type Outcome = Awaited<ReturnType<typeof noteValidation.validateNote>>;
    let finish!: (outcome: Outcome) => void;
    vi.spyOn(noteValidation, "validateNote").mockReturnValue(
      new Promise((resolve) => (finish = resolve))
    );
    const render = vi.spyOn(ExplorerBadges.prototype, "render").mockImplementation(() => {});
    const decorate = vi
      .spyOn(PropertyDecorator.prototype, "decorateNow")
      .mockImplementation(() => {});
    await plugin.onload();
    await ready();
    decorate.mockClear();
    plugin.settings.showFileExplorerBadges = true;
    const file = { path: "note.md", basename: "note", extension: "md" } as TFile;
    const pending = (
      plugin as unknown as { validateAndUpdate(file: TFile): Promise<void> }
    ).validateAndUpdate(file);
    plugin.onunload();
    finish({
      validatedPath: file.path,
      schema: { manifestPath: "schema.md" } as ResolvedSchema,
      results: [],
      moved: false,
      written: false,
    });
    await pending;
    expect(render).not.toHaveBeenCalled();
    expect(decorate).not.toHaveBeenCalled();
  });
});
