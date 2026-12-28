import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import { scriptPunctuationAfterAscii } from "@t3tools/shared/markdownLinks";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";

const encodeSubject = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ title: Schema.String, body: Schema.String })),
);

export const resolveThreadTitleLinks = Effect.fn("resolveThreadTitleLinks")(function* (input: {
  message: string;
  cwd: string;
}) {
  const providers = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const links = new Map<string, NonNullable<ReturnType<typeof providers.resolveLink>>>();
  for (const match of input.message.matchAll(/https:\/\/[^\s<>|"')\]`]+/gi)) {
    // `new URL` reads a full-width dot in the host as a dot and `\` as `/`, so scan only after the host.
    const hostEnd = match[0].slice("https://".length).search(/[/\\?#]/);
    const afterHost = hostEnd >= 0 ? hostEnd + "https://".length : -1;
    const end = afterHost >= 0 ? scriptPunctuationAfterAscii(match[0].slice(afterHost)) : -1;
    const cut = end > 0 ? match[0].slice(0, afterHost + end) : match[0];
    const candidate = cut.replace(/[.,:;!?*]+$/, "");
    if (!URL.canParse(candidate)) continue;
    const url = new URL(candidate);
    url.hash = "";
    url.search = "";
    if (links.has(url.href)) continue;
    const lookup = providers.resolveLink({ cwd: input.cwd, url });
    if (!lookup) continue;
    links.set(url.href, lookup);
    if (links.size === 2) break;
  }
  const subjects = yield* Effect.forEach(
    links,
    ([url, lookup]) =>
      lookup.pipe(
        Effect.flatMap((subject) =>
          encodeSubject({
            title: graphemePrefix(subject.title, 300),
            body: graphemePrefix(subject.body ?? "", 1_200),
          }),
        ),
        Effect.map((summary) => `${url}\n${summary}`),
        Effect.timeout("3 seconds"),
        Effect.orElseSucceed(() => `${url}: unavailable`),
      ),
    { concurrency: 2 },
  );
  return subjects.length > 0 ? subjects.join("\n\n") : undefined;
});
