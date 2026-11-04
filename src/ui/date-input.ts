import { moment } from "../utils/dates";

/** Bridge stored schema dates and the native calendar's ISO-only value. */
export function createDateInput(
  container: HTMLElement,
  currentValue: unknown,
  format: string | undefined,
  onChange: (value: string | null) => void
): HTMLInputElement {
  const input = container.createEl("input", { type: "date" });
  const storedFormat = format || "YYYY-MM-DD";
  if (typeof currentValue === "string" && currentValue.trim()) {
    const value = currentValue.trim();
    // parseZone guesses an offset from date-only strings ending in "-2026".
    // Only use it when the format contains a real (not literal/escaped) Z token.
    const tokens = storedFormat.replace(/\[[^\]]*\]|\\./g, "");
    let date = tokens.includes("Z")
      ? moment.parseZone(value, storedFormat, true)
      : moment.utc(value, storedFormat, true);
    // Obsidian also accepts ISO timestamps. Keep their calendar day in the
    // stored offset instead of converting it to the machine's time zone.
    if (!date.isValid()) date = moment.parseZone(value, moment.ISO_8601, true);
    if (date.isValid()) input.value = date.locale("en").format("YYYY-MM-DD");
  }
  input.addEventListener("change", () => {
    // Deleting one date segment also emits change with value="" in Chromium.
    // Only a fully empty input (including the native Clear action) clears storage.
    if (input.validity.badInput) return;
    if (!input.value) {
      onChange(null);
      return;
    }
    const date = moment.utc(input.value, "YYYY-MM-DD", "en", true);
    if (date.isValid()) onChange(date.format(storedFormat));
  });
  return input;
}
