import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { SnapShotCopyButton } from "./SnapShotAttachmentDetails";

it("names the snapshot copy button Copied once the snapshot is copied", async () => {
  await using screen = await render(<SnapShotCopyButton onCopy={async () => undefined} />);
  await screen.getByRole("button", { name: "Copy snapshot" }).click();
  await expect.element(screen.getByRole("button", { name: "Copied" })).toBeVisible();
});
