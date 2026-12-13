/*
 * AstroViewer
 * Copyright (C) Fabrizio Giordano
 * SPDX-License-Identifier: LicenseRef-AstroViewer-Dual-License
 */

import { mat4 } from "gl-matrix";
import type OrbitCamera from "../../OrbitCamera.js";
import type { RadialShell } from "../../SphericalFrustumFoV.js";
import { fovHelper } from "../hips/FoVHelper.js";

export interface MeshHiPSOrbitViewOptions {
  aspect: number;
  verticalFovDeg: number;
  nearPlane: number;
  minOrder: number;
  maxOrder: number;
  currentOrder?: number;
  fixedOrder?: number;
  /** Optional, explicit inspection depth in body-centred scene units. */
  inspectionFar?: number;
}

export interface MeshHiPSOrbitFrame {
  view: mat4;
  projection: mat4;
  near: number;
  far: number;
  inspectionLimited: boolean;
  /** Radial-equivalent target scale, not the angular coverage of the frustum. */
  lodFoVDeg: number;
  requestedOrder: number;
}

/** Physical 1x orbital projection and target-scale LOD, before visibility selection.
 * Camera and shell must already be in the same body-centred coordinate system.
 * Does not assume opaque terrain or use a radial horizon as a clipping plane.
 */
export default class MeshHiPSOrbitView {
  compute(camera: OrbitCamera, shell: RadialShell, options: MeshHiPSOrbitViewOptions): MeshHiPSOrbitFrame {
    const { aspect, verticalFovDeg, nearPlane, minOrder, maxOrder, currentOrder, fixedOrder, inspectionFar } = options;
    if (![aspect, verticalFovDeg, nearPlane, shell.minRadius, shell.maxRadius].every(Number.isFinite) ||
        aspect <= 0 || verticalFovDeg <= 0 || verticalFovDeg >= 180 || nearPlane <= 0 ||
        shell.minRadius <= 0 || shell.maxRadius < shell.minRadius ||
        !Number.isInteger(minOrder) || !Number.isInteger(maxOrder) || minOrder < 0 || maxOrder > 13 || minOrder > maxOrder ||
        (fixedOrder !== undefined && (!Number.isInteger(fixedOrder) || fixedOrder < minOrder || fixedOrder > maxOrder)) ||
        (currentOrder !== undefined && (!Number.isInteger(currentOrder) || currentOrder < minOrder || currentOrder > maxOrder))) {
      throw new RangeError("Invalid MeshHiPS orbital projection or LOD options");
    }
    const target = camera.getTarget();
    const radius = Math.hypot(...target);
    const distance = camera.getDistance();
    const view = camera.getCameraMatrix();
    const targetDepth = -(view[2]*target[0] + view[6]*target[1] + view[10]*target[2] + view[14]);
    if (!(radius > 0) || !Number.isFinite(radius) || !(targetDepth > 0) || !Number.isFinite(targetDepth) ||
        !Array.from(view).every(Number.isFinite)) throw new RangeError("Invalid orbital target depth or radius");

    const halfY = verticalFovDeg * Math.PI / 360;
    const tanY = Math.tan(halfY), tanX = aspect * tanY;
    // Same sphere/plane clearance principle as MeshHiPS.meshProjection. An
    // additional Euclidean clearance works when the camera is oblique and
    // the outer sphere crosses the plane through the eye.
    const extent = shell.maxRadius * Math.hypot(view[2], view[6], view[10]);
    const centerDepth = -view[14];
    const eyeRadius = Math.hypot(...camera.getCameraPosition());
    const margin = 16 * 2 ** -23 * Math.max(1, Math.abs(centerDepth), extent, eyeRadius);
    const axialClearance = centerDepth - extent - margin;
    const coneClearance = (eyeRadius - shell.maxRadius - margin) / Math.hypot(1, tanX, tanY);
    const clearance = Math.max(axialClearance, coneClearance);
    // No positive shell clearance is guaranteed for an eye within the shell.
    // Use a small explicit near plane then; do not claim collision-free view.
    const near = Math.min(targetDepth * 0.25, clearance > 0 ? clearance * 0.5 : nearPlane);
    const fullFar = Math.max(centerDepth + extent + margin, targetDepth + margin);
    if (inspectionFar !== undefined && (!Number.isFinite(inspectionFar) || inspectionFar <= targetDepth)) {
      throw new RangeError("Inspection far plane must be beyond the target");
    }
    const inspectionLimited = inspectionFar !== undefined && inspectionFar < fullFar;
    const far = inspectionLimited ? inspectionFar! : fullFar * 1.01;
    if (!(near > 0 && far > near && Number.isFinite(far))) throw new RangeError("Invalid orbital clipping interval");
    let projection = mat4.perspective(mat4.create(), halfY * 2, aspect, near, far);
    let encodedFar = projection[14] / (projection[10] + 1);
    if (projection[10] === -1) encodedFar = Infinity;
    if (!inspectionLimited && encodedFar < fullFar) {
      // A rounded Float32 finite far plane must not silently clip the shell.
      projection = mat4.perspective(mat4.create(), halfY * 2, aspect, near, Infinity);
      encodedFar = Infinity;
    }
    const encodedNear = projection[14] / (projection[10] - 1);
    if (!Array.from(projection).every(Number.isFinite) || !(encodedNear > 0 && encodedNear < targetDepth) ||
        !(encodedFar > targetDepth) || (inspectionLimited && (!Number.isFinite(encodedFar) || Math.abs(encodedFar/far - 1) > 0.01))) {
      throw new RangeError("Orbital clipping interval cannot be represented safely");
    }

    // Analytic radial-equivalent FoV at the orbit target. At nadir this is
    // the same angular span used by SphereFoV on the target-radius sphere.
    // Under tilt it is only a target-scale proxy; coverage is computed from
    // the actual six planes by SphericalFrustumFoV, never from this angle.
    const half = Math.atan(Math.min(tanX, tanY));
    const limb = (1 + distance / radius) * Math.sin(half);
    const lodFoVDeg = limb > 1 ? 180 : Math.max(1e-6, 2 * (Math.asin(limb) - half) * 180 / Math.PI);
    const requestedOrder = fixedOrder ?? Math.max(minOrder, Math.min(maxOrder, fovHelper.getHiPSNorder(lodFoVDeg, currentOrder)));
    return { view, projection, near: encodedNear, far: encodedFar, inspectionLimited, lodFoVDeg, requestedOrder };
  }
}
