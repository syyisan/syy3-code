import { describe, expect, it } from "vite-plus/test";

import { projectScriptTerminalInput } from "./projectScripts.ts";

describe("projectScriptTerminalInput", () => {
  it("leads with a space and ends with Enter", () => {
    expect(projectScriptTerminalInput("npm test")).toBe(" npm test\r");
  });

  it.each([
    ["LF", "echo one\necho two"],
    ["CRLF", "echo one\r\necho two"],
    ["CR", "echo one\recho two"],
  ])("ends each %s line with the CR that Enter sends", (_name, command) => {
    expect(projectScriptTerminalInput(command)).toBe(" echo one\recho two\r");
  });
});
