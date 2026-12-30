// @effect-diagnostics nodeBuiltinImport:off -- Event-driven fake of the session bus transport.
import * as NodeEvents from "node:events";
import { assert, beforeEach, it } from "@effect/vitest";
import { DBusError, Message, MessageType, Variant } from "dbus-next";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

const bus = vi.hoisted(() => ({
  properties: {} as Record<string, unknown>,
  owners: {} as Record<string, number>,
  disconnects: 0,
  unreachable: false,
}));

class FakeBus extends NodeEvents.EventEmitter {
  constructor() {
    super();
    if (bus.unreachable) queueMicrotask(() => this.emit("error", new Error("ECONNREFUSED")));
  }
  async call(message: Message) {
    if (bus.unreachable) return new Promise<never>(() => {});
    const key = String(message.body.at(-1));
    const value = message.member === "Get" ? bus.properties[key] : bus.owners[key];
    if (value === undefined) throw new DBusError("org.freedesktop.DBus.Error.ServiceUnknown", "");
    return new Message({
      type: MessageType.METHOD_RETURN,
      replySerial: "1",
      body: [message.member === "Get" ? new Variant("v", value) : value],
    });
  }
  disconnect() {
    bus.disconnects += 1;
  }
}
vi.mock("dbus-next", async (importOriginal) => ({
  ...(await importOriginal<typeof import("dbus-next")>()),
  sessionBus: () => new FakeBus(),
}));

import { linuxTrayHostAvailable, linuxTrayIconRegistered } from "./LinuxTrayHost.ts";

beforeEach(() => {
  bus.properties = {};
  bus.owners = {};
  bus.disconnects = 0;
  bus.unreachable = false;
});

it.effect("needs a host behind the watcher, not only the watcher", () =>
  Effect.gen(function* () {
    assert.isFalse(yield* linuxTrayHostAvailable);
    bus.properties = { IsStatusNotifierHostRegistered: false };
    assert.isFalse(yield* linuxTrayHostAvailable);
    bus.properties = { IsStatusNotifierHostRegistered: true };
    assert.isTrue(yield* linuxTrayHostAvailable);
    bus.unreachable = true;
    assert.isFalse(yield* linuxTrayHostAvailable);
    assert.equal(bus.disconnects, 4);
  }),
);

it.effect.each([
  { item: ":1.7/org/ayatana/NotificationItem/app", owner: process.pid, registered: true },
  { item: ":1.7", owner: process.pid, registered: true },
  { item: ":1.7/StatusNotifierItem", owner: process.pid + 1, registered: false },
])("finds this process's icon in $item: $registered", ({ item, owner, registered }) =>
  Effect.gen(function* () {
    bus.properties = { RegisteredStatusNotifierItems: [":1.99/gone", item] };
    bus.owners = { ":1.7": owner };
    assert.equal(yield* linuxTrayIconRegistered, registered);
  }),
);
