import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import { SnapShotCopyButton } from "./SnapShotAttachmentDetails";

it("names the snapshot copy button Copied once the snapshot is copied", async () => {
  // The name lasts a second, which a slow click could use up.
  const copy = Promise.withResolvers<void>();
  await using screen = await render(<SnapShotCopyButton onCopy={() => copy.promise} />);
  await screen.getByRole("button", { name: "Copy snapshot" }).click();
  copy.resolve();
  // Losing focus here would keep a screen reader from reading the new name.
  await expect.element(screen.getByRole("button", { name: "Copied" })).toHaveFocus();
});
