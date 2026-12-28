import { describe, expect, it } from "vite-plus/test";

import { windowsDeviceName } from "./windowsReservedNames.ts";

describe("windowsDeviceName", () => {
  it.each([
    ["CON", "con"],
    ["nul.txt", "nul"],
    ["aux.d.ts", "aux"],
    ["COM1.log", "com1"],
    ["lpt¹", "lpt¹"],
    ["prn .txt", "prn"],
    ["Con. ", "con"],
    ["con:stream", "con"],
    ["CONIN$", "conin$"],
    ["com0", null],
    ["com10", null],
    ["null.txt", null],
    ["con man.txt", null],
    ["d.aux", null],
    [".con", null],
    ["", null],
  ])("%j stands for %j", (name, device) => {
    expect(windowsDeviceName(name)).toBe(device);
  });
});
