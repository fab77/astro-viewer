import { describe, it } from "@jest/globals";
import assert from "node:assert/strict";
import { mat4, type ReadonlyMat4 } from "gl-matrix";
import { Healpix, Pointing, Vec3 } from "astrospatial-core/healpix";
import SphericalFrustumFoV, { type RadialShell } from "./SphericalFrustumFoV.js";

type XYZ = [number, number, number];
const selector = new SphericalFrustumFoV();
const shell = { minRadius: 0.998, maxRadius: 1.002 };
const unit = (v: XYZ): XYZ => {
  const length = Math.hypot(...v);
  return [v[0] / length, v[1] / length, v[2] / length];
};
const cross = (a: XYZ, b: XYZ): XYZ => [a[1]*b[2]-a[2]*b[1], a[2]*b[0]-a[0]*b[2], a[0]*b[1]-a[1]*b[0]];

function pose(target: XYZ, tilt: number, aspect = 1.3, distance = 0.018) {
  const t = unit(target);
  const e = unit(cross(Math.abs(t[2]) > 0.9 ? [0,1,0] : [0,0,1], t));
  const b = cross(t, e);
  const a = tilt * Math.PI / 180;
  const eye: XYZ = [0, 1, 2].map(i => t[i] + distance * (Math.cos(a)*t[i] + Math.sin(a)*e[i])) as XYZ;
  return { t, e, b, view: mat4.lookAt(mat4.create(), eye, t, b),
    projection: mat4.perspective(mat4.create(), 34*Math.PI/180, aspect, 0.0002, 0.08) };
}

// Independent point-in-clip oracle, not the plane/cap formula under test.
function inside(view: ReadonlyMat4, projection: ReadonlyMat4, p: XYZ): boolean {
  const transform = (m: ReadonlyMat4, v: number[]) => [0,1,2,3].map(i =>
    m[i]*v[0] + m[i+4]*v[1] + m[i+8]*v[2] + m[i+12]*v[3]);
  const [x,y,z,w] = transform(projection, transform(view, [...p,1]));
  return Math.max(Math.abs(x),Math.abs(y),Math.abs(z)) <= w;
}

function verifyCoverage(p: ReturnType<typeof pose>, bounds: RadialShell, order: number, budget: number): number {
  const result = selector.compute(p.view, p.projection, bounds, order, budget);
  const ids = new Set(result.pixels);
  const hp = new Healpix(2 ** result.order);
  assert.ok(ids.size <= budget);
  let hits = 0;
  // Sample directions at both shell limits AND three interior radii.
  for (let i=-65; i<=65; i++) for (let j=-65; j<=65; j++) {
    const u = unit([0,1,2].map(k => p.t[k]+p.e[k]*i*0.00065+p.b[k]*j*0.00065) as XYZ);
    for (let k=0; k<=4; k++) {
      const r = bounds.minRadius+(bounds.maxRadius-bounds.minRadius)*k/4;
      if (!inside(p.view,p.projection,u.map(x=>x*r) as XYZ)) continue;
      hits++;
      const id = hp.ang2pix(new Pointing(new Vec3(...u)));
      assert.ok(ids.has(id), `omitted visible sample: order ${result.order} pixel ${id}`);
    }
  }
  assert.ok(hits > 0, "coverage fixture must contain visible points");
  return hits;
}

describe("SphericalFrustumFoV (isolated conservative coverage)", () => {
  it("covers radial and oblique views, near the poles and at grazing angles", () => {
    let hits = 0;
    for (const [target, tilt, aspect] of [
      [[1,0,0],0,1.3], [[1,0,0],55,1.3], [[1,0,0],78,1.3],
      [[0,0,1],65,0.65], [[0,0,-1],78,2.4], [[0,-1,0],45,1.3]
    ] as [XYZ,number,number][]) {
      hits += verifyCoverage(pose(target,tilt,aspect),shell,9,4096);
    }
    assert.ok(hits > 10000);
  });

  it("supports a zero-width nominal sphere, with the same algorithm", () => {
    const p = pose([1,0,0],55);
    const nominal = { minRadius: 1, maxRadius: 1 };
    verifyCoverage(p,nominal,9,4096);
    const a = selector.compute(p.view,p.projection,nominal,9,4096);
    const b = selector.compute(p.view,p.projection,shell,9,4096);
    assert.equal(a.order,9); assert.equal(b.order,9);
    const ids = new Set(b.pixels);
    assert.ok(a.pixels.every(id => ids.has(id)));
    assert.ok(b.pixels.length > a.pixels.length);
  });

  it("uses near and far clip planes, and returns an empty result if disjoint", () => {
    const view = mat4.lookAt(mat4.create(),[3,0,0],[0,0,0],[0,0,1]);
    for (const [near, far] of [[0.1,1],[5,6]]) {
      const projection = mat4.perspective(mat4.create(),0.7,1,near,far);
      const result = selector.compute(view,projection,shell,13,384);
      assert.deepEqual(result.pixels,[]);
      assert.equal(result.budgetLimited,false);
    }
  });

  it("covers the entire shell in an enclosing orthographic frustum", () => {
    const view = mat4.lookAt(mat4.create(),[0,0,3],[0,0,0],[0,1,0]);
    const projection = mat4.ortho(mat4.create(),-2,2,-2,2,0.1,6);
    const result = selector.compute(view,projection,shell,3,768);
    assert.equal(result.order,3);
    assert.deepEqual(result.pixels,Array.from({length:768},(_,i)=>i));
  });

  it("bounds global high-order requests before materializing finer pixels", () => {
    const view = mat4.lookAt(mat4.create(),[0,0,3],[0,0,0],[0,1,0]);
    const projection = mat4.ortho(mat4.create(),-2,2,-2,2,0.1,6);
    const result = selector.compute(view,projection,shell,13,384);
    assert.equal(result.order,2);
    assert.equal(result.pixels.length,192);
    assert.equal(result.queryCount,1);
    assert.equal(result.budgetLimited,true);
    const roots = selector.compute(view,projection,shell,13,12);
    assert.equal(roots.order,0);
    assert.equal(roots.pixels.length,12);
  });

  it("preserves every fine candidate's ancestor when the budget is reduced", () => {
    const p = pose([1,0,0],78);
    const fine = selector.compute(p.view,p.projection,shell,10,16384);
    const coarse = selector.compute(p.view,p.projection,shell,10,96);
    assert.equal(fine.order,10);
    assert.ok(coarse.budgetLimited && coarse.order < fine.order);
    const ids = new Set(coarse.pixels);
    const divisor = 4**(fine.order-coarse.order);
    assert.ok(fine.pixels.every(id=>ids.has(Math.floor(id/divisor))));
    verifyCoverage(p,shell,13,96);
  });

  it("allows inside-sphere views without assuming opaque sphere occlusion", () => {
    const view = mat4.lookAt(mat4.create(),[0,0,0],[1,0,0],[0,0,1]);
    const projection = mat4.perspective(mat4.create(),0.8,1.4,0.1,3);
    const result = selector.compute(view,projection,shell,5,4096);
    const hp = new Healpix(2**result.order);
    const ids = new Set(result.pixels);
    let hits = 0;
    for (let i=0;i<hp.getNPix();i++) {
      const v = hp.pix2vec(i);
      if (inside(view,projection,[v.x,v.y,v.z])) { assert.ok(ids.has(i)); hits++; }
    }
    assert.ok(hits>0 && ids.size<hp.getNPix());
  });

  it("handles an infinite far plane without treating it as an invalid normal", () => {
    const view = mat4.lookAt(mat4.create(),[3,0,0],[0,0,0],[0,0,1]);
    const projection = mat4.perspective(mat4.create(),0.6,1,0.1,Infinity);
    const result = selector.compute(view,projection,shell,5,4096);
    const hp = new Healpix(2**result.order);
    assert.ok(result.pixels.includes(hp.ang2pix(new Pointing(new Vec3(1,0,0)))));
  });

  it("is deterministic, leaves matrices unchanged and does not retain prior coverage", () => {
    const p = pose([1,0,0],55);
    const v = Array.from(p.view), q = Array.from(p.projection);
    const a = selector.compute(p.view,p.projection,shell,9,4096);
    const other = pose([0,0,-1],78);
    selector.compute(other.view,other.projection,shell,9,4096);
    assert.deepEqual(selector.compute(p.view,p.projection,shell,9,4096),a);
    assert.deepEqual(Array.from(p.view),v); assert.deepEqual(Array.from(p.projection),q);
  });

  it("is invariant under a common change of length units", () => {
    const p = pose([1,0,0],55);
    const scaledView = mat4.clone(p.view);
    for (const i of [12,13,14]) scaledView[i] *= 1024;
    const scaledProjection = mat4.clone(p.projection);
    // For perspective matrices, scale the depth translation with scene units.
    scaledProjection[14] *= 1024;
    const a = selector.compute(p.view,p.projection,shell,9,4096);
    const b = selector.compute(scaledView,scaledProjection,
      {minRadius:shell.minRadius*1024,maxRadius:shell.maxRadius*1024},9,4096);
    assert.deepEqual(a,b);
  });

  it("covers a small, close-up shell at order 13 within a bounded query", () => {
    const view = mat4.lookAt(mat4.create(),[1.0004,0.0003,0],[1,0,0],[0,0,1]);
    const projection = mat4.perspective(mat4.create(),0.6,1.3,0.00001,0.002);
    const bounds = {minRadius:0.99999,maxRadius:1.00001};
    const result = selector.compute(view,projection,bounds,13,4096);
    assert.equal(result.order,13);
    assert.ok(result.pixels.length > 0);
    const ids = new Set(result.pixels), hp = new Healpix(2**result.order);
    let hits = 0;
    for (let i=-40;i<=40;i++) for (let j=-40;j<=40;j++) {
      const u = unit([1,i*0.000012,j*0.000012]);
      for (const r of [bounds.minRadius,1,bounds.maxRadius]) {
        if (!inside(view,projection,u.map(x=>x*r) as XYZ)) continue;
        hits++;
        assert.ok(ids.has(hp.ang2pix(new Pointing(new Vec3(...u)))));
      }
    }
    assert.ok(hits>100);
  });

  it("rejects invalid bounds, budget, order and clip transforms", () => {
    const p = pose([1,0,0],0);
    for (const bad of [{minRadius:0,maxRadius:1},{minRadius:2,maxRadius:1},{minRadius:1,maxRadius:Infinity}]) {
      assert.throws(()=>selector.compute(p.view,p.projection,bad,9,384),RangeError);
    }
    for (const order of [-1,1.5,14]) assert.throws(()=>selector.compute(p.view,p.projection,shell,order,384),RangeError);
    for (const budget of [0,11,12.5,Infinity]) assert.throws(()=>selector.compute(p.view,p.projection,shell,9,budget),RangeError);
    const zero = mat4.create(); zero.fill(0);
    assert.throws(()=>selector.compute(p.view,zero,shell,9,384),RangeError);
  });

  it("retains the actual F15 DIRECT off-owner FEATURE at O11", () => {
    // SHA-verified F15 DIRECT fixture: FEATURE vertex 17, owner 263901.
    // A close-up of this vertex omitted that owner in the nominal query.
    const R = 1737400;
    const point: XYZ = [0.5394999530097184, 0.820123929251525, 0.19067580356468358];
    const eye = point.map(x => x * (1 + 0.0005 / Math.hypot(...point))) as XYZ;
    const view = mat4.lookAt(mat4.create(),eye,point,[0,0,1]);
    const projection = mat4.ortho(mat4.create(),-0.000002,0.000002,-0.000002,0.000002,0.0001,0.001);
    const bounds = { minRadius:1737384/R, maxRadius:1737425/R };
    assert.ok(inside(view,projection,point));
    const nominal = selector.compute(view,projection,bounds,11,4096);
    assert.equal(nominal.order,11);
    assert.ok(!nominal.pixels.includes(263901));
    // The dataset starts at O10. Orders 0..9 have no rendered owners.
    // O11 cone is larger than O10 due to the inherited FEATURE.
    const ownerCaps = [...new Array<number>(10).fill(0),0.000752906737286812,0.0008510961748966465];
    const padded = selector.compute(view,projection,bounds,11,4096,ownerCaps);
    assert.equal(padded.order,11);
    assert.ok(padded.pixels.includes(263901));
    assert.ok(nominal.pixels.every(id=>padded.pixels.includes(id)));
    const limited = selector.compute(view,projection,bounds,11,12,ownerCaps);
    assert.ok(limited.budgetLimited && limited.pixels.length<=12);
    const divisor = 4**(11-limited.order);
    const parents = new Set(limited.pixels);
    assert.ok(padded.pixels.every(id=>parents.has(Math.floor(id/divisor))));
  });

  it("preserves coarse owner bounds and descendant coverage under a budget", () => {
    const p = pose([1,0,0],78);
    const caps = Array.from({length:11},(_,o)=>0.03/2**o);
    caps[10]=0.003; // deliberately nonmonotone input
    const full = selector.compute(p.view,p.projection,shell,10,16384,caps);
    assert.equal(full.order,10);
    const limited=selector.compute(p.view,p.projection,shell,10,96,caps);
    assert.ok(limited.budgetLimited && limited.pixels.length<=96);
    const ids=new Set(limited.pixels), divisor=4**(10-limited.order);
    assert.ok(full.pixels.every(id=>ids.has(Math.floor(id/divisor))));
    const atCoarse=selector.compute(p.view,p.projection,shell,limited.order,16384,caps.slice(0,limited.order+1));
    assert.equal(atCoarse.order,limited.order);
    assert.ok(atCoarse.pixels.every(id=>ids.has(id)));
  });

  it("validates angular envelopes and keeps omitted or zero bounds identical", () => {
    const p=pose([1,0,0],55);
    const nominal=selector.compute(p.view,p.projection,shell,9,384);
    assert.deepEqual(selector.compute(p.view,p.projection,shell,9,384,new Array(10).fill(0)),nominal);
    for (const bad of [[],new Array(10).fill(-1),new Array(10).fill(NaN),new Array(10).fill(Math.PI+1)]) {
      assert.throws(()=>selector.compute(p.view,p.projection,shell,9,384,bad),RangeError);
    }
    const all=selector.compute(p.view,p.projection,shell,3,768,new Array(4).fill(Math.PI));
    assert.equal(all.order,3); assert.equal(all.pixels.length,768);
  });

});

describe("SphericalFrustumFoV regional forest", () => {
  it("retains regional O11 DIRECT owners with a full-depth frustum", () => {
    const hp = new Healpix(2 ** 10), v = hp.pix2vec(65975);
    const p = pose([v.x,v.y,v.z],55,1.4,0.0023);
    const projection = mat4.perspective(mat4.create(),34*Math.PI/180,1.4,0.0001,Infinity);
    const bounds = { minRadius:1737384/1737400, maxRadius:1737425/1737400 };
    const padding = [...new Array<number>(10).fill(0),0.000752906737286812,0.0008510961748966465];
    const selected = selector.computeRegional(p.view,projection,bounds,11,384,padding,[{order:10,ipix:65975}]);
    assert.equal(selected.order,11);
    assert.ok(selected.pixels.includes(263901));
    assert.ok(selected.pixels.every(id=>Math.floor(id/4)===65975));
    assert.equal(selected.budgetLimited,false);
  });
  it("retains the off-owner DIRECT feature when the scope is regional", () => {
    const point: XYZ = [0.5394999530097184,0.820123929251525,0.19067580356468358];
    const eye = point.map(x=>x*(1+0.0005/Math.hypot(...point))) as XYZ;
    const view = mat4.lookAt(mat4.create(),eye,point,[0,0,1]);
    const projection = mat4.ortho(mat4.create(),-0.000002,0.000002,-0.000002,0.000002,0.0001,0.001);
    const padding = [...new Array<number>(10).fill(0),0.000752906737286812,0.0008510961748966465];
    const result = selector.computeRegional(view,projection,{minRadius:1737384/1737400,maxRadius:1737425/1737400},11,384,padding,[{order:10,ipix:65975}]);
    assert.equal(result.order,11);
    assert.ok(result.pixels.includes(263901));
    assert.ok(result.pixels.every(id=>Math.floor(id/4)===65975));
  });
  it("limits a multi-root forest without truncating descendants", () => {
    const view = mat4.lookAt(mat4.create(),[0,0,3],[0,0,0],[0,1,0]);
    const projection = mat4.ortho(mat4.create(),-2,2,-2,2,0.1,6);
    const roots = [{order:10,ipix:65975},{order:10,ipix:65981}];
    const result = selector.computeRegional(view,projection,shell,13,12,new Array(14).fill(0),roots);
    assert.ok(result.order>=10 && result.order<=11);
    assert.equal(result.budgetLimited,true);
    const n = 4**(result.order-10);
    assert.deepEqual(result.pixels,roots.flatMap(root=>Array.from({length:n},(_,i)=>root.ipix*n+i)));
    assert.throws(()=>selector.computeRegional(view,projection,shell,13,12,new Array(14).fill(0),[roots[0],roots[0]]),RangeError);
  });
});
