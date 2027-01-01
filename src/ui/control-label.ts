let nextLabelId = 0;

/** Obsidian shows aria-label as a tooltip even on a control's empty space. */
export function labelBy(control: Element, label: HTMLElement): void {
  if (!label.id) label.id = `mv-control-label-${++nextLabelId}`;
  control.setAttribute("aria-labelledby", label.id);
}
