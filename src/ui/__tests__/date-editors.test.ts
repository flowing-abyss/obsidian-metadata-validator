import { Events, type App, type Modal, type TFile } from "obsidian";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ManifestField, ResolvedSchema } from "../../types";
import { moment } from "../../utils/dates";
import { ValidationEngine } from "../../validation/engine";
import { ContextMenuModal } from "../context-menu-modal";
import { QuickEditModal } from "../quick-edit-modal";

let modal: Modal;
let previousLocale: string;

const digitLocales = {
  "test-ar": "٠١٢٣٤٥٦٧٨٩",
  "test-fa": "۰۱۲۳۴۵۶۷۸۹",
};

beforeAll(() => {
  const locale = moment.locale();
  for (const [name, digits] of Object.entries(digitLocales)) {
    moment.defineLocale(name, {
      parentLocale: "en",
      preparse: (value) =>
        Array.from(value, (char) =>
          digits.includes(char) ? String(digits.indexOf(char)) : char
        ).join(""),
      postformat: (value) => value.replace(/\d/g, (digit) => digits[Number(digit)]!),
    });
  }
  moment.locale(locale);
});

afterAll(() => {
  for (const name of Object.keys(digitLocales)) moment.defineLocale(name, null);
});

beforeEach(() => {
  previousLocale = moment.locale();
  vi.useFakeTimers();
  vi.spyOn(ValidationEngine.prototype, "validate").mockResolvedValue([]);
});

afterEach(() => {
  modal?.onClose();
  moment.locale(previousLocale);
  vi.restoreAllMocks();
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe.each(["quick", "properties"] as const)("%s date editor", (editor) => {
  async function open(value: unknown, format?: string) {
    const fm: Record<string, unknown> = { start: value, other: "keep" };
    const write = vi.fn(async (_file: TFile, edit: (fm: Record<string, unknown>) => void) =>
      edit(fm)
    );
    const app = {
      metadataCache: Object.assign(new Events(), { getFileCache: () => ({ frontmatter: fm }) }),
      fileManager: { processFrontMatter: write },
    } as unknown as App;
    const file = { path: "example.md" } as TFile;
    const field: ManifestField = { type: "date", format };
    const schema: ResolvedSchema = {
      name: "Example",
      manifestPath: "schemas/manifest.md",
      inheritanceChain: ["schemas/manifest.md"],
      priority: 0,
      target: {},
      fields: { start: field },
      formatting: {},
      rules: [],
      parseErrors: [],
      linkDependencies: [],
    };
    modal =
      editor === "quick"
        ? new QuickEditModal(app, file, "start", field, value)
        : new ContextMenuModal(app, file, schema);
    await modal.onOpen();
    const input = modal.contentEl.querySelector<HTMLInputElement>('input[type="date"]')!;
    return { input, fm, write };
  }

  it.each([
    ["2026-07-22", undefined],
    ["2026-07-22T00:30:00+14:00", undefined],
    ["2026-07-22T23:30:00-12:00", undefined],
    ["2026-07-22T00:30:00+14:00", "YYYY-MM-DDTHH:mm:ssZ"],
    ["2026-07-22T23:30:00-12:00", "YYYY-MM-DDTHH:mm:ssZ"],
    ["2026-07-22T12:30", undefined],
    [" 2026-07-22 ", undefined],
    ["22.07.2026", "DD.MM.YYYY"],
    ["22/07/2026", "DD/MM/YYYY"],
    ["07/22/2026", "MM/DD/YYYY"],
    ["22-07-2026", "DD-MM-YYYY"],
    ["07-22-2026", "MM-DD-YYYY"],
    ["22-07-2026 Z", "DD-MM-YYYY [Z]"],
    ["22-07-2026 Z", "DD-MM-YYYY \\Z"],
    ["2026-07-22", "DD.MM.YYYY"],
  ])("opens on the stored day for %s (%s) without writing", async (value, format) => {
    const { input, write } = await open(value, format);
    expect(input.value).toBe("2026-07-22");
    expect(write).not.toHaveBeenCalled();
  });

  it.each([undefined, "", "YYYY-MM-DD", "DD.MM.YYYY", "DD/MM/YYYY"])(
    "saves a chosen date in the schema format %s",
    async (format) => {
      const { input, fm, write } = await open(null, format);
      input.value = "2028-02-29";
      input.dispatchEvent(new Event("change"));
      expect(fm).toEqual({
        start:
          format === "DD.MM.YYYY"
            ? "29.02.2028"
            : format === "DD/MM/YYYY"
              ? "29/02/2028"
              : "2028-02-29",
        other: "keep",
      });
      expect(write).toHaveBeenCalledOnce();
    }
  );

  it.each([
    ["2026-07-22", undefined],
    ["2026-07-22T00:30:00+14:00", undefined],
    ["22.07.2026", "DD.MM.YYYY"],
  ])("clears the stored date %s (%s)", async (value, format) => {
    const { input, fm, write } = await open(value, format);
    // The native Clear action only emits change when the input was nonempty.
    if (input.value) {
      input.value = "";
      input.dispatchEvent(new Event("change"));
    }
    expect(fm).toEqual({ other: "keep" });
    expect(write).toHaveBeenCalledOnce();
  });

  it.each(Object.keys(digitLocales))(
    "serializes numeric dates independently of locale %s",
    async (locale) => {
      moment.locale(locale);
      for (const [format, expected] of [
        ["YYYY-MM-DD", "2028-02-29"],
        ["DD.MM.YYYY", "29.02.2028"],
      ]) {
        const { input, fm } = await open(null, format);
        input.value = "2028-02-29";
        input.dispatchEvent(new Event("change"));
        expect(fm.start).toBe(expected);
        expect(moment.locale()).toBe(locale);
        modal.onClose();
      }
    }
  );

  it("keeps a partially edited date until it is complete or explicitly cleared", async () => {
    const { input, fm, write } = await open("2026-07-22");
    let incomplete = true;
    // Chromium emits change with an empty value when just one segment is deleted.
    Object.defineProperty(input.validity, "badInput", { get: () => incomplete });
    input.value = "";
    input.dispatchEvent(new Event("change"));
    expect(write).not.toHaveBeenCalled();
    expect(fm.start).toBe("2026-07-22");
    expect(modal.contentEl.contains(input)).toBe(true);

    incomplete = false;
    input.dispatchEvent(new Event("change"));
    expect(fm).toEqual({ other: "keep" });
    expect(write).toHaveBeenCalledOnce();
  });

  it.each([null, undefined, "", "invalid", "2026-02-30", "31.02.2026", 42])(
    "leaves %s empty without overwriting the stored value",
    async (value) => {
      const { input, fm, write } = await open(value, "DD.MM.YYYY");
      expect(input.value).toBe("");
      expect(fm.start).toBe(value);
      expect(write).not.toHaveBeenCalled();
    }
  );
});
