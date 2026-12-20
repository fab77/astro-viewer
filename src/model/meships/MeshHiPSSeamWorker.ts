/*
 * AstroViewer
 * Copyright (C) Fabrizio Giordano
 * SPDX-License-Identifier: LicenseRef-AstroViewer-Dual-License
 */

import { MeshHiPSN2Diagnostics } from './MeshHiPSN2Diagnostics.js'
import type { N2Source } from './MeshHiPSN2Diagnostics.js'
import { MHRHPSeam } from 'astrospatial-core/mhrhp'
import type { MHRHPDisplayMesh, MHRHPDisplayTile } from 'astrospatial-core/mhrhp'
import type { MeshHiPSTileCoord } from './MeshHiPSTypes.js'

export interface MeshHiPSSeamRequest {
  tiles: MHRHPDisplayTile[]
  roots: MeshHiPSTileCoord[]
  n2?: N2Source[]
  protectedFamily?: { parent: MHRHPDisplayTile; children: MHRHPDisplayTile[] }
}

export type MeshHiPSSeamResult = {
  repairs: { tile: MeshHiPSTileCoord; mesh: MHRHPDisplayMesh; normals?: Float32Array }[]
} | { error: string }

// The worker runs the existing geometry gate; it owns no renderer or GL resources.
// Return only display repairs, not the complete decoded frontier and its proof arrays.
const worker = self as unknown as {
  onmessage: (event: MessageEvent<MeshHiPSSeamRequest>) => void
  postMessage(result: MeshHiPSSeamResult): void
}
worker.onmessage = ({ data }) => {
  try {
    if (data.protectedFamily) {
      MHRHPSeam.verifyProtectedFamily(data.protectedFamily.parent, data.protectedFamily.children)
    }
    const plan = MHRHPSeam.prepareFrontier(data.tiles, data.roots)
    const repairs = plan.tiles.filter(tile => tile.refined)
      .map(tile => ({ tile: tile.data.tile, mesh: tile.mesh }))
    const normals = data.n2 ? MeshHiPSN2Diagnostics.repairs(data.tiles, data.n2, repairs) : undefined
    worker.postMessage({ repairs: repairs.map((repair, i) => ({ ...repair,
      ...(normals ? { normals: normals[i] } : {}) })) })
  } catch (error) {
    worker.postMessage({ error: String(error) })
  }
}
