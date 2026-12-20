/*
 * AstroViewer
 * Copyright (C) Fabrizio Giordano
 * SPDX-License-Identifier: LicenseRef-AstroViewer-Dual-License
 */
import { describe, it } from '@jest/globals'
import assert from 'node:assert/strict'
import { createHash, webcrypto } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { MHRHPSeam } from 'astrospatial-core/mhrhp'
import { MeshHiPSDescriptor } from './MeshHiPSDescriptor.js'
import { MeshHiPSHierarchy } from './MeshHiPSHierarchy.js'
import { MeshHiPSRuntime, MeshHiPSRuntimeAssetStore } from './MeshHiPSRuntime.js'
import type { MeshHiPSPublishedAsset } from './MeshHiPSRuntime.js'
import { MeshHiPSTile } from './MeshHiPSTile.js'
import type { MeshHiPSShaderProgram } from '../../shader/MeshHiPSShaderProgram.js'
import type { MeshHiPSSeamRequest, MeshHiPSSeamResult } from './MeshHiPSSeamWorker.js'
import type { MeshHiPSTileCoord } from './MeshHiPSTypes.js'

const root = { order: 10, ipix: 65975 }
const props = 'mesh_radius=1737400\nhips_order_min=10\nhips_order=11\ntile_format=mhrhp\n' +
  'mhrhp_render_mode=runtime\nmhrhp_runtime_roots=65975'
const baseUrl = '/moon/'
const key = (tile: MeshHiPSTileCoord) => `${tile.order}/${tile.ipix}`
const matrix = new Float32Array(16)
const color: [number, number, number, number] = [1, 1, 1, 1]
const shader = { enableShaders() {}, locations: { vertexPositionAttribute: 0, vertexNormalAttribute: 1 } } as unknown as MeshHiPSShaderProgram

function fixture(kind = 'direct', shared = true) {
  const data = JSON.parse(readFileSync(new URL('../../../test/fixtures/meships/f15-public-families.json', import.meta.url), 'utf8'))[kind]
  if (!shared) return data
  // Project the existing genuine F15 binaries using the minimal-v2 public
  // transport layout; no resampling, altered SURFACE, or synthetic cap.
  const feature = data.index.assets.feature
  if (feature) {
    const old = feature.file
    feature.file = `feature/${feature.sha256}.glb`
    data.files[feature.file] = data.files[old]
    delete data.files[old]
    for (const record of data.index.tiles) if (record.feature) record.feature.file = feature.file
  }
  for (const order of [10, 11]) {
    const records = data.index.tiles.filter((t: any) => t.order === order && t.patchEdges.length)
    const members = records.map((t: any) => ({ ipix: t.ipix, surfaceSha256: t.sha256,
      edges: t.patchEdges, contourXYZ: t.runtime?.patch?.contourXYZ, feature: t.feature }))
    const path = `Norder${order}/patch/${order === 10 ? 'Npix' : 'family-'}${root.ipix}.json`
    const bytes = Buffer.from(JSON.stringify({ schema: 'MHRHP-G3-PATCH-MEMBERS-PILOT-v1', order, members }) + '\n')
    const ref = { file: path, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
    data.files[path] = bytes.toString('base64')
    for (const record of records) record.patchRef = ref
  }
  return data
}

function webgl() {
  const allocations = new Set<object>(), calls: { mode: number; count: number }[] = []
  const gl = {
    ARRAY_BUFFER: 34962, ELEMENT_ARRAY_BUFFER: 34963, STATIC_DRAW: 35044, UNSIGNED_INT: 5125,
    FLOAT: 5126, TRIANGLES: 4, LINES: 1,
    createBuffer() { const b = {}; allocations.add(b); return b },
    deleteBuffer(b: object) { assert.ok(allocations.delete(b), 'double deletion') },
    bindBuffer() {}, bufferData() {}, vertexAttribPointer() {}, enableVertexAttribArray() {}, disableVertexAttribArray() {},
    drawElements(mode: number, count: number) { calls.push({ mode, count }) },
  }
  return { gl: gl as unknown as WebGL2RenderingContext, allocations, calls }
}

async function until(predicate: () => boolean, message = 'asynchronous gate did not settle') {
  for (let i = 0; i < 300; i++) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 2))
  }
  assert.fail(message)
}

function transport(data: any, corrupt?: string) {
  if (!globalThis.crypto?.subtle) Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true })
  const original = globalThis.fetch, requests: string[] = []
  globalThis.fetch = (async (url: string) => {
    const file = url.slice(baseUrl.length)
    requests.push(file)
    if (file === data.checkpoint || data.indices?.[file]) return { ok: true, json: async () => data.indices?.[file] ?? data.index } as Response
    assert.ok(data.files[file], `unexpected request ${file}`)
    const bytes = Uint8Array.from(Buffer.from(data.files[file], 'base64'))
    if (file === corrupt) bytes[bytes.length - 1] ^= 1
    return { ok: true, arrayBuffer: async () => bytes.buffer } as Response
  }) as typeof fetch
  return { requests, restore: () => { globalThis.fetch = original } }
}

function makeTile(asset: MeshHiPSPublishedAsset, gl: WebGL2RenderingContext,
  store: MeshHiPSRuntimeAssetStore, showPatch = false, showFeature = false, leafOrder = 11) {
  return new MeshHiPSTile(asset, baseUrl + asset.file, gl, shader, asset, asset.publication.referenceRadiusMeters, leafOrder,
    { showPatch, showFeature, store })
}

class WorkerDouble {
  onmessage: ((event: MessageEvent<MeshHiPSSeamResult>) => void) | null = null
  onerror = null
  onmessageerror = null
  protectedJobs = 0
  mixedInterfaces = 0
  postMessage(request: MeshHiPSSeamRequest) {
    const data = structuredClone(request)
    let result: MeshHiPSSeamResult
    try {
      if (data.protectedFamily) {
        this.protectedJobs++
        MHRHPSeam.verifyProtectedFamily(data.protectedFamily.parent, data.protectedFamily.children)
      }
      const plan = MHRHPSeam.prepareFrontier(data.tiles, data.roots)
      this.mixedInterfaces = plan.interfaces.filter(i => i.kind === 'mixed-LOD').length
      result = { repairs: plan.tiles.filter(t => t.refined).map(t => ({ tile: t.data.tile, mesh: t.mesh })) }
    } catch (error) { result = { error: String(error) } }
    this.onmessage?.({ data: result } as MessageEvent<MeshHiPSSeamResult>)
  }
  terminate() {}
}

describe('MeshHiPS independent optional public assets', () => {
  it('defaults both flags OFF and accepts independent config', () => {
    const off = new MeshHiPSDescriptor({ baseUrl }, props)
    assert.deepEqual([off.showPatch, off.showFeature], [false, false])
    for (const [showPatch, showFeature] of [[false, true], [true, false], [true, true]]) {
      const d = new MeshHiPSDescriptor({ baseUrl, showPatch, showFeature }, props)
      assert.deepEqual([d.showPatch, d.showFeature], [showPatch, showFeature])
    }
  })

  for (const shared of [false, true]) for (const showPatch of [false, true]) for (const showFeature of [false, true]) {
    it(`${shared ? 'shared' : 'legacy'} PATCH=${showPatch} FEATURE=${showFeature}: transport, draw, picking and release`, async () => {
      const data = fixture('direct', shared), network = transport(data), gpu = webgl()
      const asset = MeshHiPSRuntime.readFamily(data.index, root, 11, 1737400)[0]
      const tile = makeTile(asset, gpu.gl, new MeshHiPSRuntimeAssetStore(), showPatch, showFeature)
      try {
        await until(() => tile.ready && gpu.allocations.size === 4 + Number(showPatch) + 4 * Number(showFeature))
        assert.equal(network.requests.filter(f => f.endsWith('.glb')).length, Number(showFeature))
        assert.equal(network.requests.filter(f => f.includes('/patch/')).length, Number(showPatch && shared))
        assert.equal(!!tile.verifiedRuntimeTile?.feature, showFeature)
        assert.equal(tile.draw(matrix, matrix, matrix, color, false, undefined, new Set()), true)
        assert.equal(gpu.calls.filter(c => c.mode === 1).length, Number(showPatch))
        assert.equal(gpu.calls.filter(c => c.mode === 4).length, 1 + Number(showFeature))
        assert.deepEqual(tile.pickGeometry(new Set()).map(p => p.kind), showFeature ? ['surface', 'feature'] : ['surface'])
        const source = tile.verifiedSurface
        tile.setAuxiliaryVisibility(false, false)
        assert.equal(gpu.allocations.size, 4)
        assert.equal(tile.verifiedSurface, source)
        assert.deepEqual(tile.pickGeometry(new Set()).map(p => p.kind), ['surface'])
        const before = network.requests.length
        tile.setAuxiliaryVisibility(showPatch, showFeature)
        assert.equal(gpu.allocations.size, 4 + Number(showPatch) + 4 * Number(showFeature))
        assert.equal(network.requests.length, before, 'verified resident assets reused')
      } finally { tile.dispose(); network.restore() }
      assert.equal(gpu.allocations.size, 0)
    })
  }

  for (const kind of ['patch', 'direct']) {
    it(`${kind} OFF proof waits, commits 1→4→1, shares HTTP, keeps GPU optional`, async () => {
      const data = fixture(kind), network = transport(data), gpu = webgl(), worker = new WorkerDouble()
      const hierarchy = new MeshHiPSHierarchy(new MeshHiPSDescriptor({ baseUrl }, props), () => worker as unknown as Worker)
      const store = new MeshHiPSRuntimeAssetStore(), resident = new Map<string, MeshHiPSTile>()
      try {
        hierarchy.start()
        await until(() => hierarchy.roots.length === 1)
        for (const asset of MeshHiPSRuntime.readFamily(data.index, root, 11, 1737400)) resident.set(key(asset), makeTile(asset, gpu.gl, store))
        await until(() => [...resident.values()].every(t => t.ready))
        assert.equal(network.requests.filter(f => f.endsWith('.glb') || f.includes('/patch/')).length, 0)
        const visible = new Map([[10, [root.ipix]]])
        hierarchy.commit(hierarchy.candidate(visible, 10), resident)
        hierarchy.commit(hierarchy.candidate(visible, 10), resident)
        assert.deepEqual(hierarchy.frontier, [root])
        const children = hierarchy.candidate(visible, 11)
        hierarchy.commit(children, resident)
        assert.equal(worker.protectedJobs, 0)
        assert.deepEqual(hierarchy.frontier, [root])
        await until(() => [...resident.values()].every(t => t.ensureProtectedAssets()))
        assert.equal(network.requests.filter(f => f.endsWith('.glb')).length, Number(kind === 'direct'))
        assert.equal(network.requests.filter(f => f.includes('/patch/')).length, 2)
        hierarchy.commit(children, resident)
        hierarchy.commit(children, resident)
        assert.equal(hierarchy.error, undefined)
        assert.deepEqual(hierarchy.frontier, children)
        assert.equal(worker.protectedJobs, 1)
        assert.equal(gpu.allocations.size, 20, 'only five SURFACE uploads')
        const before = network.requests.length
        for (const [patch, feature] of [[false, false], [true, false], [false, true], [true, true]]) {
          const drawn = new Set<string>()
          gpu.calls.length = 0
          for (const coord of children) {
            const tile = resident.get(key(coord))!
            tile.setAuxiliaryVisibility(patch, feature)
            tile.draw(matrix, matrix, matrix, color, false, undefined, drawn)
          }
          assert.equal(gpu.calls.filter(c => c.mode === 1).length, patch ? 2 : 0)
          assert.equal(gpu.calls.filter(c => c.mode === 4).length, 4 + Number(feature && kind === 'direct'))
          const picked = new Set<string>()
          assert.equal(children.flatMap(c => resident.get(key(c))!.pickGeometry(picked)).filter(p => p.kind === 'feature').length,
            Number(feature && kind === 'direct'))
        }
        assert.equal(network.requests.length, before)
        for (const tile of resident.values()) tile.setAuxiliaryVisibility(false, false)
        const coarser = hierarchy.candidate(visible, 10)
        hierarchy.commit(coarser, resident)
        hierarchy.commit(coarser, resident)
        assert.deepEqual(hierarchy.frontier, [root])
        assert.equal(hierarchy.error, undefined)
        assert.equal(worker.protectedJobs, 2)
      } finally { hierarchy.dispose(); for (const t of resident.values()) t.dispose(); network.restore() }
      assert.equal(gpu.allocations.size, 0)
    })
  }

  for (const corruptKind of ['patch', 'feature']) {
    it(`corrupt ${corruptKind} does not hide the initial SURFACE or authorize a protected transition`, async () => {
      const data = fixture(), corrupt = corruptKind === 'patch' ? data.index.tiles[0].patchRef.file : data.index.assets.feature.file
      const network = transport(data, corrupt), gpu = webgl(), worker = new WorkerDouble()
      const hierarchy = new MeshHiPSHierarchy(new MeshHiPSDescriptor({ baseUrl }, props), () => worker as unknown as Worker)
      const store = new MeshHiPSRuntimeAssetStore(), resident = new Map<string, MeshHiPSTile>()
      const warn = console.warn; console.warn = () => {}
      try {
        hierarchy.start(); await until(() => hierarchy.roots.length === 1)
        for (const asset of MeshHiPSRuntime.readFamily(data.index, root, 11, 1737400)) resident.set(key(asset), makeTile(asset, gpu.gl, store))
        await until(() => [...resident.values()].every(t => t.ready))
        const visible = new Map([[10, [root.ipix]]])
        hierarchy.commit(hierarchy.candidate(visible, 10), resident)
        hierarchy.commit(hierarchy.candidate(visible, 10), resident)
        assert.deepEqual(hierarchy.frontier, [root])
        const children = hierarchy.candidate(visible, 11)
        await until(() => { hierarchy.commit(children, resident); return hierarchy.error !== undefined })
        assert.match(hierarchy.error!, /SHA mismatch/)
        assert.equal(worker.protectedJobs, 0)
        assert.deepEqual(hierarchy.frontier, [root])
        assert.ok(resident.get(key(root))?.ready)
        assert.equal(gpu.allocations.size, 20)
      } finally { hierarchy.dispose(); for (const t of resident.values()) t.dispose(); network.restore(); console.warn = warn }
      assert.equal(gpu.allocations.size, 0)
    })
  }

  it('uses the actual minimal-v2 G9 publication through protected and mixed-LOD cuts', async () => {
    const data = JSON.parse(readFileSync(new URL('../../../test/fixtures/meships/f15-minimal-v2-g9.json', import.meta.url), 'utf8'))
    const network = transport(data), gpu = webgl(), worker = new WorkerDouble()
    const coarse = { order: 0, ipix: 4 }
    const hierarchy = new MeshHiPSHierarchy(new MeshHiPSDescriptor({ baseUrl },
      'mesh_radius=101\nhips_order_min=0\nhips_order=2\ntile_format=mhrhp\nmhrhp_render_mode=runtime\nmhrhp_runtime_roots=4'),
      () => worker as unknown as Worker)
    const store = new MeshHiPSRuntimeAssetStore(), resident = new Map<string, MeshHiPSTile>()
    const stage = async (cut: MeshHiPSTileCoord[]) => {
      for (const coord of cut) if (!resident.has(key(coord))) {
        const asset = hierarchy.asset(coord) as MeshHiPSPublishedAsset
        assert.ok(asset)
        resident.set(key(coord), makeTile(asset, gpu.gl, store, false, false, 2))
      }
      await until(() => cut.every(coord => resident.get(key(coord))?.ready))
    }
    const commit = async (cut: MeshHiPSTileCoord[]) => {
      await until(() => {
        hierarchy.commit(cut, resident)
        assert.equal(hierarchy.error, undefined)
        return hierarchy.frontier.map(key).sort().join(',') === cut.map(key).sort().join(',')
      })
    }
    const draw = (cut: MeshHiPSTileCoord[], patch: boolean, feature: boolean) => {
      gpu.calls.length = 0
      const drawn = new Set<string>()
      for (const coord of cut) {
        const tile = resident.get(key(coord))!
        tile.setAuxiliaryVisibility(patch, feature)
        tile.draw(matrix, matrix, matrix, color, false, undefined, drawn)
      }
      assert.equal(gpu.calls.filter(c => c.mode === 1).length, Number(patch))
      assert.equal(gpu.calls.filter(c => c.mode === 4).length, cut.length + Number(feature))
    }
    try {
      hierarchy.start(); await until(() => hierarchy.roots.length === 1)
      await stage([coarse]); await commit([coarse]); draw([coarse], false, false)
      assert.equal(network.requests.filter(f => f.endsWith('.glb') || f.includes('/patch/')).length, 0)
      const view = new Map([[0, [4]], [1, [17]]])
      const children = hierarchy.candidate(view, 1)
      assert.equal(children.length, 4)
      await stage(children)
      const child = children[0], held = resident.get(key(child))!
      resident.delete(key(child)); hierarchy.commit(children, resident)
      assert.deepEqual(hierarchy.frontier, [coarse]); assert.equal(worker.protectedJobs, 0)
      resident.set(key(child), held)
      hierarchy.commit(children, resident); assert.deepEqual(hierarchy.frontier, [coarse])
      await commit(children)
      assert.equal(worker.protectedJobs, 1)
      // Derived NONE siblings remain SURFACE-only; parent FEATURE is projected
      // only into the temporary protected proof, not published into their data.
      assert.equal(children.filter(c => !!resident.get(key(c))!.verifiedRuntimeTile?.feature).length, 1)
      assert.equal(network.requests.filter(f => f.endsWith('.glb')).length, 1)
      assert.equal(network.requests.filter(f => f.includes('/patch/')).length, 2)
      let mixed: MeshHiPSTileCoord[] = []
      await until(() => { mixed = hierarchy.candidate(view, 2); return mixed.length === 7 })
      await stage(mixed); await commit(mixed)
      assert.ok(worker.mixedInterfaces > 0)
      const before = network.requests.length
      for (const [patch, feature] of [[false, false], [true, false], [false, true], [true, true]]) {
        draw(mixed, patch, feature)
        assert.deepEqual(hierarchy.frontier, mixed)
      }
      assert.equal(network.requests.length, before)
      const toChildren = hierarchy.candidate(view, 1)
      await commit(toChildren)
      const toRoot = hierarchy.candidate(view, 0)
      await commit(toRoot)
      assert.deepEqual(hierarchy.frontier, [coarse])
      assert.equal(worker.protectedJobs, 2)
    } finally { hierarchy.dispose(); for (const t of resident.values()) t.dispose(); network.restore() }
    assert.equal(gpu.allocations.size, 0)
  })

  it('rejects the historical DIRECT/neighbor pair with incompatible exterior geometry', async () => {
    const direct = fixture(), neighbor = fixture('neighbor', false)
    const other = { order: 10, ipix: 65981 }, roots = [root, other]
    const network = transport({ indices: { [direct.checkpoint]: direct.index, [neighbor.checkpoint]: neighbor.index },
      files: { ...direct.files, ...neighbor.files } }), gpu = webgl()
    const hierarchy = new MeshHiPSHierarchy(new MeshHiPSDescriptor({ baseUrl },
      props.replace('roots=65975', 'roots=65975,65981')), () => new WorkerDouble() as unknown as Worker)
    const store = new MeshHiPSRuntimeAssetStore(), resident = new Map<string, MeshHiPSTile>()
    const warn = console.warn; console.warn = () => {}
    try {
      hierarchy.start(); await until(() => hierarchy.roots.length === 2)
      for (const coord of roots) {
        const asset = hierarchy.asset(coord) as MeshHiPSPublishedAsset
        resident.set(key(coord), makeTile(asset, gpu.gl, store))
      }
      await until(() => [...resident.values()].every(t => t.ready))
      hierarchy.commit(roots, resident); hierarchy.commit(roots, resident)
      assert.match(hierarchy.error!, /multi-hit boundary edge count mismatch/)
      assert.deepEqual(hierarchy.frontier, [])
    } finally { hierarchy.dispose(); for (const t of resident.values()) t.dispose(); network.restore(); console.warn = warn }
    assert.equal(gpu.allocations.size, 0)
  })

  it('rejects foreign, traversal and contradictory PATCH references before transport', () => {
    for (const invalid of ['Norder9/patch/Npix65975.json', 'Norder10/patch/Npix65976.json', 'Norder10/patch/../Npix65975.json']) {
      const data = fixture(); data.index.tiles[0].patchRef.file = invalid
      assert.throws(() => MeshHiPSRuntime.readFamily(data.index, root, 11, 1737400), /invalid public family asset/)
    }
    const data = fixture()
    const shared = data.index.tiles.filter((t: any) => t.order === 11 && t.patchRef)
    shared[1].patchRef = { ...shared[1].patchRef, sha256: '0'.repeat(64) }
    assert.throws(() => MeshHiPSRuntime.readFamily(data.index, root, 11, 1737400), /conflicting shared PATCH/)
  })
})
