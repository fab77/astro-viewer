/*
 * AstroViewer
 * Copyright (C) Fabrizio Giordano
 * SPDX-License-Identifier: LicenseRef-AstroViewer-Dual-License
 */

type XYZ = [number, number, number];
export interface MeshHiPSPickGeometry {
  readonly positions: Float32Array;
  readonly indices: Uint32Array;
  /** Original body-centred, metre coordinates, before GPU normalization. */
  readonly sourceXYZ: Float64Array;
  readonly referenceRadius: number;
}
export interface MeshHiPSSurfaceHit {
  distance: number;
  physical: XYZ;
  vertices: [XYZ, XYZ, XYZ];
  weights: XYZ;
  triangle: number;
}

/** Single deliberate screen ray against the triangles submitted to WebGL.
 * Narrow phase adapted from 3dhips src/mhrhp/domains/geometry/multihit.mjs
 * castTriangleEvents (Möller–Trumbore). Unlike the scientific radial event
 * audit, this keeps only the closest clipped two-sided hit and its weights.
 * No fixed-origin acceleration or all-event merging is needed for one click.
 */
export default class MeshHiPSSurfacePicker {
  /** Mirror the vertex shader on the uploaded Float32 vertices. GPU length
   * and rounding may differ slightly; this is geometric, not pixel readback. */
  static displayVertex(x: number, y: number, z: number, factor: number): XYZ {
    if (factor === 1) return [x,y,z];
    const f = Math.fround;
    const r = f(Math.sqrt(f(f(f(x*x)+f(y*y))+f(z*z))));
    const scale = f(f(1+f(f(factor)*f(r-1)))/r);
    return [f(x*scale),f(y*scale),f(z*scale)];
  }

  static displayPoint(hit: MeshHiPSSurfaceHit, factor: number): XYZ {
    const [a,b,c] = hit.vertices.map(v=>this.displayVertex(v[0],v[1],v[2],factor));
    const [w,u,v] = hit.weights;
    return [w*a[0]+u*b[0]+v*c[0],w*a[1]+u*b[1]+v*c[1],w*a[2]+u*b[2]+v*c[2]];
  }

  static pick(mesh: MeshHiPSPickGeometry, eye: ArrayLike<number>, ray: ArrayLike<number>,
              factor: number, nearT: number, farT: number): MeshHiPSSurfaceHit | null {
    const {positions,indices,sourceXYZ,referenceRadius} = mesh;
    // Deform each vertex once per click, not once per triangle or render frame.
    const points = factor === 1 ? positions : new Float32Array(positions.length);
    const min = [Infinity,Infinity,Infinity], max = [-Infinity,-Infinity,-Infinity];
    for (let i=0;i<positions.length;i+=3) {
      if (factor !== 1) points.set(this.displayVertex(positions[i],positions[i+1],positions[i+2],factor),i);
      for (let k=0;k<3;k++) { min[k]=Math.min(min[k],points[i+k]); max[k]=Math.max(max[k],points[i+k]); }
    }
    // Conservative slab rejection of the entire mesh before the narrow phase.
    let lo=nearT, hi=farT;
    for (let k=0;k<3;k++) {
      const a=min[k]-1e-12-eye[k], b=max[k]+1e-12-eye[k], d=ray[k];
      if (d===0) { if (a>0 || b<0) return null; continue; }
      lo=Math.max(lo,Math.min(a/d,b/d)); hi=Math.min(hi,Math.max(a/d,b/d));
      if (lo>hi) return null;
    }
    let best=farT, face=-1, bu=0, bv=0;
    const dx=ray[0],dy=ray[1],dz=ray[2];
    for (let i=0;i<indices.length;i+=3) {
      const a=3*indices[i],b=3*indices[i+1],c=3*indices[i+2];
      const ex=points[b]-points[a],ey=points[b+1]-points[a+1],ez=points[b+2]-points[a+2];
      const fx=points[c]-points[a],fy=points[c+1]-points[a+1],fz=points[c+2]-points[a+2];
      const hx=dy*fz-dz*fy,hy=dz*fx-dx*fz,hz=dx*fy-dy*fx;
      const det=ex*hx+ey*hy+ez*hz;
      // Relative tolerance: coordinates are normalized, fine triangles can
      // have determinants far below the metre-space audit's absolute epsilon.
      if (Math.abs(det)<=64*Number.EPSILON*Math.hypot(ex,ey,ez)*Math.hypot(fx,fy,fz)) continue;
      const sx=eye[0]-points[a],sy=eye[1]-points[a+1],sz=eye[2]-points[a+2];
      const u=(sx*hx+sy*hy+sz*hz)/det;
      if (u < -1e-10 || u > 1+1e-10) continue;
      const qx=sy*ez-sz*ey,qy=sz*ex-sx*ez,qz=sx*ey-sy*ex;
      const v=(dx*qx+dy*qy+dz*qz)/det;
      if (v < -1e-10 || u+v > 1+1e-10) continue;
      const t=(fx*qx+fy*qy+fz*qz)/det;
      if (!(t>=nearT && t<=best)) continue;
      best=t; face=i; bu=u; bv=v;
    }
    if (face<0) return null;
    const ids=[indices[face],indices[face+1],indices[face+2]];
    const weights: XYZ=[1-bu-bv,bu,bv];
    const vertices=ids.map(id=>[positions[3*id],positions[3*id+1],positions[3*id+2]] as XYZ) as [XYZ,XYZ,XYZ];
    const physical=[0,1,2].map(k=>ids.reduce((sum,id,j)=>sum+weights[j]*sourceXYZ[3*id+k]/referenceRadius,0)) as XYZ;
    return {distance:best,physical,vertices,weights,triangle:face/3};
  }
}
