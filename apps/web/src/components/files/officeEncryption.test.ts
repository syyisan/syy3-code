// @effect-diagnostics nodeBuiltinImport:off - reads a binary test fixture.
import * as NodeFS from "node:fs";
import { describe, expect, it } from "vite-plus/test";

import { decryptOffice } from "./officeEncryption";

const fixture = NodeFS.readFileSync(
  new URL("../../../test/fixtures/file-passwords/locked.docx", import.meta.url),
);

// Same-length edits keep the container around the encryption description valid.
function edited(from: string, to: string) {
  expect(to).toHaveLength(from.length);
  const bytes = new Uint8Array(fixture);
  const at = fixture.indexOf(from);
  expect(at).toBeGreaterThan(0);
  bytes.set(new TextEncoder().encode(to), at);
  return bytes.buffer;
}

describe("decryptOffice", () => {
  it.each([
    ["a spin count that would stall the preview", 'spinCount="100000"', 'spinCount="1e0009"'],
    ["a spin count that is not a number", 'spinCount="100000"', 'spinCount="1e9999"'],
    ["an unknown hash", 'hashAlgorithm="SHA512"', 'hashAlgorithm="SHA999"'],
  ])("refuses %s before asking for a password", (_case, from, to) => {
    expect(() => decryptOffice(edited(from, to))).toThrow(
      expect.objectContaining({ code: "encryption-unsupported" }),
    );
  });

  it("asks for a password, then tells a wrong one apart from a damaged file", () => {
    const code = (value: string) => expect.objectContaining({ code: value });
    const bytes = new Uint8Array(fixture).buffer;
    expect(() => decryptOffice(bytes)).toThrow(code("password-required"));
    expect(() => decryptOffice(bytes, "wrong")).toThrow(code("password-incorrect"));
    expect(new Uint8Array(decryptOffice(bytes, "open me")).subarray(0, 2)).toEqual(
      new Uint8Array([0x50, 0x4b]),
    );
    expect(() => decryptOffice(bytes.slice(0, 5120), "open me")).toThrow(code("office-invalid"));
  });
});
