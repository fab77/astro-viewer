/*
 * AstroViewer
 * Copyright (C) Fabrizio Giordano
 * SPDX-License-Identifier: LicenseRef-AstroViewer-Dual-License
 */

import { jest } from '@jest/globals'
import { MeshHiPS } from './MeshHiPS.js'
import { MeshHiPSDescriptor } from './MeshHiPSDescriptor.js'
import { MeshHiPSShaderProgram } from '../../shader/MeshHiPSShaderProgram.js'

describe('MeshHiPS layer lifecycle', () => {
  it('disposes every cached tile and all WebGL resources exactly once', () => {
    const tile1 = { dispose: jest.fn() }
    const tile2 = { dispose: jest.fn() }
    const meshProgram = { dispose: jest.fn() }
    const gl = { deleteBuffer: jest.fn(), deleteProgram: jest.fn() }
    const layer = Object.create(MeshHiPS.prototype) as MeshHiPS
    const internal = layer as unknown as Record<string, unknown>
    const buffers = [{}, {}, {}]
    const baseProgram = {}

    Object.assign(internal, {
      _disposed: false,
      _tiles: new Map([['0/0', tile1], ['1/0', tile2]]),
      _shaderProgram: meshProgram,
      _webgl: gl,
      _visibleTiles: [{ order: 0, ipix: 0 }],
      _requestedTiles: [{ order: 0, ipix: 0 }],
      _coverageTiles: [{ order: 0, ipix: 0 }],
      vertexTextureCoordBuffer: buffers[0],
      vertexPositionBuffer: buffers[1],
      vertexIndexBuffer: buffers[2],
      shaderProgram: baseProgram,
    })

    layer.dispose()
    layer.dispose()

    expect(tile1.dispose).toHaveBeenCalledTimes(1)
    expect(tile2.dispose).toHaveBeenCalledTimes(1)
    expect(meshProgram.dispose).toHaveBeenCalledTimes(1)
    expect(gl.deleteBuffer).toHaveBeenCalledTimes(3)
    expect(gl.deleteProgram).toHaveBeenCalledTimes(1)
    expect((internal._tiles as Map<string, unknown>).size).toBe(0)
    expect(internal._visibleTiles).toEqual([])
    expect(internal._requestedTiles).toEqual([])
    expect(internal._coverageTiles).toEqual([])
  })

  it('never draws or queues new tiles after disposal', () => {
    const layer = Object.create(MeshHiPS.prototype) as MeshHiPS
    const internal = layer as unknown as Record<string, unknown>
    const gl = { deleteBuffer: jest.fn(), deleteProgram: jest.fn() }
    Object.assign(internal, {
      _disposed: false,
      _tiles: new Map(),
      _shaderProgram: { dispose: jest.fn() },
      _webgl: gl,
      _visibleTiles: [],
      _requestedTiles: [],
      _coverageTiles: [],
    })
    layer.dispose()
    expect(() => layer.draw({} as Parameters<MeshHiPS['draw']>[0])).not.toThrow()
    expect((internal._tiles as Map<string, unknown>).size).toBe(0)
  })

  it('draws complete fixed-order MHRHP tiles without requesting ancestors or quadrants', () => {
    const layer = Object.create(MeshHiPS.prototype) as MeshHiPS
    const internal = layer as unknown as Record<string, unknown>
    const descriptor = new MeshHiPSDescriptor({ baseUrl: '/moon', order: 7 },
      'mesh_radius=1737400\nhips_order_min=6\nhips_order=8\ntile_format=mhrhp\nmhrhp_render_mode=surface-only')
    const draw = jest.fn(() => true)
    const matrix = new Float32Array(16)
    const gl = {
      isEnabled: jest.fn(() => false), getParameter: jest.fn(() => true),
      enable: jest.fn(), disable: jest.fn(), depthMask: jest.fn(), depthFunc: jest.fn(),
    }
    Object.assign(internal, {
      _disposed: false,
      _descriptor: descriptor,
      _healpixGrid: { visibleTilesManager: {
        visibleTilesByOrder: { order: 7, pixels: [77228] },
        ancestorsMap: new Map([[6, [19307]], [7, [77228]]]),
      } },
      _tiles: new Map([['7/77228', { draw }]]),
      _webgl: gl,
      _color: [1, 1, 1, 1],
      _wireframe: false,
      modelMatrix: matrix,
    })
    layer.draw({ pMatrix: matrix, camera: { getCameraMatrix: () => matrix } } as unknown as Parameters<MeshHiPS['draw']>[0])
    expect(draw).toHaveBeenCalledWith(matrix, matrix, matrix, [1, 1, 1, 1], false)
    expect(internal._requestedTiles).toEqual([{ order: 7, ipix: 77228 }])
    expect(internal._coverageTiles).toEqual([{ order: 7, ipix: 77228 }])
  })

  it('uses one conservative native mesh near plane and preserves the supplied projection', () => {
    const layer = Object.create(MeshHiPS.prototype) as MeshHiPS
    const internal = layer as unknown as Record<string, unknown>
    const projection = new Float32Array([2,0,0,0, 0,3,0,0, 0,0,-1.0000200002,-1, 0,0,-0.0000200002,0])
    const model = new Float32Array([1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1])
    const view = new Float32Array(model)
    view[14] = -1.02
    const drawA = jest.fn(() => true), drawB = jest.fn(() => true)
    const tiles = new Map([
      ['7/77228', { ready: true, renderRadius: 1.001, draw: drawA }],
      ['7/77229', { ready: true, renderRadius: 1.005, draw: drawB }],
    ])
    Object.assign(internal, {
      _disposed: false,
      _descriptor: new MeshHiPSDescriptor({ baseUrl: '/moon', order: 7 },
        'mesh_radius=1737400\nhips_order_min=6\nhips_order=8\ntile_format=mhrhp\nmhrhp_render_mode=surface-only'),
      _healpixGrid: { visibleTilesManager: { visibleTilesByOrder: { order: 7, pixels: [77228, 77229] } } },
      _tiles: tiles,
      _webgl: { isEnabled: jest.fn(() => false), getParameter: jest.fn(() => true),
        enable: jest.fn(), disable: jest.fn(), depthMask: jest.fn(), depthFunc: jest.fn() },
      _color: [1,1,1,1], _wireframe: false, modelMatrix: model,
    })
    const before = new Float32Array(projection)
    const input = { pMatrix: projection, camera: { getCameraMatrix: () => view } } as unknown as Parameters<MeshHiPS['draw']>[0]
    layer.draw(input)
    const adjusted = (drawA.mock.calls as unknown as [Float32Array][])[0][0]
    expect((drawB.mock.calls as unknown as [Float32Array][])[0][0]).toBe(adjusted)
    const near = adjusted[14] / (adjusted[10] - 1)
    expect(near).toBeGreaterThan(0.007)
    expect(near).toBeLessThan(0.015)
    expect((adjusted[10] + 1) / adjusted[14]).toBeCloseTo((projection[10] + 1) / projection[14], 4)
    expect(adjusted[0]).toBe(projection[0])
    expect(adjusted[5]).toBe(projection[5])
    expect(projection).toEqual(before)
    // When the camera is inside the bound, keep the original near plane.
    view[14] = -1.004
    layer.draw(input)
    expect((drawA.mock.calls as unknown as [Float32Array][])[1][0]).toBe(projection)
  })

  it('assigns independent optional display flags to the committed frontier and one FEATURE owner', () => {
    const layer = Object.create(MeshHiPS.prototype) as MeshHiPS
    const sha256 = 'a'.repeat(64)
    const make = () => ({ ready: true, verifiedRuntimeTile: { featureAsset: { sha256 } },
      setAuxiliaryVisibility: jest.fn() })
    const a = make(), b = make(), hidden = make()
    Object.assign(layer, { _descriptor: new MeshHiPSDescriptor({ baseUrl: '/moon' },
      'mesh_radius=1737400\nhips_order_min=10\nhips_order=11\ntile_format=mhrhp\n' +
      'mhrhp_render_mode=runtime\nmhrhp_runtime_roots=65975'), _disposed: false,
      _showPatch: false, _showFeature: false,
      _coverageTiles: [{ order: 11, ipix: 263900 }, { order: 11, ipix: 263901 }],
      _tiles: new Map([['11/263900', a], ['11/263901', b], ['10/65975', hidden]]) })
    layer.setFeatureVisible(true)
    expect(a.setAuxiliaryVisibility).toHaveBeenLastCalledWith(false, true)
    expect(b.setAuxiliaryVisibility).toHaveBeenLastCalledWith(false, false)
    expect(hidden.setAuxiliaryVisibility).toHaveBeenLastCalledWith(false, false)
    layer.setPatchVisible(true)
    expect(a.setAuxiliaryVisibility).toHaveBeenLastCalledWith(true, true)
    expect(b.setAuxiliaryVisibility).toHaveBeenLastCalledWith(true, false)
    layer.setFeatureVisible(false)
    expect(a.setAuxiliaryVisibility).toHaveBeenLastCalledWith(true, false)
    expect(b.setAuxiliaryVisibility).toHaveBeenLastCalledWith(true, false)
  })

  it('deletes the MeshHiPS shader program only once', () => {
    const program = {} as WebGLProgram
    const gl = { deleteProgram: jest.fn() }
    const shader = Object.create(MeshHiPSShaderProgram.prototype) as MeshHiPSShaderProgram
    Object.assign(shader, { _shaderProgram: program, _webgl: gl })

    shader.dispose()
    shader.dispose()

    expect(gl.deleteProgram).toHaveBeenCalledTimes(1)
    expect(gl.deleteProgram).toHaveBeenCalledWith(program)
  })
})
