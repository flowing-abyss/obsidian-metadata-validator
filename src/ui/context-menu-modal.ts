import type { TFile } from "obsidian";
import { App, Component, Modal, setIcon } from "obsidian";
import type { FieldType, ManifestField, ResolvedSchema, ValidationResult } from "../types";
import { ruleLabel } from "../rules/runner";
import { ValidationEngine } from "../validation/engine";
import { PickerModal } from "./picker-modal";
import { DescriptionHelp } from "./description-help";
import { descriptionText } from "../utils/descriptions";
import { loadFieldOptions } from "../schema/field-options";
import { createDateInput } from "./date-input";
import type { showValidatorTooltip as showValidatorTooltipType } from "./validator-tooltip";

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

export class ContextMenuModal extends Modal {
  private readonly descriptions = new DescriptionHelp();
  private readonly file: TFile;
  private readonly schema: ResolvedSchema;
  private readonly engine: ValidationEngine;
  private readonly getManifestFields:
    | ((path: string) => Record<string, ManifestField> | undefined)
    | null;
  private readonly openSchemaEditor: ((manifestPath: string) => void) | null;

  /** Persist optional-section expand state across refreshes */
  private optionalExpanded = false;
  /** Local frontmatter — updated immediately on save (no cache round-trip) */
  private localFrontmatter: Record<string, unknown> = {};
  /** Each opening owns its async work, help, event subscriptions, and tooltip. */
  private modalScope: Component | null = null;
  private refreshRevision = 0;
  private tooltipCleanup: (() => void) | null = null;
  private renderGeneration = 0;
  private readonly pendingFrames = new Map<number, Window>();
  private readonly pendingTimers = new Map<number, Window>();

  private readonly enableJs: boolean;
  private readonly owner: Component | undefined;

  constructor(
    app: App,
    file: TFile,
    schema: ResolvedSchema,
    getManifestFields?: (path: string) => Record<string, ManifestField> | undefined,
    openSchemaEditor?: (manifestPath: string) => void,
    enableJs = false,
    owner?: Component
  ) {
    super(app);
    this.file = file;
    this.schema = schema;
    this.enableJs = enableJs;
    this.owner = owner;
    this.engine = new ValidationEngine(app, { enableJsExecution: enableJs });
    this.getManifestFields = getManifestFields ?? null;
    this.openSchemaEditor = openSchemaEditor ?? null;
  }

  async onOpen(): Promise<void> {
    if (this.modalScope) return;
    const scope = new Component();
    this.modalScope = scope;
    scope.load();
    this.owner?.addChild(scope);
    scope.addChild(this.descriptions);
    scope.register(() => {
      if (this.modalScope === scope) {
        this.modalScope = null;
        this.close();
      }
      this.clearRenderResources();
      this.contentEl.empty();
    });
    const cache = this.app.metadataCache.getFileCache(this.file);
    this.localFrontmatter = { ...(cache?.frontmatter ?? {}) };
    delete this.localFrontmatter["position"];
    await this.refreshDisplay();
    if (this.modalScope !== scope) return;

    // Sync with external file changes (e.g. native Obsidian properties panel edits)
    scope.registerEvent(
      this.app.metadataCache.on("changed", (changedFile) => {
        if (changedFile.path !== this.file.path) return;
        const fresh = this.app.metadataCache.getFileCache(this.file);
        const freshFm = { ...(fresh?.frontmatter ?? {}) } as Record<string, unknown>;
        delete freshFm["position"];
        this.localFrontmatter = freshFm;
        void this.refreshDisplay();
      })
    );
  }

  /**
   * Validate localFrontmatter for display purposes only.
   * Uses a shallow copy so engine auto-fixes never mutate localFrontmatter —
   * the user's current values must be preserved for picker initialisation.
   */
  private async validateForDisplay(): Promise<ValidationResult[]> {
    const copy = { ...this.localFrontmatter };
    return this.engine.validate(this.file, copy, this.schema, { skipRules: true });
  }

  private async refreshDisplay(): Promise<void> {
    const scope = this.modalScope;
    if (!scope) return;
    const revision = ++this.refreshRevision;
    const results = await this.validateForDisplay();
    if (this.modalScope !== scope || revision !== this.refreshRevision) return;
    this.render(this.localFrontmatter, this.buildResultMap(results));
  }

  private clearRenderResources(): void {
    this.renderGeneration++;
    this.tooltipCleanup?.();
    this.tooltipCleanup = null;
    for (const [id, win] of this.pendingFrames) win.cancelAnimationFrame(id);
    this.pendingFrames.clear();
    for (const [id, win] of this.pendingTimers) win.clearTimeout(id);
    this.pendingTimers.clear();
  }

  private scheduleRenderCallback(anchor: HTMLElement, callback: () => void, delay: number): void {
    const win = anchor.ownerDocument.defaultView;
    if (!win) return;
    const generation = this.renderGeneration;
    const timer = win.setTimeout(() => {
      this.pendingTimers.delete(timer);
      if (generation === this.renderGeneration && anchor.isConnected) callback();
    }, delay);
    this.pendingTimers.set(timer, win);
  }

  private buildResultMap(results: ValidationResult[]): Map<string, ValidationResult[]> {
    const map = new Map<string, ValidationResult[]>();
    for (const r of results) {
      const existing = map.get(r.field) ?? [];
      existing.push(r);
      map.set(r.field, existing);
    }
    return map;
  }

  private getSuperchargedLinksPlugin():
    | ({
        updateContainer: (container: HTMLElement, plugin: unknown, selector?: string) => void;
      } & Record<string, unknown>)
    | null {
    const pluginsHost = (
      this.app as App & {
        plugins?: { plugins?: Record<string, unknown> };
      }
    ).plugins;
    const pluginCandidate = pluginsHost?.plugins?.["supercharged-links-obsidian"];
    if (!pluginCandidate) return null;

    const plugin = pluginCandidate as {
      updateContainer?: (container: HTMLElement, plugin: unknown, selector?: string) => void;
    };
    if (typeof plugin.updateContainer !== "function") return null;

    return plugin as {
      updateContainer: (container: HTMLElement, plugin: unknown, selector?: string) => void;
    } & Record<string, unknown>;
  }

  private refreshSuperchargedLinks(container: HTMLElement): void {
    const sl = this.getSuperchargedLinksPlugin();
    if (!sl) return;

    const apply = () => {
      if (!container.isConnected) return;
      sl.updateContainer(container, sl, "[data-href], [data-link-path]");
    };

    apply();
    // Some link widgets settle asynchronously; run once more shortly after render.
    this.scheduleRenderCallback(container, apply, 60);
  }

  private decorateInternalLink(el: HTMLAnchorElement, target: string): void {
    const linkTarget = target.trim();
    if (!linkTarget) return;
    el.addClass("internal-link");
    el.setAttribute("href", linkTarget);
    el.setAttribute("data-href", linkTarget);
    el.setAttribute("data-link-path", linkTarget);
  }

  private isLikelyInternalLink(target: string): boolean {
    const value = target.trim();
    if (!value) return false;
    return !/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/i.test(value);
  }

  private render(
    frontmatter: Record<string, unknown>,
    resultMap: Map<string, ValidationResult[]>
  ): void {
    const { contentEl } = this;
    this.clearRenderResources();
    this.descriptions.clear();
    contentEl.empty();
    contentEl.addClass("mv-context-modal");
    this.titleEl.addClass("mv-hidden");
    this.titleEl.closest<HTMLElement>(".modal-header")?.addClass("mv-hidden");

    const entries = Object.entries(this.schema.fields).filter(([, def]) => !def.hidden);
    const required = entries.filter(([, def]) => def.required === true);
    const optional = entries.filter(([, def]) => def.required !== true);

    // Required fields section
    if (required.length > 0) {
      const section = contentEl.createDiv("mv-context-section");
      section.createEl("p", { text: "Required fields", cls: "mv-context-section-header" });
      for (const [key, def] of required) {
        this.renderFieldRow(section, key, def, frontmatter, resultMap);
      }
    }

    // Optional fields section (collapsible — state persisted)
    if (optional.length > 0) {
      const wrapper = contentEl.createDiv("mv-context-section");
      const header = wrapper.createDiv("mv-collapsible-header");
      const chevron = header.createSpan({
        cls: "mv-collapsible-chevron",
        text: this.optionalExpanded ? "\u25BE" : "\u203A",
      });
      header.createSpan({
        text: `Optional fields (${String(optional.length)})`,
        cls: "mv-collapsible-title",
      });
      const body = wrapper.createDiv("mv-collapsible-body");
      if (!this.optionalExpanded) body.addClass("mv-collapsible-body--collapsed");

      header.addEventListener("click", () => {
        const wasCollapsed = body.hasClass("mv-collapsible-body--collapsed");
        this.optionalExpanded = wasCollapsed;
        chevron.textContent = wasCollapsed ? "\u25BE" : "\u203A";
        body.toggleClass("mv-collapsible-body--collapsed", !wasCollapsed);
      });

      for (const [key, def] of optional) {
        this.renderFieldRow(body, key, def, frontmatter, resultMap);
      }
    }

    // Footer: schema chain with hover-highlight
    this.renderFooter(contentEl, resultMap);
    this.refreshSuperchargedLinks(contentEl);
  }

  private renderFieldRow(
    container: HTMLElement,
    fieldKey: string,
    fieldDef: ManifestField,
    frontmatter: Record<string, unknown>,
    resultMap: Map<string, ValidationResult[]>
  ): void {
    const row = container.createDiv("mv-field-row");
    // Store field key for footer hover-highlight
    row.setAttribute("data-mv-field", fieldKey);

    // Label column: field name only
    const labelEl = row.createDiv("mv-field-label");
    const labelText = fieldDef.label ?? fieldKey;
    const label = descriptionText(fieldDef.description)
      ? labelEl.createEl("button", {
          text: labelText,
          cls: "mv-field-label-text mv-description-trigger",
          attr: { type: "button" },
        })
      : labelEl.createSpan({ text: labelText, cls: "mv-field-label-text" });
    this.descriptions.bind(label, fieldDef.description, labelText, true);

    // Type icon column — own grid cell so it stays vertically centred even when
    // the value column has multi-line content (tags, aliases, etc.)
    const iconEl = row.createSpan({
      cls: "mv-field-type-icon mv-field-type-icon--leading",
    });
    setIcon(iconEl, FIELD_TYPE_ICON[fieldDef.type] ?? "square");

    // Value / editor column
    const valueEl = row.createDiv("mv-field-value");

    const isPickerType = ["select", "multiselect", "link", "multilink"].includes(fieldDef.type);
    if (isPickerType && fieldDef.fixed === undefined) {
      iconEl.addClass("mv-field-type-icon--clickable");
      iconEl.addEventListener("click", (e) => {
        e.stopPropagation();
        this.openPicker(fieldKey, fieldDef);
      });
    } else if (fieldDef.type === "boolean" && fieldDef.fixed === undefined) {
      iconEl.addClass("mv-field-type-icon--clickable");
      iconEl.addEventListener("click", (e) => {
        e.stopPropagation();
        this.toggleBoolean(fieldKey, frontmatter[fieldKey] !== true);
      });
    } else if (fieldDef.type === "url" && fieldDef.fixed === undefined) {
      iconEl.addClass("mv-field-type-icon--clickable");
    }

    this.renderEditor(valueEl, fieldKey, fieldDef, frontmatter);
    if (fieldDef.description) {
      valueEl.querySelectorAll("input, textarea").forEach((input) => {
        input.setAttribute("aria-label", labelText);
        const describedBy = label.getAttribute("aria-describedby");
        if (describedBy) input.setAttribute("aria-describedby", describedBy);
      });
    }

    // Wire up URL icon → switch to edit input after editor is rendered
    if (fieldDef.type === "url" && fieldDef.fixed === undefined) {
      const urlRow = valueEl.querySelector<HTMLElement>(".mv-url-row");
      if (urlRow) {
        iconEl.addEventListener("click", (e) => {
          e.stopPropagation();
          // Trigger dblclick on the link to activate edit mode
          urlRow
            .querySelector<HTMLElement>(".mv-url-link")
            ?.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
          // If no link (empty field), focus the existing input
          urlRow.querySelector<HTMLInputElement>(".mv-url-input")?.focus();
        });
      }
    }

    // Error icon column (right side)
    const errors = (resultMap.get(fieldKey) ?? []).filter((r) => !r.autoFixed);
    const errEl = row.createDiv("mv-field-err");
    if (errors.length > 0) {
      setIcon(errEl, "triangle-alert");
      errEl.addClass("has-errors");
      errEl.addEventListener("click", (e) => {
        e.stopPropagation();
        const scope = this.modalScope;
        void import("./validator-tooltip").then(
          (mod: { showValidatorTooltip: typeof showValidatorTooltipType }) => {
            if (!scope || this.modalScope !== scope || !errEl.isConnected) return;
            this.tooltipCleanup?.();
            this.tooltipCleanup = mod.showValidatorTooltip(errEl, errors, this.app);
          }
        );
      });
    }
  }

  private renderEditor(
    container: HTMLElement,
    fieldKey: string,
    fieldDef: ManifestField,
    frontmatter: Record<string, unknown>
  ): void {
    const currentValue = frontmatter[fieldKey];

    // Fixed fields: read-only
    if (fieldDef.fixed !== undefined) {
      const fixedDisplay =
        fieldDef.fixed === null
          ? ""
          : typeof fieldDef.fixed === "string" ||
              typeof fieldDef.fixed === "number" ||
              typeof fieldDef.fixed === "boolean"
            ? String(fieldDef.fixed)
            : "";
      container.createSpan({ text: `Fixed: ${fixedDisplay}`, cls: "mv-field-fixed" });
      return;
    }

    switch (fieldDef.type) {
      case "text": {
        const input = container.createEl("input", {
          type: "text",
          value: typeof currentValue === "string" ? currentValue : "",
        });
        input.setAttribute("placeholder", "Enter text...");
        input.addEventListener("change", () => {
          this.saveField(fieldKey, input.value || null);
        });
        break;
      }

      case "url": {
        const urlVal = typeof currentValue === "string" ? currentValue : "";
        const urlWrap = container.createDiv("mv-url-row");

        // Parse markdown link [label](href) — Obsidian stores URLs this way
        const mdMatch = /^\[([^\]]*)\]\(([^)]+)\)$/.exec(urlVal);
        const href = mdMatch ? (mdMatch[2] ?? urlVal) : urlVal;
        const label = mdMatch ? mdMatch[1] || href : urlVal;

        const showInput = () => {
          urlWrap.empty();
          const input = urlWrap.createEl("input", {
            type: "url",
            value: urlVal,
            cls: "mv-url-input",
          });
          input.addEventListener("change", () => {
            this.saveField(fieldKey, input.value.trim() || null);
          });
          input.addEventListener("blur", () => {
            this.saveField(fieldKey, input.value.trim() || null);
          });
          this.scheduleRenderCallback(
            input,
            () => {
              input.focus();
              input.select();
            },
            0
          );
        };

        if (urlVal) {
          // Left-click opens URL, right-click / double-click switches to edit input
          const link = urlWrap.createEl("a", { cls: "mv-url-link", text: label });
          link.href = href;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          link.addEventListener("click", (e) => {
            e.preventDefault();
            window.open(href, "_blank");
          });
          link.addEventListener("dblclick", (e) => {
            e.preventDefault();
            showInput();
          });
        } else {
          // Empty — show input directly
          const input = urlWrap.createEl("input", {
            type: "url",
            cls: "mv-url-input",
          });
          input.setAttribute("placeholder", "Enter URL...");
          input.addEventListener("change", () => {
            this.saveField(fieldKey, input.value.trim() || null);
          });
          input.addEventListener("blur", () => {
            this.saveField(fieldKey, input.value.trim() || null);
          });
        }
        break;
      }

      case "number": {
        const numRow = container.createDiv("mv-number-row");
        const input = numRow.createEl("input", {
          type: "number",
          value:
            typeof currentValue === "number"
              ? String(currentValue)
              : typeof currentValue === "string"
                ? currentValue
                : "",
        });
        if (fieldDef.min !== undefined) input.setAttribute("min", String(fieldDef.min));
        if (fieldDef.max !== undefined) input.setAttribute("max", String(fieldDef.max));
        input.addEventListener("change", () => {
          const num = parseFloat(input.value);
          this.saveField(fieldKey, isNaN(num) ? null : num);
        });
        if (fieldDef.min !== undefined || fieldDef.max !== undefined) {
          const minText = fieldDef.min !== undefined ? String(fieldDef.min) : "\u2026";
          const maxText = fieldDef.max !== undefined ? String(fieldDef.max) : "\u2026";
          numRow.createSpan({
            text: `${minText}\u2013${maxText}`,
            cls: "mv-field-range-hint",
          });
        }
        break;
      }

      case "boolean": {
        const input = container.createEl("input", { type: "checkbox" });
        input.checked = currentValue === true;
        // Skip re-render for booleans — just toggle directly to avoid race conditions
        input.addEventListener("change", () => {
          // input.checked is already the new state after browser toggle
          this.toggleBoolean(fieldKey, input.checked);
        });
        break;
      }

      case "date": {
        createDateInput(container, currentValue, fieldDef.format, (value) => {
          this.saveField(fieldKey, value);
        });
        break;
      }

      case "select":
      case "multiselect": {
        this.renderChips(container, fieldKey, fieldDef, currentValue, false);
        break;
      }

      case "link":
      case "multilink": {
        this.renderChips(container, fieldKey, fieldDef, currentValue, true);
        break;
      }

      case "list": {
        this.renderListChips(container, fieldKey, currentValue);
        break;
      }
    }
  }

  private renderChips(
    container: HTMLElement,
    fieldKey: string,
    fieldDef: ManifestField,
    currentValue: unknown,
    isLink: boolean
  ): void {
    const values = Array.isArray(currentValue)
      ? (currentValue as unknown[]).map((v) => this.toStr(v))
      : currentValue !== undefined && currentValue !== null
        ? [this.toStr(currentValue)]
        : [];

    if (values.length === 0) {
      const noneEl = container.createSpan({ text: "None", cls: "mv-field-empty" });
      noneEl.addEventListener("click", () => {
        this.openPicker(fieldKey, fieldDef);
      });
      return;
    }

    for (let i = 0; i < values.length; i++) {
      const raw = values[i] ?? "";
      // Parse wikilink: [[path/name|alias]] or [[path/name]] or plain text
      const inner = raw.startsWith("[[") && raw.endsWith("]]") ? raw.slice(2, -2) : raw;
      const pipeIdx = inner.indexOf("|");
      const linkTarget = pipeIdx !== -1 ? inner.slice(0, pipeIdx) : inner;
      // Display: prefer alias, then basename of the target path
      const displayName =
        pipeIdx !== -1 ? inner.slice(pipeIdx + 1) : (linkTarget.split("/").pop() ?? linkTarget);

      // Separator between items
      if (i > 0) {
        container.createSpan({ text: " \u2022 ", cls: "mv-chip-sep" });
      }

      if (isLink) {
        const link = container.createEl("a", {
          cls: "mv-wikilink",
          text: displayName,
        });
        this.decorateInternalLink(link, linkTarget);
        link.setAttribute("data-mv-value", linkTarget);
        const linked = this.app.metadataCache.getFirstLinkpathDest(linkTarget, this.file.path);
        if (linked)
          this.descriptions.bind(
            link,
            this.app.metadataCache.getFileCache(linked)?.frontmatter?.description,
            displayName
          );
        link.addEventListener("click", (e) => {
          e.preventDefault();
          void this.app.workspace.openLinkText(linkTarget, this.file.path, true);
        });
      } else {
        const chipClasses = ["mv-chip"];
        if (fieldKey.trim().toLowerCase() === "tags") {
          chipClasses.push("mv-chip--tags");
        }
        const chip = container.createEl("button", {
          text: displayName,
          cls: `${chipClasses.join(" ")} mv-description-trigger`,
          attr: { type: "button", "data-mv-value": raw },
        });
        chip.addEventListener("click", () => {
          this.openPicker(fieldKey, fieldDef);
        });
      }
    }
    void loadFieldOptions(fieldDef, this.app, this.file, this.enableJs).then(({ options }) => {
      if (!container.isConnected) return;
      const byValue = new Map(options.map((option) => [option.value, option]));
      container.querySelectorAll<HTMLElement>("[data-mv-value]").forEach((chip) => {
        const value = chip.getAttribute("data-mv-value") ?? "";
        const option =
          byValue.get(value) ?? (isLink ? byValue.get(value.split("/").pop() ?? value) : undefined);
        if (option && descriptionText(option.description)) {
          this.descriptions.bind(chip, option.description, option.label ?? option.value);
        }
      });
    });
  }

  /** List type: chips with inline add/remove */
  private renderListChips(container: HTMLElement, fieldKey: string, currentValue: unknown): void {
    const values: string[] = Array.isArray(currentValue)
      ? (currentValue as unknown[]).map((v) => this.toStr(v)).filter(Boolean)
      : [];

    const chipsEl = container.createDiv("mv-list-chips");

    const refresh = (items: string[]) => {
      chipsEl.empty();
      items.forEach((val, idx) => {
        const chip = chipsEl.createSpan({ cls: "mv-chip mv-chip--removable" });
        // Render value: markdown link [text](url), wikilink [[...]], or plain text
        const mdLink = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(val);
        const wikiLink = /^\[\[([^\]|]+)(?:\|([^\]]+))?\]\]$/.exec(val);
        if (mdLink) {
          const target = mdLink[2] ?? "";
          const label = mdLink[1] ?? val;
          if (this.isLikelyInternalLink(target)) {
            const a = chip.createEl("a", {
              text: label,
              cls: "mv-chip-link mv-wikilink",
            });
            this.decorateInternalLink(a, target);
            a.addEventListener("click", (e) => {
              e.preventDefault();
              void this.app.workspace.openLinkText(target, this.file.path, false);
            });
          } else {
            const a = chip.createEl("a", { text: label, cls: "mv-chip-link" });
            a.href = target;
            a.target = "_blank";
            a.rel = "noopener noreferrer";
          }
        } else if (wikiLink) {
          const display = wikiLink[2] ?? wikiLink[1] ?? val;
          const target = wikiLink[1] ?? "";
          const a = chip.createEl("a", { text: display, cls: "mv-chip-link mv-wikilink" });
          this.decorateInternalLink(a, target);
          a.addEventListener("click", (e) => {
            e.preventDefault();
            void this.app.workspace.openLinkText(target, this.file.path, false);
          });
        } else {
          chip.createSpan({ text: val });
        }
        const rem = chip.createSpan({ text: "\u00D7", cls: "mv-chip-remove" });
        rem.addEventListener("click", () => {
          const updated = items.filter((_, i) => i !== idx);
          this.saveField(fieldKey, updated.length > 0 ? updated : null);
          refresh(updated);
        });

        // Right-click → inline edit
        chip.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          // Replace the chip with an edit input pre-filled with the raw value
          const editInput = chip.createEl("input");
          editInput.type = "text";
          editInput.value = val;
          editInput.className = "mv-list-add-input mv-list-edit-input";
          chip.replaceWith(editInput);
          editInput.focus();
          editInput.select();
          const commitEdit = () => {
            const newVal = editInput.value.trim();
            const updated = [...items];
            if (newVal) {
              updated[idx] = newVal;
            } else {
              updated.splice(idx, 1);
            }
            this.saveField(fieldKey, updated.length > 0 ? updated : null);
            refresh(updated);
          };
          editInput.addEventListener("keydown", (ev) => {
            if (ev.key === "Enter") {
              ev.preventDefault();
              commitEdit();
            } else if (ev.key === "Escape") {
              refresh(items); // cancel — restore original view
            }
          });
          editInput.addEventListener("blur", commitEdit);
        });
      });

      // "+" button — switches to an inline input on click.
      // Using <button> avoids browser-imposed minimum heights on <input type="text">.
      const addBtn = chipsEl.createEl("button", { text: "+", cls: "mv-list-add-btn" });
      addBtn.addEventListener("click", () => {
        addBtn.remove();
        const addInput = chipsEl.createEl("input", { type: "text", cls: "mv-list-add-input" });
        addInput.setAttribute("placeholder", "Add\u2026");
        const commit = () => {
          const val = addInput.value.trim().replace(/,$/, "");
          if (val) {
            const updated = [...items, val];
            this.saveField(fieldKey, updated);
            refresh(updated);
          } else {
            refresh(items);
          }
        };
        addInput.addEventListener("keydown", (e) => {
          if (e.key === "Enter" || e.key === ",") {
            e.preventDefault();
            commit();
          } else if (e.key === "Escape") {
            refresh(items);
          }
        });
        addInput.addEventListener("blur", commit);
        addInput.focus();
      });

      this.refreshSuperchargedLinks(chipsEl);
    };

    refresh(values);
  }

  private openPicker(fieldKey: string, fieldDef: ManifestField): void {
    this.descriptions.dismiss();
    // Always read from localFrontmatter — never from a stale render-time closure
    new PickerModal(
      this.app,
      fieldKey,
      fieldDef,
      this.localFrontmatter[fieldKey],
      this.schema,
      this.file,
      (savedValue) => this.applyLocalChange(fieldKey, savedValue),
      this.enableJs
    ).open();
  }

  /** Apply a change from PickerModal to local state and re-render */
  private applyLocalChange(fieldKey: string, value: unknown): void {
    if (value === null || value === undefined) {
      delete this.localFrontmatter[fieldKey];
    } else {
      this.localFrontmatter[fieldKey] = value;
    }
    this.applySchemaOrder();
    void this.refreshDisplay();
  }

  /**
   * Reorder localFrontmatter keys to match the schema field order so the modal
   * always shows fields in the correct order — even before validateAndUpdate
   * writes the file.
   */
  private applySchemaOrder(): void {
    const order = this.schema.formatting.property_order?.length
      ? this.schema.formatting.property_order
      : Object.keys(this.schema.fields);
    if (!order.length) return;
    const ordered: Record<string, unknown> = {};
    for (const k of order) {
      if (k in this.localFrontmatter) ordered[k] = this.localFrontmatter[k];
    }
    for (const k of Object.keys(this.localFrontmatter)) {
      if (!(k in ordered)) ordered[k] = this.localFrontmatter[k];
    }
    this.localFrontmatter = ordered;
  }

  /**
   * Determine whether a field is own / inherited / overrides in the inheritance chain.
   * Used by tests and by the footer hover-highlight feature.
   */
  fieldOrigin(fieldKey: string): "own" | "inherited" | "overrides" {
    const chain = this.schema.inheritanceChain;
    const currentPath = chain[chain.length - 1];
    const parentPaths = chain.slice(0, -1);

    const inParents = parentPaths.some(
      (p) => this.getManifestFields?.(p)?.[fieldKey] !== undefined
    );
    const inCurrent = this.getManifestFields?.(currentPath ?? "")?.[fieldKey] !== undefined;

    if (inCurrent && inParents) return "overrides";
    if (!inCurrent && inParents) return "inherited";
    return "own";
  }

  /**
   * Toggle a boolean field without triggering a full re-render.
   * This avoids race conditions where a competing processFrontMatter call
   * (from validateAndUpdate) might overwrite the just-saved value.
   */
  private toggleBoolean(fieldKey: string, newValue: boolean): void {
    this.localFrontmatter[fieldKey] = newValue;
    void this.app.fileManager.processFrontMatter(this.file, (fm: Record<string, unknown>) => {
      fm[fieldKey] = newValue;
    });
  }

  private saveField(fieldKey: string, value: unknown): void {
    // Update local state immediately
    if (value === null || value === undefined) {
      delete this.localFrontmatter[fieldKey];
    } else {
      this.localFrontmatter[fieldKey] = value;
    }
    this.applySchemaOrder();

    // Re-render using a copy so engine auto-fixes don't mutate localFrontmatter
    void this.refreshDisplay();

    // Persist to file (fire and forget)
    void this.app.fileManager.processFrontMatter(this.file, (fm: Record<string, unknown>) => {
      if (value === null || value === undefined) {
        delete fm[fieldKey];
      } else {
        fm[fieldKey] = value;
      }
    });
  }

  private toStr(v: unknown): string {
    if (typeof v === "string") return v;
    if (typeof v === "number" || typeof v === "boolean") return String(v);
    return "";
  }

  /**
   * Footer shows the inheritance chain. Hovering each schema name highlights
   * which fields come from it via data attributes. Clicking opens the schema editor.
   */
  private renderFooter(container: HTMLElement, resultMap: Map<string, ValidationResult[]>): void {
    const footer = container.createDiv("mv-context-footer");
    const chain = this.schema.inheritanceChain;

    if (chain.length <= 1) {
      footer.createSpan({ text: "Schema: ", cls: "mv-footer-label" });
      const schemaSpan = footer.createEl("button", {
        attr: { type: "button" },
        text: this.schema.name,
        cls: "mv-footer-schema-name",
      });
      this.descriptions.bind(schemaSpan, this.schema.description, this.schema.name);
      if (this.openSchemaEditor && chain[0]) {
        const manifestPath = chain[0];
        schemaSpan.addEventListener("click", () => {
          this.close();
          this.openSchemaEditor!(manifestPath);
        });
      }
      this.renderRulesLine(footer);
      footer.createSpan({
        text: this.file.path,
        cls: "mv-footer-filepath",
      });
      return;
    }

    footer.createSpan({ text: "Schema: ", cls: "mv-footer-label" });

    // Show chain left-to-right: root → parent → child (current is last in chain)
    chain.forEach((manifestPath, i) => {
      if (i > 0) {
        footer.createSpan({ text: " \u2192 ", cls: "mv-footer-arrow" });
      }

      // Extract a friendly name from the path
      const parts = manifestPath.split("/");
      const name = parts.length >= 2 ? (parts[parts.length - 2] ?? manifestPath) : manifestPath;

      const schemaSpan = footer.createEl("button", {
        attr: { type: "button" },
        text: name,
        cls: "mv-footer-schema-name",
      });
      schemaSpan.setAttribute("data-mv-chain-path", manifestPath);
      const summary = this.schema.manifestSummaries?.find((item) => item.path === manifestPath);
      this.descriptions.bind(schemaSpan, summary?.description, summary?.name ?? name);

      // Click: open schema editor for this manifest
      if (this.openSchemaEditor) {
        const openFn = this.openSchemaEditor;
        schemaSpan.addEventListener("click", () => {
          this.close();
          openFn(manifestPath);
        });
      }

      // Hover: highlight fields that originate from this schema
      schemaSpan.addEventListener("mouseenter", () => {
        if (!this.getManifestFields) return;
        const fieldsFromThis = this.getManifestFields(manifestPath);
        if (!fieldsFromThis) return;
        const fieldKeys = new Set(Object.keys(fieldsFromThis));
        container.querySelectorAll<HTMLElement>("[data-mv-field]").forEach((row) => {
          const k = row.getAttribute("data-mv-field") ?? "";
          row.toggleClass("mv-field-row--highlighted", fieldKeys.has(k));
        });
      });
      schemaSpan.addEventListener("mouseleave", () => {
        container
          .querySelectorAll<HTMLElement>(".mv-field-row--highlighted")
          .forEach((r) => r.removeClass("mv-field-row--highlighted"));
      });
    });

    // Error count in footer
    let totalErrors = 0;
    resultMap.forEach((rs) => {
      totalErrors += rs.filter((r) => !r.autoFixed && r.severity === "error").length;
    });
    if (totalErrors > 0) {
      footer.createSpan({
        text: ` \u00B7 ${totalErrors} error${totalErrors > 1 ? "s" : ""}`,
        cls: "mv-footer-errors",
      });
    }

    this.renderRulesLine(footer);

    // File path at the very end of the footer
    footer.createSpan({
      text: this.file.path,
      cls: "mv-footer-filepath",
    });
  }

  /**
   * Rules in effect for this note, under the schema; hover shows a rule's description.
   * Clamped to two lines, with a toggle when there is more to show.
   */
  private renderRulesLine(footer: HTMLElement): void {
    const rules = this.schema.rules;
    if (rules.length === 0) return;
    const line = footer.createDiv("mv-footer-rules");
    line.createSpan({ text: "Rules: ", cls: "mv-footer-label" });
    rules.forEach((rule, i) => {
      if (i > 0) line.createSpan({ text: " \u2022 ", cls: "mv-footer-arrow" });
      const label = ruleLabel(rule, i);
      const span = line.createSpan({ text: label, cls: "mv-footer-rule" });
      this.descriptions.bind(span, rule.description, label);
    });

    line.addClass("mv-footer-rules-clamped");
    const toggle = footer.createSpan({
      text: "Show more",
      cls: "mv-footer-rules-toggle mv-hidden",
    });
    toggle.addEventListener("click", () => {
      const clamped = line.hasClass("mv-footer-rules-clamped");
      line.toggleClass("mv-footer-rules-clamped", !clamped);
      toggle.setText(clamped ? "Show less" : "Show more");
    });
    // Overflow is only measurable once the footer is laid out.
    const win = footer.ownerDocument.defaultView;
    if (!win) return;
    const generation = this.renderGeneration;
    const frame = win.requestAnimationFrame(() => {
      this.pendingFrames.delete(frame);
      if (generation !== this.renderGeneration) return;
      toggle.toggleClass("mv-hidden", line.scrollHeight <= line.clientHeight);
    });
    this.pendingFrames.set(frame, win);
  }

  onClose(): void {
    const scope = this.modalScope;
    this.modalScope = null;
    if (scope) {
      if (this.owner) this.owner.removeChild(scope);
      else scope.unload();
    }
    this.contentEl.empty();
  }
}
