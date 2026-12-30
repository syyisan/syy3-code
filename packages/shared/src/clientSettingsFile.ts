import { ClientSettingsSchema, DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Record from "effect/Record";
import * as Schema from "effect/Schema";

import { fromLenientJson } from "./schemaJson.ts";

/** The desktop app keeps its client settings in this file in its state directory. */
export const CLIENT_SETTINGS_FILE_NAME = "client-settings.json";

const decodeClientSettingsDocument = Schema.decodeEffect(
  fromLenientJson(Schema.Record(Schema.String, Schema.Unknown)),
);
export const SavedClientSettings = ClientSettingsSchema.mapFields(
  (fields) =>
    Record.map(fields, (field: Schema.Top, key) =>
      field.pipe(
        Schema.catchDecoding(() =>
          Effect.succeed(Option.fromUndefinedOr(DEFAULT_CLIENT_SETTINGS[key])),
        ),
      ),
    ) as unknown as typeof fields,
);
const decodeClientSettingsValue = Schema.decodeUnknownEffect(SavedClientSettings);
const decodeStrictClientSettingsValue = Schema.decodeUnknownEffect(ClientSettingsSchema);

const settingsValue = (document: Readonly<Record<string, unknown>>) =>
  Object.hasOwn(document, "settings") ? document.settings : document;

export const decodeStrictClientSettingsJson = Effect.fnUntraced(function* (raw: string) {
  return yield* decodeStrictClientSettingsValue(
    settingsValue(yield* decodeClientSettingsDocument(raw)),
  );
});

/** Decodes the file's `{ settings: {...} }` document or its flat legacy shape. */
export const decodeClientSettingsJson = Effect.fnUntraced(function* (raw: string) {
  const document = yield* decodeClientSettingsDocument(raw);
  return yield* decodeClientSettingsValue(settingsValue(document));
});
