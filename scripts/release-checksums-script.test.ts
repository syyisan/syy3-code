import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

// A fake `gh` keeps the Release's files in "$release"; a file's asset id is `id-<name>`. A list left
// without SHA256SUMS prints as `missing`, and FAIL_RENAME=1 fails every rename.
const run = Effect.fn("runReleaseChecksums")(function* (options: {
  readonly release: Record<string, string>;
  readonly failRename?: boolean;
}) {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const script = path.resolve(import.meta.dirname, "../.github/scripts/release-checksums.sh");
  return yield* spawner.string(
    ChildProcess.make(
      "bash",
      [
        "-c",
        `set -euo pipefail
fail() { echo "FAIL: $1"; exit 1; }
sleep() { :; }
tmp=$(mktemp -d)
release="$tmp/release"
mkdir "$release" "$tmp/files"
trap 'cd "$release"; for file in *; do echo "== $file"; cat "$file"; done; rm -rf "$tmp"' EXIT
gh() {
  case "$1 $2" in
    "release download") cp "$release/$7" "$5/" 2> /dev/null ;;
    "release upload") [[ "$5" == --clobber ]] && cp "$4" "$release/" ;;
    "api --method")
      local name="\${4##*/id-}"
      if [[ "$3" == DELETE ]]; then rm "$release/$name"
      elif [[ "$FAIL_RENAME" == 1 ]]; then return 1
      else mv "$release/$name" "$release/\${6#name=}"; fi ;;
    "api repos/"*)
      local name
      name=$(sed -E 's/.*"(.*)".*/\\1/' <<< "$4")
      if [[ -e "$release/$name" ]]; then echo "id-$name"; fi ;;
    *) return 2 ;;
  esac
}
${Object.entries(options.release)
  .map(([name, content]) => `printf '%s\\n' '${content}' > "$release/${name}"`)
  .join("\n")}
printf 'mac' > "$tmp/files/app.tar.gz"
source "$SCRIPT"
checksums_add v1.0.0 "$tmp/files/app.tar.gz" || true`,
      ],
      {
        env: {
          SCRIPT: script.replaceAll("\\", "/"),
          GH_REPO: "owner/repo",
          FAIL_RENAME: options.failRename ? "1" : "",
        },
        extendEnv: true,
      },
    ),
  );
}, Effect.scoped);

const LINUX = `${"a".repeat(64)}  linux.tar.gz`;
const MAC = "348a629f5ceed032c3e8706ec47d9bfafb00fb4250b018dd965435ca50cb836e  app.tar.gz";

describe("release-checksums.sh", () => {
  it.effect("adds a file beside the checksums already published", () =>
    Effect.gen(function* () {
      const output = yield* run({ release: { SHA256SUMS: LINUX } });
      assert.equal(output, `== SHA256SUMS\n${LINUX}\n${MAC}\n`);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("replaces the line of a file it published before", () =>
    Effect.gen(function* () {
      const stale = `${"b".repeat(64)}  app.tar.gz`;
      const output = yield* run({ release: { SHA256SUMS: `${stale}\n${LINUX}` } });
      assert.equal(output, `== SHA256SUMS\n${LINUX}\n${MAC}\n`);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps the new list when it cannot take the old one's place", () =>
    Effect.gen(function* () {
      const output = yield* run({ release: { SHA256SUMS: LINUX }, failRename: true });
      assert.include(output, "FAIL: SHA256SUMS is missing");
      assert.include(output, `== SHA256SUMS.next\n${LINUX}\n${MAC}\n`);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("finishes a run that stopped before the rename", () =>
    Effect.gen(function* () {
      const output = yield* run({ release: { "SHA256SUMS.next": LINUX } });
      assert.equal(output, `== SHA256SUMS\n${LINUX}\n${MAC}\n`);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
