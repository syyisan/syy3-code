import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";

import { T3_HOME } from "../e2e.config.ts";
import { run } from "./shell.ts";
import { makeState, runPromise, test, WEB } from "./t3.ts";

const decodeThread = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ threadId: Schema.String })),
);

test(
  "Deleting a thread's worktree names the repositories whose changes go with it",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("shop", { ".gitignore": "/api/\n/docs/\n" });
    const git = async (cwd: string, ...args: ReadonlyArray<string>) =>
      (await runPromise(run("git", args, { cwd }))).stdout.trim();
    const files = <A, E>(use: (fs: FileSystem.FileSystem) => Effect.Effect<A, E>) =>
      runPromise(Effect.flatMap(FileSystem.FileSystem, use));
    for (const name of ["api", "docs"]) {
      const folder = `${project}/${name}`;
      await files((fs) => fs.makeDirectory(folder));
      await git(folder, "init", "--quiet", "--initial-branch=main");
      await git(
        folder,
        "-c",
        "user.name=Scenario",
        "-c",
        "user.email=scenario@example.invalid",
        "commit",
        "--allow-empty",
        "--quiet",
        "-m",
        "Initial commit",
      );
    }

    const title = "Worktree thread";
    const start = (model: string) =>
      runPromise(
        makeState(T3_HOME).cli([
          "thread",
          "start",
          project,
          "Start",
          "--title",
          title,
          "--worktree",
          "main",
          "--provider",
          "devReplay",
          "--model",
          model,
          "--wait",
          "--json",
        ]),
      );
    // Replay's model list depends on whether the server has checked the provider yet.
    const started = await start("default").catch((error: unknown) => {
      if (!String(error).includes("Model default is not advertised by provider devReplay.")) {
        throw error;
      }
      return start("showcase");
    });
    const worktree = (await git(project, "worktree", "list", "--porcelain"))
      .split("\n")
      .filter((line) => line.startsWith("worktree "))[1]
      ?.slice("worktree ".length);
    if (!worktree) throw new Error("The thread has no linked worktree");

    await t3.open(decodeThread(started.stdout));
    // Written after the app has read the clean status, so a cached one would miss it.
    await files((fs) => fs.writeFileString(`${worktree}/api/notes.md`, "Not committed\n"));
    await screen.getByRole("button", `Thread actions for ${title}`).tap();
    await screen.getByRole("menuitem", "Delete", { exact: true }).tap();
    const dialog = screen.getByRole("alertdialog");
    await dialog.getByText(`Delete thread "${title}"?`, { exact: false }).waitFor();
    await dialog.getByRole("button", "Confirm", { exact: true }).tap();
    await dialog.getByText("Delete the worktree too?", { exact: false }).waitFor();
    // The dialog fades in, and a capture taken before that shows none of its text.
    await expect
      .poll(() =>
        browser.evaluate(
          () => getComputedStyle(document.querySelector('[role="alertdialog"]')!).opacity,
        ),
      )
      .toBe("1");
    await app.screenshot("worktree-confirmation");
    await expect(
      dialog.getByText("Uncommitted changes and untracked files in api will be", { exact: false }),
    ).toBeVisible();
  },
);
