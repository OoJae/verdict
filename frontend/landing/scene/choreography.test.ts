import { describe, expect, it } from "vitest";
import { chapterAt, heroState, mixState, OPEN, settleState, STRIKE_AT, track } from "./choreography";

describe("the settle scene", () => {
  it("01 Lock: whole and face-on, struck once at 0.18, the unit shown", () => {
    const s = settleState(0.12);
    expect(s.open).toBe(0);
    // Face-on, held a few degrees off square so the key light rakes across the face.
    expect(Math.abs(s.yaw)).toBeLessThan(0.1);
    expect(Math.abs(s.pitch)).toBeLessThan(0.1);
    expect(s.unit).toBe(1);
    expect(s.struck).toBe(0);
    expect(settleState(STRIKE_AT).press).toBe(1);
    expect(settleState(STRIKE_AT + 0.03).press).toBe(0);
    expect(settleState(0.2).struck).toBe(1);
  });

  it("02 Trade: open at 0.35 with the price labels", () => {
    const s = settleState(0.47);
    expect(s.pYes).toBeCloseTo(0.35, 6);
    expect(s.pNo).toBeCloseTo(0.35, 6);
    expect(s.open).toBeCloseTo(OPEN, 6);
    expect(s.labels).toBe(1);
    expect(s.ringOpacity).toBe(0);
  });

  it("03 Resolve: the ring draws and the bond settles", () => {
    const s = settleState(0.62);
    expect(s.ring).toBeGreaterThan(0.2);
    expect(s.ring).toBeLessThan(1);
    expect(s.ringOpacity).toBe(1);
    expect(settleState(0.7).bond).toBe(1);
  });

  it("04 Settle: NO gone, YES whole, ring closed, the Void note shown", () => {
    const s = settleState(0.97);
    expect(s.noOpacity).toBe(0);
    expect(s.pYes).toBe(1);
    expect(s.open).toBe(0);
    expect(s.ring).toBe(1);
    expect(s.voidNote).toBe(1);
    expect(s.settled).toBe(1);
    // The NO piece keeps its own cut while it sinks.
    expect(settleState(0.88).pNo).toBeCloseTo(0.35, 6);
  });

  it("maps the self-check progress points to the four chapters", () => {
    expect([0.12, 0.37, 0.62, 0.87].map(chapterAt)).toEqual([0, 1, 2, 3]);
    expect(chapterAt(1)).toBe(3);
    expect(chapterAt(-1)).toBe(0);
  });

  it("starts where the hero leaves off, so the glide between them is continuous", () => {
    const hero = heroState(0.35, 0, 0);
    const start = settleState(0);
    expect(start.yaw).toBe(hero.yaw);
    expect(start.pitch).toBe(hero.pitch);
    expect(mixState(hero, start, 0)).toEqual(hero);
    expect(mixState(hero, start, 1).open).toBe(0);
  });
});

describe("the hero", () => {
  it("sways ±8 degrees and bobs 0.02", () => {
    let maxYaw = 0;
    let maxLift = 0;
    for (let t = 0; t < 18; t += 0.01) {
      const s = heroState(0.35, t);
      maxYaw = Math.max(maxYaw, Math.abs(s.yaw - heroState(0.35, 0, 0).yaw));
      maxLift = Math.max(maxLift, Math.abs(s.lift));
    }
    expect(maxYaw).toBeCloseTo((8 * Math.PI) / 180, 3);
    expect(maxLift).toBeCloseTo(0.02, 3);
  });
});

describe("track", () => {
  it("holds before and after its keys and eases between them", () => {
    const k = [[0, 0], [1, 10]] as const;
    expect(track(k, -1)).toBe(0);
    expect(track(k, 2)).toBe(10);
    expect(track(k, 0.5)).toBe(5);
    expect(track(k, 0.25)).toBeLessThan(2.5);
  });
});
