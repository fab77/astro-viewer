/*
 * AstroViewer
 * Copyright (C) Fabrizio Giordano
 * SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-AstroViewer-Commercial
 *
 * AstroViewer is dual-licensed under the GNU Affero General Public License
 * version 3 and a separate commercial license.
 *
 * See LICENSE.md, LICENSE-AGPL.md, and LICENSE-COMMERCIAL.md for details.
 */

// import global from './Global.js'
import AstroSphere from "./AstroSphere.js";
import ViewerStateManager from "./ViewerStateManager.js";
import { HiPSDescriptor } from "./model/hips/HiPSDescriptor.js";
import { SphereFoV } from "./model/SphereFoV.js";
import { Point } from "./model/Point.js";
import { CatalogueGL } from "./model/catalogues/CatalogueGL.js";
import type {
  CameraChangedDetail,
  EarthRasterOverlayInfo,
  PointCoordinates,
  ViewerDomain,
} from "./AstroSphere.js";
import {
  FootprintSetGL,
  HoveredFootprintDetail,
} from "./model/footprints/FootprintSetGL.js";
import { bootSetup } from "./Config.js";
import { MetadataManager } from "./model/MetadataManager.js";
import type { AstroTable } from "astrospatial-core/metadata";
import Camera from "./Camera.js";
import { ReadonlyMat4 } from "gl-matrix";
import ColorMaps, { ColorMap, ColorMapName } from "./model/ColorMaps.js";
import { HiPS } from "./model/hips/HiPS.js";
import type {
  HiPSFITSRangeMode,
  HiPSFITSScaleFunction,
  HiPSFITSStretch,
} from "./model/hips/HiPS.js";
import type {
  WMTSLayerConfig,
  XYZDebugStats,
  XYZLayerConfig,
} from "./model/earth/XYZConfig.js";
import type { HiPSDebugStats } from "./model/hips/HiPSConfig.js";
import { xyzTileRequestScheduler } from "./model/earth/XYZTileRequestScheduler.js";
import { XYZMapDescriptor } from "./model/earth/XYZMapDescriptor.js";
import { XYZMap } from "./model/earth/XYZMap.js";
import { TerraPointSetGL } from "./model/terra/TerraPointSetGL.js";
import { TerraFootprintSetGL } from "./model/terra/TerraFootprintSetGL.js";
import { TerraPolylineSetGL } from "./model/terra/TerraPolylineSetGL.js";
import {
  SatelliteObjectGL,
  type SatelliteObjectOptions,
} from "./model/terra/SatelliteObjectGL.js";
import {
  SensorConeGL,
  type SensorConeOptions,
} from "./model/terra/SensorConeGL.js";
import { MeshHiPSDescriptor } from "./model/meships/MeshHiPSDescriptor.js";
import type { MeshHiPSOrbitStats, MeshHiPSOrbitTarget, MeshHiPSOrbitPickMode } from "./model/meships/MeshHiPS.js";
import type {
  MeshHiPSConfig,
  MeshHiPSDebugStats,
} from "./model/meships/MeshHiPSTypes.js";
import type { GridLabelContainers } from "./model/grid/GridTextHelper.js";
// import healpixGridSingleton from './model/grid/HealpixGridSingleton.js'
// import equatorialGridSingleton from './model/grid/EquatorialGrid.js'
type GL2WithViewport = WebGL2RenderingContext;
// & {
//   viewportWidth: number
//   viewportHeight: number
// }

/** Presentation metadata for a table-backed astronomy overlay. */
export interface AstroTableLayerOptions {
  name: string;
  description?: string;
  providerUrl?: string;
  /** When false, create and populate without displaying the overlay. */
  visible?: boolean;
}

export type AstroViewerOptions = {
  gridLabelContainers?: GridLabelContainers;
};

export class AstroViewer {
  private astroSphere!: AstroSphere;
  private stateManager!: ViewerStateManager;
  private canvas!: HTMLCanvasElement;
  private webgl!: GL2WithViewport;
  private rafId: number | null = null;
  private webglContextList: Map<string, GL2WithViewport> = new Map<
    string,
    GL2WithViewport
  >();
  private viewfinderEl: HTMLDivElement | null = null;
  private viewfinderVisible = bootSetup.showViewfinder;
  private viewfinderColor = "rgba(75,148,226,0.68)";
  private options: AstroViewerOptions = {};
  private hipsFades = new Map<HiPS, { cancel: () => void }>();
  private earthFades = new Map<string, { cancel: () => void }>();

  private cancelHiPSFade(hips: HiPS): void {
    this.hipsFades.get(hips)?.cancel();
  }

  private cancelAllHiPSFades(): void {
    for (const fade of [...this.hipsFades.values()]) fade.cancel();
  }

  private cancelEarthFade(key: string): void {
    this.earthFades.get(key)?.cancel();
  }

  private cancelAllEarthFades(): void {
    for (const fade of [...this.earthFades.values()]) fade.cancel();
  }

  private fadeEarthOpacity(
    key: string,
    initialOpacity: number,
    targetOpacity: number,
    durationMs: number,
    applyOpacity: (opacity: number) => void,
  ): Promise<void> {
    this.cancelEarthFade(key);
    if (durationMs === 0 || initialOpacity === targetOpacity) {
      applyOpacity(targetOpacity);
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      let frameId: number | undefined;
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        if (frameId !== undefined) cancelAnimationFrame(frameId);
        if (this.earthFades.get(key) === fade) this.earthFades.delete(key);
        resolve();
      };
      const fade = { cancel: finish };
      this.earthFades.set(key, fade);
      let start: number | undefined;
      const tick = (now: number) => {
        if (finished) return;
        if (start === undefined) start = now;
        const t = Math.min(1, (now - start) / durationMs);
        const eased = t * t * (3 - 2 * t);
        applyOpacity(initialOpacity + (targetOpacity - initialOpacity) * eased);
        if (t === 1) finish();
        else frameId = requestAnimationFrame(tick);
      };
      frameId = requestAnimationFrame(tick);
    });
  }

  // API
  run(): number {
    return this.tick();
  }

  // Named runtime snapshots (astronomy only).
  saveState(name: string): void {
    this.stateManager.saveState(name);
  }

  getStateNames(): string[] {
    return this.stateManager.getStateNames();
  }

  hasState(name: string): boolean {
    return this.stateManager.hasState(name);
  }

  restoreState(name: string): Promise<void> {
    // A restored HiPS stack contains new instances; old animations must stop.
    if (this.hasState(name)) {
      this.cancelAllHiPSFades();
      this.cancelAllEarthFades();
    }
    return this.stateManager.restoreState(name);
  }

  deleteState(name: string): boolean {
    return this.stateManager.deleteState(name);
  }

  clearStates(): void {
    this.stateManager.clearStates();
  }

  // CATALOGUES
  createCatalogue(
    catalogueName: string,
    catalogueDescription: string,
    providerUrl: string,
    metadataManager: MetadataManager,
  ): CatalogueGL {
    return new CatalogueGL(
      catalogueName,
      catalogueDescription,
      providerUrl,
      metadataManager,
      this.webgl,
      this.astroSphere.healpixGrid.visibleTilesManager,
    );
  }

  /** Create, populate and optionally display a catalogue from normalized tabular data. */
  addCatalogue(table: AstroTable, options: AstroTableLayerOptions): CatalogueGL {
    const catalogue = this.createCatalogue(
      options.name,
      options.description ?? "",
      options.providerUrl ?? "",
      new MetadataManager(table.columns),
    );
    catalogue.addSources(table.rows, table.columns);
    if (options.visible !== false) this.showCatalogue(catalogue);
    return catalogue;
  }

  showCatalogue(catalogue: CatalogueGL) {
    this.astroSphere.showCatalogue(catalogue);
  }

  hideCatalogue(catalogue: CatalogueGL, isVisible: boolean) {
    catalogue.setIsVisible(isVisible);
  }

  deleteCatalogue(catalogue: CatalogueGL) {
    this.astroSphere.deleteCatalogue(catalogue);
    this.stateManager.onSceneResourcesChanged();
  }

  changeCatalogueRA(catalogue: CatalogueGL, raColumnName: string): CatalogueGL {
    catalogue.changeMetaRA(raColumnName);
    // catalogue.catalogueProps.changeCatalogueMetaRA(raColumnName)
    return catalogue;
  }

  changeCatalogueDec(
    catalogue: CatalogueGL,
    decColumnName: string,
  ): CatalogueGL {
    catalogue.changeMetaDec(decColumnName);
    // catalogue.catalogueProps.changeCatalogueMetaDec(decColumnName)
    return catalogue;
  }

  changeCatalogueColor(catalogue: CatalogueGL, hexColor: string): CatalogueGL {
    catalogue.changeColor(hexColor);
    // catalogue.catalogueProps.changeColor(hexColor)
    return catalogue;
  }

  setCatalogueShapeHue(
    catalogue: CatalogueGL,
    metadataColumnName: string,
  ): CatalogueGL {
    catalogue.changeMetaShapeHue(metadataColumnName);
    return catalogue;
  }

  setCatalogueShapeSize(
    catalogue: CatalogueGL,
    metadataColumnName: string,
  ): CatalogueGL {
    catalogue.changeMetaShapeSize(metadataColumnName);
    return catalogue;
  }

  //FOOTPRINT
  createFootprintSet(
    footprintSetName: string,
    footprintSetDescription: string,
    providerUrl: string,
    metadataManager: MetadataManager,
  ): FootprintSetGL {
    return new FootprintSetGL(
      footprintSetName,
      footprintSetDescription,
      providerUrl,
      metadataManager,
      this.webgl,
    );
  }

  /** Create, populate and optionally display footprints from normalized tabular data. */
  addFootprintSet(table: AstroTable, options: AstroTableLayerOptions): FootprintSetGL {
    const footprintSet = this.createFootprintSet(
      options.name,
      options.description ?? "",
      options.providerUrl ?? "",
      new MetadataManager(table.columns),
    );
    footprintSet.addFootprints(table.rows, table.columns);
    if (options.visible !== false) this.showFootprintSet(footprintSet);
    return footprintSet;
  }

  showFootprintSet(footprintSet: FootprintSetGL) {
    this.astroSphere.showFootprintSet(footprintSet);
  }

  hideFootprintSet(footprintSet: FootprintSetGL, isVisible: boolean) {
    footprintSet.setIsVisible(isVisible);
  }

  deleteFootprintSet(footprintSet: FootprintSetGL) {
    this.astroSphere.deleteFootprintSet(footprintSet);
    this.stateManager.onSceneResourcesChanged();
  }

  // TERRA OVERLAYS
  createTerraPointSet(
    pointSetName: string,
    pointSetDescription: string,
    providerUrl: string,
    metadataManager: MetadataManager,
  ): TerraPointSetGL {
    return new TerraPointSetGL(
      pointSetName,
      pointSetDescription,
      providerUrl,
      metadataManager,
      this.webgl,
      this.astroSphere.healpixGrid.visibleTilesManager,
    );
  }

  /** Create, populate and optionally display Earth points from normalized tabular data. */
  addTerraPointSet(
    table: AstroTable,
    options: AstroTableLayerOptions,
  ): TerraPointSetGL {
    const pointSet = this.createTerraPointSet(
      options.name,
      options.description ?? "",
      options.providerUrl ?? "",
      new MetadataManager(table.columns),
    );
    pointSet.addSources(table.rows, table.columns);
    if (options.visible !== false) this.showTerraPointSet(pointSet);
    return pointSet;
  }

  showTerraPointSet(pointSet: TerraPointSetGL) {
    this.astroSphere.showTerraPointSet(pointSet);
  }

  hideTerraPointSet(pointSet: TerraPointSetGL, isVisible: boolean) {
    pointSet.setIsVisible(isVisible);
  }

  deleteTerraPointSet(pointSet: TerraPointSetGL) {
    this.astroSphere.deleteTerraPointSet(pointSet);
    this.stateManager.onSceneResourcesChanged();
  }

  createTerraFootprintSet(
    footprintSetName: string,
    footprintSetDescription: string,
    providerUrl: string,
    metadataManager: MetadataManager,
  ): TerraFootprintSetGL {
    return new TerraFootprintSetGL(
      footprintSetName,
      footprintSetDescription,
      providerUrl,
      metadataManager,
      this.webgl,
    );
  }

  /** Create, populate and optionally display Earth footprints from normalized tabular data. */
  addTerraFootprintSet(
    table: AstroTable,
    options: AstroTableLayerOptions,
  ): TerraFootprintSetGL {
    const footprintSet = this.createTerraFootprintSet(
      options.name,
      options.description ?? "",
      options.providerUrl ?? "",
      new MetadataManager(table.columns),
    );
    footprintSet.addFootprints(table.rows, table.columns);
    if (options.visible !== false) this.showTerraFootprintSet(footprintSet);
    return footprintSet;
  }

  showTerraFootprintSet(footprintSet: TerraFootprintSetGL) {
    this.astroSphere.showTerraFootprintSet(footprintSet);
  }

  hideTerraFootprintSet(footprintSet: TerraFootprintSetGL, isVisible: boolean) {
    footprintSet.setIsVisible(isVisible);
  }

  deleteTerraFootprintSet(footprintSet: TerraFootprintSetGL) {
    this.astroSphere.deleteTerraFootprintSet(footprintSet);
    this.stateManager.onSceneResourcesChanged();
  }

  createTerraPolylineSet(
    polylineSetName: string,
    polylineSetDescription: string,
    providerUrl: string,
    metadataManager: MetadataManager,
  ): TerraPolylineSetGL {
    return new TerraPolylineSetGL(
      polylineSetName,
      polylineSetDescription,
      providerUrl,
      metadataManager,
      this.webgl,
    );
  }

  showTerraPolylineSet(polylineSet: TerraPolylineSetGL) {
    this.astroSphere.showPolylineSet(polylineSet);
  }

  hideTerraPolylineSet(polylineSet: TerraPolylineSetGL, isVisible: boolean) {
    polylineSet.setIsVisible(isVisible);
  }

  deleteTerraPolylineSet(polylineSet: TerraPolylineSetGL) {
    this.astroSphere.deletePolylineSet(polylineSet);
  }

  changeTerraPolylineSetColor(
    polylineSet: TerraPolylineSetGL,
    hexColor: string,
  ): TerraPolylineSetGL {
    polylineSet.changeColor(hexColor);
    return polylineSet;
  }

  createSensorCone(options: SensorConeOptions): SensorConeGL {
    return new SensorConeGL(options, this.webgl);
  }

  showSensorCone(sensorCone: SensorConeGL) {
    this.astroSphere.showSensorCone(sensorCone);
  }

  hideSensorCone(sensorCone: SensorConeGL, isVisible: boolean) {
    sensorCone.setIsVisible(isVisible);
  }

  deleteSensorCone(sensorCone: SensorConeGL) {
    this.astroSphere.deleteSensorCone(sensorCone);
  }

  createSatelliteObject(options: SatelliteObjectOptions): SatelliteObjectGL {
    return new SatelliteObjectGL(options, this.webgl);
  }

  showSatelliteObject(satelliteObject: SatelliteObjectGL) {
    this.astroSphere.showSatelliteObject(satelliteObject);
  }

  hideSatelliteObject(satelliteObject: SatelliteObjectGL, isVisible: boolean) {
    satelliteObject.setIsVisible(isVisible);
  }

  deleteSatelliteObject(satelliteObject: SatelliteObjectGL) {
    this.astroSphere.deleteSatelliteObject(satelliteObject);
  }

  changeFootprintSetColor(footprintSet: FootprintSetGL, hexColor: string) {
    // footprintSet.footprintsetProps.changeColor(hexColor)
    footprintSet.changeColor(hexColor);
  }

  getHoveredFootprints(): HoveredFootprintDetail[] {
    return this.astroSphere.getHoveredFootprints();
  }

  // HIPS
  getDefaultHiPSURL(): string {
    return bootSetup.defaultHipsUrl;
  }

  setActiveDomain(domain: ViewerDomain): void {
    this.astroSphere.setActiveDomain(domain);
  }

  getActiveDomain(): ViewerDomain {
    return this.astroSphere.activeDomain;
  }

  activateHiPS(hipsDescriptor: HiPSDescriptor): void {
    this.cancelAllHiPSFades();
    this.astroSphere.activateHiPS(hipsDescriptor);
  }

  activateXYZ(config: XYZLayerConfig): void {
    this.astroSphere.activateXYZ(config);
  }

  activateXYZ2(config: XYZLayerConfig & { name?: string }): void {
    this.cancelEarthFade("base");
    const descriptor = new XYZMapDescriptor(
      config.name ?? "XYZ Earth2 Layer",
      config.urlTemplate,
      config.minZoom ?? 0,
      config.maxZoom ?? 8,
      config.segmentsPerSide ?? 48,
      config.maxCachedTiles ?? 384,
      8,
      config.urlResolver,
    );
    this.astroSphere.activateXYZ2(descriptor);
  }

  activateWMTS(config: WMTSLayerConfig): void {
    this.cancelEarthFade("base");
    this.astroSphere.activateWMTS(config);
  }

  addXYZRasterOverlay(config: XYZLayerConfig & { name?: string }): EarthRasterOverlayInfo {
    const descriptor = new XYZMapDescriptor(
      config.name ?? "XYZ Earth Raster Overlay",
      config.urlTemplate,
      config.minZoom ?? 0,
      config.maxZoom ?? 8,
      config.segmentsPerSide ?? 48,
      config.maxCachedTiles ?? 384,
      8,
      config.urlResolver,
    );
    return this.astroSphere.addXYZRasterOverlay(descriptor);
  }

  addWMTSRasterOverlay(config: WMTSLayerConfig): EarthRasterOverlayInfo {
    return this.astroSphere.addWMTSRasterOverlay(config);
  }

  getEarthRasterOverlays(): EarthRasterOverlayInfo[] {
    return this.astroSphere.getEarthRasterOverlays();
  }

  setEarthRasterOverlayOpacity(id: string, opacity: number): void {
    this.cancelEarthFade(`overlay:${id}`);
    this.astroSphere.setEarthRasterOverlayOpacity(id, opacity);
  }

  setEarthBaseMapOpacity(opacity: number): void {
    this.cancelEarthFade("base");
    this.astroSphere.setEarthBaseMapOpacity(opacity);
  }

  getEarthBaseMapOpacity(): number | null {
    return this.astroSphere.getEarthBaseMapOpacity();
  }

  fadeEarthBaseMapOpacity(
    targetOpacity: number,
    durationMs = 1400,
  ): Promise<void> {
    if (!Number.isFinite(targetOpacity) || targetOpacity < 0 || targetOpacity > 1) {
      return Promise.reject(new RangeError("Earth opacity must be between 0 and 1."));
    }
    if (!Number.isFinite(durationMs) || durationMs < 0) {
      return Promise.reject(new RangeError("Fade duration must be non-negative."));
    }
    const initialOpacity = this.astroSphere.getEarthBaseMapOpacity();
    if (initialOpacity === null) {
      return Promise.reject(new Error("No active Earth base map."));
    }
    return this.fadeEarthOpacity(
      "base",
      initialOpacity,
      targetOpacity,
      durationMs,
      (opacity) => this.astroSphere.setEarthBaseMapOpacity(opacity),
    );
  }

  fadeEarthRasterOverlayOpacity(
    id: string,
    targetOpacity: number,
    durationMs = 1400,
  ): Promise<void> {
    if (!Number.isFinite(targetOpacity) || targetOpacity < 0 || targetOpacity > 1) {
      return Promise.reject(new RangeError("Earth opacity must be between 0 and 1."));
    }
    if (!Number.isFinite(durationMs) || durationMs < 0) {
      return Promise.reject(new RangeError("Fade duration must be non-negative."));
    }
    const overlay = this.getEarthRasterOverlays().find((entry) => entry.id === id);
    if (!overlay) {
      return Promise.reject(new Error(`Unknown Earth raster overlay: ${id}`));
    }
    return this.fadeEarthOpacity(
      `overlay:${id}`,
      overlay.opacity,
      targetOpacity,
      durationMs,
      (opacity) => this.astroSphere.setEarthRasterOverlayOpacity(id, opacity),
    );
  }

  transitionToXYZ(
    config: XYZLayerConfig & { name?: string },
    options: { durationMs?: number; signal?: AbortSignal } = {},
  ): Promise<void> {
    return this.transitionEarthBaseMap(() => this.activateXYZ2(config), options);
  }

  transitionToWMTS(
    config: WMTSLayerConfig,
    options: { durationMs?: number; signal?: AbortSignal } = {},
  ): Promise<void> {
    return this.transitionEarthBaseMap(() => this.activateWMTS(config), options);
  }

  private async transitionEarthBaseMap(
    activate: () => void,
    options: { durationMs?: number; signal?: AbortSignal },
  ): Promise<void> {
    const { durationMs = 1400, signal } = options;
    if (!Number.isFinite(durationMs) || durationMs < 0) {
      throw new RangeError("Transition duration must be non-negative.");
    }
    if (signal?.aborted) {
      throw new DOMException("Earth transition aborted", "AbortError");
    }

    const cancel = () => this.cancelEarthFade("base");
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      const hasBaseMap = this.astroSphere.getEarthBaseMapOpacity() !== null;
      const fadeOutDuration = hasBaseMap ? durationMs / 2 : 0;
      if (hasBaseMap) {
        await this.fadeEarthBaseMapOpacity(0, fadeOutDuration);
      }
      if (signal?.aborted) {
        throw new DOMException("Earth transition aborted", "AbortError");
      }

      activate();
      this.setEarthBaseMapOpacity(0);
      await this.fadeEarthBaseMapOpacity(1, durationMs - fadeOutDuration);
      if (signal?.aborted) {
        throw new DOMException("Earth transition aborted", "AbortError");
      }
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }

  setEarthRasterOverlayVisible(id: string, visible: boolean): void {
    this.astroSphere.setEarthRasterOverlayVisible(id, visible);
  }

  removeEarthRasterOverlay(id: string): void {
    this.cancelEarthFade(`overlay:${id}`);
    this.astroSphere.removeEarthRasterOverlay(id);
  }

  removeAllEarthRasterOverlays(): void {
    for (const key of [...this.earthFades.keys()]) {
      if (key.startsWith("overlay:")) this.cancelEarthFade(key);
    }
    this.astroSphere.removeAllEarthRasterOverlays();
  }

  activateMeshHiPS(config: MeshHiPSConfig): void {
    this.astroSphere.activateMeshHiPS(new MeshHiPSDescriptor(config));
  }

  /** Opt-in physical 1x inspection; diagnostic metadata requires explicit consent. */
  setMeshHiPSOrbitMode(enabled: boolean, allowDiagnostic = false): void {
    this.astroSphere.setMeshHiPSOrbitMode(enabled, allowDiagnostic);
  }

  setMeshHiPSOrbitOrientation(azimuthDeg: number, inclinationDeg: number): void {
    this.astroSphere.setMeshHiPSOrbitOrientation(azimuthDeg, inclinationDeg);
  }

  setMeshHiPSOrbitDistance(distanceMeters: number): void {
    this.astroSphere.setMeshHiPSOrbitDistance(distanceMeters);
  }

  getMeshHiPSOrbitTarget(): MeshHiPSOrbitTarget | null {
    return this.astroSphere.getMeshHiPSOrbitTarget();
  }

  setMeshHiPSOrbitTarget(longitude: number, latitude: number, altitudeMeters = 0): void {
    this.astroSphere.setMeshHiPSOrbitTarget(longitude, latitude, altitudeMeters);
  }

  setMeshHiPSOrbitTargetSelection(enabled: boolean, mode?: MeshHiPSOrbitPickMode): void {
    this.astroSphere.setMeshHiPSOrbitTargetSelection(enabled, mode);
  }

  getMeshHiPSOrbitStats(): MeshHiPSOrbitStats | null {
    return this.astroSphere.getMeshHiPSOrbitStats();
  }

  setMeshHiPSVerticalExaggeration(factor: number): void {
    this.astroSphere.setMeshHiPSVerticalExaggeration(factor);
  }

  getMeshHiPSVerticalExaggeration(): number {
    return this.astroSphere.getMeshHiPSVerticalExaggeration();
  }

  setMeshHiPSColor(color: [number, number, number, number]): void {
    this.astroSphere.setMeshHiPSColor(color);
  }

  setMeshHiPSWireframe(wireframe: boolean): void {
    this.astroSphere.setMeshHiPSWireframe(wireframe);
  }

  setMeshHiPSRadialNormalsForDiagnostics(enabled: boolean): void {
    this.astroSphere.setMeshHiPSRadialNormalsForDiagnostics(enabled);
  }

  setMeshHiPSGeometricNormalsForDiagnostics(enabled: boolean): void {
    this.astroSphere.setMeshHiPSGeometricNormalsForDiagnostics(enabled);
  }

  setXYZMaxConcurrentRequests(value: number): void {
    xyzTileRequestScheduler.setMaxConcurrent(value);
  }

  getXYZMaxConcurrentRequests(): number {
    return xyzTileRequestScheduler.getMaxConcurrent();
  }

  getXYZDebugStats(): XYZDebugStats {
    return this.astroSphere.getXYZDebugStats();
  }

  getHiPSDebugStats(): HiPSDebugStats | null {
    return this.astroSphere.getHiPSDebugStats();
  }

  getMeshHiPSDebugStats(): MeshHiPSDebugStats | null {
    return this.astroSphere.getMeshHiPSDebugStats();
  }

  async loadHiPS(baseUrl: string): Promise<string> {
    const hipsUrl = baseUrl.endsWith("/") ? baseUrl : baseUrl + "/";
    const resp = await fetch(hipsUrl + "properties");
    if (!resp.ok) throw new Error(`HTTP ${resp.status} fetching properties`);
    const propsText = await resp.text();
    const desc = new HiPSDescriptor(propsText, hipsUrl);
    this.activateHiPS(desc);
    return desc.surveyName;
    // this.activateHiPS(desc);
  }

  async loadMeshHiPS(
    baseUrl: string,
    config: Omit<MeshHiPSConfig, "baseUrl"> = {},
  ): Promise<string> {
    const meshHiPSUrl = baseUrl.endsWith("/") ? baseUrl : baseUrl + "/";
    let propsText = "";
    const resp = await fetch(meshHiPSUrl + "properties");
    if (resp.ok) {
      propsText = await resp.text();
    } else {
      const jsonResp = await fetch(meshHiPSUrl + "properties.json");
      if (!jsonResp.ok)
        throw new Error(`HTTP ${jsonResp.status} fetching MeshHiPS properties`);
      const json = await jsonResp.json();
      propsText = Object.entries(json)
        .map(([key, value]) => `${key}=${String(value)}`)
        .join("\n");
    }
    const desc = new MeshHiPSDescriptor(
      { ...config, baseUrl: meshHiPSUrl },
      propsText,
    );
    this.astroSphere.activateMeshHiPS(desc);
    return desc.name;
  }

  setActiveHiPS(hips: HiPS): void {
    this.astroSphere.setActiveHiPS(hips);
  }

  setHiPSOpacity(hips: HiPS, opacity: number): void {
    this.cancelHiPSFade(hips);
    this.astroSphere.setHiPSOpacity(hips, opacity);
  }

  /** Animate an active HiPS layer from its current opacity to the target.
   * A new fade or a manual opacity change cancels the previous fade.
   * Cancelled fades resolve early; removed/restored layers are never updated.
   */
  fadeHiPSOpacity(hips: HiPS, targetOpacity: number, durationMs = 2500): Promise<void> {
    if (!Number.isFinite(targetOpacity) || targetOpacity < 0 || targetOpacity > 1) {
      return Promise.reject(new RangeError("HiPS opacity must be between 0 and 1."));
    }
    if (!Number.isFinite(durationMs) || durationMs < 0) {
      return Promise.reject(new RangeError("Fade duration must be non-negative."));
    }

    this.cancelHiPSFade(hips);
    // Validate membership before scheduling any frames.
    try {
      this.astroSphere.setHiPSOpacity(hips, hips.opacity);
    } catch (error) {
      return Promise.reject(error);
    }
    if (durationMs === 0 || hips.opacity === targetOpacity) {
      this.astroSphere.setHiPSOpacity(hips, targetOpacity);
      return Promise.resolve();
    }

    const initialOpacity = hips.opacity;
    return new Promise<void>((resolve) => {
      let frameId: number | undefined;
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        if (frameId !== undefined) cancelAnimationFrame(frameId);
        if (this.hipsFades.get(hips) === fade) this.hipsFades.delete(hips);
        resolve();
      };
      const fade = { cancel: finish };
      this.hipsFades.set(hips, fade);
      let start: number | undefined;
      const tick = (now: number) => {
        if (finished) return;
        if (start === undefined) start = now;
        const t = Math.min(1, (now - start) / durationMs);
        const eased = t * t * (3 - 2 * t);
        this.astroSphere.setHiPSOpacity(hips, initialOpacity + (targetOpacity - initialOpacity) * eased);
        if (t === 1) finish();
        else frameId = requestAnimationFrame(tick);
      };
      frameId = requestAnimationFrame(tick);
    });
  }

  /**
   * Crossfade between two already-added HiPS layers.
   * This controls opacity only; callers remain responsible for survey loading
   * and tile readiness. Cancellation leaves the incoming layer hidden.
   */
  async transitionToHiPS(
    next: HiPS,
    options: {
      previous?: HiPS | null;
      durationMs?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<void> {
    const { previous = this.getActiveHiPS(), durationMs = 1400, signal } = options;
    if (signal?.aborted) throw new DOMException("HiPS transition aborted", "AbortError");
    if (!Number.isFinite(durationMs) || durationMs < 0) {
      throw new RangeError("Transition duration must be non-negative.");
    }
    if (previous === next) {
      this.setActiveHiPS(next);
      this.setHiPSOpacity(next, 1);
      return;
    }
    this.setHiPSOpacity(next, 0);
    this.setActiveHiPS(next);
    const cancel = () => {
      this.cancelHiPSFade(next);
      if (previous) this.cancelHiPSFade(previous);
    };
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      await Promise.all([
        this.fadeHiPSOpacity(next, 1, durationMs),
        ...(previous ? [this.fadeHiPSOpacity(previous, 0, durationMs)] : []),
      ]);
      if (signal?.aborted) {
        this.setHiPSOpacity(next, 0);
        if (previous) this.setHiPSOpacity(previous, 1);
        throw new DOMException("HiPS transition aborted", "AbortError");
      }
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }

  changeColorMap(colorMapName: ColorMapName) {
    const colorMap = ColorMaps[colorMapName];
    this.astroSphere.changeColorMap(colorMap);
  }

  changeCustomColorMap(colorMap: ColorMap) {
    this.astroSphere.changeColorMap(colorMap);
  }

  addHiPS(hipsDescriptor: HiPSDescriptor): HiPS {
    return this.astroSphere.addHiPS(hipsDescriptor);
  }

  async addHiPSFromUrl(baseUrl: string): Promise<HiPS> {
    const hipsUrl = baseUrl.endsWith("/") ? baseUrl : baseUrl + "/";

    const resp = await fetch(hipsUrl + "properties");

    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} fetching properties`);
    }

    const propsText = await resp.text();
    const desc = new HiPSDescriptor(propsText, hipsUrl);

    return this.astroSphere.addHiPS(desc);
  }

  removeHiPS(hips: HiPS): void {
    this.cancelHiPSFade(hips);
    this.astroSphere.removeHiPS(hips);
  }

  removeAllHiPS(): void {
    this.cancelAllHiPSFades();
    this.astroSphere.removeAllHiPS();
  }

  getActiveHiPSLayers(): readonly HiPS[] {
    return this.astroSphere.activeHiPSLayers;
  }

  getActiveHiPS(): HiPS | null {
    return this.astroSphere.activeHiPS;
  }

  changeHiPSFormat(format: string): void {
    this.astroSphere.changeHiPSFormat(format);
  }

  setHiPSFITSScaleFunction(
    scaleFunction: HiPSFITSScaleFunction,
    scaleParam?: number,
  ): void {
    this.astroSphere.setHiPSFITSScaleFunction(scaleFunction, scaleParam);
  }

  getActiveHiPSFITSStretch(): HiPSFITSStretch | null {
    return this.astroSphere.getActiveHiPSFITSStretch();
  }

  setHiPSFITSRangeMode(rangeMode: HiPSFITSRangeMode): void {
    this.astroSphere.setHiPSFITSRangeMode(rangeMode);
  }

  getActiveHiPSFormats(): readonly string[] {
    return this.astroSphere.activeHiPS?.availableFormats ?? [];
  }

  getActiveXYZ(): XYZMap | null {
    return this.astroSphere.activeXYZ;
  }

  // Camera: GOTOs and COORDS
  setCamera(camera: Camera) {
    this.astroSphere.setCamera(camera);
  }

  setCameraPosition(pos: [number, number, number]) {
    this.astroSphere.setCameraPosition(pos);
  }

  setCameraMatrix(viewMatrix: Float32Array) {
    this.astroSphere.setCameraMatrix(viewMatrix);
  }

  restoreAstroViewerState(detail: CameraChangedDetail, applyColorMap: boolean) {
    this.astroSphere.applyFullCameraState(detail, applyColorMap);
  }

  getCurrentAstroViewerStatus(): CameraChangedDetail | null {
    return this.astroSphere.getCurrentStatus();
  }

  goTo(raDeg: number, decDeg: number): void {
    // console.log(`AstroViewer.goTo goto(${raDeg}, ${decDeg})`)
    this.astroSphere.goTo(raDeg, decDeg);
  }

  flyTo(raDeg: number, decDeg: number, durationMs = 1200): Promise<void> {
    return this.astroSphere.flyTo(raDeg, decDeg, durationMs);
  }

  /** Rotate continuously around Earth's longitude while preserving latitude. */
  rotateEarthLongitude(
    deltaLongitudeDeg: number,
    durationMs = 12000,
  ): Promise<void> {
    return this.astroSphere.rotateEarthLongitude(
      deltaLongitudeDeg,
      durationMs,
    );
  }

  getActiveCoordinateMode(): "equatorial" | "galactic" | "lonlat" {
    return this.astroSphere.getActiveCoordinateMode();
  }

  getCenterCoordinates(): PointCoordinates | undefined {
    return this.astroSphere.getCentralPointCoordinates();
  }

  getCoordinatesFromMouse(): PointCoordinates | undefined {
    return this.astroSphere.getLastMousePointCoordinates();
  }

  // GRIDs
  setModelMatrix(modelMatrix: ReadonlyMat4) {
    this.astroSphere.healpixGrid.setModelMatrix(modelMatrix);
  }
  toggleHealpixGrid() {
    // healpixGridSingleton.toggleShowGrid()
    this.astroSphere.healpixGrid.toggleShowGrid();
  }

  isHealpixGridVisible(): boolean {
    // return healpixGridSingleton.isVisible()
    return this.astroSphere.healpixGrid.isVisible();
  }

  toggleEquatorialGrid() {
    // equatorialGridSingleton.toggleShowGrid()
    return this.astroSphere.equatorialGrid.toggleShowGrid();
  }

  isEquatorialGridVisible(): boolean {
    // return equatorialGridSingleton.isVisible()
    return this.astroSphere.equatorialGrid.isVisible();
  }

  toggleLonLatGrid(): boolean {
    return this.astroSphere.toggleLonLatGrid();
  }

  isLonLatGridVisible(): boolean {
    return this.astroSphere.isLonLatGridVisible();
  }

  setEastWestRotationLocked(locked: boolean): void {
    this.astroSphere.setEastWestRotationLocked(locked);
  }

  isEastWestRotationLocked(): boolean {
    return this.astroSphere.isEastWestRotationLocked();
  }

  setNorthSouthRotationLocked(locked: boolean): void {
    this.astroSphere.setNorthSouthRotationLocked(locked);
  }

  isNorthSouthRotationLocked(): boolean {
    return this.astroSphere.isNorthSouthRotationLocked();
  }

  resetAxesOrientation(): void {
    this.astroSphere.resetAxesOrientation();
  }

  setKeepCameraNorthUp(enabled: boolean): void {
    this.astroSphere.setKeepCameraNorthUp(enabled);
  }

  isKeepCameraNorthUp(): boolean {
    return this.astroSphere.isKeepCameraNorthUp();
  }

  // FOV
  getFoV(): SphereFoV {
    return this.astroSphere.getFoV();
  }

  getFoVPolygon(): Point[] {
    return this.astroSphere.getFoVPolygon();
  }

  setFoV(deg: number): void {
    this.astroSphere.setFoV(deg);
  }

  flyToFoV(deg: number, durationMs = 1200): Promise<void> {
    return this.astroSphere.flyToFoV(deg, durationMs);
  }

  zoomIn(steps = 1, durationMs = 500): Promise<void> {
    return this.astroSphere.zoomIn(steps, durationMs);
  }

  zoomOut(steps = 1, durationMs = 500): Promise<void> {
    return this.astroSphere.zoomOut(steps, durationMs);
  }

  /** @deprecated Use setFoV(). */
  changeFoV(deg: number): void {
    this.setFoV(deg);
  }

  /** @deprecated Use setFoV(). */
  changeFoV2(deg: number): void {
    this.setFoV(deg);
  }

  /** @deprecated Use setFoV(). */
  changeFoV3(deg: number): void {
    this.setFoV(deg);
  }

  getInsideSphere(): boolean {
    return this.astroSphere.getInsideSphere();
  }

  toggleInsideSphere() {
    this.astroSphere.toggleInsideSphere();
  }

  toggleViewfinder(): boolean {
    this.viewfinderVisible = !this.viewfinderVisible;
    this.syncViewfinderVisibility();
    return this.viewfinderVisible;
  }

  setViewfinderVisible(visible: boolean): void {
    this.viewfinderVisible = visible;
    this.syncViewfinderVisibility();
  }

  isViewfinderVisible(): boolean {
    return this.viewfinderVisible;
  }

  setViewfinderColor(color: string): void {
    this.viewfinderColor = color;
    this.syncViewfinderColor();
  }

  getViewfinderColor(): string {
    return this.viewfinderColor;
  }

  setRotationSensitivity(value: number): void {
    this.astroSphere.setCameraRotationSensitivity(value);
  }

  getRotationSensitivity(): number {
    return this.astroSphere.getCameraRotationSensitivity();
  }

  setZoomSensitivity(value: number): void {
    this.astroSphere.setZoomSensitivity(value);
  }

  getZoomSensitivity(): number {
    return this.astroSphere.getZoomSensitivity();
  }

  // Internal
  constructor(canvasEl: HTMLCanvasElement, options: AstroViewerOptions = {}) {
    this.options = options;
    this.init(canvasEl);
    this.webglContextList = new Map<string, GL2WithViewport>();
  }

  private init(canvasEl: HTMLCanvasElement): void {
    console.log("init webgl");
    this.canvas = canvasEl;
    this.initViewfinder();

    const gl = this.canvas.getContext("webgl2", { alpha: false });
    if (!gl) {
      alert("Could not initialise WebGL, sorry :-(");
      throw new Error("WebGL2 not available");
    }

    // Extend with custom fields used elsewhere
    this.webgl = gl as GL2WithViewport;
    // this.webgl.viewportWidth = this.canvas.width
    // this.webgl.viewportHeight = this.canvas.height

    try {
      // 1/255 = 0.00392156862
      this.webgl.clearColor(
        0 * 0.00392156862,
        16 * 0.00392156862,
        50 * 0.00392156862,
        0.7,
      );
    } catch (e) {
      console.log("Error instantiating WebGL context");
    }

    this.initListeners();
    // ; (global as any).gl = this.webgl
    this.astroSphere = new AstroSphere(this.canvas, this.webgl, {
      gridLabelContainers: this.options.gridLabelContainers,
    });
    this.stateManager = new ViewerStateManager(this.astroSphere);
  }

  private initViewfinder(): void {
    const parent = this.canvas.parentElement;
    if (!parent) return;

    if (window.getComputedStyle(parent).position === "static") {
      parent.style.position = "relative";
    }

    const viewfinder = document.createElement("div");
    viewfinder.setAttribute("data-astro-viewfinder", "true");
    viewfinder.setAttribute("aria-hidden", "true");
    viewfinder.style.position = "absolute";
    viewfinder.style.left = "50%";
    viewfinder.style.top = "50%";
    viewfinder.style.width = "44px";
    viewfinder.style.height = "44px";
    viewfinder.style.transform = "translate(-50%, -50%)";
    viewfinder.style.pointerEvents = "none";
    viewfinder.style.zIndex = "1";
    viewfinder.style.boxSizing = "border-box";

    const segments: Array<{
      left?: string;
      right?: string;
      top?: string;
      bottom?: string;
      width: string;
      height: string;
      transform: string;
    }> = [
      {
        left: "50%",
        top: "7px",
        width: "1px",
        height: "11px",
        transform: "translateX(-50%)",
      },
      {
        left: "50%",
        bottom: "7px",
        width: "1px",
        height: "11px",
        transform: "translateX(-50%)",
      },
      {
        left: "7px",
        top: "50%",
        width: "11px",
        height: "1px",
        transform: "translateY(-50%)",
      },
      {
        right: "7px",
        top: "50%",
        width: "11px",
        height: "1px",
        transform: "translateY(-50%)",
      },
    ];

    for (const segmentDef of segments) {
      const segment = document.createElement("div");
      segment.style.position = "absolute";
      segment.style.left = segmentDef.left ?? "auto";
      segment.style.right = segmentDef.right ?? "auto";
      segment.style.top = segmentDef.top ?? "auto";
      segment.style.bottom = segmentDef.bottom ?? "auto";
      segment.style.width = segmentDef.width;
      segment.style.height = segmentDef.height;
      segment.style.transform = segmentDef.transform;
      segment.style.background = "currentColor";
      segment.style.borderRadius = "999px";
      segment.style.boxShadow = "0 0 0 1px rgba(0, 0, 0, 0.14)";
      viewfinder.appendChild(segment);
    }
    parent.appendChild(viewfinder);

    this.viewfinderEl = viewfinder;
    this.syncViewfinderVisibility();
    this.syncViewfinderColor();
  }

  private syncViewfinderVisibility(): void {
    if (!this.viewfinderEl) return;
    this.viewfinderEl.style.display = this.viewfinderVisible ? "block" : "none";
  }

  private syncViewfinderColor(): void {
    if (!this.viewfinderEl) return;
    this.viewfinderEl.style.color = this.viewfinderColor;
  }

  private initListeners(): void {
    console.log("inside initListeners");

    const resizeCanvas = () => {
      console.log("[resizeCanvas]");

      const rect = this.canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const newWidth = Math.max(1, Math.floor(rect.width * dpr));
      const newHeight = Math.max(1, Math.floor(rect.height * dpr));

      if (this.canvas.width !== newWidth || this.canvas.height !== newHeight) {
        this.canvas.width = newWidth;
        this.canvas.height = newHeight;

        // this.webgl.viewportWidth = this.canvas.width
        // this.webgl.viewportHeight = this.canvas.height
        this.webgl.viewport(0, 0, this.canvas.width, this.canvas.height);
      }
    };

    const handleContextLost = (event: Event) => {
      console.log("[handleContextLost]");
      event.preventDefault();
      if (this.rafId !== null) {
        cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
    };

    const handleContextRestored = (_event: Event) => {
      console.log("[handleContextRestored]");
      // this.webgl.viewportWidth = this.canvas.width
      // this.webgl.viewportHeight = this.canvas.height
      this.webgl.clearColor(
        0 * 0.00392156862,
        16 * 0.00392156862,
        50 * 0.00392156862,
        0.7,
      );
      this.webgl.enable(this.webgl.DEPTH_TEST);
      this.rafId = requestAnimationFrame(() => this.tick());
    };

    // 🔥 ResizeObserver per pannelli / split / layout dinamici
    if ("ResizeObserver" in window) {
      const ro = new ResizeObserver(() => {
        resizeCanvas();
      });

      // Osserva il canvas o il suo parent (a tua scelta)
      ro.observe(this.canvas);
    }

    window.addEventListener("resize", resizeCanvas);
    this.canvas.addEventListener(
      "webglcontextlost",
      handleContextLost as EventListener,
      false,
    );
    this.canvas.addEventListener(
      "webglcontextrestored",
      handleContextRestored as EventListener,
      false,
    );
    resizeCanvas();
  }

  private tick(): number {
    this.drawScene();
    this.rafId = requestAnimationFrame(() => this.tick());
    return this.rafId;
  }

  private drawScene(): void {
    this.astroSphere.draw(this.canvas);
  }
}
