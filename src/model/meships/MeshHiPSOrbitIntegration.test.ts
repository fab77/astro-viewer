import { describe, it } from '@jest/globals';
import assert from 'node:assert/strict';
import { mat4 } from 'gl-matrix';
import AstroSphere from '../../AstroSphere.js';
import { AstroViewer } from '../../AstroViewer.js';
import global from '../../Global.js';
import { MeshHiPS } from './MeshHiPS.js';
import { MeshHiPSDescriptor } from './MeshHiPSDescriptor.js';

const properties = `mesh_radius=1737400
mesh_reference_radius_m=1737400
hips_order_min=10
hips_order=11
tile_format=mhrhp
mhrhp_render_mode=runtime
mhrhp_runtime_roots=65975
mhrhp_frustum_bounds_version=1
mhrhp_frustum_bounds_status=diagnostic
mesh_min_radius_m=1737384
mesh_max_radius_m=1737425
mhrhp_owner_angular_radii_rad=10:0.000752906737286812,11:0.0008510961748966465`;

function subject() {
  const mesh = Object.create(MeshHiPS.prototype) as MeshHiPS;
  const internal = mesh as unknown as Record<string, unknown>;
  const frames: unknown[][] = [];
  const root = { order:10, ipix:65975 };
  Object.assign(internal, {
    _descriptor: new MeshHiPSDescriptor({baseUrl:'/direct/',maxCachedTiles:384},properties),
    _disposed: false,
    _currentOrder: 10,
    _hierarchy: { start() {}, roots: [root] },
    modelMatrix: mat4.create(),
    drawFrame: (...args: unknown[])=>frames.push(args),
  });
  const eye: [number,number,number] = [0.540,0.820,0.190];
  const scale=1.003/Math.hypot(...eye);
  const position=eye.map(v=>v*scale) as [number,number,number];
  const view=mat4.lookAt(mat4.create(),position,[0,0,0],[0,0,1]);
  const parked = { getCameraPosition:()=>position, getCameraMatrix:()=>view,
    getViewState:()=>({parked:true}), restoreViewState(){}, isFlyToActive:()=>false,
    cancelFlyTo(){}, cancelRadialAnimation(){} };
  let acquisitions=0;
  const sphere=Object.create(AstroSphere.prototype) as AstroSphere;
  Object.assign(sphere, {
    _activeDomain:'mesh',_activeBaseLayer:'meships',_activeMeshHiPS:mesh,_camera:parked,
    _webgl:{ drawingBufferWidth:900,drawingBufferHeight:600,clearColor(){},viewport(){},depthMask(){},clear(){},enable(){},disable(){},blendFunc(){} },
    _healpixGrid:{ visibleTilesManager:{ tileBuffer:{setTileAcquisitionEnabled(v:boolean){ assert.equal(v,false); acquisitions++; }},
      computeVisiblePixels(){ throw new Error('radial selection used in orbital frame'); } } },
    _perspectiveMatrixManager:{computePerspectiveMatrix(){throw new Error('radial projection used in orbital frame');}},
    domainCameraStates:{},
  });
  const api=Object.create(AstroViewer.prototype) as AstroViewer;
  Object.assign(api,{astroSphere:sphere});
  return {mesh,internal,frames,sphere,api,parked,view,acquisitions:()=>acquisitions};
}

describe('MeshHiPS orbital integration (opt-in)',()=>{
  it('uses the real orbital selector and matrices through AstroAPI, without mutating the parked camera',()=>{
    const t=subject(), before=Array.from(t.view), previousInside=global.insideSphere;
    global.insideSphere=false;
    try {
      assert.throws(()=>t.api.setMeshHiPSOrbitMode(true),/bounds metadata/);
      assert.equal(t.api.getMeshHiPSOrbitStats(),null);
      t.api.setMeshHiPSOrbitMode(true,true);
      t.api.setMeshHiPSOrbitDistance(4000);
      t.api.setMeshHiPSOrbitOrientation(45,55);
      t.sphere.draw({} as HTMLCanvasElement);
      const stats=t.api.getMeshHiPSOrbitStats()!;
      assert.equal(stats.selectedOrder,11); assert.equal(stats.requestedOrder,11);
      assert.equal(stats.boundsStatus,'diagnostic');
      assert.ok(stats.candidateCount!>0 && stats.candidateCount!<=4);
      assert.equal(t.frames.length,1);
      assert.equal(t.frames[0][4],true);
      assert.notDeepEqual(Array.from(t.frames[0][0] as Float32Array),before);
      assert.deepEqual(Array.from(t.view),before);
      assert.equal(t.acquisitions(),1);
      t.sphere.draw({} as HTMLCanvasElement);
      assert.equal(t.frames[0][0],t.frames[1][0]); // stable frame reuses coverage and matrices
      assert.equal(t.frames[0][2],t.frames[1][2]);
      assert.equal(t.sphere.getCurrentStatus(),null);
      t.api.setMeshHiPSOrbitDistance(12000);
      t.sphere.draw({} as HTMLCanvasElement);
      assert.equal(t.api.getMeshHiPSOrbitStats()?.selectedOrder,10);
      assert.notEqual(t.frames[1][0],t.frames[2][0]);
      t.api.setMeshHiPSOrbitMode(false);
      assert.equal(t.api.getMeshHiPSOrbitStats(),null);
      assert.equal(t.mesh.currentOrder,10);
      assert.deepEqual(Array.from(t.view),before);
    } finally { global.insideSphere=previousInside; }
  });
  it('refuses activation on Astronomy and Earth, and disables on a domain switch',()=>{
    const t=subject(), old=global.insideSphere; global.insideSphere=false;
    try {
      t.api.setMeshHiPSOrbitMode(true,true);
      // Exercise the real domain coordinator; only unrelated grid/background
      // infrastructure is mocked for this unit test.
      Object.assign(t.sphere,{
        clearGridLabelsForDomain(){},applyDomainBackground(){},updateHiPSTileAcquisition(){},
        emitCameraChanged(){},updateCentralPoint(){},
      });
      t.sphere.setActiveDomain('earth');
      assert.equal(t.mesh.orbitEnabled,false);
      assert.equal(t.api.getMeshHiPSOrbitStats(),null);
      assert.throws(()=>t.api.setMeshHiPSOrbitMode(true,true),/exterior MeshHiPS/);
      t.sphere.setActiveDomain('astronomy');
      assert.throws(()=>t.api.setMeshHiPSOrbitMode(true,true),/exterior MeshHiPS/);
      t.sphere.setActiveDomain('mesh');
      assert.equal(t.mesh.orbitEnabled,false);
      assert.equal(t.api.getMeshHiPSOrbitStats(),null);
    } finally {global.insideSphere=old;}
  });
  it('rejects invalid orientation and distance without modifying active orbital state',()=>{
    const t=subject(), old=global.insideSphere;global.insideSphere=false;
    try {
      t.api.setMeshHiPSOrbitMode(true,true);
      const before=t.api.getMeshHiPSOrbitStats();
      assert.throws(()=>t.api.setMeshHiPSOrbitOrientation(0,90),RangeError);
      assert.throws(()=>t.api.setMeshHiPSOrbitDistance(0),RangeError);
      assert.deepEqual(t.api.getMeshHiPSOrbitStats(),before);
    } finally {global.insideSphere=old;}
  });
});
