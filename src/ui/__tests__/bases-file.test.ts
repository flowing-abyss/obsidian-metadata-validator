import { type App, TFile } from "obsidian";
import { afterEach, describe, expect, it } from "vitest";
import { resolveBasesFilePath } from "../bases-file";

afterEach(() => document.body.replaceChildren());

function setup() {
  const root = document.body.createDiv("bases-view");
  const row = root.createDiv("bases-tr");
  const otherRow = root.createDiv("bases-tr");
  const file = TFile.create__({} as never, "Notes/current.md");
  const other = TFile.create__({} as never, "Notes/other.md");
  const model = { el: row, entry: { file } };
  const controller = {
    viewContainerEl: root,
    // Grouping/sorting need not match the order in the DOM.
    view: { rows: [{ el: otherRow, entry: { file: other } }, model] },
  };
  const registry = { "config-changed": [{ ctx: controller }] };
  const app = { vault: { _: registry } } as unknown as App;
  return { app, row, file, other, model, controller, registry };
}

describe("Bases row file identity", () => {
  it("uses the live row model, not row order or a link to another note", () => {
    const { app, row, file, other } = setup();
    row.createDiv({ attr: { "data-property": "note.related" } }).createSpan({
      attr: { "data-href": other.path },
    });
    expect(resolveBasesFilePath(app, row)).toBe(file.path);
  });

  it("reads the current entry when Bases recycles a rendered row", () => {
    const { app, row, file, other, model } = setup();
    expect(resolveBasesFilePath(app, row)).toBe(file.path);
    model.entry = { file: other };
    expect(resolveBasesFilePath(app, row)).toBe(other.path);
  });

  it("matches the exact Bases view, including a base embedded in a note", () => {
    const { app, row, file, other, controller, registry } = setup();
    const otherRoot = document.body.createDiv("bases-view");
    registry["config-changed"].unshift({
      ctx: { viewContainerEl: otherRoot, view: { rows: [{ el: row, entry: { file: other } }] } },
    });
    const embed = document.body.createDiv("internal-embed");
    embed.appendChild(controller.viewContainerEl);
    expect(resolveBasesFilePath(app, row)).toBe(file.path);
  });

  it.each([undefined, null, {}, { "config-changed": {} }, { "config-changed": [null, {}] }])(
    "falls back safely when the event registry is unavailable: %j",
    (registry) => {
      const { row } = setup();
      const app = { vault: { _: registry } } as unknown as App;
      expect(resolveBasesFilePath(app, row)).toBeNull();
      const cell = row.createDiv("bases-td");
      cell.setAttribute("data-property", "file.name");
      cell.createSpan({ attr: { "data-href": "Notes/visible.md" } });
      expect(resolveBasesFilePath(app, row)).toBe("Notes/visible.md");
    }
  );

  it.each([null, {}, { rows: {} }, { rows: [null, {}] }])(
    "ignores unsupported table internals: %j",
    (view) => {
      const { app, row, controller } = setup();
      Object.assign(controller, { view });
      expect(resolveBasesFilePath(app, row)).toBeNull();
    }
  );

  it("rejects an entry without a real vault file", () => {
    const { app, row, model } = setup();
    Object.assign(model, { entry: { file: { path: "Notes/pretend.md" } } });
    expect(resolveBasesFilePath(app, row)).toBeNull();
  });
});
