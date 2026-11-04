import { type App, Component, Events, type EventRef, TFile } from "obsidian";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { SchemaResolver } from "../../schema/resolver";
import type { PluginSettings } from "../../settings";
import type { ManifestField, ResolvedSchema } from "../../types";
import { BasesDecorator } from "../bases-decorator";

const { openQuickEdit, createQuickEdit, openPicker, createPicker } = vi.hoisted(() => ({
  openQuickEdit: vi.fn(),
  createQuickEdit: vi.fn(),
  openPicker: vi.fn(),
  createPicker: vi.fn(),
}));

vi.mock("../quick-edit-modal", () => ({
  QuickEditModal: class {
    constructor(...args: unknown[]) {
      createQuickEdit(...args);
    }

    open(): void {
      openQuickEdit();
    }
  },
}));

vi.mock("../picker-modal", () => ({
  PickerModal: class {
    constructor(...args: unknown[]) {
      createPicker(...args);
    }

    open(): void {
      openPicker();
    }
  },
}));

let decorator: BasesDecorator;

function setup(valueHtml: string, field: ManifestField = { type: "number" }) {
  document.body.innerHTML = `
    <div class="bases-view">
      <div class="bases-tr">
        <div class="bases-td" data-property="file.name">
          <span class="internal-link" data-href="Notes/daily.md">daily</span>
        </div>
        <div class="bases-td" data-property="note.rating">${valueHtml}</div>
      </div>
    </div>
  `;

  const file = TFile.create__({} as never, "Notes/daily.md");
  const schema: ResolvedSchema = {
    manifestPath: "schemas/daily/manifest.md",
    rules: [],
    parseErrors: [],
    linkDependencies: [],
    inheritanceChain: ["schemas/daily/manifest.md"],
    name: "daily",
    priority: 0,
    target: {},
    fields: { rating: field },
    formatting: {},
  };
  const frontmatter = { rating: 5 };
  const listeners = new Map<EventRef, (file: TFile) => void>();
  const onChanged = vi.fn((_name: string, callback: (file: TFile) => void) => {
    const ref = {} as EventRef;
    listeners.set(ref, callback);
    return ref;
  });
  const offref = vi.fn((ref: EventRef) => listeners.delete(ref));
  const workspaceEvents = new Events();
  const workspace = {
    containerEl: document.body,
    iterateAllLeaves: vi.fn(),
    on: workspaceEvents.on.bind(workspaceEvents),
  };
  const app = {
    workspace,
    vault: { getAbstractFileByPath: vi.fn(() => file) },
    metadataCache: { getFileCache: vi.fn(() => ({ frontmatter })), on: onChanged, offref },
  } as unknown as App;
  const resolveForNote = vi.fn<SchemaResolver["resolveForNote"]>(() => schema);
  const resolver = { resolveForNote } as unknown as SchemaResolver;
  const settings = { interceptBases: true } as PluginSettings;
  decorator = new BasesDecorator(app, resolver, settings);
  decorator.attach();

  const cell = document.querySelector<HTMLElement>("[data-property='note.rating']")!;
  return {
    app,
    file,
    frontmatter,
    schema,
    resolveForNote,
    settings,
    cell,
    listeners,
    onChanged,
    offref,
    workspace,
    workspaceEvents,
  };
}

function createPopout(cell: HTMLElement) {
  const frame = document.createElement("iframe");
  document.body.appendChild(frame);
  const doc = frame.contentDocument!;
  const win = frame.contentWindow!;
  Object.defineProperty(doc.body, "win", { value: win });
  doc.body.appendChild(cell.closest(".bases-view")!.cloneNode(true));
  vi.spyOn(win, "requestAnimationFrame").mockImplementation((callback) => {
    callback(0);
    return 1;
  });
  return { doc, win, cell: doc.querySelector<HTMLElement>("[data-property='note.rating']")! };
}

function rightClick(target: Element): { down: MouseEvent; menu: MouseEvent } {
  const down = new MouseEvent("mousedown", { button: 2, bubbles: true, cancelable: true });
  const menu = new MouseEvent("contextmenu", { button: 2, bubbles: true, cancelable: true });
  target.dispatchEvent(down);
  target.dispatchEvent(menu);
  return { down, menu };
}

describe("BasesDecorator", () => {
  // obsidian-test-mocks 1.1.1 installs these getters as methods. Match Obsidian's
  // actual Node.doc / Node.win properties while exercising window ownership.
  const originalDoc = Object.getOwnPropertyDescriptor(Node.prototype, "doc")!;
  const originalWin = Object.getOwnPropertyDescriptor(Node.prototype, "win")!;
  beforeAll(() => {
    Object.defineProperties(Node.prototype, {
      doc: {
        configurable: true,
        get(this: Node) {
          return this.ownerDocument ?? document;
        },
      },
      win: {
        configurable: true,
        get(this: Node) {
          return (this.ownerDocument ?? document).defaultView;
        },
      },
    });
  });
  afterAll(() => {
    Object.defineProperties(Node.prototype, { doc: originalDoc, win: originalWin });
  });

  beforeEach(() => {
    document.body.innerHTML = "";
    vi.clearAllMocks();
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
      callback(0);
      return 1;
    });
    // The mock only drops its EventRef array on unload. Supply Obsidian's real
    // unregister behavior so these tests can detect leaked workspace handlers.
    vi.spyOn(Component.prototype, "registerEvent").mockImplementation(function (ref) {
      const eventRef = ref as EventRef & { e: Events };
      this.register(() => eventRef.e.offref(ref));
    });
  });

  afterEach(() => {
    decorator.detach();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("lets a Bases checkbox toggle without opening the quick editor", async () => {
    const { cell, resolveForNote } = setup('<input type="checkbox">', { type: "boolean" });
    const checkbox = cell.querySelector<HTMLInputElement>("input")!;

    checkbox.click();
    await vi.dynamicImportSettled();

    expect(checkbox.checked).toBe(true);
    expect(resolveForNote).not.toHaveBeenCalled();
    expect(openQuickEdit).not.toHaveBeenCalled();
  });

  it.each([
    '<input type="number" value="5">',
    '<input type="number" value="5" contenteditable="false">',
    '<input type="number">',
    '<input type="text" value="daily">',
    "<textarea>daily</textarea>",
    '<div contenteditable="true"><span>daily</span></div>',
  ])("leaves native editor left clicks alone: %s", async (html) => {
    const { cell } = setup(html);
    const target = cell.querySelector<HTMLElement>("span, input, textarea")!;
    const nativeClick = vi.fn();
    cell.addEventListener("click", nativeClick);
    const event = new MouseEvent("click", { button: 0, bubbles: true, cancelable: true });

    target.dispatchEvent(event);
    await vi.dynamicImportSettled();

    expect(nativeClick).toHaveBeenCalledOnce();
    expect(event.defaultPrevented).toBe(false);
    expect(openQuickEdit).not.toHaveBeenCalled();
    expect(openPicker).not.toHaveBeenCalled();
  });

  describe.each(["list", "multilink"] as const)("native %s value removal", (type) => {
    const pillHtml = `
      <div class="multi-select-pill">
        <div class="multi-select-pill-content">first</div>
        <div class="multi-select-pill-remove-button">
          <svg class="svg-icon lucide-x"><path d="M18 6 6 18"></path></svg>
        </div>
      </div>
      <div class="multi-select-pill"><div class="multi-select-pill-content">keep</div></div>
    `;

    it.each([".multi-select-pill-remove-button", "svg", "path"])(
      "lets the native remove handler receive a click on %s",
      async (selector) => {
        const { cell, resolveForNote } = setup(pillHtml, { type });
        const values = ["first", "keep"];
        const remove = cell.querySelector(".multi-select-pill-remove-button")!;
        const nativeRemove = vi.fn(() => {
          values.splice(0, 1);
          remove.closest(".multi-select-pill")!.remove();
        });
        remove.addEventListener("click", nativeRemove);
        const event = new MouseEvent("click", { button: 0, bubbles: true, cancelable: true });

        cell.querySelector(selector)!.dispatchEvent(event);
        await vi.dynamicImportSettled();

        expect(nativeRemove).toHaveBeenCalledOnce();
        expect(values).toEqual(["keep"]);
        expect(event.defaultPrevented).toBe(false);
        expect(resolveForNote).not.toHaveBeenCalled();
        expect(openPicker).not.toHaveBeenCalled();
        expect(openQuickEdit).not.toHaveBeenCalled();
      }
    );

    it.each([".multi-select-pill-remove-button", "svg", "path"])(
      "preserves native right-clicks on the remove control's %s",
      async (selector) => {
        const { cell, resolveForNote } = setup(pillHtml, { type });
        const nativeMouseDown = vi.fn();
        const nativeMenu = vi.fn();
        cell.addEventListener("mousedown", nativeMouseDown);
        cell.addEventListener("contextmenu", nativeMenu);

        const { down, menu } = rightClick(cell.querySelector(selector)!);
        await vi.dynamicImportSettled();

        expect(nativeMouseDown).toHaveBeenCalledOnce();
        expect(nativeMenu).toHaveBeenCalledOnce();
        expect(down.defaultPrevented).toBe(false);
        expect(menu.defaultPrevented).toBe(false);
        expect(resolveForNote).not.toHaveBeenCalled();
        expect(openPicker).not.toHaveBeenCalled();
        expect(openQuickEdit).not.toHaveBeenCalled();
      }
    );
  });

  it.each(["5", ""])(
    "opens the number modal on right-click without starting a native edit (value: %s)",
    async (value) => {
      // Bases registers document capture handlers before the plugin is attached.
      const nativeMouseDown = vi.fn();
      document.addEventListener("mousedown", nativeMouseDown, { capture: true });
      const { app, file, schema, cell } = setup(`<input type="number" value="${value}">`);
      try {
        const { down, menu } = rightClick(cell.querySelector<HTMLInputElement>("input")!);
        await vi.dynamicImportSettled();

        expect(nativeMouseDown).not.toHaveBeenCalled();
        expect(down.defaultPrevented).toBe(true);
        expect(menu.defaultPrevented).toBe(true);
        expect(openQuickEdit).toHaveBeenCalledOnce();
        expect(createQuickEdit).toHaveBeenCalledWith(app, file, "rating", schema.fields.rating, 5);
      } finally {
        document.removeEventListener("mousedown", nativeMouseDown, { capture: true });
      }
    }
  );

  it("cancels a focused native edit before opening the modal with fresh metadata", async () => {
    const { app, file, schema, cell, frontmatter } = setup('<input type="number" value="5">');
    const input = cell.querySelector<HTMLInputElement>("input")!;
    const escape = vi.fn((event: KeyboardEvent) => {
      if (event.key === "Escape") {
        expect(openQuickEdit).not.toHaveBeenCalled();
        frontmatter.rating = 6;
      }
    });
    input.addEventListener("keydown", escape);
    input.focus();

    rightClick(input);
    await vi.dynamicImportSettled();

    expect(escape).toHaveBeenCalledOnce();
    expect(createQuickEdit).toHaveBeenCalledWith(app, file, "rating", schema.fields.rating, 6);
  });

  it("still opens the number modal from empty cell padding", async () => {
    const { cell } = setup('<input type="number">');

    rightClick(cell);
    await vi.dynamicImportSettled();

    expect(openQuickEdit).toHaveBeenCalledOnce();
  });

  it.each([
    "date",
    "number",
    "text",
    "url",
    "list",
    "select",
    "multiselect",
    "link",
    "multilink",
  ] as const)(
    "opens the %s editor when horizontal scrolling unmounts the file-name cell",
    async (type) => {
      const { app, file, cell } = setup('<div contenteditable="true">value</div>', { type });
      const row = cell.closest<HTMLElement>(".bases-tr")!;
      Object.assign(app.vault, {
        _: {
          "config-changed": [
            {
              ctx: {
                viewContainerEl: cell.closest(".bases-view"),
                view: { rows: [{ el: row, entry: { file } }] },
              },
            },
          ],
        },
      });
      row.querySelector('[data-property="file.name"]')!.remove();

      const { down, menu } = rightClick(cell.firstElementChild as HTMLElement);
      await vi.dynamicImportSettled();

      expect(down.defaultPrevented).toBe(true);
      expect(menu.defaultPrevented).toBe(true);
      if (["select", "multiselect", "link", "multilink"].includes(type)) {
        expect(openPicker).toHaveBeenCalledOnce();
        expect(createPicker.mock.calls[0]?.[5]).toBe(file);
      } else {
        expect(openQuickEdit).toHaveBeenCalledOnce();
        expect(createQuickEdit.mock.calls[0]?.[1]).toBe(file);
      }
    }
  );

  it("opens a clicked value chip without a mounted file-name column", async () => {
    const { app, file, cell } = setup('<span class="multi-select-pill">daily</span>', {
      type: "select",
    });
    const row = cell.closest<HTMLElement>(".bases-tr")!;
    Object.assign(app.vault, {
      _: {
        "config-changed": [
          {
            ctx: {
              viewContainerEl: cell.closest(".bases-view"),
              view: { rows: [{ el: row, entry: { file } }] },
            },
          },
        ],
      },
    });
    row.querySelector('[data-property="file.name"]')!.remove();

    (cell.firstElementChild as HTMLElement).click();
    await vi.dynamicImportSettled();

    expect(openPicker).toHaveBeenCalledOnce();
    expect(createPicker.mock.calls[0]?.[5]).toBe(file);
  });

  it.each(["disabled", "no schema", "unknown field"])(
    "preserves native right-clicks when the plugin does not handle the field: %s",
    async (reason) => {
      const { settings, schema, resolveForNote, cell } = setup('<input type="number">');
      if (reason === "disabled") settings.interceptBases = false;
      if (reason === "no schema") resolveForNote.mockReturnValue(null);
      if (reason === "unknown field") schema.fields = {};
      const nativeMouseDown = vi.fn();
      cell.addEventListener("mousedown", nativeMouseDown);

      const { down, menu } = rightClick(cell);
      await vi.dynamicImportSettled();

      expect(nativeMouseDown).toHaveBeenCalledOnce();
      expect(down.defaultPrevented).toBe(false);
      expect(menu.defaultPrevented).toBe(false);
      expect(openQuickEdit).not.toHaveBeenCalled();
    }
  );

  it.each([
    '<input type="checkbox">',
    '<span role="checkbox"><span>reviewed</span></span>',
    '<span data-href="Notes/linked.md">linked</span>',
    '<a href="https://example.com">linked</a>',
    '<span class="multi-select-pill">value</span>',
  ])("preserves native right-clicks on checkboxes, links, and chips: %s", async (html) => {
    const { cell } = setup(html);
    const nativeMouseDown = vi.fn();
    cell.addEventListener("mousedown", nativeMouseDown);

    const { menu } = rightClick(cell.firstElementChild as HTMLElement);
    await vi.dynamicImportSettled();

    expect(nativeMouseDown).toHaveBeenCalledOnce();
    expect(menu.defaultPrevented).toBe(false);
    expect(openQuickEdit).not.toHaveBeenCalled();
  });

  it("still opens the picker when left-clicking a value chip", async () => {
    const { cell } = setup('<span class="multi-select-pill">daily</span>', { type: "select" });

    (cell.firstElementChild as HTMLElement).click();
    await vi.dynamicImportSettled();

    expect(openPicker).toHaveBeenCalledOnce();
    expect(openQuickEdit).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "keeps chip clicks intact inside an editable parent (embed boundary: %s)",
    async (boundary) => {
      const { cell } = setup('<span class="multi-select-pill">daily</span>', { type: "select" });
      const bases = cell.closest<HTMLElement>(".bases-view")!;
      const editor = document.createElement("div");
      editor.className = "cm-content";
      editor.contentEditable = "true";
      editor.setAttribute("contenteditable", "true");
      if (boundary) bases.setAttribute("contenteditable", "false");
      document.body.appendChild(editor);
      editor.appendChild(bases);
      const chip = cell.firstElementChild as HTMLElement;

      chip.click();
      await vi.dynamicImportSettled();
      expect(openPicker).toHaveBeenCalledOnce();

      const { down, menu } = rightClick(chip);
      await vi.dynamicImportSettled();
      expect(down.defaultPrevented).toBe(false);
      expect(menu.defaultPrevented).toBe(false);
      expect(openPicker).toHaveBeenCalledOnce();
    }
  );

  it("attaches only once and removes listeners from their original document", async () => {
    const { cell } = setup("<span>daily</span>", { type: "select" });
    const remove = vi.spyOn(document.body, "removeEventListener");
    decorator.attach();
    (cell.firstElementChild as HTMLElement).click();
    await vi.dynamicImportSettled();
    expect(openPicker).toHaveBeenCalledOnce();

    vi.stubGlobal("activeDocument", document.implementation.createHTMLDocument("Another window"));
    decorator.detach();
    expect(remove).toHaveBeenCalledWith("click", expect.any(Function), { capture: true });
    expect(remove).toHaveBeenCalledWith("contextmenu", expect.any(Function), { capture: true });
    (cell.firstElementChild as HTMLElement).click();
    await vi.dynamicImportSettled();
    expect(openPicker).toHaveBeenCalledOnce();
  });

  it("cancels a queued modal frame when detached", async () => {
    const frames: FrameRequestCallback[] = [];
    vi.mocked(window.requestAnimationFrame).mockImplementation((callback) => {
      frames.push(callback);
      return 42;
    });
    const cancel = vi.spyOn(window, "cancelAnimationFrame");
    const { cell } = setup('<input type="number">');

    rightClick(cell);
    decorator.detach();
    expect(cancel).toHaveBeenCalledWith(42);
    frames[0]?.(0);
    await vi.dynamicImportSettled();
    expect(openQuickEdit).not.toHaveBeenCalled();
  });

  it("attaches to existing popouts and uses their window for the mousedown gate", async () => {
    const { cell, workspace } = setup('<input type="number">');
    decorator.detach();
    const frame = document.createElement("iframe");
    document.body.appendChild(frame);
    const otherDocument = frame.contentDocument!;
    const otherWindow = frame.contentWindow!;
    Object.defineProperty(otherDocument.body, "win", { value: otherWindow });
    otherDocument.body.appendChild(cell.closest(".bases-view")!);
    workspace.iterateAllLeaves.mockImplementation((callback) => {
      callback({ view: { containerEl: otherDocument.body } });
    });
    vi.stubGlobal("activeDocument", otherDocument);
    decorator.attach();
    const nativeMouseDown = vi.fn();
    otherDocument.addEventListener("mousedown", nativeMouseDown);
    const event = new MouseEvent("mousedown", { button: 2, bubbles: true, cancelable: true });

    cell.querySelector("input")!.dispatchEvent(event);

    expect(nativeMouseDown).not.toHaveBeenCalled();
    expect(event.defaultPrevented).toBe(true);
  });

  it("handles a newly opened popout and the main window at the same time", async () => {
    const { cell, workspaceEvents } = setup('<input type="number">');
    const popout = createPopout(cell);
    workspaceEvents.trigger("window-open", { doc: popout.doc }, popout.win);

    expect(popout.cell.win).toBe(popout.win);
    expect(cell.win).toBe(window);
    expect(rightClick(popout.cell).menu.defaultPrevented).toBe(true);
    expect(popout.win.requestAnimationFrame).toHaveBeenCalledOnce();
    await vi.dynamicImportSettled();
    expect(openQuickEdit).toHaveBeenCalledOnce();
    expect(rightClick(cell).menu.defaultPrevented).toBe(true);
    expect(window.requestAnimationFrame).toHaveBeenCalledOnce();
    await vi.dynamicImportSettled();

    expect(openQuickEdit).toHaveBeenCalledTimes(2);
    decorator.detach();
    expect(rightClick(popout.cell).menu.defaultPrevented).toBe(false);
    expect(rightClick(cell).menu.defaultPrevented).toBe(false);
    workspaceEvents.trigger("window-open", { doc: popout.doc }, popout.win);
    expect(rightClick(popout.cell).menu.defaultPrevented).toBe(false);
  });

  it("cancels a closed popout's pending modal without disabling the main window", async () => {
    const { cell, workspaceEvents } = setup('<input type="number">');
    const popout = createPopout(cell);
    const frames: FrameRequestCallback[] = [];
    vi.mocked(popout.win.requestAnimationFrame).mockImplementation((callback) => {
      frames.push(callback);
      return 42;
    });
    const cancel = vi.spyOn(popout.win, "cancelAnimationFrame");
    workspaceEvents.trigger("window-open", { doc: popout.doc }, popout.win);
    rightClick(popout.cell);
    expect(frames).toHaveLength(1);

    workspaceEvents.trigger("window-close", { doc: popout.doc }, popout.win);
    expect(cancel).toHaveBeenCalledWith(42);
    frames[0]?.(0);
    expect(rightClick(popout.cell).menu.defaultPrevented).toBe(false);
    rightClick(cell);
    await vi.dynamicImportSettled();

    expect(openQuickEdit).toHaveBeenCalledOnce();
  });

  it("does not open a pending imported modal after its popout is closed", async () => {
    const { cell, workspaceEvents } = setup("<span>daily</span>", { type: "select" });
    const popout = createPopout(cell);
    workspaceEvents.trigger("window-open", { doc: popout.doc }, popout.win);

    const click = new MouseEvent("click", { bubbles: true, cancelable: true });
    popout.cell.firstElementChild!.dispatchEvent(click);
    expect(click.defaultPrevented).toBe(true);
    workspaceEvents.trigger("window-close", { doc: popout.doc }, popout.win);
    await vi.dynamicImportSettled();

    expect(openPicker).not.toHaveBeenCalled();
  });

  it("preserves a second legitimate save immediately after a picker save", async () => {
    const { app, cell, file, frontmatter, listeners } = setup("<span>daily</span>", {
      type: "select",
    });
    Object.assign(app, {
      fileManager: {
        processFrontMatter: vi.fn((_file: TFile, update: (fm: Record<string, unknown>) => void) => {
          update(frontmatter);
          return Promise.resolve();
        }),
      },
    });
    rightClick(cell);
    await vi.dynamicImportSettled();
    const onSaved = createPicker.mock.calls[0]?.[6] as ((value: unknown) => void) | undefined;

    onSaved?.("first");
    Object.assign(frontmatter, { rating: "first" });
    for (const listener of listeners.values()) listener(file);
    Object.assign(frontmatter, { rating: "second" });
    for (const listener of listeners.values()) listener(file);

    expect(frontmatter.rating).toBe("second");
  });

  it.each(["left", "right"])(
    "does not open a pending %s-click modal after detach and reattach",
    async (button) => {
      const { cell } = setup("<span>daily</span>", { type: "select" });
      if (button === "left") (cell.firstElementChild as HTMLElement).click();
      else rightClick(cell);

      decorator.detach();
      decorator.attach();
      await vi.dynamicImportSettled();
      expect(openPicker).not.toHaveBeenCalled();
    }
  );
});
