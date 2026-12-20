/*
 * AstroViewer
 * Copyright (C) Fabrizio Giordano
 * SPDX-License-Identifier: LicenseRef-AstroViewer-Dual-License
 */

import { setStatus } from "./ui.js";
import { state } from "./state.js";
import { markMeshInitialising } from "./diagnostics.js";

export async function loadMeshHiPS(baseUrl, options = {}) {
  if (!state.AstroAPI?.loadMeshHiPS) {
    throw new Error("AstroAPI.loadMeshHiPS unavailable");
  }

  markMeshInitialising();

  const name = await state.AstroAPI.loadMeshHiPS(baseUrl, {
    name: options.name || undefined,
    order: Number.isFinite(options.order) ? options.order : undefined,
    maxCachedTiles: Number.isFinite(options.maxCachedTiles)
      ? options.maxCachedTiles
      : undefined,
    wireframe: !!options.wireframe,
    showPatch: options.showPatch === true,
    showFeature: options.showFeature === true,
    color: options.color,
  });

  setStatus(`MeshHiPS loaded: ${name}`);
}

/** Mesh-only demo controls; no changes to the shared tab or navigation wiring. */
function wireMeshOrbitControls() {
  const panel = document.getElementById("meshNavigationPanel");
  const tab = document.getElementById("meshTabPanel");
  if (!panel || !tab || document.getElementById("meshOrbitControls")) return;
  const controls = document.createElement("div");
  controls.id = "meshOrbitControls";
  controls.className = "stack";
  controls.style.marginTop = "12px";
  controls.innerHTML = `
    <label for="meshOrbitMode">Camera mode</label>
    <select id="meshOrbitMode">
      <option value="planetary">Planetary</option>
      <option value="orbit">Surface inspection</option>
    </select>
    <label><input id="meshOrbitDiagnostic" type="checkbox"> Allow diagnostic bounds</label>
    <div id="meshOrbitDetails" class="stack" hidden>
      <label for="meshOrbitPickMode">Target picking</label>
      <select id="meshOrbitPickMode"><option value="surface">Real surface</option><option value="reference-sphere">Reference sphere</option></select>
      <button id="meshOrbitPick" type="button" class="secondary">Select target</button>
      <div id="meshOrbitPivot" class="mono" aria-live="off"></div>
      <div id="meshOrbitReadout" class="mono"></div>
      <div id="meshOrbitFov" class="mono"></div>
      <div id="meshOrbitLOD" class="mono"></div>
      <button id="meshOrbitReset" type="button" class="secondary">Reset orientation</button>
      <small id="meshOrbitHelp">Drag: orbit · Shift+drag: pan · Scroll: zoom. Click canvas for keyboard arrows and +/−. Select a target on the displayed mesh.</small>
    </div>`;
  panel.append(controls);
  const mode = controls.querySelector("#meshOrbitMode");
  const diagnostic = controls.querySelector("#meshOrbitDiagnostic");
  const details = controls.querySelector("#meshOrbitDetails");
  const pickMode = controls.querySelector("#meshOrbitPickMode");
  const pick = controls.querySelector("#meshOrbitPick");
  const pivot = controls.querySelector("#meshOrbitPivot");
  const readout = controls.querySelector("#meshOrbitReadout");
  const fov = controls.querySelector("#meshOrbitFov");
  const lod = controls.querySelector("#meshOrbitLOD");
  const help = controls.querySelector("#meshOrbitHelp");
  const legacyReadouts = ["meshCenterCoords", "meshHoverCoords"].map(id => document.getElementById(id)?.parentElement).filter(Boolean);
  const hoverLabel = panel.querySelector('label[for="meshHoverCoords"]');
  if (hoverLabel) legacyReadouts.push(hoverLabel);
  const display = document.getElementById("meshDisplayPanel");
  const exaggerationControls = document.createElement("div");
  exaggerationControls.className = "stack";
  exaggerationControls.innerHTML = `
    <label for="meshVerticalExaggeration">Vertical exaggeration: <output id="meshVerticalExaggerationValue">1×</output></label>
    <input id="meshVerticalExaggeration" type="range" min="1" max="100" step="1" value="1" disabled>
    <small>Display only · Surface inspection · 1× on return to Planetary</small>`;
  display?.append(exaggerationControls);
  const scale = exaggerationControls.querySelector("#meshVerticalExaggeration");
  const scaleValue = exaggerationControls.querySelector("#meshVerticalExaggerationValue");
  const update = () => {
    const api = state.AstroAPI;
    const stats = api?.getMeshHiPSOrbitStats?.();
    const target = api?.getMeshHiPSOrbitTarget?.();
    mode.disabled = !api?.setMeshHiPSOrbitMode;
    scale.disabled = !stats || !api?.setMeshHiPSVerticalExaggeration;
    scale.max = String(stats?.maxVerticalExaggeration ?? 100);
    scale.value = String(stats?.verticalExaggeration ?? 1);
    scaleValue.textContent = `${stats?.verticalExaggeration ?? 1}×`;
    mode.value = stats ? "orbit" : "planetary";
    diagnostic.disabled = !!stats;
    details.hidden = !stats;
    details.style.display = stats ? "" : "none";
    for (const element of legacyReadouts) element.style.display = stats ? "none" : "";
    if (!stats || !target) return;
    pickMode.value = stats.pickMode;
    pick.textContent = stats.selectingTarget ? "Cancel target selection" : "Select target";
    help.textContent = stats.selectingTarget
      ? (stats.pickMessage || `Click ${stats.pickMode === "surface" ? "a displayed triangle" : "the nominal sphere"}; Esc cancels.`)
      : "Drag: orbit · Shift+drag: pan · Scroll: zoom. Click canvas for keyboard arrows and +/−. Select a target on the displayed mesh.";
    pivot.textContent = `Pivot: ${target.longitude.toFixed(5)}°, ${target.latitude.toFixed(5)}° · ${target.altitudeMeters.toFixed(1)} m (${target.provenance})`;
    readout.textContent = `Distance: ${(stats.distanceMeters/1000).toFixed(3)} km · Az: ${stats.azimuthDeg.toFixed(1)}° · Tilt: ${stats.inclinationDeg.toFixed(1)}°`;
    fov.textContent = `Camera FoV Y: ${stats.verticalFovDeg.toFixed(1)}° · X: ${stats.horizontalFovDeg?.toFixed(1) ?? "—"}° · LOD FoV: ${stats.lodFoVDeg?.toFixed(4) ?? "—"}°`;
    const frontier = api.getMeshHiPSDebugStats?.()?.frontier ?? [];
    const counts = new Map();
    for (const tile of frontier) counts.set(tile.order, (counts.get(tile.order) ?? 0) + 1);
    lod.textContent = `Frontier: ${[...counts].sort((a,b)=>a[0]-b[0]).map(([order,count])=>`O${order}: ${count}`).join(" · ") || "—"}`;
  };
  const run = action => {
    try { action(state.AstroAPI); } catch (error) { setStatus(String(error)); }
    update();
  };
  scale.addEventListener("input", () => run(api => api.setMeshHiPSVerticalExaggeration(Number(scale.value))));
  mode.addEventListener("change", () => run(api => api.setMeshHiPSOrbitMode(mode.value === "orbit", diagnostic.checked)));
  pickMode.addEventListener("change", () => run(api => api.setMeshHiPSOrbitTargetSelection(false, pickMode.value)));
  pick.addEventListener("click", () => run(api => api.setMeshHiPSOrbitTargetSelection(!api.getMeshHiPSOrbitStats()?.selectingTarget, pickMode.value)));
  controls.querySelector("#meshOrbitReset").addEventListener("click", () => run(api => api.setMeshHiPSOrbitOrientation(0,0)));
  // Refresh only while the Mesh tab is displayed (including API-driven mode changes).
  let timer;
  const sync = () => {
    if (tab.hidden || document.hidden) { if (timer !== undefined) window.clearInterval(timer); timer = undefined; return; }
    update();
    if (timer === undefined) timer = window.setInterval(update, 250);
  };
  const observer = new MutationObserver(sync);
  observer.observe(tab,{attributes:true,attributeFilter:["hidden"]});
  document.addEventListener("visibilitychange",sync);
  window.addEventListener("pagehide", () => { if (timer !== undefined) window.clearInterval(timer); timer = undefined; });
  window.addEventListener("pageshow", sync);
  sync();
}

window.addEventListener("load", wireMeshOrbitControls, {once:true});
