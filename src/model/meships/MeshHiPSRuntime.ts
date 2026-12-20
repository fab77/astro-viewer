/*
 * AstroViewer
 * Copyright (C) Fabrizio Giordano
 * SPDX-License-Identifier: LicenseRef-AstroViewer-Dual-License
 */

import type { MHRHPDisplayTile, MHRHPPosition, MHRHPSurface } from 'astrospatial-core/mhrhp'
import { GLBMeshParser } from './GLBMeshParser.js'
import type { MeshHiPSTileCoord } from './MeshHiPSTypes.js'

export interface RuntimeAsset {
  file: string
  bytes: number
  sha256: string
}

interface RuntimeDescriptor {
  schema: 'MHRHP-F15-RUNTIME-v1'
  coordinateFrame: 'BODY_FIXED_XYZ'
  tile: MeshHiPSTileCoord
  gridSize: number
  leafOrder: number
  referenceRadiusMeters: number
  bodyCenterXYZ: MHRHPPosition
  patch: { rim: number[]; contourXYZ: MHRHPPosition[] } | null
  connection: 'NONE' | 'PATCH_ONLY' | 'DIRECT'
  featureFormat: 'GLB' | null
  featureOriginWorldXYZ: MHRHPPosition | null
  directToleranceMeters?: number
  surfaceSha256: string
  featureSha256: string | null
}

interface RuntimeRecord extends RuntimeAsset, MeshHiPSTileCoord {
  encoding: 'MHR15B01'
  sourceKind: 'SYNTHETIC' | 'MEASURED'
  patchEdges: [number, number][]
  patchRef?: RuntimeAsset
  feature?: RuntimeAsset
  runtime?: RuntimeDescriptor
}

interface RuntimeFamily {
  schema: string
  status: string
  order: number
  ipix: number
  packing: string
  runtimeProfile: string
  sourceKind: RuntimeRecord['sourceKind']
  bodyCenterXYZ: MHRHPPosition
  referenceRadiusMeters: number
  featureOriginWorldXYZ: MHRHPPosition | null
  assets: { surface: RuntimeAsset; feature?: RuntimeAsset }
  tiles: RuntimeRecord[]
}

export interface MeshHiPSPublication {
  sourceKind: RuntimeRecord['sourceKind']
  bodyCenterXYZ: MHRHPPosition
  referenceRadiusMeters: number
  gridSize: number
  patchEdges: [number, number][]
  patchRef?: RuntimeAsset
  feature?: RuntimeAsset
  featureOriginWorldXYZ: MHRHPPosition | null
  runtime?: RuntimeDescriptor
}

export interface MeshHiPSPublishedAsset extends RuntimeAsset, MeshHiPSTileCoord {
  encoding: 'MHR15B01'
  publication: MeshHiPSPublication
}

export interface MeshHiPSRuntimeTile extends MHRHPDisplayTile {
  patchVerified?: boolean
  feature?: { worldXYZ: Float64Array; indices: Uint32Array }
}

/** The public F1.5 v3 reader contract from 3dhips R6. No private companion,
 * generator state, scheduling or rendering is owned by this class. */
export class MeshHiPSRuntime {
  static checkpointPath(tile: MeshHiPSTileCoord): string {
    return `runtime-checkpoints/Norder${tile.order}/Dir${Math.floor(tile.ipix / 10000) * 10000}/Npix${tile.ipix}.json`
  }

  static readFamily(value: unknown, root: MeshHiPSTileCoord, leafOrder: number,
    radius: number): MeshHiPSPublishedAsset[] {
    const cp = value as RuntimeFamily
    this.check(cp && cp.schema === 'MHRHP-G3-MULTIHIT-FAMILY-CHECKPOINT-v1' &&
      cp.status === 'LOCAL_FAMILY_COMPLETE__NOT_GLOBAL_OR_SCIENCE_CERTIFIED' &&
      cp.runtimeProfile === 'F15_V3_RUNTIME' && cp.packing === 'dyadic-v3' &&
      cp.order === root.order && cp.ipix === root.ipix && root.order < leafOrder &&
      Array.isArray(cp.tiles) && cp.tiles.length === 5 &&
      ['SYNTHETIC', 'MEASURED'].includes(cp.sourceKind) && this.vec3(cp.bodyCenterXYZ) &&
      Number.isFinite(radius) && radius > 0 && cp.referenceRadiusMeters === radius &&
      (cp.assets?.feature ? this.vec3(cp.featureOriginWorldXYZ) : cp.featureOriginWorldXYZ === null) &&
      !('sourceProvenance' in cp) && !!cp.assets && !('companion' in cp.assets), 'invalid public family/frame')
    const parent = cp.tiles.find(t => t.order === root.order && t.ipix === root.ipix)
    this.check(parent?.runtime && this.sameAsset(parent, cp.assets.surface) &&
      this.sameAsset(parent.feature, cp.assets.feature) &&
      (!parent.feature || parent.feature.file === parent.file.replace(/\.mhrhp$/, '.feature.glb') ||
        parent.feature.file === `feature/${parent.feature.sha256}.glb`),
      'public parent descriptor missing or unlinked')
    const gridSize = parent.runtime.gridSize
    this.check(Number.isInteger(gridSize) && gridSize >= 2 && gridSize <= 4097, 'invalid grid size')
    const keys = new Set<string>()
    const patches = new Map<string, RuntimeAsset>()
    return cp.tiles.map(tile => {
      const key = `${tile.order}/${tile.ipix}`
      const file = `Norder${tile.order}/Dir${Math.floor(tile.ipix / 10000) * 10000}/Npix${tile.ipix}.mhrhp`
      this.check(tile && Number.isSafeInteger(tile.ipix) && tile.ipix >= 0 &&
        tile.ipix < 12 * 4 ** tile.order &&
        (tile.order === root.order && tile.ipix === root.ipix ||
          tile.order === root.order + 1 && Math.floor(tile.ipix / 4) === root.ipix) &&
        !keys.has(key) && tile.file === file && this.isAsset(tile) &&
        tile.encoding === 'MHR15B01' && tile.sourceKind === cp.sourceKind &&
        !('companion' in tile) && (!tile.feature || this.sameAsset(tile.feature, parent.feature)) &&
        Array.isArray(tile.patchEdges) && tile.patchEdges.every(edge => Array.isArray(edge) &&
          edge.length === 2 && edge.every(id => Number.isSafeInteger(id) && id >= 0) && edge[0] !== edge[1]) &&
        (!tile.patchRef || this.isAsset(tile.patchRef) && tile.patchEdges.length > 0 &&
          (tile.patchRef.file === `Norder${tile.order}/patch/Npix${tile.ipix}.json` ||
            tile.order > 0 && tile.patchRef.file === `Norder${tile.order}/patch/family-${Math.floor(tile.ipix / 4)}.json`)) &&
        (tile.order === leafOrder || tile.runtime), 'invalid public family asset')
      keys.add(key)
      if (tile.patchRef) {
        const previous = patches.get(tile.patchRef.file)
        this.check(!previous || this.sameAsset(previous, tile.patchRef), 'conflicting shared PATCH references')
        patches.set(tile.patchRef.file, tile.patchRef)
      }
      const r = tile.runtime
      if (r) {
        const allowed = ['schema', 'coordinateFrame', 'tile', 'gridSize', 'leafOrder', 'referenceRadiusMeters',
          'bodyCenterXYZ', 'patch', 'connection', 'featureFormat', 'featureOriginWorldXYZ',
          'directToleranceMeters', 'surfaceSha256', 'featureSha256']
        const direct = r.connection === 'DIRECT', none = r.connection === 'NONE'
        this.check(r.schema === 'MHRHP-F15-RUNTIME-v1' && Object.keys(r).every(k => allowed.includes(k)) &&
          r.coordinateFrame === 'BODY_FIXED_XYZ' && r.tile?.order === tile.order && r.tile?.ipix === tile.ipix &&
          r.surfaceSha256 === tile.sha256 && r.referenceRadiusMeters === radius && r.gridSize === gridSize &&
          r.leafOrder === leafOrder && this.equal(r.bodyCenterXYZ, cp.bodyCenterXYZ) &&
          ['DIRECT', 'PATCH_ONLY', 'NONE'].includes(r.connection) &&
          (direct ? !!tile.feature && r.featureSha256 === tile.feature.sha256 && r.featureFormat === 'GLB' &&
            this.equal(r.featureOriginWorldXYZ, cp.featureOriginWorldXYZ) &&
            Number.isFinite(r.directToleranceMeters) && r.directToleranceMeters! > 0 && r.directToleranceMeters! <= .02 :
            !tile.feature && r.featureSha256 === null && r.featureFormat === null && r.featureOriginWorldXYZ === null) &&
          (none ? r.patch === null && tile.patchEdges.length === 0 :
            Array.isArray(r.patch?.rim) && r.patch!.rim.length >= 3 && Array.isArray(r.patch!.contourXYZ) &&
            this.sameEdges(tile.patchEdges, r.patch!.rim.map((id, i, rim) => [id, rim[(i + 1) % rim.length]]))),
          'public descriptor identity/frame/PATCH/FEATURE mismatch')
      }
      return { order: tile.order, ipix: tile.ipix, file: tile.file, bytes: tile.bytes, sha256: tile.sha256,
        encoding: tile.encoding, publication: { sourceKind: cp.sourceKind, bodyCenterXYZ: cp.bodyCenterXYZ,
          referenceRadiusMeters: radius, gridSize, patchEdges: tile.patchEdges, patchRef: tile.patchRef, feature: tile.feature,
          featureOriginWorldXYZ: tile.feature ? cp.featureOriginWorldXYZ : null, runtime: r } }
    })
  }

  /** Generator derived NONE children deliberately omit the shared FEATURE.
   * Project the already-verified parent identity only into the temporary
   * protected-family proof, exactly as the minimal-v2 generator gate does.
   * A missing reference on a DIRECT or original child is not excused. */
  static protectedProof(parent: MeshHiPSRuntimeTile, children: MeshHiPSRuntimeTile[]): {
    parent: MeshHiPSRuntimeTile; children: MeshHiPSRuntimeTile[]
  } {
    return { parent, children: children.map(child => {
      if (!parent.feature || child.feature || child.featureAsset) return child
      const manifest = child.manifest as RuntimeDescriptor | undefined
      if (manifest?.connection !== 'NONE' || child.patchEdges?.length) return child
      return { ...child, feature: parent.feature, featureAsset: parent.featureAsset,
        featureOriginWorldXYZ: parent.featureOriginWorldXYZ }
    }) }
  }

  /** Repeated child records in the next family must agree with their parent index. */
  static sameRecord(a: MeshHiPSPublishedAsset, b: MeshHiPSPublishedAsset): boolean {
    const p = a.publication, q = b.publication
    return this.sameAsset(a, b) && a.encoding === b.encoding && this.sameFrame(p, q) &&
      this.sameAsset(p.feature, q.feature) && this.sameAsset(p.patchRef, q.patchRef) && this.sameEdges(p.patchEdges, q.patchEdges) &&
      this.equal(p.featureOriginWorldXYZ, q.featureOriginWorldXYZ) && this.equal(p.runtime ?? null, q.runtime ?? null)
  }

  static sameFrame(a: MeshHiPSPublication, b: MeshHiPSPublication): boolean {
    return a.referenceRadiusMeters === b.referenceRadiusMeters && a.sourceKind === b.sourceKind &&
      a.gridSize === b.gridSize && this.equal(a.bodyCenterXYZ, b.bodyCenterXYZ)
  }

  static isProtected(publication?: MeshHiPSPublication): boolean {
    return !!(publication?.feature || publication?.patchEdges.length || publication?.runtime?.patch)
  }

  /** Existing F15-D geometry contract, applied to the shared decoded surface.
   * SHA of SURFACE has already been checked by MHRHPDecoder. FEATURE uses the
   * existing GLB parser and is bound by its complete-file SHA. */
  static async verifyTile(surface: MHRHPSurface, asset: MeshHiPSPublishedAsset,
    baseUrl: string, signal: AbortSignal, leafOrder: number, loadAuxiliary = true): Promise<MeshHiPSRuntimeTile> {
    const p = asset.publication, r = p.runtime
    this.check(surface.encoding === 'MHR15B01' && surface.order === asset.order && surface.ipix === asset.ipix &&
      surface.referenceRadiusMeters === p.referenceRadiusMeters && surface.gridSize === p.gridSize &&
      surface.leafOrder === (surface.version === 3 ? leafOrder : surface.order) &&
      (r ? surface.version === 3 && r.leafOrder === surface.leafOrder : surface.order === leafOrder),
      'public surface identity/frame/packing mismatch')
    const worldXYZ = Float64Array.from(surface.worldXYZ, (value, i) => value + p.bodyCenterXYZ[i % 3])
    this.check(worldXYZ.every(Number.isFinite), 'nonfinite public surface')
    this.check(p.patchEdges.every(edge => edge.every(id => id < surface.vertexCount)), 'PATCH fragment out of range')
    const tile: MeshHiPSRuntimeTile = { tile: { order: asset.order, ipix: asset.ipix },
      surface: { ...surface, worldXYZ }, assetShaVerified: true, geometryDecoded: true,
      bodyCenterXYZ: p.bodyCenterXYZ, patchEdges: p.patchEdges, manifest: r,
      featureAsset: p.feature, featureOriginWorldXYZ: p.featureOriginWorldXYZ ?? undefined }
    this.verifyRim(tile, r)
    if (!loadAuxiliary) return tile
    const read = (ref: RuntimeAsset) => this.readAsset(baseUrl, ref, signal)
    const patchVerified = await this.verifyPatch(tile, asset, read)
    const feature = await this.verifyFeature(tile, asset, read)
    return { ...tile, patchVerified, feature }
  }

  /** The immutable order-local PATCH carries directed boundary IDs, not triangles. */
  static async verifyPatch(tile: MeshHiPSRuntimeTile, asset: MeshHiPSPublishedAsset,
    read: (ref: RuntimeAsset) => Promise<ArrayBuffer>): Promise<boolean> {
    const p = asset.publication
    if (!p.patchEdges.length) return true
    const edges = this.orientedEdges(tile.surface.indices)
    this.check(new Set(p.patchEdges.map(e => e.join(':'))).size === p.patchEdges.length &&
      p.patchEdges.every(([a,b]) => edges.get(`${a}:${b}`) === 1 && !edges.has(`${b}:${a}`)),
      'PATCH fragment is not a physical directed boundary')
    if (!p.patchRef) return true // Legacy inline publication.
    const bytes = await read(p.patchRef)
    const doc = JSON.parse(new TextDecoder().decode(bytes))
    const members = Array.isArray(doc?.members) ? doc.members.filter((m: { ipix: number }) => m?.ipix === asset.ipix) : []
    const member = members[0]
    this.check(doc?.schema === 'MHRHP-G3-PATCH-MEMBERS-PILOT-v1' && doc.order === asset.order &&
      members.length === 1 && member.surfaceSha256 === asset.sha256 &&
      this.equal(member.edges, p.patchEdges) && this.equal(member.contourXYZ, p.runtime?.patch?.contourXYZ) &&
      this.sameAsset(member.feature, p.feature), 'PATCH member mismatch')
    return true
  }

  /** Verify independently downloaded FEATURE against this tile's original physical rim. */
  static async verifyFeature(tile: MeshHiPSRuntimeTile, asset: MeshHiPSPublishedAsset,
    read: (ref: RuntimeAsset) => Promise<ArrayBuffer>): Promise<MeshHiPSRuntimeTile['feature']> {
    const p = asset.publication
    if (!p.feature) return undefined
    const binary = await read(p.feature)
    this.checkFeatureGlb(binary)
    const mesh = await GLBMeshParser.parse(binary)
    const xyz = Float64Array.from(mesh.positions, (v, i) => v + p.featureOriginWorldXYZ![i % 3])
    this.check(xyz.every(Number.isFinite) && mesh.indices.length > 0 && mesh.indices.length % 3 === 0 &&
      mesh.indices.every(id => id < xyz.length / 3), 'invalid FEATURE geometry')
    const feature = { worldXYZ: xyz, indices: mesh.indices }
    this.verifyRim({ ...tile, feature }, p.runtime)
    return feature
  }

  static async readAsset(baseUrl: string, ref: RuntimeAsset, signal: AbortSignal): Promise<ArrayBuffer> {
    const response = await fetch(baseUrl + ref.file, { signal })
    this.check(response.ok, `auxiliary asset HTTP ${response.status}`)
    const binary = await response.arrayBuffer()
    this.check(binary.byteLength === ref.bytes, 'auxiliary asset length mismatch')
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', binary))
    this.check(Array.from(digest, v => v.toString(16).padStart(2, '0')).join('') === ref.sha256,
      'auxiliary asset SHA mismatch')
    return binary
  }

  private static verifyRim(tile: MeshHiPSRuntimeTile, r?: RuntimeDescriptor): void {
    if (!r?.patch) return
    const { surface, feature } = tile
    const { rim, contourXYZ } = r.patch
    this.check(rim.length >= 3 && new Set(rim).size === rim.length &&
      rim.every(id => Number.isSafeInteger(id) && id >= 0 && id < surface.vertexCount) &&
      contourXYZ.length === rim.length && contourXYZ.every(point => this.vec3(point)), 'invalid PATCH correspondence')
    const edges = this.orientedEdges(surface.indices)
    const featureEdges = feature ? this.orientedEdges(feature.indices) : null
    this.check(!feature || feature.worldXYZ.length >= rim.length * 3, 'FEATURE entrance missing')
    for (let i = 0; i < rim.length; i++) {
      const j = (i + 1) % rim.length, a = rim[i], b = rim[j]
      this.check(edges.get(`${a}:${b}`) === 1 && !edges.has(`${b}:${a}`) &&
        (!featureEdges || featureEdges.get(`${j}:${i}`) === 1 && !featureEdges.has(`${i}:${j}`)),
        'PATCH/FEATURE rim is not physical, open or opposite-oriented')
      const point = surface.worldXYZ.slice(a * 3, a * 3 + 3)
      this.check(Math.hypot(...point.map((v, k) => v - contourXYZ[i][k])) <= 1e-8 &&
        (!feature || Math.hypot(...point.map((v, k) => v - feature.worldXYZ[i * 3 + k])) <= r.directToleranceMeters!),
        'PATCH moved or FEATURE DIRECT seam failed')
    }
  }

  private static checkFeatureGlb(binary: ArrayBuffer): void {
    const view = new DataView(binary)
    this.check(binary.byteLength >= 28 && view.getUint32(0, true) === 0x46546c67 &&
      view.getUint32(4, true) === 2 && view.getUint32(8, true) === binary.byteLength, 'invalid FEATURE GLB')
    const jsonLength = view.getUint32(12, true), bin = 20 + jsonLength
    this.check(view.getUint32(16, true) === 0x4e4f534a && bin + 8 <= binary.byteLength &&
      view.getUint32(bin + 4, true) === 0x004e4942 && bin + 8 + view.getUint32(bin, true) === binary.byteLength,
      'invalid FEATURE GLB chunks')
    const json = JSON.parse(new TextDecoder().decode(new Uint8Array(binary, 20, jsonLength)))
    const primitive = json.meshes?.[0]?.primitives?.[0]
    this.check(primitive?.mode === 4 && json.meshes.length === 1 && json.meshes[0].primitives.length === 1 &&
      !json.extensionsUsed?.length && json.buffers?.length === 1 && !json.buffers[0].uri &&
      json.nodes?.length === 1 && Object.keys(json.nodes[0]).every(key => key === 'mesh') && json.nodes[0].mesh === 0,
      'unsupported FEATURE GLB layout')
    const pos = json.accessors[primitive.attributes.POSITION], idx = json.accessors[primitive.indices]
    const normal = json.accessors[primitive.attributes.NORMAL]
    for (const [accessor, stride, component, type] of [[pos, 12, 5126, 'VEC3'], [idx, 4, 5125, 'SCALAR'], [normal, 12, 5126, 'VEC3']]) {
      const bv = json.bufferViews[accessor?.bufferView]
      this.check(accessor?.type === type && accessor.componentType === component &&
        Number.isSafeInteger(accessor.count) && accessor.count > 0 && !accessor.sparse &&
        (accessor.byteOffset ?? 0) === 0 && bv?.buffer === 0 && !bv.extensions &&
        (bv.byteStride ?? stride) === stride && Number.isSafeInteger(bv.byteOffset) && bv.byteOffset >= 0 &&
        bv.byteLength === accessor.count * stride && bv.byteOffset + bv.byteLength <= binary.byteLength - bin - 8,
        'unsupported FEATURE accessor layout')
    }
    this.check(normal.count === pos.count, 'FEATURE normal count mismatch')
  }

  private static orientedEdges(indices: Uint32Array): Map<string, number> {
    const counts = new Map<string, number>()
    for (let i = 0; i < indices.length; i += 3) {
      const a = indices[i], b = indices[i + 1], c = indices[i + 2]
      for (const [u, v] of [[a, b], [b, c], [c, a]]) {
        const key = `${u}:${v}`
        counts.set(key, (counts.get(key) ?? 0) + 1)
      }
    }
    return counts
  }

  private static isAsset(a: RuntimeAsset | undefined): a is RuntimeAsset {
    return !!a && typeof a.file === 'string' && /^[a-f0-9]{64}$/.test(a.sha256) &&
      Number.isSafeInteger(a.bytes) && a.bytes > 0 && a.bytes <= 128 * 1024 ** 2
  }

  private static sameAsset(a?: RuntimeAsset, b?: RuntimeAsset): boolean {
    return a == null ? b == null : this.isAsset(a) && this.isAsset(b) && a.file === b.file &&
      a.bytes === b.bytes && a.sha256 === b.sha256
  }

  private static sameEdges(a: [number, number][], b: [number, number][]): boolean {
    return this.equal(a.map(e => JSON.stringify(e)).sort(), b.map(e => JSON.stringify(e)).sort())
  }

  private static vec3(v: unknown): v is MHRHPPosition {
    return Array.isArray(v) && v.length === 3 && v.every(Number.isFinite)
  }

  private static equal(a: unknown, b: unknown): boolean { return JSON.stringify(a) === JSON.stringify(b) }
  private static check(condition: unknown, message: string): asserts condition {
    if (!condition) throw new Error(`MHRHP runtime: ${message}`)
  }
}

/** A layer-scoped immutable transport cache. Tiles own leases; eviction or disposal
 * releases them. A single tile cannot cancel a different tile's shared request. */
export class MeshHiPSRuntimeAssetStore {
  private readonly entries = new Map<string, { users: number; controller: AbortController; bytes: Promise<ArrayBuffer> }>()

  acquire(baseUrl: string, asset: RuntimeAsset): { bytes: Promise<ArrayBuffer>; release: () => void } {
    const key = JSON.stringify([baseUrl, asset.file, asset.sha256, asset.bytes])
    let entry = this.entries.get(key)
    if (!entry) {
      const controller = new AbortController()
      entry = { users: 0, controller, bytes: MeshHiPSRuntime.readAsset(baseUrl, asset, controller.signal) }
      this.entries.set(key, entry)
    }
    const held = entry
    held.users++
    let released = false
    return { bytes: held.bytes, release: () => {
      if (released) return
      released = true
      if (--held.users === 0) {
        held.controller.abort()
        this.entries.delete(key)
      }
    } }
  }
}
