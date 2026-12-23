/*
 * AstroViewer
 * Copyright (C) Fabrizio Giordano
 * SPDX-License-Identifier: LicenseRef-AstroViewer-Dual-License
 */

import { jest } from '@jest/globals'
import { readFileSync } from 'node:fs'
import { webcrypto } from 'node:crypto'
import { MHRHPDecoder, MHRHPSeam } from 'astrospatial-core/mhrhp'
import type { MHRHPDisplayMesh, MHRHPSurface } from 'astrospatial-core/mhrhp'
import { MeshHiPSN2Diagnostics } from './MeshHiPSN2Diagnostics.js'
import { MHRHPMeshParser } from './MHRHPMeshParser.js'
import { MeshHiPSDescriptor } from './MeshHiPSDescriptor.js'
import { MeshHiPSRuntime } from './MeshHiPSRuntime.js'
import type { MeshHiPSRuntimeTile } from './MeshHiPSRuntime.js'
import { MeshHiPSHierarchy } from './MeshHiPSHierarchy.js'
import type { MeshHiPSTile } from './MeshHiPSTile.js'
import type { MeshHiPSTileCoord, MeshHiPSGpuMesh } from './MeshHiPSTypes.js'
import type { MeshHiPSSeamRequest, MeshHiPSSeamResult } from './MeshHiPSSeamWorker.js'

// The planar S1/R6 seam fixture extended over one complete NESTED region.
// This exercises the real shared geometric gate, not a second stitcher.
function surface(order: number, ipix: number): MHRHPSurface {
  const side = 2 ** (order - 1)
  const lattice = 2 * 2 ** (3 - order)
  let x = 0, y = 0
  for (let i = 0; i < order - 1; i++) {
    const q = Math.floor(ipix / 4 ** i) % 4
    x += (q % 2) * 2 ** i
    y += Math.floor(q / 2) * 2 ** i
  }
  const xyz: number[] = [], chart: [number, number][] = [], indices: number[] = []
  for (let v = 0; v < 3; v++) {
    for (let u = 0; u < 3; u++) {
      xyz.push((x + u / 2) / side, (y + v / 2) / side, 1)
      chart.push([u * lattice / 2, v * lattice / 2])
    }
  }
  for (let v = 0; v < 2; v++) {
    for (let u = 0; u < 2; u++) {
      const a = v * 3 + u, b = a + 1, c = a + 3, d = c + 1
      indices.push(a, b, d, a, d, c)
    }
  }
  return {
    order, ipix, encoding: order === 3 ? 'MHRADL01' : 'MHR15B01', version: order === 3 ? 1 : 3,
    gridSize: 3, leafOrder: 3, lattice, referenceRadiusMeters: 1, vertexCount: 9, triangleCount: 8,
    worldXYZ: Float64Array.from(xyz), indices: Uint32Array.from(indices), rayCoordinates: chart,
    rayOffsets: Uint32Array.from({ length: 10 }, (_, i) => i),
  }
}

class DisplayTile {
  ready = true
  failed = false
  ensureProtectedAssets = jest.fn(() => true)
  verifiedSurface: MHRHPSurface
  verifiedRuntimeTile?: MeshHiPSRuntimeTile
  display: MeshHiPSGpuMesh | null = null
  stageDisplayMesh = jest.fn((mesh: MHRHPDisplayMesh) => mesh as unknown as MeshHiPSGpuMesh)
  replaceDisplayMesh = jest.fn((mesh: MeshHiPSGpuMesh | null) => {
    const previous = this.display
    this.display = mesh
    return previous
  })
  releaseMesh = jest.fn((_mesh: MeshHiPSGpuMesh | null) => undefined)

  constructor(readonly coord: MeshHiPSTileCoord) {
    this.verifiedSurface = surface(coord.order, coord.ipix)
  }
}

// Exercise the message boundary and the real geometric gate. Delay completion
// explicitly when testing navigation while a job is still pending.
class SeamWorkerMock {
  onmessage: ((event: MessageEvent<MeshHiPSSeamResult>) => void) | null = null
  onerror: ((event: ErrorEvent) => void) | null = null
  onmessageerror: (() => void) | null = null
  request: MeshHiPSSeamRequest | null = null
  delayed = false
  terminate = jest.fn(() => undefined)
  postMessage = jest.fn((request: MeshHiPSSeamRequest) => {
    this.request = structuredClone(request)
    if (!this.delayed) this.complete()
  })

  complete(): void {
    const request = this.request!
    this.request = null
    let result: MeshHiPSSeamResult
    try {
      if (request.protectedFamily) MHRHPSeam.verifyProtectedFamily(request.protectedFamily.parent, request.protectedFamily.children)
      const plan = MHRHPSeam.prepareFrontier(request.tiles, request.roots)
      result = { repairs: plan.tiles.filter(tile => tile.refined).map(tile => ({ tile: tile.data.tile, mesh: tile.mesh })) }
    } catch (error) {
      result = { error: String(error) }
    }
    this.onmessage?.({ data: result } as MessageEvent<MeshHiPSSeamResult>)
  }
}

function commitReady(hierarchy: MeshHiPSHierarchy, candidate: MeshHiPSTileCoord[], resident: Map<string, MeshHiPSTile>): void {
  hierarchy.commit(candidate, resident)
  hierarchy.commit(candidate, resident)
}

function fixture() {
  const descriptor = new MeshHiPSDescriptor({ baseUrl: '/moon' },
    'mesh_radius=1\nhips_order_min=1\nhips_order=3\ntile_format=mhrhp\n' +
    'mhrhp_render_mode=hierarchy\nmhrhp_checkpoint=checkpoints/Norder1/Dir0/Npix0.json')
  const worker = new SeamWorkerMock()
  const hierarchy = new MeshHiPSHierarchy(descriptor, () => worker as unknown as Worker)
  const tiles = new Map<string, DisplayTile>()
  const records = []
  for (let order = 1; order <= 3; order++) {
    for (let ipix = 0; ipix < 4 ** (order - 1); ipix++) {
      tiles.set(`${order}/${ipix}`, new DisplayTile({ order, ipix }))
      records.push({ order, ipix, file: `Norder${order}/Dir0/Npix${ipix}.mhrhp`, bytes: 123,
        sha256: 'a'.repeat(64), originWorldXYZ: [0, 0, 0],
        encoding: order === 3 ? 'RADIAL_F32' : 'F15_V3_DYADIC_RADIAL_PARENT' })
    }
  }
  const checkpoint = { schema: 'MHRHP-G3-SHARD-CHECKPOINT-v1', status: 'COMPLETE', order: 1, ipix: 0, tiles: records }
  return { hierarchy, descriptor, tiles, checkpoint, worker, resident: tiles as unknown as Map<string, MeshHiPSTile> }
}

async function openCheckpoint(hierarchy: MeshHiPSHierarchy, checkpoint: unknown) {
  globalThis.fetch = jest.fn(async () => ({ ok: true, json: async () => checkpoint } as Response)) as unknown as typeof fetch
  hierarchy.start()
  hierarchy.start()
  for (let i = 0; i < 10; i++) await Promise.resolve()
  expect(globalThis.fetch).toHaveBeenCalledTimes(1)
}

const view = new Map([[1, [0, 1]], [2, [0, 5]], [3, [0, 20]]])
const rootView = new Map([[1, [0]]])

describe('MeshHiPS native MHRHP hierarchy', () => {
  const originalFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = originalFetch
    jest.restoreAllMocks()
  })

  it('uses the existing native checkpoint and complete ancestor families, then refines a real mixed seam', async () => {
    const { hierarchy, descriptor, tiles, checkpoint, resident } = fixture()
    expect(descriptor.fixedOrder).toBe(false)
    await openCheckpoint(hierarchy, checkpoint)
    expect(hierarchy.candidate(new Map([[1, [1]]]), 3)).toEqual([])
    expect(hierarchy.asset({ order: 3, ipix: 20 })).toBeUndefined()
    commitReady(hierarchy, hierarchy.candidate(view, 3), resident)
    expect(hierarchy.frontier).toHaveLength(1)
    const children = hierarchy.candidate(view, 3)
    expect(children).toHaveLength(4)
    tiles.get('2/3')!.ready = false
    commitReady(hierarchy, children, resident)
    expect(hierarchy.frontier).toHaveLength(1)
    tiles.get('2/3')!.ready = true
    commitReady(hierarchy, children, resident)
    expect(hierarchy.frontier).toHaveLength(4)
    const original = tiles.get('2/1')!.verifiedSurface.indices.slice()
    const mixed = hierarchy.candidate(view, 3)
    expect(mixed).toHaveLength(7)
    commitReady(hierarchy, mixed, resident)
    expect(hierarchy.frontier).toHaveLength(7)
    expect([...tiles.values()].filter(tile => tile.display)).toHaveLength(2)
    expect(tiles.get('2/1')!.verifiedSurface.indices).toEqual(original)
    commitReady(hierarchy, hierarchy.candidate(rootView, 1), resident)
    expect(hierarchy.frontier).toEqual([{ order: 1, ipix: 0 }])
    expect([...tiles.values()].filter(tile => tile.display)).toHaveLength(0)
    expect(tiles.get('2/1')!.releaseMesh).toHaveBeenCalledWith(expect.anything())
    hierarchy.dispose()
  })

  it('reuses a verified uniform frontier on zoom out, but rechecks replacement surfaces', async () => {
    const prepare = jest.spyOn(MHRHPSeam, 'prepareFrontier')
    const { hierarchy, tiles, checkpoint, resident } = fixture()
    await openCheckpoint(hierarchy, checkpoint)
    const coarseView = new Map([[1, [0]], [2, [0, 1, 2, 3]]])
    commitReady(hierarchy, hierarchy.candidate(rootView, 1), resident)
    commitReady(hierarchy, hierarchy.candidate(coarseView, 2), resident)
    const coarse = hierarchy.frontier
    commitReady(hierarchy, hierarchy.candidate(view, 3), resident)
    expect(hierarchy.frontier).toHaveLength(7)
    expect(prepare).toHaveBeenCalledTimes(3)

    const back = hierarchy.candidate(coarseView, 2)
    expect(back).toHaveLength(4)
    commitReady(hierarchy, back, resident)
    expect(prepare).toHaveBeenCalledTimes(3)
    expect(hierarchy.frontier).toEqual(back)
    expect([...tiles.values()].filter(tile => tile.display)).toHaveLength(0)

    commitReady(hierarchy, hierarchy.candidate(view, 3), resident)
    expect(prepare).toHaveBeenCalledTimes(4)
    tiles.get('2/0')!.verifiedSurface = surface(2, 0)
    commitReady(hierarchy, coarse.slice().reverse(), resident)
    expect(prepare).toHaveBeenCalledTimes(5)
    expect(hierarchy.frontier).toEqual(coarse.slice().reverse())
    hierarchy.dispose()
  })

  it('keeps drawing while one seam job runs and discards results for a stale candidate', async () => {
    const { hierarchy, checkpoint, resident, worker, tiles } = fixture()
    await openCheckpoint(hierarchy, checkpoint)
    const coarseView = new Map([[1, [0]], [2, [0, 1, 2, 3]]])
    commitReady(hierarchy, hierarchy.candidate(rootView, 1), resident)
    commitReady(hierarchy, hierarchy.candidate(coarseView, 2), resident)
    const coarse = hierarchy.frontier
    const mixed = hierarchy.candidate(view, 3)
    worker.delayed = true
    hierarchy.commit(mixed, resident)
    hierarchy.commit(mixed, resident)
    expect(worker.postMessage).toHaveBeenCalledTimes(3)
    expect(hierarchy.frontier).toEqual(coarse)
    expect([...tiles.values()].filter(tile => tile.display)).toHaveLength(0)

    const otherView = new Map([[1, [0]], [2, [1]], [3, [4]]])
    const other = hierarchy.candidate(otherView, 3)
    hierarchy.commit(other, resident)
    expect(worker.postMessage).toHaveBeenCalledTimes(3)
    worker.complete()
    hierarchy.commit(other, resident)
    expect(worker.postMessage).toHaveBeenCalledTimes(4)
    expect(hierarchy.frontier).toEqual(coarse)
    expect([...tiles.values()].filter(tile => tile.display)).toHaveLength(0)
    worker.complete()
    hierarchy.commit(other, resident)
    expect(hierarchy.frontier).toEqual(other)
    hierarchy.dispose()
    expect(worker.terminate).toHaveBeenCalledTimes(1)
  })

  it('retains the previous frontier on worker failure and terminates the worker', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { hierarchy, checkpoint, resident, worker } = fixture()
    await openCheckpoint(hierarchy, checkpoint)
    commitReady(hierarchy, hierarchy.candidate(rootView, 1), resident)
    const previous = hierarchy.frontier
    worker.delayed = true
    const candidate = hierarchy.candidate(view, 3)
    hierarchy.commit(candidate, resident)
    worker.onerror?.({ message: 'worker failure', preventDefault() {} } as ErrorEvent)
    hierarchy.commit(candidate, resident)
    expect(hierarchy.frontier).toEqual(previous)
    expect(hierarchy.error).toContain('worker failure')
    expect(worker.terminate).toHaveBeenCalledTimes(1)
    hierarchy.dispose()
    expect(worker.terminate).toHaveBeenCalledTimes(1)
  })

  it('refuses incomplete or foreign checkpoint coverage without requesting geometry', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { hierarchy, checkpoint } = fixture()
    checkpoint.tiles[1].file = 'Norder2/Dir0/Npix9.mhrhp'
    await openCheckpoint(hierarchy, checkpoint)
    expect(hierarchy.error).toContain('checkpoint asset')
    expect(hierarchy.candidate(view, 3)).toEqual([])
    expect(hierarchy.asset({ order: 1, ipix: 0 })).toBeUndefined()
    expect(warn).toHaveBeenCalledTimes(1)
    hierarchy.dispose()
  })

  it('keeps the previous draw frontier and releases staged buffers when a mixed upload fails', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    const { hierarchy, tiles, checkpoint, resident } = fixture()
    await openCheckpoint(hierarchy, checkpoint)
    commitReady(hierarchy, hierarchy.candidate(view, 3), resident)
    commitReady(hierarchy, hierarchy.candidate(view, 3), resident)
    const previous = hierarchy.frontier
    tiles.get('2/2')!.stageDisplayMesh.mockImplementationOnce(() => { throw new Error('GPU upload failed') })
    commitReady(hierarchy, hierarchy.candidate(view, 3), resident)
    expect(hierarchy.frontier).toEqual(previous)
    expect(hierarchy.error).toContain('GPU upload failed')
    expect(tiles.get('2/1')!.releaseMesh).toHaveBeenCalledWith(expect.anything())
    expect([...tiles.values()].filter(tile => tile.display)).toHaveLength(0)
    expect(hierarchy.candidate(view, 3)).toEqual(previous)
    hierarchy.dispose()
  })

  it('uses the existing public indexes for two roots and verifies their same-order interface', async () => {
    if (!globalThis.crypto?.subtle) Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true })
    const data = JSON.parse(readFileSync(new URL('../../../test/fixtures/meships/f15-public-families.json', import.meta.url), 'utf8'))
    const roots = [{ order: 10, ipix: 65975 }, { order: 10, ipix: 65981 }]
    const families = [data.surface, data.neighbor]
    const desc = new MeshHiPSDescriptor({ baseUrl: '/moon' }, 'mesh_radius=1737400\nhips_order_min=10\nhips_order=11\ntile_format=mhrhp\n' +
      'mhrhp_render_mode=runtime\nmhrhp_runtime_roots=65975,65981')
    const hierarchy = new MeshHiPSHierarchy(desc, () => new SeamWorkerMock() as unknown as Worker)
    const fetchMock = jest.fn(async (url: string) => {
      const family = families.find(f => url === '/moon/' + f.checkpoint)
      if (!family) throw new Error('Unexpected public request: ' + url)
      return { ok: true, json: async () => family.index } as Response
    })
    globalThis.fetch = fetchMock as unknown as typeof fetch
    hierarchy.start()
    const resident = new Map<string, MeshHiPSTile>()
    for (let i = 0; i < roots.length; i++) {
      const root = roots[i], family = families[i]
      const asset = MeshHiPSRuntime.readFamily(family.index, root, 11, 1737400).find(a => a.ipix === root.ipix)!
      const buffer = Uint8Array.from(Buffer.from(family.files[asset.file], 'base64')).buffer
      const surface = await MHRHPDecoder.decode(buffer, root, asset.sha256)
      const tile = new DisplayTile(root)
      tile.verifiedRuntimeTile = await MeshHiPSRuntime.verifyTile(surface, asset, '/moon/', new AbortController().signal, 11)
      tile.verifiedSurface = tile.verifiedRuntimeTile.surface
      resident.set(`10/${root.ipix}`, tile as unknown as MeshHiPSTile)
    }
    const visible = new Map([[10, roots.map(r => r.ipix)]])
    expect(hierarchy.candidate(visible, 10)).toEqual(roots)
    commitReady(hierarchy, roots, resident)
    expect(hierarchy.frontier).toEqual(roots)
    expect(hierarchy.error).toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(2)
    hierarchy.dispose()
  })

  it.each(['patch', 'direct', 'direct-shared', 'bad-rim', 'stale'] as const)('protected family transition: %s', async mode => {
    if (!globalThis.crypto?.subtle) Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true })
    const data = JSON.parse(readFileSync(new URL('../../../test/fixtures/meships/f15-public-families.json', import.meta.url), 'utf8'))[mode === 'patch' ? 'patch' : 'direct']
    if (mode === 'direct-shared') {
      const feature = data.index.assets.feature
      const oldFile = feature.file
      const sharedFile = `feature/${feature.sha256}.glb`
      data.files[sharedFile] = data.files[oldFile]
      delete data.files[oldFile]
      feature.file = sharedFile
      for (const record of data.index.tiles) if (record.feature) record.feature.file = sharedFile
    }
    const root = { order: 10, ipix: 65975 }
    const desc = new MeshHiPSDescriptor({ baseUrl: '/moon' }, 'mesh_radius=1737400\nhips_order_min=10\nhips_order=11\ntile_format=mhrhp\n' +
      'mhrhp_render_mode=runtime\nmhrhp_runtime_roots=65975')
    const worker = new SeamWorkerMock()
    const hierarchy = new MeshHiPSHierarchy(desc, () => worker as unknown as Worker)
    globalThis.fetch = jest.fn(async (url: string) => {
      if (url === '/moon/' + data.checkpoint) return { ok: true, json: async () => data.index } as Response
      const file = data.files[url.slice('/moon/'.length)]
      if (!file) throw new Error('Unexpected public request: ' + url)
      return { ok: true, arrayBuffer: async () => Uint8Array.from(Buffer.from(file, 'base64')).buffer } as Response
    }) as unknown as typeof fetch
    hierarchy.start()
    const resident = new Map<string, MeshHiPSTile>()
    const assets = MeshHiPSRuntime.readFamily(data.index, root, 11, 1737400)
    for (const asset of assets) {
      const coord = { order: asset.order, ipix: asset.ipix }
      const surface = await MHRHPDecoder.decode(Uint8Array.from(Buffer.from(data.files[asset.file], 'base64')).buffer, coord, asset.sha256)
      const tile = new DisplayTile(coord)
      tile.verifiedRuntimeTile = await MeshHiPSRuntime.verifyTile(surface, asset, '/moon/', new AbortController().signal, 11)
      tile.verifiedSurface = tile.verifiedRuntimeTile.surface
      resident.set(`${coord.order}/${coord.ipix}`, tile as unknown as MeshHiPSTile)
    }
    const visible = new Map([[10, [65975]]])
    commitReady(hierarchy, hierarchy.candidate(visible, 10), resident)
    expect(hierarchy.frontier).toEqual([root])
    const children = hierarchy.candidate(visible, 11)
    expect(children).toHaveLength(4)
    const key = `${children[0].order}/${children[0].ipix}`, held = resident.get(key)!
    resident.delete(key)
    commitReady(hierarchy, children, resident)
    expect(hierarchy.frontier).toEqual([root])
    resident.set(key, held)
    worker.delayed = true
    const original = held as unknown as DisplayTile
    if (mode === 'bad-rim') original.verifiedRuntimeTile = { ...original.verifiedRuntimeTile!,
      patchEdges: original.verifiedRuntimeTile!.patchEdges!.slice(1) }
    hierarchy.commit(children, resident)
    expect(worker.request?.protectedFamily?.children).toHaveLength(4)
    expect(hierarchy.frontier).toEqual([root])
    worker.complete()
    expect(hierarchy.frontier).toEqual([root])
    if (mode === 'stale') {
      // Same SURFACE object, new runtime record: old protected proof is stale.
      original.verifiedRuntimeTile = { ...original.verifiedRuntimeTile! }
      hierarchy.commit(children, resident)
      expect(hierarchy.frontier).toEqual([root])
      expect(worker.request?.protectedFamily?.children).toHaveLength(4)
      worker.complete()
    }
    hierarchy.commit(children, resident)
    if (mode === 'bad-rim') {
      expect(hierarchy.frontier).toEqual([root])
      expect(hierarchy.error).toMatch(/protected child PATCH rim changed/)
      hierarchy.dispose()
      return
    }
    expect(hierarchy.frontier).toEqual(children)
    expect(hierarchy.error).toBeUndefined()
    const coarser = hierarchy.candidate(visible, 10)
    expect(coarser).toEqual([root])
    hierarchy.commit(coarser, resident)
    expect(worker.request?.protectedFamily?.children).toHaveLength(4)
    expect(hierarchy.frontier).toEqual(children)
    worker.complete()
    hierarchy.commit(coarser, resident)
    expect(hierarchy.frontier).toEqual([root])
    expect(hierarchy.error).toBeUndefined()
    hierarchy.dispose()
  })

  it.each(['public', 'native'] as const)('discovers %s children lazily and commits only geometrically verified cuts', async kind => {
    if (!globalThis.crypto?.subtle) Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true })
    const publicTree = kind === 'public'
    const data = publicTree
      ? JSON.parse(readFileSync(new URL('../../../test/fixtures/meships/f15-public-families.json', import.meta.url), 'utf8')).recursive
      : JSON.parse(readFileSync(new URL('../../../test/fixtures/meships/g3-native-globe.json', import.meta.url), 'utf8'))
    const minOrder = publicTree ? 10 : 0, maxOrder = minOrder + 2, ipix = publicTree ? 65975 : 0
    const props = publicTree ? 'mhrhp_render_mode=runtime\nmhrhp_runtime_roots=65975' :
      'mhrhp_render_mode=hierarchy\nmhrhp_native_manifest=manifest.json'
    const desc = new MeshHiPSDescriptor({ baseUrl: '/moon' },
      `mesh_radius=1737400\nhips_order_min=${minOrder}\nhips_order=${maxOrder}\ntile_format=mhrhp\n${props}`)
    const hierarchy = new MeshHiPSHierarchy(desc, () => new SeamWorkerMock() as unknown as Worker)
    const fetchMock = jest.fn(async (url: string) => {
      const index = data.indices[url.slice('/moon/'.length)]
      if (!index) throw new Error('Unexpected index: ' + url)
      return { ok: true, json: async () => index } as Response
    })
    globalThis.fetch = fetchMock as unknown as typeof fetch
    jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    hierarchy.start()
    const visible = new Map([[minOrder, [ipix]], [minOrder + 1, [ipix * 4]], [maxOrder, [ipix * 16]]])
    const resident = new Map<string, MeshHiPSTile>()
    const candidateAt = async (order: number, count: number) => {
      for (let i = 0; i < 200; i++) {
        const candidate = hierarchy.candidate(visible, order)
        if (candidate.length === count) return candidate
        await Promise.resolve()
      }
      throw new Error('Expected candidate was not discovered')
    }
    const stage = async (candidate: MeshHiPSTileCoord[]) => {
      for (const coord of candidate) {
        const key = `${coord.order}/${coord.ipix}`
        if (resident.has(key)) continue
        const asset = hierarchy.asset(coord)!
        const buffer = Uint8Array.from(Buffer.from(data.files[asset.file], 'base64')).buffer
        const tile = new DisplayTile(coord)
        tile.verifiedSurface = await MHRHPDecoder.decode(buffer, coord, asset.sha256)
        if (asset.publication && asset.encoding === 'MHR15B01') {
          tile.verifiedRuntimeTile = await MeshHiPSRuntime.verifyTile(tile.verifiedSurface,
            { ...asset, encoding: 'MHR15B01', publication: asset.publication }, '/moon/', new AbortController().signal, maxOrder)
          tile.verifiedSurface = tile.verifiedRuntimeTile.surface
        }
        resident.set(key, tile as unknown as MeshHiPSTile)
      }
      commitReady(hierarchy, candidate, resident)
    }
    await stage(await candidateAt(minOrder, publicTree ? 1 : 12))
    expect(fetchMock).toHaveBeenCalledTimes(publicTree ? 1 : 13)
    expect(hierarchy.error).toBeUndefined()
    if (publicTree) {
      await stage(await candidateAt(minOrder + 1, 4))
      expect(hierarchy.frontier).toHaveLength(4)
      expect(fetchMock).toHaveBeenCalledTimes(1)
    }
    const previous = hierarchy.frontier
    expect(hierarchy.asset({ order: publicTree ? maxOrder : minOrder + 1, ipix: publicTree ? ipix * 16 : 0 })).toBeUndefined()
    await stage(await candidateAt(publicTree ? maxOrder : minOrder + 1, publicTree ? 7 : 15))
    if (publicTree) {
      expect(hierarchy.frontier).toEqual(previous)
      expect(hierarchy.error).toMatch(/unproved mixed-LOD boundary|gap, overlap or non-welded boundary|R6_FRONTIER_REFUSE: XYZ boundary is not one complete directed path/)
    } else {
      expect(hierarchy.frontier).toHaveLength(15)
      expect(hierarchy.frontier.filter(t => t.order === 1)).toHaveLength(4)
      expect(hierarchy.error).toBeUndefined()
      expect([...resident.values()].filter(t => (t as unknown as DisplayTile).display !== null)).toHaveLength(4)
    }
    expect(fetchMock).toHaveBeenCalledTimes(publicTree ? 2 : 17)
    if (!publicTree) {
      // O2/0..3 touches O0/4 and O0/5. Both complete neighboring
      // families must be discovered and staged with the requested family.
      const before = hierarchy.frontier
      expect(hierarchy.candidate(visible, 2)).toEqual(before)
      await stage(await candidateAt(2, 24))
      expect(hierarchy.frontier).toHaveLength(24)
      expect(hierarchy.frontier.filter(t => t.order === 2)).toHaveLength(4)
      expect(hierarchy.frontier.filter(t => t.order === 1)).toHaveLength(11)
      expect(MHRHPSeam.unbalancedCoarseTiles(hierarchy.frontier)).toEqual([])
      expect(hierarchy.error).toBeUndefined()
      // Do not immediately coarsen the invisible prerequisite families.
      expect(hierarchy.candidate(visible, 2)).toEqual(hierarchy.frontier)
      // Simulate rotation and zoom out, then restore the uniform globe.
      const rotated = new Map([[0, [4]], [1, [16]]])
      for (let i = 0; i < 10 && hierarchy.frontier.length !== 15; i++) {
        const candidate = hierarchy.candidate(rotated, 1)
        expect(MHRHPSeam.unbalancedCoarseTiles(candidate)).toEqual([])
        await stage(candidate)
        expect(hierarchy.error).toBeUndefined()
      }
      expect(hierarchy.frontier.filter(t => t.order === 1).map(t => t.ipix).sort((a,b) => a-b)).toEqual([16,17,18,19])
      await stage(hierarchy.candidate(new Map([[0, [4]]]), 0))
      expect(hierarchy.frontier).toHaveLength(12)
      expect(hierarchy.frontier.every(t => t.order === 0)).toBe(true)
      expect(hierarchy.error).toBeUndefined()
      expect(fetchMock).toHaveBeenCalledTimes(25)
    }
    hierarchy.dispose()
  })

})


describe('N2 diagnostic normal inheritance', () => {
  const coords = [{order:2,ipix:1},{order:2,ipix:2},{order:2,ipix:3},
    ...[0,1,2,3].map(ipix => ({order:3,ipix}))]
  const inputs = coords.map(tile => ({tile, surface:surface(tile.order,tile.ipix),
    assetShaVerified:true,geometryDecoded:true,bodyCenterXYZ:[0,0,0] as [number,number,number]}))
  const sources = (mode: 'border' | 'full') => inputs.map(({surface}) => ({mode,
    normals:Float32Array.from({length:surface.vertexCount*3},(_,i)=>i%3===1?1:0)}))

  it('keeps local interior normals in Border and uses N2 everywhere in Full', () => {
    const s = inputs[0].surface
    const local = MHRHPMeshParser.toRenderMesh(s.worldXYZ,s.indices,s.referenceRadiusMeters)
    const render = (mode:'border'|'full') => MHRHPMeshParser.toRenderMesh(s.worldXYZ,s.indices,
      s.referenceRadiusMeters,MeshHiPSN2Diagnostics.original(s,sources(mode)[0]))
    const border = render('border'), full = render('full')
    expect(border.positions).toEqual(local.positions)
    expect(full.indices).toEqual(local.indices)
    expect([...border.normals.slice(12,15)]).toEqual([...local.normals.slice(12,15)])
    expect([...border.normals.slice(0,3)]).toEqual([0,1,0])
    expect([...full.normals.slice(12,15)]).toEqual([0,1,0])
  })

  it('inherits fine-side N2 normals on every inserted seam vertex in both modes', () => {
    const plan = MHRHPSeam.prepareFrontier(inputs,[{order:1,ipix:0}])
    const repairs = plan.tiles.filter(t=>t.refined).map(t=>({tile:t.data.tile,mesh:t.mesh}))
    expect(repairs).toHaveLength(2)
    for (const mode of ['border','full'] as const) {
      const overrides = MeshHiPSN2Diagnostics.repairs(inputs,sources(mode),repairs)
      repairs.forEach((repair,i)=>{
        const original = inputs.find(t=>t.tile.order===repair.tile.order&&t.tile.ipix===repair.tile.ipix)!.surface
        expect(repair.mesh.xyz.length).toBeGreaterThan(original.vertexCount)
        for (let j=original.vertexCount;j<repair.mesh.xyz.length;j++)
          expect([...overrides[i].slice(3*j,3*j+3)]).toEqual([0,1,0])
      })
    }
    const bad = structuredClone(repairs)
    const original = inputs.find(t=>t.tile.order===bad[0].tile.order&&t.tile.ipix===bad[0].tile.ipix)!.surface
    bad[0].mesh.xyz[original.vertexCount][2] += 1
    expect(()=>MeshHiPSN2Diagnostics.repairs(inputs,sources('full'),bad)).toThrow('fine-side normal')
  })

  it('refuses N2 on standalone or public runtime datasets', () => {
    expect(()=>new MeshHiPSDescriptor({baseUrl:'/moon'},
      'mesh_radius=1\nhips_order_min=1\nhips_order=1\ntile_format=mhrhp\nmhrhp_render_mode=surface-only\nmhrhp_diagnostic_n2=full'))
      .toThrow('complete native single-hit globe')
  })
})

it('Vertex Adaptive boundary gate rejects a changed rim and accepts unchanged geometry', () => {
  const { hierarchy } = fixture()
  const gate = hierarchy as unknown as { verifyAdaptiveBoundary(a: MHRHPSurface[], b: MHRHPSurface[]): void }
  const original = surface(1, 0)
  const moved = original.worldXYZ.slice()
  moved[0] += 0.01
  expect(() => gate.verifyAdaptiveBoundary([original], [original])).not.toThrow()
  expect(() => gate.verifyAdaptiveBoundary([original], [{ ...original, worldXYZ: moved }])).toThrow('coverage boundary')
})

it('Vertex Adaptive stages only indexed children of a partial regional family', () => {
  const descriptor = new MeshHiPSDescriptor({ baseUrl: '/moon' },
    'mesh_radius=1\nhips_order_min=1\nhips_order=3\nhips_tile_format=mhrhp\n' +
    'mhrhp_render_mode=adaptive-region\nmhrhp_adaptive_index=adaptive-index.json\n' +
    'mhrhp_adaptive_index_sha256=' + 'a'.repeat(64))
  const hierarchy = new MeshHiPSHierarchy(descriptor)
  const root = { order: 1, ipix: 0 }
  const children = [0, 1, 2].map(ipix => ({ order: 2, ipix }))
  // Isolate candidate selection from the separately tested index reader.
  Object.assign(hierarchy, { _roots: [root], _frontier: [root],
    _records: new Map([root, ...children].map(t => [`${t.order}/${t.ipix}`, t])) })
  expect(hierarchy.candidate(new Map([[1, [0]], [2, [0]]]), 2)).toEqual(children)
  expect(hierarchy.frontier).toEqual([root])
  hierarchy.commit(children, new Map())
  expect(hierarchy.frontier).toEqual([root])
})

// Cache by verified surface identity, never by tile coordinate alone.
it('Vertex Adaptive reuses immutable rims but validates replacement surfaces', () => {
  const { hierarchy } = fixture()
  const gate = hierarchy as unknown as {
    verifyAdaptiveBoundary(a: MHRHPSurface[], b: MHRHPSurface[]): void
    _adaptiveBoundaries: WeakMap<MHRHPSurface, Map<string, number>>
  }
  const original = surface(1, 0)
  gate.verifyAdaptiveBoundary([original], [original])
  const rim = gate._adaptiveBoundaries.get(original)
  expect(rim).toBeDefined()
  gate.verifyAdaptiveBoundary([original], [original])
  expect(gate._adaptiveBoundaries.get(original)).toBe(rim)
  const worldXYZ = original.worldXYZ.slice()
  worldXYZ[0] += 0.01
  expect(() => gate.verifyAdaptiveBoundary([original], [{ ...original, worldXYZ }])).toThrow('coverage boundary')
})
