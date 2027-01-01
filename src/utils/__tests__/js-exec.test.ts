import { describe, expect, it } from "vitest";
import { executeJs, JsDisabledError } from "../js-exec";

describe("trusted schema scripts", () => {
  it("checks permission before parsing even a cached script", async () => {
    await expect(executeJs("return 1", {}, true)).resolves.toBe(1);
    await expect(executeJs("return 1", {}, false)).rejects.toBeInstanceOf(JsDisabledError);
    await expect(executeJs("invalid(", {}, false)).rejects.toBeInstanceOf(JsDisabledError);
  });

  it("uses fresh arguments for concurrent calls and preserves method receivers", async () => {
    const code = "return Promise.resolve(dv.page(file.path)?.status ?? 'missing')";
    const dv = {
      prefix: "status of ",
      page(path: string) {
        return { status: this.prefix + path };
      },
    };
    const run = (path: string) => executeJs(code, { dv, file: { path } }, true);
    expect(await Promise.all([run("first"), run("second")])).toEqual([
      "status of first",
      "status of second",
    ]);
  });
});
