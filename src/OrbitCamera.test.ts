import { describe, it } from "@jest/globals";
import assert from "node:assert/strict";
import { mat4, vec3 } from "gl-matrix";
import OrbitCamera from "./OrbitCamera.js";

function close(actual: ArrayLike<number>, expected: ArrayLike<number>, tolerance = 1e-6): void {
  assert.equal(actual.length, expected.length);
  for (let i = 0; i < actual.length; i++) {
    assert.ok(Math.abs(actual[i] - expected[i]) <= tolerance,
      `component ${i}: ${actual[i]} != ${expected[i]}`);
  }
}

describe("OrbitCamera (isolated target-relative navigation)", () => {
  it("matches the nadir lookAt convention for a translated target", () => {
    const camera = new OrbitCamera([1, 2, 3], [0, 0, 1], 4, [0, 1, 0]);
    close(camera.getCameraPosition(), [1, 2, 7]);
    close(camera.getCameraMatrix(), mat4.lookAt(mat4.create(), [1, 2, 7], [1, 2, 3], [0, 1, 0]));
  });

  it("preserves the historical viewer-mixed yaw/pitch perspective convention", () => {
    const target: [number, number, number] = [0.2, 0.3, -0.5];
    const distance = 3.2;
    const camera = new OrbitCamera(target, [0, 1, 0], distance, [0, 0, -1]);
    for (const [yaw, pitch] of [[-0.65, 0.35], [0.8, -0.5], [2, 0]]) {
      const cp = Math.cos(pitch);
      // Original viewer-mixed/main.js draw() eye equation; away from poles.
      const eye: [number, number, number] = [
        target[0] + Math.sin(yaw) * cp * distance,
        target[1] + Math.sin(pitch) * distance,
        target[2] + Math.cos(yaw) * cp * distance
      ];
      camera.setOrientation(-yaw, Math.PI / 2 - pitch);
      close(camera.getCameraPosition(), eye);
      close(camera.getCameraMatrix(), mat4.lookAt(mat4.create(), eye, target, [0, 1, 0]));
    }
  });

  it("keeps the target centered and preserves distance in oblique poses", () => {
    const camera = new OrbitCamera([0.7, -0.5, 0.3], [1, 2, 3], 0.02);
    for (const azimuth of [0, 0.4, Math.PI, 5.2]) {
      for (const inclination of [0, 0.5, Math.PI / 2, 2.2, Math.PI]) {
        camera.setOrientation(azimuth, inclination);
        const eye = camera.getCameraPosition();
        assert.ok(Math.abs(vec3.distance(eye, camera.getTarget()) - 0.02) < 1e-12);
        const view = camera.getCameraMatrix();
        close(vec3.transformMat4([0, 0, 0], camera.getTarget(), view), [0, 0, -0.02]);
        close(vec3.transformMat4([0, 0, 0], eye, view), [0, 0, 0]);
        const inverse = mat4.invert(mat4.create(), view);
        assert.ok(inverse);
        close([inverse[12], inverse[13], inverse[14]], eye);
        assert.ok(Math.abs(mat4.determinant(view) - 1) < 1e-6);
      }
    }
  });

  it("orbits with the expected azimuth and inclination convention", () => {
    const camera = new OrbitCamera([0, 0, 0], [0, 0, 1], 2, [0, 1, 0]);
    camera.setOrientation(0, Math.PI / 2);
    close(camera.getCameraPosition(), [0, -2, 0]);
    camera.orbit(Math.PI / 2, 0);
    close(camera.getCameraPosition(), [-2, 0, 0]);
    camera.orbit(0, -100);
    close(camera.getCameraPosition(), [0, 0, 2]);
    camera.orbit(0, 100);
    close(camera.getCameraPosition(), [0, 0, -2]);
  });

  it("pans in the rotated view plane without altering the eye-target offset", () => {
    const camera = new OrbitCamera([1, 2, 3], [0, 0, 1], 2);
    camera.setOrientation(0.7, 0.8);
    const oldEye = camera.getCameraPosition(), oldTarget = camera.getTarget();
    const oldView = camera.getCameraMatrix();
    camera.pan(0.4, -0.2);
    close(vec3.transformMat4([0, 0, 0], camera.getTarget(), oldView), [0.4, -0.2, -2]);
    close(vec3.subtract([0, 0, 0], camera.getCameraPosition(), camera.getTarget()),
      vec3.subtract([0, 0, 0], oldEye, oldTarget));
    close(vec3.transformMat4([0, 0, 0], camera.getTarget(), camera.getCameraMatrix()), [0, 0, -2]);
  });

  it("zooms by a factor, preserving target and orientation", () => {
    const camera = new OrbitCamera([1, 2, 3], [0, 0, 1], 2);
    camera.setOrientation(1.2, 0.9);
    const offset = vec3.subtract([0, 0, 0], camera.getCameraPosition(), camera.getTarget());
    camera.zoom(0.25);
    assert.equal(camera.getDistance(), 0.5);
    close(camera.getTarget(), [1, 2, 3]);
    close(vec3.subtract([0, 0, 0], camera.getCameraPosition(), camera.getTarget()),
      vec3.scale([0, 0, 0], offset, 0.25));
    camera.zoom(4);
    assert.equal(camera.getDistance(), 2);
  });

  it("supports arbitrary up and explicit heading without aliasing state", () => {
    const target: [number, number, number] = [1, 2, 3];
    const up: [number, number, number] = [0, 10, 0];
    const camera = new OrbitCamera(target, up, 2, [0, 0, 3]);
    target[0] = 100;
    up[1] = 0;
    camera.getTarget()[1] = 200;
    camera.getCameraPosition()[2] = 300;
    camera.getCameraMatrix()[0] = 123;
    close(camera.getTarget(), [1, 2, 3]);
    close(camera.getCameraPosition(), [1, 4, 3]);
    close(camera.getCameraMatrix(), mat4.lookAt(mat4.create(), [1, 4, 3], [1, 2, 3], [0, 0, 1]));
    camera.setUp([0, 1, 0]);
    close(camera.getCameraPosition(), [1, 4, 3]);
    camera.setTarget([4, 5, 6]);
    close(camera.getCameraPosition(), [4, 7, 6]);
  });

  it("retains a valid rotation at small normalized planetary distances", () => {
    const camera = new OrbitCamera([1, 0, 0], [1, 0, 0], 1e-8, [0, 1, 0]);
    camera.setOrientation(0.3, 0.5);
    const view = camera.getCameraMatrix();
    assert.ok(Math.abs(mat4.determinant(view) - 1) < 1e-6);
    assert.ok(Math.abs(vec3.distance(camera.getCameraPosition(), camera.getTarget()) - 1e-8) < 1e-15);
    // The global Float32 view translation is not certified at this scale.
  });

  it("rejects invalid input without changing the last valid pose", () => {
    const camera = new OrbitCamera([1, 2, 3], [0, 0, 1], 2);
    camera.setOrientation(1, 0.5);
    const before = camera.getCameraMatrix();
    assert.throws(() => camera.setTarget([NaN, 0, 0]), RangeError);
    assert.throws(() => camera.setUp([0, 0, 0]), RangeError);
    assert.throws(() => camera.setUp([1, 0, 0], [2, 0, 0]), RangeError);
    assert.throws(() => camera.setDistance(0), RangeError);
    assert.throws(() => camera.setOrientation(0, Math.PI + 1), RangeError);
    assert.throws(() => camera.orbit(NaN, 0), RangeError);
    assert.throws(() => camera.pan(0, Infinity), RangeError);
    assert.throws(() => camera.zoom(-1), RangeError);
    close(camera.getCameraMatrix(), before, 0);
    assert.throws(() => new OrbitCamera([0, 0, 0], [0, 0, 1], Infinity), RangeError);
  });
});
