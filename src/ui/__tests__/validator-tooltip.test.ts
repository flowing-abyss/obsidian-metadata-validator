import type { App } from "obsidian";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ValidationResult } from "../../types";
import { showValidatorTooltip } from "../validator-tooltip";

const results: ValidationResult[] = [
  {
    field: "status",
    severity: "error",
    message: "Invalid option.",
    rule: "options",
    manifestPath: "schemas/manifest.md",
    autoFixed: false,
  },
];

describe("validator tooltip disposal", () => {
  const cleanups: (() => void)[] = [];
  const openLinkText = vi.fn();
  const app = { workspace: { openLinkText } } as unknown as App;

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    for (const dispose of cleanups.splice(0)) dispose?.();
    vi.restoreAllMocks();
    vi.useRealTimers();
    document.body.replaceChildren();
  });

  function show(doc = document) {
    const anchor = doc.body.createDiv();
    const dispose = showValidatorTooltip(anchor, results, app);
    cleanups.push(dispose);
    return dispose;
  }

  it("cancels delayed listener registration if hidden before the next turn", () => {
    const add = vi.spyOn(document, "addEventListener");
    const dispose = show();
    dispose();
    vi.runAllTimers();
    expect(add.mock.calls.filter(([event]) => event === "click")).toHaveLength(0);
    expect(document.getElementById("mv-validator-tooltip")).toBeNull();
  });

  it("removes the outside-click listener each time a visible tooltip is disposed", () => {
    const add = vi.spyOn(document, "addEventListener");
    const remove = vi.spyOn(document, "removeEventListener");
    for (let i = 0; i < 20; i++) {
      const dispose = show();
      vi.runAllTimers();
      dispose();
    }
    const registered = add.mock.calls.filter(([event]) => event === "click");
    const released = remove.mock.calls.filter(([event]) => event === "click");
    expect(registered).toHaveLength(20);
    expect(released).toEqual(registered);
  });

  it("replaces the old tooltip without letting its disposer remove the replacement", () => {
    const first = show();
    const second = show();
    first();
    expect(document.querySelectorAll("#mv-validator-tooltip")).toHaveLength(1);
    second();
    expect(document.getElementById("mv-validator-tooltip")).toBeNull();
  });

  it("renders and dismisses in the anchor document and navigates using the supplied app", () => {
    const other = document.implementation.createHTMLDocument("Popout");
    Object.defineProperty(other, "defaultView", { value: window });
    show(other);
    vi.runAllTimers();
    expect(document.getElementById("mv-validator-tooltip")).toBeNull();
    expect(other.getElementById("mv-validator-tooltip")).not.toBeNull();
    other.querySelector<HTMLElement>(".mv-tooltip-link")!.click();
    expect(openLinkText).toHaveBeenCalledWith("schemas/manifest.md", "");
    expect(other.getElementById("mv-validator-tooltip")).toBeNull();
  });
});
