/*
 * AstroViewer
 * Copyright (C) Fabrizio Giordano
 * SPDX-License-Identifier: LicenseRef-AstroViewer-Dual-License
 */

type MeshHiPSLocations = {
  pMatrix: WebGLUniformLocation | null
  mMatrix: WebGLUniformLocation | null
  vMatrix: WebGLUniformLocation | null
  color: WebGLUniformLocation | null
  normalMode: WebGLUniformLocation | null
  vertexPositionAttribute: number
  vertexNormalAttribute: number
}

export interface MeshHiPSShaderProgramOptions {
  readonly twoSidedLighting?: boolean
  readonly markerLighting?: boolean
  /** Opt-in only for body-centred, normalized MeshHiPS terrain. */
  readonly radialExaggeration?: boolean
}

export class MeshHiPSShaderProgram {
  readonly locations: MeshHiPSLocations
  private _shaderProgram?: WebGLProgram
  private _radialNormals = false
  private _geometricNormals = false
  private _verticalExaggeration = 1

  setVerticalExaggeration(factor: number): void {
    if (!Number.isFinite(factor) || factor < 1 || (factor !== 1 && !this._options.radialExaggeration)) {
      throw new RangeError("Invalid or unsupported radial exaggeration");
    }
    this._verticalExaggeration = factor;
  }

  setRadialNormals(enabled: boolean): void {
    this._radialNormals = enabled
    if (enabled) this._geometricNormals = false
  }

  setGeometricNormals(enabled: boolean): void {
    this._geometricNormals = enabled
    if (enabled) this._radialNormals = false
  }

  constructor(
    private _webgl: WebGL2RenderingContext,
    private _options: MeshHiPSShaderProgramOptions = {},
  ) {
    this.locations = {
      pMatrix: null,
      mMatrix: null,
      vMatrix: null,
      color: null,
      normalMode: null,
      vertexPositionAttribute: -1,
      vertexNormalAttribute: -1,
    }
  }

  get shaderProgram(): WebGLProgram {
    const gl = this._webgl
    if (!this._shaderProgram) {
      const program = gl.createProgram()
      if (!program) throw new Error('Could not create MeshHiPS shader program')
      this._shaderProgram = program
      this.initShaders()
    }
    gl.useProgram(this._shaderProgram)
    return this._shaderProgram
  }

  dispose(): void {
    if (!this._shaderProgram) return;
    this._webgl.deleteProgram(this._shaderProgram);
    this._shaderProgram = undefined;
  }

  enableProgram(): void {
    this._webgl.useProgram(this.shaderProgram)
  }

  enableShaders(
    pMatrix: Float32Array,
    vMatrix: Float32Array,
    mMatrix: Float32Array,
    color: [number, number, number, number],
  ): void {
    const gl = this._webgl
    const program = this.shaderProgram
    gl.useProgram(program)

    this.locations.pMatrix = gl.getUniformLocation(program, 'uPMatrix')
    this.locations.vMatrix = gl.getUniformLocation(program, 'uVMatrix')
    this.locations.mMatrix = gl.getUniformLocation(program, 'uMMatrix')
    this.locations.color = gl.getUniformLocation(program, 'uColor')
    this.locations.normalMode = gl.getUniformLocation(program, 'uNormalMode')
    this.locations.vertexPositionAttribute = gl.getAttribLocation(program, 'aVertexPosition')
    this.locations.vertexNormalAttribute = gl.getAttribLocation(program, 'aVertexNormal')

    gl.uniformMatrix4fv(this.locations.pMatrix, false, pMatrix)
    gl.uniformMatrix4fv(this.locations.vMatrix, false, vMatrix)
    gl.uniformMatrix4fv(this.locations.mMatrix, false, mMatrix)
    gl.uniform4fv(this.locations.color, color)
    gl.uniform1i(this.locations.normalMode, this._geometricNormals ? 2 : this._radialNormals ? 1 : 0)
    if (this._options.radialExaggeration) {
      gl.uniform1f(gl.getUniformLocation(program, "uVerticalExaggeration"), this._verticalExaggeration);
    }
  }

  private initShaders(): void {
    const gl = this._webgl
    const vertexShader = this.compileShader(
      gl.VERTEX_SHADER,
      `#version 300 es
      precision highp float;
      precision highp int;
      in vec3 aVertexPosition;
      in vec3 aVertexNormal;
      uniform mat4 uPMatrix;
      uniform mat4 uVMatrix;
      uniform mat4 uMMatrix;
      uniform int uNormalMode;
      ${this._options.radialExaggeration ? "uniform float uVerticalExaggeration;" : ""}
      out vec3 vNormal;
      out vec3 vWorldPosition;
      out vec3 vOutward;
      void main(void) {
        vec3 worldPos = (uMMatrix * vec4(aVertexPosition, 1.0)).xyz;
        vec3 objectNormal = uNormalMode == 1 ? normalize(aVertexPosition) : aVertexNormal;
        ${this._options.radialExaggeration ? `
        if (uVerticalExaggeration != 1.0) {
          float r = length(aVertexPosition);
          vec3 radial = aVertexPosition / r;
          float displayRadius = 1.0 + uVerticalExaggeration * (r - 1.0);
          float tangentialScale = displayRadius / r;
          worldPos = (uMMatrix * vec4(aVertexPosition * tangentialScale, 1.0)).xyz;
          // F15-D inverse-transpose normal transform, in the local radial basis.
          vec3 radialNormal = dot(objectNormal, radial) * radial;
          objectNormal = (objectNormal - radialNormal) / tangentialScale
            + radialNormal / uVerticalExaggeration;
        }` : ""}
        vNormal = normalize((uMMatrix * vec4(objectNormal, 0.0)).xyz);
        vWorldPosition = worldPos;
        vOutward = normalize((uMMatrix * vec4(aVertexPosition, 0.0)).xyz);
        gl_Position = uPMatrix * uVMatrix * vec4(worldPos, 1.0);
      }`,
    )

    const fragmentShader = this.compileShader(
      gl.FRAGMENT_SHADER,
      `#version 300 es
      precision highp float;
      precision highp int;
      in vec3 vNormal;
      in vec3 vWorldPosition;
      in vec3 vOutward;
      uniform int uNormalMode;
      uniform vec4 uColor;
      out vec4 outColor;
      void main(void) {
        vec3 normal = normalize(vNormal);
        if (uNormalMode == 2) {
          // Flat face normal from the rendered triangles, without altering GLB geometry.
          vec3 faceNormal = cross(dFdx(vWorldPosition), dFdy(vWorldPosition));
          float faceLength = length(faceNormal);
          if (faceLength > 1e-12) {
            normal = faceNormal / faceLength;
            if (dot(normal, normalize(vOutward)) < 0.0) normal = -normal;
          }
        }
        vec3 lightDir = normalize(vec3(0.45, 0.8, 0.35));
        float diffuse = ${this._options.twoSidedLighting
          ? 'abs(dot(normal, lightDir))'
          : 'max(dot(normal, lightDir), 0.0)'};
        float rim = pow(1.0 - max(dot(normal, vec3(0.0, 0.0, 1.0)), 0.0), 2.0);
        vec3 color = ${this._options.markerLighting
          ? 'uColor.rgb * (0.78 + diffuse * 0.18) + vec3(0.06, 0.08, 0.07) * rim'
          : 'uColor.rgb * (0.24 + diffuse * 0.78) + vec3(0.16, 0.24, 0.20) * rim'};
        outColor = vec4(color, uColor.a);
      }`,
    )

    gl.attachShader(this._shaderProgram as WebGLProgram, vertexShader)
    gl.attachShader(this._shaderProgram as WebGLProgram, fragmentShader)
    gl.linkProgram(this._shaderProgram as WebGLProgram)

    // Shaders stay attached to the linked program until that program is deleted.
    // Marking them for deletion here avoids leaking shader objects on disposal.
    gl.deleteShader(vertexShader)
    gl.deleteShader(fragmentShader)

    if (!gl.getProgramParameter(this._shaderProgram as WebGLProgram, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(this._shaderProgram as WebGLProgram) || 'Could not initialise MeshHiPS shaders')
    }
  }

  private compileShader(type: number, source: string): WebGLShader {
    const gl = this._webgl
    const shader = gl.createShader(type)
    if (!shader) throw new Error('Could not create MeshHiPS shader')
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      throw new Error(gl.getShaderInfoLog(shader) || 'MeshHiPS shader compile error')
    }
    return shader
  }
}
