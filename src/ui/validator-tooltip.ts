import type { App } from "obsidian";
import type { ValidationResult } from "../types";

const TOOLTIP_ID = "mv-validator-tooltip";
const activeTooltips = new WeakMap<Document, () => void>();

export function showValidatorTooltip(
  anchor: HTMLElement,
  results: ValidationResult[],
  app: App
): () => void {
  const doc = anchor.ownerDocument;
  const win = doc.defaultView;
  activeTooltips.get(doc)?.();
  if (!win || !anchor.isConnected) return () => {};

  const tooltip = doc.body.createDiv();
  tooltip.id = TOOLTIP_ID;
  let disposed = false;
  let listening = false;
  let timer: number | null = null;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    if (timer !== null) win.clearTimeout(timer);
    if (listening) doc.removeEventListener("click", close);
    tooltip.remove();
    if (activeTooltips.get(doc) === dispose) activeTooltips.delete(doc);
  };
  const close = (event: MouseEvent) => {
    if (!tooltip.contains(event.target as Node)) dispose();
  };
  activeTooltips.set(doc, dispose);

  const errors = results.filter((r) => !r.autoFixed);

  for (const result of errors) {
    const row = tooltip.createDiv("mv-tooltip-row");

    row.createDiv({
      text: result.message,
      cls: result.severity === "error" ? "mv-tooltip-error" : "mv-tooltip-warning",
    });

    const meta = row.createDiv({ cls: "mv-tooltip-meta" });
    meta.textContent = `${result.rule} · ${result.manifestPath}`;

    const link = row.createEl("a", { text: "Open manifest →", cls: "mv-tooltip-link" });
    link.addEventListener("click", () => {
      dispose();
      void app.workspace.openLinkText(result.manifestPath, "");
    });
  }

  const rect = anchor.getBoundingClientRect();
  const top = rect.bottom + 4;
  const left = Math.min(rect.left, win.innerWidth - 340);
  tooltip.setCssProps({ top: `${top}px`, left: `${left}px` });

  timer = win.setTimeout(() => {
    timer = null;
    if (disposed) return;
    doc.addEventListener("click", close);
    listening = true;
  }, 0);
  return dispose;
}
