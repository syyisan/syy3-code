import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as HostTimeZone from "./HostTimeZone.ts";

it.effect.each([
  { changed: "localtime", TZ: undefined, rereads: 1 },
  { changed: "hosts", TZ: undefined, rereads: 0 },
  { changed: "localtime", TZ: "Asia/Tokyo", rereads: 0 },
])("rereads the zone $rereads times when $changed changes (TZ: $TZ)", ({ changed, TZ, rereads }) =>
  Effect.gen(function* () {
    let deletes = 0;
    const environment = new Proxy<NodeJS.ProcessEnv>(TZ === undefined ? {} : { TZ }, {
      deleteProperty: (target, name) => {
        if (name === "TZ") deletes += 1;
        return Reflect.deleteProperty(target, name);
      },
    });
    const watched: Array<string> = [];
    const drained = yield* Deferred.make<void>();
    const fileSystem = FileSystem.layerNoop({
      watch: (path) => {
        watched.push(path);
        return Stream.make({ _tag: "Update" as const, path: changed }).pipe(
          Stream.ensuring(Deferred.succeed(drained, undefined)),
        );
      },
    });
    yield* Effect.gen(function* () {
      yield* Layer.build(HostTimeZone.layer);
      yield* Deferred.await(drained);
    }).pipe(
      Effect.provide(fileSystem),
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, environment),
    );
    expect(watched).toEqual(["/etc"]);
    expect(deletes).toBe(rereads);
    expect(environment.TZ).toBe(TZ);
  }).pipe(Effect.scoped),
);
