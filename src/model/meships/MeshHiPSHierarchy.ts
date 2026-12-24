/*
 * AstroViewer
 * Copyright (C) Fabrizio Giordano
 * SPDX-License-Identifier: LicenseRef-AstroViewer-Dual-License
 */

import { MeshHiPSDecodePool } from './MeshHiPSDecodePool.js'
import { adaptiveBoundary, MHRHPSeam } from 'astrospatial-core/mhrhp'
import type { MHRHPDisplayTile, MHRHPSurface } from 'astrospatial-core/mhrhp'
import { MeshHiPSN2Diagnostics } from './MeshHiPSN2Diagnostics.js'
import type { N2Asset, N2Mode } from './MeshHiPSN2Diagnostics.js'
import type { MeshHiPSDescriptor } from './MeshHiPSDescriptor.js'
import type { MeshHiPSTile } from './MeshHiPSTile.js'
import type { MeshHiPSGpuMesh, MeshHiPSTileCoord } from './MeshHiPSTypes.js'
import { MeshHiPSRuntime } from './MeshHiPSRuntime.js'
import type { MeshHiPSPublication, MeshHiPSPublishedAsset, MeshHiPSRuntimeTile } from './MeshHiPSRuntime.js'
import type { MeshHiPSSeamRequest, MeshHiPSSeamResult } from './MeshHiPSSeamWorker.js'

interface PendingSeam {
  signature: string
  surfaces: Map<string, MHRHPSurface>
  protectedAssets?: MHRHPDisplayTile[]
  result?: MeshHiPSSeamResult
}

export interface MeshHiPSAsset extends MeshHiPSTileCoord {
  readonly file: string
  readonly bytes: number
  readonly sha256: string
  readonly encoding: 'RADIAL_F32' | 'F15_V3_DYADIC_RADIAL_PARENT' | 'MHR15B01' | 'ADLBL002' | 'ADLBL004' | 'ADLBL005'
  readonly adaptiveGridSize?: number
  readonly diagnosticN2?: { mode: N2Mode; url: string; record: N2Asset }
  readonly publication?: MeshHiPSPublication
}

/** Native region or public R6 forest. The existing MeshHiPS cache owns the geometry. */
export class MeshHiPSHierarchy {
  private _n2Index?: Map<string, N2Asset>
  private _n2Mode?: N2Mode
  private _records = new Map<string, MeshHiPSAsset>()
  private _roots: MeshHiPSTileCoord[] = []
  private _publicFrame?: MeshHiPSPublication
  private _featureFrames = new Map<string, string>()
  private _nativeShardOrder?: number
  private _nativeGridSize?: number
  private _failedFamilies = new Set<string>()
  private _loadedFamilies = new Set<string>()
  private _frontier: MeshHiPSTileCoord[] = []
  private _refused = new Set<string>()
  // One complete uniform cut per order; evicted surfaces invalidate the proof.
  // Only remember proofs for unchanged resident surfaces, not display meshes.
  private _adaptiveBoundaries = new WeakMap<MHRHPSurface, Map<string, number>>()
  private _verifiedUniformFrontiers = new Map<number, Map<string, MHRHPSurface>>()
  private _seamWorker: Worker | null = null
  private _pendingSeam: PendingSeam | null = null
  private _controller: AbortController | null = null
  private _started = false
  private _disposed = false
  private _error: string | undefined

  constructor(private _descriptor: MeshHiPSDescriptor,
    private _createSeamWorker = () => new Worker(
      new URL('./MeshHiPSSeamWorker.js', import.meta.url), { type: 'module' })) {}

  get frontier(): MeshHiPSTileCoord[] { return this._frontier.slice() }
  /** Published roots are exposed only after the existing metadata gate. */
  get roots(): MeshHiPSTileCoord[] { return this._roots.map(root => ({ ...root })) }
  get error(): string | undefined { return this._error }

  asset(coord: MeshHiPSTileCoord): MeshHiPSAsset | undefined {
    return this._records.get(this.key(coord))
  }

  /** The checkpoint is fetched once, only while this layer is drawn. */
  start(): void {
    if (this._started || this._disposed) return
    this._started = true
    void this.load()
  }

  dispose(): void {
    this._disposed = true
    this._controller?.abort()
    this._records.clear()
    this._n2Index = undefined
    this._roots = []
    this._failedFamilies.clear()
    this._loadedFamilies.clear()
    this._publicFrame = undefined
    this._featureFrames.clear()
    this._nativeShardOrder = undefined
    this._nativeGridSize = undefined
    this._frontier = []
    this._refused.clear()
    this._adaptiveBoundaries = new WeakMap()
    this._verifiedUniformFrontiers.clear()
    this._pendingSeam = null
    this._seamWorker?.terminate()
    this._seamWorker = null
  }

  private async load(): Promise<void> {
    const controller = new AbortController()
    this._controller = controller
    try {
      const n2 = this._descriptor.getProperty('mhrhp_diagnostic_n2')
      if (n2 !== undefined) {
        if ((n2 !== 'border' && n2 !== 'full') || (this._descriptor.nativeManifest !== 'manifest.json' && !this._descriptor.adaptiveIndexSha)) {
          throw new Error('N2 diagnostics require a complete native single-hit globe')
        }
        this._n2Mode = n2
      }
      if (this._descriptor.adaptiveIndexSha) {
        await this.loadAdaptiveRegion(controller.signal)
        return
      }
      if (this._descriptor.nativeManifest) {
        await this.loadNativeManifest(this._descriptor.nativeManifest, controller.signal)
        return
      }
      const roots = this._descriptor.runtimeRoots
      if (roots.length) {
        // Verify all declared root indexes before exposing any root to the renderer.
        for (const root of roots) await this.readPublicFamily(root, controller.signal)
        if (!this._disposed) this._roots = roots
        return
      }
      const response = await fetch(this._descriptor.baseUrl + this._descriptor.hierarchyCheckpoint,
        { signal: controller.signal })
      if (!response.ok) throw new Error(`HTTP ${response.status} fetching MeshHiPS checkpoint`)
      const checkpoint = await response.json()
      if (!this._disposed) {
        const root = { order: checkpoint.order, ipix: checkpoint.ipix }
        if (this.nativeCheckpointPath(root) !== this._descriptor.hierarchyCheckpoint || root.order !== this._descriptor.minOrder) {
          throw new Error('MHRHP native checkpoint identity mismatch')
        }
        this._records = this.readCheckpoint(checkpoint, root, this._descriptor.maxOrder, true)
        this._roots = [root]
      }
    } catch (error) {
      if (!this._disposed) {
        this._error = String(error)
        console.warn('[MeshHiPSHierarchy]', error)
      }
    } finally {
      this._controller = null
    }
  }

  private async loadAdaptiveRegion(signal: AbortSignal): Promise<void> {
    const d = this._descriptor
    const response = await fetch(d.baseUrl + 'adaptive-index.json', { signal })
    if (!response.ok) throw new Error(`HTTP ${response.status} fetching Adaptive index`)
    const bytes = await response.arrayBuffer()
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
    const sha = Array.from(digest, b => b.toString(16).padStart(2, '0')).join('')
    if (sha !== d.adaptiveIndexSha) throw new Error('Adaptive index SHA mismatch')
    const index = JSON.parse(new TextDecoder().decode(bytes))
    const root = index.root as MeshHiPSTileCoord
    const valid = (t: MeshHiPSTileCoord) => t && Number.isInteger(t.order) &&
      t.order >= d.minOrder && t.order <= d.maxOrder && Number.isSafeInteger(t.ipix) &&
      t.ipix >= 0 && t.ipix < 12 * 4 ** t.order
    if (index.schema !== 'MHRHP-ADAPTIVE-HTTP-REGION-v1' ||
        index.status !== 'DIAGNOSTIC_NOT_SCIENCE_CERTIFIED' || index.scienceCertified !== false ||
        !['m8', 'm93'].includes(index.method) || !valid(root) || root.order !== d.minOrder ||
        index.leafOrder !== d.maxOrder || index.referenceRadiusMeters !== d.meshRadius ||
        !Number.isInteger(index.gridSize) || index.gridSize < 2 ||
        typeof index.rootComplete !== 'boolean' || !Array.isArray(index.tiles) ||
        !index.tiles.length || index.tiles.length > 4096) throw new Error('Invalid Adaptive regional index')
    const normals = this._n2Mode ? await MeshHiPSN2Diagnostics.readIndex(d.baseUrl,
      d.getProperty('mhrhp_diagnostic_n2_index_sha256') ?? '', bytes, d.maxOrder, signal, index.tiles.length) : undefined
    const records = new Map<string, MeshHiPSAsset>()
    for (const t of index.tiles) {
      if (!valid(t) || !this.isDescendant(t, root) || records.has(this.key(t)) ||
          t.file !== `Norder${t.order}/Dir${Math.floor(t.ipix / 10000) * 10000}/Npix${t.ipix}.adlbl` ||
          t.encoding !== (index.method === 'm8' || t.order === d.maxOrder ? 'ADLBL002' : t.order === 7 ? 'ADLBL004' : 'ADLBL005') ||
          !Number.isSafeInteger(t.bytes) || t.bytes <= 0 || t.bytes > 128 * 1024 ** 2 + 128 ||
          !/^[a-f0-9]{64}$/.test(t.sha256) || typeof t.complete !== 'boolean' ||
          typeof t.canRefine !== 'boolean') throw new Error('Invalid Adaptive index asset')
      const normal = normals?.get(this.key(t))
      if (this._n2Mode && (!normal || normal.sourceTileSha256 !== t.sha256))
        throw new Error('Adaptive N2 missing/mismatched tile')
      records.set(this.key(t), { order: t.order, ipix: t.ipix, file: t.file, bytes: t.bytes,
        sha256: t.sha256, encoding: t.encoding, adaptiveGridSize: index.gridSize,
        ...(normal && this._n2Mode ? { diagnosticN2: { mode: this._n2Mode,
          url: d.baseUrl + 'normals/' + normal.file, record: normal } } : {}) })
    }
    if (!records.has(this.key(root))) throw new Error('Missing Adaptive root')
    for (const t of index.tiles) {
      if (t.order > root.order && !records.has(this.key({order: t.order - 1, ipix: Math.floor(t.ipix / 4)})))
        throw new Error('Disconnected Adaptive asset')
      if (t.canRefine !== (t.order < d.maxOrder && this.children(t).every(c => records.has(this.key(c)))))
        throw new Error('Invalid Adaptive refinement metadata')
    }
    if (index.tiles.find((t: MeshHiPSTileCoord) => this.key(t) === this.key(root)).complete !== index.rootComplete)
      throw new Error('Adaptive root coverage mismatch')
    if (!this._disposed) { this._records = records; this._roots = [root] }
  }

  private nativeCheckpointPath(tile: MeshHiPSTileCoord): string {
    return `checkpoints/Norder${tile.order}/Dir${Math.floor(tile.ipix / 10000) * 10000}/Npix${tile.ipix}.json`
  }

  // Reuse the native G3 shard contract. Above shardOrder each committed
  // checkpoint contains only its root; at shardOrder it contains the subtree.
  private readCheckpoint(checkpoint: {
    schema: string; status: string; order: number; ipix: number; tiles: (MeshHiPSAsset & {
      originWorldXYZ?: number[]; feature?: unknown; companion?: unknown; patchEdges?: unknown[]
    })[]
  }, root: MeshHiPSTileCoord, endOrder: number, boundedRegion: boolean): Map<string, MeshHiPSAsset> {
    const { minOrder, maxOrder, maxCachedTiles } = this._descriptor
    const expectedCount = (4 ** (endOrder - root.order + 1) - 1) / 3
    if (!checkpoint || checkpoint.schema !== 'MHRHP-G3-SHARD-CHECKPOINT-v1' || checkpoint.status !== 'COMPLETE' ||
        checkpoint.order !== root.order || checkpoint.ipix !== root.ipix ||
        !Number.isInteger(root.order) || root.order < minOrder || root.order > endOrder || endOrder > maxOrder ||
        !Number.isSafeInteger(root.ipix) || root.ipix < 0 || root.ipix >= 12 * 4 ** root.order ||
        (boundedRegion ? !Number.isSafeInteger(maxCachedTiles) || maxCachedTiles < expectedCount : expectedCount > 4096) ||
        !Array.isArray(checkpoint.tiles) || checkpoint.tiles.length !== expectedCount) {
      throw new Error('MHRHP requires a complete native region within the tile or metadata capacity')
    }
    const records = new Map<string, MeshHiPSAsset>()
    for (const tile of checkpoint.tiles) {
      if (!tile || typeof tile !== 'object') throw new Error('Invalid MHRHP checkpoint tile')
      const expectedEncoding = tile.order === maxOrder ? 'RADIAL_F32' : 'F15_V3_DYADIC_RADIAL_PARENT'
      const path = `Norder${tile.order}/Dir${Math.floor(tile.ipix / 10000) * 10000}/Npix${tile.ipix}.mhrhp`
      if (!Number.isInteger(tile.order) || tile.order < root.order || tile.order > endOrder ||
          !Number.isSafeInteger(tile.ipix) || tile.ipix < 0 || tile.ipix >= 12 * 4 ** tile.order ||
          !this.isDescendant(tile, root) || tile.file !== path || tile.encoding !== expectedEncoding ||
          !Number.isSafeInteger(tile.bytes) || tile.bytes <= 0 || tile.bytes > 128 * 1024 ** 2 + 128 ||
          !/^[a-f0-9]{64}$/.test(tile.sha256) || tile.feature || tile.companion || tile.patchEdges?.length ||
          !Array.isArray(tile.originWorldXYZ) || tile.originWorldXYZ.length !== 3 ||
          tile.originWorldXYZ.some(value => value !== 0) || records.has(this.key(tile))) {
        throw new Error('Invalid or unsupported native MHRHP checkpoint asset')
      }
      const normal = this._n2Index?.get(this.key(tile))
      if (this._n2Mode && (!normal || normal.sourceTileSha256 !== tile.sha256)) {
        throw new Error('N2 diagnostic missing/mismatched native tile')
      }
      records.set(this.key(tile), {
        order: tile.order, ipix: tile.ipix, file: tile.file,
        bytes: tile.bytes, sha256: tile.sha256, encoding: tile.encoding,
        ...(normal && this._n2Mode ? { diagnosticN2: { mode: this._n2Mode,
          url: this._descriptor.baseUrl + 'normals/' + normal.file, record: normal } } : {}),
      })
    }
    return records
  }

  // A finalized native G3 globe/face already declares its coverage and shard
  // order in manifest.json. Do not fetch the planet-wide tiles.jsonl inventory.
  private async loadNativeManifest(file: string, signal: AbortSignal): Promise<void> {
    const response = await fetch(this._descriptor.baseUrl + file, { signal })
    if (!response.ok) throw new Error(`HTTP ${response.status} fetching native MHRHP manifest`)
    const manifestBytes = this._n2Mode ? await response.arrayBuffer() : undefined
    const manifest = manifestBytes ? JSON.parse(new TextDecoder().decode(manifestBytes)) : await response.json()
    const { maxOrder, maxCachedTiles } = this._descriptor
    const global = manifest.schema === 'MHRHP-G3-GLOBAL-MOON-MANIFEST-v1' && manifest.globalComplete === true &&
      manifest.status === 'GLOBAL_SOURCE_COVERAGE_GENERATED__SCIENCE_NOT_CERTIFIED' && file === 'manifest.json'
    const face = manifest.schema === 'MHRHP-G3-FACE0-MANIFEST-v1' && manifest.faceComplete === true &&
      Number.isInteger(manifest.targetFaceOrder0) && manifest.targetFaceOrder0 >= 0 && manifest.targetFaceOrder0 < 12 &&
      file === `faces/Npix${manifest.targetFaceOrder0}/manifest.json`
    const count = global ? 12 : 1
    if ((!global && !face) || count > maxCachedTiles || manifest.leafOrder !== maxOrder ||
        !Number.isInteger(manifest.shardOrder) || manifest.shardOrder < 0 || manifest.shardOrder > maxOrder ||
        !Number.isInteger(manifest.gridSize) || manifest.gridSize < 2 || manifest.gridSize > 4097 ||
        !Array.isArray(manifest.countsByOrder) || manifest.countsByOrder.length !== maxOrder + 1 ||
        manifest.countsByOrder.some((n: number, order: number) => n !== count * 4 ** order)) {
      throw new Error('MHRHP native manifest requires a finalized complete face or globe')
    }
    if (this._n2Mode) {
      if (!global || !manifestBytes) throw new Error('N2 diagnostic requires global native coverage')
      const index = await MeshHiPSN2Diagnostics.readIndex(this._descriptor.baseUrl,
        this._descriptor.getProperty('mhrhp_diagnostic_n2_index_sha256') ?? '', manifestBytes, maxOrder, signal)
      if (this._disposed || signal.aborted) return
      this._n2Index = index
    }
    if (this._disposed || signal.aborted) return
    this._nativeShardOrder = manifest.shardOrder
    this._nativeGridSize = manifest.gridSize
    const roots = Array.from({ length: count }, (_, i) => ({ order: 0, ipix: global ? i : manifest.targetFaceOrder0 }))
    await this.readNativeRoots(roots, signal)
    if (!this._disposed && !signal.aborted) this._roots = roots
  }

  private async readNativeRoots(roots: MeshHiPSTileCoord[], signal: AbortSignal): Promise<void> {
    if (this._loadedFamilies.size + roots.length > 4096) throw new Error('MHRHP native metadata budget exceeded')
    const incoming = new Map<string, MeshHiPSAsset>()
    for (const root of roots) {
      const response = await fetch(this._descriptor.baseUrl + this.nativeCheckpointPath(root), { signal })
      if (!response.ok) throw new Error(`HTTP ${response.status} fetching native MHRHP checkpoint`)
      const endOrder = root.order < this._nativeShardOrder! ? root.order : this._descriptor.maxOrder
      const records = this.readCheckpoint(await response.json(), root, endOrder, false)
      for (const [key, record] of records) {
        const prior = this._records.get(key)
        if (prior && (prior.sha256 !== record.sha256 || prior.bytes !== record.bytes || prior.file !== record.file ||
            prior.encoding !== record.encoding) || incoming.has(key)) {
          throw new Error('MHRHP repeated native checkpoint mismatch')
        }
        incoming.set(key, record)
      }
    }
    if (this._disposed || signal.aborted) return
    for (const [key, record] of incoming) this._records.set(key, record)
    for (const root of roots) this._loadedFamilies.add(this.key(root))
  }

  // The R6 family reader discovers only requested children. Repeated metadata
  // must be identical to its already published parent-family record.
  private async readPublicFamily(tile: MeshHiPSTileCoord, signal: AbortSignal): Promise<void> {
    // Retain the historical R6 metadata-family budget; geometry is evicted by
    // MeshHiPS independently of metadata.
    if (this._loadedFamilies.size >= 4096) throw new Error('MHRHP public family budget exceeded')
    const response = await fetch(this._descriptor.baseUrl + MeshHiPSRuntime.checkpointPath(tile), { signal })
    if (!response.ok) throw new Error(`HTTP ${response.status} fetching public MHRHP family`)
    const records = MeshHiPSRuntime.readFamily(await response.json(), tile,
      this._descriptor.maxOrder, this._descriptor.meshRadius)
    if (this._disposed || signal.aborted) return
    const frame = this._publicFrame ?? records[0].publication
    const newFeatureFrames = new Map<string, string>()
    for (const record of records) {
      const prior = this.asset(record)
      if (!MeshHiPSRuntime.sameFrame(frame, record.publication) || prior &&
          !MeshHiPSRuntime.sameRecord(prior as MeshHiPSPublishedAsset, record)) {
        throw new Error('MHRHP repeated public tile/frame mismatch')
      }
      const feature = record.publication.feature
      if (feature) {
        const identity = JSON.stringify([feature.bytes, record.publication.featureOriginWorldXYZ])
        const previous = newFeatureFrames.get(feature.sha256) ?? this._featureFrames.get(feature.sha256)
        if (previous !== undefined && previous !== identity) throw new Error('MHRHP shared FEATURE frame mismatch')
        newFeatureFrames.set(feature.sha256, identity)
      }
    }
    for (const [sha, identity] of newFeatureFrames) this._featureFrames.set(sha, identity)
    this._publicFrame = frame
    for (const record of records) this._records.set(this.key(record), record)
    this._loadedFamilies.add(this.key(tile))
  }

  private discover(tile: MeshHiPSTileCoord): void {
    if ((!this._publicFrame && (this._nativeShardOrder === undefined || tile.order >= this._nativeShardOrder)) ||
        this._controller || this._disposed || this._failedFamilies.has(this.key(tile))) return
    const controller = new AbortController()
    this._controller = controller
    const task = this._publicFrame ? this.readPublicFamily(tile, controller.signal)
      : this.readNativeRoots(this.children(tile), controller.signal)
    void task.catch(error => {
      if (!this._disposed && !controller.signal.aborted) {
        this._failedFamilies.add(this.key(tile))
        this._error = String(error)
        console.warn('[MeshHiPSHierarchy] public family refused', error)
      }
    }).finally(() => {
      if (this._controller === controller) this._controller = null
    })
  }

  /** Use Astronomy's visible ancestor map, but replace complete four-child families. */
  candidate(visible: Map<number, number[]>, order: number): MeshHiPSTileCoord[] {
    if (!this._roots.length) return []
    if (!this._publicFrame && this._nativeShardOrder === undefined &&
        !visible.get(this._roots[0].order)?.includes(this._roots[0].ipix)) return []
    if (!this._frontier.length) return this._refused.has(this.signature(this._roots)) ? [] : this._roots.slice()

    const desired = (tile: MeshHiPSTileCoord): boolean =>
      tile.order < order && (visible.get(tile.order)?.includes(tile.ipix) ?? false)
    // Coarsen first, including direct return to a resident ancestor.
    const visit = (tile: MeshHiPSTileCoord): MeshHiPSTileCoord[] | null => {
      if (this._frontier.some(current => this.key(current) === this.key(tile)) ||
          !this._frontier.some(current => this.isDescendant(current, tile))) return null
      if (!desired(tile)) {
        const next = this._frontier.filter(current => !this.isDescendant(current, tile))
        next.push(tile)
        if (this.canStage(next) && !MHRHPSeam.unbalancedCoarseTiles(next).length) return next
        // A direct collapse may strand finer neighbors. Try a deeper
        // collapse first rather than submitting an invalid cut to the worker.
        if (tile.order >= this._descriptor.maxOrder) return null
      }
      for (const child of this.children(tile)) {
        const next = visit(child)
        if (next) return next
      }
      return null
    }
    for (const root of this._roots) {
      const coarser = visit(root)
      if (coarser) return coarser
    }
    for (const tile of this._frontier) {
      if (!desired(tile)) continue
      const children = this.refinementChildren(tile)
      if (!children.length || !children.every(child => this.asset(child))) {
        if (!MeshHiPSRuntime.isProtected(this.asset(tile)?.publication) ||
            this.asset(tile)?.publication?.runtime?.patch) this.discover(tile)
        continue
      }
      let next = this._frontier.flatMap(current => this.key(current) === this.key(tile) ? children : [current])
      // Balance the whole candidate atomically. Refining a prerequisite on
      // its own would allow the next coarsening pass to immediately undo it.
      let blocked = false
      for (let coarse = MHRHPSeam.unbalancedCoarseTiles(next); coarse.length;
        coarse = MHRHPSeam.unbalancedCoarseTiles(next)) {
        if (!this.canStage(next)) { blocked = true; break }
        for (const neighbor of coarse) {
          const family = this.refinementChildren(neighbor)
          if (!family.length || !family.every(child => this.asset(child))) {
            this.discover(neighbor)
            blocked = true
            break
          }
          next = next.flatMap(current => this.key(current) === this.key(neighbor) ? family : [current])
        }
        if (blocked) break
      }
      if (!blocked && this.canStage(next)) return next
    }
    return this.frontier
  }

  private canStage(next: MeshHiPSTileCoord[]): boolean {
    if (this._refused.has(this.signature(next))) return false
    const union = new Set([...this._frontier, ...next].map(tile => this.key(tile)))
    if (union.size > this._descriptor.maxCachedTiles ||
        (next.length > this._roots.length && next.length >= this._descriptor.maxCachedTiles)) return false
    return this.protectedFamily(next) !== null
  }

  /** A protected cut may change exactly one immediate four-child family.
   * Undefined = ordinary cut; null = unsupported protected transition.
   * Geometric authorization is exclusively performed by the seam worker. */
  private protectedFamily(next: MeshHiPSTileCoord[]): {
    parent: MeshHiPSTileCoord; children: MeshHiPSTileCoord[]
  } | null | undefined {
    if (!this._publicFrame || !this._frontier.length) return undefined
    const removed = this._frontier.filter(t => !next.some(n => this.key(n) === this.key(t)))
    const added = next.filter(t => !this._frontier.some(n => this.key(n) === this.key(t)))
    if (![...removed, ...added].some(t => MeshHiPSRuntime.isProtected(this.asset(t)?.publication))) return undefined
    const single = removed.length === 1 && added.length === 4 ? removed
      : added.length === 1 && removed.length === 4 ? added : undefined
    if (!single) return null
    const parent = single[0], children = this.children(parent)
    const group = single === removed ? added : removed
    if (!this.asset(parent)?.publication?.runtime?.patch ||
        children.some(child => !group.some(t => this.key(t) === this.key(child)))) return null
    return { parent, children }
  }

  /** Stage display-only repairs before publishing a new complete draw frontier. */
  commit(candidate: MeshHiPSTileCoord[], tiles: Map<string, MeshHiPSTile>): void {
    if (this._disposed || !this._roots.length || !this.canStage(candidate)) return
    // Uniform proofs cannot retain geometry that the viewer cache has evicted.
    for (const [order, proof] of this._verifiedUniformFrontiers) {
      if ([...proof].some(([key, surface]) => tiles.get(key)?.verifiedSurface !== surface)) {
        this._verifiedUniformFrontiers.delete(order)
      }
    }
    if (!candidate.length || this.signature(candidate) === this.signature(this._frontier)) {
      if (this._pendingSeam?.result) this._pendingSeam = null
      return
    }
    const entries = candidate.map(coord => tiles.get(this.key(coord)))
    if (entries.some(tile => tile?.failed)) {
      this._refused.add(this.signature(candidate))
      this._error = 'MHRHP frontier contains a failed asset'
      return
    }
    if (entries.some(tile => !tile?.ready)) return
    // Vertex Adaptive preserves the original boundary; never invoke F1.5 repair.
    if (this._descriptor.adaptiveIndexSha) {
      try {
        const next = entries.map(tile => tile!.verifiedSurface)
        if (next.some(surface => !surface)) throw new Error('Adaptive frontier requires verified surfaces')
        if (this._frontier.length) {
          const previous = this._frontier.map(coord => tiles.get(this.key(coord))?.verifiedSurface)
          if (previous.some(surface => !surface)) throw new Error('Adaptive previous frontier is not resident')
          this.verifyAdaptiveBoundary(previous as MHRHPSurface[], next as MHRHPSurface[])
        } else if (this.signature(candidate) !== this.signature(this._roots)) return
      } catch (error) {
        this._refused.add(this.signature(candidate))
        this._error = String(error)
        return
      }
      this._frontier = candidate.slice()
      this._error = undefined
      console.info('[Vertex Adaptive] committed frontier', candidate.map(t => this.key(t)))
      return
    }
    const staged = new Map<MeshHiPSTile, MeshHiPSGpuMesh>()
    const uniformOrder = candidate.every(tile => tile.order === candidate[0].order)
      ? candidate[0].order : undefined
    let verifiedUniform: Map<string, MHRHPSurface> | undefined
    try {
      const inputs: MHRHPDisplayTile[] = entries.map(tile => {
        const surface = tile!.verifiedSurface
        if (!surface) throw new Error('MHRHP frontier requires a SHA-verified surface')
        if (this._publicFrame) {
          if (!tile!.verifiedRuntimeTile) throw new Error('MHRHP public frontier requires verified runtime metadata')
          return tile!.verifiedRuntimeTile
        }
        return { tile: tile!.coord, surface, assetShaVerified: true, geometryDecoded: true, bodyCenterXYZ: [0, 0, 0] }
      })
      const gridSize = this._publicFrame?.gridSize ?? this._nativeGridSize ?? tiles.get(this.key(this._roots[0]))?.verifiedSurface?.gridSize
      if (!gridSize || inputs.some(input => input.surface.gridSize !== gridSize)) {
        throw new Error('MHRHP frontier grid size mismatch')
      }
      const cached = uniformOrder === undefined ? undefined : this._verifiedUniformFrontiers.get(uniformOrder)
      const surfaces = new Map(inputs.map(input => [this.key(input.tile), input.surface]))
      // A reordered cut is equivalent, but a replaced surface must be checked
      // again. The checkpoint and decoded originals are immutable in this layer.
      const family = this.protectedFamily(candidate)
      if (family === null) return
      const verifiedFamilyTile = (coord: MeshHiPSTileCoord): MeshHiPSRuntimeTile => {
        const tile = tiles.get(this.key(coord))
        if (!tile?.ready || !tile.verifiedRuntimeTile || tile.verifiedSurface !== tile.verifiedRuntimeTile.surface) {
          throw new Error('MHRHP protected transition requires five resident verified runtime assets')
        }
        surfaces.set(this.key(coord), tile.verifiedRuntimeTile.surface)
        return tile.verifiedRuntimeTile
      }
      if (family) {
        // Start all resident proof requests concurrently; do not short-circuit
        // at the first missing asset. Never send an incomplete DIRECT proof.
        const proofTiles = [family.parent, ...family.children].map(coord => tiles.get(this.key(coord)))
        if (proofTiles.some(tile => !tile?.ready)) return
        const complete = proofTiles.map(tile => tile!.ensureProtectedAssets())
        if (complete.some(ready => !ready)) return
      }
      const familySources = family ? {
        parent: verifiedFamilyTile(family.parent), children: family.children.map(verifiedFamilyTile)
      } : undefined
      const protectedFamily = familySources ? MeshHiPSRuntime.protectedProof(familySources.parent, familySources.children) : undefined
      // A cached uniform seam proof is not a protected transition proof. Bind
      // the worker result to the resident surfaces on BOTH sides of the swap.
      const alreadyVerified = !protectedFamily && cached !== undefined && surfaces.size === inputs.length &&
        this.sameSurfaces(cached, surfaces)
      if (!alreadyVerified) {
        const n2 = this._n2Mode ? entries.map(tile => {
          if (!tile!.diagnosticN2) throw new Error('N2 diagnostic source missing')
          return tile!.diagnosticN2
        }) : undefined
        const result = this.prepareSeam({ tiles: inputs, roots: this._roots, n2, protectedFamily }, surfaces,
          familySources ? [familySources.parent, ...familySources.children] : undefined)
        if (!result) return // Keep drawing the previous frontier while the worker runs.
        if ('error' in result) throw new Error(result.error)
        for (const item of result.repairs) {
          const tile = tiles.get(this.key(item.tile))!
          staged.set(tile, tile.stageDisplayMesh(item.mesh, item.normals))
        }
        if (!protectedFamily && uniformOrder !== undefined && !result.repairs.length) verifiedUniform = surfaces
      }
    } catch (error) {
      for (const [tile, mesh] of staged) tile.releaseMesh(mesh)
      this._refused.add(this.signature(candidate))
      this._error = String(error)
      console.warn('[MeshHiPSHierarchy] retaining previous frontier', error)
      return
    }
    // All allocations and geometric checks succeeded. Swap only references
    // (no WebGL calls), publish coverage, then release the old variants.
    const affected = new Set([...this._frontier, ...candidate].map(coord => tiles.get(this.key(coord))!))
    const previous = new Map<MeshHiPSTile, MeshHiPSGpuMesh | null>()
    for (const tile of affected) previous.set(tile, tile.replaceDisplayMesh(staged.get(tile) ?? null))
    this._frontier = candidate.slice()
    if (uniformOrder !== undefined && verifiedUniform) {
      this._verifiedUniformFrontiers.set(uniformOrder, verifiedUniform)
    }
    this._error = undefined
    for (const [tile, mesh] of previous) tile.releaseMesh(mesh)
  }

  /** Compare the oriented boundary of two resident cuts, including holes.
   * Regional single-hit only: no inferred connectivity or geometry repair.
   * World coordinates are canonicalized at micrometre resolution in metres.
   */
  private verifyAdaptiveBoundary(previous: MHRHPSurface[], next: MHRHPSurface[]): void {
    const params = new URLSearchParams(globalThis.location?.search ?? '')
    const bypass = params.has('mhrhpUncachedBoundary')
    const profile = params.has('mhrhpProfile')
    const started = profile ? performance.now() : 0
    let hits = 0, misses = 0, prepared = 0
    const boundary = (surfaces: MHRHPSurface[]): Map<string, number> => {
      const edges = new Map<string, number>()
      for (const surface of surfaces) {
        let rim = bypass ? undefined : this._adaptiveBoundaries.get(surface)
        if (!rim) {
          rim = bypass ? undefined : MeshHiPSDecodePool.boundary(surface)
          if (rim) prepared++
          else { rim = this.adaptiveBoundary(surface); misses++ }
          if (!bypass) this._adaptiveBoundaries.set(surface, rim)
        } else hits++
        for (const [edge, sign] of rim) {
          const count = (edges.get(edge) ?? 0) + sign
          if (count) edges.set(edge, count)
          else edges.delete(edge)
        }
      }
      return edges
    }
    const a = boundary(previous), b = boundary(next)
    if (profile) console.info('[MHRHP boundary profile]', {
      ms: performance.now() - started, hits, misses, prepared, previous: previous.length, next: next.length, bypass,
    })
    if (a.size !== b.size || [...a].some(([edge, sign]) => b.get(edge) !== sign))
      throw new Error('Adaptive frontier changes oriented coverage boundary')
  }

  private adaptiveBoundary(surface: MHRHPSurface): Map<string, number> {
    return adaptiveBoundary(surface)
  }

  // At most one job in flight. A completed result is consumed only in draw(),
  // for the exact candidate and unchanged source surfaces. No stale GPU upload.
  private prepareSeam(request: MeshHiPSSeamRequest, surfaces: Map<string, MHRHPSurface>,
    protectedAssets?: MHRHPDisplayTile[]): MeshHiPSSeamResult | undefined {
    const signature = this.signature(request.tiles.map(tile => tile.tile)) +
      (request.protectedFamily ? `|protected:${this.key(request.protectedFamily.parent.tile)}` : '')
    const pending = this._pendingSeam
    if (pending) {
      if (!pending.result) return undefined
      this._pendingSeam = null
      const sameProtectedAssets = protectedAssets
        ? pending.protectedAssets?.length === protectedAssets.length &&
          protectedAssets.every((asset, i) => pending.protectedAssets![i] === asset)
        : !pending.protectedAssets
      if (pending.signature === signature && sameProtectedAssets && this.sameSurfaces(pending.surfaces, surfaces)) {
        return pending.result
      }
      // The camera has requested another cut; discard the old proof/repairs.
    }

    const worker = this._seamWorker ?? (this._seamWorker = this._createSeamWorker())
    const job: PendingSeam = { signature, surfaces, protectedAssets }
    this._pendingSeam = job
    const fail = (message: string): void => {
      if (this._pendingSeam !== job) return
      job.result = { error: message }
      worker.terminate()
      this._seamWorker = null
    }
    worker.onmessage = (event: MessageEvent<MeshHiPSSeamResult>) => {
      if (this._pendingSeam === job) job.result = event.data
    }
    worker.onerror = event => {
      event.preventDefault()
      fail(event.message || 'MHRHP seam worker failed')
    }
    worker.onmessageerror = () => fail('Invalid MHRHP seam worker message')
    try {
      // Do not transfer/detach the resident arrays used by the current renderer.
      worker.postMessage(request)
    } catch (error) {
      fail(String(error))
    }
    return undefined
  }

  private sameSurfaces(a: Map<string, MHRHPSurface>, b: Map<string, MHRHPSurface>): boolean {
    return a.size === b.size && [...b].every(([key, surface]) => a.get(key) === surface)
  }

  // The SHA-verified regional index is exhaustive. Its legacy canRefine
  // flag means four children exist, not that a partial cut is forbidden.
  // The oriented coverage gate in commit remains mandatory for every cut.
  private refinementChildren(tile: MeshHiPSTileCoord): MeshHiPSTileCoord[] {
    if (tile.order >= this._descriptor.maxOrder) return []
    const children = this.children(tile)
    return this._descriptor.adaptiveIndexSha ? children.filter(child => this.asset(child)) : children
  }

  private children(tile: MeshHiPSTileCoord): MeshHiPSTileCoord[] {
    return [0, 1, 2, 3].map(q => ({ order: tile.order + 1, ipix: tile.ipix * 4 + q }))
  }

  private isDescendant(tile: MeshHiPSTileCoord, ancestor: MeshHiPSTileCoord): boolean {
    return tile.order >= ancestor.order && Math.floor(tile.ipix / 4 ** (tile.order - ancestor.order)) === ancestor.ipix
  }

  private signature(tiles: MeshHiPSTileCoord[]): string {
    return tiles.map(tile => this.key(tile)).sort().join(',')
  }

  private key(tile: MeshHiPSTileCoord): string { return `${tile.order}/${tile.ipix}` }
}
