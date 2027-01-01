import { setIcon, type App, type TFile } from "obsidian";
import type { PluginSettings } from "../settings";
import type { FieldType, ResolvedSchema, ValidationResult } from "../types";
import type { DisplayResult, DisplayValidation } from "./display-validation";
import type { PickerModal as PickerModalType } from "./picker-modal";
import type { QuickEditModal as QuickEditModalType } from "./quick-edit-modal";
import type { showValidatorTooltip as showValidatorTooltipType } from "./validator-tooltip";
import { DescriptionHelp } from "./description-help";
import { isHtmlElement } from "./workspace-documents";

const PICKER_ATTR = "data-mv-picker";
const PICKER_CONTEXT_ATTR = "data-mv-picker-context";
const VALIDATOR_ATTR = "data-mv-validator";
const HAS_PICKER_CLASS = "mv-has-picker";

/** Lucide icon name for each field type */
const FIELD_TYPE_ICON: Record<FieldType, string> = {
  text: "type",
  number: "hash",
  select: "chevron-down",
  multiselect: "list-checks",
  list: "list",
  date: "calendar",
  link: "link",
  multilink: "link-2",
  boolean: "toggle-left",
  url: "globe",
};

/** Field types that open PickerModal (have options/sources) */
const PICKER_TYPES = new Set<FieldType>(["select", "multiselect", "link", "multilink"]);

type NormalizedKeyMap = Map<string, string | null>;

export class PropertyDecorator {
  private readonly descriptions = new DescriptionHelp();
  private observer: MutationObserver | null = null;
  private observedDocument: Document | null = null;
  private debounceTimer: ReturnType<typeof window.setTimeout> | null = null;
  private current: DisplayResult | null = null;
  private tooltipAnchor: HTMLElement | null = null;
  private lastDecoratedFilePath: string | null = null;
  private tooltipCleanup: (() => void) | null = null;
  private generation = 0;
  private decorationRevision = 0;

  constructor(
    private readonly app: App,
    private readonly display: DisplayValidation,
    private readonly settings: PluginSettings,
    private readonly onPreview?: (
      file: TFile,
      schema: ResolvedSchema | null,
      results: ValidationResult[]
    ) => void
  ) {}

  attach(): void {
    if (this.observer) return;
    this.generation++;
    this.descriptions.load();
    this.observer = new MutationObserver((mutations) => {
      this.pruneTooltip();
      if (!this.settings.showInlineErrors) return;
      for (const m of mutations) {
        // CodeMirror virtualizes its lines. Properties are siblings of its content.
        if (
          !isHtmlElement(m.target) ||
          !m.target.isConnected ||
          m.target.classList.contains("cm-line") ||
          m.target.classList.contains("cm-content") ||
          m.target.closest(".cm-content, .bases-view")
        )
          continue;
        if (m.type === "attributes" && m.target.matches(".metadata-property")) {
          this.schedule();
          return;
        }
        for (const node of m.addedNodes) {
          if (
            isHtmlElement(node) &&
            (node.matches(".metadata-property, .metadata-property-key") ||
              (node.firstElementChild && node.querySelector(".metadata-property")))
          ) {
            this.schedule();
            return;
          }
        }
      }
    });
    this.observeDocument(activeDocument);
  }

  /** Follow the active leaf so late property rows are also detected in popouts. */
  private observeDocument(doc: Document): void {
    if (!this.observer || this.observedDocument === doc) return;
    this.observer.disconnect();
    this.observer.observe(doc.body, {
      childList: true,
      subtree: true,
      attributeFilter: ["data-property-key"],
    });
    this.observedDocument = doc;
  }

  detach(): void {
    this.generation++;
    this.current = null;
    this.descriptions.unload();
    this.observer?.disconnect();
    this.observer = null;
    this.observedDocument = null;
    if (this.debounceTimer) window.clearTimeout(this.debounceTimer);
    this.debounceTimer = null;
    this.clearIcons();
  }

  matches(file: TFile, hash: string): boolean {
    return (
      this.current?.file === file &&
      this.current.path === file.path &&
      this.current.fmHash === hash &&
      this.display.isCurrent(this.current)
    );
  }

  /** Reuse a completed save check for the same snapshot, including any rule warnings. */
  showResults(
    file: TFile,
    fmHash: string,
    schema: ResolvedSchema | null,
    results: ValidationResult[]
  ): void {
    this.current = this.display.store(file, fmHash, schema, Promise.resolve(results));
    this.decorateNow();
  }

  /**
   * Remove all injected picker and validator icons from the current view.
   * Call this when the schema changes so re-decoration picks up the fresh fieldDefs.
   */
  clearIcons(): void {
    this.tooltipCleanup?.();
    this.tooltipCleanup = null;
    this.tooltipAnchor = null;
    this.descriptions.clear();
    const documents = new Set([this.app.workspace.containerEl.ownerDocument, activeDocument]);
    this.app.workspace.iterateAllLeaves((leaf) =>
      documents.add(leaf.view.containerEl.ownerDocument)
    );
    for (const doc of documents) {
      doc.querySelectorAll(`[${PICKER_ATTR}],[${VALIDATOR_ATTR}]`).forEach((el) => el.remove());
      doc
        .querySelectorAll<HTMLElement>(`.metadata-property.${HAS_PICKER_CLASS}`)
        .forEach((row) => row.classList.remove(HAS_PICKER_CLASS));
    }
  }

  /**
   * Decorate immediately — call this from workspace file-open / active-leaf-change
   * events so icons appear without any debounce delay.
   */
  decorateNow(): void {
    if (this.debounceTimer !== null) window.clearTimeout(this.debounceTimer);
    this.debounceTimer = null;
    void this.decorateAll().catch((error: unknown) => {
      console.error("[MetadataValidator] Could not update properties", error);
    });
  }

  schedule(): void {
    if (
      this.lastDecoratedFilePath &&
      this.lastDecoratedFilePath !== this.app.workspace.getActiveFile()?.path
    ) {
      this.lastDecoratedFilePath = null;
      this.clearIcons();
    }
    if (this.debounceTimer === null) {
      this.debounceTimer = window.setTimeout(() => this.decorateNow(), 16);
    }
  }

  private pruneTooltip(): void {
    if (this.tooltipAnchor && !this.tooltipAnchor.isConnected) {
      this.tooltipCleanup?.();
      this.tooltipCleanup = null;
      this.tooltipAnchor = null;
    }
  }

  async decorateAll(): Promise<void> {
    this.pruneTooltip();
    const generation = this.generation;
    const revision = ++this.decorationRevision;
    const doc = activeDocument;
    this.observeDocument(doc);
    const file = this.app.workspace.getActiveFile();
    if (!file || file.extension !== "md") {
      this.current = null;
      this.lastDecoratedFilePath = null;
      this.clearIcons();
      return;
    }

    const entry = this.display.get(file);
    const { schema } = entry;
    if (this.lastDecoratedFilePath !== file.path || !schema || !this.settings.showInlineErrors) {
      if (this.lastDecoratedFilePath !== null) this.clearIcons();
      this.lastDecoratedFilePath = null;
    }
    const results = await entry.results;
    if (
      generation !== this.generation ||
      revision !== this.decorationRevision ||
      this.app.workspace.getActiveFile() !== file ||
      !this.display.isCurrent(entry)
    )
      return;

    if (this.current !== entry) {
      this.current = entry;
      this.onPreview?.(
        file,
        schema,
        results.filter((r) => !r.autoFixed)
      );
    }
    if (!schema || !this.settings.showInlineErrors) return;
    this.lastDecoratedFilePath = file.path;

    const resultMap = new Map<string, ValidationResult[]>();
    for (const r of results) {
      const existing = resultMap.get(r.field) ?? [];
      existing.push(r);
      resultMap.set(r.field, existing);
    }

    const normalizedSchemaKeys = this.buildNormalizedSchemaKeyMap(schema);

    // A window can contain several open notes. Never attach a picker for one file to another.
    const otherPanes: HTMLElement[] = [];
    this.app.workspace.iterateAllLeaves(({ view }) => {
      if ("file" in view && view.file && view.file !== file) otherPanes.push(view.containerEl);
    });
    const rows = doc.querySelectorAll<HTMLElement>(".metadata-property");
    this.descriptions.prune();
    for (const row of Array.from(rows)) {
      if (otherPanes.some((pane) => pane.contains(row))) continue;
      const rowKey = row.getAttribute("data-property-key");
      const schemaKey = rowKey && this.resolveSchemaFieldKey(rowKey, schema, normalizedSchemaKeys);

      if (!schemaKey) {
        const name = row.querySelector<HTMLElement>(".metadata-property-key");
        if (name) this.descriptions.unbind(name);
        this.injectValidatorIcon(row, resultMap.get(rowKey ?? "") ?? []);
        row.querySelector(`[${PICKER_ATTR}]`)?.remove();
        row.classList.remove(HAS_PICKER_CLASS);
        continue;
      }

      this.injectPickerIcon(row, schemaKey, schema, file);
      const name = row.querySelector<HTMLElement>(".metadata-property-key");
      if (name)
        this.descriptions.bind(
          name,
          schema.fields[schemaKey]?.description,
          schema.fields[schemaKey]?.label ?? schemaKey
        );
      this.injectValidatorIcon(row, resultMap.get(schemaKey) ?? []);
    }
  }

  private buildNormalizedSchemaKeyMap(schema: ResolvedSchema): NormalizedKeyMap {
    const map: NormalizedKeyMap = new Map();

    for (const key of Object.keys(schema.fields)) {
      const normalized = this.normalizePropertyKey(key);
      const existing = map.get(normalized);
      if (existing === undefined) {
        map.set(normalized, key);
      } else if (existing !== key) {
        // Ambiguous normalised key: disable fallback for this token.
        map.set(normalized, null);
      }
    }

    return map;
  }

  private resolveSchemaFieldKey(
    rowKey: string,
    schema: ResolvedSchema,
    normalizedSchemaKeys: NormalizedKeyMap
  ): string | null {
    if (schema.fields[rowKey]) return rowKey;

    const normalized = this.normalizePropertyKey(rowKey);
    return normalizedSchemaKeys.get(normalized) ?? null;
  }

  private normalizePropertyKey(key: string): string {
    return key
      .trim()
      .toLowerCase()
      .replace(/[\s_-]+/g, "");
  }

  private injectPickerIcon(
    row: HTMLElement,
    fieldKey: string,
    schema: ResolvedSchema,
    file: TFile
  ): void {
    const fieldDef = schema.fields[fieldKey];
    if (!fieldDef) return;

    const nameEl = row.querySelector<HTMLElement>(".metadata-property-key");
    if (!nameEl) return;

    const pickerContext = `${file.path}::${schema.manifestPath}::${fieldKey}::${fieldDef.type}`;
    const existing = row.querySelector<HTMLElement>(`[${PICKER_ATTR}]`);
    if (existing?.getAttribute(PICKER_CONTEXT_ATTR) === pickerContext) return;
    existing?.remove();
    row.classList.remove(HAS_PICKER_CLASS);

    const iconName = FIELD_TYPE_ICON[fieldDef.type] ?? "square";
    const isPicker = PICKER_TYPES.has(fieldDef.type);

    const btn = row.createEl("button");
    btn.setAttribute(PICKER_ATTR, "true");
    btn.setAttribute(PICKER_CONTEXT_ATTR, pickerContext);
    btn.className = isPicker ? "mv-picker-btn clickable-icon" : "mv-type-icon clickable-icon";
    row.classList.add(HAS_PICKER_CLASS);
    setIcon(btn, iconName);
    const action = fieldDef.type === "boolean" ? "Toggle" : "Edit";
    btn.createSpan({ cls: "mv-description-sr", text: `${action} ${fieldDef.label ?? fieldKey}` });

    if (isPicker) {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const generation = this.generation;
        // Read fresh frontmatter at click time — avoids stale-closure bug when
        // the user edits values through the native properties panel.
        const fresh = (this.app.metadataCache.getFileCache(file)?.frontmatter ?? {}) as Record<
          string,
          unknown
        >;
        void import("./picker-modal").then((mod: { PickerModal: typeof PickerModalType }) => {
          if (generation !== this.generation || !btn.isConnected) return;
          new mod.PickerModal(
            this.app,
            fieldKey,
            fieldDef,
            fresh[fieldKey],
            schema,
            file,
            undefined,
            this.settings.enableJsExecution
          ).open();
        });
      });
    } else if (fieldDef.type === "boolean") {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        // Read fresh frontmatter at click time to avoid stale-closure issues.
        const fresh = (this.app.metadataCache.getFileCache(file)?.frontmatter ?? {}) as Record<
          string,
          unknown
        >;
        const newVal = fresh[fieldKey] !== true;
        void this.app.fileManager.processFrontMatter(file, (fm: Record<string, unknown>) => {
          fm[fieldKey] = newVal;
        });
      });
    } else {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const generation = this.generation;
        // Read fresh frontmatter at click time — same stale-closure fix as picker/boolean.
        const fresh = (this.app.metadataCache.getFileCache(file)?.frontmatter ?? {}) as Record<
          string,
          unknown
        >;
        void import("./quick-edit-modal").then(
          (mod: { QuickEditModal: typeof QuickEditModalType }) => {
            if (generation !== this.generation || !btn.isConnected) return;
            new mod.QuickEditModal(this.app, file, fieldKey, fieldDef, fresh[fieldKey]).open();
          }
        );
      });
    }

    nameEl.after(btn);
  }

  private readonly iconSignatures = new WeakMap<HTMLElement, string>();

  private injectValidatorIcon(row: HTMLElement, results: ValidationResult[]): void {
    const existing = row.querySelector<HTMLElement>(`[${VALIDATOR_ATTR}]`);
    const errors = results.filter((r) => !r.autoFixed);
    const signature = JSON.stringify(errors);
    if (existing) {
      if (this.iconSignatures.get(existing) === signature) return;
      if (this.tooltipAnchor === existing) {
        this.tooltipCleanup?.();
        this.tooltipCleanup = null;
        this.tooltipAnchor = null;
      }
      existing.remove();
    }
    if (errors.length === 0) return;

    const icon = row.createSpan();
    this.iconSignatures.set(icon, signature);
    icon.setAttribute(VALIDATOR_ATTR, "true");
    icon.className = "mv-validator-icon clickable-icon";
    setIcon(icon, "triangle-alert");

    icon.addEventListener("click", (e) => {
      e.stopPropagation();
      const generation = this.generation;
      void import("./validator-tooltip").then(
        (mod: { showValidatorTooltip: typeof showValidatorTooltipType }) => {
          if (generation !== this.generation || !icon.isConnected) return;
          this.tooltipCleanup?.();
          this.tooltipAnchor = icon;
          this.tooltipCleanup = mod.showValidatorTooltip(icon, errors, this.app);
        }
      );
    });

    row.appendChild(icon);
  }
}
