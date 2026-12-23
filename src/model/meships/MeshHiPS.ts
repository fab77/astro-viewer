/*
 * AstroViewer
 * Copyright (C) Fabrizio Giordano
 * SPDX-License-Identifier: LicenseRef-AstroViewer-Dual-License
 */

import { AbstractSkyEntity, SkyEntityDrawInput } from "../AbstractSkyEntity.js";
import { HealpixGrid } from "../grid/HealpixGrid.js";
import { fovHelper } from "../hips/FoVHelper.js";
import { MeshHiPSShaderProgram } from "../../shader/MeshHiPSShaderProgram.js";
import { MeshHiPSDescriptor } from "./MeshHiPSDescriptor.js";
import { MeshHiPSTile } from "./MeshHiPSTile.js";
import { MeshHiPSRuntimeAssetStore } from "./MeshHiPSRuntime.js";
import { MeshHiPSHierarchy } from "./MeshHiPSHierarchy.js";
import type { MeshHiPSDebugStats, MeshHiPSTileCoord } from "./MeshHiPSTypes.js";
import type { HealpixVisibilityState } from "../hips/VisibleTilesManager.js";
import OrbitCamera from "../../OrbitCamera.js";
import SphericalFrustumFoV from "../../SphericalFrustumFoV.js";
import type { RadialShell, SphericalFrustumCoverage } from "../../SphericalFrustumFoV.js";
import MeshHiPSOrbitView from "./MeshHiPSOrbitView.js";
import type { MeshHiPSOrbitFrame } from "./MeshHiPSOrbitView.js";
import type { MeshHiPSFrustumBounds } from "./MeshHiPSDescriptor.js";
import MeshHiPSSurfacePicker from "./MeshHiPSSurfacePicker.js";
import type { MeshHiPSSurfaceHit } from "./MeshHiPSSurfacePicker.js";
import RayPickingUtils from "../../utils/RayPickingUtils.js";
import { sphericalToCartesian } from "../../utils/Utils.js";
import { bootSetup } from "../../Config.js";

export type MeshHiPSOrbitPickMode = "surface" | "reference-sphere";

export interface MeshHiPSOrbitTarget {
  longitude: number;
  latitude: number;
  altitudeMeters: number;
  worldXYZMeters: [number, number, number];
  referenceRadiusMeters: number;
  frame: "dataset-body-fixed";
  provenance: "reference-sphere" | "explicit-coordinates" | "pan-projected" | "mesh-surface" | "mesh-feature";
  /** Selection provenance at the moment of picking, not the current LOD. */
  pickedTile?: MeshHiPSTileCoord;
  pickedTriangle?: number;
}

export interface MeshHiPSOrbitStats {
  target: [number, number, number];
  position: [number, number, number];
  /** Coordinates used in the display-only orbit when the terrain is exaggerated. */
  displayTarget?: [number, number, number];
  displayPosition?: [number, number, number];
  distanceMeters: number;
  azimuthDeg: number;
  inclinationDeg: number;
  verticalFovDeg: number;
  horizontalFovDeg?: number;
  selectingTarget: boolean;
  pickMode: MeshHiPSOrbitPickMode;
  pickMessage?: string;
  verticalExaggeration: number;
  maxVerticalExaggeration: number;
  boundsStatus: MeshHiPSFrustumBounds["status"];
  requestedOrder?: number;
  selectedOrder?: number;
  candidateCount?: number;
  coarseFallback?: boolean;
  budgetLimited?: boolean;
  queryCount?: number;
  near?: number;
  far?: number;
  lodFoVDeg?: number;
  error?: string;
}

interface MeshHiPSOrbitState {
  camera: OrbitCamera;
  radialOrder: number;
  provenance: MeshHiPSOrbitTarget["provenance"];
  selectingTarget: boolean;
  pickMode: MeshHiPSOrbitPickMode;
  pickMessage?: string;
  anchor?: { hit: MeshHiPSSurfaceHit; tile: MeshHiPSTileCoord };
  bounds: MeshHiPSFrustumBounds;
  exaggeration: number;
  error?: string;
  cached?: { key: string; coarseFallback: boolean; frame: MeshHiPSOrbitFrame; displayCamera: OrbitCamera; coverage: SphericalFrustumCoverage; visibility: HealpixVisibilityState };
}

export class MeshHiPS extends AbstractSkyEntity {
  private _shaderProgram: MeshHiPSShaderProgram;
  private _tiles = new Map<string, MeshHiPSTile>();
  private readonly _runtimeAssets = new MeshHiPSRuntimeAssetStore();
  private _showPatch = false;
  private _showFeature = false;
  private _currentOrder: number;
  private _visibleTiles: MeshHiPSTileCoord[] = [];
  private _requestedTiles: MeshHiPSTileCoord[] = [];
  private _coverageTiles: MeshHiPSTileCoord[] = [];
  private _color: [number, number, number, number];
  private _wireframe: boolean;
  private _disposed = false;
  private _hierarchy?: MeshHiPSHierarchy;
  private _orbit?: MeshHiPSOrbitState;

  constructor(
    radius: number,
    position: [number, number, number],
    xrad: number,
    yrad: number,
    private _descriptor: MeshHiPSDescriptor,
    webgl: WebGL2RenderingContext,
    private _healpixGrid: HealpixGrid,
  ) {
    super(radius, position, xrad, yrad, _descriptor.name, webgl, false);
    this.initGL(webgl);
    this._shaderProgram = new MeshHiPSShaderProgram(webgl, { radialExaggeration: _descriptor.tileFormat === "mhrhp" });
    this._shaderProgram.enableProgram();
    this._currentOrder = _descriptor.selectedOrder;
    this._color = [..._descriptor.color];
    this._wireframe = _descriptor.wireframe;
    this._showPatch = _descriptor.showPatch;
    this._showFeature = _descriptor.showFeature;
    if (_descriptor.hierarchyCheckpoint || _descriptor.nativeManifest || _descriptor.runtimeRoots.length || _descriptor.adaptiveIndexSha) this._hierarchy = new MeshHiPSHierarchy(_descriptor);
  }

  get currentOrder(): number {
    return this._currentOrder;
  }

  get maxOrder(): number {
    return this._descriptor.maxOrder;
  }

  get minOrder(): number {
    return this._descriptor.minOrder;
  }

  get baseURL(): string {
    return this._descriptor.baseUrl;
  }

  get propertiesRawText(): string {
    return this._descriptor.propertiesRawText;
  }

  get properties(): ReadonlyMap<string, string> {
    return this._descriptor.properties;
  }

  getProperty(key: string): string | undefined {
    return this._descriptor.getProperty(key);
  }

  setColor(color: [number, number, number, number]): void {
    this._color = [...color];
  }

  setWireframe(wireframe: boolean): void {
    this._wireframe = wireframe;
  }

  /** Independent display switches; neither can disable a required geometry proof. */
  setPatchVisible(visible: boolean): void {
    if (this._disposed) return;
    this._showPatch = visible;
    this.refreshAuxiliaryVisibility(this._coverageTiles);
  }

  setFeatureVisible(visible: boolean): void {
    if (this._disposed) return;
    this._showFeature = visible;
    this.refreshAuxiliaryVisibility(this._coverageTiles);
  }

  private refreshAuxiliaryVisibility(coverage: MeshHiPSTileCoord[]): void {
    if (!this._descriptor.runtimeRoots.length) return;
    const visible = new Set(coverage.map(coord => this.tileKey(coord)));
    // One resident draw owner per immutable FEATURE identity. Core still
    // receives all required proof records; GPU copies are not needed on siblings.
    const featureOwners = new Set<string>(), featureShas = new Set<string>();
    if (this._showFeature) for (const coord of coverage) {
      const key = this.tileKey(coord), tile = this._tiles.get(key);
      const sha = tile?.verifiedRuntimeTile?.featureAsset?.sha256;
      if (tile?.ready && sha && !featureShas.has(sha)) {
        featureShas.add(sha); featureOwners.add(key);
      }
    }
    for (const [key, tile] of this._tiles) {
      tile.setAuxiliaryVisibility(visible.has(key) && this._showPatch, featureOwners.has(key));
    }
  }

  // Diagnostic only: compare GLB normals with radial normals.
  setRadialNormalsForDiagnostics(enabled: boolean): void {
    if (this._disposed) return;
    this._shaderProgram.setRadialNormals(enabled);
  }

  setGeometricNormalsForDiagnostics(enabled: boolean): void {
    if (this._disposed) return;
    this._shaderProgram.setGeometricNormals(enabled);
  }

  refreshOrder(fovDeg: number | undefined): number {
    if (this._disposed) return this._currentOrder;
    if (this._descriptor.fixedOrder) {
      this._currentOrder = this._descriptor.selectedOrder;
      return this._currentOrder;
    }

    const fov =
      Number.isFinite(fovDeg) && (fovDeg as number) > 0
        ? (fovDeg as number)
        : this._healpixGrid.getMinFoV();
    const safeFov = Number.isFinite(fov) && fov > 0 ? fov : 1e-6;
    const order = fovHelper.getHiPSNorder(safeFov, this._currentOrder);
    this._currentOrder = Math.max(
      this._descriptor.minOrder,
      Math.min(this._descriptor.maxOrder, order),
    );
    return this._currentOrder;
  }

  get orbitEnabled(): boolean { return this._orbit !== undefined; }

  /** First opt-in physical 1x mode. The radial camera remains parked. */
  enableOrbit(eye: [number, number, number], heading: [number, number, number], allowDiagnostic: boolean): void {
    if (this._disposed || !this._hierarchy) throw new Error("Orbital inspection requires a hierarchical MHRHP dataset");
    const bounds = this._descriptor.readFrustumBounds(allowDiagnostic);
    if (!bounds) throw new Error("Orbital inspection requires accepted frustum bounds metadata");
    if (this._descriptor.maxOrder > 13 || this._descriptor.maxCachedTiles < 12) {
      throw new Error("Orbital inspection requires Order <= 13 and a visibility budget of at least 12");
    }
    // The existing MeshHiPS layer is body-centred, with an identity model
    // matrix. Do not mix body-space coverage with a transformed model.
    if (Array.from(this.getModelMatrix()).some((v, i) => v !== (i % 5 === 0 ? 1 : 0))) {
      throw new Error("Orbital inspection currently requires a body-centred untransformed mesh");
    }
    const r = Math.hypot(...eye);
    if (!Number.isFinite(r) || r <= 1) throw new Error("Start orbital inspection from an exterior radial view");
    const target: [number, number, number] = [eye[0]/r, eye[1]/r, eye[2]/r];
    const camera = new OrbitCamera(target, target, r - 1, heading);
    this._orbit = { camera, bounds, radialOrder: this._currentOrder,
      provenance: "reference-sphere", selectingTarget: false, pickMode: "surface", exaggeration: 1 };
  }

  disableOrbit(): void {
    if (this._orbit) {
      this._currentOrder = this._orbit.radialOrder;
      if (this._orbit.exaggeration !== 1) this._shaderProgram.setVerticalExaggeration(1);
    }
    this._orbit = undefined;
  }

  getVerticalExaggeration(): number { return this._orbit?.exaggeration ?? 1; }

  /** A display-only transform. Bounds cover triangle interiors as well as vertices:
   * |sum(w_i v'_i)| >= E |sum(w_i v_i)| - (E-1), for E >= 1.
   * A positive radius preserves the owner angular cap (each vertex stays on its ray).
   */
  private displayShell(shell: RadialShell, factor: number): RadialShell {
    if (factor === 1) return shell;
    // Diagnostic allowance for Float32 radial arithmetic, not a GPU certificate.
    const margin = 32 * 2 ** -23 * factor * Math.max(1, shell.maxRadius);
    return { minRadius: 1 + factor * (shell.minRadius - 1) - margin,
      maxRadius: 1 + factor * (shell.maxRadius - 1) + margin };
  }

  private maxExaggeration(state: MeshHiPSOrbitState): number {
    // Keep an explicit positive radius, even for coarse chordal geometry.
    const shell = state.bounds.shell;
    const deficit = Math.max(0, 1 - shell.minRadius, 1 - Math.hypot(...state.camera.getTarget()));
    const margin = 32 * 2 ** -23 * Math.max(1, shell.maxRadius);
    return Math.max(1, Math.min(100, Math.floor(0.9 / (deficit + margin))));
  }

  setVerticalExaggeration(factor: number): void {
    const state = this._orbit;
    if (!state || this._descriptor.tileFormat !== "mhrhp") {
      throw new Error("Vertical exaggeration requires active MHRHP surface inspection");
    }
    if (!Number.isFinite(factor) || factor < 1 || factor > this.maxExaggeration(state)) {
      throw new RangeError(`Vertical exaggeration must be in [1, ${this.maxExaggeration(state)}]`);
    }
    this._shaderProgram.setVerticalExaggeration(factor);
    state.exaggeration = factor;
    state.cached = undefined;
    state.error = undefined;
  }

  private displayOrbitCamera(state: MeshHiPSOrbitState): OrbitCamera {
    if (state.exaggeration === 1 && !state.anchor) return state.camera;
    const physical = state.camera, target = physical.getTarget();
    const radius = Math.hypot(...target);
    const displayRadius = 1 + state.exaggeration * (radius - 1);
    if (!(displayRadius > 0)) throw new RangeError("Exaggerated pivot radius must be positive");
    const displayed = state.anchor ? MeshHiPSSurfacePicker.displayPoint(state.anchor.hit,state.exaggeration)
      : target.map(v => v * displayRadius / radius) as [number, number, number];
    const camera = new OrbitCamera(displayed, target, physical.getDistance(), physical.getHeading());
    const orientation = physical.getOrientation();
    camera.setOrientation(orientation.azimuth, orientation.inclination);
    return camera;
  }

  setOrbitOrientation(azimuthDeg: number, inclinationDeg: number): void {
    if (!this._orbit) throw new Error("MeshHiPS orbital inspection is not active");
    if (!Number.isFinite(azimuthDeg) || !Number.isFinite(inclinationDeg) || inclinationDeg < 0 || inclinationDeg > 80) {
      throw new RangeError("Orbital inclination must be in [0, 80] degrees");
    }
    this._orbit.camera.setOrientation(azimuthDeg * Math.PI / 180, inclinationDeg * Math.PI / 180);
    this._orbit.cached = undefined;
    this._orbit.error = undefined;
  }

  setOrbitDistance(distanceMeters: number): void {
    if (!this._orbit) throw new Error("MeshHiPS orbital inspection is not active");
    const distance = distanceMeters / this._descriptor.meshRadius;
    if (!Number.isFinite(distance) || distance < 1e-6) throw new RangeError("Orbital distance must be at least one millionth of the reference radius");
    this._orbit.camera.setDistance(distance);
    this._orbit.cached = undefined;
    this._orbit.error = undefined;
  }

  getOrbitTarget(): MeshHiPSOrbitTarget | null {
    const state = this._orbit;
    if (!state) return null;
    const [x,y,z] = state.camera.getTarget();
    const radius = Math.hypot(x,y,z), reference = this._descriptor.meshRadius;
    return { longitude: Math.atan2(y,x) * 180 / Math.PI,
      latitude: Math.atan2(z, Math.hypot(x,y)) * 180 / Math.PI,
      altitudeMeters: (radius - 1) * reference,
      worldXYZMeters: [x*reference,y*reference,z*reference], referenceRadiusMeters: reference,
      frame: "dataset-body-fixed", provenance: state.provenance,
      ...(state.anchor ? { pickedTile: {...state.anchor.tile}, pickedTriangle: state.anchor.hit.triangle } : {}) };
  }

  setOrbitTarget(longitude: number, latitude: number, altitudeMeters = 0): void {
    if (!this._orbit) throw new Error("MeshHiPS orbital inspection is not active");
    const radius = 1 + altitudeMeters / this._descriptor.meshRadius;
    if (![longitude, latitude, radius].every(Number.isFinite) || latitude < -90 || latitude > 90 || radius <= 0) {
      throw new RangeError("Invalid planetocentric orbit target");
    }
    this.replaceOrbitTarget(sphericalToCartesian(longitude % 360, 90-latitude, radius), "explicit-coordinates");
  }

  private replaceOrbitTarget(target: [number,number,number], provenance: MeshHiPSOrbitTarget["provenance"]): void {
    const state = this._orbit!;
    const old = state.camera;
    const orientation = old.getOrientation();
    // Rebase the local zenith. Keep the prior reference heading when it is
    // usable; the generic camera chooses a stable tangent at a singularity.
    const heading = old.getHeading(), r = Math.hypot(...target);
    if (!Number.isFinite(r) || r <= 0 || (state.exaggeration !== 1 && 1 + state.exaggeration * (r - 1) <= 0.1)) throw new RangeError("Invalid orbital target radius for display scale");
    const dot = (heading[0]*target[0]+heading[1]*target[1]+heading[2]*target[2])/r;
    const camera = new OrbitCamera(target, target, old.getDistance(), Math.abs(dot) > 0.999999 ? undefined : heading);
    camera.setOrientation(orientation.azimuth, orientation.inclination);
    state.camera = camera;
    state.provenance = provenance;
    state.anchor = undefined;
    state.pickMessage = undefined;
    state.selectingTarget = false;
    state.cached = undefined;
    state.error = undefined;
  }

  setOrbitTargetSelection(enabled: boolean, mode: MeshHiPSOrbitPickMode = this._orbit?.pickMode ?? "surface"): void {
    if (!this._orbit) throw new Error("MeshHiPS orbital inspection is not active");
    if (mode !== "surface" && mode !== "reference-sphere") throw new RangeError("Invalid orbit picking mode");
    this._orbit.selectingTarget = enabled;
    this._orbit.pickMode = mode;
    this._orbit.pickMessage = undefined;
  }

  /** A deliberate point pick, not a visibility sampling algorithm. CSS pixels. */
  pickOrbitTarget(x: number, y: number): boolean {
    const state = this._orbit;
    if (!state?.cached) return false;
    const gl = this._webgl;
    const rect = (gl.canvas as HTMLCanvasElement).getBoundingClientRect();
    if (![x,y].every(Number.isFinite) || rect.width <= 0 || rect.height <= 0 ||
        x < 0 || y < 0 || x > rect.width || y > rect.height ||
        state.cached.key !== `${gl.drawingBufferWidth}/${gl.drawingBufferHeight}`) return false;
    const frame = state.cached.frame;
    const ray = RayPickingUtils.getRayFromMouse(x,y,frame.projection,gl,frame.view);
    const eye = state.cached.displayCamera.getCameraPosition();
    if (state.pickMode === "surface") {
      if (this._wireframe) { state.pickMessage = "Disable wireframe to pick a filled triangle."; return false; }
      // Near/far are eye-space depths; convert to distance along this ray.
      const forward = -(frame.view[2]*ray[0]+frame.view[6]*ray[1]+frame.view[10]*ray[2]);
      const originDepth = -(frame.view[2]*eye[0]+frame.view[6]*eye[1]+frame.view[10]*eye[2]+frame.view[14]);
      if (!(forward > 0)) return false;
      const nearT = Math.max(0,(frame.near-originDepth)/forward);
      let farT = (frame.far-originDepth)/forward;
      let best: { hit: MeshHiPSSurfaceHit; tile: MeshHiPSTileCoord; kind: "surface" | "feature" } | undefined;
      const drawnFeatures = new Set<string>();
      // Only the last successfully drawn coverage, never requested/cached ancestors.
      for (const coord of this._coverageTiles) {
        const tile = this._tiles.get(this.tileKey(coord));
        for (const {geometry,kind} of tile?.pickGeometry(drawnFeatures) ?? []) {
          const hit = MeshHiPSSurfacePicker.pick(geometry,eye,ray,state.exaggeration,nearT,farT);
          if (hit) { best={hit,tile:coord,kind}; farT=hit.distance; }
        }
      }
      if (!best) { state.pickMessage = "No displayed triangle at this point; previous pivot retained."; return false; }
      this.replaceOrbitTarget(best.hit.physical,best.kind === "feature" ? "mesh-feature" : "mesh-surface");
      state.anchor = {hit:best.hit,tile:{...best.tile}};
      return true;
    }
    // Explicit alternative: existing unit reference sphere, not a miss fallback.
    if (this._healpixGrid.radius !== 1 || Array.from(this._healpixGrid.center).some(v => v !== 0)) return false;
    // From inside the nominal sphere the positive hit is the far side, not a local POI.
    if (Math.hypot(...eye) <= 1) return false;
    const t = RayPickingUtils.raySphere(eye,ray,this._healpixGrid);
    if (!(t > 0) || !Number.isFinite(t)) return false;
    const hit: [number,number,number] = [eye[0]+t*ray[0], eye[1]+t*ray[1], eye[2]+t*ray[2]];
    const r = Math.hypot(...hit);
    if (!(r > 0) || !Number.isFinite(r)) return false;
    this.replaceOrbitTarget([hit[0]/r,hit[1]/r,hit[2]/r], "reference-sphere");
    return true;
  }

  orbitByPixels(dx: number, dy: number, width: number, height: number, pan: boolean): void {
    const state = this._orbit;
    if (!state || ![dx,dy,width,height].every(Number.isFinite) || width <= 0 || height <= 0 || (!dx && !dy)) return;
    if (pan) {
      // Reuse screen-plane pan, then reproject to the existing pivot radius.
      // This is surface navigation, not a free translation into the body.
      const old = state.camera, target = old.getTarget(), r = Math.hypot(...target);
      const copy = new OrbitCamera(target,target,old.getDistance(),old.getHeading());
      const orientation = old.getOrientation();
      copy.setOrientation(orientation.azimuth,orientation.inclination);
      const units = 2*old.getDistance()*Math.tan(bootSetup.camera_fov_deg*Math.PI/360)/height;
      copy.pan(-dx*units,dy*units);
      const next = copy.getTarget(), length = Math.hypot(...next);
      if (length > 0 && Number.isFinite(length)) this.replaceOrbitTarget([next[0]*r/length,next[1]*r/length,next[2]*r/length], "pan-projected");
    } else {
      const orientation = state.camera.getOrientation();
      this.setOrbitOrientation(orientation.azimuth*180/Math.PI - dx*180/width,
        Math.max(0,Math.min(80,orientation.inclination*180/Math.PI + dy*180/height)));
    }
  }

  zoomOrbitByWheel(deltaPixels: number): void {
    const state = this._orbit;
    if (!state || !Number.isFinite(deltaPixels) || !deltaPixels) return;
    const factor = Math.exp(Math.max(-2,Math.min(2,deltaPixels*0.002)));
    const distance = Math.max(1.000001e-6, Math.min(Math.max(100,state.camera.getDistance()),state.camera.getDistance()*factor));
    this.setOrbitDistance(distance*this._descriptor.meshRadius);
  }

  getOrbitStats(): MeshHiPSOrbitStats | null {
    const state = this._orbit;
    if (!state) return null;
    const cached = state.cached;
    return { target: state.camera.getTarget(), position: state.camera.getCameraPosition(),
      distanceMeters: state.camera.getDistance() * this._descriptor.meshRadius, boundsStatus: state.bounds.status,
      azimuthDeg: state.camera.getOrientation().azimuth * 180 / Math.PI,
      inclinationDeg: state.camera.getOrientation().inclination * 180 / Math.PI,
      verticalFovDeg: bootSetup.camera_fov_deg, selectingTarget: state.selectingTarget,
      pickMode: state.pickMode, ...(state.pickMessage ? {pickMessage:state.pickMessage} : {}),
      verticalExaggeration: state.exaggeration, maxVerticalExaggeration: this.maxExaggeration(state),
      ...(state.error ? { error: state.error } : {}),
      ...(cached ? { displayTarget: cached.displayCamera.getTarget(), displayPosition: cached.displayCamera.getCameraPosition(),
        requestedOrder: cached.frame.requestedOrder, selectedOrder: cached.coverage.order,
        candidateCount: cached.coverage.pixels.length, coarseFallback: cached.coarseFallback, budgetLimited: cached.coverage.budgetLimited,
        queryCount: cached.coverage.queryCount, near: cached.frame.near, far: cached.frame.far,
        lodFoVDeg: cached.frame.lodFoVDeg,
        horizontalFovDeg: 2*Math.atan(1/cached.frame.projection[0])*180/Math.PI } : {}) };
  }

  drawOrbit(width: number, height: number): void {
    const state = this._orbit;
    if (!state || this._disposed || !this._hierarchy || width <= 0 || height <= 0) return;
    this._hierarchy.start();
    const roots = this._hierarchy.roots;
    // Wait for the existing verified hierarchy metadata, not a second reader.
    if (!roots.length) return;
    const key = `${width}/${height}`;
    if (!state.cached || state.cached.key !== key) {
      if (state.error) return;
      try {
        const displayCamera = this.displayOrbitCamera(state);
        const shell = this.displayShell(state.bounds.shell, state.exaggeration);
        const frame = new MeshHiPSOrbitView().compute(displayCamera, shell, {
          aspect: width / height, verticalFovDeg: bootSetup.camera_fov_deg, nearPlane: bootSetup.camera_near_plane,
          minOrder: this.minOrder, maxOrder: this.maxOrder, currentOrder: this._currentOrder,
          fixedOrder: this._descriptor.fixedOrder ? this._descriptor.selectedOrder : undefined,
        });
        const selector = new SphericalFrustumFoV();
        const padding = state.bounds.ownerAngularRadii.slice(0, frame.requestedOrder + 1).map(radius =>
          state.exaggeration === 1 ? radius : radius >= Math.PI/2 ? Math.PI : Math.min(Math.PI, radius + 16 * 2 ** -23));
        const globalForest = roots.length === 12 && roots.every(root => root.order === 0);
        const coverage = globalForest
          ? selector.compute(frame.view, frame.projection, shell, frame.requestedOrder,
            this._descriptor.maxCachedTiles, padding)
          : selector.computeRegional(frame.view, frame.projection, shell, frame.requestedOrder,
            this._descriptor.maxCachedTiles, padding, roots);
        const ancestorsMap = new Map<number, number[]>();
        for (let order = this.minOrder; order <= coverage.order; order++) {
          ancestorsMap.set(order, [...new Set(coverage.pixels.map(pixel =>
            Math.floor(pixel / 4 ** (coverage.order - order))))]);
        }
        // A coarse fallback may contain geometry not present in the selected
        // finer cut. Keep all verified regional roots eligible for the existing
        // hierarchy; the GPU clips their geometry against the same projection.
        // Empty finer selections deliberately request only the coarse roots.
        const coarseFallback = !globalForest && !coverage.pixels.length;
        if (coarseFallback) {
          coverage.order = this.minOrder;
          coverage.pixels = roots.map(root => root.ipix);
          ancestorsMap.clear();
          ancestorsMap.set(this.minOrder, coverage.pixels);
        }
        state.cached = { key, coarseFallback, frame, displayCamera, coverage, visibility: {
          visibleTilesByOrder: { order: coverage.order, pixels: coverage.pixels }, ancestorsMap,
        } };
      } catch (error) {
        state.cached = undefined;
        state.error = String(error);
        console.warn("[MeshHiPS] orbital view refused", error);
        return;
      }
    }
    if (!state.cached) return;
    const { frame, visibility } = state.cached;
    this.drawFrame(frame.view as Float32Array, frame.projection as Float32Array, visibility, false, true);
  }

  draw(input: SkyEntityDrawInput): void {
    if (this._disposed) return;
    const vMatrix = input.camera.getCameraMatrix() as Float32Array;
    if (!vMatrix || !input.pMatrix) return;
    this.drawFrame(vMatrix, input.pMatrix as Float32Array,
      this._healpixGrid.visibleTilesManager, input.cameraMoving, false);
  }

  private drawFrame(vMatrix: Float32Array, pMatrix: Float32Array, visibility: HealpixVisibilityState,
                    cameraMoving: boolean | undefined, orbital: boolean): void {
    const surfaceOnly = this._descriptor.tileFormat === "mhrhp" && !this._hierarchy;
    this._currentOrder = surfaceOnly
      ? this._descriptor.selectedOrder
      : Math.max(this._descriptor.minOrder, Math.min(this._descriptor.maxOrder, visibility.visibleTilesByOrder.order));
    this._visibleTiles = this.resolveVisibleTiles(visibility);
    const hierarchy = surfaceOnly
      ? new Map([[this._currentOrder, this._visibleTiles.map(tile => tile.ipix)]])
      : this.resolveHierarchyTiles(visibility);
    this._coverageTiles = [];
    if (this._hierarchy) {
      this._hierarchy.start();
      const candidate = this._hierarchy.candidate(hierarchy, this._currentOrder);
      // Do not request tiles outside the verified region. Keep previous
      // coverage resident until the complete replacement passes the seam gate.
      this._requestedTiles = [...this._hierarchy.frontier, ...candidate];
      this.ensureTiles(this._requestedTiles);
      if (!cameraMoving || !this._hierarchy.frontier.length) {
        this._hierarchy.commit(candidate, this._tiles);
      }
      if (candidate.length) this._coverageTiles = this._hierarchy.frontier;
    } else {
      this._requestedTiles = Array.from(hierarchy.entries()).flatMap(([order, ipixes]) =>
        ipixes.map((ipix) => ({ order, ipix })),
      );
      this.ensureTiles(this._requestedTiles);
    }
    this.evictCached();

    const gl = this._webgl;
    const mMatrix = this.getModelMatrix() as Float32Array;
    const wasCullFace = gl.isEnabled(gl.CULL_FACE);
    const wasDepthTest = gl.isEnabled(gl.DEPTH_TEST);
    const wasDepthMask = gl.getParameter(gl.DEPTH_WRITEMASK) as boolean;
    const previousDepthFunc = gl.getParameter(gl.DEPTH_FUNC) as number;
    gl.enable(gl.DEPTH_TEST);
    gl.depthMask(true);
    gl.depthFunc(gl.LEQUAL);
    gl.disable(gl.CULL_FACE);

    if (surfaceOnly || this._hierarchy) {
      // Draw the complete decoded triangles, never regenerate quadrant indices.
      const drawTiles = this._hierarchy ? this._coverageTiles.slice() : this._visibleTiles;
      this._coverageTiles = [];
      this.refreshAuxiliaryVisibility(drawTiles);
      const meshProjection = orbital ? pMatrix : this.meshProjection(pMatrix, vMatrix, mMatrix, drawTiles);
      const drawnFeatures = new Set<string>();
      for (const coord of drawTiles) {
        const tile = this._tiles.get(this.tileKey(coord));
        const drew = this._hierarchy
          ? tile?.draw(meshProjection, vMatrix, mMatrix, this._color, this._wireframe, undefined, drawnFeatures)
          : tile?.draw(meshProjection, vMatrix, mMatrix, this._color, this._wireframe);
        if (drew) {
          this._coverageTiles.push(coord);
        }
      }
    } else {
      for (const ipix of hierarchy.get(this._descriptor.minOrder) ?? []) {
        this.drawHierarchy(
          { order: this._descriptor.minOrder, ipix },
          hierarchy,
          pMatrix,
          vMatrix,
          mMatrix,
        );
      }
    }

    if (wasCullFace) gl.enable(gl.CULL_FACE);
    if (!wasDepthTest) gl.disable(gl.DEPTH_TEST);
    gl.depthFunc(previousDepthFunc);
    gl.depthMask(wasDepthMask);
  }

  /** Tighten only the near plane for the entire native mesh pass. */
  private meshProjection(
    projection: Float32Array, view: Float32Array, model: Float32Array,
    coords: MeshHiPSTileCoord[],
  ): Float32Array {
    if (this._descriptor.tileFormat !== "mhrhp" || projection[11] !== -1 || projection[15] !== 0 ||
        projection[10] > -1 || projection[14] >= 0) return projection;
    let radius = 0;
    for (const coord of coords) {
      const tile = this._tiles.get(this.tileKey(coord));
      if (!tile?.ready) continue;
      const bound = tile.renderRadius;
      if (bound === undefined || !Number.isFinite(bound)) return projection;
      radius = Math.max(radius, bound);
    }
    if (!(radius > 0)) return projection;

    // Eye-space depth is the negative third row of view * model. The
    // sphere around uploaded vertices bounds its variation by radius * |row|.
    const x = view[2] * model[0] + view[6] * model[1] + view[10] * model[2];
    const y = view[2] * model[4] + view[6] * model[5] + view[10] * model[6];
    const z = view[2] * model[8] + view[6] * model[9] + view[10] * model[10];
    const centerDepth = -(view[2] * model[12] + view[6] * model[13] + view[10] * model[14] + view[14]);
    const extent = radius * Math.hypot(x, y, z);
    // Leave half the conservative clearance, including a Float32 rounding margin.
    const clearance = centerDepth - extent - 16 * 2 ** -23 * Math.max(1, Math.abs(centerDepth), extent);
    const near = clearance * 0.5;
    const oldNear = projection[14] / (projection[10] - 1);
    const inverseFar = (projection[10] + 1) / projection[14];
    const ratio = near * inverseFar;
    if (!Number.isFinite(near) || !Number.isFinite(oldNear) || !(oldNear > 0) ||
        !(near > oldNear) || !(ratio >= 0 && ratio < 1)) return projection;

    // Preserve the supplied far plane (including infinite far) and x/y mapping.
    const result = new Float32Array(projection);
    result[10] = -(1 + ratio) / (1 - ratio);
    result[14] = -2 * near / (1 - ratio);
    return result;
  }

  getDebugStats(): MeshHiPSDebugStats & { frontier?: MeshHiPSTileCoord[]; hierarchyError?: string } {
    const tiles = Array.from(this._tiles.values());
    return {
      activeBaseLayer: "meships",
      meshHiPSName: this._descriptor.name,
      meshHiPSUrl: this._descriptor.baseUrl,
      currentOrder: this._currentOrder,
      visibleTileCount: this._visibleTiles.length,
      coverageTileCount: this._coverageTiles.length,
      cacheSize: this._tiles.size,
      readyTileCount: tiles.filter((tile) => tile.ready).length,
      loadingTileCount: tiles.filter((tile) => tile.loading).length,
      failedTileCount: tiles.filter((tile) => tile.failed).length,
      ...(this._hierarchy ? { frontier: this._hierarchy.frontier, hierarchyError: this._hierarchy.error } : {}),
    };
  }

  dispose(): void {
    if (this._disposed) return;
    this._disposed = true;
    this.disableOrbit();
    this._hierarchy?.dispose();

    for (const tile of this._tiles.values()) tile.dispose();
    this._tiles.clear();
    this._visibleTiles = [];
    this._requestedTiles = [];
    this._coverageTiles = [];

    this._shaderProgram.dispose();

    // AbstractSkyEntity.initGL allocates these resources for every entity.
    const gl = this._webgl;
    if (this.vertexTextureCoordBuffer) gl.deleteBuffer(this.vertexTextureCoordBuffer);
    if (this.vertexPositionBuffer) gl.deleteBuffer(this.vertexPositionBuffer);
    if (this.vertexIndexBuffer) gl.deleteBuffer(this.vertexIndexBuffer);
    if (this.shaderProgram) gl.deleteProgram(this.shaderProgram);
    this.vertexTextureCoordBuffer = null;
    this.vertexPositionBuffer = null;
    this.vertexIndexBuffer = null;
    this.shaderProgram = null;
  }

  private resolveVisibleTiles(manager: HealpixVisibilityState | undefined): MeshHiPSTileCoord[] {

    const byOrder = manager?.visibleTilesByOrder;
    const pixels =
      byOrder?.order === this._currentOrder && Array.isArray(byOrder.pixels)
        ? byOrder.pixels
        : [];

    if (pixels.length > 0) {
      return pixels.map((ipix: number) => ({
        order: this._currentOrder,
        ipix,
      }));
    }

    return [];
  }

  private resolveHierarchyTiles(visibility: HealpixVisibilityState): Map<number, number[]> {
    const hierarchy = new Map<number, number[]>();
    for (const [order, ipixes] of visibility.ancestorsMap) {
      if (order >= this._descriptor.minOrder && order <= this._currentOrder) {
        hierarchy.set(order, ipixes);
      }
    }
    return hierarchy;
  }

  private drawHierarchy(
    coord: MeshHiPSTileCoord,
    hierarchy: Map<number, number[]>,
    pMatrix: Float32Array,
    vMatrix: Float32Array,
    mMatrix: Float32Array,
  ): boolean {
    const tile = this._tiles.get(this.tileKey(coord));
    if (!tile?.ready) return false;

    const quadrants = new Set([0, 1, 2, 3]);
    const childOrder = coord.order + 1;
    const visibleChildren = hierarchy.get(childOrder);

    if (visibleChildren && childOrder <= this._currentOrder) {
      for (let quadrant = 0; quadrant < 4; quadrant++) {
        const child = { order: childOrder, ipix: coord.ipix * 4 + quadrant };
        if (
          visibleChildren.includes(child.ipix)
          && this.drawHierarchy(child, hierarchy, pMatrix, vMatrix, mMatrix)
        ) {
          quadrants.delete(quadrant);
        }
      }
    }

    if (quadrants.size > 0) {
      tile.draw(
        pMatrix,
        vMatrix,
        mMatrix,
        this._color,
        this._wireframe,
        quadrants,
      );
      this._coverageTiles.push(coord);
    }
    return true;
  }

  private ensureTiles(coords: MeshHiPSTileCoord[]): void {
    for (const coord of coords) {
      const key = this.tileKey(coord);
      if (this._tiles.has(key)) continue;
      const asset = this._hierarchy?.asset(coord);
      if (this._hierarchy && !asset) continue;
      this._tiles.set(
        key,
        new MeshHiPSTile(
          coord,
          this._descriptor.getTileUrl(coord.order, coord.ipix),
          this._webgl,
          this._shaderProgram,
          asset,
          this._descriptor.meshRadius,
          this._descriptor.maxOrder,
          { showPatch: false, showFeature: false, store: this._runtimeAssets },
        ),
      );
    }
  }

  private evictCached(): void {
    const maxCached = this._descriptor.maxCachedTiles;
    if (this._tiles.size <= maxCached) return;

    const visibleKeys = new Set(
      this._requestedTiles.map((coord) => this.tileKey(coord)),
    );
    const evictable = Array.from(this._tiles.entries())
      .filter(([key]) => !visibleKeys.has(key))
      .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);

    while (this._tiles.size > maxCached && evictable.length > 0) {
      const [key, tile] = evictable.shift() as [string, MeshHiPSTile];
      tile.dispose();
      this._tiles.delete(key);
    }
  }

  private tileKey(coord: MeshHiPSTileCoord): string {
    return `${coord.order}/${coord.ipix}`;
  }
}
