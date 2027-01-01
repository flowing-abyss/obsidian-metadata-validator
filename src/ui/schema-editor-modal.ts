import { App, Modal, Notice, Setting, TFile, parseYaml, setIcon, stringifyYaml } from "obsidian";
import type { ManifestCache } from "../manifest/cache";
import { mergeSchemas } from "../schema/merger";
import { labelBy } from "./control-label";
import type {
  FieldOption,
  FieldType,
  Manifest,
  ManifestData,
  ManifestField,
  ManifestRule,
  ManifestTarget,
} from "../types";

const FIELD_TYPES: FieldType[] = [
  "text",
  "select",
  "multiselect",
  "number",
  "link",
  "multilink",
  "date",
  "boolean",
  "url",
  "list",
];

/** Safely convert an unknown value to a display string. */
function toStr(v: unknown): string {
  if (v === undefined || v === null) return "";
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return String(v);
  return "";
}

export class SchemaEditorModal extends Modal {
  private data: ManifestData;
  private readonly manifestPath: string;
  private readonly onSaved: () => Promise<void>;
  private readonly cache?: ManifestCache;
  private readonly openOther?: (path: string) => void;

  constructor(
    app: App,
    manifestPath: string,
    data: ManifestData,
    onSaved: () => Promise<void>,
    cache?: ManifestCache,
    openOther?: (path: string) => void
  ) {
    super(app);
    this.manifestPath = manifestPath;
    // Deep-clone so edits don't affect the live cache until Save
    this.data = JSON.parse(JSON.stringify(data)) as ManifestData;
    this.onSaved = onSaved;
    this.cache = cache;
    this.openOther = openOther;
    this.modalEl.addClass("mv-schema-editor-modal");
  }

  onOpen(): void {
    this.render();
  }

  onClose(): void {
    this.contentEl.empty();
  }

  // ── Inheritance navigation ────────────────────────────────────────────────

  private normalizeExtendsFolder(extendsPath: string): string {
    const trimmed = extendsPath.trim().replace(/\/+$/, "");
    return trimmed.replace(/\/manifest\.md$/, "");
  }

  private findParentManifest(manifestPath: string, data: ManifestData): Manifest | null {
    if (!this.cache) return null;

    if (data.extends) {
      const explicitFolder = this.normalizeExtendsFolder(data.extends);
      const explicit = this.cache.getByFolder(explicitFolder);
      if (explicit) return explicit;
    }

    const folder = manifestPath.replace(/\/manifest\.md$/, "");
    const parentFolder = folder.split("/").slice(0, -1).join("/");
    return parentFolder ? (this.cache.getByFolder(parentFolder) ?? null) : null;
  }

  private resolveMergedManifestData(
    manifest: Manifest,
    visiting: Set<string>
  ): ManifestData | null {
    if (visiting.has(manifest.path)) {
      console.warn(`[MetadataValidator] Circular inheritance detected at ${manifest.path}`);
      return null;
    }
    visiting.add(manifest.path);

    try {
      const parent = this.findParentManifest(manifest.path, manifest.data);
      if (!parent) return manifest.data;

      const parentMerged = this.resolveMergedManifestData(parent, visiting);
      if (!parentMerged) return null;

      return mergeSchemas(parentMerged, manifest.data);
    } finally {
      visiting.delete(manifest.path);
    }
  }

  private getInheritedFieldKeys(): string[] {
    if (!this.cache) return [];

    const ownKeys = Object.keys(this.data.fields ?? {});
    const parentManifest = this.findParentManifest(this.manifestPath, this.data);
    if (!parentManifest) return [];

    const mergedParent = this.resolveMergedManifestData(parentManifest, new Set());
    const allParentKeys = Object.keys(mergedParent?.fields ?? {});
    return allParentKeys.filter((k) => !ownKeys.includes(k));
  }

  private renderInheritanceNav(el: HTMLElement): void {
    if (!this.cache || !this.openOther) return;

    const parentManifest = this.findParentManifest(this.manifestPath, this.data);

    // Determine children (schemas whose resolved parent == this manifest)
    const children = this.cache.getAll().filter((m) => {
      if (m.path === this.manifestPath) return false;
      return this.findParentManifest(m.path, m.data)?.path === this.manifestPath;
    });

    if (!parentManifest && children.length === 0) return;

    const nav = el.createDiv("mv-editor-nav");
    const openFn = this.openOther;

    if (parentManifest) {
      const parentName =
        typeof parentManifest.data.name === "string"
          ? parentManifest.data.name
          : (parentManifest.folderPath.split("/").pop() ?? "parent");
      const btn = nav.createEl("button", {
        text: `\u2190 ${parentName}`,
        cls: "mv-nav-btn",
      });
      const parentPath = parentManifest.path;
      btn.addEventListener("click", () => {
        this.close();
        openFn(parentPath);
      });
    }

    for (const child of children) {
      const childName =
        typeof child.data.name === "string"
          ? child.data.name
          : (child.folderPath.split("/").pop() ?? "child");
      const btn = nav.createEl("button", {
        text: `${childName} \u2192`,
        cls: "mv-nav-btn",
      });
      const childPath = child.path;
      btn.addEventListener("click", () => {
        this.close();
        openFn(childPath);
      });
    }
  }

  // ── Main render ───────────────────────────────────────────────────────────

  private render(): void {
    const { contentEl } = this;
    contentEl.empty();

    this.renderInheritanceNav(contentEl);

    this.renderCollapsibleSection(contentEl, "Basic", (body) => this.renderBasic(body));
    this.renderCollapsibleSection(contentEl, "Target", (body) => this.renderTarget(body));
    this.renderCollapsibleSection(contentEl, "Fields", (body) => {
      const fieldsEl = body.createDiv("mv-fields-list");
      this.renderFields(fieldsEl);
      new Setting(body).addButton((btn) =>
        btn.setButtonText("Add field").onClick(() => {
          this.data.fields ??= {};
          let name = "new_field";
          let n = 2;
          while (this.data.fields[name]) name = `new_field_${n++}`;
          this.data.fields[name] = { type: "text" };
          this.renderFields(fieldsEl);
        })
      );
    });

    this.renderCollapsibleSection(contentEl, "Rules", (body) => this.renderRules(body));

    this.renderInheritedAndOrderSection(contentEl);

    const footer = new Setting(contentEl);
    footer
      .addButton((btn) =>
        btn
          .setButtonText("Save")
          .setCta()
          .onClick(() => void this.save())
      )
      .addButton((btn) => btn.setButtonText("Cancel").onClick(() => this.close()))
      .setDesc(`File: ${this.manifestPath}`);
  }

  // ── Collapsible section helper ────────────────────────────────────────────

  private renderCollapsibleSection(
    el: HTMLElement,
    title: string,
    renderFn: (body: HTMLElement) => void
  ): void {
    const wrapper = el.createDiv("mv-collapsible");
    const header = wrapper.createDiv("mv-collapsible-header");
    const chevron = header.createSpan({ cls: "mv-collapsible-chevron", text: "›" });
    header.createSpan({ text: title, cls: "mv-collapsible-title" });
    const body = wrapper.createDiv("mv-collapsible-body");
    body.addClass("mv-collapsible-body--collapsed");
    let rendered = false;
    header.addEventListener("click", () => {
      const wasCollapsed = body.hasClass("mv-collapsible-body--collapsed");
      if (wasCollapsed && !rendered) {
        renderFn(body);
        rendered = true;
      }
      body.toggleClass("mv-collapsible-body--collapsed", !wasCollapsed);
      chevron.textContent = wasCollapsed ? "⌄" : "›";
    });
  }

  // ── Sections ──────────────────────────────────────────────────────────────

  private renderBasic(el: HTMLElement): void {
    new Setting(el).setName("Name").addText((t) =>
      t.setValue(this.data.name ?? "").onChange((v) => {
        this.data.name = v || undefined;
      })
    );

    new Setting(el)
      .setName("Description")
      .setClass("mv-description-setting")
      .setDesc("What this note type represents.")
      .addTextArea((t) =>
        t.setValue(this.data.description ?? "").onChange((v) => {
          this.data.description = v.trim() || undefined;
        })
      );

    new Setting(el)
      .setName("Priority")
      .setDesc("Higher value wins when multiple schemas match.")
      .addText((t) => {
        t.inputEl.type = "number";
        t.inputEl.addClass("mv-input-number-sm");
        t.setValue(String(this.data.priority ?? 0)).onChange((v) => {
          this.data.priority = Number(v) || 0;
        });
      });

    // Auto-detected parent from folder nesting (computed before Extends setting so we can wire them)
    let bannerWrapper: HTMLElement | null = null;
    if (this.cache) {
      const folder = this.manifestPath.replace(/\/manifest\.md$/, "");
      const parentFolder = folder.split("/").slice(0, -1).join("/");
      const autoParent = this.cache.getByFolder(parentFolder);
      if (autoParent) {
        bannerWrapper = el.createDiv();
        bannerWrapper.toggleClass("mv-hidden", !!this.data.extends);
        new Setting(bannerWrapper)
          .setName("Auto-detected parent")
          .setDesc(
            `Inheriting from ${autoParent.path} (folder nesting). Set "Extends" above to override.`
          )
          .addExtraButton((btn) =>
            btn.setIcon("info").setTooltip("Parent detected from folder structure")
          );
      }
    }

    new Setting(el)
      .setName("Extends")
      .setDesc("Parent schema folder path (e.g. Schemas/base).")
      .addText((t) => {
        t.inputEl.setAttribute("placeholder", "Schemas/base");
        t.setValue(this.data.extends ?? "").onChange((v) => {
          this.data.extends = v || undefined;
          if (bannerWrapper) bannerWrapper.toggleClass("mv-hidden", !!v);
        });
      });
  }

  private renderTarget(el: HTMLElement): void {
    new Setting(el)
      .setName("Expression")
      .setDesc('Logical expression: "Folder/" and/or #tag, key=value; NOT/- excludes; (...) groups')
      .addText((t) => {
        t.inputEl.setAttribute("placeholder", '"sources/" and #book and -#archive');
        t.inputEl.addClass("mv-expression-input");
        t.setValue(this.data.target?.query ?? "").onChange((v) => {
          const trimmed = v.trim();
          this.data.target = { ...this.data.target, query: trimmed || undefined };
        });
      });

    // ── Enforce folder ────────────────────────────────────────
    const enforceVal = this.data.enforce_folder;
    let enforceToggleOn = !!enforceVal;
    let enforcePathInput: HTMLInputElement | null = null;

    const pathContainer = el.createDiv();
    if (!enforceToggleOn) pathContainer.addClass("mv-hidden");

    new Setting(pathContainer)
      .setName("Destination folder")
      .setDesc("Folder to move notes into. Leave empty to use target folder.")
      .addText((t) => {
        enforcePathInput = t.inputEl;
        t.inputEl.setAttribute("placeholder", "Sources/books");
        t.setValue(typeof enforceVal === "string" ? enforceVal : "");
        t.onChange((v) => {
          this.data.enforce_folder = v.trim() || true;
        });
      });

    new Setting(el)
      .setName("Enforce folder")
      .setDesc("Auto-move matching notes into the destination folder.")
      .addToggle((t) =>
        t.setValue(enforceToggleOn).onChange((v) => {
          enforceToggleOn = v;
          if (v) {
            pathContainer.removeClass("mv-hidden");
            this.data.enforce_folder = enforcePathInput?.value.trim() || true;
          } else {
            pathContainer.addClass("mv-hidden");
            this.data.enforce_folder = undefined;
          }
        })
      );

    // Move pathContainer after the toggle setting
    el.appendChild(pathContainer);
  }

  private renderFormatting(el: HTMLElement): void {
    new Setting(el)
      .setName("Property order")
      .setDesc("Comma-separated field names in the desired display order.")
      .addText((t) => {
        t.inputEl.setAttribute("placeholder", "Status, author, tags, rating");
        t.setValue((this.data.formatting?.property_order ?? []).join(", ")).onChange((v) => {
          const order = v
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean);
          this.data.formatting = { property_order: order.length ? order : undefined };
        });
      });
  }

  // ── Field order (drag-and-drop) ───────────────────────────────────────────

  // ── Inherited fields + order (unified) ──────────────────────────────────

  private renderInheritedAndOrderSection(el: HTMLElement): void {
    if (!this.cache) return;

    const ownKeys = Object.keys(this.data.fields ?? {});
    const inheritedRaw = this.getInheritedFieldKeys();
    if (inheritedRaw.length === 0 && ownKeys.length === 0) return;

    this.renderCollapsibleSection(el, "Inherited fields", (body) => {
      body.createEl("p", {
        text: "Drag to reorder. Click an inherited field to exclude it.",
        cls: "mv-inherited-desc",
      });

      const excluded = new Set<string>(this.data.exclude ?? []);

      // Build ordered list: saved order first, then any missing keys
      const allActive = [...inheritedRaw.filter((k) => !excluded.has(k)), ...ownKeys];
      const saved = this.data.formatting?.property_order ?? [];
      let ordered: string[] = [
        ...saved.filter((k) => allActive.includes(k)),
        ...allActive.filter((k) => !saved.includes(k)),
      ];

      const saveState = () => {
        this.data.exclude = excluded.size > 0 ? Array.from(excluded).sort() : undefined;
        this.data.formatting = { ...this.data.formatting, property_order: ordered };
      };

      const listEl = body.createDiv("mv-order-list");
      let dragSrc: number | null = null;

      const render = () => {
        listEl.empty();
        // Recompute excluded keys each render so newly excluded fields appear
        const currentExcluded = inheritedRaw.filter((k) => excluded.has(k));
        const displayKeys = [...ordered, ...currentExcluded];
        displayKeys.forEach((key, _idx) => {
          const isOwn = ownKeys.includes(key);
          const isExcluded = excluded.has(key);
          let cls = "mv-order-chip";
          if (isOwn) cls += " is-own";
          if (isExcluded) cls += " is-excluded";

          const chip = listEl.createDiv({
            cls,
            text: key,
            attr: isExcluded ? {} : { draggable: "true" },
          });

          // Inherited chip: click to toggle exclude
          if (!isOwn) {
            chip.addEventListener("click", () => {
              if (excluded.has(key)) {
                excluded.delete(key);
                ordered = [...ordered, key];
              } else {
                excluded.add(key);
                ordered = ordered.filter((k) => k !== key);
              }
              saveState();
              render();
            });
          }

          // Drag-and-drop (only for non-excluded chips)
          if (!isExcluded) {
            const activeIdx = ordered.indexOf(key);
            chip.addEventListener("dragstart", () => {
              dragSrc = activeIdx;
              chip.addClass("mv-dragging");
            });
            chip.addEventListener("dragend", () => chip.removeClass("mv-dragging"));
            chip.addEventListener("dragover", (e) => {
              e.preventDefault();
              chip.addClass("mv-drag-over");
            });
            chip.addEventListener("dragleave", () => chip.removeClass("mv-drag-over"));
            chip.addEventListener("drop", (e) => {
              e.preventDefault();
              chip.removeClass("mv-drag-over");
              if (dragSrc === null || dragSrc === activeIdx) return;
              const next = [...ordered];
              const [moved] = next.splice(dragSrc, 1);
              const dropIdx = ordered.indexOf(key);
              next.splice(dropIdx, 0, moved!);
              ordered = next;
              saveState();
              render();
            });
          }
        });
      };

      saveState();
      render();
    });
  }

  private renderFields(fieldsEl: HTMLElement): void {
    fieldsEl.empty();
    for (const [key, field] of Object.entries(this.data.fields ?? {})) {
      this.renderFieldCard(fieldsEl, key, field);
    }
  }

  private renderFieldCard(container: HTMLElement, key: string, field: ManifestField): void {
    const card = container.createDiv("mv-field-card");

    // ── Drag-and-drop ─────────────────────────────────────────
    card.setAttribute("draggable", "true");
    card.setAttribute("data-field-key", key);

    card.addEventListener("dragstart", (e) => {
      e.dataTransfer?.setData("text/plain", key);
      card.addClass("mv-dragging");
    });
    card.addEventListener("dragend", () => {
      card.removeClass("mv-dragging");
    });
    let enterCount = 0;
    card.addEventListener("dragenter", (e) => {
      e.preventDefault();
      enterCount++;
      card.addClass("mv-drag-over");
    });
    card.addEventListener("dragleave", () => {
      if (--enterCount === 0) card.removeClass("mv-drag-over");
    });
    card.addEventListener("dragover", (e) => {
      e.preventDefault(); // keep this for drop to work
    });
    card.addEventListener("drop", (e) => {
      e.preventDefault();
      card.removeClass("mv-drag-over");
      const fromKey = e.dataTransfer?.getData("text/plain");
      if (fromKey && fromKey !== key) {
        this.reorderFields(fromKey, key);
        this.renderFields(container);
      }
    });

    // ── Card header ───────────────────────────────────────────
    const header = card.createDiv("mv-field-card-header");

    const collapseToggle = header.createSpan({ cls: "mv-field-collapse-toggle" });
    setIcon(collapseToggle, "chevron-right");

    const keyInput = header.createEl("input", { type: "text", cls: "mv-field-key-input" });
    keyInput.value = key;
    keyInput.setAttribute("placeholder", "Field name");

    const typeSelect = header.createEl("select", { cls: "mv-field-type-select" });
    for (const t of FIELD_TYPES) {
      const opt = typeSelect.createEl("option", { value: t, text: t });
      if (field.type === t) opt.selected = true;
    }

    const removeBtn = header.createEl("button", { cls: "mv-field-remove-btn clickable-icon" });
    removeBtn.setAttribute("aria-label", "Remove field");
    removeBtn.textContent = "✕";

    // ── Card body (collapsed by default, lazy render) ─────────
    const body = card.createDiv("mv-field-card-body mv-hidden");
    let bodyRendered = false;

    const toggleBody = () => {
      const isHidden = body.hasClass("mv-hidden");
      if (isHidden && !bodyRendered) {
        // Always read live from data — avoids stale closure when type was changed
        // while the body was still collapsed.
        const currentField = (this.data.fields ?? {})[key] ?? field;
        this.renderFieldBody(body, key, currentField);
        bodyRendered = true;
      }
      body.toggleClass("mv-hidden", !isHidden);
      setIcon(collapseToggle, isHidden ? "chevron-down" : "chevron-right");
    };

    // Click header (not on inputs/selects/buttons) to expand/collapse
    header.addEventListener("click", (e) => {
      const t = e.target as HTMLElement;
      if (t.closest("input, select, button")) return;
      toggleBody();
    });

    // ── Event handlers ────────────────────────────────────────
    const renameField = () => {
      const newKey = keyInput.value.trim().replace(/\s+/g, "_");
      if (!newKey || newKey === key) {
        keyInput.value = key;
        return;
      }
      const fields = this.data.fields ?? {};
      if (fields[newKey]) {
        new Notice(`Field "${newKey}" already exists.`);
        keyInput.value = key;
        return;
      }
      fields[newKey] = fields[key] as ManifestField;
      delete fields[key];
      this.data.fields = fields;
      this.renderFields(container);
    };
    keyInput.addEventListener("blur", renameField);
    keyInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        keyInput.blur();
      }
    });

    typeSelect.addEventListener("change", () => {
      const fields = this.data.fields ?? {};
      const existing = fields[key];
      const updated: ManifestField = {
        type: typeSelect.value as FieldType,
        label: existing?.label,
        description: existing?.description,
        required: existing?.required,
      };
      fields[key] = updated;
      this.data.fields = fields;
      if (bodyRendered) {
        body.empty();
        bodyRendered = false;
        this.renderFieldBody(body, key, updated);
        bodyRendered = true;
      }
    });

    removeBtn.addEventListener("click", () => {
      delete (this.data.fields ?? {})[key];
      card.remove();
    });
  }

  private reorderFields(fromKey: string, toKey: string): void {
    const fields = this.data.fields ?? {};
    const keys = Object.keys(fields);
    const fromIdx = keys.indexOf(fromKey);
    const toIdx = keys.indexOf(toKey);
    if (fromIdx === -1 || toIdx === -1) return;
    keys.splice(fromIdx, 1);
    keys.splice(toIdx, 0, fromKey);
    const reordered: Record<string, (typeof fields)[string]> = {};
    for (const k of keys) reordered[k] = fields[k]!;
    this.data.fields = reordered;
    this.data.formatting = { ...this.data.formatting, property_order: keys };
  }

  private renderFieldBody(body: HTMLElement, key: string, field: ManifestField): void {
    const update = (patch: Partial<ManifestField>) => {
      const fields = this.data.fields ?? {};
      fields[key] = { ...fields[key], ...patch } as ManifestField;
    };

    // ── Common settings ───────────────────────────────────────
    new Setting(body)
      .setName("Label")
      .setDesc("Human-readable display name (optional).")
      .addText((t) =>
        t.setValue(field.label ?? "").onChange((v) => update({ label: v || undefined }))
      );

    new Setting(body)
      .setName("Description")
      .setClass("mv-description-setting")
      .setDesc("What this property means and when to use it.")
      .addTextArea((t) =>
        t
          .setValue(field.description ?? "")
          .onChange((v) => update({ description: v.trim() || undefined }))
      );

    new Setting(body)
      .setName("Required")
      .addToggle((t) =>
        t.setValue(field.required ?? false).onChange((v) => update({ required: v || undefined }))
      );

    new Setting(body)
      .setName("Hidden")
      .setDesc("Exclude from the edit-properties modal")
      .addToggle((t) =>
        t.setValue(field.hidden ?? false).onChange((v) => update({ hidden: v || undefined }))
      );

    if (field.type === "multiselect" || field.type === "list" || field.type === "multilink") {
      new Setting(body)
        .setName("Sort order")
        .setDesc("Auto-sort values on save.")
        .addDropdown((d) =>
          d
            .addOption("", "None")
            .addOption("alphabetical", "A → z")
            .addOption("alphabetical-desc", "Z → a")
            .setValue(field.sort ?? "")
            .onChange((v) =>
              update({
                sort: v === "alphabetical" || v === "alphabetical-desc" ? v : undefined,
              })
            )
        );
    }

    // ── Type-specific ─────────────────────────────────────────
    switch (field.type) {
      case "number":
        this.renderNumberFields(body, field, update);
        break;
      case "link":
      case "multilink":
        this.renderSourceFields(body, field, update);
        break;
      case "select":
      case "multiselect":
        this.renderOptionsFields(body, key, field, update);
        break;
      case "text":
        this.renderTextFields(body, field, update);
        break;
      case "date":
        this.renderDateFields(body, field, update);
        break;
      default:
        this.renderDefaultField(body, field, update);
    }
  }

  // ── Per-type sub-renderers ────────────────────────────────────────────────

  private renderNumberFields(
    body: HTMLElement,
    field: ManifestField,
    update: (p: Partial<ManifestField>) => void
  ): void {
    new Setting(body).setName("Range").setHeading();

    new Setting(body).setName("Min").addText((t) => {
      t.inputEl.type = "number";
      t.inputEl.addClass("mv-input-number-md");
      t.setValue(field.min !== undefined ? String(field.min) : "").onChange((v) =>
        update({ min: v !== "" ? Number(v) : undefined })
      );
    });

    new Setting(body).setName("Max").addText((t) => {
      t.inputEl.type = "number";
      t.inputEl.addClass("mv-input-number-md");
      t.setValue(field.max !== undefined ? String(field.max) : "").onChange((v) =>
        update({ max: v !== "" ? Number(v) : undefined })
      );
    });

    this.renderDefaultField(body, field, update);
  }

  private renderSourceFields(
    body: HTMLElement,
    field: ManifestField,
    update: (p: Partial<ManifestField>) => void
  ): void {
    new Setting(body).setName("Source").setHeading();

    new Setting(body)
      .setName("Expression")
      .setDesc(
        'Filter notes by expression: "Folder/" and/or #tag, key=value; NOT/- excludes; (...) groups'
      )
      .addText((t) => {
        t.inputEl.setAttribute("placeholder", '"people/" and #person and -#archived');
        t.inputEl.addClass("mv-expression-input");
        t.setValue(field.source?.query ?? "").onChange((v) => {
          update({ source: { ...field.source, query: v.trim() || undefined } });
        });
      });

    new Setting(body)
      .setName("JavaScript code")
      .setDesc("Return [{value, label, description}]. Overrides the expression if set.")
      .addTextArea((t) => {
        t.inputEl.addClass("mv-js-textarea");
        t.inputEl.setAttribute("placeholder", "Return app.vault.getMarkdownFiles()...");
        t.inputEl.rows = 4;
        t.setValue(field.source?.js ?? "").onChange((v) => {
          update({ source: { ...field.source, js: v.trim() || undefined } });
        });
      });

    new Setting(body)
      .setName("Validate existence")
      .setDesc("Show an error if the linked note does not exist.")
      .addToggle((t) =>
        t.setValue(field.validate_exists ?? true).onChange((v) => update({ validate_exists: v }))
      );
  }

  private renderOptionsFields(
    body: HTMLElement,
    fieldName: string,
    field: ManifestField,
    update: (p: Partial<ManifestField>) => void
  ): void {
    new Setting(body).setName("Options").setHeading();

    // Determine initial mode: dynamic if options is a source object
    const isDynamic =
      field.options !== undefined &&
      !Array.isArray(field.options) &&
      (field.options as { source?: unknown }).source !== undefined;
    const dynamicSource = isDynamic
      ? ((field.options as { source: { query?: string; js?: string } }).source ?? {})
      : {};

    // Mode toggle
    const modeContainer = body.createDiv("mv-options-mode");
    const staticBtn = modeContainer.createEl("button", {
      text: "Static list",
      cls: "mv-options-mode-btn" + (!isDynamic ? " is-active" : ""),
    });
    const dynamicBtn = modeContainer.createEl("button", {
      text: "Dynamic (expression / JavaScript)",
      cls: "mv-options-mode-btn" + (isDynamic ? " is-active" : ""),
    });

    const staticPanel = body.createDiv();
    const dynamicPanel = body.createDiv();
    if (isDynamic) staticPanel.addClass("mv-hidden");
    else dynamicPanel.addClass("mv-hidden");

    staticBtn.addEventListener("click", () => {
      staticPanel.removeClass("mv-hidden");
      dynamicPanel.addClass("mv-hidden");
      staticBtn.addClass("is-active");
      dynamicBtn.removeClass("is-active");
    });
    dynamicBtn.addEventListener("click", () => {
      dynamicPanel.removeClass("mv-hidden");
      staticPanel.addClass("mv-hidden");
      dynamicBtn.addClass("is-active");
      staticBtn.removeClass("is-active");
    });

    // ── Dynamic panel ─────────────────────────────────────────
    new Setting(dynamicPanel)
      .setName("Expression")
      .setDesc(
        'Filter by expression: "Folder/" and/or #tag, key=value; NOT/- excludes; (...) groups'
      )
      .addText((t) => {
        t.inputEl.addClass("mv-expression-input");
        t.inputEl.setAttribute("placeholder", '"sources/" and (#book or #article) and -#archive');
        t.setValue(dynamicSource.query ?? "").onChange((v) => {
          update({
            options: {
              source: {
                ...(field.options && !Array.isArray(field.options) ? field.options.source : {}),
                query: v.trim() || undefined,
              },
            },
          });
        });
      });

    new Setting(dynamicPanel)
      .setName("JavaScript code")
      .setDesc("Return [{value, label, description}]. Overrides the expression.")
      .addTextArea((t) => {
        t.inputEl.addClass("mv-js-textarea");
        t.inputEl.setAttribute("placeholder", "Return app.vault.getMarkdownFiles()...");
        t.inputEl.rows = 4;
        t.setValue(dynamicSource.js ?? "").onChange((v) => {
          update({
            options: {
              source: {
                ...(field.options && !Array.isArray(field.options) ? field.options.source : {}),
                js: v.trim() || undefined,
              },
            },
          });
        });
      });

    // ── Static panel ──────────────────────────────────────────
    const options: FieldOption[] = Array.isArray(field.options)
      ? (JSON.parse(JSON.stringify(field.options)) as FieldOption[])
      : [];

    const listEl = staticPanel.createDiv("mv-options-list");
    const save = () => update({ options: options.length ? [...options] : undefined });

    const renderList = () => {
      listEl.empty();
      options.forEach((opt, idx) => {
        const row = listEl.createDiv("mv-option-row");
        row.setAttribute("draggable", "true");
        row.setAttribute("data-option-index", String(idx));

        row.addEventListener("dragstart", (e) => {
          e.stopPropagation(); // prevent field-card dragstart from overwriting dataTransfer
          e.dataTransfer?.setData("text/plain", String(idx));
          row.addClass("mv-dragging");
        });
        row.addEventListener("dragend", () => {
          row.removeClass("mv-dragging");
        });
        let rowEnterCount = 0;
        row.addEventListener("dragenter", (e) => {
          e.preventDefault();
          e.stopPropagation();
          rowEnterCount++;
          row.addClass("mv-drag-over");
        });
        row.addEventListener("dragleave", (e) => {
          e.stopPropagation();
          if (--rowEnterCount === 0) row.removeClass("mv-drag-over");
        });
        row.addEventListener("dragover", (e) => {
          e.preventDefault();
          e.stopPropagation();
        });
        row.addEventListener("drop", (e) => {
          e.preventDefault();
          e.stopPropagation(); // prevent card-level drop from re-rendering fields
          row.removeClass("mv-drag-over");
          const fromIdxStr = e.dataTransfer?.getData("text/plain");
          if (fromIdxStr === undefined || fromIdxStr === String(idx)) return;
          const fromIdx = parseInt(fromIdxStr, 10);
          if (isNaN(fromIdx)) return;
          this.reorderOptions(fieldName, fromIdx, idx);
          // Sync local options array from data
          const updated = this.data.fields?.[fieldName]?.options;
          if (Array.isArray(updated)) {
            options.length = 0;
            options.push(...updated);
          }
          save();
          renderList();
        });

        const valInput = row.createEl("input", {
          type: "text",
          cls: "mv-option-input mv-option-value",
        });
        valInput.value = opt.value;
        valInput.setAttribute("placeholder", "Value");

        row.createSpan({ text: "→", cls: "mv-option-arrow" });

        const labelInput = row.createEl("input", {
          type: "text",
          cls: "mv-option-input mv-option-label",
        });
        labelInput.value = opt.label ?? "";
        labelInput.setAttribute("placeholder", "Label (optional)");

        const delBtn = row.createEl("button", { text: "✕", cls: "mv-option-del clickable-icon" });

        const descriptionInput = row.createEl("textarea", {
          cls: "mv-option-description",
          attr: {
            placeholder: "Description (optional)",
            rows: "2",
          },
        });
        labelBy(
          descriptionInput,
          row.createSpan({ text: "Option description", attr: { hidden: "" } })
        );
        descriptionInput.value = opt.description ?? "";

        const commit = () => {
          options[idx] = {
            ...options[idx],
            value: valInput.value.trim(),
            label: labelInput.value.trim() || undefined,
            description: descriptionInput.value.trim() || undefined,
          };
          save();
        };
        valInput.addEventListener("change", commit);
        labelInput.addEventListener("change", commit);
        descriptionInput.addEventListener("change", commit);
        delBtn.addEventListener("click", () => {
          options.splice(idx, 1);
          save();
          renderList();
        });
      });
    };
    renderList();

    new Setting(staticPanel).addButton((btn) =>
      btn.setButtonText("Add option").onClick(() => {
        options.push({ value: "" });
        save();
        renderList();
      })
    );

    new Setting(body)
      .setName("Strict")
      .setDesc(
        "On: all values must be from the options list. Off: only options-list values are managed — extra values are left untouched."
      )
      .addToggle((t) =>
        t
          .setValue(field.strict !== false)
          .onChange((v) => update({ strict: v ? undefined : false }))
      );

    this.renderDefaultField(body, field, update);
  }

  private reorderOptions(fieldName: string, fromIdx: number, toIdx: number): void {
    const field = this.data.fields?.[fieldName];
    if (!field || !Array.isArray(field.options)) return;
    const opts = [...field.options];
    const [moved] = opts.splice(fromIdx, 1);
    if (moved) opts.splice(toIdx, 0, moved);
    field.options = opts;
  }

  private renderDateFields(
    body: HTMLElement,
    field: ManifestField,
    update: (p: Partial<ManifestField>) => void
  ): void {
    new Setting(body)
      .setName("Format")
      .setDesc("Expected date format, e.g. yyyy-MM-dd or dd/mm/yyyy")
      .addText((t) => {
        t.inputEl.setAttribute("placeholder", "yyyy-MM-dd");
        t.setValue(field.format ?? "").onChange((v) => update({ format: v || undefined }));
      });

    this.renderDefaultField(body, field, update);
  }

  private renderTextFields(
    body: HTMLElement,
    field: ManifestField,
    update: (p: Partial<ManifestField>) => void
  ): void {
    new Setting(body)
      .setName("Fixed value")
      .setDesc("Always overwrite with this value on save.")
      .addText((t) =>
        t.setValue(toStr(field.fixed)).onChange((v) => update({ fixed: v || undefined }))
      );

    this.renderDefaultField(body, field, update);
  }

  private renderDefaultField(
    body: HTMLElement,
    field: ManifestField,
    update: (p: Partial<ManifestField>) => void
  ): void {
    new Setting(body)
      .setName("Default value")
      .setDesc("Inserted automatically when the field is missing.")
      .addText((t) =>
        t.setValue(toStr(field.default)).onChange((v) => update({ default: v || undefined }))
      );
  }

  // ── Rules ─────────────────────────────────────────────────────────────────

  private renderRules(el: HTMLElement): void {
    el.createEl("p", {
      text: "YAML list of rules: when (query, selection, and/or/not or js) and then (set, add, remove, js). Rules inherit from parent manifests and rules.md files. See README → Rules.",
      cls: "setting-item-description",
    });
    const errorEl = el.createDiv("mv-rules-error");
    const area = el.createEl("textarea", { cls: "mv-rules-yaml" });
    area.rows = 14;
    area.spellcheck = false;
    area.value = this.data.rules?.length ? stringifyYaml(this.data.rules) : "";
    area.addEventListener("input", () => {
      const error = this.applyRulesYaml(area.value);
      errorEl.setText(error ?? "");
    });
  }

  /** Parse the textarea into `data.rules`. Returns an error message when the YAML is not a list. */
  private applyRulesYaml(text: string): string | null {
    const trimmed = text.trim();
    if (!trimmed) {
      this.data.rules = undefined;
      return null;
    }
    try {
      const parsed: unknown = parseYaml(trimmed);
      if (!Array.isArray(parsed)) return "Rules must be a YAML list.";
      this.data.rules = parsed as ManifestRule[];
      return null;
    } catch (e) {
      return `Invalid YAML: ${e instanceof Error ? e.message : String(e)}`;
    }
  }

  // ── Save ──────────────────────────────────────────────────────────────────

  private async save(): Promise<void> {
    const yaml = stringifyYaml(this.buildCleanData());
    const file = this.app.vault.getAbstractFileByPath(this.manifestPath);
    let body = "";
    if (file instanceof TFile) {
      const raw = await this.app.vault.read(file);
      const afterFrontmatter = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
      body = afterFrontmatter.trim();
    }
    const content = `---\n${yaml}---\n${body ? `\n${body}\n` : ""}`;

    if (file instanceof TFile) {
      await this.app.vault.modify(file, content);
    } else {
      await this.app.vault.create(this.manifestPath, content);
    }

    new Notice(`Schema saved: ${this.data.name ?? this.manifestPath}`);
    await this.onSaved();
    this.close();
  }

  private buildCleanData(): Record<string, unknown> {
    const d = this.data;
    const out: Record<string, unknown> = {};

    if (d.name) out.name = d.name;
    if (d.description) out.description = d.description;
    if (d.priority) out.priority = d.priority;
    if (d.extends) out.extends = d.extends;
    if (d.exclude?.length) out.exclude = d.exclude;
    if (d.enforce_folder) out.enforce_folder = d.enforce_folder;

    const target: ManifestTarget = {};
    if (d.target?.query) target.query = d.target.query;
    if (d.target?.property) target.property = d.target.property;
    if (Object.keys(target).length) out.target = target;

    const fields: Record<string, unknown> = {};
    for (const [k, f] of Object.entries(d.fields ?? {})) {
      if (!k.trim()) continue;
      const fOut: Record<string, unknown> = { type: f.type };
      if (f.label) fOut.label = f.label;
      if (f.description) fOut.description = f.description;
      if (f.required) fOut.required = f.required;
      if (f.hidden) fOut.hidden = f.hidden;
      if (f.default !== undefined && f.default !== "") fOut.default = f.default;
      if (f.fixed !== undefined && f.fixed !== "") fOut.fixed = f.fixed;
      if (f.min !== undefined) fOut.min = f.min;
      if (f.max !== undefined) fOut.max = f.max;
      if (f.format) fOut.format = f.format;
      if (f.sort) fOut.sort = f.sort;
      if (f.validate_exists !== undefined) fOut.validate_exists = f.validate_exists;
      if (Array.isArray(f.options) && f.options.length) {
        fOut.options = f.options;
      } else if (f.options !== undefined && !Array.isArray(f.options)) {
        const dynOpts = f.options as { source?: { query?: string; js?: string } };
        if (dynOpts.source) {
          const src: Record<string, unknown> = {};
          if (dynOpts.source.query) src.query = dynOpts.source.query;
          if (dynOpts.source.js) src.js = dynOpts.source.js;
          if (Object.keys(src).length) fOut.options = { source: src };
        }
      }
      if (f.source) {
        const src: Record<string, unknown> = {};
        if (f.source.query) src.query = f.source.query;
        if (f.source.folder) src.folder = f.source.folder;
        if (f.source.tag) src.tag = f.source.tag;
        if (f.source.js) src.js = f.source.js;
        if (Object.keys(src).length) fOut.source = src;
      }
      if (f.validate?.js) fOut.validate = { js: f.validate.js };
      if (f.strict === false) fOut.strict = false;
      fields[k] = fOut;
    }
    if (Object.keys(fields).length) out.fields = fields;

    if (d.rules?.length) out.rules = d.rules;

    if (d.formatting?.property_order?.length) {
      out.formatting = { property_order: d.formatting.property_order };
    }

    return out;
  }
}
