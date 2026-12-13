import { Component, type Workspace } from "obsidian";

/** A node moved between windows can retain its original window's prototype. */
export function isHtmlElement(node: Node): node is HTMLElement {
  return (
    node.nodeType === Node.ELEMENT_NODE &&
    "namespaceURI" in node &&
    node.namespaceURI === "http://www.w3.org/1999/xhtml"
  );
}

/** Register main/popout document lifecycles with a loaded parent component. */
export function watchWorkspaceDocuments(
  component: Component,
  workspace: Workspace,
  onAttach: (doc: Document, scope: Component) => void
): ReadonlySet<Document> {
  const documents = new Set<Document>();
  const scopes = new Map<Document, Component>();
  let active = true;

  const attach = (doc: Document) => {
    if (!active || documents.has(doc)) return;
    const scope = new Component();
    scope.load();
    documents.add(doc);
    scopes.set(doc, scope);
    onAttach(doc, scope);
  };

  const detach = (doc: Document) => {
    const scope = scopes.get(doc);
    if (!scope) return;
    documents.delete(doc);
    scopes.delete(doc);
    scope.unload();
  };

  // Delete membership before consumer cleanup, without relying on Component's
  // ordering of child unloads and registered cleanup callbacks.
  component.register(() => {
    active = false;
    for (const doc of documents) detach(doc);
  });
  component.registerEvent(workspace.on("window-open", (win) => attach(win.doc)));
  component.registerEvent(workspace.on("window-close", (win) => detach(win.doc)));
  attach(workspace.containerEl.ownerDocument);
  workspace.iterateAllLeaves((leaf) => attach(leaf.view.containerEl.ownerDocument));
  return documents;
}
