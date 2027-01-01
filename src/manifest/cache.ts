import { type App, TFile, Vault } from "obsidian";
import { parseManifest } from "./parser";
import type { Manifest, RulesFile } from "../types";

export class ManifestCache {
  private readonly reads = new Map<string, symbol>();
  private manifests: Map<string, Manifest> = new Map();
  private rulesFiles: Map<string, RulesFile> = new Map();
  private readonly app: App;
  private readonly schemasRoot: string;

  constructor(app: App, schemasRoot: string) {
    this.app = app;
    this.schemasRoot = schemasRoot.replace(/\/+$/, "");
  }

  async load(): Promise<void> {
    this.reads.clear();
    this.manifests.clear();
    this.rulesFiles.clear();
    if (!this.schemasRoot) return;
    const root = this.app.vault.getFolderByPath(this.schemasRoot);
    if (!root) return;
    const schemaFiles: TFile[] = [];
    Vault.recurseChildren(root, (file) => {
      if (file instanceof TFile && this.isSchemaPath(file.path)) schemaFiles.push(file);
    });

    await Promise.all(schemaFiles.map((file) => this.refresh(file)));
  }

  isSchemaPath(path: string): boolean {
    return path.startsWith(this.schemasRoot + "/") && /\/(manifest|rules)\.md$/.test(path);
  }

  isManifestFile(file: TFile): boolean {
    return (
      file.path.startsWith(this.schemasRoot + "/") &&
      file.basename === "manifest" &&
      file.extension === "md"
    );
  }

  /** rules.md anywhere under the schemas folder: rules for every manifest in that folder and below */
  isRulesFile(file: TFile): boolean {
    return (
      file.path.startsWith(this.schemasRoot + "/") &&
      file.basename === "rules" &&
      file.extension === "md"
    );
  }

  getAll(): Manifest[] {
    return Array.from(this.manifests.values());
  }

  getByPath(manifestPath: string): Manifest | undefined {
    return this.manifests.get(manifestPath);
  }

  getByFolder(folderPath: string): Manifest | undefined {
    return this.manifests.get(folderPath + "/manifest.md");
  }

  getRulesFiles(): RulesFile[] {
    return Array.from(this.rulesFiles.values());
  }

  /** rules.md files applying to `folderPath`: its own folder and every ancestor, outermost first. */
  getRulesFilesForFolder(folderPath: string): RulesFile[] {
    return this.getRulesFiles()
      .filter((r) => folderPath === r.folderPath || folderPath.startsWith(r.folderPath + "/"))
      .sort((a, b) => a.folderPath.split("/").length - b.folderPath.split("/").length);
  }

  async refresh(file: TFile): Promise<boolean> {
    const path = file.path;
    if (!this.isSchemaPath(path)) return false;
    const token = Symbol();
    this.reads.set(path, token);
    try {
      const content = await this.app.vault.cachedRead(file);
      if (this.reads.get(path) !== token || file.path !== path) return false;
      const data = parseManifest(content);
      const folderPath = path.slice(0, path.lastIndexOf("/"));
      if (this.isManifestFile(file)) {
        this.manifests.set(path, { path, folderPath, data });
      } else {
        this.rulesFiles.set(path, {
          path,
          folderPath,
          name: typeof data.name === "string" ? data.name : undefined,
          rules: Array.isArray(data.rules) ? data.rules : [],
          parseError: data.parseError,
        });
      }
      return true;
    } finally {
      if (this.reads.get(path) === token) this.reads.delete(path);
    }
  }

  delete(filePath: string): void {
    this.reads.delete(filePath);
    this.manifests.delete(filePath);
    this.rulesFiles.delete(filePath);
  }
}
