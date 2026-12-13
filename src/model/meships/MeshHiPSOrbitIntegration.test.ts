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
  it('exposes an explicit planetocentric pivot, stable through orbit, zoom and LOD selection',()=>{
    const t=subject(), old=global.insideSphere; global.insideSphere=false;
    try {
      assert.equal(t.api.getMeshHiPSOrbitTarget(),null);
      t.api.setMeshHiPSOrbitMode(true,true);
      assert.equal(t.api.getMeshHiPSOrbitTarget()?.provenance,'reference-sphere');
      t.api.setMeshHiPSOrbitTarget(56.689453125,10.99686056558896,12);
      const target=t.api.getMeshHiPSOrbitTarget()!;
      assert.ok(Math.abs(target.longitude-56.689453125)<1e-10);
      assert.ok(Math.abs(target.latitude-10.99686056558896)<1e-10);
      assert.ok(Math.abs(target.altitudeMeters-12)<1e-6);
      assert.ok(Math.abs(Math.hypot(...target.worldXYZMeters)-1737412)<1e-6);
      assert.equal(target.provenance,'explicit-coordinates');
      t.api.setMeshHiPSOrbitOrientation(45,55);
      t.api.setMeshHiPSOrbitDistance(4000);
      t.sphere.draw({} as HTMLCanvasElement);
      assert.equal(t.api.getMeshHiPSOrbitStats()?.selectedOrder,11);
      t.mesh.zoomOrbitByWheel(100);
      t.mesh.orbitByPixels(10,-10,900,600,false);
      assert.deepEqual(t.api.getMeshHiPSOrbitTarget(),target);
      assert.ok(t.api.getMeshHiPSOrbitStats()!.distanceMeters>4000);
      assert.ok(Math.abs(t.api.getMeshHiPSOrbitStats()!.inclinationDeg-52)<1e-10);
      assert.throws(()=>t.api.setMeshHiPSOrbitTarget(0,91,0),RangeError);
      assert.throws(()=>t.api.setMeshHiPSOrbitTarget(0,0,-1737400),RangeError);
      assert.deepEqual(t.api.getMeshHiPSOrbitTarget(),target);
      t.api.setMeshHiPSOrbitMode(false);
      assert.equal(t.api.getMeshHiPSOrbitTarget(),null);
    } finally {global.insideSphere=old;}
  });
  it('reuses screen-plane pan but rebases the pivot onto its original radial surface',()=>{
    const t=subject(), old=global.insideSphere; global.insideSphere=false;
    try {
      t.api.setMeshHiPSOrbitMode(true,true);
      t.api.setMeshHiPSOrbitTarget(56,11,-30);
      t.api.setMeshHiPSOrbitDistance(4000);
      t.api.setMeshHiPSOrbitOrientation(45,55);
      const oldTarget=t.api.getMeshHiPSOrbitTarget()!;
      t.mesh.orbitByPixels(40,-30,900,600,true);
      const next=t.api.getMeshHiPSOrbitTarget()!;
      assert.notDeepEqual(next.worldXYZMeters,oldTarget.worldXYZMeters);
      assert.equal(next.provenance,'pan-projected');
      assert.ok(Math.abs(next.altitudeMeters+30)<1e-6);
      assert.ok(Math.abs(t.api.getMeshHiPSOrbitStats()!.distanceMeters-4000)<1e-6);
      t.mesh.orbitByPixels(0,10000,900,600,false);
      assert.equal(t.api.getMeshHiPSOrbitStats()!.inclinationDeg,80);
      t.mesh.zoomOrbitByWheel(-1e9);
      assert.ok(t.api.getMeshHiPSOrbitStats()!.distanceMeters>=1.7374);
    } finally {global.insideSphere=old;}
  });
  it('picks the nominal sphere with the actual orbital matrices and leaves a missed pivot untouched',()=>{
    const t=subject(), old=global.insideSphere; global.insideSphere=false;
    try {
      const gl={drawingBufferWidth:900,drawingBufferHeight:600,canvas:{getBoundingClientRect:()=>({width:450,height:300})}};
      Object.assign(t.internal,{_webgl:gl,_healpixGrid:{radius:1,center:[0,0,0]}});
      t.api.setMeshHiPSOrbitMode(true,true);
      t.api.setMeshHiPSOrbitOrientation(45,55);
      t.api.setMeshHiPSOrbitDistance(4000);
      t.api.setMeshHiPSOrbitTargetSelection(true);
      assert.equal(t.mesh.pickOrbitTarget(225,150),false); // no rendered frame yet
      t.mesh.drawOrbit(900,600);
      assert.equal(t.mesh.pickOrbitTarget(240,150),true);
      const target=t.api.getMeshHiPSOrbitTarget()!;
      assert.equal(target.provenance,'reference-sphere');
      assert.ok(Math.abs(target.altitudeMeters)<1e-6);
      assert.equal(t.api.getMeshHiPSOrbitStats()?.selectingTarget,false);
      t.api.setMeshHiPSOrbitDistance(17374000);
      t.api.setMeshHiPSOrbitOrientation(0,0);
      t.mesh.drawOrbit(900,600);
      t.api.setMeshHiPSOrbitTargetSelection(true);
      assert.equal(t.mesh.pickOrbitTarget(0,0),false);
      assert.equal(t.api.getMeshHiPSOrbitStats()?.selectingTarget,true);
      assert.deepEqual(t.api.getMeshHiPSOrbitTarget(),target);
    } finally {global.insideSphere=old;}
  });
  it('routes actual registered pointer, wheel and keyboard handlers only to the orbit, cancelling capture on exit',()=>{
    const t=subject(), old=global.insideSphere; global.insideSphere=false;
    const originalDocument=Object.getOwnPropertyDescriptor(globalThis,'document');
    const handlers=new Map<string,(event:any)=>void>();
    const captured=new Set<number>();
    let tabindex=false, focused=false;
    const canvas:any={width:900,height:600,getBoundingClientRect:()=>({left:10,top:20,width:450,height:300}),
      addEventListener:(name:string,fn:(event:any)=>void)=>handlers.set(name,fn),
      setPointerCapture:(id:number)=>captured.add(id),hasPointerCapture:(id:number)=>captured.has(id),releasePointerCapture:(id:number)=>captured.delete(id),
      hasAttribute:()=>tabindex,removeAttribute:()=>{tabindex=false;},set tabIndex(_v:number){tabindex=true;},focus:()=>{focused=true;},matches:()=>true};
    const body={};
    Object.defineProperty(globalThis,'document',{configurable:true,value:{body,addEventListener:(name:string,fn:(event:any)=>void)=>handlers.set(name,fn)}});
    Object.assign(t.sphere,{canvas});
    try {
      (t.sphere as any).addEventListeners(canvas);
      t.api.setMeshHiPSOrbitMode(true,true);
      t.api.setMeshHiPSOrbitDistance(4000);
      t.api.setMeshHiPSOrbitOrientation(45,55);
      const before=t.api.getMeshHiPSOrbitTarget();
      let prevented=0;
      const evt=(extra:object={})=>({pointerId:1,button:0,clientX:100,clientY:100,shiftKey:false,preventDefault(){prevented++;},...extra});
      canvas.onpointerdown(evt());
      assert.equal(focused,true); assert.equal(captured.has(1),true);
      canvas.onpointermove(evt({clientX:145,clientY:115}));
      canvas.onpointerup(evt({clientX:145,clientY:115}));
      assert.equal(captured.size,0);
      assert.deepEqual(t.api.getMeshHiPSOrbitTarget(),before);
      assert.ok(Math.abs(t.api.getMeshHiPSOrbitStats()!.azimuthDeg-27)<1e-10);
      handlers.get('wheel')!(evt({deltaY:-100,deltaMode:0}));
      assert.ok(t.api.getMeshHiPSOrbitStats()!.distanceMeters<4000);
      const stats=t.api.getMeshHiPSOrbitStats();
      handlers.get('keydown')!(evt({key:'ArrowUp',target:{}}));
      assert.deepEqual(t.api.getMeshHiPSOrbitStats(),stats); // text fields are not intercepted
      handlers.get('keydown')!(evt({key:'ArrowUp',target:canvas}));
      assert.ok(t.api.getMeshHiPSOrbitStats()!.inclinationDeg<stats!.inclinationDeg);
      canvas.onpointerdown(evt());
      handlers.get('pointercancel')!(evt());
      assert.equal(captured.size,0);
      canvas.onpointerdown(evt());
      Object.assign(t.sphere,{clearGridLabelsForDomain(){},applyDomainBackground(){},updateHiPSTileAcquisition(){},emitCameraChanged(){},updateCentralPoint(){}});
      t.sphere.setActiveDomain('earth');
      assert.equal(captured.size,0); assert.equal(tabindex,false);
      canvas.onpointerup(evt()); // late release must not enter radial picking
      assert.equal(t.api.getMeshHiPSOrbitTarget(),null);
      assert.deepEqual(Array.from(t.view),Array.from(t.parked.getCameraMatrix()));
      assert.ok(prevented>=6);
    } finally {
      global.insideSphere=old;
      if(originalDocument) Object.defineProperty(globalThis,'document',originalDocument);
      else delete (globalThis as any).document;
    }
  });

});
