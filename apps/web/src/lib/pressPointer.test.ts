import { describe, expect, it } from "vite-plus/test";
import { isPressMove, trackPenPresses } from "./pressPointer";

const move = (pointerId: number, pointerType: string, buttons = 1) => ({
  pointerId,
  pointerType,
  buttons,
});

describe("isPressMove", () => {
  it.each(["mouse", "touch", "pen"])("follows a %s that moves under the press's own id", (type) => {
    expect(isPressMove({ pointerId: 4, pointerType: type }, move(4, type))).toBe(true);
    expect(isPressMove({ pointerId: 4, pointerType: type }, move(4, type, 0))).toBe(true);
  });

  it.each([
    ["mouse", 2, "mouse"],
    ["mouse", 2, "touch"],
    ["touch", 2, "touch"],
    ["touch", 2, "pen"],
    ["pen", 2, "pen"],
    ["pen", 2, "mouse"],
  ])("ignores a %s press's moves from %s pointer %s", (pressType, id, moveType) => {
    expect(isPressMove({ pointerId: 1, pointerType: pressType }, move(id, moveType))).toBe(false);
  });

  it("counts a pressed pen move toward a mouse press, as WSLg reports it", () => {
    const press = { pointerId: 1, pointerType: "mouse" };
    expect(isPressMove(press, move(2, "pen"))).toBe(true);
  });

  it("ignores a pen move with no button held", () => {
    const press = { pointerId: 1, pointerType: "mouse" };
    expect(isPressMove(press, move(2, "pen", 0))).toBe(false);
    expect(isPressMove(press, move(2, "pen", 2))).toBe(false);
  });

  it("ignores a pen that pressed on its own until it lifts", () => {
    const doc = new EventTarget() as Document;
    trackPenPresses(doc);
    const press = { pointerId: 1, pointerType: "mouse" };
    const pen = (type: string) =>
      Object.assign(new Event(type), { pointerId: 7, pointerType: "pen" });

    expect(isPressMove(press, move(7, "pen"))).toBe(true);
    doc.dispatchEvent(pen("pointerdown"));
    expect(isPressMove(press, move(7, "pen"))).toBe(false);
    doc.dispatchEvent(pen("pointercancel"));
    expect(isPressMove(press, move(7, "pen"))).toBe(true);
  });
});
