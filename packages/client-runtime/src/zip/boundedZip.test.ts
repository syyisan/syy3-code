import JSZip from "jszip";
import { expect, it } from "vite-plus/test";
import { boundedZip } from "./boundedZip.ts";

it("enforces xmlLimit whatever the case of the extension", async () => {
  const bytes = await new JSZip()
    .file("word/document.XML", "x".repeat(200))
    .generateAsync({ type: "arraybuffer", compression: "STORE" });
  await expect(boundedZip(bytes, 1000, { xmlLimit: 100 })).rejects.toMatchObject({
    code: "archive-expanded-too-large",
  });
});
