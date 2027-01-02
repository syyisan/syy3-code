import { useState } from "react";
import { expect, it } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { PullRequestCandidatePicker } from "./PullRequestCandidatePicker";

function Picker() {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  return (
    <PullRequestCandidatePicker
      icon={null}
      label="Add label"
      allowed
      disabledReason=""
      open={open}
      onOpenChange={setOpen}
      query={query}
      onQueryChange={setQuery}
      searchLabel="Search labels"
      isPending={false}
      error={null}
      candidates={["bug", "docs"].filter((name) => name.includes(query))}
      emptyLabel="No labels"
      noMatchLabel="No matches"
      errorLabel="Failed"
      truncated={false}
      truncatedLabel=""
      candidateKey={(name) => name}
      onSelect={() => {}}
    >
      {(name) => name}
    </PullRequestCandidatePicker>
  );
}

it("starts a new search each time the candidate list opens", async () => {
  await using screen = await render(<Picker />);
  const trigger = screen.getByLabelText("Add label");
  const search = page.getByLabelText("Search labels");
  await trigger.click();
  await search.fill("doc");
  await expect.element(page.getByRole("option", { name: "bug" })).not.toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  await expect.element(search).not.toBeInTheDocument();

  await trigger.click();
  await expect.element(search).toHaveValue("");
  await expect.element(page.getByRole("option", { name: "bug" })).toBeVisible();
});
