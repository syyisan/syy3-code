import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  attachmentUploadBlockReason,
  formatAttachmentUploadProgress,
} from "./attachmentUploadState";

const environmentId = EnvironmentId.make("environment-1");

describe("attachmentUploadBlockReason", () => {
  it("does not accept an upload from another environment", () => {
    expect(
      attachmentUploadBlockReason({
        imageIds: ["image-1"],
        environmentId,
        uploadsByImageId: {
          "image-1": {
            status: "ready",
            environmentId: EnvironmentId.make("environment-2"),
            attachmentId: "pending-1",
          },
        },
      }),
    ).toBe("Attachment still uploading");
  });
});

describe("formatAttachmentUploadProgress", () => {
  it.each([
    [475_136 / 1_638_400, "29%"],
    [0.57, "57%"],
    [475_135 / 1_638_400, "28%"],
    [0.2899999999999999, "28%"],
    [1, "100%"],
  ])("shows %d as %s without rounding up early", (progress, label) => {
    expect(formatAttachmentUploadProgress(progress)).toBe(label);
  });
});
