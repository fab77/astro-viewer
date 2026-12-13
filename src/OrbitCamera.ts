import { mat4, vec3, type ReadonlyVec3 } from "gl-matrix";

type Vec3Tuple = [number, number, number];

/**
 * Target-relative orbit camera, independent of the scene and projection.
 * Angles are radians; distance and pan offsets use the scene's world units.
 * Up is the reference zenith, not necessarily the current screen up.
 */
class OrbitCamera {
  private target: Vec3Tuple;
  private up: Vec3Tuple = [0, 0, 1];
  private heading: Vec3Tuple = [0, 1, 0];
  private distance: number;
  private azimuth = 0;
  private inclination = 0;

  constructor(target: ReadonlyVec3, up: ReadonlyVec3, distance: number,
              heading?: ReadonlyVec3) {
    this.target = OrbitCamera.copyVector(target);
    this.distance = OrbitCamera.positive(distance);
    this.setUp(up, heading);
  }

  setTarget(target: ReadonlyVec3): void {
    this.target = OrbitCamera.copyVector(target);
  }

  getTarget(): Vec3Tuple {
    return [...this.target];
  }

  /** Heading defines screen up at nadir. If absent, choose a stable tangent. */
  setUp(up: ReadonlyVec3, heading?: ReadonlyVec3): void {
    const zenith = OrbitCamera.unit(up);
    const reference = heading === undefined
      ? (Math.abs(zenith[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]) as Vec3Tuple
      : OrbitCamera.unit(heading);
    const right: Vec3Tuple = [0, 0, 0];
    vec3.cross(right, reference, zenith);
    if (Math.hypot(...right) <= 1e-12) {
      throw new RangeError("OrbitCamera heading must not be parallel to up");
    }
    const tangent: Vec3Tuple = [0, 0, 0];
    vec3.cross(tangent, zenith, OrbitCamera.unit(right));
    this.up = zenith;
    this.heading = OrbitCamera.unit(tangent);
  }

  setDistance(distance: number): void {
    this.distance = OrbitCamera.positive(distance);
  }

  getDistance(): number {
    return this.distance;
  }

  /** Inclination is measured from the reference zenith (0 = nadir). */
  setOrientation(azimuth: number, inclination: number): void {
    if (!Number.isFinite(azimuth) || !Number.isFinite(inclination) ||
        inclination < 0 || inclination > Math.PI) {
      throw new RangeError("OrbitCamera orientation must be finite, inclination in [0, PI]");
    }
    this.azimuth = azimuth % (2 * Math.PI);
    this.inclination = inclination;
  }

  getOrientation(): { azimuth: number; inclination: number } {
    return { azimuth: this.azimuth, inclination: this.inclination };
  }

  getHeading(): Vec3Tuple { return [...this.heading]; }

  orbit(deltaAzimuth: number, deltaInclination: number): void {
    if (!Number.isFinite(deltaAzimuth) || !Number.isFinite(deltaInclination)) {
      throw new RangeError("OrbitCamera orbit deltas must be finite");
    }
    this.setOrientation(this.azimuth + deltaAzimuth % (2 * Math.PI),
      Math.max(0, Math.min(Math.PI, this.inclination + deltaInclination)));
  }

  /** Translate target and eye together along the current screen axes. */
  pan(right: number, up: number): void {
    if (!Number.isFinite(right) || !Number.isFinite(up)) {
      throw new RangeError("OrbitCamera pan offsets must be finite");
    }
    const axes = this.axes();
    const target = this.getTarget();
    vec3.scaleAndAdd(target, target, axes.right, right);
    vec3.scaleAndAdd(target, target, axes.up, up);
    this.setTarget(target);
  }

  /** Multiplicative zoom: factor < 1 moves toward the target. */
  zoom(factor: number): void {
    this.setDistance(this.distance * OrbitCamera.positive(factor));
  }

  getCameraPosition(): Vec3Tuple {
    const eye = this.getTarget();
    vec3.scaleAndAdd(eye, eye, this.axes().back, this.distance);
    return eye;
  }

  /** World-to-view matrix, same convention as Camera.getCameraMatrix(). */
  getCameraMatrix(): mat4 {
    const { right, up, back } = this.axes();
    // Derive the rotation from the angles, not eye - target. This retains
    // a well-defined basis at nadir, at the opposite pole, and at short range.
    // Tuples keep the world-space arithmetic in JS double precision; only
    // the returned gl-matrix matrix uses the configured matrix array type.
    return mat4.fromValues(
      right[0], up[0], back[0], 0,
      right[1], up[1], back[1], 0,
      right[2], up[2], back[2], 0,
      -vec3.dot(right, this.target), -vec3.dot(up, this.target),
      -vec3.dot(back, this.target) - this.distance, 1
    );
  }

  private axes(): { right: Vec3Tuple; up: Vec3Tuple; back: Vec3Tuple } {
    const baseRight: Vec3Tuple = [0, 0, 0];
    vec3.cross(baseRight, this.heading, this.up);
    const horizontal: Vec3Tuple = [0, 0, 0];
    vec3.scale(horizontal, this.heading, Math.cos(this.azimuth));
    vec3.scaleAndAdd(horizontal, horizontal, baseRight, Math.sin(this.azimuth));
    const back: Vec3Tuple = [0, 0, 0];
    const screenUp: Vec3Tuple = [0, 0, 0];
    const right: Vec3Tuple = [0, 0, 0];
    const c = Math.cos(this.inclination), s = Math.sin(this.inclination);
    // Orbit away from screen-up; the target remains in the center of view.
    vec3.scale(back, this.up, c);
    vec3.scaleAndAdd(back, back, horizontal, -s);
    vec3.scale(screenUp, this.up, s);
    vec3.scaleAndAdd(screenUp, screenUp, horizontal, c);
    vec3.cross(right, screenUp, back);
    return { right, up: screenUp, back };
  }

  private static copyVector(value: ReadonlyVec3): Vec3Tuple {
    const result: Vec3Tuple = [value[0], value[1], value[2]];
    if (!result.every(Number.isFinite)) {
      throw new RangeError("OrbitCamera vector must be finite");
    }
    return result;
  }

  private static unit(value: ReadonlyVec3): Vec3Tuple {
    const result = OrbitCamera.copyVector(value);
    const length = Math.hypot(...result);
    if (!Number.isFinite(length) || length === 0) {
      throw new RangeError("OrbitCamera direction must be nonzero and finite");
    }
    return [result[0] / length, result[1] / length, result[2] / length];
  }

  private static positive(value: number): number {
    if (!Number.isFinite(value) || value <= 0) {
      throw new RangeError("OrbitCamera distance/zoom must be positive and finite");
    }
    return value;
  }
}

export default OrbitCamera;
