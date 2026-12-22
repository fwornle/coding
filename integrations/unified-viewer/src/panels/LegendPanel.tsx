// PATTERN SOURCE: 60-02-PLAN.md Task 1 <action>
//   + 60-CONTEXT.md § D-05..D-08
//   + 55-UI-SPEC.md § 7 row 12 (Legend, collapsed by default at bottom of FilterRail)
//   + 55-UI-SPEC.md § 14 (Encoding mapping reference)
//
// Plan 60-02 (D-05): LegendPanel is now fully prop-driven. Every section is
// derived from the currently-rendered (post-filter) `entities` + `relations`.
// Color/shape lookups still source from `@/graph/vokb-palette` (EDGE_STYLES +
// LAYER_BADGE_CLASS) and `@/graph/color-fallback` (SHAPE_PALETTE/shapeFallback)
// — palette stays the source of truth for visual encoding; the Legend just
// selects from it.
//
// The previous (pre-60-02) revision shipped static seed arrays for shape
// swatches, source-authority samples, and relationship samples. Those were
// the OKB-only seeds that bled labels like the static run-diagnostic /
// doc-authority / RCA samples into the VKB tab regardless of what was
// actually on screen — fully removed in this rewrite.

import { useMemo } from 'react'
import { isOnlineLearned } from '@/graph/learning-source'
import { useViewerStore } from '@/store/viewer-store'
import { EDGE_STYLES, LAYER_BADGE_CLASS } from '@/graph/vokb-palette'
import { SYSTEM_RELATION_TYPES } from '@/graph/relation-types'
import {
  nodeFillColor,
  nodeShapeFor,
  ONLINE_RING_COLOR,
  DEFAULT_BATCH,
  type ShapeKind,
  type ClassRegistryEntry,
} from '@/graph/color-fallback'
import { deriveLayer, type Layer } from '@/graph/layer'
import type { OntologyClass } from '@/api/ApiClient'
// `graph/types` is the canvas-pipeline shape returned by useGraphData; the
// LegendPanel receives the same post-filter set that paints the canvas
// (D-05 same-predicate contract), so it MUST consume the graph/types flavor
// rather than ApiClient.Relation (which still carries the wire-protocol
// index signature). The two are structurally compatible for this panel's
// reads — id/name/ontologyClass/metadata on Entity, from/to/type on Relation.
import type { Entity, Relation } from '@/graph/types'

interface DomainRow {
  className: string
  shape: ShapeKind
  color: string
  /** Representative online-learned provenance — drives the pink ring overlay
   *  on the swatch (matches the canvas's online ring). */
  online: boolean
  /** True when the class (and its ancestors) carry no assigned color/shape —
   *  resolved to the slate fallback. Drives the explanatory tooltip. */
  isFallback: boolean
}

interface SectionProps {
  title: string
  /** Optional right-aligned header control (e.g. the all/none toggle). */
  action?: React.ReactNode
  children: React.ReactNode
}

function Section({ title, action, children }: SectionProps) {
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <div className="text-[10px] font-semibold text-gray-500 dark:text-gray-400 uppercase tracking-wide">
          {title}
        </div>
        {action}
      </div>
      <div className="space-y-1">{children}</div>
    </div>
  )
}

/** Compact "all · none" header control. `allVisible` bolds the active side. */
function AllNoneControl({
  allVisible,
  noneVisible,
  onAll,
  onNone,
  testidPrefix,
}: {
  allVisible: boolean
  noneVisible: boolean
  onAll: () => void
  onNone: () => void
  testidPrefix: string
}) {
  return (
    <span className="text-[9px] text-muted-foreground tracking-normal normal-case">
      <button
        type="button"
        onClick={onAll}
        data-testid={`${testidPrefix}-all`}
        className={`hover:text-foreground ${allVisible ? 'font-semibold text-foreground' : ''}`}
      >
        all
      </button>
      <span className="px-0.5">·</span>
      <button
        type="button"
        onClick={onNone}
        data-testid={`${testidPrefix}-none`}
        className={`hover:text-foreground ${noneVisible ? 'font-semibold text-foreground' : ''}`}
      >
        none
      </button>
    </span>
  )
}

interface ShapeIconProps {
  shape: ShapeKind
  color: string
  /** When true, draw the swatch with the pink online ring — mirrors the
   *  canvas's online-learned ring overlay (Hybrid scheme). */
  online?: boolean
}

function ShapeIcon({ shape, color, online }: ShapeIconProps) {
  // 14x14 viewBox so each shape sits visually balanced at 14px swatch size.
  const stroke = online ? ONLINE_RING_COLOR : '#000'
  const strokeOpacity = online ? 1 : 0.15
  const strokeWidth = online ? 1.5 : 1
  switch (shape) {
    case 'circle':
      return (
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden>
          <circle cx="7" cy="7" r="5.5" fill={color} stroke={stroke} strokeOpacity={strokeOpacity} strokeWidth={strokeWidth} />
        </svg>
      )
    case 'square':
      return (
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden>
          <rect x="1.5" y="1.5" width="11" height="11" rx="1" fill={color} stroke={stroke} strokeOpacity={strokeOpacity} strokeWidth={strokeWidth} />
        </svg>
      )
    case 'diamond':
      return (
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden>
          <polygon points="7,1 13,7 7,13 1,7" fill={color} stroke={stroke} strokeOpacity={strokeOpacity} strokeWidth={strokeWidth} />
        </svg>
      )
    case 'triangle':
      return (
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden>
          <polygon points="7,1 13,12 1,12" fill={color} stroke={stroke} strokeOpacity={strokeOpacity} strokeWidth={strokeWidth} />
        </svg>
      )
    case 'hexagon':
      return (
        <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden>
          <polygon points="3.5,1.5 10.5,1.5 13.5,7 10.5,12.5 3.5,12.5 0.5,7" fill={color} stroke={stroke} strokeOpacity={strokeOpacity} strokeWidth={strokeWidth} />
        </svg>
      )
  }
}

export interface LegendPanelProps {
  /** Rendered entities — the SAME post-filter set the canvas paints. D-05 contract. */
  entities: readonly Entity[]
  /** Rendered relations — the SAME post-filter set the canvas paints. D-05 contract. */
  relations: readonly Relation[]
  /** Optional ontology registry — when supplied, deriveLayer walks the extends-chain
   *  AND the DOMAINS swatches resolve color/shape from each class's
   *  `display` overlay (the SAME source the graph-builder uses), so the legend
   *  matches the canvas. When omitted, deriveLayer falls back to a direct-class
   *  match and swatches fall back to the classColor/shapeFallback palette. */
  ontologyRegistry?: readonly OntologyClass[]
  /**
   * Render expanded. The legend used to be the LAST element in the rail and
   * closed by default, which put the key to the canvas below ~960px of
   * filters — the one thing a first-time reader needs, hidden behind the
   * scroll. It sits near the top now and opens by default.
   */
  defaultOpen?: boolean
  /** Hide the LAYERS (Evidence/Pattern) section — it's the OKB/km-core
   *  LearningArtifact `defaultLayer` axis, not native to the coding KG. Set true
   *  for the VKB tab (operator 2026-06-19). */
  hideLayers?: boolean
  /** Optional className passthrough so the parent (FilterRail bottomSlot) can tweak margins. */
  className?: string
}

export function LegendPanel({
  entities,
  relations,
  ontologyRegistry,
  hideLayers,
  className,
  defaultOpen,
}: LegendPanelProps) {
  // Legend click-to-toggle (operator request 2026-06-19): clicking a DOMAINS
  // (node type) or RELATIONSHIPS (edge type) row hides that type from the
  // canvas. The Legend derives from the FULL graph set, so hidden rows stay
  // listed (dimmed + struck-through) and toggle back on a second click.
  const hiddenNodeTypes = useViewerStore((s) => s.hiddenNodeTypes)
  const hiddenRelationTypes = useViewerStore((s) => s.hiddenRelationTypes)
  const toggleNodeType = useViewerStore((s) => s.toggleNodeType)
  const toggleRelationType = useViewerStore((s) => s.toggleRelationType)
  const setHiddenNodeTypes = useViewerStore((s) => s.setHiddenNodeTypes)
  const setHiddenRelationTypes = useViewerStore((s) => s.setHiddenRelationTypes)
  // Theme parity with graph-builder (classColor takes theme; the canvas reads
  // the same store value).
  const theme = useViewerStore((s) => s.theme)

  // Registry map for the SHARED node-visual resolver (nodeFillColor /
  // nodeShapeFor) — the exact same resolver D3GraphCanvas + SigmaCanvas use,
  // so the legend can never disagree with the canvas. The resolver parent-walks
  // the ontology, so L2 classes inherit an ancestor's color instead of going
  // grey (2026-06-28 fix for "grey circles I don't see in the graph").
  const byName = useMemo(() => {
    const m = new Map<string, ClassRegistryEntry>()
    for (const c of ontologyRegistry ?? []) m.set(c.name, c as ClassRegistryEntry)
    return m
  }, [ontologyRegistry])

  // Dominant online-learned provenance per class — drives the pink ring overlay
  // on the swatch (Hybrid scheme: fill = class hue, ring = online).
  const onlineByClass = useMemo(() => {
    const onCount = new Map<string, number>()
    const total = new Map<string, number>()
    for (const e of entities) {
      const cls = typeof e.ontologyClass === 'string' ? e.ontologyClass : ''
      if (!cls) continue
      total.set(cls, (total.get(cls) ?? 0) + 1)
      if (isOnlineLearned(e as { metadata?: Record<string, unknown> })) {
        onCount.set(cls, (onCount.get(cls) ?? 0) + 1)
      }
    }
    const rep = new Map<string, boolean>()
    for (const [cls, t] of total) rep.set(cls, (onCount.get(cls) ?? 0) * 2 >= t)
    return rep
  }, [entities])

  // DOMAINS: distinct entity.ontologyClass values in render order, each swatch
  // resolved by the shared resolver (identical fill/shape to the canvas).
  const domains = useMemo<readonly DomainRow[]>(() => {
    const seen = new Set<string>()
    const out: DomainRow[] = []
    for (const e of entities) {
      const cls = typeof e.ontologyClass === 'string' ? e.ontologyClass : ''
      if (!cls || seen.has(cls)) continue
      seen.add(cls)
      const shape = nodeShapeFor(cls, byName)
      const color = nodeFillColor(cls, byName, theme)
      const online = onlineByClass.get(cls) ?? false
      // Unstyled = resolved to the slate fallback (no class/ancestor color).
      const isFallback = color === DEFAULT_BATCH
      out.push({ className: cls, shape, color, online, isFallback })
    }
    return out
  }, [entities, byName, onlineByClass, theme])

  // LAYERS: distinct deriveLayer() values across entities, preserved in
  // insertion order so a (evidence-first) set keeps evidence on top.
  const layers = useMemo<readonly Layer[]>(() => {
    const seen = new Set<Layer>()
    const out: Layer[] = []
    for (const e of entities) {
      const l = deriveLayer(
        e as { ontologyClass?: string; metadata?: { layer?: string }; layer?: string },
        ontologyRegistry,
      )
      if (!seen.has(l)) {
        seen.add(l)
        out.push(l)
      }
    }
    return out
  }, [entities, ontologyRegistry])

  // SOURCE: distinct truthy entity.metadata?.source values.
  const sources = useMemo<readonly string[]>(() => {
    const seen = new Set<string>()
    const out: string[] = []
    for (const e of entities) {
      const meta = (e as { metadata?: { source?: unknown } }).metadata
      const src = meta?.source
      if (typeof src === 'string' && src.length > 0 && !seen.has(src)) {
        seen.add(src)
        out.push(src)
      }
    }
    return out
  }, [entities])

  // RELATIONSHIPS: distinct truthy relation.type values, store bookkeeping
  // (SYSTEM_RELATION_TYPES) last so it never sits among the content types.
  const relTypes = useMemo<readonly string[]>(() => {
    const seen = new Set<string>()
    const out: string[] = []
    for (const r of relations) {
      const t = typeof r.type === 'string' ? r.type : ''
      if (t && !seen.has(t)) {
        seen.add(t)
        out.push(t)
      }
    }
    const isSystem = (t: string) => SYSTEM_RELATION_TYPES.includes(t)
    return [...out.filter((t) => !isSystem(t)), ...out.filter(isSystem)]
  }, [relations])

  return (
    <details
      data-testid="viewer-legend-panel"
      className={'group ' + (className ?? '')}
      open={defaultOpen}
    >
      <summary className="text-[10px] font-semibold text-muted-foreground uppercase tracking-wide cursor-pointer select-none">
        Legend
      </summary>
      {/*
        Bounded, not truncated. Open and unbounded the legend was 596px of an
        855px rail — on its own enough to put the Advanced sections back below
        the fold, which is the problem this redesign exists to fix. Capping the
        BODY (not the panel) keeps the header and the first rows in view and
        scrolls the rest in place, so the rail itself still fits without
        scrolling in the default view.
      */}
      <div className="mt-1.5 space-y-3 max-h-[33vh] overflow-y-auto pr-1">
        {/* D-08 ordering: DOMAINS → LAYERS → SOURCE → RELATIONSHIPS.
            D-07: skip rendering a Section when its derived array is empty. */}

        {domains.length > 0 && (
          <Section
            title="Domains"
            action={
              <AllNoneControl
                testidPrefix="legend-domains"
                allVisible={hiddenNodeTypes.size === 0}
                noneVisible={domains.length > 0 && hiddenNodeTypes.size >= domains.length}
                onAll={() => setHiddenNodeTypes([])}
                onNone={() => setHiddenNodeTypes(domains.map((d) => d.className))}
              />
            }
          >
            {domains.map((d) => {
              const hidden = hiddenNodeTypes.has(d.className)
              return (
                <button
                  type="button"
                  key={d.className}
                  onClick={() => toggleNodeType(d.className)}
                  className={`w-full flex items-center gap-2 text-[11px] text-left rounded px-0.5 hover:bg-accent ${hidden ? 'opacity-40 line-through' : 'text-foreground/80'}`}
                  data-testid={`legend-domain-${d.className}`}
                  data-hidden={hidden ? 'true' : undefined}
                  aria-pressed={hidden}
                  title={
                    hidden
                      ? 'hidden — click to show this node type'
                      : d.isFallback
                        ? 'class without registered shape — click to hide this node type'
                        : 'click to hide this node type'
                  }
                >
                  <ShapeIcon shape={d.shape} color={d.color} online={d.online} />
                  <span>{d.className}</span>
                  <span className="text-muted-foreground">({d.shape})</span>
                </button>
              )
            })}
          </Section>
        )}

        {!hideLayers && layers.length > 0 && (
          <Section title="Layers">
            {layers.map((layer) => {
              const badgeClass = LAYER_BADGE_CLASS[layer]
              return (
                <div
                  key={layer}
                  className="flex items-center gap-2 text-[11px] text-foreground/80"
                  data-testid={`legend-layer-${layer}`}
                >
                  <span className={`inline-flex items-center px-1.5 py-0.5 rounded text-[10px] font-medium ${badgeClass}`}>
                    {layer}
                  </span>
                </div>
              )
            })}
          </Section>
        )}

        {sources.length > 0 && (
          <Section title="Source">
            {sources.map((src) => (
              <div
                key={src}
                className="flex items-center gap-2 text-[11px] text-foreground/80"
                data-testid={`legend-source-${src}`}
              >
                <span>{src}</span>
              </div>
            ))}
          </Section>
        )}

        {relTypes.length > 0 && (
          <Section
            title="Relationships"
            action={
              <AllNoneControl
                testidPrefix="legend-rels"
                allVisible={hiddenRelationTypes.size === 0}
                noneVisible={relTypes.length > 0 && hiddenRelationTypes.size >= relTypes.length}
                onAll={() => setHiddenRelationTypes([])}
                onNone={() => setHiddenRelationTypes(relTypes)}
              />
            }
          >
            {relTypes.map((type) => {
              const style = EDGE_STYLES[type]
              // Defensive: unknown relation types fall back to gray so the
              // legend stays clean instead of throwing.
              const color = style?.color ?? '#d1d5db'
              const dasharray = style?.dasharray ?? ''
              const hidden = hiddenRelationTypes.has(type)
              return (
                <button
                  type="button"
                  key={type}
                  onClick={() => toggleRelationType(type)}
                  className={`w-full flex items-center gap-2 text-[11px] text-left rounded px-0.5 hover:bg-accent ${hidden ? 'opacity-40 line-through' : 'text-foreground/80'}`}
                  data-testid={`legend-rel-${type}`}
                  data-hidden={hidden ? 'true' : undefined}
                  aria-pressed={hidden}
                  title={hidden ? 'hidden — click to show this relationship' : 'click to hide this relationship'}
                >
                  <svg width="32" height="10" viewBox="0 0 32 10" aria-hidden>
                    <line
                      x1="1"
                      y1="5"
                      x2="31"
                      y2="5"
                      stroke={color}
                      strokeWidth={2}
                      strokeDasharray={dasharray || undefined}
                    />
                  </svg>
                  <span>{type}</span>
                  {SYSTEM_RELATION_TYPES.includes(type) && (
                    <span className="text-[10px] text-muted-foreground" title="km-core bookkeeping: an old entity points at the one that replaced it">
                      (system)
                    </span>
                  )}
                </button>
              )
            })}
          </Section>
        )}
      </div>
    </details>
  )
}

export default LegendPanel
