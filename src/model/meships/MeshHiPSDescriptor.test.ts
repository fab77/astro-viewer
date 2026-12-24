import { describe, it } from '@jest/globals'
import assert from 'node:assert/strict'
import { MeshHiPSDescriptor } from './MeshHiPSDescriptor.js'

const legacy = 'mesh_radius=1737400\nhips_order_min=10\nhips_order=11\ntile_format=mhrhp\nmhrhp_render_mode=runtime\nmhrhp_runtime_roots=65975'
const metadata = 'mesh_reference_radius_m=1737400\nmhrhp_frustum_bounds_version=1\nmhrhp_frustum_bounds_status=diagnostic\nmesh_min_radius_m=1737384\nmesh_max_radius_m=1737425\nmhrhp_owner_angular_radii_rad=10:0.000752906737286812,11:0.0008510961748966465'
const descriptor = (extra = metadata) => new MeshHiPSDescriptor({ baseUrl: '/moon' }, legacy + '\n' + extra)

describe('MeshHiPS optional frustum bounds metadata', () => {
  it('preserves the legacy path when metadata is absent', () => {
    const d = descriptor('')
    assert.equal(d.readFrustumBounds(), null)
    assert.equal(d.readFrustumBounds(true), null)
    assert.equal(d.meshRadius, 1737400)
    assert.equal(d.getTileUrl(10,65975), '/moon/Norder10/Dir60000/Npix65975.mhrhp')
  })
  it('requires explicit diagnostic opt-in and normalizes metre bounds', () => {
    const d = descriptor()
    assert.equal(d.readFrustumBounds(), null)
    const b = d.readFrustumBounds(true)!
    assert.equal(b.status, 'diagnostic')
    assert.deepEqual(b.shell, { minRadius: 1737384/1737400, maxRadius: 1737425/1737400 })
    assert.deepEqual(b.ownerAngularRadii, [...new Array(10).fill(0),0.000752906737286812,0.0008510961748966465])
  })
  it('reads a published producer declaration without diagnostic opt-in', () => {
    assert.equal(descriptor(metadata.replace('status=diagnostic','status=published')).readFrustumBounds()?.status,'published')
  })
  it('does not alter old loading even if optional metadata is malformed', () => {
    const d = descriptor('mesh_min_radius_m=0')
    assert.equal(d.minOrder,10)
    assert.throws(() => d.readFrustumBounds(true), /Invalid MHRHP frustum/)
  })
  it('rejects invalid versions, status, radial values and reference mismatch', () => {
    for (const [from,to] of [['version=1','version=2'],['status=diagnostic','status=unknown'],['radius_m=1737384','radius_m=0'],['radius_m=1737425','radius_m=1737383'],['reference_radius_m=1737400','reference_radius_m=1'],['radius_m=1737384','radius_m=Infinity'],['radius_m=1737384','radius_m=']]) {
      assert.throws(() => descriptor(metadata.replace(from,to)).readFrustumBounds(true), /Invalid MHRHP frustum/)
    }
    const d = new MeshHiPSDescriptor({baseUrl:'/moon',meshRadius:1},legacy+'\n'+metadata)
    assert.throws(() => d.readFrustumBounds(true), /Invalid MHRHP frustum/)
  })
  it('rejects missing, duplicate, out-of-range and nonfinite owner bounds', () => {
    for (const value of ['10:0.1','10:0.1,10:0.2','10:0.1,12:0.2','10:0.1,11:4','10:0.1,11:NaN','10:0.1,11:-1','10:0.1,11:1e999']) {
      assert.throws(() => descriptor(metadata.replace(/rad=.+$/,'rad='+value)).readFrustumBounds(true), /Invalid MHRHP frustum/)
    }
  })
  it('returns independent snapshots and ignores unrelated OBJ metadata', () => {
    const d = descriptor()
    const b = d.readFrustumBounds(true)!
    ;(b.ownerAngularRadii as number[])[11] = 0
    assert.equal(d.readFrustumBounds(true)?.ownerAngularRadii[11],0.0008510961748966465)
    const obj = new MeshHiPSDescriptor({baseUrl:'/obj'},'mesh_radius=1\ntile_format=obj\nmesh_min_radius_m=0')
    assert.equal(obj.readFrustumBounds(true),null)
  })
})


describe('Adaptive regional descriptor', () => {
  const props = 'mesh_radius=1737400\nhips_order_min=5\nhips_order=8\nhips_tile_format=mhrhp\nmhrhp_render_mode=adaptive-region\nmhrhp_adaptive_index=adaptive-index.json\nmhrhp_adaptive_index_sha256=' + 'a'.repeat(64)
  it('uses the verified Adaptive path and starts at the root and allows dynamic order', () => {
    const d = new MeshHiPSDescriptor({baseUrl:'/moon'}, props)
    assert.equal(d.adaptiveIndexSha, 'a'.repeat(64))
    assert.equal(d.fixedOrder, false)
    assert.equal(d.selectedOrder, 5)
    assert.equal(d.getTileUrl(5,4826), '/moon/Norder5/Dir0/Npix4826.adlbl')
  })
  it('accepts regional N2 only with a recognized mode', () => {
    const d = new MeshHiPSDescriptor({baseUrl:'/moon'}, props + '\nmhrhp_diagnostic_n2=full')
    assert.equal(d.getProperty('mhrhp_diagnostic_n2'), 'full')
    assert.throws(() => new MeshHiPSDescriptor({baseUrl:'/moon'}, props + '\nmhrhp_diagnostic_n2=unknown'))
  })
  it('rejects arbitrary index paths, missing hashes and non-root initial order', () => {
    assert.throws(() => new MeshHiPSDescriptor({baseUrl:'/moon'}, props.replace('adaptive-index.json','../index.json')))
    assert.throws(() => new MeshHiPSDescriptor({baseUrl:'/moon'}, props.replace('a'.repeat(64),'bad')))
    assert.throws(() => new MeshHiPSDescriptor({baseUrl:'/moon',order:8}, props))
  })
})
