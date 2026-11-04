/**
 * BasesDecorator — intercepts clicks on Bases table cells and opens
 * PickerModal / QuickEditModal for fields that have a schema definition.
 *
 * Uses delegated capture listeners; native inline editors keep their left-clicks.
 * PickerModal and QuickEditModal are lazily imported on first click.
 */
import { App, Component, TFile } from "obsidian";
import type { SchemaResolver } from "../schema/resolver";
import type { PluginSettings } from "../settings";
import type { PickerModal as PickerModalType } from "./picker-modal";
import type { QuickEditModal as QuickEditModalType } from "./quick-edit-modal";
import { resolveBasesFilePath } from "./bases-file";
import { watchWorkspaceDocuments } from "./workspace-documents";

const PICKER_TYPES = new Set(["select", "multiselect", "link", "multilink"]);
// Match controls and their icon descendants before classifying a click as a value.
const NATIVE_CONTROL_SELECTOR =
  "input[type='checkbox'], [role='checkbox'], .multi-select-pill-remove-button";
const NATIVE_EDITOR_SELECTOR = "input, textarea, select, [contenteditable]";
const CONTAINERS = new Set(["DIV", "TD", "TR", "TABLE", "TBODY", "THEAD"]);

interface DocumentState {
  active: boolean;
  pendingCleanups: Set<() => void>;
}

export class BasesDecorator {
  private readonly app: App;
  private readonly resolver: SchemaResolver;
  private readonly settings: PluginSettings;
  private component: Component | null = null;

  constructor(app: App, resolver: SchemaResolver, settings: PluginSettings) {
    this.app = app;
    this.resolver = resolver;
    this.settings = settings;
  }

  attach(): void {
    if (this.component) return;
    const component = new Component();
    this.component = component;
    component.load();
    watchWorkspaceDocuments(component, this.app.workspace, (doc, scope) => {
      const state: DocumentState = { active: true, pendingCleanups: new Set() };
      scope.register(() => {
        state.active = false;
        for (const cleanup of state.pendingCleanups) cleanup();
        state.pendingCleanups.clear();
      });
      const body = doc.body;
      scope.registerDomEvent(body, "click", (e) => this.onClick(e, state), { capture: true });
      scope.registerDomEvent(body, "contextmenu", (e) => this.onContextMenu(e, state), {
        capture: true,
      });

      // Intercept right-click mousedown at WINDOW level (above document in the capture chain).
      // Bases is a built-in plugin loaded before us, so its document-level capture handlers
      // are registered first and fire before ours. By moving to window-capture we are guaranteed
      // to fire before any document-level handler — stopPropagation here prevents Bases from
      // ever seeing the mousedown and starting a "pending edit" that would later commit the old
      // value and race with our picker's save.
      scope.registerDomEvent(body.win, "mousedown", (e) => this.onMouseDown(e), {
        capture: true,
      });
    });
  }

  detach(): void {
    const component = this.component;
    this.component = null;
    component?.unload();
  }

  private isNativeEditor(target: HTMLElement, cell: HTMLElement): boolean {
    // Live Preview embeds live inside CodeMirror's contenteditable root. Only
    // editors within this cell count, and contenteditable=false stops the search.
    const editor = target.closest(NATIVE_EDITOR_SELECTOR);
    return (
      editor !== null &&
      cell.contains(editor) &&
      (editor.matches("input, textarea, select") || !editor.matches("[contenteditable='false']"))
    );
  }

  /**
   * Stop right-clicks we handle at window capture, before Bases starts an inline edit.
   * Prevent the input's default focus action too: opening two editors for the same
   * cell lets Bases commit its old value after our modal saves.
   */
  private onMouseDown(e: MouseEvent): void {
    if (e.button !== 2) return;
    if (!this.resolveContextMenu(e)) return;

    e.preventDefault();
    e.stopImmediatePropagation();
  }

  private resolveContextMenu(e: MouseEvent) {
    if (!this.settings.interceptBases) return;

    const target = e.target as HTMLElement | null;
    if (!target) return;
    if (!target.closest(".bases-view")) return;

    // Skip right-clicks on links — let Obsidian handle the file context menu
    if (target.closest("a") ?? target.closest("[data-href]")) return;
    if (target.closest(NATIVE_CONTROL_SELECTOR)) return;

    const cell = target.closest<HTMLElement>(".bases-td[data-property]");
    if (!cell) return;

    // Native editors (including number inputs) and cell padding open our modal.
    // Value chips keep their native context menu.
    if (!CONTAINERS.has(target.tagName) && !this.isNativeEditor(target, cell)) return;

    const rawProp = cell.getAttribute("data-property") ?? "";
    if (!rawProp.startsWith("note.")) return;
    const fieldKey = rawProp.slice("note.".length);
    if (!fieldKey) return;

    const row = cell.closest<HTMLElement>(".bases-tr");
    if (!row) return;
    const filePath = resolveBasesFilePath(this.app, row);
    if (!filePath) return;

    const file = this.app.vault.getAbstractFileByPath(filePath);
    if (!(file instanceof TFile)) return;

    const cache = this.app.metadataCache.getFileCache(file);
    const frontmatter = (cache?.frontmatter ?? {}) as Record<string, unknown>;
    const schema = this.resolver.resolveForNote(file, frontmatter);
    if (!schema) return;

    const fieldDef = schema.fields[fieldKey];
    if (!fieldDef) return;

    return { file, fieldKey, fieldDef, schema, cell };
  }

  private onContextMenu(e: MouseEvent, state: DocumentState): void {
    if (!state.active) return;
    const context = this.resolveContextMenu(e);
    if (!context) return;
    const { file, fieldKey, fieldDef, schema, cell } = context;
    const viewWindow = cell.win;

    e.preventDefault();
    e.stopImmediatePropagation();

    // Bases may have started an inline edit session on mousedown (before contextmenu fired).
    // Dispatching Escape to any focused element inside the Bases view cancels that session
    // without committing the old value — exactly as if the user pressed Escape themselves.
    const focused = cell.doc.activeElement as HTMLElement | null;
    if (focused?.closest(".bases-view")) {
      focused.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          code: "Escape",
          bubbles: true,
          cancelable: true,
          composed: true,
        })
      );
    }

    // Capture variables needed inside the callback before any async work.
    const app = this.app;
    const capturedFieldKey = fieldKey;
    const capturedFieldDef = fieldDef;
    const capturedSchema = schema;
    const capturedFile = file;

    // Delay by one animation frame so the Escape above finishes processing
    // synchronously before our modal steals focus.
    let frame = 0;
    const cancelFrame = () => viewWindow.cancelAnimationFrame(frame);
    state.pendingCleanups.add(cancelFrame);
    frame = viewWindow.requestAnimationFrame(() => {
      state.pendingCleanups.delete(cancelFrame);
      if (!state.active) return;
      // Re-read frontmatter at open time so the picker shows the latest value.
      const freshFm = (app.metadataCache.getFileCache(capturedFile)?.frontmatter ?? {}) as Record<
        string,
        unknown
      >;

      if (PICKER_TYPES.has(capturedFieldDef.type)) {
        void import("./picker-modal").then((mod: { PickerModal: typeof PickerModalType }) => {
          if (!state.active) return;
          new mod.PickerModal(
            app,
            capturedFieldKey,
            capturedFieldDef,
            freshFm[capturedFieldKey],
            capturedSchema,
            capturedFile,
            undefined,
            this.settings.enableJsExecution
          ).open();
        });
      } else {
        void import("./quick-edit-modal").then(
          (mod: { QuickEditModal: typeof QuickEditModalType }) => {
            if (!state.active) return;
            new mod.QuickEditModal(
              app,
              capturedFile,
              capturedFieldKey,
              capturedFieldDef,
              freshFm[capturedFieldKey]
            ).open();
          }
        );
      }
    });
  }

  private onClick(e: MouseEvent, state: DocumentState): void {
    if (!state.active) return;
    if (!this.settings.interceptBases) return;

    const target = e.target as HTMLElement | null;
    if (!target) return;

    // Quick exit — only process clicks inside a Bases view
    if (!target.closest(".bases-view")) return;

    // Don't intercept clicks on wikilinks — let Obsidian handle link navigation
    if (target.closest("a") ?? target.closest("[data-href]")) return;

    // Find the cell with a data-property attribute
    const cell = target.closest<HTMLElement>(".bases-td[data-property]");
    if (!cell) return;

    // Bases starts native edits on mousedown, before this click. Opening a modal
    // here leaves that edit alive and its stale value can overwrite our save.
    // Keep left-clicks native; the schema-aware editor is available on right-click.
    if (this.isNativeEditor(target, cell) || target.closest(NATIVE_CONTROL_SELECTOR)) return;

    // Only intercept left-clicks on actual value elements (chips, spans, text nodes).
    // Container elements (div, td) mean the user clicked on empty padding — let Bases handle it.
    if (CONTAINERS.has(target.tagName)) return;

    const rawProp = cell.getAttribute("data-property") ?? "";
    // Skip Bases built-in properties (file.name, file.ctime, etc.)
    if (!rawProp.startsWith("note.")) return;

    const fieldKey = rawProp.slice("note.".length);
    if (!fieldKey) return;

    // Resolve the row even when the file-name column is outside the viewport.
    const row = cell.closest<HTMLElement>(".bases-tr");
    if (!row) return;

    const filePath = resolveBasesFilePath(this.app, row);
    if (!filePath) return;

    const file = this.app.vault.getAbstractFileByPath(filePath);
    if (!(file instanceof TFile)) return;

    const cache = this.app.metadataCache.getFileCache(file);
    const frontmatter = (cache?.frontmatter ?? {}) as Record<string, unknown>;
    const schema = this.resolver.resolveForNote(file, frontmatter);
    if (!schema) return;

    const fieldDef = schema.fields[fieldKey];
    if (!fieldDef) return;

    // Intercept the click — open our editor instead
    e.preventDefault();
    e.stopPropagation();

    if (PICKER_TYPES.has(fieldDef.type)) {
      void import("./picker-modal").then((mod: { PickerModal: typeof PickerModalType }) => {
        if (!state.active) return;
        new mod.PickerModal(
          this.app,
          fieldKey,
          fieldDef,
          frontmatter[fieldKey],
          schema,
          file,
          undefined,
          this.settings.enableJsExecution
        ).open();
      });
    } else {
      void import("./quick-edit-modal").then(
        (mod: { QuickEditModal: typeof QuickEditModalType }) => {
          if (!state.active) return;
          new mod.QuickEditModal(this.app, file, fieldKey, fieldDef, frontmatter[fieldKey]).open();
        }
      );
    }
  }
}
