import { App, Setting, type PluginManifest } from "obsidian";
import { afterEach, describe, expect, it, vi } from "vitest";
import MetadataValidatorPlugin from "../main";
import { ManifestCache } from "../manifest/cache";
import { SchemaResolver } from "../schema/resolver";
import { MetadataValidatorSettingTab } from "../settings";

afterEach(() => {
  document.body.replaceChildren();
  vi.restoreAllMocks();
});

async function setup() {
  const app = App.createConfigured__({
    files: {
      "schemas/book/manifest.md": "---\nname: Books\ntarget: { query: '#book' }\n---",
      "schemas/book/story/manifest.md": "---\nname: Stories\n---",
      "schemas/rules.md": "---\nname: Shared\nrules: []\n---",
    },
  });
  const plugin = new MetadataValidatorPlugin(app, { id: "metadata-validator" } as PluginManifest);
  plugin.cache = new ManifestCache(app, "schemas");
  await plugin.cache.load();
  plugin.resolver = new SchemaResolver(plugin.cache);
  plugin.resolver.rebuild();
  const tab = new MetadataValidatorSettingTab(app, plugin);
  document.body.append(tab.containerEl);
  return { tab, plugin };
}

describe("Obsidian settings", () => {
  it.each(["definitions", "legacy"])(
    "renders and refreshes the schema hierarchy with %s",
    async (mode) => {
      const { tab, plugin } = await setup();
      if (mode === "legacy") tab.display();
      else {
        for (const group of tab.getSettingDefinitions()) {
          if (group.type === "group") {
            for (const item of group.items) item.render(new Setting(tab.containerEl));
          }
        }
      }
      await vi.dynamicImportSettled();
      const root = tab.containerEl;
      expect(root.querySelector(".mv-tree-children")?.textContent).toContain("Stories");
      expect(root.textContent).toContain("Shared");
      const open = vi.spyOn(plugin, "openSchemaEditor").mockResolvedValue();
      root.querySelector<HTMLElement>(".mv-tree-toggle")!.click();
      expect(root.querySelector(".mv-tree-children")?.classList.contains("is-collapsed")).toBe(
        true
      );
      expect(open).not.toHaveBeenCalled();
      root.querySelector<HTMLElement>(".mv-tree-row")!.click();
      expect(open).toHaveBeenCalledWith("schemas/book/manifest.md");
      plugin.cache.delete("schemas/book/story/manifest.md");
      tab.refreshTree();
      await vi.dynamicImportSettled();
      expect(root.textContent).not.toContain("Stories");
      tab.hide();
    }
  );
});
