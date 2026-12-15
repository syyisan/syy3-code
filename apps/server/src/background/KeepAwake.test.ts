import * as HostProcess from "@t3tools/shared/HostProcess";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FfiRs from "ffi-rs";

import * as KeepAwake from "./KeepAwake.ts";
import {
  ES_CONTINUOUS,
  ES_CONTINUOUS_SYSTEM_REQUIRED,
  NativeBinding,
  holdWindowsSleepInhibitorNative,
} from "./windowsKeepAwake.ts";

describe("KeepAwake.holdWhileWanted", () => {
  it.effect("keeps one hold across a gap shorter than the grace and releases after it", () =>
    Effect.gen(function* () {
      const wanted = yield* Queue.unbounded<boolean>();
      const transitions = yield* Queue.unbounded<"held" | "released">();
      const hold = Effect.acquireRelease(Queue.offer(transitions, "held"), () =>
        Queue.offer(transitions, "released"),
      ).pipe(Effect.andThen(Effect.never), Effect.scoped);
      yield* KeepAwake.holdWhileWanted(Stream.fromQueue(wanted), hold, "60 seconds").pipe(
        Effect.forkScoped,
      );

      yield* Queue.offer(wanted, true);
      expect(yield* Queue.take(transitions)).toBe("held");

      yield* Queue.offer(wanted, false);
      yield* TestClock.adjust("30 seconds");
      yield* Queue.offer(wanted, true);
      yield* TestClock.adjust("120 seconds");
      expect(yield* Queue.size(transitions)).toBe(0);

      yield* Queue.offer(wanted, false);
      yield* TestClock.adjust("120 seconds");
      expect(yield* Queue.take(transitions)).toBe("released");
      expect(yield* Queue.size(transitions)).toBe(0);
    }),
  );
});

describe("KeepAwake.inhibitorCommand", () => {
  it("runs PowerShell by its System32 path on Windows", () => {
    expect(
      KeepAwake.inhibitorCommand("win32", 1, false, { SYSTEMROOT: String.raw`D:\Windows` })
        ?.command,
    ).toBe(String.raw`D:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`);
  });
});

describe("holdWindowsSleepInhibitorNative", () => {
  const binding = (calls: Array<number>, result: (flags: number) => number) =>
    ({
      DataType: FfiRs.DataType,
      load: ({ paramsValue }: { readonly paramsValue: ReadonlyArray<number> }) => {
        calls.push(paramsValue[0]!);
        return result(paramsValue[0]!);
      },
    }) as unknown as typeof FfiRs;

  it.effect(
    "holds until interrupted, then clears it; a rejected hold falls back without clearing",
    () =>
      Effect.gen(function* () {
        const calls: Array<number> = [];
        const acquired = yield* Deferred.make<void>();
        const fiber = yield* holdWindowsSleepInhibitorNative().pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(
            NativeBinding,
            binding(calls, () => {
              Deferred.doneUnsafe(acquired, Effect.void);
              return ES_CONTINUOUS;
            }),
          ),
          Effect.forkScoped,
        );
        yield* Deferred.await(acquired);
        yield* Fiber.interrupt(fiber);
        expect(calls).toEqual([ES_CONTINUOUS_SYSTEM_REQUIRED, ES_CONTINUOUS]);

        const rejected: Array<number> = [];
        const held = yield* holdWindowsSleepInhibitorNative().pipe(
          Effect.provideService(HostProcess.Platform, "win32"),
          Effect.provideService(
            NativeBinding,
            binding(rejected, () => 0),
          ),
        );
        expect(held).toBe(false);
        expect(rejected).toEqual([ES_CONTINUOUS_SYSTEM_REQUIRED]);
      }),
  );
});
