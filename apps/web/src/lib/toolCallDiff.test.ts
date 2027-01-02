import { describe, expect, it } from "vite-plus/test";
import { getRenderablePatch, resolveFileDiffPath } from "./diffRendering";
import { m } from "../i18n/messages";
import { toolCallDiff } from "./toolCallDiff";

describe("toolCallDiff", () => {
  it("reads one recorded change once, until its folder or language changes", () => {
    const item = { fileName: "/work/a.ts", diffStr: "@@ -1 +1 @@\n-before\n+after\n" };
    const first = toolCallDiff(item, "/work");
    expect(toolCallDiff(item, "/work")).toBe(first);
    expect(toolCallDiff(item, "/")).not.toBe(first);
    const otherLanguage = m.bind(undefined) as typeof m;
    expect(toolCallDiff(item, "/", otherLanguage)).not.toBe(toolCallDiff(item, "/"));
  });

  it("renders recorded hunks without reading a repository, including renamed paths", () => {
    for (const changes of [
      undefined,
      [{ operation: "update", oldPath: "old.ts", path: "new.ts" }],
    ]) {
      const { patch } = toolCallDiff({
        fileName: "old.ts",
        diffStr: "@@ -1 +1 @@\n-before\n+after\n",
        ...(changes ? { changes } : {}),
      });
      const rendered = getRenderablePatch(patch);
      expect(rendered?.kind).toBe("files");
      if (rendered?.kind !== "files") throw new Error("Expected a file diff");
      expect(rendered.files).toHaveLength(1);
      expect(resolveFileDiffPath(rendered.files[0]!)).toBe(changes ? "new.ts" : "old.ts");
      expect(rendered.files[0]!.additionLines.join("")).toContain("after");
      expect(rendered.files[0]!.deletionLines.join("")).toContain("before");
    }
  });

  it("renders added and deleted file contents as a file diff", () => {
    for (const operation of ["add", "delete"]) {
      for (const [content, ending] of [
        ["first\nsecond", ""],
        ["@@ -0,0 +1 @@\n+content", "\n"],
        ["@@ -1 +0,0 @@\n-content", "\n"],
        ["first\nsecond", "\n"],
        ["--- notes\nsecond", "\n"],
        ["diff --git notes\nsecond", "\n"],
        ["--- a/embedded.ts\n+++ b/embedded.ts\n@@ -1 +1 @@\n-before\n+after", "\n"],
        [
          "diff --git a/embedded.ts b/embedded.ts\n--- a/embedded.ts\n+++ b/embedded.ts\n@@ -1 +1 @@\n-before\n+after",
          "\n",
        ],
      ] as const) {
        const recordedContent = `${content}${ending}`;
        const rendered = getRenderablePatch(
          toolCallDiff({
            fileName: "file with spaces.ts",
            diffStr: recordedContent,
            changes: [{ operation, path: "file with spaces.ts" }],
          }).patch,
        );
        expect(rendered?.kind).toBe("files");
        if (rendered?.kind !== "files") throw new Error("Expected a file diff");
        expect(resolveFileDiffPath(rendered.files[0]!)).toBe("file with spaces.ts");
        const file = rendered.files[0]!;
        expect(file.type).toBe(operation === "add" ? "new" : "deleted");
        const lines = content.split("\n").length;
        expect(file.additionLines).toHaveLength(operation === "add" ? lines : 0);
        expect(file.deletionLines).toHaveLength(operation === "delete" ? lines : 0);
        expect((operation === "add" ? file.additionLines : file.deletionLines).join("")).toBe(
          recordedContent,
        );
      }
    }
  });

  it("keeps content-only writes out of the patch and preserves empty recorded content", () => {
    for (const operation of ["add", "delete"]) {
      expect(
        toolCallDiff({
          fileName: "empty.ts",
          diffStr: "",
          changes: [{ operation, path: "empty.ts" }],
        }).content,
      ).toEqual([
        {
          label: operation === "add" ? "Recorded content after" : "Recorded content before",
          text: "",
        },
      ]);
    }
    expect(toolCallDiff({ fileName: "a.ts", oldStr: "before", newStr: "" })).toEqual({
      patch: undefined,
      content: [
        { label: "Recorded content before", text: "before" },
        { label: "Recorded content after", text: "" },
      ],
      truncated: false,
    });
    expect(toolCallDiff({ fileName: "a.ts", newStr: "after" }).content).toEqual([
      { label: "Recorded content after", text: "after" },
    ]);
  });

  it("removes transport truncation markers before converting file contents", () => {
    const suffix = "\n… output truncated for transport";
    const diff = toolCallDiff({
      fileName: "a.ts",
      diffStr: `first\nsecond${suffix}`,
      changes: [{ operation: "add", path: "a.ts" }],
    });
    expect(diff.truncated).toBe(true);
    expect(diff.patch).not.toContain("output truncated");
    expect(getRenderablePatch(diff.patch)?.kind).toBe("files");
    expect(toolCallDiff({ fileName: "a.ts", newStr: `content${suffix}` })).toMatchObject({
      content: [{ label: "Recorded content after", text: "content" }],
      truncated: true,
    });
  });

  it("names files under the workspace relative to it in headers only", () => {
    const root = "/Users/me/project";
    const paths = (patch: string | undefined) => {
      const rendered = getRenderablePatch(patch);
      if (rendered?.kind !== "files") throw new Error("Expected a file diff");
      return rendered.files.map((file) => resolveFileDiffPath(file));
    };
    // Claude's Edit: absolute headers; hunk lines that look like headers keep the root.
    const claude = `--- ${root}/docs/plan.md\n+++ ${root}/docs/plan.md\n@@ -2 +2 @@\n-- ${root}/x\n++ ${root}/y\n`;
    const { patch } = toolCallDiff({ fileName: `${root}/docs/plan.md`, diffStr: claude }, root);
    expect(paths(patch)).toEqual(["docs/plan.md"]);
    expect(patch).toContain(`\n-- ${root}/x\n++ ${root}/y\n`);
    // Synthesized headers, a trailing separator on the root, and a path outside it.
    const hunk = "@@ -1 +1 @@\n-x\n+y\n";
    expect(
      paths(toolCallDiff({ fileName: `${root}/src/a.ts`, diffStr: hunk }, `${root}/`).patch),
    ).toEqual(["src/a.ts"]);
    expect(paths(toolCallDiff({ fileName: "/elsewhere/b.ts", diffStr: hunk }, root).patch)).toEqual(
      ["/elsewhere/b.ts"],
    );
    // A relative path, and on POSIX a backslash that is part of a name, keep theirs.
    for (const [fileName, workspace] of [
      ["repo/src/a.ts", "/repo"],
      ["/repo/back/slash/a.ts", "/repo/back\\slash"],
    ] as const) {
      const diffStr = `--- ${fileName}\n+++ ${fileName}\n${hunk}`;
      expect(toolCallDiff({ fileName, diffStr }, workspace).patch).toBe(diffStr);
    }
    const backslash = toolCallDiff(
      { fileName: "/repo/back\\slash/a.ts", diffStr: hunk },
      "/repo/back\\slash",
    ).patch;
    expect(paths(backslash)).toEqual(["a.ts"]);
    // Each file of a multi-file patch; a path that merely contains the root keeps it.
    const twoFiles = [
      `diff --git a/${root}/a.ts b/${root}/a.ts`,
      `--- a/${root}/a.ts`,
      `+++ b/${root}/a.ts`,
      hunk.trimEnd(),
      `diff --git a/backup${root}/b.ts b/backup${root}/b.ts`,
      `--- a/backup${root}/b.ts`,
      `+++ b/backup${root}/b.ts`,
      hunk,
    ].join("\n");
    expect(
      paths(toolCallDiff({ fileName: `${root}/a.ts`, diffStr: twoFiles }, root).patch),
    ).toEqual(["a.ts", `backup${root}/b.ts`]);
    // Windows line endings: the same headers change, and every line keeps its CRLF.
    const crlf = (text: string | undefined) => text?.replaceAll("\n", "\r\n");
    expect(toolCallDiff({ fileName: `${root}/a.ts`, diffStr: crlf(twoFiles)! }, root).patch).toBe(
      crlf(toolCallDiff({ fileName: `${root}/a.ts`, diffStr: twoFiles }, root).patch),
    );
    // ACP joins files with an empty line, not `diff --git`.
    const acp = `--- ${root}/a.ts\n+++ ${root}/a.ts\n${hunk}\n--- ${root}/b.ts\n+++ ${root}/b.ts\n${hunk}`;
    expect(paths(toolCallDiff({ fileName: `${root}/a.ts`, diffStr: acp }, root).patch)).toEqual([
      "a.ts",
      "b.ts",
    ]);
    // Only where a name starts: a quoted name with a space before the root.
    expect(
      paths(toolCallDiff({ fileName: `${root}/docs ${root}/a.md`, diffStr: hunk }, root).patch),
    ).toEqual([`docs ${root}/a.md`]);
    expect(
      paths(toolCallDiff({ fileName: `/backup ${root}/a.md`, diffStr: hunk }, root).patch),
    ).toEqual([`/backup ${root}/a.md`]);
    // Windows paths, which a quoted header escapes, compared without case.
    const windows = toolCallDiff(
      { fileName: "C:\\repo\\src\\a.ts", diffStr: hunk },
      "c:\\repo",
    ).patch;
    expect(paths(windows)).toEqual(["src\\a.ts"]);
  });

  it("preserves a multi-file patch whose first change is an empty file", () => {
    const diffStr = [
      'diff --git "a/empty.ts" "b/empty.ts"',
      "--- /dev/null",
      '+++ "b/empty.ts"',
      'diff --git "a/c.ts" "b/c.ts"',
      '--- "a/c.ts"',
      '+++ "b/c.ts"',
      "@@ -1 +1 @@",
      "-before",
      "+after",
      'diff --git "a/gone.ts" "b/gone.ts"',
      '--- "a/gone.ts"',
      "+++ /dev/null",
      "",
    ].join("\n");
    const { patch } = toolCallDiff({
      fileName: "empty.ts",
      diffStr,
      changes: [
        { operation: "add", path: "empty.ts" },
        { operation: "update", path: "c.ts" },
        { operation: "delete", path: "gone.ts" },
      ],
    });
    expect(patch).toBe(diffStr);
  });

  it("keeps both files of a multi-file add whose first path has a control character", () => {
    const diffStr = [
      'diff --git "a//w/odd\\aname.txt" "b//w/odd\\aname.txt"',
      "--- /dev/null",
      '+++ "b//w/odd\\aname.txt"',
      "@@ -0,0 +1,1 @@",
      "+hello",
      'diff --git "a//w/z-normal.txt" "b//w/z-normal.txt"',
      "--- /dev/null",
      '+++ "b//w/z-normal.txt"',
      "@@ -0,0 +1,1 @@",
      "+hello",
      "",
    ].join("\n");
    const { patch } = toolCallDiff(
      {
        fileName: "/w/odd\u0007name.txt",
        diffStr,
        changes: [
          { operation: "add", path: "/w/odd\u0007name.txt" },
          { operation: "add", path: "/w/z-normal.txt" },
        ],
      },
      "/w",
    );
    const rendered = getRenderablePatch(patch);
    if (rendered?.kind !== "files") throw new Error("Expected a file diff");
    expect(rendered.files.map(resolveFileDiffPath)).toEqual(["odd\u0007name.txt", "z-normal.txt"]);
    expect(rendered.files.map((file) => file.additionLines)).toEqual([["hello\n"], ["hello\n"]]);
  });

  it("keeps multi-file OpenCode patches whole but wraps a lone added file's Index: contents", () => {
    // Captured from OpenCode 1.19.4 apply_patch.
    const file = (path: string, hunk = "") =>
      `Index: ${path}\n${"=".repeat(67)}\n--- ${path}\n+++ ${path}\n${hunk}\n`;
    const added = file("/w/new.txt", "@@ -0,0 +1,1 @@\n+new\n");
    const add = { operation: "add", path: "/w/new.txt" };
    for (const [diffStr, second] of [
      [added + file("/w/empty.txt"), { operation: "add", path: "/w/empty.txt" }],
      [
        added + file("/w/a.txt", "@@ -1 +1 @@\n-old\n+changed\n"),
        { operation: "move", path: "/w/b.txt", oldPath: "/w/a.txt" },
      ],
      [
        `${added}\nIndex: /w/cut.txt\n${"=".repeat(67)}\n--- /w/cut.txt\n+++ /w/c`,
        { operation: "add", path: "/w/cut.txt" },
      ],
    ] as const) {
      expect(toolCallDiff({ fileName: add.path, diffStr, changes: [add, second] }).patch).toBe(
        diffStr,
      );
    }
    expect(toolCallDiff({ fileName: add.path, diffStr: added, changes: [add] }).patch).toContain(
      "+Index: /w/new.txt\n",
    );
    const paths = (patch: string | undefined) => {
      const rendered = getRenderablePatch(patch);
      if (rendered?.kind !== "files") throw new Error("Expected a file diff");
      return rendered.files.map(resolveFileDiffPath);
    };
    const multi =
      file("/w/new.txt", "@@ -1 +1 @@\n--- /w/x\n+++ /w/y\n") +
      file("/w/second.txt", "@@ -1 +1 @@\n-old\n+new\n") +
      file("/w/empty.txt");
    const { patch: relPatch } = toolCallDiff(
      {
        fileName: add.path,
        diffStr: multi,
        changes: [
          add,
          { operation: "update", path: "/w/second.txt" },
          { operation: "add", path: "/w/empty.txt" },
        ],
      },
      "/w",
    );
    expect(paths(relPatch)).toEqual(["new.txt", "second.txt", "empty.txt"]);
    expect(relPatch).toContain("\n--- /w/x\n+++ /w/y\n");
  });

  it("keeps a truncated multi-file git patch's complete files when cut inside a later file header", () => {
    for (const operation of ["add", "delete"] as const) {
      const firstFile = [
        'diff --git "a/first.ts" "b/first.ts"',
        `--- ${operation === "add" ? "/dev/null" : '"a/first.ts"'}`,
        `+++ ${operation === "add" ? '"b/first.ts"' : "/dev/null"}`,
        operation === "add" ? "@@ -0,0 +1,1 @@" : "@@ -1,1 +0,0 @@",
        operation === "add" ? "+first" : "-first",
        "",
      ].join("\n");
      const { patch } = toolCallDiff({
        fileName: "first.ts",
        diffStr: `${firstFile}diff --git "a/second.ts" "b/sec\n… output truncated for transport`,
        changes: [
          { operation, path: "first.ts" },
          { operation: "update", path: "second.ts" },
        ],
      });
      expect(patch).toBe(firstFile);
    }
  });

  it("wraps one added file whose content repeats its own hunk-less header", () => {
    const diffStr = ["diff --git a/a.patch b/a.patch", "diff --git a/a.patch b/a.patch", ""].join(
      "\n",
    );
    const { patch } = toolCallDiff({
      fileName: "a.patch",
      diffStr,
      changes: [{ operation: "add", path: "a.patch" }],
    });
    expect(patch).toContain("@@ -0,0 +1,2 @@\n+diff --git a/a.patch b/a.patch\n");
  });

  it("marks a lone OpenCode Index: patch as added or deleted from the recorded operation", () => {
    const file = (path: string, hunk: string, before = path, after = path) =>
      `Index: ${path}\n${"=".repeat(67)}\n--- ${before}\n+++ ${after}\n${hunk}`;
    const statuses = (patch: string | undefined) => {
      const rendered = getRenderablePatch(patch);
      if (rendered?.kind !== "files") throw new Error("Expected a file diff");
      return rendered.files.map((f) => [resolveFileDiffPath(f), f.type]);
    };
    const created = file("/w/new file.txt", "@@ -0,0 +1,1 @@\n+new\n");
    const deleted = file("/w/old.txt", "@@ -1,1 +0,0 @@\n-old\n");

    // OpenCode 1 records no changes; OpenCode 2 records one `added`/`deleted` entry.
    for (const [fileName, diffStr, operation, changes, expected] of [
      ["/w/new file.txt", created, "create", undefined, [["new file.txt", "new"]]],
      [
        "/w/old.txt",
        deleted,
        "delete",
        [{ operation: "deleted", path: "/w/old.txt" }],
        [["old.txt", "deleted"]],
      ],
    ] as const) {
      expect(statuses(toolCallDiff({ fileName, diffStr, operation, changes }, "/w").patch)).toEqual(
        expected,
      );
    }

    // A multi-file patch, an edit hunk, or a patch whose header contradicts the operation is kept.
    for (const diffStr of [
      `${created}\n${file("/w/other.txt", "@@ -1,1 +1,1 @@\n-a\n+b\n")}`,
      file("/w/a.txt", "@@ -1,1 +1,1 @@\n-old\n+new\n"),
      file("/w/old.txt", "@@ -1,1 +0,0 @@\n-old\n", "/w/old.txt", "/dev/null"),
    ]) {
      expect(toolCallDiff({ fileName: "/w/a.txt", diffStr, operation: "create" }).patch).toBe(
        diffStr,
      );
    }
  });

  it("preserves complete patches and unsupported provider output", () => {
    for (const operation of ["add", "delete"]) {
      const diffStr = [
        "diff --git a/a.ts b/a.ts",
        `--- ${operation === "add" ? "/dev/null" : "a/a.ts"}`,
        `+++ ${operation === "add" ? "b/a.ts" : "/dev/null"}`,
        operation === "add" ? "@@ -0,0 +1 @@" : "@@ -1 +0,0 @@",
        operation === "add" ? "+content" : "-content",
        "",
      ].join("\n");
      expect(
        toolCallDiff({ fileName: "a.ts", diffStr, changes: [{ operation, path: "a.ts" }] }).patch,
      ).toBe(diffStr);
    }
    for (const diffStr of [
      undefined,
      "",
      "provider output",
      "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b\n",
    ]) {
      expect(
        toolCallDiff({ fileName: "a.ts", ...(diffStr === undefined ? {} : { diffStr }) }).patch,
      ).toBe(diffStr);
    }
  });
});
