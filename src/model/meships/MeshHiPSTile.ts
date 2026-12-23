/*
 * AstroViewer
 * Copyright (C) Fabrizio Giordano
 * SPDX-License-Identifier: LicenseRef-AstroViewer-Dual-License
 */

import { MeshHiPSShaderProgram } from '../../shader/MeshHiPSShaderProgram.js'
import { OBJMeshParser } from './OBJMeshParser.js'
import { GLBMeshParser } from './GLBMeshParser.js'
import { MeshHiPSN2Diagnostics } from './MeshHiPSN2Diagnostics.js'
import type { N2Source } from './MeshHiPSN2Diagnostics.js'
import { MHRHPMeshParser } from './MHRHPMeshParser.js'
import type { MHRHPDisplayMesh, MHRHPSurface } from 'astrospatial-core/mhrhp'
import { MeshHiPSRuntime } from './MeshHiPSRuntime.js'
import type { MeshHiPSPublishedAsset, MeshHiPSRuntimeTile, MeshHiPSRuntimeAssetStore, RuntimeAsset } from './MeshHiPSRuntime.js'
import type { MeshHiPSAsset } from './MeshHiPSHierarchy.js'
import type { MeshHiPSGpuMesh, MeshHiPSMesh, MeshHiPSTileCoord } from './MeshHiPSTypes.js'

import type { MeshHiPSPickGeometry } from './MeshHiPSSurfacePicker.js'

type Mat4 = Float32Array

export class MeshHiPSTile {
  private readonly _pickGeometry = new WeakMap<MeshHiPSGpuMesh, MeshHiPSPickGeometry>()
  private readonly _renderRadii = new WeakMap<MeshHiPSGpuMesh, number>()
  private _gpuMesh: MeshHiPSGpuMesh | null = null
  private _displayMesh: MeshHiPSGpuMesh | null = null
  private _featureMesh: MeshHiPSGpuMesh | null = null
  private _patchIndex: WebGLBuffer | null = null
  private _patchPending?: Promise<void>
  private _featurePending?: Promise<void>
  private _patchError?: Error
  private _featureError?: Error
  private _auxiliaryController = new AbortController()
  private _leases = new Map<string, { bytes: Promise<ArrayBuffer>; release: () => void }>()
  private _showPatch = false
  private _showFeature = true
  private _verifiedRuntimeTile: MeshHiPSRuntimeTile | null = null
  private _diagnosticN2?: N2Source
  private _verifiedSurface: MHRHPSurface | null = null
  private _ready = false
  private _loading = false
  private _failed = false
  private _disposed = false
  private _abortController: AbortController | null = null
  private _lastUsedAt = 0
  private _createdAt = Date.now()

  constructor(
    readonly coord: MeshHiPSTileCoord,
    private _url: string,
    private _webgl: WebGL2RenderingContext,
    private _shaderProgram: MeshHiPSShaderProgram,
    private _asset?: MeshHiPSAsset,
    private _referenceRadius?: number,
    private _leafOrder?: number,
    private _auxiliaryOptions?: { showPatch: boolean; showFeature: boolean; store?: MeshHiPSRuntimeAssetStore },
  ) {
    if (_auxiliaryOptions) {
      this._showPatch = _auxiliaryOptions.showPatch
      this._showFeature = _auxiliaryOptions.showFeature
    }
    void this.load()
  }

  get diagnosticN2(): N2Source | undefined { return this._diagnosticN2 }

  get verifiedSurface(): MHRHPSurface | null {
    return this._verifiedSurface
  }

  get verifiedRuntimeTile(): MeshHiPSRuntimeTile | null {
    return this._verifiedRuntimeTile
  }

  /** Bound of the actual uploaded positions, including repaired surface and FEATURE. */
  get renderRadius(): number | undefined {
    const surface = this._displayMesh ?? this._gpuMesh
    if (!this._ready || !surface) return undefined
    const radius = this._renderRadii.get(surface)
    const featureRadius = this._featureMesh ? this._renderRadii.get(this._featureMesh) : 0
    return radius === undefined || featureRadius === undefined
      ? undefined : Math.max(radius, featureRadius)
  }

  get ready(): boolean {
    return this._ready
  }

  get loading(): boolean {
    return this._loading
  }

  get failed(): boolean {
    return this._failed
  }

  get lastUsedAt(): number {
    return this._lastUsedAt
  }

  get createdAt(): number {
    return this._createdAt
  }

  touch(): void {
    this._lastUsedAt = Date.now()
  }

  draw(
    pMatrix: Mat4,
    vMatrix: Mat4,
    mMatrix: Mat4,
    color: [number, number, number, number],
    wireframe: boolean,
    quadrants?: ReadonlySet<number>,
    drawnFeatures?: Set<string>,
  ): boolean {
    if (this._disposed) return false
    this.touch()
    const gpuMesh = this._displayMesh ?? this._gpuMesh
    if (!this._ready || !gpuMesh) return false
    if (quadrants && !gpuMesh.quadrants?.length) return false

    this._shaderProgram.enableShaders(pMatrix, vMatrix, mMatrix, color)
    this.drawMesh(gpuMesh, wireframe, quadrants)
    if (this._patchIndex && this._gpuMesh && this._verifiedRuntimeTile?.patchEdges?.length) {
      // Draw the original directed boundary only; never generate a cap.
      const source = this._gpuMesh
      this.drawMesh({ ...source, lineIndexBuffer: this._patchIndex,
        lineIndexCount: this._verifiedRuntimeTile.patchEdges.length * 2 }, true)
    }
    const featureSha = this._verifiedRuntimeTile?.featureAsset?.sha256
    if (this._featureMesh && featureSha && !drawnFeatures?.has(featureSha)) {
      this.drawMesh(this._featureMesh, wireframe)
      drawnFeatures?.add(featureSha)
    }
    return true
  }

  /** Geometry of the same complete surface/FEATURE selected by draw(). */
  pickGeometry(drawnFeatures: Set<string>): { geometry: MeshHiPSPickGeometry; kind: 'surface' | 'feature' }[] {
    const mesh = this._displayMesh ?? this._gpuMesh
    if (this._disposed || !this._ready || !mesh) return []
    const result: { geometry: MeshHiPSPickGeometry; kind: 'surface' | 'feature' }[] = []
    const surface = this._pickGeometry.get(mesh)
    if (surface) result.push({ geometry: surface, kind: 'surface' })
    const sha = this._verifiedRuntimeTile?.featureAsset?.sha256
    if (this._featureMesh && sha && !drawnFeatures.has(sha)) {
      const feature = this._pickGeometry.get(this._featureMesh)
      if (feature) result.push({ geometry: feature, kind: 'feature' })
      drawnFeatures.add(sha)
    }
    return result
  }

  private drawMesh(gpuMesh: MeshHiPSGpuMesh, wireframe: boolean, quadrants?: ReadonlySet<number>): void {
    const gl = this._webgl
    gl.bindBuffer(gl.ARRAY_BUFFER, gpuMesh.positionBuffer)
    gl.vertexAttribPointer(
      this._shaderProgram.locations.vertexPositionAttribute,
      3,
      gl.FLOAT,
      false,
      0,
      0,
    )
    gl.enableVertexAttribArray(this._shaderProgram.locations.vertexPositionAttribute)

    if (this._shaderProgram.locations.vertexNormalAttribute >= 0) {
      gl.bindBuffer(gl.ARRAY_BUFFER, gpuMesh.normalBuffer)
      gl.vertexAttribPointer(
        this._shaderProgram.locations.vertexNormalAttribute,
        3,
        gl.FLOAT,
        false,
        0,
        0,
      )
      gl.enableVertexAttribArray(this._shaderProgram.locations.vertexNormalAttribute)
    }

    if (quadrants) {
      for (const quadrantIndex of quadrants) {
        const quadrant = gpuMesh.quadrants?.[quadrantIndex]
        if (!quadrant) continue
        gl.bindBuffer(
          gl.ELEMENT_ARRAY_BUFFER,
          wireframe ? quadrant.lineIndexBuffer : quadrant.indexBuffer,
        )
        gl.drawElements(
          wireframe ? gl.LINES : gl.TRIANGLES,
          wireframe ? quadrant.lineIndexCount : quadrant.indexCount,
          gpuMesh.indexType,
          0,
        )
      }
    } else {
      gl.bindBuffer(
        gl.ELEMENT_ARRAY_BUFFER,
        wireframe ? gpuMesh.lineIndexBuffer : gpuMesh.indexBuffer,
      )
      gl.drawElements(
        wireframe ? gl.LINES : gl.TRIANGLES,
        wireframe ? gpuMesh.lineIndexCount : gpuMesh.indexCount,
        gpuMesh.indexType,
        0,
      )
    }

    gl.disableVertexAttribArray(this._shaderProgram.locations.vertexPositionAttribute)
    if (this._shaderProgram.locations.vertexNormalAttribute >= 0) {
      gl.disableVertexAttribArray(this._shaderProgram.locations.vertexNormalAttribute)
    }
  }

  dispose(): void {
    if (this._disposed) return
    this._disposed = true
    this._abortController?.abort()
    this._abortController = null
    this._auxiliaryController.abort()
    for (const lease of this._leases.values()) lease.release()
    this._leases.clear()
    this.releasePatch()
    this.releaseMesh(this._displayMesh)
    this.releaseMesh(this._gpuMesh)
    this.releaseMesh(this._featureMesh)
    this._featureMesh = null
    this._verifiedRuntimeTile = null
    this._displayMesh = null
    this._gpuMesh = null
    this._verifiedSurface = null
    this._diagnosticN2 = undefined
    this._ready = false
    this._loading = false
    this._failed = false
  }

  /** Temporary coarse-side geometry; never changes the decoded source mesh. */
  stageDisplayMesh(mesh: MHRHPDisplayMesh, normals?: Float32Array): MeshHiPSGpuMesh {
    if (this._disposed || !this._verifiedSurface) throw new Error('Unverified MHRHP display tile')
    const center = this._verifiedRuntimeTile?.bodyCenterXYZ ?? [0, 0, 0]
    const positions = Float64Array.from(mesh.xyz.flat(), (value, i) => value - center[i % 3])
    const indices = Uint32Array.from(mesh.triangles.flat())
    if (this._diagnosticN2 && !normals) throw new Error('N2 diagnostic repair normals missing')
    return this.uploadMesh(MHRHPMeshParser.toRenderMesh(positions, indices,
      this._verifiedSurface.referenceRadiusMeters, normals), false, positions, this._verifiedSurface.referenceRadiusMeters)
  }

  replaceDisplayMesh(mesh: MeshHiPSGpuMesh | null): MeshHiPSGpuMesh | null {
    const previous = this._displayMesh
    this._displayMesh = mesh
    return previous
  }

  releaseMesh(mesh: MeshHiPSGpuMesh | null): void {
    if (!mesh) return
    this._pickGeometry.delete(mesh)
    const gl = this._webgl
    if (mesh.positionBuffer) gl.deleteBuffer(mesh.positionBuffer)
    if (mesh.normalBuffer) gl.deleteBuffer(mesh.normalBuffer)
    if (mesh.indexBuffer) gl.deleteBuffer(mesh.indexBuffer)
    if (mesh.lineIndexBuffer) gl.deleteBuffer(mesh.lineIndexBuffer)
    for (const quadrant of mesh.quadrants ?? []) {
      gl.deleteBuffer(quadrant.indexBuffer)
      gl.deleteBuffer(quadrant.lineIndexBuffer)
    }
  }

  private async load(): Promise<void> {
    if (this._disposed || this._loading || this._ready) return

    const controller = new AbortController()
    this._abortController = controller
    this._loading = true
    const profile = new URLSearchParams(globalThis.location?.search ?? '').has('mhrhpProfile')
    let phaseStart = performance.now()
    const phase = (name: string) => {
      const end = performance.now()
      if (profile) console.info('[MHRHP profile]', { url: this._url, phase: name, ms: end - phaseStart })
      phaseStart = end
    }
    try {
      const resp = await fetch(this._url, { signal: controller.signal })
      if (this._disposed) return
      if (!resp.ok) throw new Error(`HTTP ${resp.status} fetching ${this._url}`)

      const mhrhp = /\.(mhrhp|adlbl)$/i.test(this._url)
      const data = mhrhp || this._url.toLowerCase().endsWith('.glb')
        ? await resp.arrayBuffer()
        : await resp.text()
      if (this._disposed) return

      phase('geometry-fetch')
      let mesh: MeshHiPSMesh
      let featureMesh: MeshHiPSMesh | undefined
      let sourceXYZ: Float64Array | undefined
      let featureXYZ: Float64Array | undefined
      let referenceRadius: number | undefined
      let runtimeTile: MeshHiPSRuntimeTile | undefined
      if (typeof data === 'string') {
        mesh = OBJMeshParser.parse(data)
      } else if (mhrhp && this._asset) {
        if (data.byteLength !== this._asset.bytes) throw new Error('MHRHP asset byte count mismatch')
        const surface = await MHRHPMeshParser.decode(data, this.coord, this._asset.sha256, controller.signal)
        if (this._disposed || controller.signal.aborted) return
        phase('geometry-decode')
        sourceXYZ = surface.worldXYZ
        referenceRadius = surface.referenceRadiusMeters
        if (this._asset.publication) {
          if (!this._url.endsWith(this._asset.file)) throw new Error('Public MHRHP asset URL mismatch')
          const baseUrl = this._url.slice(0, -this._asset.file.length)
          runtimeTile = await MeshHiPSRuntime.verifyTile(surface, this._asset as MeshHiPSPublishedAsset,
            baseUrl, controller.signal, this._leafOrder!, !this._auxiliaryOptions)
          if (runtimeTile.feature) {
            const feature = runtimeTile.feature
            const localXYZ = Float64Array.from(feature.worldXYZ, (value, i) => value - runtimeTile!.bodyCenterXYZ[i % 3])
            featureXYZ = localXYZ
            featureMesh = MHRHPMeshParser.toRenderMesh(localXYZ, feature.indices, surface.referenceRadiusMeters)
          }
        } else if (this._asset.adaptiveGridSize !== undefined) {
          if (!this._url.endsWith(this._asset.file) || surface.encoding !== this._asset.encoding ||
              surface.gridSize !== this._asset.adaptiveGridSize || surface.referenceRadiusMeters !== this._referenceRadius ||
              surface.leafOrder !== this._leafOrder) throw new Error('Adaptive asset encoding or frame mismatch')
        } else {
          const leaf = this._asset.encoding === 'RADIAL_F32'
          if (surface.referenceRadiusMeters !== this._referenceRadius || surface.leafOrder !== this._leafOrder ||
            (leaf ? surface.encoding !== 'MHRADL01' : surface.encoding !== 'MHR15B01' || surface.version !== 3)) {
            throw new Error('MHRHP asset encoding or frame mismatch')
          }
        }
        if (this._disposed) return
        const diagnostic = this._asset.diagnosticN2
        if (diagnostic) {
          if (runtimeTile) throw new Error('N2 diagnostic cannot be used with public runtime')
          phase('geometry-validation')
          const normals = await MeshHiPSN2Diagnostics.load(diagnostic.url, diagnostic.record,
            surface, this._asset.sha256, controller.signal)
          if (this._disposed) return
          phase('normal-fetch-verify-decode')
          this._diagnosticN2 = { mode: diagnostic.mode, normals }
        }
        mesh = MHRHPMeshParser.toRenderMesh(surface.worldXYZ, surface.indices, surface.referenceRadiusMeters,
          this._diagnosticN2 ? MeshHiPSN2Diagnostics.original(surface, this._diagnosticN2) : undefined)
        this._verifiedSurface = runtimeTile?.surface ?? surface
      } else if (mhrhp) {
        if (/\.adlbl$/i.test(this._url)) throw new Error('Adaptive asset requires verified index')
        mesh = await MHRHPMeshParser.parse(data, this.coord)
      } else {
        mesh = await GLBMeshParser.parse(data)
      }
      if (this._disposed) return

      phase('render-mesh')
      const surfaceMesh = this.uploadMesh(mesh, !mhrhp, sourceXYZ, referenceRadius)
      try {
        this._featureMesh = featureMesh ? this.uploadMesh(featureMesh, false, featureXYZ, referenceRadius) : null
      } catch (error) {
        this.releaseMesh(surfaceMesh)
        throw error
      }
      phase('gpu-submit')
      this._gpuMesh = surfaceMesh
      this._verifiedRuntimeTile = runtimeTile ?? null
      this._ready = true
      this._failed = false
      this.refreshAuxiliary()
    } catch (error) {
      if (!this._disposed && !controller.signal.aborted) {
        console.warn('[MeshHiPSTile] load failed', this._url, error)
        this._failed = true
        this._ready = false
        this._verifiedSurface = null
        this._diagnosticN2 = undefined
        this._verifiedRuntimeTile = null
      }
    } finally {
      if (this._abortController === controller) this._abortController = null
      this._loading = false
    }
  }

  /** Visibility and proof are independent. GPU allocations are dropped on OFF;
   * proof arrays are retained only for the lifetime of the resident SURFACE. */
  setAuxiliaryVisibility(showPatch: boolean, showFeature: boolean): void {
    if (this._disposed || this._showPatch === showPatch && this._showFeature === showFeature) return
    this._showPatch = showPatch
    this._showFeature = showFeature
    if (!showPatch) this.releasePatch()
    if (!showFeature) {
      this.releaseMesh(this._featureMesh)
      this._featureMesh = null
    }
    this.refreshAuxiliary()
  }

  /** A protected cut must wait for the full existing proof, even with display OFF. */
  ensureProtectedAssets(): boolean {
    if (!this._verifiedRuntimeTile) return false
    if (this._patchError) throw this._patchError
    if (this._featureError) throw this._featureError
    const p = this._asset?.publication
    if (!p) return true
    if (p.patchEdges.length && !this._verifiedRuntimeTile.patchVerified) this.requestPatch()
    if (p.feature && !this._verifiedRuntimeTile.feature) this.requestFeature()
    return (!p.patchEdges.length || !!this._verifiedRuntimeTile.patchVerified) &&
      (!p.feature || !!this._verifiedRuntimeTile.feature)
  }

  private readAuxiliary(ref: RuntimeAsset): Promise<ArrayBuffer> {
    const base = this._url.slice(0, -this._asset!.file.length)
    const store = this._auxiliaryOptions?.store
    if (!store) return MeshHiPSRuntime.readAsset(base, ref, this._auxiliaryController.signal)
    let lease = this._leases.get(ref.file)
    if (!lease) {
      lease = store.acquire(base, ref)
      this._leases.set(ref.file, lease)
    }
    return lease.bytes
  }

  private requestPatch(): void {
    if (this._disposed || this._patchPending || this._patchError || !this._verifiedRuntimeTile) return
    const source = this._verifiedRuntimeTile
    this._patchPending = MeshHiPSRuntime.verifyPatch(source, this._asset as MeshHiPSPublishedAsset,
      ref => this.readAuxiliary(ref)).then(patchVerified => {
      if (!this._disposed && this._verifiedRuntimeTile?.surface === source.surface) {
        this._verifiedRuntimeTile = { ...this._verifiedRuntimeTile, patchVerified }
        this.refreshAuxiliary()
      }
    }).catch(error => {
      if (!this._disposed) {
        this._patchError = error instanceof Error ? error : new Error(String(error))
        console.warn('[MeshHiPSTile] PATCH proof failed', this._url, error)
      }
    }).finally(() => { this._patchPending = undefined })
  }

  private requestFeature(): void {
    if (this._disposed || this._featurePending || this._featureError || !this._verifiedRuntimeTile) return
    const source = this._verifiedRuntimeTile
    this._featurePending = MeshHiPSRuntime.verifyFeature(source, this._asset as MeshHiPSPublishedAsset,
      ref => this.readAuxiliary(ref)).then(feature => {
      if (!this._disposed && this._verifiedRuntimeTile?.surface === source.surface) {
        this._verifiedRuntimeTile = { ...this._verifiedRuntimeTile, feature }
        this.refreshAuxiliary()
      }
    }).catch(error => {
      if (!this._disposed) {
        this._featureError = error instanceof Error ? error : new Error(String(error))
        console.warn('[MeshHiPSTile] FEATURE proof failed', this._url, error)
      }
    }).finally(() => { this._featurePending = undefined })
  }

  private refreshAuxiliary(): void {
    const tile = this._verifiedRuntimeTile
    if (this._disposed || !this._ready || !tile) return
    if (this._showPatch && tile.patchEdges?.length && !this._patchIndex) {
      if (!tile.patchVerified) this.requestPatch()
      else if (!this._patchError) {
        try {
          const gl = this._webgl
          const buffer = gl.createBuffer()
          if (!buffer) throw new Error('Could not allocate PATCH contour')
          try {
            gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buffer)
            gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, Uint32Array.from(tile.patchEdges.flat()), gl.STATIC_DRAW)
            this._patchIndex = buffer
          } catch (error) { gl.deleteBuffer(buffer); throw error }
        } catch (error) { console.warn('[MeshHiPSTile] PATCH display failed', this._url, error) }
      }
    }
    if (this._showFeature && tile.featureAsset && !this._featureMesh) {
      if (!tile.feature) this.requestFeature()
      else if (!this._featureError) {
        try {
          const positions = Float64Array.from(tile.feature.worldXYZ, (value, i) => value - tile.bodyCenterXYZ[i % 3])
          this._featureMesh = this.uploadMesh(MHRHPMeshParser.toRenderMesh(positions, tile.feature.indices,
            tile.surface.referenceRadiusMeters), false, positions, tile.surface.referenceRadiusMeters)
        } catch (error) { console.warn('[MeshHiPSTile] FEATURE display failed', this._url, error) }
      }
    }
  }

  private releasePatch(): void {
    if (this._patchIndex) this._webgl.deleteBuffer(this._patchIndex)
    this._patchIndex = null
  }

  private uploadMesh(mesh: MeshHiPSMesh, useQuadrants: boolean, sourceXYZ?: Float64Array, referenceRadius?: number): MeshHiPSGpuMesh {
    const gl = this._webgl
    const allocatedBuffers: WebGLBuffer[] = []
    const createBuffer = (): WebGLBuffer => {
      const buffer = gl.createBuffer()
      if (!buffer) throw new Error(`Could not create MeshHiPS buffer for ${this.key}`)
      allocatedBuffers.push(buffer)
      return buffer
    }

    try {
      const positionBuffer = createBuffer()
      const normalBuffer = createBuffer()
      const indexBuffer = createBuffer()
      const lineIndexBuffer = createBuffer()
      const lineIndices = this.buildLineIndices(mesh.indices)
      const quadrantIndices = useQuadrants ? this.buildQuadrantIndices(mesh) : []

      gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer)
      gl.bufferData(gl.ARRAY_BUFFER, mesh.positions, gl.STATIC_DRAW)

      gl.bindBuffer(gl.ARRAY_BUFFER, normalBuffer)
      gl.bufferData(gl.ARRAY_BUFFER, mesh.normals, gl.STATIC_DRAW)

      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer)
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW)

      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, lineIndexBuffer)
      gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, lineIndices, gl.STATIC_DRAW)

      const quadrants = quadrantIndices.map((indices) => {
        const quadrantIndexBuffer = createBuffer()
        const quadrantLineIndexBuffer = createBuffer()
        const quadrantLines = this.buildLineIndices(indices)
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, quadrantIndexBuffer)
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW)
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, quadrantLineIndexBuffer)
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, quadrantLines, gl.STATIC_DRAW)
        return {
          indexBuffer: quadrantIndexBuffer,
          lineIndexBuffer: quadrantLineIndexBuffer,
          indexCount: indices.length,
          lineIndexCount: quadrantLines.length,
        }
      })

      const uploaded = {
        positionBuffer,
        normalBuffer,
        indexBuffer,
        lineIndexBuffer,
        indexCount: mesh.indices.length,
        lineIndexCount: lineIndices.length,
        indexType: gl.UNSIGNED_INT,
        quadrants,
      }
      let radiusSquared = 0
      for (let i = 0; i < mesh.positions.length; i += 3) {
        const x = mesh.positions[i], y = mesh.positions[i + 1], z = mesh.positions[i + 2]
        radiusSquared = Math.max(radiusSquared, x * x + y * y + z * z)
      }
      this._renderRadii.set(uploaded, Math.sqrt(radiusSquared))
      if (sourceXYZ && referenceRadius) this._pickGeometry.set(uploaded, {
        positions: mesh.positions, indices: mesh.indices, sourceXYZ, referenceRadius,
      })
      return uploaded
    } catch (error) {
      for (const buffer of allocatedBuffers) gl.deleteBuffer(buffer)
      throw error
    }
  }

  private buildQuadrantIndices(mesh: MeshHiPSMesh): Uint32Array[] {
    const verticesPerSide = Math.sqrt(mesh.positions.length / 3)
    const grid = verticesPerSide - 1
    if (!Number.isInteger(verticesPerSide) || grid < 2 || grid % 2 !== 0) {
      throw new Error(`MeshHiPS tile ${this.key} must contain an even square grid`)
    }

    const half = grid / 2
    return [0, 1, 2, 3].map((quadrant) => {
      const startColumn = quadrant % 2 === 0 ? 0 : half
      const startRow = quadrant < 2 ? 0 : half
      const indices = new Uint32Array(half * half * 6)
      let output = 0

      for (let row = startRow; row < startRow + half; row++) {
        for (let column = startColumn; column < startColumn + half; column++) {
          const topLeft = row * verticesPerSide + column
          const topRight = topLeft + 1
          const bottomLeft = topLeft + verticesPerSide
          const bottomRight = bottomLeft + 1
          indices[output++] = topLeft
          indices[output++] = topRight
          indices[output++] = bottomRight
          indices[output++] = topLeft
          indices[output++] = bottomRight
          indices[output++] = bottomLeft
        }
      }
      return indices
    })
  }

  private buildLineIndices(indices: Uint32Array): Uint32Array {
    const lines = new Uint32Array(indices.length * 2)
    let out = 0
    for (let i = 0; i < indices.length; i += 3) {
      const a = indices[i]
      const b = indices[i + 1]
      const c = indices[i + 2]
      lines[out++] = a
      lines[out++] = b
      lines[out++] = b
      lines[out++] = c
      lines[out++] = c
      lines[out++] = a
    }
    return lines
  }

  private get key(): string {
    return `${this.coord.order}/${this.coord.ipix}`
  }
}
