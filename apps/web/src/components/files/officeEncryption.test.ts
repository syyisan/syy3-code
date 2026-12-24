// @effect-diagnostics nodeBuiltinImport:off - reads a binary test fixture and encrypts test files.
import * as NodeCrypto from "node:crypto";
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

const hash = (name: string, ...parts: Uint8Array[]) =>
  NodeCrypto.createHash(name).update(Buffer.concat(parts)).digest();
const uint32 = (value: number) => new Uint8Array(new Uint32Array([value]).buffer);
const blocks = (bytes: Uint8Array) => Buffer.concat([bytes, new Uint8Array(-bytes.length & 15)]);

function encrypt(cipher: string, key: Uint8Array, iv: Uint8Array | null, data: Uint8Array) {
  const aes = NodeCrypto.createCipheriv(cipher, key, iv).setAutoPadding(false);
  return Buffer.concat([aes.update(blocks(data)), aes.final()]);
}

function passwordHash(name: string, salt: Uint8Array, spins: number) {
  let result = hash(name, salt, Buffer.from("open me", "utf16le"));
  for (let i = 0; i < spins; i++) result = hash(name, uint32(i), result);
  return result;
}

// A version 3 compound file whose two streams both use ordinary 512-byte sectors.
function compound(info: Uint8Array, pkg: Uint8Array) {
  const streams = [
    { name: "EncryptionInfo", data: Buffer.concat([info, Buffer.alloc(4096, 0x20)]) },
    { name: "EncryptedPackage", data: pkg },
  ];
  const directory = Buffer.alloc(512);
  const fat = new Uint32Array(128).fill(0xffffffff);
  fat[0] = 0xfffffffd;
  fat[1] = 0xfffffffe;
  const entry = (index: number, name: string, type: number, right: number, child: number) => {
    const at = index * 128;
    directory.write(name, at, "utf16le");
    directory.writeUInt16LE(name.length * 2 + 2, at + 64);
    directory.writeUInt8(type, at + 66);
    directory.writeUInt32LE(0xffffffff, at + 68);
    directory.writeUInt32LE(right, at + 72);
    directory.writeUInt32LE(child, at + 76);
    return at;
  };
  entry(0, "Root Entry", 5, 0xffffffff, 1);
  let sector = 2;
  const sectors = streams.map(({ name, data }, index) => {
    expect(data.length).toBeGreaterThanOrEqual(4096);
    const at = entry(index + 1, name, 2, index === 0 ? 2 : 0xffffffff, 0xffffffff);
    const length = Math.ceil(data.length / 512);
    directory.writeUInt32LE(sector, at + 116);
    directory.writeUInt32LE(data.length, at + 120);
    for (let i = 0; i < length; i++)
      fat[sector + i] = i === length - 1 ? 0xfffffffe : sector + i + 1;
    sector += length;
    return Buffer.concat([data, Buffer.alloc(length * 512 - data.length)]);
  });
  const header = Buffer.alloc(512, 0xff);
  header.fill(0, 0, 76);
  header.write("d0cf11e0a1b11ae1", 0, "hex");
  header.writeUInt16LE(3, 26);
  header.writeUInt16LE(0xfffe, 28);
  header.writeUInt16LE(9, 30);
  header.writeUInt16LE(6, 32);
  header.writeUInt32LE(1, 44);
  header.writeUInt32LE(1, 48);
  header.writeUInt32LE(4096, 56);
  header.writeUInt32LE(0xfffffffe, 60);
  header.writeUInt32LE(0xfffffffe, 68);
  header.writeUInt32LE(0, 76);
  return new Uint8Array(Buffer.concat([header, new Uint8Array(fat.buffer), directory, ...sectors]))
    .buffer;
}

function packageStream(size: number, encrypted: Uint8Array, tail: Uint8Array) {
  const length = new Uint8Array(new BigUint64Array([BigInt(size)]).buffer);
  return Buffer.concat([length, encrypted, tail]);
}

function agile(content: Uint8Array, tail: Uint8Array, trim = 0) {
  const salt = new Uint8Array(16).fill(1);
  const dataSalt = new Uint8Array(16).fill(2);
  const dataKey = new Uint8Array(32).fill(3);
  const secret = passwordHash("sha512", salt, 1);
  const wrap = (block: string, value: Uint8Array) =>
    encrypt(
      "aes-256-cbc",
      hash("sha512", secret, Buffer.from(block, "hex")).subarray(0, 32),
      salt,
      value,
    ).toString("base64");
  const iv = (block: Uint8Array) => hash("sha512", dataSalt, block).subarray(0, 16);
  const segments: Uint8Array[] = [];
  for (let i = 0; i * 4096 < content.length; i++)
    segments.push(
      encrypt("aes-256-cbc", dataKey, iv(uint32(i)), content.subarray(i * 4096, (i + 1) * 4096)),
    );
  const encrypted = Buffer.concat(segments);
  const pkg = packageStream(content.length, encrypted.subarray(0, encrypted.length - trim), tail);
  const hmacKey = new Uint8Array(64).fill(4);
  const seal = (block: string, value: Uint8Array) =>
    encrypt("aes-256-cbc", dataKey, iv(Buffer.from(block, "hex")), value).toString("base64");
  const verifier = new Uint8Array(16).fill(5);
  const common =
    'saltSize="16" blockSize="16" keyBits="256" hashSize="64" cipherAlgorithm="AES" cipherChaining="ChainingModeCBC" hashAlgorithm="SHA512"';
  const xml = `<encryption xmlns="http://schemas.microsoft.com/office/2006/encryption" xmlns:p="http://schemas.microsoft.com/office/2006/keyEncryptor/password"><keyData ${common} saltValue="${Buffer.from(dataSalt).toString("base64")}"/><dataIntegrity encryptedHmacKey="${seal("5fb2ad010cb9e1f6", hmacKey)}" encryptedHmacValue="${seal("a0677f02b22c8433", NodeCrypto.createHmac("sha512", hmacKey).update(pkg).digest())}"/><keyEncryptors><keyEncryptor uri="http://schemas.microsoft.com/office/2006/keyEncryptor/password"><p:encryptedKey spinCount="1" ${common} saltValue="${Buffer.from(salt).toString("base64")}" encryptedVerifierHashInput="${wrap("fea7d2763b4b9e79", verifier)}" encryptedVerifierHashValue="${wrap("d7aa0f6d3061344e", hash("sha512", verifier))}" encryptedKeyValue="${wrap("146e0be7abacd0d6", dataKey)}"/></keyEncryptor></keyEncryptors></encryption>`;
  return {
    info: Buffer.concat([new Uint8Array([4, 0, 4, 0, 0x40, 0, 0, 0]), Buffer.from(xml)]),
    pkg,
  };
}

function standard(content: Uint8Array, tail: Uint8Array, trim = 0) {
  const salt = new Uint8Array(16).fill(1);
  const secret = hash("sha1", passwordHash("sha1", salt, 50_000), uint32(0));
  const block = new Uint8Array(64).fill(0x36);
  secret.forEach((value, i) => (block[i] = value ^ 0x36));
  const key = hash("sha1", block).subarray(0, 16);
  const info = Buffer.alloc(12 + 32 + 72);
  info.writeUInt16LE(4, 0);
  info.writeUInt16LE(2, 2);
  info.writeUInt32LE(32, 8);
  info.writeUInt32LE(0x660e, 20);
  info.writeUInt32LE(0x8004, 24);
  info.writeUInt32LE(128, 28);
  info.writeUInt32LE(16, 44);
  info.set(salt, 48);
  const verifier = new Uint8Array(16).fill(5);
  info.set(encrypt("aes-128-ecb", key, null, verifier), 64);
  info.writeUInt32LE(20, 80);
  info.set(encrypt("aes-128-ecb", key, null, hash("sha1", verifier)), 84);
  const encrypted = encrypt("aes-128-ecb", key, null, content);
  return {
    info,
    pkg: packageStream(content.length, encrypted.subarray(0, encrypted.length - trim), tail),
  };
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

  describe.each([
    ["Agile", agile],
    ["Standard", standard],
  ])("%s encryption", (_name, build) => {
    // A whole number of blocks, for which PKCS#5 padding adds one more, and a size that is not.
    const contents = [6000, 6001].map((size) => new Uint8Array(size).map((_, i) => i % 251));

    it.each([0, 5, 16, 4096])("opens a package with %i bytes after its content", (extra) => {
      for (const content of contents) {
        const { info, pkg } = build(content, new Uint8Array(extra).fill(9));
        expect(new Uint8Array(decryptOffice(compound(info, pkg), "open me"))).toEqual(content);
      }
    });

    it("refuses a package shorter than its content", () => {
      for (const content of contents) {
        const { info, pkg } = build(content, new Uint8Array(), 16);
        expect(() => decryptOffice(compound(info, pkg), "open me")).toThrow(
          expect.objectContaining({ code: "office-invalid" }),
        );
      }
    });
  });

  it("checks the integrity of the bytes after the content too", () => {
    const { info, pkg } = agile(new Uint8Array(6000), new Uint8Array(16));
    pkg[pkg.length - 1] = 1;
    expect(() => decryptOffice(compound(info, pkg), "open me")).toThrow(
      expect.objectContaining({ code: "office-invalid" }),
    );
  });

  it("reports a key of the wrong length with a code, not library text", () => {
    const { info, pkg } = agile(new Uint8Array(6000), new Uint8Array());
    const text = info.toString("latin1").replace(/(encryptedKeyValue=")[^"]+/, "$1AAAA");
    expect(() => decryptOffice(compound(Buffer.from(text, "latin1"), pkg), "open me")).toThrow(
      expect.objectContaining({ code: "office-invalid" }),
    );
  });
});
