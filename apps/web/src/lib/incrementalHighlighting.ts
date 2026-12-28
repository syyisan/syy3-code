import {
  renderTokenLines,
  type DiffsHighlighter,
  type DiffsThemeNames,
  type ThemedToken,
  type TokensResult,
} from "@pierre/diffs";

function highlightedDocument(
  result: TokensResult,
  lines = renderTokenLines(result.tokens, {}),
): { type: "root"; children: ReturnType<typeof renderTokenLines> } {
  return {
    type: "root" as const,
    children: [
      {
        type: "element" as const,
        tagName: "pre",
        properties: {
          class: "diffs",
          style:
            result.rootStyle === false
              ? undefined
              : (result.rootStyle ??
                [
                  result.fg != null ? `color:${result.fg}` : "",
                  result.bg != null ? `background-color:${result.bg}` : "",
                ]
                  .filter(Boolean)
                  .join(";")),
          tabIndex: 0,
        },
        children: [
          {
            type: "element" as const,
            tagName: "code",
            properties: {},
            children: lines.flatMap((line, index) =>
              index === 0 ? [line] : [{ type: "text" as const, value: "\n" }, line],
            ),
          },
        ],
      },
    ],
  };
}

export function highlightCodeToHast(
  highlighter: DiffsHighlighter,
  code: string,
  language: string,
  theme: DiffsThemeNames,
) {
  return highlightedDocument(highlighter.codeToTokens(code, { lang: language, theme }));
}

// Each stream tokenizer keeps its own WebAssembly memory. A Chromium tab has address space for
// about 125 of them; past that, every attempt runs a full garbage collection and then throws.
const MAX_LIVE_TOKENIZERS = 16;
/** Releases the tokenizers in use, least recently used first. */
const liveTokenizers = new Set<() => void>();

export function createIncrementalHighlightedDocument(
  highlighter: DiffsHighlighter,
  language: string,
  theme: DiffsThemeNames,
) {
  const options = { lang: language, theme };
  let shell: TokensResult | undefined;
  let tokenizer: ReturnType<DiffsHighlighter["createStreamTokenizer"]> | undefined;
  let previous = "";
  let latest: { code: string; document: ReturnType<typeof highlightedDocument> } | undefined;
  const completedLines: ReturnType<typeof renderTokenLines> = [];

  function releaseTokenizer() {
    liveTokenizers.delete(releaseTokenizer);
    tokenizer?.dispose();
    tokenizer = undefined;
    previous = "";
    completedLines.length = 0;
  }

  function dispose() {
    releaseTokenizer();
    latest = undefined;
  }

  function highlightAppended(code: string) {
    liveTokenizers.delete(releaseTokenizer);
    for (const release of liveTokenizers) {
      if (liveTokenizers.size < MAX_LIVE_TOKENIZERS) break;
      release();
    }
    liveTokenizers.add(releaseTokenizer);
    shell ??= highlighter.codeToTokens("", options);
    tokenizer ??= highlighter.createStreamTokenizer(options);
    const update = tokenizer.enqueue(code.slice(previous.length));
    if (update instanceof Promise) {
      releaseTokenizer();
      void update.catch(() => {});
      return highlightCodeToHast(highlighter, code, language, theme);
    }
    previous = code;
    let line: ThemedToken[] = [];
    for (const token of update.stable) {
      if (token.content === "\n") {
        completedLines.push(...renderTokenLines([line], {}));
        line = [];
      } else line.push(token);
    }
    // Completed line nodes retain their identity while the final line changes.
    return highlightedDocument(shell, [
      ...completedLines,
      ...renderTokenLines([update.unstable], {}),
    ]);
  }

  return Object.assign(
    (code: string) => {
      // ANSI and partial CRLF sequences need the full-source normalization path.
      if (language === "ansi" || code.includes("\r")) {
        dispose();
        return highlightCodeToHast(highlighter, code, language, theme);
      }
      if (latest?.code === code) return latest.document;
      // Most blocks are complete when first shown, so only one that grows takes a tokenizer.
      const grows = latest !== undefined && code.startsWith(latest.code);
      if (!grows) releaseTokenizer();
      const document = grows
        ? highlightAppended(code)
        : highlightCodeToHast(highlighter, code, language, theme);
      latest = { code, document };
      return document;
    },
    { dispose },
  );
}
