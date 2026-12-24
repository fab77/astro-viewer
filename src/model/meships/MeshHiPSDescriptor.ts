/*
 * AstroViewer
 * Copyright (C) Fabrizio Giordano
 * SPDX-License-Identifier: LicenseRef-AstroViewer-Dual-License
 */

import type { MeshHiPSConfig, MeshHiPSTileCoord } from './MeshHiPSTypes.js'

export interface MeshHiPSFrustumBounds {
  readonly status: 'diagnostic' | 'published'
  readonly shell: { readonly minRadius: number; readonly maxRadius: number }
  /** Radians, indexed by Order; slice to the requested Order + 1 for the selector. */
  readonly ownerAngularRadii: readonly number[]
}

export class MeshHiPSDescriptor {
  private _name = 'MeshHiPS'
  private _baseUrl: string
  private _minOrder = 0
  private _maxOrder = 0
  private _selectedOrder: number
  private _fixedOrder = false
  private _maxCachedTiles = 384
  // default neutral color (contrasts with page background)
  private _color: [number, number, number, number] = [0.32, 0.34, 0.36, 1.0]
  private _wireframe = false
  readonly showPatch: boolean
  readonly showFeature: boolean
  private _propertiesRawText = ''
  private _propertiesMap: Map<string, string> = new Map()
  private _meshRadius: number | null = null
  private _tileFormat: 'glb' | 'obj' | 'mhrhp' = 'obj'
  private _hierarchyCheckpoint: string | null = null
  private _runtimeRoots: MeshHiPSTileCoord[] = []
  private _nativeManifest: string | null = null
  private _adaptiveIndexSha: string | null = null

  constructor(config: MeshHiPSConfig, propertiesText = '') {
    this._baseUrl = this.normalizeBaseUrl(config.baseUrl)
    this._propertiesRawText = propertiesText
    this.parseProperties(propertiesText)

    this._name = config.name ?? this._propertiesMap.get('obs_collection') ?? this._propertiesMap.get('label') ?? this._name
    this._minOrder = config.minOrder ?? this.readNumber('hips_order_min', this._minOrder)
    this._maxOrder = config.maxOrder ?? this.readNumber('hips_order', this.readNumber('hips_order_max', this._maxOrder))
    this._fixedOrder = config.order !== undefined
    this._selectedOrder = config.order ?? this._minOrder
    this._maxCachedTiles = config.maxCachedTiles ?? this._maxCachedTiles
    const tileFormat = this._propertiesMap.get('tile_format')
      ?? this._propertiesMap.get('hips_tile_format')
    if (tileFormat === 'glb' || tileFormat === 'obj' || tileFormat === 'mhrhp') this._tileFormat = tileFormat
    if (this._tileFormat === 'mhrhp') {
      const mode = this._propertiesMap.get('mhrhp_render_mode')
      if (!Number.isInteger(this._minOrder) || !Number.isInteger(this._maxOrder) ||
          !Number.isInteger(this._selectedOrder) || this._minOrder < 0 || this._maxOrder > 20 ||
          this._minOrder > this._maxOrder || this._selectedOrder < this._minOrder ||
          this._selectedOrder > this._maxOrder) {
        throw new Error('Invalid MHRHP order range')
      }
      if (mode === 'surface-only' && (this._fixedOrder || this._minOrder === this._maxOrder)) {
        this._fixedOrder = true
      } else if (mode === 'hierarchy') {
        const checkpoint = this._propertiesMap.get('mhrhp_checkpoint') ?? ''
        const manifest = this._propertiesMap.get('mhrhp_native_manifest') ?? ''
        if (manifest && !checkpoint) {
          if (this._minOrder !== 0 || !/^manifest\.json$|^faces\/Npix(?:[0-9]|1[01])\/manifest\.json$/.test(manifest) ||
              !Number.isSafeInteger(this._maxCachedTiles) || this._maxCachedTiles < 1) {
            throw new Error('Invalid MHRHP native manifest path or root order')
          }
          this._nativeManifest = manifest
        } else {
          const match = /^checkpoints\/Norder(\d+)\/Dir(\d+)\/Npix(\d+)\.json$/.exec(checkpoint)
          if (manifest || !match || Number(match[1]) !== this._minOrder ||
              !Number.isSafeInteger(Number(match[3])) || Number(match[3]) >= 12 * 4 ** this._minOrder ||
              Number(match[2]) !== Math.floor(Number(match[3]) / 10000) * 10000) {
            throw new Error('MHRHP hierarchy requires a canonical native G3 checkpoint')
          }
          this._hierarchyCheckpoint = checkpoint
        }
      } else if (mode === 'adaptive-region') {
        const sha = this._propertiesMap.get('mhrhp_adaptive_index_sha256') ?? ''
        if (this._propertiesMap.get('mhrhp_adaptive_index') !== 'adaptive-index.json' ||
            !/^[a-f0-9]{64}$/.test(sha) || !Number.isSafeInteger(this._maxCachedTiles) ||
            this._maxCachedTiles < 1 || this._selectedOrder !== this._minOrder) {
          throw new Error('Invalid Adaptive regional index or initial order')
        }
        this._adaptiveIndexSha = sha
        // Preserve an explicit fixed-order request; otherwise allow dynamic LOD.
      } else if (mode === 'runtime') {
        // R6 already accepts a list of same-order published roots. Properties
        // only supplies those coordinates; every family uses the existing index.
        const roots = (this._propertiesMap.get('mhrhp_runtime_roots') ?? '').split(',').map(value => value.trim())
        const ipixes = roots.map(value => /^\d+$/.test(value) ? Number(value) : NaN)
        if (this._minOrder >= this._maxOrder || !Number.isSafeInteger(this._maxCachedTiles) ||
            !ipixes.length || ipixes.length > this._maxCachedTiles || new Set(ipixes).size !== ipixes.length ||
            ipixes.some(ipix => !Number.isSafeInteger(ipix) || ipix < 0 || ipix >= 12 * 4 ** this._minOrder)) {
          throw new Error('MHRHP runtime requires distinct published roots within cache capacity')
        }
        this._runtimeRoots = ipixes.map(ipix => ({ order: this._minOrder, ipix }))
      } else {
        throw new Error('MHRHP requires an explicit fixed-order surface-only dataset, native hierarchy or public runtime')
      }
    }
    const n2 = this._propertiesMap.get('mhrhp_diagnostic_n2')
    if (n2 !== undefined && ((n2 !== 'border' && n2 !== 'full') || (this._nativeManifest !== 'manifest.json' && !this._adaptiveIndexSha))) {
      throw new Error('N2 diagnostics require a complete native single-hit globe')
    }
    // color: prefer explicit config, then properties.mesh_color, then default
    if (config.color) {
      this._color = config.color
    } else if (this._propertiesMap.has('mesh_color')) {
      const raw = this._propertiesMap.get('mesh_color') || ''
      const parts = raw.split(/[,\s]+/).map((v) => Number(v)).filter(Number.isFinite)
      if (parts.length >= 3) {
        let [r, g, b, a] = parts
        if (r > 1 || g > 1 || b > 1) {
          // assume 0-255 range
          r = r / 255
          g = g / 255
          b = b / 255
        }
        if (!Number.isFinite(a)) a = 1
        this._color = [r, g, b, a]
      }
    } else {
      this._color = this._color
    }
    this._wireframe = config.wireframe ?? this._wireframe
    this.showPatch = config.showPatch === true
    this.showFeature = config.showFeature === true

    this._selectedOrder = this.clampOrder(this._selectedOrder)
    // mesh radius: prefer explicit value from config, otherwise read mandatory property
    if (Number.isFinite((config as any).meshRadius)) {
      this._meshRadius = (config as any).meshRadius
    } else {
      const radiusFromProps = this.readNumber('mesh_radius', NaN)
      if (!Number.isFinite(radiusFromProps)) {
        throw new Error('Missing mandatory property "mesh_radius" in MeshHiPS properties')
      }
      this._meshRadius = radiusFromProps
    }
  }

  get name(): string {
    return this._name
  }

  get baseUrl(): string {
    return this._baseUrl
  }

  get minOrder(): number {
    return this._minOrder
  }

  get maxOrder(): number {
    return this._maxOrder
  }

  get selectedOrder(): number {
    return this._selectedOrder
  }

  get fixedOrder(): boolean {
    return this._fixedOrder
  }

  get maxCachedTiles(): number {
    return this._maxCachedTiles
  }

  get color(): [number, number, number, number] {
    return this._color
  }

  get wireframe(): boolean {
    return this._wireframe
  }

  get propertiesRawText(): string {
    return this._propertiesRawText
  }

  get properties(): ReadonlyMap<string, string> {
    return new Map(this._propertiesMap)
  }

  get hierarchyCheckpoint(): string | null {
    return this._hierarchyCheckpoint
  }

  get adaptiveIndexSha(): string | null { return this._adaptiveIndexSha }

  get nativeManifest(): string | null {
    return this._nativeManifest
  }

  get runtimeRoots(): MeshHiPSTileCoord[] {
    return this._runtimeRoots.map(root => ({ ...root }))
  }

  get meshRadius(): number {
    return this._meshRadius as number
  }

  get tileFormat(): 'glb' | 'obj' | 'mhrhp' {
    return this._tileFormat
  }

  getProperty(key: string): string | undefined {
    return this._propertiesMap.get(key)
  }

  /**
   * Optional physical (1x), body-centred, repair-inclusive frustum metadata.
   * Read only on explicit request: legacy loading/navigation never depends on it.
   * A published status is a producer declaration, not independent certification.
   */
  readFrustumBounds(allowDiagnostic = false): MeshHiPSFrustumBounds | null {
    if (this._tileFormat !== 'mhrhp') return null
    const keys = [
      'mhrhp_frustum_bounds_version', 'mhrhp_frustum_bounds_status',
      'mesh_min_radius_m', 'mesh_max_radius_m', 'mhrhp_owner_angular_radii_rad',
    ]
    if (!keys.some(key => this._propertiesMap.has(key))) return null
    const invalid = () => new Error('Invalid MHRHP frustum bounds metadata')
    const number = (key: string): number => {
      const value = this._propertiesMap.get(key)
      if (!value || !/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)) throw invalid()
      const result = Number(value)
      if (!Number.isFinite(result)) throw invalid()
      return result
    }
    const status = this._propertiesMap.get(keys[1])
    if (this._propertiesMap.get(keys[0]) !== '1' || (status !== 'diagnostic' && status !== 'published')) throw invalid()
    const reference = number('mesh_reference_radius_m')
    const min = number(keys[2]), max = number(keys[3])
    if (reference <= 0 || reference !== this.meshRadius || min <= 0 || max < min) throw invalid()
    const minRadius = min / reference, maxRadius = max / reference
    if (!Number.isFinite(minRadius) || minRadius <= 0 || !Number.isFinite(maxRadius)) throw invalid()
    // Metadata covers the published range, not a possibly narrower runtime config.
    const publishedMin = number('hips_order_min')
    const publishedMax = number(this._propertiesMap.has('hips_order') ? 'hips_order' : 'hips_order_max')
    if (!Number.isInteger(publishedMin) || !Number.isInteger(publishedMax) ||
        publishedMin < 0 || publishedMax > 20 || publishedMin > this._minOrder ||
        publishedMax < this._maxOrder || publishedMin > publishedMax) throw invalid()
    const ownerAngularRadii = new Array<number>(publishedMax + 1).fill(0)
    const seen = new Set<number>()
    for (const entry of (this._propertiesMap.get(keys[4]) ?? '').split(',')) {
      const match = /^(\d+):((?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)$/.exec(entry.trim())
      if (!match) throw invalid()
      const order = Number(match[1]), radius = Number(match[2])
      if (order < publishedMin || order > publishedMax || seen.has(order) ||
          !Number.isFinite(radius) || radius < 0 || radius > Math.PI) throw invalid()
      seen.add(order)
      ownerAngularRadii[order] = radius
    }
    if (seen.size !== publishedMax - publishedMin + 1) throw invalid()
    if (status === 'diagnostic' && !allowDiagnostic) return null
    return { status, shell: { minRadius, maxRadius }, ownerAngularRadii: ownerAngularRadii.slice(0, this._maxOrder + 1) }
  }

  getTileUrl(order: number, ipix: number): string {
    const dir = Math.floor(ipix / 10_000) * 10_000
    return `${this._baseUrl}Norder${order}/Dir${dir}/Npix${ipix}.${this._adaptiveIndexSha ? 'adlbl' : this._tileFormat}`
  }

  private parseProperties(propertiesText: string): void {
    const lines = propertiesText.split(/\r\n|\n/)
    for (const raw of lines) {
      const line = raw.trim()
      if (!line || line.startsWith('#')) continue
      const idx = line.indexOf('=')
      if (idx < 0) continue
      this._propertiesMap.set(line.slice(0, idx).trim(), line.slice(idx + 1).trim())
    }
  }

  private readNumber(key: string, fallback: number): number {
    const parsed = Number(this._propertiesMap.get(key))
    return Number.isFinite(parsed) ? parsed : fallback
  }

  private clampOrder(order: number): number {
    return Math.max(this._minOrder, Math.min(this._maxOrder, order))
  }

  private normalizeBaseUrl(baseUrl: string): string {
    return baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`
  }
}
