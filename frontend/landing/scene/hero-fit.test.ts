import { Group, PerspectiveCamera, Vector3 } from "three";
import { describe, expect, it } from "vitest";
import { seamFor, seamPoints } from "../../brand/seam";
import { heroState } from "./choreography";
import { FOV, RADIUS } from "./geometry";
import { heroOutline, heroShift, leftEdgeAt } from "./hero-fit";

/** The stage's own projection (stage.ts frameCamera) of a point in the seal's frame, in half-heights from the centre, y down. */
function project(p: number, x: number, y: number, z: number) {
  const pose = heroState(p, 0, 0);
  const cam = new PerspectiveCamera(FOV, 1, 0.1, 100);
  const v = (FOV * Math.PI) / 180;
  cam.position.set(0, 0, pose.frame / Math.sin(v / 2));
  cam.lookAt(0, 0, 0);
  cam.updateProjectionMatrix();
  cam.updateMatrixWorld();
  const turn = new Group();
  turn.rotation.set(pose.pitch, pose.yaw, 0, "YXZ");
  turn.updateMatrixWorld(true);
  const q = new Vector3(x, y, z).applyMatrix4(turn.matrixWorld).project(cam);
  return { x: q.x, y: -q.y };
}

describe("the hero fit", () => {
  it("projects the seal as the stage's camera does", () => {
    const outline = heroOutline(0.35);
    const minX = Math.min(...outline.map((q) => q.x));
    const maxX = Math.max(...outline.map((q) => q.x));
    // The rim's leftmost and rightmost points, by three.js, over the same circle.
    let lo = Infinity;
    let hi = -Infinity;
    for (let k = 0; k < 720; k++) {
      const a = (k / 720) * Math.PI * 2;
      for (const z of [0.11, -0.11]) {
        const q = project(0.35, RADIUS * Math.cos(a), RADIUS * Math.sin(a), z);
        lo = Math.min(lo, q.x);
        hi = Math.max(hi, q.x);
      }
    }
    expect(minX).toBeCloseTo(lo, 2);
    expect(maxX).toBeGreaterThanOrEqual(hi - 0.01);
  });

  it("includes the lifted wedge in the outline's top", () => {
    const { right } = seamPoints(seamFor(0.35));
    const open = heroState(0.35).open;
    // The wedge's top: the rim's edge round at the front face and at the bevel's foot.
    const top = Math.min(project(0.35, 0, RADIUS - 0.03 + open, 0.14).y, project(0.35, 0, RADIUS + open, 0.11).y);
    const outline = heroOutline(0.35);
    expect(Math.min(...outline.map((q) => q.y))).toBeLessThanOrEqual(top + 1e-9);
    // Without the lift the seal's own top is lower: the outline does carry the wedge.
    expect(project(0.35, 0, RADIUS, 0.11).y).toBeGreaterThan(top + 0.1);
    expect(right[1]).toBeGreaterThan(0);
  });

  it("finds the left edge at a height, and nothing above or below the seal", () => {
    const outline = heroOutline(0.35);
    const mid = leftEdgeAt(outline, 0)!;
    expect(mid).toBeLessThan(-0.5);
    expect(leftEdgeAt(outline, -5)).toBeNull();
    expect(leftEdgeAt(outline, 5)).toBeNull();
  });

  it("moves the seal so the longest line ends a gap short of the rim", () => {
    const stage = { left: 600, right: 1300, top: 100, bottom: 800 };
    const outline = heroOutline(0.35);
    const lineY = { top: 420, bottom: 480 };
    const shift = heroShift(stage, [{ left: 100, right: 760, ...lineY }], 20, 0.35, outline);
    // At the line's heights the rim, moved by the shift, sits at least 20 px past the line's end, and exactly 20 px at one of them.
    const edges = [0.25, 0.5, 0.75].map((f) => leftEdgeAt(outline, (lineY.top + 60 * f - 450) / 350)! * 350 + 950 + shift);
    expect(Math.min(...edges)).toBeCloseTo(780, 6);
    // A line above the seal sets nothing; a short line lets the seal move left, within limits.
    expect(heroShift(stage, [{ left: 100, right: 2000, top: 0, bottom: 20 }], 20, 0.35, outline)).toBe(0);
    expect(heroShift(stage, [{ left: 100, right: 200, ...lineY }], 20, 0.35, outline)).toBeCloseTo(-70, 9);
    expect(heroShift(stage, [{ left: 100, right: 5000, ...lineY }], 20, 0.35, outline)).toBeCloseTo(245, 9);
  });
});
