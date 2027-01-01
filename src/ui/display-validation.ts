import type { App, TFile } from "obsidian";
import { linkName } from "../rules/link-text";
import type { SchemaResolver } from "../schema/resolver";
import type { ResolvedSchema, ValidationResult } from "../types";
import type { ValidationEngine } from "../validation/engine";
import { sanitizeFrontmatter } from "../validation/frontmatter";

export interface DisplayResult {
  file: TFile;
  path: string;
  fmHash: string;
  schema: ResolvedSchema | null;
  results: Promise<ValidationResult[]>;
  targets: Set<string>;
}

/** Properties and Bases can show the same note, even while its check is pending. */
export class DisplayValidation {
  private readonly entries = new Map<string, DisplayResult>();
  private readonly referrers = new Map<string, Set<DisplayResult>>();

  constructor(
    private readonly app: App,
    private readonly resolver: SchemaResolver,
    private readonly engine: ValidationEngine
  ) {}

  has(path: string): boolean {
    return this.entries.has(path);
  }

  get(file: TFile): DisplayResult {
    const frontmatter = sanitizeFrontmatter(this.app.metadataCache.getFileCache(file)?.frontmatter);
    const fmHash = JSON.stringify(frontmatter);
    const existing = this.entries.get(file.path);
    if (existing?.file === file && existing.fmHash === fmHash) return existing;

    const schema = this.resolver.resolveForNote(file, frontmatter);
    const results = schema
      ? this.engine.validate(file, frontmatter, schema, { skipRules: true })
      : Promise.resolve([]);
    const entry = this.store(file, fmHash, schema, results);
    void results.catch(() => {
      if (this.entries.get(entry.path) === entry) this.invalidate(entry.path);
    });
    return entry;
  }

  store(
    file: TFile,
    fmHash: string,
    schema: ResolvedSchema | null,
    results: Promise<ValidationResult[]>
  ): DisplayResult {
    const targets = new Set<string>();
    const fm = this.app.metadataCache.getFileCache(file)?.frontmatter;
    if (schema && fm) {
      for (const [key, field] of Object.entries(schema.fields)) {
        const dynamicOptions = field.options && !Array.isArray(field.options);
        if (field.type !== "link" && field.type !== "multilink" && !dynamicOptions) continue;
        const raw: unknown = fm[key];
        for (const value of Array.isArray(raw) ? raw : [raw]) {
          if (typeof value === "string" && value) targets.add(linkName(value).toLowerCase());
        }
      }
    }
    const entry = { file, path: file.path, fmHash, schema, results, targets };
    this.invalidate(file.path);
    this.entries.set(file.path, entry);
    for (const name of targets) {
      const entries = this.referrers.get(name) ?? new Set<DisplayResult>();
      entries.add(entry);
      this.referrers.set(name, entries);
    }
    // Virtual scrolling must not evict the open note and its link dependencies.
    if (this.entries.size > 512) {
      const active = this.app.workspace.getActiveFile()?.path;
      for (const oldest of this.entries.keys()) {
        if (oldest === active) continue;
        this.invalidate(oldest);
        break;
      }
    }
    return entry;
  }

  isCurrent(entry: DisplayResult): boolean {
    return entry.file.path === entry.path && this.entries.get(entry.path) === entry;
  }

  invalidate(path: string, currentHash?: string): void {
    // Cancel a pending display check immediately, before the next scheduled paint.
    const entry = this.entries.get(path);
    if (!entry || entry.fmHash === currentHash) return;
    this.entries.delete(path);
    for (const name of entry.targets) {
      const refs = this.referrers.get(name);
      refs?.delete(entry);
      if (!refs?.size) this.referrers.delete(name);
    }
  }

  /** Only revisit cached notes that actually reference the changed target. */
  invalidateLinksTo(path: string, scriptsOnly = false): TFile[] {
    if (!this.referrers.size) return [];
    const refs = this.referrers.get(linkName(path).toLowerCase());
    if (!refs) return [];
    const affected: TFile[] = [];
    for (const entry of refs) {
      if (entry.path === path) continue;
      if (
        scriptsOnly &&
        !Object.values(entry.schema?.fields ?? {}).some(
          (field) =>
            field.validate?.js ||
            field.source?.js ||
            (field.options && !Array.isArray(field.options) && field.options.source?.js)
        )
      )
        continue;
      affected.push(entry.file);
      this.invalidate(entry.path);
    }
    return affected;
  }

  clear(): void {
    this.entries.clear();
    this.referrers.clear();
  }
}
