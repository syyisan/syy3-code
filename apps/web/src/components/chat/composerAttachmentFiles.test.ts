import {
  EnvironmentId,
  getProviderAttachmentLimitError,
  PROVIDER_SEND_TURN_MAX_FILE_BYTES,
  type ServerConfig,
} from "@t3tools/contracts";
import { BearerConnectionTarget } from "@t3tools/client-runtime/connection";
import { describe, expect, it } from "vite-plus/test";

import { isFileAttachment, isImageAttachment } from "../../types";
import type { ComposerFileAttachment, ComposerImageAttachment } from "../../composerDraftStore";
import {
  attachmentsToReleaseOnUploadCapabilityLoss,
  classifyComposerAttachmentFile,
  composerFileAttachmentMimeType,
  environmentFileUploadLimit,
  fileAttachmentCapabilityBlockReason,
  fileAttachmentStagingLimit,
  imagesToAttachBesidePastedText,
  normalizeComposerImageFileMimeType,
  shouldHandleComposerAttachmentPaste,
  clipboardImageNotReady,
} from "./composerAttachmentFiles";

describe("composer attachment files", () => {
  it("keeps previewable images providers cannot accept on the file path", () => {
    expect(classifyComposerAttachmentFile({ name: "diagram.svg", type: "image/svg+xml" })).toBe(
      "file",
    );
    expect(classifyComposerAttachmentFile({ name: "diagram.SVG", type: "" })).toBe("file");
    expect(
      classifyComposerAttachmentFile({ name: "diagram.svg", type: "application/octet-stream" }),
    ).toBe("file");
    expect(classifyComposerAttachmentFile({ name: "photo.tiff", type: "image/tiff" })).toBe("file");
    expect(classifyComposerAttachmentFile({ name: "report.pdf", type: "application/pdf" })).toBe(
      "file",
    );
    expect(classifyComposerAttachmentFile({ name: "picture.bmp", type: "image/bmp" })).toBe("file");
    expect(
      classifyComposerAttachmentFile({ name: "layers.psd", type: "image/vnd.adobe.photoshop" }),
    ).toBe("unsupported-image");
  });

  it("keeps DNG originals on the file path without changing their bytes", async () => {
    const bytes = new Uint8Array([0x49, 0x49, 0x2a, 0x00, 0x08, 0, 0, 0, 0xfe, 0xff, 0x00, 0x80]);
    const files = [
      new File([bytes], "photo.DNG", { type: "image/tiff" }),
      new File([bytes], "photo.dng", { type: "image/png" }),
      new File([bytes], "photo.dng", { type: "image/jpeg" }),
      new File([bytes], "clipboard", { type: "image/dng" }),
      new File([bytes], "clipboard", { type: "image/x-dng" }),
      new File([bytes], "clipboard", { type: "image/x-adobe-dng" }),
    ];

    const attachments = await Promise.all(
      files.map(async (file) => ({
        kind: classifyComposerAttachmentFile(file),
        bytes: new Uint8Array(await normalizeComposerImageFileMimeType(file).arrayBuffer()),
      })),
    );

    expect(attachments).toEqual(files.map(() => ({ kind: "file", bytes })));
  });

  it("keeps misleading DNG MIME labels out of downstream image detection and budgets", () => {
    for (const type of ["image/png", "image/jpeg", "image/tiff", "image/dng", ""]) {
      const attachment = {
        type: "file" as const,
        id: "raw",
        name: "photo.DNG",
        mimeType: composerFileAttachmentMimeType({ name: "photo.DNG", type }),
        sizeBytes: 81 * 1024 * 1024,
      };

      expect(isImageAttachment(attachment)).toBe(false);
      expect(isFileAttachment(attachment)).toBe(true);
      expect(getProviderAttachmentLimitError([attachment])).toBeUndefined();
    }
  });

  it("claims a captioned DNG paste even when its MIME is generic", () => {
    const file = new File(["raw"], "photo.dng", { type: "application/octet-stream" });

    expect(
      shouldHandleComposerAttachmentPaste({ files: [file], plainText: "Inspect this original" }),
    ).toBe(true);
  });

  it("keeps ordinary images on their existing paths", () => {
    const files = [
      { name: "photo.jpg", type: "image/jpeg" },
      { name: "export.dng.png", type: "image/png" },
      { name: "photo.webp", type: "image/webp" },
      { name: "photo.gif", type: "image/gif" },
      { name: "photo.heic", type: "" },
      { name: "scan.tif", type: "image/tiff" },
      { name: "photo.cr2", type: "image/x-canon-cr2" },
    ];

    expect(files.map(classifyComposerAttachmentFile)).toEqual([
      "image",
      "image",
      "image",
      "image",
      "image",
      "file",
      "unsupported-image",
    ]);
  });

  it.each(["notes.constructor", "notes.__proto__"])(
    "keeps %s with no MIME type on the file path",
    (name) => {
      const file = new File(["plain text"], name, { type: "" });
      expect(classifyComposerAttachmentFile(file)).toBe("file");
      expect(normalizeComposerImageFileMimeType(file)).toBe(file);
    },
  );

  it("preserves text paste when an application adds a synthetic generic file", () => {
    const file = new File(["clipboard"], "clipboard.rtf", { type: "application/rtf" });

    expect(
      shouldHandleComposerAttachmentPaste({
        files: [file],
        plainText: "Copied text",
      }),
    ).toBe(false);
  });

  it("sends images with any generic MIME type as images typed by their extension", () => {
    for (const type of ["binary/octet-stream", "application/unknown"]) {
      expect(classifyComposerAttachmentFile({ name: "photo.HEIC", type })).toBe("image");
      const file = new File(["png"], "screenshot.png", { type });
      expect(classifyComposerAttachmentFile(file)).toBe("image");
      expect(normalizeComposerImageFileMimeType(file).type).toBe("image/png");
    }
  });

  it.each(["clipboard", "fake.png"])("trusts an image/jpg label on %s over its name", (name) => {
    const file = new File(["jpeg"], name, { type: "image/jpg" });
    expect(classifyComposerAttachmentFile(file)).toBe("image");
    expect(normalizeComposerImageFileMimeType(file).type).toBe("image/jpeg");
  });

  it("sends a JPEG labelled image/jpg as image/jpeg", () => {
    const file = new File(["jpeg"], "photo.jpg", { type: "image/jpg" });
    expect(classifyComposerAttachmentFile(file)).toBe("image");
    expect(normalizeComposerImageFileMimeType(file).type).toBe("image/jpeg");
  });

  it("sends JPEG photos with a generic MIME type as images, whatever their extension", () => {
    for (const name of ["Photo.jpg", "Photo.jfif"]) {
      expect(classifyComposerAttachmentFile({ name, type: "application/octet-stream" })).toBe(
        "image",
      );
    }
  });

  it("attaches a pasted PDF when its filename is the only text", () => {
    const file = new File(["%PDF-1.4"], "report.pdf", { type: "application/pdf" });
    const input = { files: [file], plainText: file.name };

    expect(shouldHandleComposerAttachmentPaste(input)).toBe(true);
    expect(shouldHandleComposerAttachmentPaste({ ...input, bypassAutoAttachment: true })).toBe(
      false,
    );
    expect(shouldHandleComposerAttachmentPaste({ ...input, plainText: "\r\n" })).toBe(false);
  });

  it("claims SVG pastes even when text is present", () => {
    const image = new File(["svg"], "diagram.svg", { type: "image/svg+xml" });
    expect(
      shouldHandleComposerAttachmentPaste({ files: [image], plainText: "Image caption" }),
    ).toBe(true);
  });

  it("attaches images with only blank clipboard lines unless pasting as text", () => {
    const image = new File(["png"], "image.png", { type: "image/png" });
    const input = { files: [image], plainText: "\r\n\n" };

    expect(shouldHandleComposerAttachmentPaste(input)).toBe(true);
    expect(shouldHandleComposerAttachmentPaste({ ...input, bypassAutoAttachment: true })).toBe(
      false,
    );
  });

  it("leaves a Word image-and-text clipboard to the text path, with or without Paste as Text", () => {
    const image = new File(["png"], "image.png", { type: "image/png" });
    const input = { files: [image], plainText: "Hello from Word", bypassAutoAttachment: true };
    expect(shouldHandleComposerAttachmentPaste(input)).toBe(false);
    // A plain paste of the same Word clipboard keeps the text too.
    expect(shouldHandleComposerAttachmentPaste({ ...input, bypassAutoAttachment: false })).toBe(
      false,
    );
    // Firefox's Copy Image adds the image URL as text and only an <img> as HTML; the image attaches.
    expect(
      shouldHandleComposerAttachmentPaste({
        files: [image],
        plainText: "https://example.com/image.png",
        htmlIsOnlyImage: true,
      }),
    ).toBe(true);
    // Finder adds a copied file's name as text.
    expect(shouldHandleComposerAttachmentPaste({ files: [image], plainText: "image.png" })).toBe(
      true,
    );
    // A QQ or WeChat message has its text beside an <img> in the HTML: the image attaches too.
    const message = { files: [image], plainText: "Look at this", htmlHasImageAndText: true };
    expect(shouldHandleComposerAttachmentPaste(message)).toBe(false);
    expect(imagesToAttachBesidePastedText(message)).toEqual([image]);
    expect(imagesToAttachBesidePastedText({ ...message, htmlHasImageAndText: false })).toEqual([]);
    expect(imagesToAttachBesidePastedText({ ...message, bypassAutoAttachment: true })).toEqual([]);
  });

  it("reports a Universal Clipboard photo that has not arrived yet", () => {
    const photo = new File(["png"], "image.png", { type: "image/png" });
    const empty = new File([], "image.png", { type: "image/png" });
    const emptyText = new File([], "notes.txt", { type: "text/plain" });
    const emptyPsd = new File([], "art.psd", { type: "image/vnd.adobe.photoshop" });
    const paste = { types: ["Files"], files: [], folders: [], unreadyImages: 0 };
    // Chromium offers the image item but has no bytes for it yet.
    expect(clipboardImageNotReady({ ...paste, unreadyImages: 1 })).toBe(true);
    expect(clipboardImageNotReady({ ...paste, files: [empty] })).toBe(true);
    expect(clipboardImageNotReady({ ...paste, files: [photo] })).toBe(false);
    expect(clipboardImageNotReady({ ...paste, files: [empty, photo] })).toBe(false);
    // These keep their own errors.
    expect(clipboardImageNotReady({ ...paste, files: [emptyText] })).toBe(false);
    expect(clipboardImageNotReady({ ...paste, files: [emptyPsd] })).toBe(false);
    // A Finder copy names its files as text, and HTML beside an image pastes as usual.
    expect(
      clipboardImageNotReady({ ...paste, types: ["text/plain", "Files"], files: [empty] }),
    ).toBe(false);
    expect(
      clipboardImageNotReady({ ...paste, types: ["text/html", "Files"], unreadyImages: 1 }),
    ).toBe(false);
  });

  it("preserves text when the clipboard also includes generic image files", () => {
    const image = new File(["tiff"], "photo.tiff", { type: "image/tiff" });
    expect(
      shouldHandleComposerAttachmentPaste({ files: [image], plainText: "Image caption" }),
    ).toBe(false);
  });

  it("uses the hard local limit while server config is unknown", () => {
    expect(
      fileAttachmentStagingLimit({
        attachmentUploadsCapabilityKnown: false,
        supportsAttachmentUploads: false,
        maxFileAttachmentBytes: null,
      }),
    ).toBe(PROVIDER_SEND_TURN_MAX_FILE_BYTES);
    expect(
      fileAttachmentCapabilityBlockReason({
        files: [{ name: "pending.zip", sizeBytes: PROVIDER_SEND_TURN_MAX_FILE_BYTES }],
        environmentId: EnvironmentId.make("env-1"),
        attachmentUploadsCapabilityKnown: false,
        supportsAttachmentUploads: false,
        maxFileAttachmentBytes: null,
        indirectUploadRoute: false,
      }),
    ).toBe("Waiting for the server before file attachments can send");
  });

  it("keeps draft-persisted file uploads when the upload capability flips off", () => {
    const environmentId = EnvironmentId.make("environment-1");
    const image: ComposerImageAttachment = {
      type: "image",
      id: "image-1",
      name: "photo.png",
      mimeType: "image/png",
      sizeBytes: 3,
      previewUrl: "blob:photo",
      file: new File([new Uint8Array([1, 2, 3])], "photo.png", { type: "image/png" }),
    };
    const uploadingFile: ComposerFileAttachment = {
      type: "file",
      id: "file-uploading",
      name: "fresh.pdf",
      mimeType: "application/pdf",
      sizeBytes: 3,
      file: new File([new Uint8Array([1, 2, 3])], "fresh.pdf", { type: "application/pdf" }),
    };
    const hydratedFile: ComposerFileAttachment = {
      type: "file",
      id: "file-hydrated",
      name: "report.pdf",
      mimeType: "application/pdf",
      sizeBytes: 3,
      file: null,
      uploadedAttachmentId: "pending-report-pdf",
      uploadEnvironmentId: environmentId,
    };
    const uploadedLocalFile: ComposerFileAttachment = {
      ...uploadingFile,
      id: "file-uploaded-local",
      uploadedAttachmentId: "pending-fresh-pdf",
      uploadEnvironmentId: environmentId,
    };

    const released = attachmentsToReleaseOnUploadCapabilityLoss([
      image,
      uploadingFile,
      hydratedFile,
      uploadedLocalFile,
    ]);

    expect(released.map((attachment) => attachment.id)).toEqual(["image-1", "file-uploading"]);
  });

  it("lets a file already stored on this environment pass a smaller route limit", () => {
    const environmentId = EnvironmentId.make("env-1");
    const stored = {
      name: "big.zip",
      sizeBytes: 60,
      uploadedAttachmentId: "attachment-1",
      uploadEnvironmentId: environmentId,
    };
    const reason = (file: typeof stored | { name: string; sizeBytes: number }) =>
      fileAttachmentCapabilityBlockReason({
        files: [file],
        environmentId,
        attachmentUploadsCapabilityKnown: true,
        supportsAttachmentUploads: true,
        maxFileAttachmentBytes: 50,
        indirectUploadRoute: false,
      });

    expect(reason(stored)).toBeNull();
    expect(reason({ name: "big.zip", sizeBytes: 60 })).toContain("big.zip");
    expect(reason({ ...stored, uploadEnvironmentId: EnvironmentId.make("env-2") })).toContain(
      "big.zip",
    );
  });

  it("takes up to 2 GiB only where the server offers it and the route is direct", () => {
    const environmentId = EnvironmentId.make("env-1");
    const GIB = 1024 ** 3;
    const limit = (maxUploadBytes: number, httpBaseUrl: string) => {
      const target = new BearerConnectionTarget({
        environmentId,
        label: "Desk",
        connectionId: "desk",
      });
      const config = {
        environment: { capabilities: { fileAttachments: { maxUploadBytes } } },
      } as unknown as ServerConfig;
      return environmentFileUploadLimit(config, { target, httpBaseUrl });
    };
    const reason = (route: ReturnType<typeof limit>, sizeBytes: number) =>
      fileAttachmentCapabilityBlockReason({
        files: [{ name: "disk.img", sizeBytes }],
        environmentId,
        attachmentUploadsCapabilityKnown: true,
        supportsAttachmentUploads: true,
        ...route,
      });

    const local = limit(2 * GIB, "http://127.0.0.1:3773/");
    expect(reason(local, 2 * GIB)).toBeNull();
    expect(reason(local, 2 * GIB + 1)).toBe("'disk.img' exceeds the 2048 MB attachment limit.");

    const tunnel = limit(2 * GIB, "https://desk.example.com/");
    expect(reason(tunnel, PROVIDER_SEND_TURN_MAX_FILE_BYTES)).toBeNull();
    expect(reason(tunnel, GIB)).toBe(
      "'disk.img' exceeds the 50 MB attachment limit on this connection. Connect over LAN or Tailscale to attach files up to 2 GB.",
    );
    // No route would take this one.
    expect(reason(tunnel, 3 * GIB)).toBe("'disk.img' exceeds the 50 MB attachment limit.");

    // Between two connections the route is unknown, and the last offer stands.
    const config = {
      environment: { capabilities: { fileAttachments: { maxUploadBytes: 2 * GIB } } },
    } as Parameters<typeof environmentFileUploadLimit>[0];
    expect(reason(environmentFileUploadLimit(config, null), 2 * GIB)).toBeNull();

    // An older server offers the usual cap on any route.
    const older = limit(PROVIDER_SEND_TURN_MAX_FILE_BYTES, "http://127.0.0.1:3773/");
    expect(reason(older, GIB)).toBe("'disk.img' exceeds the 50 MB attachment limit.");
    expect(environmentFileUploadLimit(null, null)).toEqual({
      maxFileAttachmentBytes: null,
      indirectUploadRoute: false,
    });
  });
});
