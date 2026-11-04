import { Component, Events, type EventRef, type Workspace } from "obsidian";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { watchWorkspaceDocuments } from "../workspace-documents";

const components: Component[] = [];

beforeEach(() => {
  // obsidian-test-mocks omits EventRef cleanup from Component.unload.
  vi.spyOn(Component.prototype, "registerEvent").mockImplementation(function (ref) {
    const eventRef = ref as EventRef & { e: Events };
    this.register(() => eventRef.e.offref(ref));
  });
});

afterEach(() => {
  components.splice(0).forEach((component) => component.unload());
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

function setup(leafDocuments: Document[] = []) {
  const events = new Events();
  const workspace = {
    containerEl: document.body,
    iterateAllLeaves: (callback: (leaf: { view: { containerEl: HTMLElement } }) => void) => {
      leafDocuments.forEach((doc) => callback({ view: { containerEl: doc.body } }));
    },
    on: events.on.bind(events),
  } as unknown as Workspace;
  const component = new Component();
  component.load();
  components.push(component);
  return { component, workspace, events };
}

describe("workspace document lifecycle", () => {
  it("deduplicates main, floating and sidebar leaves in the same document", () => {
    const popout = document.implementation.createHTMLDocument("Popout");
    const { component, workspace, events } = setup([document, popout, popout]);
    const attach = vi.fn();
    const documents = watchWorkspaceDocuments(component, workspace, attach);

    events.trigger("window-open", { doc: popout });

    expect([...documents]).toEqual([document, popout]);
    expect(attach).toHaveBeenCalledTimes(2);
  });

  it("removes membership before scope cleanup on close and unload", () => {
    const popout = document.implementation.createHTMLDocument("Popout");
    const { component, workspace, events } = setup();
    const cleaned: Document[] = [];
    const documents = watchWorkspaceDocuments(component, workspace, (doc, scope) => {
      scope.register(() => {
        expect(documents.has(doc)).toBe(false);
        cleaned.push(doc);
      });
    });
    events.trigger("window-open", { doc: popout });
    events.trigger("window-close", { doc: popout });
    events.trigger("window-close", { doc: popout });
    expect(cleaned).toEqual([popout]);
    expect([...documents]).toEqual([document]);

    component.unload();
    events.trigger("window-open", { doc: popout });

    expect(cleaned).toEqual([popout, document]);
    expect(documents.size).toBe(0);
  });
});
