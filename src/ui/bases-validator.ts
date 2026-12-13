/**
 * BasesValidator — decorates Bases table cells that fail schema validation
 * with a subtle box-shadow border (mv-bases-error / mv-bases-warning).
 *
 * Reuses ValidationEngine and SchemaResolver. A per-file result cache
 * (filePath → { fmHash, results }) avoids redundant validation calls.
 * Tooltip on mouseenter reuses showValidatorTooltip from validator-tooltip.ts.
 */
import { type App, Component, TFile } from "obsidian";
import type { SchemaResolver } from "../schema/resolver";
import type { PluginSettings } from "../settings";
import type { ValidationResult } from "../types";
import type { ValidationEngine } from "../validation/engine";
import { sanitizeFrontmatter } from "../validation/frontmatter";
import { resolveBasesFilePath } from "./bases-file";
import type { showValidatorTooltip as showValidatorTooltipType } from "./validator-tooltip";
import { isHtmlElement, watchWorkspaceDocuments } from "./workspace-documents";

interface CachedResult {
  fmHash: string;
  results: ValidationResult[];
}

export class BasesValidator {
  private component: Component | null = null;
  private documents: ReadonlySet<Document> = new Set();
  private readonly app: App;
  private readonly resolver: SchemaResolver;
  private readonly engine: ValidationEngine;
  private readonly settings: PluginSettings;
  private debounceTimer: ReturnType<typeof window.setTimeout> | null = null;
  private readonly resultCache = new Map<string, CachedResult>();
  private pendingFullDecorate = false;
  private readonly pendingFilePaths = new Set<string>();
  private readonly pendingRows = new Set<HTMLElement>();
  private readonly tooltipDisposers = new Map<Document, () => void>();

  /**
   * Tracks the most recent mouseenter/mouseleave listeners per cell so they
   * can be removed and replaced when results change on re-decoration.
   */
  private readonly tooltipListeners = new WeakMap<
    HTMLElement,
    { enter: EventListener; leave: EventListener; cleanup: () => void }
  >();

  constructor(
    app: App,
    resolver: SchemaResolver,
    engine: ValidationEngine,
    settings: PluginSettings
  ) {
    this.app = app;
    this.resolver = resolver;
    this.engine = engine;
    this.settings = settings;
  }

  attach(): void {
    if (this.component) return;
    const component = new Component();
    this.component = component;
    component.load();
    this.documents = watchWorkspaceDocuments(component, this.app.workspace, (doc, scope) => {
      this.observeDocument(doc, scope);
      this.scheduleFullDecorate();
    });
    component.registerEvent(
      this.app.metadataCache.on("changed", (file: TFile) => {
        this.resultCache.delete(file.path);
        this.scheduleFile(file.path);
      })
    );
  }

  private observeDocument(doc: Document, scope: Component): void {
    const observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        // Attribute changes on elements inside a bases-view catch virtual-scroll
        // row reuse (Bases changes data-href in-place rather than removing nodes).
        if (m.type === "attributes") {
          const row = (m.target as HTMLElement).closest?.<HTMLElement>(".bases-view .bases-tr");
          if (row) this.scheduleRows([row]);
          continue;
        }

        const affectedRows = new Set<HTMLElement>();
        const targetRow = (m.target as HTMLElement).closest?.<HTMLElement>(".bases-view .bases-tr");
        if (targetRow) affectedRows.add(targetRow);

        // A newly mounted Bases view needs one complete pass. Mutations inside an
        // existing view only invalidate the rows whose contents were replaced.
        for (const node of Array.from(m.addedNodes)) {
          if (!isHtmlElement(node)) continue;
          if (node.classList.contains("bases-view") || node.querySelector(".bases-view")) {
            this.scheduleFullDecorate();
            return;
          }

          const closestRow = node.closest<HTMLElement>(".bases-view .bases-tr");
          if (closestRow) affectedRows.add(closestRow);
          if (node.matches(".bases-tr") && node.closest(".bases-view")) affectedRows.add(node);
          node
            .querySelectorAll<HTMLElement>(".bases-tr")
            .forEach((row) => row.closest(".bases-view") && affectedRows.add(row));
        }

        if (affectedRows.size > 0) this.scheduleRows(affectedRows);
      }
    });
    observer.observe(doc.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-href", "data-property"],
    });

    scope.register(() => {
      observer.disconnect();
      for (const row of this.pendingRows) {
        if (row.ownerDocument === doc) this.pendingRows.delete(row);
      }
      this.clearDocument(doc);
    });
  }

  detach(): void {
    const component = this.component;
    this.component = null;
    if (this.debounceTimer) window.clearTimeout(this.debounceTimer);
    this.debounceTimer = null;
    this.resetPendingDecorations();
    component?.unload();
    this.resultCache.clear();
  }

  /** Invalidate cached results for a specific file path. */
  invalidate(filePath: string): void {
    this.resultCache.delete(filePath);
  }

  /** Remove all indicator classes and tooltip listeners from the DOM. */
  clearAll(): void {
    for (const doc of this.documents) this.clearDocument(doc);
  }

  private clearDocument(doc: Document): void {
    doc.querySelectorAll<HTMLElement>(".mv-bases-error, .mv-bases-warning").forEach((el) => {
      this.removeTooltipListeners(el);
      el.classList.remove("mv-bases-error", "mv-bases-warning");
    });
    this.tooltipDisposers.get(doc)?.();
    this.tooltipDisposers.delete(doc);
  }

  private scheduleFullDecorate(): void {
    this.pendingFullDecorate = true;
    this.pendingFilePaths.clear();
    this.pendingRows.clear();
    this.scheduleFlush();
  }

  private scheduleFile(filePath: string): void {
    if (!this.pendingFullDecorate) this.pendingFilePaths.add(filePath);
    this.scheduleFlush();
  }

  private scheduleRows(rows: Iterable<HTMLElement>): void {
    if (!this.pendingFullDecorate) {
      for (const row of rows) this.pendingRows.add(row);
    }
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (!this.component) return;
    if (this.debounceTimer) window.clearTimeout(this.debounceTimer);
    this.debounceTimer = window.setTimeout(() => void this.flushScheduledDecorations(), 50);
  }

  private async flushScheduledDecorations(): Promise<void> {
    const component = this.component;
    if (!component) return;
    this.debounceTimer = null;
    const fullDecorate = this.pendingFullDecorate;
    const filePaths = Array.from(this.pendingFilePaths);
    const rows = new Set(this.pendingRows);
    this.resetPendingDecorations();

    if (fullDecorate) {
      await this.decorateBases();
      return;
    }

    if (!this.settings.showBasesErrors) return;
    if (filePaths.length > 0) {
      for (const doc of this.documents) {
        for (const row of doc.querySelectorAll<HTMLElement>(".bases-view .bases-tr")) {
          const filePath = this.resolveFilePath(row);
          if (filePath && filePaths.includes(filePath)) rows.add(row);
        }
      }
    }
    await this.decorateRows(
      Array.from(rows).filter((row) => row.isConnected),
      component
    );
  }

  private resetPendingDecorations(): void {
    this.pendingFullDecorate = false;
    this.pendingFilePaths.clear();
    this.pendingRows.clear();
  }

  /** Decorate immediately without debounce — call from workspace leaf-change events. */
  decorateNow(): void {
    if (this.debounceTimer) window.clearTimeout(this.debounceTimer);
    this.debounceTimer = null;
    this.resetPendingDecorations();
    void this.decorateBases();
  }

  async decorateBases(): Promise<void> {
    const component = this.component;
    if (!component || !this.settings.showBasesErrors) return;

    const rows = Array.from(this.documents).flatMap((doc) =>
      Array.from(doc.querySelectorAll<HTMLElement>(".bases-view .bases-tr"))
    );
    await this.decorateRows(rows, component);
  }

  private isActive(component: Component, doc: Document): boolean {
    return this.component === component && this.settings.showBasesErrors && this.documents.has(doc);
  }

  private async decorateRows(rows: HTMLElement[], component: Component): Promise<void> {
    for (const row of rows) {
      if (!this.isActive(component, row.ownerDocument)) continue;
      // A virtualized cell may have been reused for a file/formula property. It
      // will not appear in the note-cell loop below, so clear only indicators
      // that are now attached to a non-note cell.
      row.querySelectorAll<HTMLElement>(".mv-bases-error, .mv-bases-warning").forEach((cell) => {
        if (!cell.matches(".bases-td[data-property^='note.']")) this.applyIndicator(cell, []);
      });

      const filePath = this.resolveFilePath(row);
      if (!filePath) {
        this.clearRow(row);
        continue;
      }

      const file = this.app.vault.getAbstractFileByPath(filePath);
      if (!file || !(file instanceof TFile)) {
        this.clearRow(row);
        continue;
      }

      const cache = this.app.metadataCache.getFileCache(file);
      const frontmatter = sanitizeFrontmatter(cache?.frontmatter);

      const schema = this.resolver.resolveForNote(file, frontmatter);
      if (!schema) {
        this.clearRow(row);
        continue;
      }

      const fmHash = JSON.stringify(frontmatter);
      const cached = this.resultCache.get(filePath);
      let results: ValidationResult[];
      if (cached && cached.fmHash === fmHash) {
        results = cached.results;
      } else {
        results = await this.engine.validate(file, frontmatter, schema, { skipRules: true });
        if (!this.isActive(component, row.ownerDocument)) continue;
        const current = sanitizeFrontmatter(this.app.metadataCache.getFileCache(file)?.frontmatter);
        if (JSON.stringify(current) !== fmHash) continue;
        this.resultCache.set(filePath, { fmHash, results });
      }

      // The row can be recycled while async validation is running. A mutation
      // event will schedule its new contents; do not decorate stale data now.
      if (!row.isConnected || this.resolveFilePath(row) !== filePath) continue;

      // Build a map from fieldKey → non-autoFixed results for O(1) cell lookup
      const resultMap = new Map<string, ValidationResult[]>();
      for (const r of results) {
        if (r.autoFixed) continue;
        const existing = resultMap.get(r.field) ?? [];
        existing.push(r);
        resultMap.set(r.field, existing);
      }

      const cells = Array.from(
        row.querySelectorAll<HTMLElement>(".bases-td[data-property^='note.']")
      );
      for (const cell of cells) {
        const rawProp = cell.getAttribute("data-property") ?? "";
        const fieldKey = rawProp.slice("note.".length);
        if (!fieldKey) continue;
        this.applyIndicator(cell, resultMap.get(fieldKey) ?? []);
      }
    }
  }

  private clearRow(row: HTMLElement): void {
    row
      .querySelectorAll<HTMLElement>(".mv-bases-error, .mv-bases-warning")
      .forEach((cell) => this.applyIndicator(cell, []));
  }

  private resolveFilePath(row: HTMLElement): string | null {
    return resolveBasesFilePath(this.app, row);
  }

  private applyIndicator(cell: HTMLElement, results: ValidationResult[]): void {
    this.removeTooltipListeners(cell);

    const hasError = results.some((r) => r.severity === "error");
    const hasWarning = results.some((r) => r.severity === "warning");
    const showWarning = !hasError && hasWarning;

    // toggle(force) leaves the DOM untouched when the class is already in the
    // requested state, avoiding attribute mutations for every valid cell.
    cell.classList.toggle("mv-bases-error", hasError);
    cell.classList.toggle("mv-bases-warning", showWarning);

    if (hasError || showWarning) {
      const component = this.component;
      if (!component) return;
      const doc = cell.ownerDocument;
      let hover = 0;
      let dispose: (() => void) | null = null;
      const cleanup = () => {
        hover++;
        dispose?.();
        if (this.tooltipDisposers.get(doc) === dispose) this.tooltipDisposers.delete(doc);
        dispose = null;
      };
      const enter: EventListener = () => {
        const currentHover = ++hover;
        void import("./validator-tooltip").then(
          (mod: { showValidatorTooltip: typeof showValidatorTooltipType }) => {
            if (hover !== currentHover || !cell.isConnected || !this.isActive(component, doc))
              return;
            dispose = mod.showValidatorTooltip(cell, results, this.app);
            this.tooltipDisposers.set(doc, dispose);
          }
        );
      };
      const leave: EventListener = cleanup;
      cell.addEventListener("mouseenter", enter);
      cell.addEventListener("mouseleave", leave);
      this.tooltipListeners.set(cell, { enter, leave, cleanup });
    }
  }

  private removeTooltipListeners(el: HTMLElement): boolean {
    const old = this.tooltipListeners.get(el);
    if (old) {
      old.cleanup();
      el.removeEventListener("mouseenter", old.enter);
      el.removeEventListener("mouseleave", old.leave);
      this.tooltipListeners.delete(el);
      return true;
    }
    return false;
  }
}
