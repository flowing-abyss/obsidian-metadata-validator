import { afterEach, describe, it, expect, vi } from "vitest";
import { ContextMenuModal } from "../context-menu-modal";
import { type App, Component, Events, type EventRef, type TFile } from "obsidian";
import type { ManifestField, ResolvedSchema, ValidationResult } from "../../types";
import { ValidationEngine } from "../../validation/engine";

function makeModal(
  schema: Partial<ResolvedSchema>,
  getFields?: (p: string) => Record<string, ManifestField> | undefined,
  owner?: Component
) {
  const app = {
    metadataCache: { getFileCache: vi.fn().mockReturnValue(null) },
    fileManager: {},
  } as unknown as App;
  const file = { path: "test.md", basename: "test", extension: "md" } as TFile;
  const fullSchema: ResolvedSchema = {
    manifestPath: "schemas/book/manifest.md",
    name: "book",
    priority: 0,
    target: {},
    fields: {},
    formatting: {},
    rules: [],
    parseErrors: [],
    linkDependencies: [],
    inheritanceChain: ["schemas/base/manifest.md", "schemas/book/manifest.md"],
    ...schema,
  };
  return new ContextMenuModal(app, file, fullSchema, getFields, undefined, false, owner);
}

describe("ContextMenuModal", () => {
  describe("async lifecycle", () => {
    afterEach(() => vi.restoreAllMocks());

    function setup(owner?: Component, schema: Partial<ResolvedSchema> = {}) {
      const modal = makeModal(schema, undefined, owner);
      const events = new Events();
      const on = vi.fn(events.on.bind(events));
      const offref = vi.fn(events.offref.bind(events));
      Object.assign(modal.app.metadataCache, { on, offref });
      Object.assign(modal.app.fileManager, {
        processFrontMatter: vi.fn().mockResolvedValue(undefined),
      });
      // The library mock omits EventRef disposal from Component.unload.
      vi.spyOn(Component.prototype, "registerEvent").mockImplementation(function (ref: EventRef) {
        this.register(() => offref(ref));
      });
      let finish!: (results: ValidationResult[]) => void;
      const validate = vi
        .spyOn(ValidationEngine.prototype, "validate")
        .mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
        .mockResolvedValue([]);
      return { modal, on, offref, finish, events, validate };
    }

    it("does not render or retain a cache listener when closed during initial validation", async () => {
      const { modal, on, offref, finish } = setup();
      const opening = modal.onOpen();
      modal.onClose();
      finish([]);
      await opening;
      expect(modal.contentEl.childElementCount).toBe(0);
      expect(on.mock.calls.length - offref.mock.calls.length).toBe(0);
    });

    it("discards an in-flight refresh after the modal closes", async () => {
      const { modal, finish, events, validate } = setup();
      const opening = modal.onOpen();
      finish([]);
      await opening;
      let finishRefresh!: (results: ValidationResult[]) => void;
      validate.mockReturnValueOnce(new Promise((resolve) => (finishRefresh = resolve)));
      events.trigger("changed", { path: "test.md" });
      modal.onClose();
      finishRefresh([]);
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      expect(modal.contentEl.childElementCount).toBe(0);
    });

    it("cancels initial validation when the owning plugin unloads", async () => {
      const owner = new Component();
      owner.load();
      const { modal, on, offref, finish } = setup(owner);
      const opening = modal.onOpen();
      owner.unload();
      finish([]);
      await opening;
      expect(modal.contentEl.childElementCount).toBe(0);
      expect(on.mock.calls.length - offref.mock.calls.length).toBe(0);
      modal.onClose();
    });

    it.each(["saveField", "applyLocalChange"] as const)(
      "discards %s validation after closing",
      async (operation) => {
        const { modal, finish, validate } = setup();
        const opening = modal.onOpen();
        finish([]);
        await opening;
        let finishSave!: (results: ValidationResult[]) => void;
        validate.mockReturnValueOnce(new Promise((resolve) => (finishSave = resolve)));
        (modal as unknown as Record<typeof operation, (key: string, value: unknown) => void>)[
          operation
        ]("status", "changed");
        modal.onClose();
        finishSave([]);
        await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
        expect(modal.contentEl.childElementCount).toBe(0);
      }
    );

    it("uses the field name and description without a duplicate input tooltip", async () => {
      const { modal, finish } = setup(undefined, {
        fields: { status: { type: "text", label: "Status", description: "Current stage" } },
      });
      const opening = modal.onOpen();
      finish([]);
      await opening;
      const input = modal.contentEl.querySelector(
        ".mv-field-value input, .mv-field-value textarea"
      )!;
      expect(input.hasAttribute("aria-label")).toBe(false);
      expect(
        modal.contentEl.querySelector(`#${input.getAttribute("aria-labelledby")}`)?.textContent
      ).toBe("Status");
      expect(
        modal.contentEl.querySelector(`#${input.getAttribute("aria-describedby")}`)?.textContent
      ).toBe("Current stage");
      modal.onClose();
    });

    it("disposes the old tooltip and footer measurement when rerendering", async () => {
      const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(42);
      const cancel = vi.spyOn(window, "cancelAnimationFrame");
      const { modal, finish, events } = setup(undefined, {
        fields: { status: { type: "text" } },
        rules: [{ then: {} }],
      });
      const opening = modal.onOpen();
      finish([
        {
          field: "status",
          severity: "error",
          message: "Bad",
          rule: "options",
          manifestPath: "schema.md",
          autoFixed: false,
        },
      ]);
      await opening;
      document.body.append(modal.contentEl);
      modal.contentEl.querySelector<HTMLElement>(".mv-field-err")!.click();
      await vi.dynamicImportSettled();
      expect(document.getElementById("mv-validator-tooltip")).not.toBeNull();
      expect(frame).toHaveBeenCalledOnce();
      events.trigger("changed", { path: "test.md" });
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      expect(document.getElementById("mv-validator-tooltip")).toBeNull();
      expect(cancel).toHaveBeenCalledWith(42);
      modal.onClose();
      modal.contentEl.remove();
    });
  });

  describe("toStr", () => {
    it("converts string", () => {
      const m = makeModal({});
      expect((m as unknown as { toStr: (v: unknown) => string }).toStr("hello")).toBe("hello");
    });
    it("converts number", () => {
      const m = makeModal({});
      expect((m as unknown as { toStr: (v: unknown) => string }).toStr(42)).toBe("42");
    });
    it("returns empty string for null", () => {
      const m = makeModal({});
      expect((m as unknown as { toStr: (v: unknown) => string }).toStr(null)).toBe("");
    });
  });

  describe("fieldOrigin", () => {
    const getFields = (p: string) => {
      if (p === "schemas/base/manifest.md")
        return { title: { type: "text" as const }, shared: { type: "text" as const } };
      if (p === "schemas/book/manifest.md")
        return { rating: { type: "number" as const }, shared: { type: "number" as const } };
      return undefined;
    };

    it("returns 'inherited' for field only in parent", () => {
      const m = makeModal({}, getFields);
      expect(m.fieldOrigin("title")).toBe("inherited");
    });

    it("returns 'own' for field only in child", () => {
      const m = makeModal({}, getFields);
      expect(m.fieldOrigin("rating")).toBe("own");
    });

    it("returns 'overrides' for field in both parent and child", () => {
      const m = makeModal({}, getFields);
      expect(m.fieldOrigin("shared")).toBe("overrides");
    });

    it("returns 'own' when getManifestFields is not provided", () => {
      const m = makeModal({});
      expect(m.fieldOrigin("title")).toBe("own");
    });
  });

  describe("renderFooter rules line", () => {
    function footerOf(schema: Partial<ResolvedSchema>): HTMLElement {
      const m = makeModal(schema);
      const container = document.createElement("div");
      (
        m as unknown as {
          renderFooter: (el: HTMLElement, map: Map<string, unknown[]>) => void;
        }
      ).renderFooter(container, new Map());
      return container;
    }

    it("lists rules under the schema, named or by their when text", () => {
      const footer = footerOf({
        rules: [
          { name: "end on done", description: "Sets end when done.", then: {} },
          { when: "status=🟦 AND start=", then: {} },
          { then: {} },
        ],
      });
      const line = footer.querySelector(".mv-footer-rules")!;
      expect(line.textContent).toBe("Rules: end on done • status=🟦 AND start= • #3");
      expect(footer.querySelector(".mv-footer-filepath")).not.toBeNull();
    });

    it("renders nothing when the schema has no rules", () => {
      expect(footerOf({ rules: [] }).querySelector(".mv-footer-rules")).toBeNull();
      expect(
        footerOf({ rules: [], inheritanceChain: ["schemas/book/manifest.md"] }).querySelector(
          ".mv-footer-rules"
        )
      ).toBeNull();
    });

    it("lists rules in the single-schema footer too", () => {
      const footer = footerOf({
        inheritanceChain: ["schemas/book/manifest.md"],
        rules: [{ name: "only", then: {} }],
      });
      expect(footer.querySelector(".mv-footer-rules")?.textContent).toBe("Rules: only");
    });

    it("clamps the rules line and hides the toggle while everything fits", () => {
      const footer = footerOf({ rules: [{ name: "only", then: {} }] });
      const line = footer.querySelector(".mv-footer-rules")!;
      const toggle = footer.querySelector(".mv-footer-rules-toggle")!;
      expect(line.classList.contains("mv-footer-rules-clamped")).toBe(true);
      expect(toggle.classList.contains("mv-hidden")).toBe(true);
    });

    it("shows a toggle when the rules overflow two lines and expands on click", async () => {
      const footer = footerOf({ rules: [{ name: "a", then: {} }] });
      const line = footer.querySelector<HTMLElement>(".mv-footer-rules")!;
      const toggle = footer.querySelector<HTMLElement>(".mv-footer-rules-toggle")!;
      Object.defineProperty(line, "scrollHeight", { configurable: true, value: 90 });
      Object.defineProperty(line, "clientHeight", { configurable: true, value: 40 });
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
      expect(toggle.classList.contains("mv-hidden")).toBe(false);
      expect(toggle.textContent).toBe("Show more");

      toggle.click();
      expect(line.classList.contains("mv-footer-rules-clamped")).toBe(false);
      expect(toggle.textContent).toBe("Show less");

      toggle.click();
      expect(line.classList.contains("mv-footer-rules-clamped")).toBe(true);
      expect(toggle.textContent).toBe("Show more");
    });
  });
});
