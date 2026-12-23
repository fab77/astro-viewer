/*
 * AstroViewer
 * Copyright (C) Fabrizio Giordano
 * SPDX-License-Identifier: LicenseRef-AstroViewer-Dual-License
 */
import { jest } from '@jest/globals'
import { readFileSync } from 'node:fs'
import { webcrypto } from 'node:crypto'
import { MeshHiPSTile } from './MeshHiPSTile.js'
import { GLBMeshParser } from './GLBMeshParser.js'
import { MeshHiPSRuntime } from './MeshHiPSRuntime.js'
import { MHRHPMeshParser } from './MHRHPMeshParser.js'
import type { MeshHiPSMesh } from './MeshHiPSTypes.js'
import type { MeshHiPSShaderProgram } from '../../shader/MeshHiPSShaderProgram.js'

const testMesh: MeshHiPSMesh = {
  positions: new Float32Array(3 * 9), // 3x3 vertices, two cells per side
  normals: new Float32Array(3 * 9),
  indices: new Uint32Array([0, 1, 4, 0, 4, 3, 1, 2, 5, 1, 5, 4, 3, 4, 7, 3, 7, 6, 4, 5, 8, 4, 8, 7]),
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

async function settleAsync(): Promise<void> {
  // Allow fetch, response decoding, GLB parsing and load() continuations to run.
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

function fakeWebGL() {
  let nextBuffer = 0
  const gl = {
    ARRAY_BUFFER: 0x8892,
    ELEMENT_ARRAY_BUFFER: 0x8893,
    STATIC_DRAW: 0x88e4,
    UNSIGNED_INT: 0x1405,
    createBuffer: jest.fn(() => ({ number: ++nextBuffer }) as unknown as WebGLBuffer),
    deleteBuffer: jest.fn(),
    bindBuffer: jest.fn(),
    bufferData: jest.fn(),
  }
  return gl
}

const shader = {} as MeshHiPSShaderProgram
const coord = { order: 2, ipix: 1 }

describe('MeshHiPSTile lifecycle', () => {
  const originalFetch = globalThis.fetch

  afterEach(() => {
    globalThis.fetch = originalFetch
    jest.restoreAllMocks()
  })

  it('bounds actual uploaded vertices including the active repair and FEATURE', () => {
    const tile = Object.create(MeshHiPSTile.prototype) as MeshHiPSTile
    const internal = tile as unknown as Record<string, unknown>
    Object.assign(internal, { _webgl: fakeWebGL(), _renderRadii: new WeakMap(), _ready: true })
    const upload = (radius: number) => (tile as unknown as {
      uploadMesh(mesh: MeshHiPSMesh, quadrants: boolean): object
    }).uploadMesh({ positions: new Float32Array([radius, 0, 0, 0, radius, 0, 0, 0, radius]),
      normals: new Float32Array(9), indices: new Uint32Array([0, 1, 2]) }, false)
    internal._gpuMesh = upload(1)
    internal._featureMesh = upload(2)
    expect(tile.renderRadius).toBe(2)
    internal._displayMesh = upload(3)
    expect(tile.renderRadius).toBe(3)
    internal._displayMesh = null
    expect(tile.renderRadius).toBe(2)
  })

  it('aborts an in-flight fetch and never allocates GPU buffers after disposal', async () => {
    const request = deferred<Response>()
    const fetchMock = jest.fn((_url: string, _options: RequestInit) => request.promise)
    globalThis.fetch = fetchMock as unknown as typeof fetch
    const gl = fakeWebGL()

    const tile = new MeshHiPSTile(coord, '/test.glb', gl as unknown as WebGL2RenderingContext, shader)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const signal = (fetchMock.mock.calls[0][1] as RequestInit).signal
    expect(signal?.aborted).toBe(false)

    tile.dispose()
    expect(signal?.aborted).toBe(true)
    request.resolve({ ok: true, arrayBuffer: async () => new ArrayBuffer(0) } as Response)
    await settleAsync()

    expect(gl.createBuffer).not.toHaveBeenCalled()
    expect(tile.ready).toBe(false)
    expect(tile.loading).toBe(false)
    expect(tile.failed).toBe(false)
  })

  it('does not upload a mesh if disposed while GLB decoding is pending', async () => {
    const parsing = deferred<MeshHiPSMesh>()
    jest.spyOn(GLBMeshParser, 'parse').mockReturnValue(parsing.promise)
    globalThis.fetch = jest.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: async () => new ArrayBuffer(8),
    }) as unknown as typeof fetch
    const gl = fakeWebGL()

    const tile = new MeshHiPSTile(coord, '/test.glb', gl as unknown as WebGL2RenderingContext, shader)
    await settleAsync()
    expect(GLBMeshParser.parse).toHaveBeenCalledTimes(1)

    tile.dispose()
    parsing.resolve(testMesh)
    await settleAsync()

    expect(gl.createBuffer).not.toHaveBeenCalled()
    expect(tile.ready).toBe(false)
    expect(tile.failed).toBe(false)
  })

  it('releases every GPU buffer exactly once on repeated disposal', async () => {
    jest.spyOn(GLBMeshParser, 'parse').mockResolvedValue(testMesh)
    globalThis.fetch = jest.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: async () => new ArrayBuffer(8),
    }) as unknown as typeof fetch
    const gl = fakeWebGL()

    const tile = new MeshHiPSTile(coord, '/test.glb', gl as unknown as WebGL2RenderingContext, shader)
    await settleAsync()
    expect(tile.ready).toBe(true)
    const allocated = gl.createBuffer.mock.results.map((result) => result.value)
    expect(allocated).toHaveLength(12) // 4 main + 2 for each of 4 quadrants

    tile.dispose()
    tile.dispose()

    expect(gl.deleteBuffer).toHaveBeenCalledTimes(allocated.length)
    expect(gl.deleteBuffer.mock.calls.map((call) => call[0])).toEqual(allocated)
    expect(tile.ready).toBe(false)
  })

  it('releases allocated GPU buffers if an upload fails partway through', async () => {
    jest.spyOn(GLBMeshParser, 'parse').mockResolvedValue(testMesh)
    globalThis.fetch = jest.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: async () => new ArrayBuffer(8),
    }) as unknown as typeof fetch
    const gl = fakeWebGL()
    gl.bufferData.mockImplementationOnce(() => { throw new Error('GPU upload failed') })
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)

    const tile = new MeshHiPSTile(coord, '/test.glb', gl as unknown as WebGL2RenderingContext, shader)
    await settleAsync()

    expect(tile.ready).toBe(false)
    expect(tile.failed).toBe(true)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(gl.createBuffer).toHaveBeenCalledTimes(4)
    expect(gl.deleteBuffer).toHaveBeenCalledTimes(4)
    expect(gl.deleteBuffer.mock.calls.map((call) => call[0])).toEqual(
      gl.createBuffer.mock.results.map((result) => result.value),
    )
  })

  it('uploads the original irregular MHRHP triangles without quadrant reconstruction', async () => {
    const mesh: MeshHiPSMesh = {
      positions: new Float32Array(5 * 3),
      normals: new Float32Array(5 * 3),
      indices: new Uint32Array([0, 3, 1, 1, 3, 4, 1, 4, 2]),
    }
    jest.spyOn(MHRHPMeshParser, 'parse').mockResolvedValue(mesh)
    globalThis.fetch = jest.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: async () => new ArrayBuffer(8),
    }) as unknown as typeof fetch
    const gl = fakeWebGL()
    const tile = new MeshHiPSTile(coord, '/test.mhrhp', gl as unknown as WebGL2RenderingContext, shader)
    await settleAsync()

    expect(tile.ready).toBe(true)
    expect(MHRHPMeshParser.parse).toHaveBeenCalledWith(expect.any(ArrayBuffer), coord)
    expect(gl.createBuffer).toHaveBeenCalledTimes(4)
    expect(gl.bufferData).toHaveBeenCalledWith(gl.ELEMENT_ARRAY_BUFFER, mesh.indices, gl.STATIC_DRAW)
    const matrix = new Float32Array(16)
    expect(tile.draw(matrix, matrix, matrix, [1, 1, 1, 1], false, new Set([0]))).toBe(false)
    tile.dispose()
    expect(gl.deleteBuffer).toHaveBeenCalledTimes(4)
  })

  it('releases all buffers on failure to allocate a quadrant buffer', async () => {
    jest.spyOn(GLBMeshParser, 'parse').mockResolvedValue(testMesh)
    globalThis.fetch = jest.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: async () => new ArrayBuffer(8),
    }) as unknown as typeof fetch
    const gl = fakeWebGL()
    gl.createBuffer.mockImplementationOnce(() => ({ number: 1 }) as unknown as WebGLBuffer)
      .mockImplementationOnce(() => ({ number: 2 }) as unknown as WebGLBuffer)
      .mockImplementationOnce(() => ({ number: 3 }) as unknown as WebGLBuffer)
      .mockImplementationOnce(() => ({ number: 4 }) as unknown as WebGLBuffer)
      .mockImplementationOnce(() => null)
    jest.spyOn(console, 'warn').mockImplementation(() => undefined)

    const tile = new MeshHiPSTile(coord, '/test.glb', gl as unknown as WebGL2RenderingContext, shader)
    await settleAsync()

    expect(tile.failed).toBe(true)
    expect(gl.deleteBuffer).toHaveBeenCalledTimes(4)
  })

  it('verifies the entire native asset and stages display buffers without replacing the source', async () => {
    if (!globalThis.crypto?.subtle) Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true })
    const fixtures = JSON.parse(readFileSync(new URL('../../../test/fixtures/meships/f15-surfaces.json', import.meta.url), 'utf8'))
    const fixture = fixtures[2]
    const source = Uint8Array.from(Buffer.from(fixture.binary, 'base64')).buffer
    const position = { order: fixture.order, ipix: fixture.ipix }
    const decoded = await MHRHPMeshParser.decode(source, position)
    const asset = { ...position, file: '/native.mhrhp', bytes: source.byteLength, sha256: fixture.sha256,
      encoding: 'F15_V3_DYADIC_RADIAL_PARENT' as const }
    const decode = jest.spyOn(MHRHPMeshParser, 'decode')
    globalThis.fetch = jest.fn(async () => ({ ok: true, arrayBuffer: async () => source } as Response)) as unknown as typeof fetch
    const gl = fakeWebGL()
    const tile = new MeshHiPSTile(position, asset.file, gl as unknown as WebGL2RenderingContext, shader,
      asset, decoded.referenceRadiusMeters, decoded.leafOrder)
    await settleAsync()
    await decode.mock.results[0].value
    await settleAsync()
    expect(tile.ready).toBe(true)
    expect(tile.verifiedSurface?.indices).toEqual(decoded.indices)
    expect(tile.pickGeometry(new Set())[0].geometry.sourceXYZ).toEqual(decoded.worldXYZ)
    expect(decode).toHaveBeenCalledWith(
      source, position, asset.sha256, expect.any(AbortSignal)
    )
    const variant = tile.stageDisplayMesh({ xyz: [[1, 0, 0], [1, 1, 0], [1, 0, 1]],
      chart: [[0, 0], [1, 0], [0, 1]], triangles: [[0, 1, 2]], denominator: 1 })
    expect(tile.replaceDisplayMesh(variant)).toBeNull()
    expect(tile.pickGeometry(new Set())[0].geometry.sourceXYZ).toEqual(new Float64Array([1,0,0,1,1,0,1,0,1]))
    expect(tile.pickGeometry(new Set())[0].geometry.indices).toEqual(new Uint32Array([0,1,2]))
    expect(tile.verifiedSurface?.indices).toEqual(decoded.indices)
    expect(gl.createBuffer).toHaveBeenCalledTimes(8)
    tile.releaseMesh(tile.replaceDisplayMesh(null))
    expect(tile.pickGeometry(new Set())[0].geometry.sourceXYZ).toEqual(decoded.worldXYZ)
    expect(gl.deleteBuffer).toHaveBeenCalledTimes(4)
    tile.dispose()
    expect(gl.deleteBuffer).toHaveBeenCalledTimes(8)
  })

  it('refuses a native asset whose full file SHA does not match the checkpoint', async () => {
    if (!globalThis.crypto?.subtle) Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true })
    const fixtures = JSON.parse(readFileSync(new URL('../../../test/fixtures/meships/f15-surfaces.json', import.meta.url), 'utf8'))
    const fixture = fixtures[2]
    const source = Uint8Array.from(Buffer.from(fixture.binary, 'base64')).buffer
    const position = { order: fixture.order, ipix: fixture.ipix }
    const decode = jest.spyOn(MHRHPMeshParser, 'decode')
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    globalThis.fetch = jest.fn(async () => ({ ok: true, arrayBuffer: async () => source } as Response)) as unknown as typeof fetch
    const gl = fakeWebGL()
    const tile = new MeshHiPSTile(position, '/native.mhrhp', gl as unknown as WebGL2RenderingContext, shader,
      { ...position, file: '/native.mhrhp', bytes: source.byteLength, sha256: '0'.repeat(64), encoding: 'F15_V3_DYADIC_RADIAL_PARENT' })
    await settleAsync()
    await expect(decode.mock.results[0].value).rejects.toThrow('file SHA-256 mismatch')
    await settleAsync()
    expect(tile.failed).toBe(true)
    expect(tile.verifiedSurface).toBeNull()
    expect(gl.createBuffer).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
    tile.dispose()
  })


  it.each(['legacy', 'shared'] as const)('uploads a SHA-verified %s public FEATURE and refuses corrupt bytes', async layout => {
    if (!globalThis.crypto?.subtle) Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true })
    const data = JSON.parse(readFileSync(new URL('../../../test/fixtures/meships/f15-public-families.json', import.meta.url), 'utf8')).direct
    const root = { order: 10, ipix: 65975 }
    if (layout === 'shared') {
      const feature = data.index.assets.feature
      const oldFile = feature.file
      const sharedFile = `feature/${feature.sha256}.glb`
      data.files[sharedFile] = data.files[oldFile]
      delete data.files[oldFile]
      feature.file = sharedFile
      for (const record of data.index.tiles) if (record.feature) record.feature.file = sharedFile
    }
    const asset = MeshHiPSRuntime.readFamily(data.index, root, 11, 1737400).find(a => a.ipix === root.ipix)!
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined)
    for (const corrupt of [false, true]) {
      const fetchMock = jest.fn(async (url: string) => {
        const file = url.slice('/moon/'.length)
        const bytes = Uint8Array.from(Buffer.from(data.files[file], 'base64'))
        if (corrupt && file === asset.publication.feature?.file) bytes[bytes.length - 1] ^= 1
        return { ok: true, arrayBuffer: async () => bytes.buffer } as Response
      })
      globalThis.fetch = fetchMock as unknown as typeof fetch
      const gl = fakeWebGL()
      const tile = new MeshHiPSTile(root, '/moon/' + asset.file, gl as unknown as WebGL2RenderingContext, shader, asset, 1737400, 11)
      for (let i = 0; i < 200 && tile.loading; i++) await new Promise(resolve => setTimeout(resolve, 5))
      expect(tile.ready).toBe(!corrupt)
      expect(tile.failed).toBe(corrupt)
      expect(gl.createBuffer).toHaveBeenCalledTimes(corrupt ? 0 : 8)
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(fetchMock).toHaveBeenCalledWith('/moon/' + asset.publication.feature!.file, expect.anything())
      const drawn = new Set<string>()
      if (!corrupt) {
        expect(tile.pickGeometry(drawn).map(p=>p.kind)).toEqual(['surface','feature'])
        expect(tile.pickGeometry(drawn).map(p=>p.kind)).toEqual(['surface'])
      } else expect(tile.pickGeometry(drawn)).toEqual([])
      tile.dispose()
      expect(tile.pickGeometry(new Set())).toEqual([])
      expect(gl.deleteBuffer).toHaveBeenCalledTimes(corrupt ? 0 : 8)
    }
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it.each(['wrong-hash', 'foreign-path', 'traversal', 'absolute', 'query', 'child-mismatch'] as const)(
    'refuses an invalid shared FEATURE reference: %s', mode => {
      const data = JSON.parse(readFileSync(new URL('../../../test/fixtures/meships/f15-public-families.json', import.meta.url), 'utf8')).direct
      const root = { order: 10, ipix: 65975 }
      const feature = data.index.assets.feature
      const sharedFile = `feature/${feature.sha256}.glb`
      const invalid = {
        'wrong-hash': `feature/${'0'.repeat(64)}.glb`,
        'foreign-path': `other/${feature.sha256}.glb`,
        traversal: `feature/../${sharedFile}`,
        absolute: `https://example.invalid/${sharedFile}`,
        query: `${sharedFile}?v=1`,
        'child-mismatch': sharedFile,
      }[mode]
      feature.file = invalid
      for (const record of data.index.tiles) if (record.feature) record.feature.file = invalid
      if (mode === 'child-mismatch') data.index.tiles.find((record: { order: number }) => record.order === 11).feature.file = `feature/${'0'.repeat(64)}.glb`
      expect(() => MeshHiPSRuntime.readFamily(data.index, root, 11, 1737400)).toThrow('MHRHP runtime:')
    })

})
