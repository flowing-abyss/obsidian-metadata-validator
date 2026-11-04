import type { App, TFile } from "obsidian";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ManifestField } from "../../types";
import { QuickEditModal } from "../quick-edit-modal";

let modal: QuickEditModal;
const activationDescriptor = Object.getOwnPropertyDescriptor(navigator, "userActivation");

beforeEach(() => vi.useFakeTimers());

afterEach(() => {
  modal?.onClose();
  vi.restoreAllMocks();
  vi.useRealTimers();
  if (activationDescriptor)
    Object.defineProperty(navigator, "userActivation", activationDescriptor);
  else Reflect.deleteProperty(navigator, "userActivation");
  document.body.replaceChildren();
});

function open(type: ManifestField["type"] = "date", doc = document) {
  const write = vi.fn(async () => {});
  modal = new QuickEditModal(
    { fileManager: { processFrontMatter: write } } as unknown as App,
    { path: "note.md" } as TFile,
    "value",
    { type },
    type === "date" ? "2026-07-22" : type === "number" ? 5 : "text"
  );
  doc.body.appendChild(modal.containerEl);
  modal.onOpen();
  const input = modal.contentEl.querySelector<HTMLInputElement>("input")!;
  const focus = vi.spyOn(input, "focus").mockImplementation(() => {});
  const picker = vi.fn();
  input.showPicker = picker;
  return { input, focus, picker, write };
}

function activation(isActive: boolean) {
  Object.defineProperty(navigator, "userActivation", {
    configurable: true,
    value: { isActive },
  });
}

describe("quick editor deferred focus", () => {
  it.each(["date", "number", "text", "url"] as const)(
    "cancels deferred %s focus when closed immediately",
    (type) => {
      activation(true);
      const { focus, picker, write } = open(type);
      modal.onClose();
      vi.runAllTimers();
      expect(focus).not.toHaveBeenCalled();
      expect(picker).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
    }
  );

  it("focuses an open date input without requiring user activation", () => {
    activation(false);
    const { focus, picker } = open();
    vi.runAllTimers();
    expect(focus).toHaveBeenCalledOnce();
    expect(picker).not.toHaveBeenCalled();
  });

  it.each(["date", "number", "text", "url"] as const)(
    "ignores late %s input events after closing",
    (type) => {
      const { input, write } = open(type);
      modal.onClose();
      input.value = type === "date" ? "2026-08-01" : type === "number" ? "6" : "changed";
      input.dispatchEvent(new Event(type === "date" ? "change" : "blur"));
      expect(write).not.toHaveBeenCalled();
    }
  );

  it("opens the native picker for a user-initiated edit", () => {
    activation(true);
    const { picker } = open();
    vi.runAllTimers();
    expect(picker).toHaveBeenCalledOnce();
  });

  it("tolerates activation being consumed before the native picker opens", () => {
    activation(true);
    const { picker } = open();
    picker.mockImplementation(() => {
      throw new DOMException("Activation expired", "NotAllowedError");
    });
    expect(() => vi.runAllTimers()).not.toThrow();
    expect(modal.contentEl.querySelector("input")).not.toBeNull();
  });

  it("schedules and cancels focus in the input's own window", () => {
    let callback = () => {};
    const owner = {
      setTimeout: vi.fn((fn: () => void) => {
        callback = fn;
        return 71;
      }),
      clearTimeout: vi.fn(),
      navigator: { userActivation: { isActive: true } },
    };
    const other = document.implementation.createHTMLDocument("Other window");
    Object.defineProperty(other, "defaultView", { value: owner });
    const { focus, picker } = open("date", other);
    expect(owner.setTimeout).toHaveBeenCalledOnce();
    modal.onClose();
    expect(owner.clearTimeout).toHaveBeenCalledWith(71);
    // A callback already queued by the browser must also become harmless.
    callback();
    expect(focus).not.toHaveBeenCalled();
    expect(picker).not.toHaveBeenCalled();
  });
});
