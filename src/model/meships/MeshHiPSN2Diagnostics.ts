/*
 * AstroViewer
 * Copyright (C) Fabrizio Giordano
 * SPDX-License-Identifier: LicenseRef-AstroViewer-Dual-License
 */
import { decodeN3 } from 'astrospatial-core/mhrhp'
import type { MHRHPDisplayMesh, MHRHPDisplayTile, MHRHPSurface, MHRHPTileCoordinate } from 'astrospatial-core/mhrhp'

export type N2Mode = 'border' | 'full'
export interface N2Asset {
  order: number
  ipix: number
  file: string
  sha256: string
  sourceTileSha256: string
  vertexCount: number
  encoding?: 'float32xyz-le' | 'oct16-le'
  exaggeration: number
}
export interface N2Source {
  mode: N2Mode
  normals: Float32Array
}

/** Opt-in, single-hit N2/N3 diagnostic. Geometry and seam proofs stay unchanged. */
export class MeshHiPSN2Diagnostics {
  private static readonly shaPattern = /^[a-f0-9]{64}$/
  // Historical N2 inheritance identity/envelope, NOT a seam tolerance.
  private static readonly positionTolerance = 0.001

  static async sha256(data: ArrayBuffer): Promise<string> {
    return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', data)),
      v => v.toString(16).padStart(2, '0')).join('')
  }

  static async readIndex(baseUrl: string, expectedSha: string, nativeManifest: ArrayBuffer,
    leafOrder: number, signal: AbortSignal, adaptiveCount?: number): Promise<Map<string, N2Asset>> {
    if (!this.shaPattern.test(expectedSha)) throw new Error('N2 diagnostic index SHA required')
    const response = await fetch(baseUrl + 'normals/normals.json', { signal })
    if (!response.ok) throw new Error(`N2 diagnostic index HTTP ${response.status}`)
    const bytes = await response.arrayBuffer()
    if (await this.sha256(bytes) !== expectedSha) throw new Error('N2 diagnostic index SHA mismatch')
    const index = JSON.parse(new TextDecoder().decode(bytes))
    if (index.schema !== (adaptiveCount === undefined ? 'MHRHP-N3-EXPERIMENTAL-v1' : 'MHRHP-N3-ADAPTIVE-REGION-v1') || index.algorithm !== 'N2-shared-tangent-fit' ||
      (index.encoding !== 'float32xyz-le' && !(adaptiveCount !== undefined && index.encoding === 'oct16-le')) || index.normalReferenceOrder !== leafOrder ||
      index.sourceManifestSha256 !== await this.sha256(nativeManifest) ||
      !Array.isArray(index.exaggerations) || index.exaggerations.length !== 1 || index.exaggerations[0] !== 1 ||
      !Array.isArray(index.tiles) || index.tiles.length !== (adaptiveCount ?? 4 * (4 ** (leafOrder + 1) - 1))) {
      throw new Error('N2 diagnostic index does not match the complete native pyramid')
    }
    const records = new Map<string, N2Asset>()
    for (const r of index.tiles as N2Asset[]) {
      const key = `${r.order}/${r.ipix}`
      if (!Number.isInteger(r.order) || r.order < 0 || r.order > leafOrder || r.order > 9 ||
        !Number.isSafeInteger(r.ipix) || r.ipix < 0 || r.ipix >= 12 * 4 ** r.order ||
        r.exaggeration !== 1 || r.file !== `E2/Norder${r.order}/Dir${Math.floor(r.ipix / 10000) * 10000}/Npix${r.ipix}.nrm` ||
        !this.shaPattern.test(r.sha256) || !this.shaPattern.test(r.sourceTileSha256) ||
        !Number.isSafeInteger(r.vertexCount) || r.vertexCount <= 0 || records.has(key)) {
        throw new Error('N2 diagnostic invalid tile record')
      }
      records.set(key, { ...r, encoding: index.encoding })
    }
    return records
  }

  static async load(url: string, record: N2Asset, surface: MHRHPSurface,
    sourceSha: string, signal: AbortSignal): Promise<Float32Array> {
    if (record.sourceTileSha256 !== sourceSha || record.vertexCount !== surface.vertexCount ||
      surface.rayOffsets.length !== surface.vertexCount + 1 || surface.rayOffsets.some((v, i) => v !== i)) {
      throw new Error('N2 diagnostic requires the exact single-hit geometry')
    }
    const response = await fetch(url, { signal })
    if (!response.ok) throw new Error(`N2 diagnostic sidecar HTTP ${response.status}`)
    const bytes = await response.arrayBuffer()
    if (await this.sha256(bytes) !== record.sha256) throw new Error('N2 diagnostic sidecar SHA mismatch')
    return decodeN3(bytes, { order: surface.order, ipix: surface.ipix, exaggeration: 1,
      sourceTileSha256: sourceSha, vertexCount: surface.vertexCount, encoding: record.encoding })
  }

  private static border(uv: readonly number[], lattice: number): boolean {
    return uv.some(v => v === 0 || v === lattice)
  }

  /** Zero triples mean keep local normals; validated N3 triples are unit vectors. */
  static original(surface: MHRHPSurface, source: N2Source): Float32Array {
    if (source.normals.length !== surface.vertexCount * 3 || surface.rayCoordinates.length !== surface.vertexCount ||
      surface.rayOffsets.length !== surface.vertexCount + 1 || surface.rayOffsets.some((v, i) => v !== i)) {
      throw new Error('N2 diagnostic single-hit vertex mismatch')
    }
    if (source.mode === 'full') return source.normals
    const result = new Float32Array(source.normals.length)
    surface.rayCoordinates.forEach((uv, i) => {
      if (this.border(uv, surface.lattice)) result.set(source.normals.subarray(3 * i, 3 * i + 3), 3 * i)
    })
    return result
  }

  private static key(p: readonly number[]): string {
    const r = Math.hypot(...p)
    return p.map(v => Math.round(v / r * 1e10)).join(':')
  }

  /** Run in the existing seam worker, after its geometry gate. Use only actual
   * fine-side source vertices. Never average distinct surfaces or guess normals. */
  static repairs(tiles: readonly MHRHPDisplayTile[], sources: readonly N2Source[],
    repairs: readonly { tile: MHRHPTileCoordinate; mesh: MHRHPDisplayMesh }[]): Float32Array[] {
    if (tiles.length !== sources.length || sources.some(s => s.mode !== sources[0]?.mode)) {
      throw new Error('N2 diagnostic inconsistent frontier')
    }
    if (!repairs.length) return []
    const donors = new Map<string, { order: number; xyz: number[]; normal: Float32Array }[]>()
    const originals = new Map<string, { surface: MHRHPSurface; source: N2Source }>()
    tiles.forEach(({surface}, j) => {
      const source = sources[j]
      this.original(surface, source) // validate vertex layout
      originals.set(`${surface.order}/${surface.ipix}`, { surface, source })
      surface.rayCoordinates.forEach((uv, i) => {
        if (!this.border(uv, surface.lattice)) return
        const xyz = Array.from(surface.worldXYZ.subarray(3 * i, 3 * i + 3))
        const key = this.key(xyz), list = donors.get(key) ?? []
        list.push({ order: surface.order, xyz, normal: source.normals.subarray(3 * i, 3 * i + 3) })
        donors.set(key, list)
      })
    })
    return repairs.map(({tile, mesh}) => {
      const original = originals.get(`${tile.order}/${tile.ipix}`)
      if (!original) throw new Error('N2 diagnostic missing source tile')
      const {surface, source} = original
      if (mesh.xyz.length < surface.vertexCount || mesh.denominator !== surface.lattice ||
          mesh.chart.length !== mesh.xyz.length) throw new Error('N2 diagnostic changed source layout')
      const result = new Float32Array(mesh.xyz.length * 3)
      result.set(this.original(surface, source))
      mesh.xyz.forEach((xyz, i) => {
        if (i < surface.vertexCount) {
          if (xyz.some((v, k) => v !== surface.worldXYZ[3 * i + k]) ||
              mesh.chart[i].some((v, k) => v !== surface.rayCoordinates[i][k])) {
            throw new Error('N2 diagnostic source vertex changed')
          }
          return
        }
        if (!this.border(mesh.chart[i], mesh.denominator)) throw new Error('N2 diagnostic inserted interior vertex')
        const matches = (donors.get(this.key(xyz)) ?? []).filter(d => d.order === tile.order + 1 &&
          Math.hypot(...xyz.map((v, k) => v - d.xyz[k])) <= this.positionTolerance)
        if (!matches.length || matches.some(d => d.normal.some((v, k) => v !== matches[0].normal[k]))) {
          throw new Error('N2 diagnostic missing or conflicting fine-side normal')
        }
        result.set(matches[0].normal, 3 * i)
      })
      return result
    })
  }
}
