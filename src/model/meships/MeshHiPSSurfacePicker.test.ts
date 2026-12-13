import { describe, it } from '@jest/globals';
import assert from 'node:assert/strict';
import MeshHiPSSurfacePicker from './MeshHiPSSurfacePicker.js';

const referenceRadius = 1737400;
function geometry(vertices: number[], indices: number[]) {
  return { positions: new Float32Array(vertices), indices: new Uint32Array(indices),
    sourceXYZ: Float64Array.from(vertices,v=>v*referenceRadius), referenceRadius };
}
const close=(a: number,b: number,tol=1e-10)=>assert.ok(Math.abs(a-b)<tol,`${a} != ${b}`);

describe('MeshHiPS real surface picker',()=>{
  it('selects the nearest two-sided multi-hit triangle and respects clipping',()=>{
    const mesh=geometry([-.01,-.01,1,.01,-.01,1,0,.01,1, -.01,-.01,1.001,0,.01,1.001,.01,-.01,1.001],[0,1,2,3,4,5]);
    const near=MeshHiPSSurfacePicker.pick(mesh,[0,0,1.01],[0,0,-1],1,0,1)!;
    assert.equal(near.triangle,1);close(near.physical[2],1.001);
    const clipped=MeshHiPSSurfacePicker.pick(mesh,[0,0,1.01],[0,0,-1],1,.0095,1)!;
    assert.equal(clipped.triangle,0);close(clipped.physical[2],1);
    assert.equal(MeshHiPSSurfacePicker.pick(mesh,[0,0,1.01],[0,0,-1],1,0,.005),null);
  });
  it('does not fill an opening or accept triangles behind the camera',()=>{
    const mesh=geometry([.01,.01,1,.02,.01,1,.01,.02,1],[0,1,2]);
    assert.equal(MeshHiPSSurfacePicker.pick(mesh,[0,0,1.01],[0,0,-1],1,0,1),null);
    assert.equal(MeshHiPSSurfacePicker.pick(mesh,[.012,.012,1.01],[0,0,1],1,0,1),null);
  });
  it('recovers original coordinates from display triangle weights at 50x',()=>{
    const mesh=geometry([1.000012,0,0,1.000023,.001,0,.999986,0,.001],[0,1,2]);
    const vertices=[0,1,2].map(i=>MeshHiPSSurfacePicker.displayVertex(mesh.positions[3*i],mesh.positions[3*i+1],mesh.positions[3*i+2],50));
    const weights=[.2,.3,.5];
    const point=[0,1,2].map(k=>vertices.reduce((a,v,i)=>a+v[k]*weights[i],0));
    const hit=MeshHiPSSurfacePicker.pick(mesh,[point[0]+.01,point[1],point[2]],[-1,0,0],50,0,1)!;
    for(let k=0;k<3;k++) {
      close(hit.weights[k],weights[k]);
      close(hit.physical[k],weights.reduce((sum,w,j)=>sum+w*mesh.sourceXYZ[j*3+k]/referenceRadius,0));
      close(MeshHiPSSurfacePicker.displayPoint(hit,50)[k],point[k]);
      close(MeshHiPSSurfacePicker.displayPoint(hit,1)[k],weights.reduce((sum,w,j)=>sum+w*mesh.positions[j*3+k],0));
    }
  });
  it('accepts fine normalized triangles without an absolute metre-space determinant threshold',()=>{
    const mesh=geometry([0,0,1,1e-7,0,1,0,1e-7,1],[0,1,2]);
    const hit=MeshHiPSSurfacePicker.pick(mesh,[2e-8,2e-8,1.00001],[0,0,-1],1,0,1);
    assert.ok(hit);close(hit.physical[2],1);
  });
});
