import { describe, it } from "@jest/globals";
import assert from "node:assert/strict";
import OrbitCamera from "../../OrbitCamera.js";
import MeshHiPSOrbitView from "./MeshHiPSOrbitView.js";
import { fovHelper } from "../hips/FoVHelper.js";

const builder = new MeshHiPSOrbitView();
const shell = { minRadius: 0.998, maxRadius: 1.002 };
const options = { aspect: 1.4, verticalFovDeg: 34, nearPlane: 1e-5, minOrder: 0, maxOrder: 13 };
function camera(distance = 0.01, tilt = 0) {
  const result = new OrbitCamera([1, 0, 0], [1, 0, 0], distance, [0, 1, 0]);
  result.setOrientation(0.7, tilt * Math.PI / 180);
  return result;
}

describe("MeshHiPSOrbitView (isolated physical 1x)", () => {
  it("reuses the radial FoV thresholds using an analytic sphere intersection at nadir", () => {
    const distance = 0.004;
    const frame = builder.compute(camera(distance), shell, options);
    const a = 17 * Math.PI / 180;
    const d = 1 + distance;
    const t = d * Math.cos(a) - Math.sqrt(1 - d*d*Math.sin(a)**2);
    const expected = 2 * Math.atan2(t*Math.sin(a), d - t*Math.cos(a)) * 180/Math.PI;
    assert.ok(Math.abs(frame.lodFoVDeg - expected) < 1e-10);
    assert.equal(frame.requestedOrder, fovHelper.getHiPSNorder(expected));
  });
  it("keeps target scale invariant under tilt while preserving each actual view", () => {
    const radial = builder.compute(camera(), shell, options);
    const tilted = builder.compute(camera(0.01, 78), shell, options);
    assert.equal(radial.lodFoVDeg, tilted.lodFoVDeg);
    assert.notDeepEqual(radial.view, tilted.view);
    assert.equal(radial.requestedOrder, tilted.requestedOrder);
  });
  it("tightens depth with safe outer-shell clearance, even for an oblique eye", () => {
    for (const tilt of [0, 55, 78]) {
      const c = camera(0.03, tilt), frame = builder.compute(c, shell, options);
      assert.ok(frame.near > options.nearPlane);
      assert.ok(frame.near < c.getDistance());
      assert.ok(frame.far >= -frame.view[14] + shell.maxRadius);
    }
  });
  it("does not clip sampled shell points inside the lateral frustum with positive clearance", () => {
    for (const tilt of [0, 55, 78]) {
      const frame = builder.compute(camera(0.03, tilt), shell, options);
      let hits = 0;
      for (let i = 0; i <= 80; i++) for (let j = 0; j < 160; j++) {
        const theta = Math.PI*i/80, phi = 2*Math.PI*j/160;
        for (const r of [shell.minRadius, 1, shell.maxRadius]) {
          const p = [r*Math.cos(theta), r*Math.sin(theta)*Math.cos(phi), r*Math.sin(theta)*Math.sin(phi), 1];
          const v = frame.view, m = frame.projection;
          const eye = [0,1,2,3].map(k => v[k]*p[0] + v[k+4]*p[1] + v[k+8]*p[2] + v[k+12]);
          const clip = [0,1,2,3].map(k => m[k]*eye[0] + m[k+4]*eye[1] + m[k+8]*eye[2] + m[k+12]*eye[3]);
          if (clip[3] <= 0 || Math.abs(clip[0]) > clip[3] || Math.abs(clip[1]) > clip[3]) continue;
          hits++;
          assert.ok(Math.abs(clip[2]) <= clip[3], "shell point clipped in depth");
        }
      }
      assert.ok(hits > 0);
    }
  });
  it("uses the explicit near fallback inside the shell and keeps the target", () => {
    const frame = builder.compute(camera(0.00005, 78), shell, options);
    assert.ok(frame.near > 0 && frame.near < 0.00005);
    assert.ok(Math.abs(frame.near - options.nearPlane) < 1e-10);
    assert.ok(frame.far > 0.00005);
  });
  it("preserves a full-shell far plane unless a local inspection depth is explicit", () => {
    const c = camera(0.01, 55);
    const full = builder.compute(c, shell, options);
    const local = builder.compute(c, shell, { ...options, inspectionFar: 0.04 });
    assert.equal(full.inspectionLimited, false);
    assert.equal(local.inspectionLimited, true);
    assert.ok(full.far > local.far && Math.abs(local.far - 0.04) < 0.0004);
    assert.equal(full.requestedOrder, local.requestedOrder);
    assert.equal(full.projection[0], local.projection[0]);
    assert.equal(full.projection[5], local.projection[5]);
  });
  it("uses the smaller viewport dimension and returns coarser LOD with zoom out", () => {
    const c = camera(0.01), portrait = builder.compute(c, shell, { ...options, aspect: 0.5 });
    const landscape = builder.compute(c, shell, options);
    assert.ok(portrait.lodFoVDeg < landscape.lodFoVDeg);
    assert.ok(portrait.requestedOrder >= landscape.requestedOrder);
    assert.ok(builder.compute(camera(0.1), shell, options).requestedOrder < landscape.requestedOrder);
    assert.equal(builder.compute(camera(10), shell, options).lodFoVDeg, 180);
  });
  it("retains existing hysteresis, fixed order and dataset order bounds", () => {
    const c = camera(0.01), frame = builder.compute(c, shell, options);
    assert.equal(builder.compute(c, shell, { ...options, currentOrder: 8 }).requestedOrder,
      fovHelper.getHiPSNorder(frame.lodFoVDeg, 8));
    assert.equal(builder.compute(c, shell, { ...options, minOrder: 10, maxOrder: 11 }).requestedOrder, 10);
    assert.equal(builder.compute(c, shell, { ...options, fixedOrder: 11 }).requestedOrder, 11);
  });
  it("rejects invalid parameters and an inspection range excluding the target", () => {
    for (const invalid of [{ aspect: 0 }, { verticalFovDeg: 180 }, { nearPlane: 0 }, { maxOrder: 14 },
      { minOrder: 11, maxOrder: 10 }, { fixedOrder: 14 }, { currentOrder: -1 }, { inspectionFar: 0.005 }]) {
      assert.throws(() => builder.compute(camera(), shell, { ...options, ...invalid }), RangeError);
    }
    assert.throws(() => builder.compute(camera(), { minRadius: 2, maxRadius: 1 }, options), RangeError);
  });
});
