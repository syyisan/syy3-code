# Pull request and issue translation

Checks the shipped translation prompt and Codex text generation path on synthetic pull request text. Run from `evals/` with a configured Codex login:

```sh
pnpm translation --model <model> --out runs/translation
pnpm translation --model <model> --effort high --case embedded-instruction --samples 1 --out runs/translation-smoke
```

By default the five cases run three times each (fifteen short model calls). In `results.json`, `complete` and `kept` must be true in every row: they say that the app would accept the first answer and that code, links, and references survived. Then read each translation against its rubric. Add a case to `cases.ts` when a real translation goes wrong.
