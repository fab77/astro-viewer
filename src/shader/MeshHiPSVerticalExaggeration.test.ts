import {describe,it} from '@jest/globals';
import assert from 'node:assert/strict';
import {MeshHiPSShaderProgram} from './MeshHiPSShaderProgram.js';
import type {MeshHiPSShaderProgramOptions} from './MeshHiPSShaderProgram.js';

function subject(options: MeshHiPSShaderProgramOptions = {}) {
  const sources: string[] = [], factors: number[] = [];
  const gl = {
    VERTEX_SHADER: 1, FRAGMENT_SHADER: 2, LINK_STATUS: 3, COMPILE_STATUS: 4,
    createProgram:()=>({}), createShader:()=>({}), shaderSource:(_s:unknown,source:string)=>sources.push(source),
    compileShader(){}, getShaderParameter:()=>true, attachShader(){},linkProgram(){},deleteShader(){},
    getProgramParameter:()=>true,useProgram(){},getUniformLocation:(_p:unknown,name:string)=>name,
    getAttribLocation:()=>0,uniformMatrix4fv(){},uniform4fv(){},uniform1i(){},
    uniform1f:(name:string,value:number)=>{assert.equal(name,'uVerticalExaggeration');factors.push(value)},
  } as unknown as WebGL2RenderingContext;
  const shader=new MeshHiPSShaderProgram(gl,options), m=new Float32Array(16);
  return {shader,sources,factors,draw:()=>shader.enableShaders(m,m,m,[1,1,1,1])};
}

describe('MeshHiPS display-only radial exaggeration shader opt-in',()=>{
  it('does not add a uniform or a deformation to the satellite shader variant',()=>{
    const t=subject({twoSidedLighting:true,markerLighting:true});
    t.draw();
    assert.ok(!t.sources.join('\n').includes('uVerticalExaggeration'));
    assert.ok(t.sources[1].includes('abs(dot(normal, lightDir))'));
    assert.deepEqual(t.factors,[]);
    assert.throws(()=>t.shader.setVerticalExaggeration(2),RangeError);
  });
  it('uses the same shader for 1x and the exaggerated render, changing only the factor uniform',()=>{
    const t=subject({radialExaggeration:true});
    t.draw(); t.shader.setVerticalExaggeration(50); t.draw();
    t.shader.setVerticalExaggeration(1); t.draw();
    assert.equal(t.sources.length,2);
    assert.deepEqual(t.factors,[1,50,1]);
    assert.ok(t.sources[0].includes('if (uVerticalExaggeration != 1.0)'));
    assert.ok(t.sources[0].includes('radialNormal / uVerticalExaggeration'));
    assert.throws(()=>t.shader.setVerticalExaggeration(0),RangeError);
  });
});
