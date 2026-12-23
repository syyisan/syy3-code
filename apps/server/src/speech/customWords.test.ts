import { expect, it, vi } from "vite-plus/test";
import { applySpeechAliases, makeSpeechTextCorrector } from "./customWords.ts";

it("corrects each streaming partial the same as a fresh corrector would", () => {
  const words = ["GitHub", "Kubernetes"];
  const partials = [
    "git",
    "git hub",
    "git hubs",
    "Git hub's",
    "git hub's kuber",
    "GIT HUB kubernetis",
    "git hub's kubernetis, git",
  ];
  const reused = makeSpeechTextCorrector(words);
  for (const text of partials) {
    expect(reused(text)).toBe(makeSpeechTextCorrector(words)(text));
  }
  expect(reused("git hub's kubernetis")).toBe("GitHub's Kubernetes");
});

it("prefers the longest exact match while keeping shorter fuzzy ties", () => {
  const correct = (terms: readonly string[], text: string) =>
    makeSpeechTextCorrector(
      terms,
      terms.map((term) => ({ term, aliases: [] })),
    )(text);

  expect(correct(["GitHub", "GitHub Actions"], "git hub actions")).toBe("GitHub Actions");
  expect(correct(["T3", "T3 Code"], "t 3 codex")).toBe("T3 codex");
  expect(correct(["PostgreSQL"], "postgres is fast")).toBe("PostgreSQL is fast");
});

it("finds a capitalized match on a server with a Turkish locale", () => {
  const localeLower = String.prototype.toLocaleLowerCase;
  using _turkish = vi.spyOn(String.prototype, "toLocaleLowerCase").mockImplementation(function (
    this: string,
  ) {
    return localeLower.call(this, "tr");
  });
  const correct = makeSpeechTextCorrector([], [{ term: "GitHub", aliases: ["git hub"] }]);
  expect(correct("open GIT HUB and GITHUB")).toBe("open GitHub and GitHub");
});

it.each([
  ["spaces the entry repeats", [{ term: "GitHub", aliases: ["git   hub"] }], "open git hub now"],
  [
    "spaces the transcript repeats",
    [{ term: "GitHub", aliases: ["git hub"] }],
    "open git  hub now",
  ],
  [
    "a no-break space in the transcript",
    [{ term: "GitHub", aliases: ["git hub"] }],
    "open git\u00a0hub now",
  ],
  [
    "a later entry named like an earlier alias",
    [
      { term: "GitHub", aliases: ["git hub"] },
      { term: "git hub", aliases: ["jit hub"] },
    ],
    "open jit hub now",
  ],
])("matches %s", (_case, words, spoken) => {
  const once = applySpeechAliases(spoken, words);
  expect(once).toBe("open GitHub now");
  expect(applySpeechAliases(once, words)).toBe(once);
});

it("does not join words across a line break", () => {
  const words = [{ term: "GitHub", aliases: ["git hub"] }];
  expect(applySpeechAliases("open git\nhub", words)).toBe("open git\nhub");
});
