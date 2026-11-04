import { type App, TFile } from "obsidian";

function record(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

/** Resolve a table row even when Bases has virtualized away its file-name cell. */
export function resolveBasesFilePath(app: App, row: HTMLElement): string | null {
  const fileCell = row.querySelector<HTMLElement>(".bases-td[data-property='file.name']");
  const path = fileCell?.querySelector<HTMLElement>("[data-href]")?.getAttribute("data-href");
  if (path) return path;

  const root = row.closest(".bases-view");
  if (!root) return null;

  // Bases has no public DOM-to-entry API. Loaded query controllers subscribe
  // to config-changed with themselves as context, including embedded bases.
  // Guard these internals and match DOM identity, never the visible row index:
  // grouping, filtering and virtual scrolling can all reorder/reuse rows.
  const listeners = record(record(app.vault)?.["_"])?.["config-changed"];
  if (!Array.isArray(listeners)) return null;
  for (const listener of listeners as unknown[]) {
    const controller = record(record(listener)?.["ctx"]);
    if (controller?.["viewContainerEl"] !== root) continue;
    const rows = record(controller["view"])?.["rows"];
    if (!Array.isArray(rows)) continue;
    for (const candidate of rows as unknown[]) {
      const current = record(candidate);
      if (current?.["el"] !== row) continue;
      const file = record(current["entry"])?.["file"];
      return file instanceof TFile ? file.path : null;
    }
  }
  return null;
}
