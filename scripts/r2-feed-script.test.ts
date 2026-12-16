import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

// Runs `.github/scripts/r2-feed.sh` under bash as a release step does: `set -euo pipefail`, a
// `fail` that exits, and an `rclone` function that records how it was called.
const run = Effect.fn("runR2Feed")(function* (
  body: string,
  options: { readonly rcloneExit?: number; readonly rcloneOutput?: string } = {},
) {
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const script = path.resolve(import.meta.dirname, "../.github/scripts/r2-feed.sh");
  const child = yield* spawner.spawn(
    ChildProcess.make(
      "bash",
      [
        "-c",
        `set -euo pipefail
fail() { echo "FAIL: $1"; exit 1; }
tmp=$(mktemp -d)
calls="$tmp/calls"
: > "$calls"
trap 'cat "$calls"; rm -rf "$tmp"' EXIT
rclone() {
  {
    echo "rclone:$*"
    echo "msys2_arg_conv_excl:\${MSYS2_ARG_CONV_EXCL-unset}"
    echo "stdin:$(cat)"
  } >> "$calls"
  printf '%s' "$RCLONE_OUTPUT"
  return "$RCLONE_EXIT"
}
source "$SCRIPT"
${body}`,
      ],
      {
        env: {
          SCRIPT: script.replaceAll("\\", "/"),
          R2_BUCKET: "bucket",
          RCLONE_CONFIG_R2_ACCESS_KEY_ID: "id",
          RCLONE_CONFIG_R2_SECRET_ACCESS_KEY: "secret",
          RCLONE_EXIT: String(options.rcloneExit ?? 0),
          RCLONE_OUTPUT: options.rcloneOutput ?? "",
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

describe("r2-feed.sh", () => {
  it.layer(NodeServices.layer)((it) => {
    it.effect("runs rclone with retries, unconverted arguments and no stdin", () =>
      Effect.gen(function* () {
        const { stdout, exitCode } = yield* run('r2 lsf "r2:$R2_BUCKET" --files-only');

        assert.strictEqual(exitCode, 0);
        assert.include(stdout, "rclone:--retries 3 lsf r2:bucket --files-only\n");
        assert.include(stdout, "msys2_arg_conv_excl:*\n");
        assert.include(stdout, "stdin:\n");
      }),
    );

    it.effect("lists the bucket's files into the named variable", () =>
      Effect.gen(function* () {
        const { stdout, exitCode } = yield* run('r2_list names\nprintf "[%s]" "$names"', {
          rcloneOutput: "latest.yml\nnightly.yml",
        });

        assert.include(stdout, "rclone:--retries 3 lsf r2:bucket --files-only\n");
        assert.strictEqual(exitCode, 0);
        assert.include(stdout, "[latest.yml\nnightly.yml]");
      }),
    );

    it.effect("rejects an output variable that shadows its local", () =>
      Effect.gen(function* () {
        const { stdout, exitCode } = yield* run("r2_list r2_list_out 2>&1", {
          rcloneOutput: "latest.yml",
        });

        assert.strictEqual(exitCode, 1);
        assert.include(
          stdout,
          "r2_list: output variable r2_list_out conflicts with a local variable.",
        );
        assert.notInclude(stdout, "rclone:");
      }),
    );

    it.effect("ends the step when the bucket cannot be listed", () =>
      Effect.gen(function* () {
        const { stdout, exitCode } = yield* run("r2_list names\necho unreachable", {
          rcloneExit: 1,
        });

        assert.strictEqual(exitCode, 1);
        assert.include(stdout, "FAIL: rclone could not list the bucket.");
        assert.notInclude(stdout, "unreachable");
      }),
    );

    it.effect("reads a file's content into the destination", () =>
      Effect.gen(function* () {
        const { stdout, exitCode } = yield* run(
          'r2_read latest.yml "$tmp/out"\necho "content:$(cat "$tmp/out")"',
          {
            rcloneOutput: "version: 1\n",
          },
        );

        assert.strictEqual(exitCode, 0);
        assert.include(stdout, "rclone:--retries 3 cat r2:bucket/latest.yml\n");
        assert.include(stdout, "content:version: 1\n");
      }),
    );

    it.effect("ends the step when a file cannot be read", () =>
      Effect.gen(function* () {
        const { stdout, exitCode } = yield* run('r2_read latest.yml "$tmp/out"', {
          rcloneExit: 1,
        });

        assert.strictEqual(exitCode, 1);
        assert.include(stdout, "FAIL: rclone could not read latest.yml.");
      }),
    );

    it.effect("uploads a manifest with no cache and without trusting modification times", () =>
      Effect.gen(function* () {
        const { stdout, exitCode } = yield* run("r2_put_uncached /feed/latest.yml latest.yml");

        assert.strictEqual(exitCode, 0);
        assert.include(
          stdout,
          "rclone:--retries 3 copyto /feed/latest.yml r2:bucket/latest.yml --ignore-times --header-upload Cache-Control: no-cache\n",
        );
      }),
    );

    it.effect("returns rclone's failure so the caller can restore what it replaced", () =>
      Effect.gen(function* () {
        const { stdout } = yield* run(
          'if ! r2_put_uncached /feed/a a; then echo "upload failed"; fi',
          { rcloneExit: 1 },
        );

        assert.include(stdout, "upload failed");
      }),
    );

    it.effect("requires the bucket and both keys", () =>
      Effect.gen(function* () {
        const ok = yield* run("r2_require_config\necho configured");
        const missing = yield* run('RCLONE_CONFIG_R2_SECRET_ACCESS_KEY="" r2_require_config');

        assert.include(ok.stdout, "configured");
        assert.strictEqual(missing.exitCode, 1);
        assert.include(
          missing.stdout,
          "FAIL: Set the R2_ACCOUNT_ID and R2_BUCKET variables and the R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY secrets.",
        );
      }),
    );

    it.effect("avoids syntax that macOS's Bash 3.2 does not have", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const fs = yield* FileSystem.FileSystem;
        const code = (yield* fs.readFileString(
          path.resolve(import.meta.dirname, "../.github/scripts/r2-feed.sh"),
        ))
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

    it.effect("pins the rclone builds the workflows installed before", () =>
      Effect.gen(function* () {
        const linux = yield* run("r2_rclone_build Linux");
        const windows = yield* run("r2_rclone_build Windows");

        assert.strictEqual(
          linux.stdout.trim(),
          "rclone-v1.76.0-linux-amd64 b00f00b3266c3764413afe599d3ec316f6f43b3e0ea8a0bc1d186d2133e46df7",
        );
        assert.strictEqual(
          windows.stdout.trim(),
          "rclone-v1.76.0-windows-amd64 8b4fd2737ade4e70c057ef4a49deb7cffe94b0fb9d7587c189d149823f21a1dc",
        );
      }),
    );
  });
});
