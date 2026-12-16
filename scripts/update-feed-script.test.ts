import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

const scriptPath = (path: Path.Path) =>
  path.resolve(import.meta.dirname, "../.github/scripts/update-feed.sh");

// A fake `gh` keeps the Release's files in "$release" and, like the real one, `upload --clobber`
// deletes the old file before uploading. GH_FAIL_UPLOAD (paths), GH_FAIL_DELETE=1 and
// GH_DROP_DOWNLOAD (a name) inject failures. Uploads print `upload <name> from <folder>`; after
// `body`, the Release's files print as `name=content`.
const run = Effect.fn("runUpdateFeed")(function* (
  body: string,
  options: { readonly release?: Record<string, string> | null } = {},
) {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const release = options.release === undefined ? {} : options.release;
  const setup =
    release === null
      ? ""
      : [
          'mkdir "$release"',
          ...Object.entries(release).map(
            ([name, content]) => `printf '%s' '${content}' > "$release/${name}"`,
          ),
        ].join("\n");
  const child = yield* spawner.spawn(
    ChildProcess.make(
      "bash",
      [
        "-c",
        `set -euo pipefail
fail() { echo "FAIL: $1"; exit 1; }
tmp=$(mktemp -d)
release="$tmp/release"
show() {
  if [[ -d "$release" ]]; then
    for file in "$release"/*; do
      if [[ -e "$file" ]]; then echo "$(basename "$file")=$(cat "$file")"; fi
    done
  else
    echo "no release"
  fi
}
trap 'show; rm -rf "$tmp"' EXIT
gh() {
  [[ "$1" == release ]] || return 2
  case "$2" in
    view)
      [[ -d "$release" ]] || return 1
      if [[ "$*" == *assets* ]]; then ls "$release"; fi ;;
    create) echo "created $3"; mkdir "$release" ;;
    upload)
      local name
      name=$(basename "$4")
      echo "upload $name from $(basename "$(dirname "$4")")"
      if [[ "$*" == *--clobber* ]]; then
        rm -f "$release/$name"
      elif [[ -e "$release/$name" ]]; then
        return 1
      fi
      if [[ " $GH_FAIL_UPLOAD " == *" $4 "* ]]; then return 1; fi
      cp "$4" "$release/$name" ;;
    download)
      local dir="" patterns=() file found=0
      shift 3
      while [[ $# -gt 0 ]]; do
        case "$1" in
          --dir) dir="$2"; shift 2 ;;
          --pattern) patterns+=("$2"); shift 2 ;;
          *) shift ;;
        esac
      done
      mkdir -p "$dir"
      for file in "\${patterns[@]}"; do
        if [[ -f "$release/$file" ]]; then
          found=1
          if [[ "$file" != "$GH_DROP_DOWNLOAD" ]]; then cp "$release/$file" "$dir/"; fi
        fi
      done
      [[ "$found" == 1 ]] ;;
    delete-asset)
      echo "delete $4"
      [[ "$*" == *--yes* && -e "$release/$4" && "$GH_FAIL_DELETE" != 1 ]] || return 1
      rm -f "$release/$4" ;;
  esac
}
${setup}
mkdir "$tmp/next" "$tmp/previous"
source "$SCRIPT"
${body}`,
      ],
      {
        env: {
          SCRIPT: scriptPath(path).replaceAll("\\", "/"),
          FEED_TAG: "update-feed",
          GH_FAIL_UPLOAD: "",
          GH_FAIL_DELETE: "",
          GH_DROP_DOWNLOAD: "",
        },
        extendEnv: true,
      },
    ),
  );
  const [stdout, exitCode] = yield* Effect.all(
    [child.stdout.pipe(Stream.decodeText, Stream.mkString), child.exitCode],
    { concurrency: "unbounded" },
  );
  return { stdout: stdout.replaceAll("\r\n", "\n"), exitCode: Number(exitCode) };
});

const LIST = "deprecations.json";
const PUBLISHED = { [LIST]: "old", [`${LIST}.sig`]: "old-sig" };
const publish = `printf new > "$tmp/next/${LIST}"
printf new-sig > "$tmp/next/${LIST}.sig"
feed_read_pair ${LIST} "$tmp/previous" || echo "no previous list"
feed_publish_pair ${LIST} "$tmp/next" "$tmp/previous"
echo published`;

describe("update-feed.sh", () => {
  it.layer(NodeServices.layer)((it) => {
    it.effect("creates the update-feed Release only when it is missing", () =>
      Effect.gen(function* () {
        const missing = yield* run("feed_ensure_release", { release: null });
        const present = yield* run("feed_ensure_release");

        assert.strictEqual(missing.exitCode, 0);
        assert.include(missing.stdout, "created update-feed\n");
        assert.notInclude(missing.stdout, "no release");
        assert.strictEqual(present.exitCode, 0);
        assert.notInclude(present.stdout, "created");
      }),
    );

    it.effect("reads a published pair, and tells an empty feed from a broken one", () =>
      Effect.gen(function* () {
        const read = `feed_read_pair ${LIST} "$tmp/previous" && cat "$tmp/previous/${LIST}" "$tmp/previous/${LIST}.sig"`;
        const both = yield* run(`${read}\necho`, { release: PUBLISHED });
        const neither = yield* run(`feed_read_pair ${LIST} "$tmp/previous" || echo "none: $?"`);
        const onlySignature = yield* run(read, { release: { [`${LIST}.sig`]: "old-sig" } });
        const onlyList = yield* run(read, { release: { [LIST]: "old" } });

        assert.include(both.stdout, "oldold-sig\n");
        assert.include(neither.stdout, "none: 1\n");
        for (const broken of [onlySignature, onlyList]) {
          assert.strictEqual(broken.exitCode, 1);
          assert.include(
            broken.stdout,
            `FAIL: The update-feed Release has only one of ${LIST} and ${LIST}.sig.`,
          );
        }
      }),
    );

    it.effect("fails when a download leaves one of the pair out", () =>
      Effect.gen(function* () {
        const { stdout, exitCode } = yield* run(
          `GH_DROP_DOWNLOAD=${LIST}.sig\nfeed_read_pair ${LIST} "$tmp/previous"`,
          { release: PUBLISHED },
        );

        assert.strictEqual(exitCode, 1);
        assert.include(stdout, `FAIL: Could not read both ${LIST} and ${LIST}.sig.\n`);
      }),
    );

    it.effect("publishes the signature, then the file", () =>
      Effect.gen(function* () {
        const { stdout, exitCode } = yield* run(publish, { release: PUBLISHED });

        assert.strictEqual(exitCode, 0);
        assert.include(
          stdout,
          `upload ${LIST}.sig from next\nupload ${LIST} from next\npublished\n${LIST}=new\n${LIST}.sig=new-sig\n`,
        );
      }),
    );

    it.effect("puts back only the signature when its upload fails", () =>
      Effect.gen(function* () {
        const { stdout, exitCode } = yield* run(
          `GH_FAIL_UPLOAD="$tmp/next/${LIST}.sig"\n${publish}`,
          { release: PUBLISHED },
        );

        assert.strictEqual(exitCode, 1);
        assert.include(
          stdout,
          `upload ${LIST}.sig from next\nupload ${LIST}.sig from previous\nFAIL: Could not upload ${LIST}.sig.\n${LIST}=old\n${LIST}.sig=old-sig\n`,
        );
      }),
    );

    it.effect("puts back the file, then its signature, when the file's upload fails", () =>
      Effect.gen(function* () {
        const { stdout, exitCode } = yield* run(`GH_FAIL_UPLOAD="$tmp/next/${LIST}"\n${publish}`, {
          release: PUBLISHED,
        });

        assert.strictEqual(exitCode, 1);
        assert.include(
          stdout,
          `upload ${LIST} from next\nupload ${LIST} from previous\nupload ${LIST}.sig from previous\nFAIL: Could not upload ${LIST}.\n${LIST}=old\n${LIST}.sig=old-sig\n`,
        );
      }),
    );

    it.effect.each([
      {
        name: "the signature",
        failing: [`next/${LIST}.sig`, `previous/${LIST}.sig`],
        kept: `${LIST}=old`,
        failure: `${LIST}.sig`,
      },
      {
        name: "the file",
        failing: [`next/${LIST}`, `previous/${LIST}`],
        kept: `${LIST}.sig=new-sig`,
        failure: LIST,
      },
      {
        name: "the signature after the file",
        failing: [`next/${LIST}`, `previous/${LIST}.sig`],
        kept: `${LIST}=old`,
        failure: LIST,
      },
    ])("keeps one of the pair when putting back $name fails too", ({ failing, kept, failure }) =>
      Effect.gen(function* () {
        const fails = failing.map((file) => `$tmp/${file}`).join(" ");
        const { stdout, exitCode } = yield* run(`GH_FAIL_UPLOAD="${fails}"\n${publish}`, {
          release: PUBLISHED,
        });
        const files = stdout.slice(stdout.indexOf("FAIL: ")).split("\n").slice(1, -1);

        assert.strictEqual(exitCode, 1);
        assert.include(stdout, "::error::The previous ");
        assert.include(stdout, `FAIL: Could not upload ${failure}.\n`);
        assert.deepStrictEqual(files, [kept]);
      }),
    );

    it.effect("leaves no half pair when the first upload of the list fails", () =>
      Effect.gen(function* () {
        const { stdout, exitCode } = yield* run(`GH_FAIL_UPLOAD="$tmp/next/${LIST}"\n${publish}`);

        assert.strictEqual(exitCode, 1);
        assert.include(stdout, "no previous list\n");
        assert.include(stdout, `FAIL: Could not upload ${LIST}.\n`);
        assert.notInclude(stdout, `${LIST}.sig=`);
        assert.notInclude(stdout, `${LIST}=`);
      }),
    );

    it.effect("still reports the failure when the new signature cannot be removed", () =>
      Effect.gen(function* () {
        const { stdout, exitCode } = yield* run(
          `GH_FAIL_UPLOAD="$tmp/next/${LIST}"\nGH_FAIL_DELETE=1\n${publish}`,
        );

        assert.strictEqual(exitCode, 1);
        assert.include(
          stdout,
          `::error::Delete ${LIST}.sig from the update-feed Release by hand.\nFAIL: Could not upload ${LIST}.\n`,
        );
      }),
    );

    it.effect("avoids syntax that macOS's Bash 3.2 does not have", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const code = (yield* fs.readFileString(scriptPath(path)))
          .split("\n")
          .filter((line) => !line.trimStart().startsWith("#"))
          .join("\n");

        assert.deepStrictEqual(
          code.match(
            /local\s+-\w*n|declare\s+-\w*[AnN]|typeset\s+-\w*[AnN]|\$\{[^}]*(,,|\^\^)|\bmapfile\b|\breadarray\b|&>>|\|&/g,
          ),
          null,
        );
      }),
    );
  });
});
