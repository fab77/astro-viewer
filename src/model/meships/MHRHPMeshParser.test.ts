/*
 * AstroViewer
 * Copyright (C) Fabrizio Giordano
 * SPDX-License-Identifier: LicenseRef-AstroViewer-Dual-License
 */

import { readFileSync } from 'node:fs'
import { createHash, webcrypto } from 'node:crypto'
import { Healpix } from 'astrospatial-core/healpix'
import { MHRHPMeshParser } from './MHRHPMeshParser.js'
import { MeshHiPSDescriptor } from './MeshHiPSDescriptor.js'

type SurfaceFixture = {
  name: string
  binary: string
  sha256: string
  facesSha256: string
  order: number
  ipix: number
  lattice: number
  rayCoordinates: [number, number][]
  rayOffsets: number[]
  deltaH: number[]
  referenceRadiusMeters: number
  vertexCount: number
  triangleCount: number
}

// Generated with the original 3dhips F1.5 encoder from its existing
// folded/apertured synthetic fixture, not with this decoder.
const fixtures: SurfaceFixture[] = JSON.parse(readFileSync(
  new URL('../../../test/fixtures/meships/f15-surfaces.json', import.meta.url), 'utf8',
))

describe('MHRHP surface decoder', () => {
  beforeAll(() => {
    if (!globalThis.crypto?.subtle) Object.defineProperty(globalThis, 'crypto', { value: webcrypto, configurable: true })
  })

  for (const fixture of fixtures) {
    it(`preserves the radial hits and oriented Edge-DFS triangles: ${fixture.name}`, async () => {
      const bytes = Buffer.from(fixture.binary, 'base64')
      expect(createHash('sha256').update(bytes).digest('hex')).toBe(fixture.sha256)
      const source = Uint8Array.from(bytes).buffer
      const coord = { order: fixture.order, ipix: fixture.ipix }
      const decoded = await MHRHPMeshParser.decode(source, coord)
      expect(decoded.worldXYZ.length).toBe(fixture.vertexCount * 3)
      expect(decoded.indices.length).toBe(fixture.triangleCount * 3)
      expect(decoded.referenceRadiusMeters).toBe(fixture.referenceRadiusMeters)
      expect(createHash('sha256').update(Buffer.from(decoded.indices.buffer)).digest('hex'))
        .toBe(fixture.facesSha256)

      const nside = 2 ** coord.order
      const tile = new Healpix(nside).nest2xyf(coord.ipix)
      const baseHealpix = new Healpix(1)
      // Independent reference coordinates from the encoded source groups,
      // evaluated with the real astrospatial-core HEALPix implementation.
      for (let ray = 0; ray < fixture.rayCoordinates.length; ray++) {
        const [u, v] = fixture.rayCoordinates[ray]
        const direction = baseHealpix.faceLocalToVec3(
          (tile.ix + u / fixture.lattice) / nside,
          (tile.iy + v / fixture.lattice) / nside,
          tile.face,
        )
        const length = Math.hypot(direction.x, direction.y, direction.z)
        for (let hit = fixture.rayOffsets[ray]; hit < fixture.rayOffsets[ray + 1]; hit++) {
          const radius = fixture.referenceRadiusMeters + fixture.deltaH[hit]
          expect(decoded.worldXYZ[hit * 3]).toBe(radius * (direction.x / length))
          expect(decoded.worldXYZ[hit * 3 + 1]).toBe(radius * (direction.y / length))
          expect(decoded.worldXYZ[hit * 3 + 2]).toBe(radius * (direction.z / length))
        }
      }
      const mesh = await MHRHPMeshParser.parse(source, coord)
      expect(mesh.positions).toEqual(Float32Array.from(decoded.worldXYZ, value => value / fixture.referenceRadiusMeters))
      expect(mesh.indices).toEqual(decoded.indices)
      expect(mesh.normals.every(Number.isFinite)).toBe(true)
    })
  }

  it('refuses corrupt, truncated or foreign tile payloads', async () => {
    const fixture = fixtures[2]
    const coord = { order: fixture.order, ipix: fixture.ipix }
    const source = Uint8Array.from(Buffer.from(fixture.binary, 'base64'))
    await expect(MHRHPMeshParser.decode(source.buffer, { ...coord, ipix: coord.ipix + 1 }))
      .rejects.toThrow('HEALPix identity')
    await expect(MHRHPMeshParser.decode(source.buffer.slice(0, -1), coord)).rejects.toThrow('container length')
    source[source.length - 1] ^= 1
    await expect(MHRHPMeshParser.decode(source.buffer, coord)).rejects.toThrow('SHA-256 mismatch')
  })

  it('refuses an out-of-range dyadic ray even with a recomputed digest', async () => {
    const fixture = fixtures[2]
    const source = Buffer.from(fixture.binary, 'base64')
    const extraOffset = 128 + 8 + source.readUInt32LE(132)
    source.writeUInt32LE(fixture.lattice + 1, extraOffset)
    createHash('sha256').update(source.subarray(128)).digest().copy(source, 64)
    await expect(MHRHPMeshParser.decode(Uint8Array.from(source).buffer, fixture))
      .rejects.toThrow('invalid, duplicate or unordered extra ray')
  })
})

describe('MeshHiPS MHRHP descriptor', () => {
  const properties = 'mesh_radius=1737400\nhips_order_min=7\nhips_order=8\ntile_format=mhrhp\n'
  const config = { baseUrl: '/moon', order: 7 }

  it('only enables explicitly declared fixed-order standalone surfaces', () => {
    expect(() => new MeshHiPSDescriptor(config, properties)).toThrow('surface-only')
    expect(() => new MeshHiPSDescriptor({ baseUrl: '/moon' }, properties + 'mhrhp_render_mode=surface-only'))
      .toThrow('fixed-order')
    const descriptor = new MeshHiPSDescriptor(config, properties + 'mhrhp_render_mode=surface-only')
    expect(descriptor.fixedOrder).toBe(true)
    expect(descriptor.selectedOrder).toBe(7)
    expect(descriptor.getTileUrl(7, 77228)).toBe('/moon/Norder7/Dir70000/Npix77228.mhrhp')
  })

  it('leaves legacy OBJ and GLB descriptors unchanged', () => {
    const legacy = 'mesh_radius=1737400\nhips_order=8\n'
    expect(new MeshHiPSDescriptor({ baseUrl: '/moon' }, legacy).tileFormat).toBe('obj')
    const glb = new MeshHiPSDescriptor({ baseUrl: '/moon' }, legacy + 'tile_format=glb')
    expect(glb.tileFormat).toBe('glb')
    expect(glb.fixedOrder).toBe(false)
  })
})

it('preserves complete N2 overrides and partial fallback', () => {
  const xyz=new Float64Array([0,0,0,1,0,0,0,1,0]),indices=new Uint32Array([0,1,2]);
  const full=new Float32Array([1,0,0,1,0,0,1,0,0]);
  expect(MHRHPMeshParser.toRenderMesh(xyz,indices,1,full).normals).toEqual(full);
  const partial=new Float32Array([1,0,0,0,0,0,0,0,0]);
  expect(MHRHPMeshParser.toRenderMesh(xyz,indices,1,partial).normals).toEqual(new Float32Array([1,0,0,0,0,1,0,0,1]));
});
