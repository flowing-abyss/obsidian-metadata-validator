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
    this.entries.set(file.path, entry);
    // Virtual scrolling can visit every file in the vault.
    if (this.entries.size > 512) this.entries.delete(this.entries.keys().next().value as string);
    return entry;
  }

  isCurrent(entry: DisplayResult): boolean {
    return entry.file.path === entry.path && this.entries.get(entry.path) === entry;
  }

  invalidate(path: string, currentHash?: string): void {
    // Cancel a pending display check immediately, before the next scheduled paint.
    if (currentHash === undefined || this.entries.get(path)?.fmHash !== currentHash)
      this.entries.delete(path);
  }

  /** Only revisit cached notes that actually reference the changed target. */
  invalidateLinksTo(path: string): TFile[] {
    const name = linkName(path).toLowerCase();
    const affected: TFile[] = [];
    for (const entry of this.entries.values()) {
      if (entry.path !== path && entry.targets.has(name)) {
        affected.push(entry.file);
        this.entries.delete(entry.path);
      }
    }
    return affected;
  }

  clear(): void {
    this.entries.clear();
  }
}
