// VOKB's view model (OKM viewer api/okbClient.ts ViewerEntity / ViewerEdge),
// built from the unified graph data. The VOKB panels ported into this folder
// (NodeDetails, guidedTraversal, IssueTriage) are written against these shapes
// — `key`, `domain`, `source`/`target` — so they stay close to the original.

import { useMemo } from 'react'
import type { ApiClient } from '@/api/ApiClient'
import type { System } from '@/config/system-endpoints'
import { useGraphData } from '@/graph/useGraphData'
import { asSourceAuthority, type SourceAuthority } from '@/graph/okb/encoding'
import { entityDomain, entityLayer } from '@/graph/okb/visibility'

export type { SourceAuthority }

export interface ViewerEntity {
  key: string
  id: string
  name: string
  entityType: string
  ontologyClass?: string
  layer: string
  description: string
  domain: string
  sourceAuthority?: SourceAuthority
  createdAt: string
  updatedAt: string
  metadata: Record<string, unknown>
}

export interface ViewerEdge {
  key: string
  source: string
  target: string
  type: string
}

/** The unified graph as VOKB's entities and edges (memoised on the query data). */
export function useVokbGraph(apiClient: ApiClient, system: System): { entities: ViewerEntity[]; edges: ViewerEdge[] } {
  const { entities, relations } = useGraphData(apiClient, system)
  const viewerEntities = useMemo<ViewerEntity[]>(
    () =>
      entities.map((e) => ({
        key: e.id,
        id: e.id,
        name: e.name || e.id,
        entityType: e.entityType || 'unknown',
        ontologyClass: e.ontologyClass || undefined,
        layer: entityLayer(e),
        description: e.description || '',
        domain: entityDomain(e),
        sourceAuthority: asSourceAuthority((e.metadata as { sourceAuthority?: unknown } | undefined)?.sourceAuthority),
        createdAt: e.createdAt || '',
        updatedAt: e.updatedAt || '',
        metadata: (e.metadata ?? {}) as Record<string, unknown>,
      })),
    [entities],
  )
  const viewerEdges = useMemo<ViewerEdge[]>(
    () =>
      relations.map((r) => ({
        key: `${r.from}|${r.to}|${r.type ?? ''}`,
        source: r.from,
        target: r.to,
        type: r.type || 'RELATES_TO',
      })),
    [relations],
  )
  return { entities: viewerEntities, edges: viewerEdges }
}
