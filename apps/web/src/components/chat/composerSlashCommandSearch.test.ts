import { expect, it } from "vite-plus/test";

import { searchSlashCommandItems } from "./composerSlashCommandSearch";

const command = (name: string, description: string) =>
  ({
    id: name,
    type: "provider-slash-command",
    command: { name, description },
    label: `/${name}`,
    description,
  }) as unknown as Parameters<typeof searchSlashCommandItems>[0][number];

const names = (items: ReadonlyArray<ReturnType<typeof command>>, query: string) =>
  searchSlashCommandItems(items, query).map((item) => item.id);

it("matches a description typed without its accents", () => {
  expect(names([command("review", "Vérifier les modifications")], "/verifier")).toEqual(["review"]);
});

it("ranks a command typed with its accents above the one without", () => {
  const items = [command("resume", "Continue"), command("résumé", "Summarize")];
  expect(names(items, "/résumé")).toEqual(["résumé", "resume"]);
  expect(names(items, "/resume")).toEqual(["resume", "résumé"]);
});
