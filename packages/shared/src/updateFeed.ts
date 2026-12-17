// Apart from cliRelease so the web bundle does not pull in the YAML parser.
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { fromYaml } from "./schemaYaml.ts";

const decodeManifest = Schema.decodeUnknownOption(
  fromYaml(Schema.Struct({ version: Schema.String })),
);

/** The version an update feed manifest announces; undefined for one that is not valid YAML.
 * Callers still check that it is a version. */
export function updateFeedVersion(manifest: string): string | undefined {
  return Option.getOrUndefined(decodeManifest(manifest))?.version;
}
