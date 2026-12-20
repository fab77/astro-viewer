/*
 * AstroViewer
 * Copyright (C) Fabrizio Giordano
 * SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-AstroViewer-Commercial
 *
 * AstroViewer is dual-licensed under the GNU Affero General Public License
 * version 3 and a separate commercial license.
 *
 * See LICENSE.md, LICENSE-AGPL.md, and LICENSE-COMMERCIAL.md for details.
 */

import { Healpix, Vec3 } from "astrospatial-core/healpix";
import { mat4, type ReadonlyMat4 } from "gl-matrix";

export interface RadialShell {
  /** Certified bounds on ALL geometry, in body-centred view-matrix units. */
  minRadius: number;
  maxRadius: number;
}

export interface SphericalFrustumRoot {
  order: number;
  ipix: number;
}

export interface SphericalFrustumCoverage {
  requestedOrder: number;
  order: number;
  pixels: number[];
  budgetLimited: boolean;
  queryCount: number;
}

/**
 * Conservative HEALPix NESTED coverage of a body-centred radial shell.
 * No assumptions about the camera pose, occlusion, or surface topology.
 * Input matrices use the OpenGL clip convention (-w <= x,y,z <= w).
 * Pure geometry: no WebGL, tile cache, camera state or screen-ray sampling.
 */
export default class SphericalFrustumFoV {
  // Match the existing viewer's supported FoV/LOD range.
  private static readonly MAX_ORDER = 13;
  // Angular cosine guard for double-precision plane/cap arithmetic, not a
  // substitute for certified geometry bounds or GPU rounding allowances.
  private static readonly COSINE_MARGIN = 1e-10;

  compute(view: ReadonlyMat4, projection: ReadonlyMat4, shell: RadialShell,
          requestedOrder: number, maxTiles: number,
          ownerAngularRadii?: readonly number[]): SphericalFrustumCoverage {
    return this.query(view, projection, shell, requestedOrder, maxTiles, ownerAngularRadii);
  }

  /**
   * Restrict a small verified regional forest to its published NESTED roots.
   * Bound the complete descendant set before visiting it; cap each root by
   * the actual descendant centres, then use the same inclusive multi-disc
   * query as the global path. No sampled screen rays or DEM intersections.
   * A large regional forest may deliberately stay at a coarser uniform order.
   */
  computeRegional(view: ReadonlyMat4, projection: ReadonlyMat4, shell: RadialShell,
                  requestedOrder: number, maxTiles: number,
                  ownerAngularRadii: readonly number[],
                  roots: readonly SphericalFrustumRoot[]): SphericalFrustumCoverage {
    const rootOrder = roots[0]?.order;
    if (!Number.isInteger(requestedOrder) || requestedOrder < 0 || requestedOrder > SphericalFrustumFoV.MAX_ORDER ||
        !Number.isSafeInteger(maxTiles) || maxTiles < 12 || !roots.length || roots.length > maxTiles ||
        !Number.isInteger(rootOrder) || rootOrder < 0 || rootOrder > requestedOrder ||
        roots.some(root => root.order !== rootOrder || !Number.isSafeInteger(root.ipix) ||
          root.ipix < 0 || root.ipix >= 12 * 4 ** rootOrder) ||
        new Set(roots.map(root => root.ipix)).size !== roots.length ||
        ownerAngularRadii.length !== requestedOrder + 1 ||
        ownerAngularRadii.some(r => !Number.isFinite(r) || r < 0 || r > Math.PI)) {
      throw new RangeError("Invalid regional spherical frustum scope");
    }
    let targetOrder = requestedOrder;
    while (roots.length * 4 ** (targetOrder - rootOrder) > maxTiles) targetOrder--;
    const rootHealpix = new Healpix(2 ** rootOrder);

    let queryCount = 0;
    let order = targetOrder;
    const results: Array<{ root: SphericalFrustumRoot; coverage: SphericalFrustumCoverage }> = [];
    // Preserve the maximum finer-owner padding at the budget-limited order.
    const padding = ownerAngularRadii.slice(0, targetOrder + 1);
    padding[targetOrder] = Math.max(...ownerAngularRadii.slice(targetOrder));
    for (const root of roots) {
      const center = rootHealpix.pix2vec(root.ipix);
      let radius = 0;
      for (let o = rootOrder; o <= targetOrder; o++) {
        const healpix = new Healpix(2 ** o);
        const count = 4 ** (o - rootOrder);
        for (let pixel = root.ipix * count; pixel < (root.ipix + 1) * count; pixel++) {
          const v = healpix.pix2vec(pixel);
          radius = Math.max(radius, Math.acos(Math.max(-1, Math.min(1, center.dot(v)))));
        }
      }
      const coverage = this.query(view, projection, shell, targetOrder, maxTiles, padding,
        { normal: center, radius: Math.min(Math.PI, radius + 1e-7) });
      queryCount += coverage.queryCount;
      if (coverage.pixels.length) order = Math.min(order, Math.max(rootOrder, coverage.order));
      results.push({ root, coverage });
    }
    const pixels = new Set<number>();
    for (const { root, coverage } of results) {
      if (coverage.order < rootOrder) {
        const ancestor = Math.floor(root.ipix / 4 ** (rootOrder - coverage.order));
        if (coverage.pixels.includes(ancestor)) {
          // This branch can only occur when the common order is rootOrder.
          pixels.add(root.ipix);
        }
        continue;
      }
      const rootScale = 4 ** (coverage.order - rootOrder);
      for (const pixel of coverage.pixels) {
        if (Math.floor(pixel / rootScale) !== root.ipix) continue;
        pixels.add(Math.floor(pixel / 4 ** (coverage.order - order)));
      }
    }
    return { requestedOrder, order, pixels: [...pixels].sort((a,b) => a-b),
      budgetLimited: order < requestedOrder, queryCount };
  }

  private query(view: ReadonlyMat4, projection: ReadonlyMat4, shell: RadialShell,
                requestedOrder: number, maxTiles: number, ownerAngularRadii?: readonly number[],
                scope?: { normal: Vec3; radius: number }): SphericalFrustumCoverage {
    if (!Number.isInteger(requestedOrder) || requestedOrder < 0 ||
        requestedOrder > SphericalFrustumFoV.MAX_ORDER) {
      throw new RangeError("Unsupported spherical frustum order");
    }
    if (!Number.isSafeInteger(maxTiles) || maxTiles < 12) {
      throw new RangeError("Spherical frustum budget must allow at least 12 root tiles");
    }
    if (!Number.isFinite(shell.minRadius) || !Number.isFinite(shell.maxRadius) ||
        shell.minRadius <= 0 || shell.maxRadius < shell.minRadius) {
      throw new RangeError("Invalid radial shell");
    }
    // Optional angular envelopes around the centre of each owning pixel,
    // in radians, indexed by Order 0..requestedOrder. They cover the actual
    // geometry (including any FEATURE and temporary repairs), not just its
    // nominal HEALPix region. Preserve the legacy nominal-region query when
    // they are omitted. Suffix maxima make radii nonincreasing with Order:
    // a finer candidate must have an ancestor in every coarser query, even
    // when an inherited FEATURE is wider than its parent's own envelope.
    const padding = new Array<number>(requestedOrder + 1).fill(0);
    if (ownerAngularRadii !== undefined) {
      if (ownerAngularRadii.length !== requestedOrder + 1) {
        throw new RangeError("Missing spherical frustum owner bounds");
      }
      let maximum = 0;
      for (let o = requestedOrder; o >= 0; o--) {
        const radius = ownerAngularRadii[o];
        if (!Number.isFinite(radius) || radius < 0 || radius > Math.PI) {
          throw new RangeError("Invalid spherical frustum owner bound");
        }
        maximum = Math.max(maximum, radius);
        padding[o] = maximum;
      }
    }
    const caps = this.getCaps(view, projection, shell);
    if (caps === undefined) {
      return { requestedOrder, order: requestedOrder, pixels: [], budgetLimited: false, queryCount: 0 };
    }

    let order = 0;
    let queryCount = 0;
    let pixels: number[] = [];
    let upperBound = 12;
    for (;;) {
      // fact=1 is inclusive, with no deeper oversampling. In the current
      // core traversal, rejected ancestors are not visited at finer orders;
      // every accepted fine pixel therefore descends from a coarse result.
      // Advance directly to the finest order whose entire possible expansion
      // fits the budget. The first bound is the complete set of 12 roots.
      while (order < requestedOrder && 4 * upperBound <= maxTiles) {
        order++;
        upperBound *= 4;
      }
      // If a point in an owner's cone meets a frustum cap, the owner centre
      // is at most the cone radius farther away (spherical triangle inequality).
      // Omit vacuous full-sphere constraints, rather than wrapping past pi.
      const normals: Vec3[] = [];
      const radii: number[] = [];
      for (let i = 0; i < caps.radii.length; i++) {
        const radius = caps.radii[i] + padding[order];
        if (radius < Math.PI) {
          normals.push(caps.normals[i]);
          radii.push(radius);
        }
      }
      if (scope && scope.radius < Math.PI) {
        normals.push(scope.normal);
        radii.push(scope.radius);
      }
      pixels = new Healpix(2 ** order).queryMultiDisc(normals, radii, 1).toArray();
      queryCount++;
      if (pixels.length > upperBound || pixels.length > maxTiles) {
        throw new Error("HEALPix inclusive hierarchy/budget invariant violated");
      }
      if (pixels.length === 0) {
        return { requestedOrder, order: requestedOrder, pixels, budgetLimited: false, queryCount };
      }
      if (order === requestedOrder || 4 * pixels.length > maxTiles) {
        return { requestedOrder, order, pixels, budgetLimited: order < requestedOrder, queryCount };
      }
      upperBound = pixels.length;
    }
  }

  private getCaps(view: ReadonlyMat4, projection: ReadonlyMat4, shell: RadialShell):
      { normals: Vec3[]; radii: number[] } | undefined {
    if (view.length !== 16 || projection.length !== 16 ||
        !Array.from(view).every(Number.isFinite) || !Array.from(projection).every(Number.isFinite)) {
      throw new RangeError("Invalid spherical frustum matrices");
    }
    // A JS number tuple keeps the product in double precision, without
    // changing gl-matrix's global array type or any existing camera state.
    const clip: mat4 = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    mat4.multiply(clip, projection, view);
    const determinant = mat4.determinant(clip);
    if (!Array.from(clip).every(Number.isFinite) || !Number.isFinite(determinant) || determinant === 0) {
      throw new RangeError("Invalid or singular clip transform");
    }

    const normals: Vec3[] = [];
    const radii: number[] = [];
    // Each clip half-space is row(3) +/- row(axis) of P*V.
    for (let axis = 0; axis < 3; axis++) {
      for (const sign of [-1, 1]) {
        const x = clip[3] + sign * clip[axis];
        const y = clip[7] + sign * clip[4 + axis];
        const z = clip[11] + sign * clip[8 + axis];
        const d = clip[15] + sign * clip[12 + axis];
        const length = Math.hypot(x, y, z);
        if (length === 0) {
          // E.g. the redundant far plane of an infinite perspective matrix.
          if (d < 0) return undefined;
          continue;
        }
        const offset = d / length;
        // p = r*u. For every point satisfying n.p + d >= 0,
        // n.u >= min(-offset/rMin, -offset/rMax). Each cap is necessary,
        // not jointly sufficient: different planes can admit different r.
        const threshold = Math.min(-offset / shell.minRadius, -offset / shell.maxRadius)
          - SphericalFrustumFoV.COSINE_MARGIN;
        if (threshold > 1) return undefined;
        if (threshold <= -1) continue;
        normals.push(new Vec3(x / length, y / length, z / length));
        radii.push(Math.acos(threshold));
      }
    }
    return { normals, radii };
  }
}
