import {
  type CachedMetadata,
  Menu,
  Notice,
  Plugin,
  TAbstractFile,
  TFile,
  WorkspaceLeaf,
} from "obsidian";
import { ManifestCache } from "./manifest/cache";
import { SchemaResolver } from "./schema/resolver";
import { DEFAULT_SETTINGS, MetadataValidatorSettingTab, type PluginSettings } from "./settings";
import type { ResolvedSchema, ValidationResult } from "./types";
import type { BasesDecorator as BasesDecoratorType } from "./ui/bases-decorator";
import type { BasesValidator as BasesValidatorType } from "./ui/bases-validator";
import { ContextMenuModal } from "./ui/context-menu-modal";
import { CssInjector } from "./ui/css-injector";
import { DisplayValidation } from "./ui/display-validation";
import { PropertyDecorator } from "./ui/decorator";
import { ExplorerBadges } from "./ui/explorer-badges";
import { registerKeyboardPropertiesCommand } from "./commands/keyboard-properties";
import { ProgressNotice } from "./ui/progress-notice";

import {
  SIDEBAR_PANEL_TYPE,
  SidebarPanel,
  type VaultIssueNote,
  type VaultScanProgress,
  type VaultScanReport,
} from "./ui/sidebar-panel";
import { applyVaultAutoFixes } from "./validation/batch-auto-fix";
import { ChangeScheduler } from "./validation/change-scheduler";
import { ValidationEngine } from "./validation/engine";
import { sanitizeFrontmatter } from "./validation/frontmatter";
import { appendLegacyEnforceFolderWarning, validateNote } from "./validation/validate-note";
import { WriteBudget } from "./validation/write-budget";
import { SelfWrites } from "./validation/self-writes";
import { bumpSourceRevision } from "./schema/source-resolver";
import { linksThrough } from "./rules/dependencies";

export default class MetadataValidatorPlugin extends Plugin {
  settings: PluginSettings = { ...DEFAULT_SETTINGS };

  cache!: ManifestCache;
  resolver!: SchemaResolver;
  private engine!: ValidationEngine;
  private display!: DisplayValidation;
  cssInjector!: CssInjector;
  decorator!: PropertyDecorator;
  badges!: ExplorerBadges;
  private settingTab!: MetadataValidatorSettingTab;
  /** File resolved from a wikilink right-click — consumed once by editor-menu */
  private _contextMenuLinkTarget: TFile | null = null;
  /** True when the right-click came from an internal-link inside an embedded Bases view */
  private _contextMenuFromBases = false;
  private basesValidator: BasesValidatorType | null = null;
  /** Coalesces file-change bursts so each note is validated once after it settles */
  private changeScheduler!: ChangeScheduler;
  /** Same coalescing for notes queued because a neighbour changed type; not tied to "validate on save" */
  private backlinkScheduler!: ChangeScheduler;
  /** Manifest each note resolved to at its last validation — a change means the note changed type */
  private readonly lastManifestByPath = new Map<string, string>();
  /** Caps rule-triggered writes per note so conflicting rules cannot ping-pong forever */
  private readonly writeBudget = new WriteBudget();
  /** Notes we just wrote: their "changed" event is an echo, not a user edit */
  private readonly selfWrites = new SelfWrites();
  /** Frontmatter hash at the last validation, so a body-only edit is not validated again */
  private readonly lastValidatedHash = new Map<string, string>();
  private readonly observed = new WeakMap<TFile, { path: string; hash: string; tags: string }>();
  private readonly edited = new WeakSet<TFile>();
  private validations = new WeakMap<TFile, symbol>();
  private schemaRevision = 0;
  private reloadId = 0;
  /** While the vault auto-fix runs, per-file change events are ignored (it redraws at the end) */
  private batchRunning = false;
  private lastUiYield = 0;
  /** Invalidates startup continuations when this plugin is unloaded or loaded again. */
  private loadGeneration = 0;
  private initialized = false;
  private waitingForCache: TFile | null = null;

  async onload(): Promise<void> {
    const generation = ++this.loadGeneration;
    // Obsidian needs the view type while restoring the previous workspace.
    this.registerView(
      SIDEBAR_PANEL_TYPE,
      (leaf) =>
        new SidebarPanel(
          leaf,
          (panel) => void this.populatePanel(panel),
          async (onProgress) => {
            const report = await this.scanVaultForSidebar(onProgress);
            this.getSidebarPanel()?.showVaultScan(report);
          },
          () => this.applyAutoFixesAcrossVault(),
          this.initialized
        )
    );

    // A hot reload may already have a workspace. During startup let Obsidian
    // finish loading before reading settings, walking schemas or touching the DOM.
    if (this.app.workspace.layoutReady) return this.initialize(generation);
    this.app.workspace.onLayoutReady(() =>
      this.initialize(generation).catch((error: unknown) => {
        if (generation !== this.loadGeneration) return;
        console.error("[MetadataValidator] Could not initialize", error);
        new Notice("Metadata validation could not start. Check the developer console.");
      })
    );
  }

  private async initialize(generation: number): Promise<void> {
    if (generation !== this.loadGeneration) return;
    await this.loadSettings();
    if (generation !== this.loadGeneration) return;

    this.cache = new ManifestCache(this.app, this.settings.schemasRoot);
    await this.cache.load();
    if (generation !== this.loadGeneration) return;
    this.resolver = new SchemaResolver(this.cache);
    this.resolver.rebuild();
    this.engine = new ValidationEngine(this.app, this.settings);
    this.cssInjector = new CssInjector(this.settings);
    this.display = new DisplayValidation(this.app, this.resolver, this.engine);
    this.decorator = new PropertyDecorator(
      this.app,
      this.display,
      this.settings,
      (file, schema, results) => {
        if (schema)
          appendLegacyEnforceFolderWarning(results, schema.enforce_folder, schema.manifestPath);
        this.publishResults(file, schema, results);
      }
    );
    this.badges = new ExplorerBadges();
    this.changeScheduler = new ChangeScheduler(
      (file) => {
        // The setting may have been turned off, or the note deleted, while pending
        if (this.batchRunning || !this.settings.enableOnSave) return;
        if (this.app.vault.getFileByPath(file.path) !== file) return;
        // A body-only edit leaves the frontmatter as it was last validated: nothing to do
        if (this.lastValidatedHash.get(file.path) === this.frontmatterHash(file)) return;
        this.validateAndUpdate(file).catch((error: unknown) => {
          console.error(`[MetadataValidator] Failed to validate "${file.path}"`, error);
        });
      },
      () => this.settings.onSaveDelaySeconds * 1000
    );
    this.register(() => this.changeScheduler.dispose());
    this.backlinkScheduler = new ChangeScheduler(
      (file) => {
        if (this.batchRunning || !this.settings.revalidateBacklinks) return;
        if (this.app.vault.getFileByPath(file.path) !== file) return;
        this.validateAndUpdate(file).catch((error: unknown) => {
          console.error(`[MetadataValidator] Failed to revalidate "${file.path}"`, error);
        });
      },
      () => this.settings.onSaveDelaySeconds * 1000
    );
    this.register(() => this.backlinkScheduler.dispose());

    // Apply CSS overrides immediately (no vault needed)
    this.cssInjector.update();

    // Register settings tab
    this.settingTab = new MetadataValidatorSettingTab(this.app, this);
    this.addSettingTab(this.settingTab);

    // Register commands
    this.addCommand({
      id: "validate-current-note",
      name: "Validate current note",
      callback: async () => {
        const file = this.app.workspace.getActiveFile();
        if (!file || !this.isNote(file)) return;
        if (!this.app.metadataCache.getFileCache(file)) {
          new Notice("Obsidian is still indexing this note. Try again shortly.");
          return;
        }
        await this.validateAndUpdate(file);
      },
    });

    this.addCommand({
      id: "open-sidebar-panel",
      name: "Open validation panel",
      callback: () => void this.activateSidebarPanel(),
    });

    this.addCommand({
      id: "auto-fix-vault",
      name: "Auto-fix all notes in vault",
      callback: () =>
        void this.applyAutoFixesAcrossVault().catch((error: unknown) => {
          console.error("[MetadataValidator] Vault auto-fix failed", error);
          new Notice("Auto-fix failed. Check the developer console for details.");
        }),
    });

    this.addCommand({
      id: "edit-schema-for-note",
      name: "Edit schema for current note",
      callback: () => {
        const file = this.app.workspace.getActiveFile();
        if (!file || !this.isNote(file)) return;
        const fm = (this.app.metadataCache.getFileCache(file)?.frontmatter ?? {}) as Record<
          string,
          unknown
        >;
        const schema = this.resolver.resolveForNote(file, fm);
        if (!schema) {
          new Notice("No schema matches this note.");
          return;
        }
        void this.openSchemaEditor(schema.manifestPath);
      },
    });

    this.addCommand({
      id: "create-schema",
      name: "Create new schema",
      callback: () => void this.openSchemaEditor(null),
    });

    this.addCommand({
      id: "edit-properties",
      name: "Edit properties",
      callback: () => this.openPropertiesForActiveFile(),
    });
    registerKeyboardPropertiesCommand(this, this.resolver, () => this.settings.enableJsExecution);

    await this.attachWorkspace(generation);
  }

  private async attachWorkspace(generation: number): Promise<void> {
    this.initialized = true;
    for (const leaf of this.app.workspace.getLeavesOfType(SIDEBAR_PANEL_TYPE)) {
      if (leaf.view instanceof SidebarPanel) leaf.view.markReady();
    }

    // Start DOM decoration
    this.decorator.attach();

    this.registerEvent(
      this.app.vault.on("modify", (file) => {
        if (!(file instanceof TFile)) return;
        if (this.isSchemaFile(file)) void this.refreshSchema(file);
        else if (this.isNote(file)) this.edited.add(file);
      })
    );

    this.registerEvent(
      this.app.metadataCache.on("changed", (file, _data, cache) => {
        if (!this.isNote(file)) return;
        // The metadata cache also emits "changed" while indexing existing files.
        // Only a vault edit or a previously observed note can be an actual save.
        const saved = this.edited.delete(file) || this.observed.has(file);
        const opening = this.waitingForCache === file;
        if (
          !saved &&
          !opening &&
          !this.display.has(file.path) &&
          this.app.workspace.getActiveFile() !== file
        ) {
          // A newly indexed target can affect visible links. Avoid retaining a
          // copy of every other note's frontmatter for the life of the vault.
          bumpSourceRevision();
          this.refreshLinkTargets(file.path);
          return;
        }
        const hash = JSON.stringify(sanitizeFrontmatter(cache.frontmatter));
        const ownWrite = this.selfWrites.consume(file, hash);
        const changed = this.recordMetadata(file, cache, hash);
        if (opening) this.waitingForCache = null;
        if (!changed && !ownWrite && !opening) {
          // Custom scripts can use the note body even when Properties did not change.
          if (this.settings.enableJsExecution) {
            bumpSourceRevision();
            this.refreshLinkTargets(file.path, true);
          }
          return;
        }
        this.display.invalidate(file.path, opening ? undefined : hash);
        if (this.batchRunning) return;

        bumpSourceRevision();
        this.refreshLinkTargets(file.path);
        this.basesValidator?.scheduleFile(file.path);
        if (opening && this.app.workspace.getActiveFile() === file) {
          void this.openNote(file);
          return;
        }
        if (ownWrite) this.lastValidatedHash.set(file.path, hash);
        else if (
          saved &&
          this.settings.enableOnSave &&
          this.lastValidatedHash.get(file.path) !== hash
        ) {
          this.changeScheduler.schedule(file);
        }
        // Native Properties can update the value without replacing its DOM node.
        if (this.app.workspace.getActiveFile() === file && !this.decorator.matches(file, hash)) {
          this.decorator.schedule();
        }
      })
    );

    this.registerEvent(
      this.app.vault.on("delete", (file) => {
        bumpSourceRevision();
        this.refreshLinkTargets(file.path);
        this.forgetPath(file.path);
        if (file instanceof TFile) {
          this.validations.delete(file);
          if (this.isSchemaFile(file)) {
            this.cache.delete(file.path);
            this.schemasChanged();
          }
        }
      })
    );

    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        bumpSourceRevision();
        this.refreshLinkTargets(oldPath);
        this.refreshLinkTargets(file.path);
        this.forgetPath(oldPath);
        if (!(file instanceof TFile)) return;
        const wasSchema = this.cache.isSchemaPath(oldPath);
        if (wasSchema) this.cache.delete(oldPath);
        if (this.isSchemaFile(file)) void this.refreshSchema(file);
        else if (wasSchema) this.schemasChanged();
        else if (this.app.workspace.getActiveFile() === file) this.decorator.decorateNow();
      })
    );

    this.registerEvent(
      this.app.vault.on("create", (file) => {
        bumpSourceRevision();
        this.refreshLinkTargets(file.path);
        if (!(file instanceof TFile)) return;
        if (this.isSchemaFile(file)) void this.refreshSchema(file);
        else if (this.isNote(file)) this.edited.add(file);
      })
    );

    this.registerEvent(
      this.app.workspace.on("file-open", async (file: TFile | null) => {
        if (!file || file.extension !== "md") {
          this.waitingForCache = null;
          this.decorator.decorateNow();
          this.getSidebarPanel()?.update("", [], false);
          return;
        }
        await this.openNote(file);
      })
    );

    this.registerEvent(
      this.app.workspace.on("active-leaf-change", () => {
        // Also trigger when switching panes/tabs without a full file-open
        this.decorator.schedule();
        this.basesValidator?.decorateNow();
      })
    );

    // Context menu
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu: Menu, file: TAbstractFile, source: string) => {
        // editor-menu fires alongside file-menu in editor context — skip to avoid duplicates.
        // In non-editor views (Bases, file explorer), editor-menu never fires, so we must not skip.
        // Exception: links inside embedded Bases views (![[*.base]]) set _contextMenuFromBases — we
        // must handle them here because editor-menu either doesn't fire or targets the wrong file.
        if (source === "editor") return;
        const fromBases = this._contextMenuFromBases;
        this._contextMenuFromBases = false;
        if (source === "link-context-menu" && this.app.workspace.activeEditor != null && !fromBases)
          return;

        // On manifest.md files — offer schema editor
        if (file instanceof TFile && file.basename === "manifest" && file.extension === "md") {
          menu.addItem((item) =>
            item
              .setTitle("Edit schema")
              .setIcon("settings-2")
              .onClick(() => void this.openSchemaEditor(file.path))
          );
          return;
        }

        if (!(file instanceof TFile) || file.extension !== "md") return;

        menu.addItem((item) =>
          item
            .setTitle("Edit properties")
            .setIcon("pencil")
            .onClick(() => {
              const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
              const schema = this.resolver.resolveForNote(file, fm ?? {});
              if (!schema) {
                new Notice("No schema matches this note.");
                return;
              }
              const getFields = (p: string) => this.cache.getByPath(p)?.data.fields;
              new ContextMenuModal(
                this.app,
                file,
                schema,
                getFields,
                (p) => void this.openSchemaEditor(p),
                this.settings.enableJsExecution,
                this
              ).open();
            })
        );

        // "Edit schema" only when there's a schema to edit
        const fmForSchema = this.app.metadataCache.getFileCache(file)?.frontmatter;
        const schemaForMenu = this.resolver.resolveForNote(file, fmForSchema ?? {});
        if (schemaForMenu) {
          menu.addItem((item) =>
            item
              .setTitle("Edit schema")
              .setIcon("settings-2")
              .onClick(() => void this.openSchemaEditor(schemaForMenu.manifestPath))
          );
        }
      })
    );

    // Capture right-clicked wikilink target *before* editor-menu fires
    this.registerDomEvent(
      activeDocument,
      "contextmenu",
      (e: MouseEvent) => {
        this._contextMenuLinkTarget = null;
        this._contextMenuFromBases = false;
        const el = e.target as HTMLElement | null;

        // Internal links rendered inside embedded Bases views (![[*.base]])
        const basesLinkEl = el?.closest<HTMLElement>(
          ".internal-link[data-link-path], .internal-link[data-href]"
        );
        if (basesLinkEl?.closest(".bases-view")) {
          const href =
            basesLinkEl.getAttribute("data-link-path") ?? basesLinkEl.getAttribute("data-href");
          if (href) {
            const basesFile = this.app.vault.getAbstractFileByPath(href);
            if (basesFile instanceof TFile) {
              this._contextMenuLinkTarget = basesFile;
              this._contextMenuFromBases = true;
            }
          }
          return;
        }

        // CodeMirror wraps wikilink parts in .cm-hmd-internal-link spans
        const linkSpan = el?.closest<HTMLElement>(".cm-hmd-internal-link");
        if (!linkSpan) return;

        const activeFile = this.app.workspace.getActiveFile();
        if (!activeFile) return;

        // Collect all sibling spans of the same link group to build the full link text
        const parent = linkSpan.parentElement;
        if (!parent) return;
        const spans = Array.from(parent.querySelectorAll<HTMLElement>(".cm-hmd-internal-link"));
        const linkText = (
          spans
            .map((s) => s.textContent ?? "")
            .join("")
            .split("|")[0] ?? ""
        ).trim();
        if (!linkText) return;

        const resolved = this.app.metadataCache.getFirstLinkpathDest(linkText, activeFile.path);
        if (resolved instanceof TFile) this._contextMenuLinkTarget = resolved;
      },
      { capture: true }
    );

    // Editor right-click context menu
    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu) => {
        const activeFile = this.app.workspace.getActiveFile();
        if (!activeFile) return;

        // Use the link target captured by the contextmenu DOM event (if any)
        const targetFile = this._contextMenuLinkTarget ?? activeFile;
        this._contextMenuLinkTarget = null;

        const fm = this.app.metadataCache.getFileCache(targetFile)?.frontmatter;
        const schema = this.resolver.resolveForNote(targetFile, fm ?? {});

        const title = "Edit properties";

        menu.addItem((item) =>
          item
            .setTitle(title)
            .setIcon("pencil")
            .onClick(() => {
              if (!schema) {
                new Notice("No schema matches this note.");
                return;
              }
              const getFields = (p: string) => this.cache.getByPath(p)?.data.fields;
              new ContextMenuModal(
                this.app,
                targetFile,
                schema,
                getFields,
                (p) => void this.openSchemaEditor(p),
                this.settings.enableJsExecution,
                this
              ).open();
            })
        );
      })
    );

    // Right-click on wikilinks in properties panel → "Edit properties"
    this.registerDomEvent(activeDocument, "contextmenu", (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      // Only act on internal-link elements inside a metadata-property value
      const linkEl = target.closest<HTMLElement>(
        ".metadata-property .internal-link, .metadata-property [data-type='wikilink']"
      );
      if (!linkEl) return;

      const propRow = linkEl.closest<HTMLElement>(".metadata-property");
      if (!propRow) return;

      const activeFile = this.app.workspace.getActiveFile();
      if (!activeFile) return;

      const fm = this.app.metadataCache.getFileCache(activeFile)?.frontmatter;
      const schema = this.resolver.resolveForNote(activeFile, fm ?? {});
      if (!schema) return;

      e.preventDefault();
      const menu = new Menu();
      menu.addItem((item) =>
        item
          .setTitle("Edit properties")
          .setIcon("pencil")
          .onClick(() => {
            const getFields = (p: string) => this.cache.getByPath(p)?.data.fields;
            new ContextMenuModal(
              this.app,
              activeFile,
              schema,
              getFields,
              (p) => void this.openSchemaEditor(p),
              this.settings.enableJsExecution,
              this
            ).open();
          })
      );
      menu.showAtPosition({ x: e.clientX, y: e.clientY });
    });

    // Bases decorator (lazy import)
    void import("./ui/bases-decorator").then(
      (mod: { BasesDecorator: typeof BasesDecoratorType }) => {
        if (generation !== this.loadGeneration) return;
        const basesDecorator = new mod.BasesDecorator(this.app, this.resolver, this.settings);
        basesDecorator.attach();
        this.register(() => basesDecorator.detach());
      }
    );

    // Bases validator (lazy import)
    void import("./ui/bases-validator").then(
      (mod: { BasesValidator: typeof BasesValidatorType }) => {
        if (generation !== this.loadGeneration) return;
        this.basesValidator = new mod.BasesValidator(this.app, this.display, this.settings);
        if (this.settings.showBasesErrors) this.basesValidator.attach();
        this.register(() => this.basesValidator?.detach());
      }
    );

    // Decorate and validate the currently active file right away.
    // file-open does not fire for notes that were already open when Obsidian
    // restarted, so we must do this explicitly after layout is ready.
    const activeFile = this.app.workspace.getActiveFile();
    if (activeFile?.extension === "md") await this.openNote(activeFile);
  }

  toggleBasesValidator(enabled: boolean): void {
    if (enabled) {
      this.basesValidator?.attach();
    } else {
      this.basesValidator?.detach();
      this.decorator.decorateNow();
    }
  }

  onunload(): void {
    this.loadGeneration++;
    this.initialized = false;
    this.waitingForCache = null;
    this.decorator?.detach();
    this.cssInjector?.remove();
    this.badges?.clearAll();
  }

  /** Opening the panel is a read. Never run fixes just to restore its contents. */
  private async populatePanel(panel: SidebarPanel): Promise<void> {
    const file = this.app.workspace.getActiveFile();
    if (!this.initialized || file?.extension !== "md" || !this.app.metadataCache.getFileCache(file))
      return;
    const generation = this.loadGeneration;
    try {
      const entry = this.display.get(file);
      const results = (await entry.results).filter((result) => !result.autoFixed);
      if (
        generation !== this.loadGeneration ||
        this.app.workspace.getActiveFile() !== file ||
        !this.display.isCurrent(entry)
      )
        return;
      if (entry.schema)
        appendLegacyEnforceFolderWarning(
          results,
          entry.schema.enforce_folder,
          entry.schema.manifestPath
        );
      panel.update(file.basename, results, entry.schema !== null);
    } catch (error) {
      console.error("[MetadataValidator] Could not restore validation results", error);
    }
  }

  private async openNote(file: TFile): Promise<void> {
    const cache = this.app.metadataCache.getFileCache(file);
    this.waitingForCache = !cache && this.isNote(file) ? file : null;
    if (cache)
      this.recordMetadata(file, cache, JSON.stringify(sanitizeFrontmatter(cache.frontmatter)));
    if (!cache || !this.settings.enableOnOpen || !this.isNote(file)) {
      this.decorator.decorateNow();
      return;
    }
    // A fast validation paints the result itself and cancels this preview.
    // Slow or asynchronous rules must not hold up the Properties UI.
    this.decorator.schedule();
    await this.validateAndUpdate(file);
  }

  /** Body edits move tag offsets without changing which notes match a source. */
  private recordMetadata(file: TFile, cache: CachedMetadata, hash: string): boolean {
    const tags = cache.tags?.map(({ tag }) => tag).join("\n") ?? "";
    const previous = this.observed.get(file);
    if (previous?.path === file.path && previous.hash === hash && previous.tags === tags)
      return false;
    this.observed.set(file, { path: file.path, hash, tags });
    return true;
  }

  private refreshLinkTargets(path: string, scriptsOnly = false): void {
    if (this.batchRunning) return;
    for (const source of this.display.invalidateLinksTo(path, scriptsOnly)) {
      if (this.validations.delete(source) && this.settings.enableOnSave) {
        this.lastValidatedHash.delete(source.path);
        this.changeScheduler.schedule(source);
      }
      if (this.app.workspace.getActiveFile() === source) this.decorator.schedule();
      this.basesValidator?.scheduleFile(source.path);
    }
  }

  private forgetPath(path: string): void {
    this.lastValidatedHash.delete(path);
    this.lastManifestByPath.delete(path);
    this.badges.setStatus(path, "none");
    this.display.invalidate(path);
  }

  private async refreshSchema(file: TFile): Promise<void> {
    this.schemaRevision++;
    const generation = this.loadGeneration;
    const cache = this.cache;
    try {
      const refreshed = await cache.refresh(file);
      if (!refreshed || generation !== this.loadGeneration || this.cache !== cache) return;
      this.schemasChanged();
      const active = this.app.workspace.getActiveFile();
      if (active?.extension === "md" && this.settings.enableOnSave && !this.batchRunning) {
        this.changeScheduler.schedule(active);
      }
    } catch (error) {
      console.error(`[MetadataValidator] Could not refresh "${file.path}"`, error);
    }
  }

  async reloadSchemas(): Promise<void> {
    const generation = this.loadGeneration;
    const id = ++this.reloadId;
    const cache = new ManifestCache(this.app, this.settings.schemasRoot);
    // A schema event may reach the live cache while its replacement is loading.
    let revision: number;
    do {
      revision = this.schemaRevision;
      await cache.load();
      if (generation !== this.loadGeneration || id !== this.reloadId) return;
    } while (revision !== this.schemaRevision);
    this.cache = cache;
    this.resolver.setCache(cache);
    this.schemasChanged();
  }

  private schemasChanged(): void {
    this.schemaRevision++;
    this.resolver.rebuild();
    this.settingTab.refreshTree();
    this.refreshValidation();
  }

  refreshValidation(): void {
    this.validations = new WeakMap();
    this.lastValidatedHash.clear();
    bumpSourceRevision();
    this.display.clear();
    this.decorator.clearIcons();
    this.decorator.decorateNow();
    this.basesValidator?.decorateNow();
  }

  /** manifest.md or rules.md inside the schemas folder */
  private isSchemaFile(file: TFile): boolean {
    return this.cache.isManifestFile(file) || this.cache.isRulesFile(file);
  }

  /** Hash of the note's cached frontmatter, the same key the decorator uses. */
  private frontmatterHash(file: TFile): string {
    return JSON.stringify(
      sanitizeFrontmatter(this.app.metadataCache.getFileCache(file)?.frontmatter)
    );
  }

  private isNote(file: TFile): boolean {
    const root = this.settings.schemasRoot.replace(/\/+$/, "");
    return file.extension === "md" && !file.path.startsWith(root + "/");
  }

  private async validateAndUpdate(file: TFile): Promise<void> {
    if (!this.isNote(file)) return;
    const cache = this.app.metadataCache.getFileCache(file);
    if (!cache) return;
    const generation = this.loadGeneration;
    const previousPath = file.path;
    const hashBefore = JSON.stringify(sanitizeFrontmatter(cache.frontmatter));
    const token = Symbol();
    this.validations.set(file, token);
    const isCurrent = () =>
      generation === this.loadGeneration &&
      this.validations.get(file) === token &&
      this.frontmatterHash(file) === hashBefore;
    let outcome;
    try {
      outcome = await validateNote(
        {
          app: this.app,
          resolver: this.resolver,
          engine: this.engine,
          isCurrent,
          writeBudget: this.writeBudget,
          selfWrites: this.selfWrites,
        },
        file
      );
      if (
        generation !== this.loadGeneration ||
        this.validations.get(file) !== token ||
        file.path !== outcome.validatedPath
      )
        return;
    } finally {
      if (this.validations.get(file) === token) this.validations.delete(file);
    }
    const { schema, results, moved, written } = outcome;
    const currentHash = this.frontmatterHash(file);
    if (!written && currentHash !== hashBefore) return;
    const previousHash = this.lastValidatedHash.get(previousPath);
    // A self-write event can precede this continuation. It owns the post-write hash.
    if (!written) {
      this.lastValidatedHash.set(file.path, hashBefore);
      if (this.app.workspace.getActiveFile() === file) {
        this.decorator.showResults(file, hashBefore, schema, results);
      } else if (this.display.has(file.path)) {
        this.display.store(file, hashBefore, schema, Promise.resolve(results));
      }
      if (this.display.has(file.path)) this.basesValidator?.scheduleFile(file.path);
    } else if (currentHash === hashBefore) {
      this.lastValidatedHash.delete(file.path);
    }
    if (currentHash === hashBefore) this.publishResults(file, schema, results);

    if (!schema) {
      if (this.lastManifestByPath.delete(previousPath) && this.settings.revalidateBacklinks) {
        this.scheduleDependents(file);
      }
      return;
    }

    if (moved) {
      new Notice(`Moved "${file.basename}" → ${file.path}`);
      this.badges.setStatus(previousPath, "none");
    }

    // Notes whose rules read this one (a task following its project, a link that belongs in
    // another property once this note changed type) run their rules again when it changed:
    // a different manifest, a move, different frontmatter since the last validation, or a fix
    // we just wrote. The first validation in a session is not a change.
    const previousManifest = this.lastManifestByPath.get(previousPath);
    this.lastManifestByPath.delete(previousPath);
    this.lastManifestByPath.set(file.path, schema.manifestPath);
    const changedType =
      moved || (previousManifest !== undefined && previousManifest !== schema.manifestPath);
    const changedContent = previousHash !== undefined && previousHash !== hashBefore;
    if ((changedType || changedContent || written) && this.settings.revalidateBacklinks) {
      this.scheduleDependents(file);
    }
  }

  private publishResults(
    file: TFile,
    schema: ResolvedSchema | null,
    results: ValidationResult[]
  ): void {
    const status = !schema
      ? "none"
      : results.some((r) => !r.autoFixed && r.severity === "error")
        ? "error"
        : results.some((r) => !r.autoFixed && r.severity === "warning")
          ? "warning"
          : "valid";
    this.badges.setStatus(file.path, status);
    if (this.settings.showFileExplorerBadges) this.badges.render(file.path);
    if (this.app.workspace.getActiveFile() === file)
      this.getSidebarPanel()?.update(file.basename, results, schema !== null);
  }

  /**
   * Queue the notes that link to `file` through a property their rules read.
   * Notes that merely mention it, or whose schema has no such rules, are left alone.
   */
  private scheduleDependents(file: TFile): void {
    // Prefer the indexed lookup when available. The public link graph is the fallback.
    const cache = this.app.metadataCache as typeof this.app.metadataCache & {
      getBacklinksForFile?: (file: TFile) => { data?: unknown } | null;
    };
    const data =
      "getBacklinksForFile" in cache ? cache.getBacklinksForFile?.(file)?.data : undefined;
    const paths =
      data instanceof Map
        ? Array.from(data.keys()).filter((k): k is string => typeof k === "string")
        : data && typeof data === "object"
          ? Object.keys(data)
          : Object.keys(cache.resolvedLinks).filter(
              (path) => cache.resolvedLinks[path]?.[file.path]
            );
    for (const path of paths) {
      const target = this.app.vault.getFileByPath(path);
      if (!target || target.extension !== "md" || target === file) continue;
      const frontmatter = sanitizeFrontmatter(
        this.app.metadataCache.getFileCache(target)?.frontmatter
      );
      const dependencies =
        this.resolver.resolveForNote(target, frontmatter)?.linkDependencies ?? [];
      if (dependencies.length === 0) continue;
      if (linksThrough(frontmatter, dependencies, file.basename)) {
        this.backlinkScheduler.schedule(target);
      }
    }
  }

  private async validateForVaultScan(file: TFile): Promise<{
    manifestPath: string;
    manifestName: string;
    errors: number;
    warnings: number;
    issues: ValidationResult[];
  } | null> {
    const frontmatter = sanitizeFrontmatter(this.app.metadataCache.getFileCache(file)?.frontmatter);
    const schema = this.resolver.resolveForNote(file, frontmatter);
    if (!schema) return null;

    const results = await this.engine.validate(file, frontmatter, schema);
    appendLegacyEnforceFolderWarning(results, schema.enforce_folder, schema.manifestPath);

    const issues = results.filter((r) => !r.autoFixed);

    return {
      manifestPath: schema.manifestPath,
      manifestName: schema.name,
      errors: issues.filter((r) => r.severity === "error").length,
      warnings: issues.filter((r) => r.severity === "warning").length,
      issues,
    };
  }

  private async scanVaultForSidebar(
    onProgress?: (progress: VaultScanProgress) => void
  ): Promise<VaultScanReport> {
    const files = this.app.vault.getMarkdownFiles().filter((file) => this.isNote(file));

    onProgress?.({ processed: 0, total: files.length });
    await this.yieldScanProgressUi(true);

    let errorFiles = 0;
    let warningFiles = 0;
    let noSchemaFiles = 0;
    const reports: VaultIssueNote[] = [];

    let processed = 0;
    for (const file of files) {
      const scan = await this.validateForVaultScan(file);
      if (!scan) {
        noSchemaFiles++;
        processed++;
        onProgress?.({ processed, total: files.length });
        await this.yieldScanProgressUi(processed === files.length);
        continue;
      }

      if (scan.errors > 0) errorFiles++;
      if (scan.warnings > 0) warningFiles++;

      if (scan.issues.length > 0) {
        reports.push({
          filePath: file.path,
          fileName: file.basename,
          manifestPath: scan.manifestPath,
          manifestName: scan.manifestName,
          results: scan.issues,
        });
      }

      processed++;
      onProgress?.({ processed, total: files.length });
      await this.yieldScanProgressUi(processed === files.length);
    }

    return {
      stats: {
        total: files.length,
        errors: errorFiles,
        warnings: warningFiles,
        noSchema: noSchemaFiles,
      },
      reports,
      scannedAt: Date.now(),
    };
  }

  /** Let the UI paint when the last frame is older than ~2 frames; cheap to call per note. */
  private async yieldScanProgressUi(force = false): Promise<void> {
    const now = performance.now();
    if (!force && now - this.lastUiYield < 32) return;
    // Hidden windows can stop receiving animation frames even after we request one.
    await new Promise<void>((resolve) => {
      const win = activeDocument.defaultView ?? window;
      const timer = window.setTimeout(
        () => {
          win.cancelAnimationFrame(frame);
          resolve();
        },
        activeDocument.hidden ? 0 : 50
      );
      const frame = win.requestAnimationFrame(() => {
        window.clearTimeout(timer);
        resolve();
      });
    });
    this.lastUiYield = performance.now();
  }

  private async applyAutoFixesAcrossVault(): Promise<void> {
    if (this.batchRunning) return;
    const generation = this.loadGeneration;
    const progress = new ProgressNotice("Applying auto-fix");
    this.batchRunning = true;

    try {
      await this.reloadSchemas();
      if (generation !== this.loadGeneration) {
        progress.finish("Auto-fix stopped.");
        return;
      }
      const revision = this.schemaRevision;
      const isActive = () => generation === this.loadGeneration && revision === this.schemaRevision;
      const summary = await applyVaultAutoFixes({
        app: this.app,
        schemasRoot: this.settings.schemasRoot,
        resolver: this.resolver,
        engine: this.engine,
        selfWrites: this.selfWrites,
        isActive,
        onFileProcessed: ({ previousPath, filePath, status }) => {
          if (previousPath !== filePath) this.badges.setStatus(previousPath, "none");
          this.badges.setStatus(filePath, status);
        },
        onProgress: async ({ processed, total }) => {
          if (!isActive()) return;
          progress.update({ processed, total });
          // Let the notice repaint and keep the editor responsive during a long run
          await this.yieldScanProgressUi(processed === total);
        },
      });
      if (!isActive()) {
        progress.finish("Auto-fix stopped because the plugin or schemas changed.");
        return;
      }
      this.batchRunning = false;

      if (this.settings.showFileExplorerBadges) this.badges.render();
      this.refreshValidation();

      const activeFile = this.app.workspace.getActiveFile();
      if (activeFile?.extension === "md") await this.validateAndUpdate(activeFile);

      progress.finish(
        [
          `Auto-fix complete: ${summary.changed} note(s) changed`,
          `${summary.autoFixed} fix(es) applied`,
          `${summary.moved} moved`,
          `${summary.errors} error(s) remain`,
          `${summary.warnings} warning(s) remain`,
          summary.failed > 0 ? `${summary.failed} failed` : null,
        ]
          .filter(Boolean)
          .join(" · "),
        6000
      );
    } catch (error) {
      progress.finish("Auto-fix failed. Check the developer console for details.", 2400);
      throw error;
    } finally {
      this.batchRunning = false;
    }
  }

  /** Return the live SidebarPanel instance, or undefined if none is open. */
  private getSidebarPanel(): SidebarPanel | undefined {
    // After a plugin reload the leaf may still hold Obsidian's placeholder view
    const view = this.app.workspace.getLeavesOfType(SIDEBAR_PANEL_TYPE)[0]?.view;
    return view instanceof SidebarPanel ? view : undefined;
  }

  private async activateSidebarPanel(): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(SIDEBAR_PANEL_TYPE);
    if (existing.length > 0) {
      await this.app.workspace.revealLeaf(existing[0] as WorkspaceLeaf);
      return;
    }
    const leaf = this.app.workspace.getRightLeaf(false);
    if (!leaf) return;
    await leaf.setViewState({ type: SIDEBAR_PANEL_TYPE });
    await this.app.workspace.revealLeaf(leaf);
  }

  /** Open the schema editor for a manifest.md. Pass null to create a new schema. */
  private openPropertiesForActiveFile(): void {
    const file = this.app.workspace.getActiveFile();
    if (!file || !this.isNote(file)) return;
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    const schema = this.resolver.resolveForNote(file, fm ?? {});
    if (!schema) {
      new Notice("No schema matches this note.");
      return;
    }
    const getFields = (p: string) => this.cache.getByPath(p)?.data.fields;
    new ContextMenuModal(
      this.app,
      file,
      schema,
      getFields,
      (p) => void this.openSchemaEditor(p),
      this.settings.enableJsExecution,
      this
    ).open();
  }

  async openSchemaEditor(manifestPath: string | null): Promise<void> {
    let path = manifestPath;
    let data = {};

    if (path) {
      const manifest = this.cache.getByPath(path);
      if (manifest?.data.parseError) {
        new Notice("Fix the schema in the note before using the schema editor.");
        await this.app.workspace.openLinkText(path, "");
        return;
      }
      data = manifest?.data ?? {};
    } else {
      // Prompt for folder path then create
      path = `${this.settings.schemasRoot}/new-schema/manifest.md`;
    }

    const { SchemaEditorModal } = await import("./ui/schema-editor-modal");
    new SchemaEditorModal(
      this.app,
      path,
      data,
      async () => {
        await this.reloadSchemas();
      },
      this.cache,
      (p) => void this.openSchemaEditor(p)
    ).open();
  }

  async loadSettings(): Promise<void> {
    this.settings = Object.assign(
      {},
      DEFAULT_SETTINGS,
      (await this.loadData()) as Partial<PluginSettings>
    );
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }
}
