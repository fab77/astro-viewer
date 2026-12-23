/*
 * AstroViewer
 * Copyright (C) Fabrizio Giordano
 * SPDX-License-Identifier: LicenseRef-AstroViewer-Dual-License
 */

import { MeshHiPSDecodePool } from './MeshHiPSDecodePool.js'
import type { MHRHPSurface } from 'astrospatial-core/mhrhp'
import type { MeshHiPSMesh, MeshHiPSTileCoord } from './MeshHiPSTypes.js'

/** Converts shared MHRHP body-fixed geometry to the existing MeshHiPS render units. */
export class MHRHPMeshParser {
  static async parse(source: ArrayBuffer, coord: MeshHiPSTileCoord): Promise<MeshHiPSMesh> {
    const mesh = await this.decode(source, coord)
    return this.toRenderMesh(mesh.worldXYZ, mesh.indices, mesh.referenceRadiusMeters)
  }

  static toRenderMesh(worldXYZ: Float64Array, indices: Uint32Array, referenceRadiusMeters: number, overrides?: Float32Array): MeshHiPSMesh {
    // Like the existing GLB terrain, use the reference radius as the unit.
    const positions = Float32Array.from(worldXYZ, value => value / referenceRadiusMeters)
    // Full N2 already supplies every normal; do not traverse faces or allocate
    // a Float64 accumulator only to overwrite every result.
    let complete = !!overrides
    if (overrides) {
      this.check(overrides.length === worldXYZ.length, 'invalid N2 diagnostic normal count')
      for (let i = 0; i < overrides.length; i += 3) {
        if (overrides[i] === 0 && overrides[i + 1] === 0 && overrides[i + 2] === 0) complete = false
        else this.check(Math.abs(Math.hypot(overrides[i], overrides[i + 1], overrides[i + 2]) - 1) <= 2e-5,
          'invalid N2 diagnostic normal')
      }
    }
    const normals = complete ? overrides!.slice() : this.computeNormals(worldXYZ, indices)
    if (overrides && !complete) {
      this.check(overrides.length === normals.length, 'invalid N2 diagnostic normal count')
      for (let i = 0; i < normals.length; i += 3) {
        if (overrides[i] !== 0 || overrides[i + 1] !== 0 || overrides[i + 2] !== 0) {
          this.check(Math.abs(Math.hypot(overrides[i], overrides[i + 1], overrides[i + 2]) - 1) <= 2e-5,
            'invalid N2 diagnostic normal')
          normals.set(overrides.subarray(i, i + 3), i)
        }
      }
    }
    this.check(positions.every(Number.isFinite) && normals.every(Number.isFinite), 'nonfinite render geometry')
    return { positions, normals, indices }
  }

  static async decode(source: ArrayBuffer, coord: MeshHiPSTileCoord, sha256?: string, signal?: AbortSignal): Promise<MHRHPSurface> {
    return MeshHiPSDecodePool.decode(source, coord, sha256, signal)
  }

  // Area-weighted geometric normals, computed before converting positions to Float32.
  // Shared-border scientific normals are not yet part of the F1.5 surface payload.
  private static computeNormals(positions: Float64Array, indices: Uint32Array): Float32Array {
    const accumulated = new Float64Array(positions.length)
    for (let i = 0; i < indices.length; i += 3) {
      const a = indices[i] * 3
      const b = indices[i + 1] * 3
      const c = indices[i + 2] * 3
      const abx = positions[b] - positions[a]
      const aby = positions[b + 1] - positions[a + 1]
      const abz = positions[b + 2] - positions[a + 2]
      const acx = positions[c] - positions[a]
      const acy = positions[c + 1] - positions[a + 1]
      const acz = positions[c + 2] - positions[a + 2]
      const nx = aby * acz - abz * acy
      const ny = abz * acx - abx * acz
      const nz = abx * acy - aby * acx
      for (const vertex of [a, b, c]) {
        accumulated[vertex] += nx
        accumulated[vertex + 1] += ny
        accumulated[vertex + 2] += nz
      }
    }
    const normals = new Float32Array(positions.length)
    for (let i = 0; i < normals.length; i += 3) {
      const length = Math.hypot(accumulated[i], accumulated[i + 1], accumulated[i + 2]) || 1
      normals[i] = accumulated[i] / length
      normals[i + 1] = accumulated[i + 1] / length
      normals[i + 2] = accumulated[i + 2] / length
    }
    return normals
  }

  private static check(condition: unknown, message: string): asserts condition {
    if (!condition) throw new Error(`MHRHP: ${message}`)
  }
}
