// VOKB's Entity Details panel, ported from OKM viewer/src/components/
// KnowledgeGraph/NodeDetails.tsx. The JSX, helpers and behaviour are VOKB's;
// only the wiring changed: entities/edges come from the unified graph through
// ./model, the selection is the unified store's focal node, navigation and
// tour state live in ./navigation, and OKM calls go through ./okmClient.
/**
 * Node Details Component
 *
 * Right sidebar panel showing detailed entity information.
 * Five sections: Core fields (with provenance views), Relationships,
 * Sources & Evidence (deep links with age badges), Occurrence history,
 * Raw metadata.
 */

import { TrustBlock } from '@/panels/TrustBlock';
import React, { useState, useMemo, useCallback, useEffect, useRef } from 'react';
import type { ApiClient } from '@/api/ApiClient';
import type { System } from '@/config/system-endpoints';
import { useViewerStore } from '@/store/viewer-store';
import { computeGuidedSequence } from './guidedTraversal';
import {
  OkmClient, isSourceDocumentCandidates, type ConfidenceBreakdown, type SourceDocument, type SourceDocumentCandidate,
} from './okmClient';
import { useVokbGraph, type ViewerEdge } from './model';
import { selectInViewer, useVokbNavigation } from './navigation';
import { renderInlineMarkdown } from './inlineMarkdown';
import { CORRECTION_KIND_LABEL, correctionStatus, openCorrectionOf, pageChangeDates } from '@/graph/okb/openCorrections';

/** Per-segment provenance data stored in metadata.descriptionSegments */
interface DescriptionSegment {
  text: string;
  runId: string;
  provider: string;
  model: string;
  quality: 'fast' | 'standard' | 'thorough';
  timestamp: string;
  confirmations: Array<{
    runId: string;
    provider: string;
    model: string;
    timestamp: string;
  }>;
}

/** Entity-level provenance from metadata.provenance */
interface EntityProvenance {
  createdBy?: { provider: string; model: string; runId: string; timestamp: string };
  lastConfirmedBy?: { provider: string; model: string; runId: string; timestamp: string };
  confirmationCount?: number;
}

/** Occurrence entry from metadata.occurrences */
interface OccurrenceEntry {
  timestamp: string;
  sourceEvidenceId?: string;
}

/** Evidence link type for grouping/icons (mirrors server EvidenceLinkType) */
type EvidenceLinkType =
  | 'argo_workflow'
  | 'argo_logs'
  | 'raas_job'
  | 'cloudwatch'
  | 'grafana'
  | 's3'
  | 'github'
  | 'session'
  | 'confluence'
  | 'jira'
  | 'codebeamer'
  | 'mkdocs'
  | 'adr'
  | 'other';

/** Reference to an evidence link, stored on entity.metadata.sourceRefs[] */
interface SourceRef {
  label: string;
  url: string;
  type: EvidenceLinkType;
  /** ISO timestamp when this ref was first added */
  addedAt: string;
}

/** Reference from an entity back to a source document + specific paragraphs */
interface SourceDocumentRef {
  runId: string;
  paragraphs: number[];
  storedAt: string;
}

type DescriptionViewMode = 'default' | 'evolution' | 'confidence' | 'timeline';

// Human-readable labels for edge types
const EDGE_LABELS: Record<string, string> = {
  DERIVED_FROM: 'derived from', PART_OF: 'part of', CONTAINS: 'contains',
  HAS_TYPE: 'has type', HAS_VERSION: 'has version',
  CAUSED_BY: 'caused by', CAUSED: 'caused', HAS_ROOT_CAUSE: 'has root cause',
  HAS_SYMPTOM: 'has symptom', INDICATES: 'indicates',
  OBSERVED_IN: 'observed in', LOCATED_IN: 'located in', DEPLOYED_ON: 'deployed on',
  RUNS_ON: 'runs on', RUNS_IN: 'runs in', MANAGED_BY: 'managed by',
  READS: 'reads', PROCESSES: 'processes', CONSUMED_BY: 'consumed by',
  STORED_IN: 'stored in', USES: 'uses',
  RESOLVES: 'resolves', MITIGATES: 'mitigates', APPLIED_TO: 'applied to',
  APPLIES_TO: 'applies to', MATCHES: 'matches',
  CORRELATED_WITH: 'correlated with', DEPENDS_ON: 'depends on', AFFECTS: 'affects',
  RELATES_TO: 'relates to', MEASURES_ON: 'measures on',
};

// Dot colors matching EDGE_STYLES in GraphVisualization (hex → tailwind bg class)
const EDGE_DOT_COLORS: Record<string, string> = {
  // Structural — gray
  DERIVED_FROM: 'bg-gray-400', PART_OF: 'bg-gray-500', CONTAINS: 'bg-gray-500',
  HAS_TYPE: 'bg-gray-400', HAS_VERSION: 'bg-gray-400',
  // Causal — red/orange
  CAUSED_BY: 'bg-red-500', CAUSED: 'bg-red-600', HAS_ROOT_CAUSE: 'bg-orange-500',
  HAS_SYMPTOM: 'bg-orange-400', INDICATES: 'bg-orange-500',
  // Operational — blue
  OBSERVED_IN: 'bg-blue-500', LOCATED_IN: 'bg-blue-600', DEPLOYED_ON: 'bg-blue-400',
  RUNS_ON: 'bg-blue-400', RUNS_IN: 'bg-blue-400', MANAGED_BY: 'bg-blue-300',
  // Data-flow — green
  READS: 'bg-green-500', PROCESSES: 'bg-green-600', CONSUMED_BY: 'bg-green-400',
  STORED_IN: 'bg-green-300', USES: 'bg-green-500',
  // Resolution — teal
  RESOLVES: 'bg-teal-500', MITIGATES: 'bg-teal-400', APPLIED_TO: 'bg-teal-300',
  APPLIES_TO: 'bg-teal-300', MATCHES: 'bg-teal-500',
  // Association — purple
  CORRELATED_WITH: 'bg-purple-500', DEPENDS_ON: 'bg-violet-500', AFFECTS: 'bg-purple-400',
};

/** Shorten long entity names for compact display */
function shortenName(name: string, maxLen = 35): string {
  if (name.length <= maxLen) return name;
  // Try splitting on common separators and abbreviating
  const parts = name.split(/[\s_\-/]+/);
  if (parts.length >= 3) {
    // Keep first and last part, abbreviate middle
    const first = parts[0];
    const last = parts[parts.length - 1];
    const middle = parts.slice(1, -1).map((p) => p[0]?.toUpperCase() || '').join('.');
    const short = `${first} ${middle}. ${last}`;
    if (short.length <= maxLen) return short;
  }
  return name.slice(0, maxLen - 1) + '\u2026';
}

/**
 * Compute confidence score for a description segment.
 *
 * Uses two data sources (segment-level and entity-level) and takes the higher:
 *
 * Segment-level heuristic (original — works when server populates segment.confirmations):
 *   base 0.5 (single run, no confirmations)
 *   +0.15 per confirmation by a different model
 *   +0.05 per confirmation by the same model
 *   +0.10 bonus if confirmed by a "thorough" quality run
 *
 * Entity-level heuristic (fallback — uses metadata.provenance + metadata.occurrences):
 *   base 0.5
 *   +0.10 per entity-level confirmation (provenance.confirmationCount)
 *   +0.03 per additional occurrence beyond the first
 *   +0.10 bonus if lastConfirmedBy uses a different model than createdBy
 *   +0.10 bonus if quality is "thorough"
 *   cap at 1.0
 */
function computeSegmentConfidence(
  segment: DescriptionSegment,
  entityProvenance?: EntityProvenance | null,
  occurrenceCount?: number,
): number {
  // Segment-level score (original logic)
  let segScore = 0.5;
  if (segment.confirmations && segment.confirmations.length > 0) {
    for (const conf of segment.confirmations) {
      if (conf.model !== segment.model) {
        segScore += 0.15;
      } else {
        segScore += 0.05;
      }
    }
    if (segment.quality === 'thorough') {
      segScore += 0.1;
    }
  }

  // Entity-level score (fallback for when segment.confirmations is empty)
  let entityScore = 0.5;
  if (entityProvenance) {
    const confirmCount = entityProvenance.confirmationCount ?? 0;
    entityScore += confirmCount * 0.10;

    // Bonus for cross-model confirmation at entity level
    if (
      entityProvenance.createdBy?.model &&
      entityProvenance.lastConfirmedBy?.model &&
      entityProvenance.createdBy.model !== entityProvenance.lastConfirmedBy.model
    ) {
      entityScore += 0.10;
    }
  }

  // Occurrence bonus (each merge beyond first adds weak evidence)
  const occCount = occurrenceCount ?? 0;
  if (occCount > 1) {
    entityScore += (occCount - 1) * 0.03;
  }

  // Thorough quality bonus
  if (segment.quality === 'thorough') {
    entityScore += 0.1;
  }

  return Math.min(Math.max(segScore, entityScore), 1.0);
}

/**
 * Map confidence score to a color class for visualization.
 * green = high (multi-model confirmed), yellow = moderate, orange/red = low
 */
function confidenceColorClass(score: number): string {
  if (score >= 0.8) return 'bg-green-100 border-green-400 dark:bg-green-900/40 dark:border-green-600';
  if (score >= 0.6) return 'bg-yellow-100 border-yellow-400 dark:bg-yellow-900/40 dark:border-yellow-600';
  return 'bg-orange-100 border-orange-400 dark:bg-orange-900/40 dark:border-orange-600';
}

function confidenceLabel(score: number): string {
  if (score >= 0.8) return 'High';
  if (score >= 0.6) return 'Moderate';
  return 'Low';
}

/** Color palette for distinct ingestion runs (assigned by order of appearance) */
const RUN_COLORS = [
  { bg: 'bg-blue-100 dark:bg-blue-900/40', border: 'border-blue-400 dark:border-blue-600', dot: 'bg-blue-500' },
  { bg: 'bg-emerald-100 dark:bg-emerald-900/40', border: 'border-emerald-400 dark:border-emerald-600', dot: 'bg-emerald-500' },
  { bg: 'bg-violet-100 dark:bg-violet-900/40', border: 'border-violet-400 dark:border-violet-600', dot: 'bg-violet-500' },
  { bg: 'bg-amber-100 dark:bg-amber-900/40', border: 'border-amber-400 dark:border-amber-600', dot: 'bg-amber-500' },
  { bg: 'bg-rose-100 dark:bg-rose-900/40', border: 'border-rose-400 dark:border-rose-600', dot: 'bg-rose-500' },
  { bg: 'bg-cyan-100 dark:bg-cyan-900/40', border: 'border-cyan-400 dark:border-cyan-600', dot: 'bg-cyan-500' },
  { bg: 'bg-pink-100 dark:bg-pink-900/40', border: 'border-pink-400 dark:border-pink-600', dot: 'bg-pink-500' },
  { bg: 'bg-lime-100 dark:bg-lime-900/40', border: 'border-lime-400 dark:border-lime-600', dot: 'bg-lime-500' },
];

/** Unicode icons for each evidence link type (no icon library needed) */
const EVIDENCE_TYPE_ICONS: Record<EvidenceLinkType, string> = {
  argo_workflow: '\u2699',  // ⚙
  argo_logs: '\u2699',      // ⚙
  raas_job: '\uD83D\uDCCB', // 📋
  cloudwatch: '\u2601',     // ☁
  grafana: '\uD83D\uDCCA',  // 📊
  s3: '\uD83D\uDCE6',       // 📦
  github: '\u27E8\u27E9',   // ⟨⟩
  session: '\uD83D\uDD17',  // 🔗
  mkdocs: '\uD83D\uDCD6',   // 📖
  confluence: '\uD83D\uDCC4', // 📄
  jira: '\uD83C\uDFAF',     // 🎯
  codebeamer: '\uD83D\uDCDD', // 📝
  adr: '\u2696',             // ⚖
  other: '\uD83D\uDD39',    // 🔹
};

/** Human-readable labels for evidence link types */
const EVIDENCE_TYPE_LABELS: Record<EvidenceLinkType, string> = {
  argo_workflow: 'Argo Workflows',
  argo_logs: 'Argo Logs',
  raas_job: 'RaaS Jobs',
  cloudwatch: 'CloudWatch',
  grafana: 'Grafana',
  s3: 'S3 Objects',
  github: 'GitHub',
  session: 'Sessions',
  mkdocs: 'Documentation',
  confluence: 'Confluence',
  jira: 'Jira',
  codebeamer: 'CodeBeamer',
  adr: 'Architecture Decisions',
  other: 'Other',
};

/** Compute age category from ISO timestamp for staleness badges */
function evidenceAgeBadge(addedAt: string): { label: string; className: string } | null {
  const ageMs = Date.now() - new Date(addedAt).getTime();
  const ageDays = ageMs / (1000 * 60 * 60 * 24);
  if (ageDays > 180) {
    return {
      label: `${Math.floor(ageDays)}d`,
      className: 'bg-red-100 text-red-700 dark:bg-red-900/40 dark:text-red-300',
    };
  }
  if (ageDays > 90) {
    return {
      label: `${Math.floor(ageDays)}d`,
      className: 'bg-amber-100 text-amber-700 dark:bg-amber-900/40 dark:text-amber-300',
    };
  }
  return null; // Fresh — no badge needed
}

export interface NodeDetailsProps {
  apiClient: ApiClient;
  system: System;
}

export const NodeDetails: React.FC<NodeDetailsProps> = ({ apiClient, system }) => {
  const { entities, edges } = useVokbGraph(apiClient, system);
  const okbClient = useMemo(() => new OkmClient(apiClient.base), [apiClient]);
  const graphSelectedKey = useViewerStore((s) => s.focalNodeId);
  const nav = useVokbNavigation();
  const { selectedEntityKey: navSelectedKey, entityKeyHistory, entityKeyHistoryIndex,
    guidedTourActive, guidedSequence, guidedLabels, guidedIndex } = nav;

  const [showRawMetadata, setShowRawMetadata] = useState(false);
  const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());
  const [expandedSourceTypes, setExpandedSourceTypes] = useState<Set<string>>(new Set());
  const [descViewMode, setDescViewMode] = useState<DescriptionViewMode>('default');
  const [expandedTimelineGroups, setExpandedTimelineGroups] = useState<Set<number>>(new Set());

  // Server-side confidence data (fetched on demand when confidence view is active)
  const [serverConfidence, setServerConfidence] = useState<ConfidenceBreakdown | null>(null);
  const [confidenceLoading, setConfidenceLoading] = useState(false);

  // Source document modal state
  const [sourceDocModal, setSourceDocModal] = useState<{
    runId: string;
    highlightParagraphs: number[];
    loading: boolean;
    error: string | null;
    doc: SourceDocument | null;
    /** A batch run the entity's clues could not narrow to one item: pick one. */
    candidates: SourceDocumentCandidate[] | null;
  } | null>(null);

  // RaaS job details modal state
  const [raasJobModal, setRaasJobModal] = useState<{
    uuid: string;
    loading: boolean;
    error: string | null;
    data: Record<string, unknown> | null;
  } | null>(null);

  const selectedKey = graphSelectedKey || navSelectedKey;

  // Find the selected entity
  const selectedEntity = useMemo(
    () => entities.find((e) => e.key === selectedKey) || null,
    [entities, selectedKey]
  );

  // Find connected edges, deduplicate, and group by relationship type
  const { relatedEdges, groupedRelations } = useMemo(() => {
    if (!selectedKey) return { relatedEdges: [] as ViewerEdge[], groupedRelations: new Map<string, { edges: ViewerEdge[]; direction: 'outgoing' | 'incoming' }[]>() };

    const related = edges.filter(
      (edge) => edge.source === selectedKey || edge.target === selectedKey
    );

    // Deduplicate edges with same (type, source, target)
    const seen = new Set<string>();
    const deduped: ViewerEdge[] = [];
    for (const edge of related) {
      const dedupKey = `${edge.type}|${edge.source}|${edge.target}`;
      if (!seen.has(dedupKey)) {
        seen.add(dedupKey);
        deduped.push(edge);
      }
    }

    // Group by type
    const grouped = new Map<string, { edges: ViewerEdge[]; direction: 'outgoing' | 'incoming' }[]>();

    for (const edge of deduped) {
      const type = edge.type;
      if (!grouped.has(type)) grouped.set(type, []);
      grouped.get(type)!.push({
        edges: [edge],
        direction: edge.source === selectedKey ? 'outgoing' : 'incoming',
      });
    }

    return { relatedEdges: deduped, groupedRelations: grouped };
  }, [edges, selectedKey]);

  // Occurrence data for pattern entities
  const occurrences = useMemo(() => {
    if (!selectedEntity || selectedEntity.layer !== 'pattern') return null;
    const occ = selectedEntity.metadata?.occurrences;
    if (!Array.isArray(occ) || occ.length === 0) return null;

    // Extract timestamp strings — occurrences may be plain strings or {timestamp, sourceEvidenceId} objects
    const extractTs = (item: unknown): string => {
      if (typeof item === 'string') return item;
      if (item && typeof item === 'object' && 'timestamp' in item) return String((item as { timestamp: string }).timestamp);
      return '';
    };

    // Sort timestamps descending
    const sorted = [...occ].sort((a, b) => extractTs(b).localeCompare(extractTs(a)));

    // Count last 7 days
    const weekAgo = new Date();
    weekAgo.setDate(weekAgo.getDate() - 7);
    const recentCount = sorted.filter((ts) => new Date(extractTs(ts)) >= weekAgo).length;

    return { timestamps: sorted, extractTs, recentCount, total: sorted.length };
  }, [selectedEntity]);

  // Source evidence data: sourceRefs (deep links) and sourceDocuments (paragraph references)
  const sourceEvidence = useMemo(() => {
    if (!selectedEntity) return null;
    const refs = selectedEntity.metadata?.sourceRefs as SourceRef[] | undefined;
    const docs = selectedEntity.metadata?.sourceDocuments as SourceDocumentRef[] | undefined;
    if ((!refs || refs.length === 0) && (!docs || docs.length === 0)) return null;

    // Group sourceRefs by type
    const groupedRefs = new Map<EvidenceLinkType, SourceRef[]>();
    if (refs) {
      for (const ref of refs) {
        const type = ref.type || 'other';
        if (!groupedRefs.has(type)) groupedRefs.set(type, []);
        groupedRefs.get(type)!.push(ref);
      }
    }

    return {
      refs: refs ?? [],
      docs: docs ?? [],
      groupedRefs,
      totalLinks: (refs?.length ?? 0),
      totalDocs: (docs?.length ?? 0),
    };
  }, [selectedEntity]);

  // Fetch server-side confidence for the selected entity (used by both title badge and confidence view)
  useEffect(() => {
    if (!selectedKey) {
      setServerConfidence(null);
      return;
    }
    let cancelled = false;
    setConfidenceLoading(true);
    okbClient.getEntityConfidence(selectedKey).then((result) => {
      if (!cancelled) {
        setServerConfidence(result);
        setConfidenceLoading(false);
      }
    }).catch(() => {
      if (!cancelled) {
        setServerConfidence(null);
        setConfidenceLoading(false);
      }
    });
    return () => { cancelled = true; };
  }, [selectedKey, okbClient]);

  const canGoBack = entityKeyHistoryIndex > 0;
  const canGoForward = entityKeyHistoryIndex < entityKeyHistory.length - 1;

  const handleClose = useCallback(() => {
    selectInViewer(null);
  }, []);

  const handleNavigateToEntity = useCallback((key: string) => {
    selectInViewer(key);
  }, []);

  const handleStartTour = useCallback(() => {
    if (!selectedKey) return;
    const seq = computeGuidedSequence(selectedKey, entities, edges);
    if (seq.nodeKeys.length > 1) {
      nav.startGuidedTour({ sequence: seq.nodeKeys, labels: seq.labels });
    }
  }, [nav, selectedKey, entities, edges]);

  const handleTourNext = useCallback(() => {
    if (guidedIndex + 1 < guidedSequence.length) {
      nav.guidedTourNext();
    } else {
      // Wrap: go back to the seed node (index 0), tour stays open for repeat
      nav.guidedTourGoTo(0);
    }
  }, [nav, guidedIndex, guidedSequence]);

  const handleTourBack = useCallback(() => {
    nav.guidedTourBack();
  }, [nav]);

  const handleStopTour = useCallback(() => {
    // Returns to the seed node (see stopGuidedTour).
    nav.stopGuidedTour();
  }, [nav]);

  // --- Pre-tour preview: cycle through direct neighbors when node selected,
  // tour not active, and there are neighbors to show.  Each neighbor is
  // highlighted for 1.5s, then the next one.  This gives the user a subtle
  // preview of what the Tour will cover and draws attention to the Tour button.
  const previewIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const previewIndexRef = useRef(0);

  // Compute neighbor keys in the same priority order as the guided tour
  // so the pre-tour preview flashes nodes in tour sequence, not random order.
  const neighborKeys = useMemo(() => {
    if (!selectedKey) return [];
    const seq = computeGuidedSequence(selectedKey, entities, edges);
    // Drop the seed (first element) — only the neighbors
    return seq.nodeKeys.slice(1);
  }, [selectedKey, entities, edges]);

  useEffect(() => {
    // Clear any existing interval
    if (previewIntervalRef.current) {
      clearInterval(previewIntervalRef.current);
      previewIntervalRef.current = null;
    }

    // Only run preview when: node selected, tour NOT active, has neighbors
    if (!selectedKey || guidedTourActive || neighborKeys.length === 0) {
      nav.setTourPreviewKey((null));
      return;
    }

    // Start cycling after a short initial delay
    previewIndexRef.current = 0;
    nav.setTourPreviewKey((neighborKeys[0]));

    previewIntervalRef.current = setInterval(() => {
      previewIndexRef.current = (previewIndexRef.current + 1) % neighborKeys.length;
      nav.setTourPreviewKey((neighborKeys[previewIndexRef.current]));
    }, 900);

    return () => {
      if (previewIntervalRef.current) {
        clearInterval(previewIntervalRef.current);
        previewIntervalRef.current = null;
      }
      nav.setTourPreviewKey((null));
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedKey, guidedTourActive, neighborKeys]);

  const getEntityNameByKey = useCallback(
    (key: string): string => {
      const entity = entities.find((e) => e.key === key);
      return entity ? entity.name : key;
    },
    [entities]
  );

  const toggleGroup = useCallback((type: string) => {
    setExpandedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(type)) next.delete(type);
      else next.add(type);
      return next;
    });
  }, []);

  const toggleSourceType = useCallback((type: string) => {
    setExpandedSourceTypes((prev) => {
      const next = new Set(prev);
      if (next.has(type)) next.delete(type);
      else next.add(type);
      return next;
    });
  }, []);

  const openSourceDocument = useCallback((docRef: SourceDocumentRef, entityId?: string) => {
    setSourceDocModal({
      runId: docRef.runId,
      highlightParagraphs: docRef.paragraphs,
      loading: true,
      error: null,
      doc: null,
      candidates: null,
    });
    okbClient.getSourceDocument(docRef.runId, entityId)
      .then((res) => {
        setSourceDocModal((prev) => {
          if (!prev) return null;
          return isSourceDocumentCandidates(res)
            ? { ...prev, loading: false, candidates: res.candidates }
            : { ...prev, loading: false, doc: res, candidates: null };
        });
      })
       .catch((err) => {
        setSourceDocModal((prev) =>
          prev ? { ...prev, loading: false, error: (err as Error).message } : null
        );
      });
  }, []);

  /** Extract UUID from a RaaS job URL and fetch details via the proxy */
  const openRaasJob = useCallback((url: string) => {
    const match = url.match(/\/jobs\/([0-9a-f-]{36})/i);
    if (!match) return;
    const uuid = match[1];

    setRaasJobModal({ uuid, loading: true, error: null, data: null });
    okbClient.fetchRaasJob(uuid)
      .then((data) => {
        setRaasJobModal((prev) => prev ? { ...prev, loading: false, data } : null);
      })
      .catch((err) => {
        setRaasJobModal((prev) =>
          prev ? { ...prev, loading: false, error: (err as Error).message } : null
        );
      });
  }, []);

  if (!selectedEntity) {
    return (
      <div className="p-6 text-center text-gray-500 dark:text-gray-400">
        <p>Select a node to view details</p>
      </div>
    );
  }

  const formatDate = (dateStr: string): string => {
    if (!dateStr) return 'N/A';
    try {
      return new Date(dateStr).toLocaleString();
    } catch {
      return dateStr;
    }
  };

  const getLayerBadgeClass = (layer: string): string => {
    if (layer === 'evidence') return 'bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200';
    if (layer === 'pattern') return 'bg-amber-100 text-amber-800 dark:bg-amber-900 dark:text-amber-200';
    return 'bg-gray-100 text-gray-800 dark:bg-gray-700 dark:text-gray-200';
  };

  const getDomainBadgeClass = (domain: string): string => {
    if (domain === 'raas') return 'bg-green-100 text-green-800 dark:bg-green-900 dark:text-green-200';
    if (domain === 'kpifw') return 'bg-indigo-100 text-indigo-800 dark:bg-indigo-900 dark:text-indigo-200';
    return 'bg-gray-100 text-gray-800 dark:bg-gray-700 dark:text-gray-200';
  };

  // Relation colors matching EDGE_STYLES semantic groups in GraphVisualization
  const RELATION_COLORS: Record<string, string> = {
    // Structural — gray
    DERIVED_FROM: 'text-gray-500', PART_OF: 'text-gray-600', CONTAINS: 'text-gray-600',
    HAS_TYPE: 'text-gray-500', HAS_VERSION: 'text-gray-500',
    // Causal — red/orange
    CAUSED_BY: 'text-red-600', CAUSED: 'text-red-700', HAS_ROOT_CAUSE: 'text-orange-600',
    HAS_SYMPTOM: 'text-orange-500', INDICATES: 'text-orange-600',
    // Operational — blue
    OBSERVED_IN: 'text-blue-600', LOCATED_IN: 'text-blue-700', DEPLOYED_ON: 'text-blue-500',
    RUNS_ON: 'text-blue-500', RUNS_IN: 'text-blue-500', MANAGED_BY: 'text-blue-400',
    // Data-flow — green
    READS: 'text-green-600', PROCESSES: 'text-green-700', CONSUMED_BY: 'text-green-500',
    STORED_IN: 'text-green-400', USES: 'text-green-600',
    // Resolution — teal
    RESOLVES: 'text-teal-600', MITIGATES: 'text-teal-500', APPLIED_TO: 'text-teal-400',
    APPLIES_TO: 'text-teal-400', MATCHES: 'text-teal-600',
    // Association — purple
    CORRELATED_WITH: 'text-purple-600', DEPENDS_ON: 'text-violet-600', AFFECTS: 'text-purple-500',
  };

  const getRelationColor = (type: string): string => {
    return RELATION_COLORS[type] || 'text-gray-400';
  };

  return (
    <div className="flex flex-col h-full bg-white dark:bg-gray-800">
      {/* Header */}
      <div className="border-b border-gray-200 dark:border-gray-700 p-4">
        <div className="flex items-center justify-between mb-2">
          <h3 className="text-lg font-semibold text-gray-800 dark:text-gray-100">Entity Details</h3>
          <button
            onClick={handleClose}
            className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 text-xl leading-none"
            aria-label="Close details"
          >
            x
          </button>
        </div>

        {/* Navigation buttons */}
        <div className="flex gap-2">
          <button
            onClick={() => nav.navigateBack()}
            disabled={!canGoBack}
            className="px-3 py-1 text-sm bg-gray-100 dark:bg-gray-700 rounded hover:bg-gray-200 dark:hover:bg-gray-600 disabled:opacity-50 disabled:cursor-not-allowed text-gray-700 dark:text-gray-300"
          >
            Back
          </button>
          <button
            onClick={() => nav.navigateForward()}
            disabled={!canGoForward}
            className="px-3 py-1 text-sm bg-gray-100 dark:bg-gray-700 rounded hover:bg-gray-200 dark:hover:bg-gray-600 disabled:opacity-50 disabled:cursor-not-allowed text-gray-700 dark:text-gray-300"
          >
            Forward
          </button>

          {/* Guided tour start button (only when tour is not active) */}
          {!guidedTourActive && neighborKeys.length > 0 && (
            <button
              onClick={handleStartTour}
              className="px-3 py-1 text-sm bg-violet-100 dark:bg-violet-900/40 text-violet-700 dark:text-violet-300 rounded hover:bg-violet-200 dark:hover:bg-violet-800/50 ml-auto tour-invite-pulse"
              title={`Tour ${neighborKeys.length} related node${neighborKeys.length === 1 ? '' : 's'}`}
            >
              Tour ({neighborKeys.length})
            </button>
          )}
        </div>

        {/* Guided tour controls */}
        {guidedTourActive && guidedSequence.length > 0 && (
          <div className="mt-2 bg-violet-50 dark:bg-violet-900/20 border border-violet-200 dark:border-violet-700 rounded-lg px-3 py-2">
            <div className="flex items-center justify-between mb-1.5">
              <span className="text-[10px] font-semibold text-violet-700 dark:text-violet-300 uppercase tracking-wide">
                Guided Tour
              </span>
              <button
                onClick={handleStopTour}
                className="text-[10px] text-violet-500 dark:text-violet-400 hover:text-violet-700 dark:hover:text-violet-200"
              >
                Exit
              </button>
            </div>

            {/* Progress bar */}
            <div className="w-full bg-violet-200 dark:bg-violet-800 rounded-full h-1 mb-1.5">
              <div
                className="bg-violet-500 dark:bg-violet-400 h-1 rounded-full transition-all duration-300"
                style={{ width: `${((guidedIndex + 1) / guidedSequence.length) * 100}%` }}
              />
            </div>

            <div className="flex items-center justify-between">
              <button
                onClick={handleTourBack}
                disabled={guidedIndex <= 0}
                className="px-2 py-0.5 text-xs bg-violet-200 dark:bg-violet-800 text-violet-700 dark:text-violet-300 rounded hover:bg-violet-300 dark:hover:bg-violet-700 disabled:opacity-40 disabled:cursor-not-allowed"
              >
                Prev
              </button>

              <span className="text-[10px] text-violet-600 dark:text-violet-400">
                {guidedIndex + 1} / {guidedSequence.length}
                {guidedLabels[guidedIndex] && (
                  <span className="ml-1 text-violet-500 dark:text-violet-500">
                    — {guidedLabels[guidedIndex].length > 20
                      ? guidedLabels[guidedIndex].slice(0, 19) + '\u2026'
                      : guidedLabels[guidedIndex]}
                  </span>
                )}
              </span>

              <button
                onClick={handleTourNext}
                className="px-2 py-0.5 text-xs bg-violet-200 dark:bg-violet-800 text-violet-700 dark:text-violet-300 rounded hover:bg-violet-300 dark:hover:bg-violet-700"
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Content */}
      <div className="flex-1 overflow-y-auto p-4 space-y-4">
        {/* Section 1: Core Fields */}
        <div>
          <h4 className="text-2xl font-bold text-gray-900 dark:text-gray-50 mb-2 break-words">{selectedEntity.name}</h4>
          {(() => {
            const correction = openCorrectionOf(selectedEntity);
            if (!correction) return null;
            const status = correctionStatus(selectedEntity, pageChangeDates(entities));
            return (
              <div data-testid="vokb-open-correction" className="mb-3 rounded border border-dashed border-rose-400 bg-rose-50 dark:bg-rose-950/40 px-2 py-1.5 text-xs text-rose-800 dark:text-rose-200">
                <span className="font-semibold">Open correction</span>: {CORRECTION_KIND_LABEL[correction.kind] ?? correction.kind}, found {correction.since}
                {status === 'recheck' && <span> · a page it concerns changed since, check whether it is fixed</span>}
              </div>
            );
          })()}

          <div className="flex flex-wrap gap-1.5 mb-3">
            <span className="px-2 py-1 text-xs font-medium bg-blue-100 text-blue-800 dark:bg-blue-900 dark:text-blue-200 rounded">
              {selectedEntity.entityType}
            </span>

            {selectedEntity.ontologyClass &&
              selectedEntity.ontologyClass !== selectedEntity.entityType && (
              <span className="px-2 py-1 text-xs font-medium bg-purple-100 text-purple-800 dark:bg-purple-900 dark:text-purple-200 rounded">
                {selectedEntity.ontologyClass}
              </span>
            )}

            <span
              className={`px-2 py-1 text-xs font-medium rounded ${getLayerBadgeClass(
                selectedEntity.layer
              )}`}
            >
              {selectedEntity.layer}
            </span>

            {selectedEntity.domain && (
              <span
                className={`px-2 py-1 text-xs font-medium rounded ${getDomainBadgeClass(
                  selectedEntity.domain
                )}`}
              >
                {selectedEntity.domain}
              </span>
            )}

            {/* Confidence indicator badge — uses server-side score when available, falls back to client heuristic */}
            {(() => {
              // Prefer server-side confidence (fetched when confidence view is active, cached in state)
              if (serverConfidence) {
                const pct = (serverConfidence.score * 100).toFixed(0);
                const score = serverConfidence.score;
                const dotColor = score >= 0.8 ? 'bg-green-500' : score >= 0.6 ? 'bg-yellow-500' : 'bg-orange-500';
                const textColor = score >= 0.8 ? 'text-green-700 dark:text-green-300' : score >= 0.6 ? 'text-yellow-700 dark:text-yellow-300' : 'text-orange-700 dark:text-orange-300';
                const bgColor = score >= 0.8 ? 'bg-green-100 dark:bg-green-900/40' : score >= 0.6 ? 'bg-yellow-100 dark:bg-yellow-900/40' : 'bg-orange-100 dark:bg-orange-900/40';
                return (
                  <span className={`px-2 py-1 text-xs font-medium rounded ${bgColor} ${textColor} inline-flex items-center gap-1`} title={`Confidence: ${pct}% (${serverConfidence.label}, server-side)`}>
                    <span className={`w-1.5 h-1.5 rounded-full ${dotColor}`} />
                    {pct}%
                  </span>
                );
              }

              // Fallback: client-side heuristic (before server data is fetched)
              const prov = selectedEntity.metadata?.provenance as EntityProvenance | undefined;
              const rawOcc = selectedEntity.metadata?.occurrences;
              const occ = Array.isArray(rawOcc) ? (rawOcc as OccurrenceEntry[]) : undefined;
              const confirmCount = prov?.confirmationCount ?? 0;
              const occCount = occ?.length ?? 0;
              if (confirmCount === 0 && occCount <= 1) return null;
              let score = 0.5 + confirmCount * 0.10 + Math.max(0, occCount - 1) * 0.03;
              if (prov?.createdBy?.model && prov?.lastConfirmedBy?.model && prov.createdBy.model !== prov.lastConfirmedBy.model) {
                score += 0.10;
              }
              score = Math.min(score, 1.0);
              const pct = (score * 100).toFixed(0);
              const dotColor = score >= 0.8 ? 'bg-green-500' : score >= 0.6 ? 'bg-yellow-500' : 'bg-orange-500';
              const textColor = score >= 0.8 ? 'text-green-700 dark:text-green-300' : score >= 0.6 ? 'text-yellow-700 dark:text-yellow-300' : 'text-orange-700 dark:text-orange-300';
              const bgColor = score >= 0.8 ? 'bg-green-100 dark:bg-green-900/40' : score >= 0.6 ? 'bg-yellow-100 dark:bg-yellow-900/40' : 'bg-orange-100 dark:bg-orange-900/40';
              return (
                <span className={`px-2 py-1 text-xs font-medium rounded ${bgColor} ${textColor} inline-flex items-center gap-1`} title={`Confidence: ${pct}% (${occCount} occurrences, ${confirmCount} confirmations) — client estimate`}>
                  <span className={`w-1.5 h-1.5 rounded-full ${dotColor}`} />
                  {pct}%
                </span>
              );
            })()}
          </div>

          {selectedEntity.description && (() => {
            const segments = selectedEntity.description.split(' | ').filter(Boolean);
            const descSegments = (selectedEntity.metadata?.descriptionSegments ?? []) as DescriptionSegment[];
            const entityProv = (selectedEntity.metadata?.provenance ?? null) as EntityProvenance | null;
            const rawEntityOcc = selectedEntity.metadata?.occurrences;
            const entityOccurrences = Array.isArray(rawEntityOcc) ? (rawEntityOcc as OccurrenceEntry[]) : [];
            const hasProvenance = descSegments.length > 0;
            const hasEntityProv = !!entityProv;
            const hasMergeHistory = entityOccurrences.length > 1 || (entityProv?.confirmationCount ?? 0) > 0;

            // Build runId → color index map for evolution view
            // Include entity-level provenance runIds so they get distinct colors
            const runColorMap = new Map<string, number>();
            let colorIdx = 0;
            if (entityProv?.createdBy?.runId && !runColorMap.has(entityProv.createdBy.runId)) {
              runColorMap.set(entityProv.createdBy.runId, colorIdx % RUN_COLORS.length);
              colorIdx++;
            }
            for (const seg of descSegments) {
              if (!runColorMap.has(seg.runId)) {
                runColorMap.set(seg.runId, colorIdx % RUN_COLORS.length);
                colorIdx++;
              }
            }

            // Determine if view toggle should show:
            // - Has segment provenance with multiple segments, OR
            // - Has entity-level merge history (multiple occurrences or confirmations)
            const showViewToggle = (hasProvenance && segments.length > 1) || hasMergeHistory;

            // View mode toggle (show if provenance or merge history exists)
            const viewToggle = showViewToggle ? (
              <div className="flex gap-1 mb-2">
                <button
                  onClick={() => setDescViewMode('default')}
                  className={`px-2 py-0.5 text-[10px] rounded transition-colors ${
                    descViewMode === 'default'
                      ? 'bg-gray-200 dark:bg-gray-600 text-gray-800 dark:text-gray-100 font-semibold'
                      : 'text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700'
                  }`}
                >
                  Default
                </button>
                <button
                  onClick={() => setDescViewMode('evolution')}
                  className={`px-2 py-0.5 text-[10px] rounded transition-colors ${
                    descViewMode === 'evolution'
                      ? 'bg-blue-200 dark:bg-blue-800 text-blue-800 dark:text-blue-100 font-semibold'
                      : 'text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700'
                  }`}
                >
                  Evolution
                </button>
                <button
                  onClick={() => setDescViewMode('confidence')}
                  className={`px-2 py-0.5 text-[10px] rounded transition-colors ${
                    descViewMode === 'confidence'
                      ? 'bg-green-200 dark:bg-green-800 text-green-800 dark:text-green-100 font-semibold'
                      : 'text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700'
                  }`}
                >
                  Confidence
                </button>
                <button
                  onClick={() => setDescViewMode('timeline')}
                  className={`px-2 py-0.5 text-[10px] rounded transition-colors ${
                    descViewMode === 'timeline'
                      ? 'bg-indigo-200 dark:bg-indigo-800 text-indigo-800 dark:text-indigo-100 font-semibold'
                      : 'text-gray-500 dark:text-gray-400 hover:bg-gray-100 dark:hover:bg-gray-700'
                  }`}
                >
                  Timeline
                </button>
              </div>
            ) : null;

            // Default view: simple bullet list (original behavior)
            if ((!hasProvenance && !hasMergeHistory) || descViewMode === 'default') {
              // Parse synthesized descriptions: "heading\n  - bullet\n  - bullet"
              const lines = selectedEntity.description.split('\n');
              const heading = lines[0]?.trim() || '';
              const bullets = lines.slice(1)
                .map((l) => l.replace(/^\s*-\s*/, '').trim())
                .filter(Boolean);

              // Fall back to pipe-separated segments for legacy descriptions
              if (bullets.length === 0 && segments.length > 1) {
                return (
                  <>
                    {viewToggle}
                    <ul className="text-sm text-gray-700 dark:text-gray-300 mb-3 list-disc pl-4 space-y-1">
                      {segments.map((seg, i) => (
                        <li key={i}>{renderInlineMarkdown(seg.trim())}</li>
                      ))}
                    </ul>
                  </>
                );
              }

              if (bullets.length === 0) {
                return (
                  <>
                    {viewToggle}
                    <p className="text-sm text-gray-700 dark:text-gray-300 mb-3">{renderInlineMarkdown(heading)}</p>
                  </>
                );
              }

              return (
                <>
                  {viewToggle}
                  <div className="text-sm text-gray-700 dark:text-gray-300 mb-3">
                    <p className="mb-1.5">{renderInlineMarkdown(heading)}</p>
                    <ul className="list-disc pl-4 space-y-0.5">
                      {bullets.map((b, i) => (
                        <li key={i}>{renderInlineMarkdown(b)}</li>
                      ))}
                    </ul>
                  </div>
                </>
              );
            }

            // Evolution view: color-coded by ingestion run + entity provenance timeline
            if (descViewMode === 'evolution') {
              // Build a timeline from entity-level occurrences
              const timelineEntries = entityOccurrences.map((occ) => ({
                timestamp: occ.timestamp,
                label: occ.sourceEvidenceId === 'entity-resolution'
                  ? 'Entity resolution merge'
                  : occ.sourceEvidenceId === 'ingestion-merge'
                    ? 'Merge confirmation'
                    : 'Initial ingestion',
                isMerge: occ.sourceEvidenceId === 'ingestion-merge',
                isResolution: occ.sourceEvidenceId === 'entity-resolution',
              })).sort((a, b) => a.timestamp.localeCompare(b.timestamp));

              return (
                <>
                  {viewToggle}
                  <div className="space-y-1.5 mb-3">
                    {/* Entity provenance summary banner */}
                    {(hasEntityProv || entityOccurrences.length > 0) && (
                      <div className="text-[10px] bg-gray-50 dark:bg-gray-700/50 rounded px-2.5 py-2 mb-1 border border-gray-200 dark:border-gray-600">
                        <div className="font-semibold text-gray-700 dark:text-gray-300 mb-1">Entity Provenance Timeline</div>
                        {entityProv?.createdBy && (
                          <div className="flex items-center gap-1 text-gray-600 dark:text-gray-400">
                            <span className="text-green-500">+</span>
                            <span>Created {new Date(entityProv.createdBy.timestamp).toLocaleString()}</span>
                            <span className="text-gray-400">by {entityProv.createdBy.provider}/{entityProv.createdBy.model}</span>
                          </div>
                        )}
                        {timelineEntries.filter((e) => e.isMerge).length > 0 && (
                          <div className="flex items-center gap-1 text-gray-600 dark:text-gray-400">
                            <span className="text-blue-500">~</span>
                            <span>{timelineEntries.filter((e) => e.isMerge).length} merge confirmation(s)</span>
                            <span className="text-gray-400">
                              ({new Date(timelineEntries.filter((e) => e.isMerge)[0].timestamp).toLocaleString()}
                              {timelineEntries.filter((e) => e.isMerge).length > 1 && (
                                <> &ndash; {new Date(timelineEntries.filter((e) => e.isMerge).slice(-1)[0].timestamp).toLocaleString()}</>
                              )})
                            </span>
                          </div>
                        )}
                        {timelineEntries.filter((e) => e.isResolution).length > 0 && (
                          <div className="flex items-center gap-1 text-gray-600 dark:text-gray-400">
                            <span className="text-purple-500">&#x2B83;</span>
                            <span>{timelineEntries.filter((e) => e.isResolution).length} entity resolution merge(s)</span>
                            <span className="text-gray-400">
                              ({new Date(timelineEntries.filter((e) => e.isResolution)[0].timestamp).toLocaleString()}
                              {timelineEntries.filter((e) => e.isResolution).length > 1 && (
                                <> &ndash; {new Date(timelineEntries.filter((e) => e.isResolution).slice(-1)[0].timestamp).toLocaleString()}</>
                              )})
                            </span>
                          </div>
                        )}
                        {entityProv?.lastConfirmedBy && entityProv.lastConfirmedBy.timestamp !== entityProv.createdBy?.timestamp && (
                          <div className="flex items-center gap-1 text-gray-600 dark:text-gray-400">
                            <span className="text-amber-500">&#10003;</span>
                            <span>Last confirmed {new Date(entityProv.lastConfirmedBy.timestamp).toLocaleString()}</span>
                            <span className="text-gray-400">by {entityProv.lastConfirmedBy.provider}/{entityProv.lastConfirmedBy.model}</span>
                          </div>
                        )}
                        {(entityProv?.confirmationCount ?? 0) > 0 && (
                          <div className="mt-1 text-gray-500 dark:text-gray-400">
                            Total: {entityOccurrences.length} occurrence(s), {entityProv!.confirmationCount} confirmation(s)
                          </div>
                        )}
                      </div>
                    )}

                    {/* Resolution merge history (entities absorbed via entity resolution) */}
                    {(() => {
                      const resolutionHistory = (selectedEntity.metadata?.resolutionHistory ?? []) as Array<{
                        mergedEntityId: string;
                        mergedEntityName: string;
                        ontologyClass: string;
                        timestamp: string;
                      }>;
                      if (resolutionHistory.length === 0) return null;
                      return (
                        <div className="text-[10px] bg-purple-50 dark:bg-purple-900/20 rounded px-2.5 py-2 mb-1 border border-purple-200 dark:border-purple-700">
                          <div className="font-semibold text-purple-700 dark:text-purple-300 mb-1">
                            Absorbed via Entity Resolution ({resolutionHistory.length})
                          </div>
                          {resolutionHistory.map((rec, i) => (
                            <div key={i} className="mb-1 last:mb-0">
                              <div className="flex items-start gap-1 text-gray-600 dark:text-gray-400">
                                <span className="text-purple-500 flex-shrink-0 mt-px">&#x2B83;</span>
                                <span className="font-mono break-all">{rec.mergedEntityName}</span>
                              </div>
                              <div className="text-gray-400 ml-3.5">{new Date(rec.timestamp).toLocaleString()}</div>
                            </div>
                          ))}
                        </div>
                      );
                    })()}

                    {/* Per-segment provenance */}
                    {descSegments.map((seg, i) => {
                      const cidx = runColorMap.get(seg.runId) ?? 0;
                      const colors = RUN_COLORS[cidx];
                      const confirmCount = seg.confirmations?.length ?? 0;
                      const tooltip = [
                        `Run: ${seg.runId.slice(0, 8)}...`,
                        `Provider: ${seg.provider}`,
                        `Model: ${seg.model}`,
                        `Quality: ${seg.quality}`,
                        `Time: ${new Date(seg.timestamp).toLocaleString()}`,
                        confirmCount > 0 ? `Confirmations: ${confirmCount}` : null,
                      ].filter(Boolean).join('\n');

                      return (
                        <div
                          key={i}
                          className={`text-xs rounded border-l-4 px-2.5 py-1.5 ${colors.bg} ${colors.border} text-gray-800 dark:text-gray-200`}
                          title={tooltip}
                        >
                          <div className="flex items-start gap-1.5">
                            <span className={`w-2 h-2 rounded-full flex-shrink-0 mt-0.5 ${colors.dot}`} />
                            <span className="flex-1">{renderInlineMarkdown(seg.text)}</span>
                          </div>
                          <div className="flex items-center gap-2 mt-1 text-[10px] text-gray-500 dark:text-gray-400">
                            <span>{seg.provider}/{seg.model}</span>
                            <span>{seg.quality}</span>
                            <span>{new Date(seg.timestamp).toLocaleString()}</span>
                            {confirmCount > 0 && (
                              <span className="bg-gray-200 dark:bg-gray-600 px-1 rounded">
                                +{confirmCount} confirmed
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                    {/* Run legend with dates */}
                    <div className="flex flex-wrap gap-2 mt-2 pt-2 border-t border-gray-200 dark:border-gray-700">
                      {Array.from(runColorMap.entries()).map(([runId, cidx]) => {
                        // Find earliest timestamp for this run from segments or entity provenance
                        const segTimestamps = descSegments.filter((s) => s.runId === runId).map((s) => s.timestamp);
                        const provTimestamp = entityProv?.createdBy?.runId === runId
                          ? entityProv.createdBy.timestamp
                          : entityProv?.lastConfirmedBy?.runId === runId
                            ? entityProv.lastConfirmedBy.timestamp
                            : null;
                        const allTs = [...segTimestamps, ...(provTimestamp ? [provTimestamp] : [])].sort();
                        const dateLabel = allTs.length > 0 ? new Date(allTs[0]).toLocaleString() : '';

                        return (
                          <div key={runId} className="flex items-center gap-1 text-[10px] text-gray-500 dark:text-gray-400">
                            <span className={`w-2 h-2 rounded-full ${RUN_COLORS[cidx].dot}`} />
                            <span>{runId.slice(0, 8)}</span>
                            {dateLabel && <span className="text-gray-400">({dateLabel})</span>}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </>
              );
            }

            // Timeline view: chronological timeline of all entity events
            if (descViewMode === 'timeline') {
              // Aggregate ALL events from entity metadata into a unified timeline
              interface TimelineEvent {
                timestamp: string;
                type: 'creation' | 'segment' | 'confirmation' | 'merge' | 'resolution' | 'occurrence' | 'evidence';
                icon: string;
                iconColor: string;
                label: string;
                detail?: string;
                runId?: string;
              }

              const events: TimelineEvent[] = [];

              // 1. Entity creation
              if (entityProv?.createdBy?.timestamp) {
                events.push({
                  timestamp: entityProv.createdBy.timestamp,
                  type: 'creation',
                  icon: '+',
                  iconColor: 'text-green-500',
                  label: 'Entity created',
                  detail: `${entityProv.createdBy.provider}/${entityProv.createdBy.model}`,
                  runId: entityProv.createdBy.runId,
                });
              }

              // 2. Description segment additions
              for (const seg of descSegments) {
                events.push({
                  timestamp: seg.timestamp,
                  type: 'segment',
                  icon: '\u00B6', // ¶
                  iconColor: 'text-blue-500',
                  label: `Segment added: "${seg.text.length > 60 ? seg.text.slice(0, 57) + '\u2026' : seg.text}"`,
                  detail: `${seg.provider}/${seg.model} (${seg.quality})`,
                  runId: seg.runId,
                });

                // 3. Segment confirmations
                for (const conf of (seg.confirmations ?? [])) {
                  events.push({
                    timestamp: conf.timestamp,
                    type: 'confirmation',
                    icon: '\u2713', // ✓
                    iconColor: 'text-amber-500',
                    label: `Segment confirmed: "${seg.text.length > 50 ? seg.text.slice(0, 47) + '\u2026' : seg.text}"`,
                    detail: `${conf.provider}/${conf.model}`,
                    runId: conf.runId,
                  });
                }
              }

              // 4. Entity resolution merges
              const resolutionHistory = (selectedEntity.metadata?.resolutionHistory ?? []) as Array<{
                mergedEntityId: string;
                mergedEntityName: string;
                ontologyClass: string;
                timestamp: string;
              }>;
              for (const rec of resolutionHistory) {
                events.push({
                  timestamp: rec.timestamp,
                  type: 'resolution',
                  icon: '\u2B83', // ⮃
                  iconColor: 'text-purple-500',
                  label: `Absorbed: ${rec.mergedEntityName}`,
                  detail: `Entity resolution (${rec.ontologyClass})`,
                });
              }

              // 5. Occurrence events
              for (const occ of entityOccurrences) {
                const label = occ.sourceEvidenceId === 'entity-resolution'
                  ? 'Entity resolution merge'
                  : occ.sourceEvidenceId === 'ingestion-merge'
                    ? 'Merge confirmation'
                    : 'Ingestion occurrence';
                events.push({
                  timestamp: occ.timestamp,
                  type: 'occurrence',
                  icon: '\u25C9', // ◉
                  iconColor: occ.sourceEvidenceId === 'entity-resolution' ? 'text-purple-400' : 'text-cyan-500',
                  label,
                  detail: occ.sourceEvidenceId && occ.sourceEvidenceId !== 'entity-resolution' && occ.sourceEvidenceId !== 'ingestion-merge'
                    ? `Evidence: ${occ.sourceEvidenceId.slice(0, 12)}...`
                    : undefined,
                });
              }

              // 6. Evidence link additions (sourceRefs)
              const sourceRefs = (selectedEntity.metadata?.sourceRefs ?? []) as SourceRef[];
              for (const ref of sourceRefs) {
                if (ref.addedAt) {
                  events.push({
                    timestamp: ref.addedAt,
                    type: 'evidence',
                    icon: '\uD83D\uDD17', // 🔗
                    iconColor: 'text-teal-500',
                    label: `Evidence linked: ${ref.label}`,
                    detail: ref.type,
                  });
                }
              }

              // Sort chronologically
              events.sort((a, b) => a.timestamp.localeCompare(b.timestamp));

              // Group consecutive events by runId for collapsing
              interface EventGroup {
                runId: string | null;
                events: TimelineEvent[];
              }

              const groups: EventGroup[] = [];
              for (const evt of events) {
                const lastGroup = groups[groups.length - 1];
                if (lastGroup && evt.runId && lastGroup.runId === evt.runId) {
                  lastGroup.events.push(evt);
                } else {
                  groups.push({ runId: evt.runId ?? null, events: [evt] });
                }
              }

              // Auto-collapse groups with > 3 events from same run
              // (expanded state is tracked via expandedTimelineGroups)

              // Type colors for the legend
              const typeColors: Record<TimelineEvent['type'], { bg: string; label: string }> = {
                creation: { bg: 'bg-green-100 dark:bg-green-900/40', label: 'Creation' },
                segment: { bg: 'bg-blue-100 dark:bg-blue-900/40', label: 'Segment' },
                confirmation: { bg: 'bg-amber-100 dark:bg-amber-900/40', label: 'Confirmation' },
                merge: { bg: 'bg-blue-100 dark:bg-blue-900/40', label: 'Merge' },
                resolution: { bg: 'bg-purple-100 dark:bg-purple-900/40', label: 'Resolution' },
                occurrence: { bg: 'bg-cyan-100 dark:bg-cyan-900/40', label: 'Occurrence' },
                evidence: { bg: 'bg-teal-100 dark:bg-teal-900/40', label: 'Evidence' },
              };

              // Count events by type for the summary
              const typeCounts = new Map<TimelineEvent['type'], number>();
              for (const evt of events) {
                typeCounts.set(evt.type, (typeCounts.get(evt.type) ?? 0) + 1);
              }

              return (
                <>
                  {viewToggle}
                  <div className="space-y-0 mb-3">
                    {/* Summary header */}
                    <div className="text-[10px] bg-indigo-50 dark:bg-indigo-900/20 rounded px-2.5 py-2 mb-2 border border-indigo-200 dark:border-indigo-700">
                      <div className="font-semibold text-indigo-700 dark:text-indigo-300 mb-1">
                        Entity Timeline ({events.length} event{events.length !== 1 ? 's' : ''})
                      </div>
                      <div className="flex flex-wrap gap-2">
                        {Array.from(typeCounts.entries()).map(([type, count]) => (
                          <span key={type} className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded ${typeColors[type].bg} text-gray-700 dark:text-gray-300`}>
                            {typeColors[type].label}: {count}
                          </span>
                        ))}
                      </div>
                      {events.length >= 2 && (
                        <div className="mt-1 text-gray-500 dark:text-gray-400">
                          {new Date(events[0].timestamp).toLocaleDateString()} &ndash; {new Date(events[events.length - 1].timestamp).toLocaleDateString()}
                        </div>
                      )}
                    </div>

                    {/* Vertical timeline */}
                    {events.length === 0 ? (
                      <div className="text-xs text-gray-500 dark:text-gray-400 italic px-2">
                        No timestamped events found for this entity.
                      </div>
                    ) : (
                      <div className="relative pl-4 border-l-2 border-gray-200 dark:border-gray-600 ml-2">
                        {groups.map((group, gi) => {
                          const isCollapsible = group.events.length > 3;
                          const isExpanded = expandedTimelineGroups.has(gi);
                          const displayEvents = (isCollapsible && !isExpanded)
                            ? [group.events[0], group.events[group.events.length - 1]]
                            : group.events;

                          return (
                            <React.Fragment key={gi}>
                              {isCollapsible && (
                                <button
                                  onClick={() => {
                                    setExpandedTimelineGroups((prev) => {
                                      const next = new Set(prev);
                                      if (next.has(gi)) next.delete(gi);
                                      else next.add(gi);
                                      return next;
                                    });
                                  }}
                                  className="text-[9px] text-indigo-500 dark:text-indigo-400 hover:underline mb-0.5 ml-1"
                                >
                                  {!isExpanded
                                    ? `\u25B6 ${group.events.length} events from run ${group.runId?.slice(0, 8) ?? 'unknown'}... (click to expand)`
                                    : `\u25BC Run ${group.runId?.slice(0, 8) ?? 'unknown'} (${group.events.length} events)`}
                                </button>
                              )}
                              {displayEvents.map((evt, ei) => (
                                <div key={`${gi}-${ei}`} className="relative mb-2 last:mb-0">
                                  {/* Timeline dot */}
                                  <span className={`absolute -left-[21px] top-1 w-2.5 h-2.5 rounded-full border-2 border-white dark:border-gray-800 ${
                                    evt.type === 'creation' ? 'bg-green-500' :
                                    evt.type === 'segment' ? 'bg-blue-500' :
                                    evt.type === 'confirmation' ? 'bg-amber-500' :
                                    evt.type === 'resolution' ? 'bg-purple-500' :
                                    evt.type === 'occurrence' ? 'bg-cyan-500' :
                                    evt.type === 'evidence' ? 'bg-teal-500' :
                                    'bg-gray-400'
                                  }`} />
                                  <div className="text-xs">
                                    <div className="flex items-center gap-1.5">
                                      <span className={`${evt.iconColor} font-mono text-sm leading-none`}>{evt.icon}</span>
                                      <span className="text-gray-800 dark:text-gray-200">{evt.label}</span>
                                    </div>
                                    <div className="flex items-center gap-2 mt-0.5 text-[10px] text-gray-500 dark:text-gray-400">
                                      <span>{new Date(evt.timestamp).toLocaleString()}</span>
                                      {evt.detail && <span className="text-gray-400">{evt.detail}</span>}
                                      {evt.runId && <span className="font-mono text-gray-400">{evt.runId.slice(0, 8)}</span>}
                                    </div>
                                  </div>
                                  {/* Ellipsis indicator between collapsed events */}
                                  {isCollapsible && !isExpanded && ei === 0 && displayEvents.length === 2 && (
                                    <div className="text-[10px] text-gray-400 dark:text-gray-500 ml-4 my-1 italic">
                                      ... {group.events.length - 2} more event{group.events.length - 2 !== 1 ? 's' : ''} ...
                                    </div>
                                  )}
                                </div>
                              ))}
                            </React.Fragment>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </>
              );
            }

            // Confidence view: prefer server-side scoring, fall back to client-side
            return (
              <>
                {viewToggle}
                {/* KM roadmap P5: km-core trust (shown once OKM stores it) */}
                <div className="mb-2">
                  <TrustBlock
                    metadata={selectedEntity?.metadata as Record<string, unknown> | undefined}
                    cite={selectedEntity ? `kb://okb/${selectedEntity.entityType || 'Entity'}/${selectedEntity.id}` : undefined}
                  />
                </div>
                <div className="space-y-1.5 mb-3">
                  {/* Loading indicator */}
                  {confidenceLoading && (
                    <div className="text-[10px] text-gray-500 dark:text-gray-400 italic px-1">
                      Loading server-side confidence...
                    </div>
                  )}

                  {/* Entity-level confidence summary */}
                  {(() => {
                    // Use server-side confidence if available
                    if (serverConfidence) {
                      const sc = serverConfidence;
                      const entityColorClass = confidenceColorClass(sc.score);
                      return (
                        <div className={`text-xs rounded border px-2.5 py-2 ${entityColorClass} text-gray-800 dark:text-gray-200`}>
                          <div className="flex items-center justify-between">
                            <span className="font-semibold">Entity Confidence</span>
                            <span className="font-bold text-sm px-1.5 py-0.5 rounded bg-white/60 dark:bg-black/30">
                              {(sc.score * 100).toFixed(0)}%
                            </span>
                          </div>
                          <div className="flex items-center gap-2 mt-1 text-[10px] text-gray-500 dark:text-gray-400">
                            <span>{sc.label}</span>
                            <span className="px-1 rounded bg-indigo-100 dark:bg-indigo-900/40 text-indigo-700 dark:text-indigo-300">server</span>
                          </div>
                          {/* Factor breakdown */}
                          <div className="mt-2 pt-1.5 border-t border-gray-200/50 dark:border-gray-600/50 space-y-0.5 text-[10px] text-gray-500 dark:text-gray-400">
                            <div className="font-semibold text-gray-600 dark:text-gray-300 mb-0.5">Score Breakdown</div>
                            {sc.factors.base > 0 && (
                              <div className="flex justify-between">
                                <span>Base</span>
                                <span>+{(sc.factors.base * 100).toFixed(0)}%</span>
                              </div>
                            )}
                            {sc.factors.confirmationBonus > 0 && (
                              <div className="flex justify-between">
                                <span>Confirmation bonus</span>
                                <span className="text-green-600 dark:text-green-400">+{(sc.factors.confirmationBonus * 100).toFixed(1)}%</span>
                              </div>
                            )}
                            {sc.factors.runDiversityBonus > 0 && (
                              <div className="flex justify-between">
                                <span>Run diversity</span>
                                <span className="text-blue-600 dark:text-blue-400">+{(sc.factors.runDiversityBonus * 100).toFixed(0)}%</span>
                              </div>
                            )}
                            {sc.factors.evidenceBackingBonus > 0 && (
                              <div className="flex justify-between">
                                <span>Evidence backing</span>
                                <span className="text-teal-600 dark:text-teal-400">+{(sc.factors.evidenceBackingBonus * 100).toFixed(0)}%</span>
                              </div>
                            )}
                            {sc.factors.qualityBonus > 0 && (
                              <div className="flex justify-between">
                                <span>Quality bonus</span>
                                <span className="text-purple-600 dark:text-purple-400">+{(sc.factors.qualityBonus * 100).toFixed(0)}%</span>
                              </div>
                            )}
                            {sc.factors.temporalDecay < 0 && (
                              <div className="flex justify-between">
                                <span>Temporal decay</span>
                                <span className="text-red-600 dark:text-red-400">{(sc.factors.temporalDecay * 100).toFixed(1)}%</span>
                              </div>
                            )}
                            {sc.factors.segmentConsensusBonus > 0 && (
                              <div className="flex justify-between">
                                <span>Segment consensus</span>
                                <span className="text-amber-600 dark:text-amber-400">+{(sc.factors.segmentConsensusBonus * 100).toFixed(0)}%</span>
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    }

                    // Fallback: client-side computation (when server unavailable)
                    if (!hasEntityProv && entityOccurrences.length === 0) return null;
                    const confirmCount = entityProv?.confirmationCount ?? 0;
                    const occCount = entityOccurrences.length;
                    let entityConfidence = 0.5 + confirmCount * 0.10 + Math.max(0, occCount - 1) * 0.03;
                    if (
                      entityProv?.createdBy?.model &&
                      entityProv?.lastConfirmedBy?.model &&
                      entityProv.createdBy.model !== entityProv.lastConfirmedBy.model
                    ) {
                      entityConfidence += 0.10;
                    }
                    entityConfidence = Math.min(entityConfidence, 1.0);
                    const entityColorClass = confidenceColorClass(entityConfidence);
                    const entityLabel = confidenceLabel(entityConfidence);
                    const entityModels = new Set<string>();
                    if (entityProv?.createdBy?.model) entityModels.add(entityProv.createdBy.model);
                    if (entityProv?.lastConfirmedBy?.model) entityModels.add(entityProv.lastConfirmedBy.model);
                    for (const seg of descSegments) {
                      entityModels.add(seg.model);
                    }

                    return (
                      <div className={`text-xs rounded border px-2.5 py-2 ${entityColorClass} text-gray-800 dark:text-gray-200`}>
                        <div className="flex items-center justify-between">
                          <span className="font-semibold">Entity Confidence</span>
                          <span className="font-bold text-sm px-1.5 py-0.5 rounded bg-white/60 dark:bg-black/30">
                            {(entityConfidence * 100).toFixed(0)}%
                          </span>
                        </div>
                        <div className="flex items-center gap-2 mt-1 text-[10px] text-gray-500 dark:text-gray-400">
                          <span>{entityLabel}</span>
                          <span className="px-1 rounded bg-gray-200 dark:bg-gray-600 text-gray-600 dark:text-gray-300">client</span>
                          <span>{entityModels.size} model{entityModels.size !== 1 ? 's' : ''}</span>
                          <span>{occCount} occurrence{occCount !== 1 ? 's' : ''}</span>
                          {confirmCount > 0 && (
                            <span>{confirmCount} confirmation{confirmCount !== 1 ? 's' : ''}</span>
                          )}
                        </div>
                      </div>
                    );
                  })()}

                  {/* Per-segment confidence */}
                  {(() => {
                    // Use server segment scores if available
                    if (serverConfidence?.segmentScores && serverConfidence.segmentScores.length > 0) {
                      return serverConfidence.segmentScores.map((ss, i) => {
                        const colorClass = confidenceColorClass(ss.score);
                        const segLabel = confidenceLabel(ss.score);
                        return (
                          <div
                            key={i}
                            className={`text-xs rounded border-l-4 px-2.5 py-1.5 ${colorClass} text-gray-800 dark:text-gray-200`}
                            title={`Confidence: ${(ss.score * 100).toFixed(0)}% (${segLabel}), ${ss.confirmationCount} confirmation(s), ${ss.uniqueRunCount} run(s), quality: ${ss.quality}`}
                          >
                            <div className="flex items-start justify-between gap-2">
                              <span className="flex-1">{renderInlineMarkdown(ss.textPreview)}</span>
                              <span className="flex-shrink-0 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-white/60 dark:bg-black/30">
                                {(ss.score * 100).toFixed(0)}%
                              </span>
                            </div>
                            <div className="flex items-center gap-2 mt-1 text-[10px] text-gray-500 dark:text-gray-400">
                              <span>{segLabel}</span>
                              {ss.confirmationCount > 0 && (
                                <span>+{ss.confirmationCount} confirmation{ss.confirmationCount !== 1 ? 's' : ''}</span>
                              )}
                              {ss.uniqueRunCount > 1 && (
                                <span>{ss.uniqueRunCount} runs</span>
                              )}
                            </div>
                          </div>
                        );
                      });
                    }

                    // Fallback: client-side per-segment computation
                    return descSegments.map((seg, i) => {
                      const score = computeSegmentConfidence(seg, entityProv, entityOccurrences.length);
                      const colorClass = confidenceColorClass(score);
                      const label = confidenceLabel(score);
                      const confirmCount = seg.confirmations?.length ?? 0;
                      const uniqueModels = new Set([seg.model, ...(seg.confirmations?.map((c) => c.model) ?? [])]);
                      if (entityProv?.createdBy?.model) uniqueModels.add(entityProv.createdBy.model);
                      if (entityProv?.lastConfirmedBy?.model) uniqueModels.add(entityProv.lastConfirmedBy.model);

                      return (
                        <div
                          key={i}
                          className={`text-xs rounded border-l-4 px-2.5 py-1.5 ${colorClass} text-gray-800 dark:text-gray-200`}
                          title={`Confidence: ${(score * 100).toFixed(0)}% (${label})\n${uniqueModels.size} unique model(s), ${confirmCount} segment confirmation(s), ${entityOccurrences.length} entity occurrence(s)`}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <span className="flex-1">{renderInlineMarkdown(seg.text)}</span>
                            <span className="flex-shrink-0 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-white/60 dark:bg-black/30">
                              {(score * 100).toFixed(0)}%
                            </span>
                          </div>
                          <div className="flex items-center gap-2 mt-1 text-[10px] text-gray-500 dark:text-gray-400">
                            <span>{label}</span>
                            <span>{uniqueModels.size} model{uniqueModels.size !== 1 ? 's' : ''}</span>
                            {confirmCount > 0 && (
                              <span>+{confirmCount} segment run{confirmCount !== 1 ? 's' : ''}</span>
                            )}
                          </div>
                        </div>
                      );
                    });
                  })()}
                </div>
              </>
            );
          })()}

          <div className="text-xs text-gray-500 dark:text-gray-400 space-y-1">
            <div className="flex justify-between">
              <span>Created:</span>
              <span>{formatDate(selectedEntity.createdAt)}</span>
            </div>
            <div className="flex justify-between">
              <span>Updated:</span>
              <span>{formatDate(selectedEntity.updatedAt)}</span>
            </div>
          </div>
        </div>

        {/* Section 2: Relationships — collapsible groups with colored dots */}
        {relatedEdges.length > 0 && (
          <div>
            <h5 className="font-semibold text-gray-700 dark:text-gray-300 mb-2">
              Relationships ({relatedEdges.length})
            </h5>

            {Array.from(groupedRelations.entries()).map(([type, items]) => {
              const isExpanded = expandedGroups.has(type);
              const dotColor = EDGE_DOT_COLORS[type] || 'bg-gray-300';
              const label = EDGE_LABELS[type] || type.toLowerCase().replace(/_/g, ' ');

              return (
                <div key={type} className="mb-1">
                  <button
                    onClick={() => toggleGroup(type)}
                    className={`w-full flex items-center gap-1.5 px-1 py-1 rounded text-left hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors ${getRelationColor(type)}`}
                  >
                    <span className={`w-2 h-2 rounded-full flex-shrink-0 ${dotColor}`} />
                    <span className="text-[11px] font-semibold uppercase flex-1 truncate">
                      {label}
                    </span>
                    <span className="text-[10px] bg-gray-100 dark:bg-gray-700 text-gray-500 dark:text-gray-400 px-1.5 py-0.5 rounded-full flex-shrink-0">
                      {items.length}
                    </span>
                    <span className="text-[10px] text-gray-400 dark:text-gray-500 flex-shrink-0">
                      {isExpanded ? '\u25B2' : '\u25BC'}
                    </span>
                  </button>
                  {isExpanded && (
                    <div className="space-y-0.5 mt-0.5 ml-3">
                      {items.map((item, idx) => {
                        const edge = item.edges[0];
                        const connectedKey =
                          edge.source === selectedKey ? edge.target : edge.source;
                        const direction = item.direction;
                        const fullName = getEntityNameByKey(connectedKey);

                        return (
                          <button
                            key={`${type}-${idx}`}
                            onClick={() => handleNavigateToEntity(connectedKey)}
                            className="w-full text-left text-[11px] text-gray-700 dark:text-gray-300 bg-gray-50 dark:bg-gray-700 rounded px-2 py-1.5 hover:bg-blue-50 dark:hover:bg-gray-600 transition-colors flex items-center min-w-0"
                          >
                            <span className="text-gray-400 dark:text-gray-500 text-[10px] mr-1 flex-shrink-0">
                              {direction === 'outgoing' ? '\u2192' : '\u2190'}
                            </span>
                            <span className="font-medium text-gray-900 dark:text-gray-100 truncate" title={fullName}>
                              {shortenName(fullName)}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* Section 2.5: Sources & Evidence — deep links grouped by type with age badges */}
        {sourceEvidence && (
          <div>
            <h5 className="font-semibold text-gray-700 dark:text-gray-300 mb-2">
              Sources &amp; Evidence ({sourceEvidence.totalLinks} link{sourceEvidence.totalLinks !== 1 ? 's' : ''})
            </h5>

            {/* Source document references — clickable to open paragraph viewer */}
            {sourceEvidence.totalDocs > 0 && (
              <div className="mb-2 space-y-0.5">
                {sourceEvidence.docs.map((docRef, idx) => (
                  <button
                    key={`doc-${idx}`}
                    onClick={() => openSourceDocument(docRef, selectedEntity?.id)}
                    className="w-full text-left text-[11px] text-gray-600 dark:text-gray-400 bg-gray-50 dark:bg-gray-700/50 rounded px-2.5 py-1.5 flex items-center gap-1.5 hover:bg-blue-50 dark:hover:bg-gray-600 transition-colors"
                    title={`View source document from run ${docRef.runId}`}
                  >
                    <span>{'\uD83D\uDCC4'}</span>
                    <span className="truncate flex-1">
                      Source: {docRef.runId.slice(0, 12)}...
                    </span>
                    <span className="flex-shrink-0 text-[10px] bg-blue-100 dark:bg-blue-900/40 text-blue-700 dark:text-blue-300 px-1 py-0.5 rounded">
                      {docRef.paragraphs.length} cited {'\u00B6'}
                    </span>
                    <span className="flex-shrink-0 text-[10px] text-gray-400">
                      {new Date(docRef.storedAt).toLocaleDateString()}
                    </span>
                  </button>
                ))}
              </div>
            )}

            {/* Evidence links grouped by type */}
            {Array.from(sourceEvidence.groupedRefs.entries()).map(([type, refs]) => {
              const isExpanded = expandedSourceTypes.has(type);
              const icon = EVIDENCE_TYPE_ICONS[type] || EVIDENCE_TYPE_ICONS.other;
              const typeLabel = EVIDENCE_TYPE_LABELS[type] || type;

              return (
                <div key={type} className="mb-1">
                  <button
                    onClick={() => toggleSourceType(type)}
                    className="w-full flex items-center gap-1.5 px-1 py-1 rounded text-left hover:bg-gray-50 dark:hover:bg-gray-700 transition-colors text-gray-600 dark:text-gray-400"
                  >
                    <span className="flex-shrink-0 text-sm">{icon}</span>
                    <span className="text-[11px] font-semibold flex-1 truncate">
                      {typeLabel}
                    </span>
                    <span className="text-[10px] bg-gray-100 dark:bg-gray-700 text-gray-500 dark:text-gray-400 px-1.5 py-0.5 rounded-full flex-shrink-0">
                      {refs.length}
                    </span>
                    <span className="text-[10px] text-gray-400 dark:text-gray-500 flex-shrink-0">
                      {isExpanded ? '\u25B2' : '\u25BC'}
                    </span>
                  </button>
                  {isExpanded && (
                    <div className="space-y-0.5 mt-0.5 ml-3">
                      {refs.map((ref, idx) => {
                        const ageBadge = evidenceAgeBadge(ref.addedAt);

                        // RaaS job links need auth — use proxy button instead of direct link
                        if (type === 'raas_job') {
                          return (
                            <button
                              key={`${type}-${idx}`}
                              onClick={() => openRaasJob(ref.url)}
                              className="w-full text-left text-[11px] text-blue-600 dark:text-blue-400 bg-gray-50 dark:bg-gray-700 rounded px-2 py-1.5 hover:bg-blue-50 dark:hover:bg-gray-600 transition-colors flex items-center gap-1.5 min-w-0"
                              title="View RaaS job details (authenticated proxy)"
                            >
                              <span className="truncate flex-1">{ref.label || ref.url}</span>
                              {ageBadge && (
                                <span className={`flex-shrink-0 text-[9px] px-1 py-0.5 rounded ${ageBadge.className}`}>
                                  {ageBadge.label}
                                </span>
                              )}
                              <span className="flex-shrink-0 text-gray-400 dark:text-gray-500 text-[10px]">{'\u{1F50D}'}</span>
                            </button>
                          );
                        }

                        return (
                          <a
                            key={`${type}-${idx}`}
                            href={ref.url}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="w-full text-left text-[11px] text-blue-600 dark:text-blue-400 bg-gray-50 dark:bg-gray-700 rounded px-2 py-1.5 hover:bg-blue-50 dark:hover:bg-gray-600 transition-colors flex items-center gap-1.5 min-w-0"
                            title={ref.url}
                          >
                            <span className="truncate flex-1">{ref.label || ref.url}</span>
                            {ageBadge && (
                              <span className={`flex-shrink-0 text-[9px] px-1 py-0.5 rounded ${ageBadge.className}`}>
                                {ageBadge.label}
                              </span>
                            )}
                            <span className="flex-shrink-0 text-gray-400 dark:text-gray-500 text-[10px]">{'\u2197'}</span>
                          </a>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* Section 3: Occurrence History (pattern entities only) */}
        {occurrences && (
          <div>
            <h5 className="font-semibold text-gray-700 dark:text-gray-300 mb-2">Occurrence History</h5>
            <div className="bg-amber-50 dark:bg-amber-900/30 rounded p-3 mb-2">
              <p className="text-sm text-amber-800 dark:text-amber-200 font-medium">
                {occurrences.total} occurrence{occurrences.total !== 1 ? 's' : ''}
                {occurrences.recentCount > 0 && (
                  <span className="ml-1">(last 7 days: {occurrences.recentCount})</span>
                )}
              </p>
            </div>
            <div className="space-y-1 max-h-40 overflow-y-auto">
              {occurrences.timestamps.slice(0, 20).map((ts, idx) => (
                <div key={idx} className="text-xs text-gray-600 dark:text-gray-400 bg-gray-50 dark:bg-gray-700 rounded px-2 py-1">
                  {formatDate(occurrences.extractTs(ts))}
                </div>
              ))}
              {occurrences.timestamps.length > 20 && (
                <p className="text-xs text-gray-400 dark:text-gray-500 italic">
                  ...and {occurrences.timestamps.length - 20} more
                </p>
              )}
            </div>
          </div>
        )}

        {/* Section 4: Raw Metadata (expandable) */}
        <div>
          <button
            onClick={() => setShowRawMetadata(!showRawMetadata)}
            className="flex items-center gap-1 text-sm font-semibold text-gray-600 dark:text-gray-400 hover:text-gray-800 dark:hover:text-gray-200"
          >
            <span className={`transform transition-transform ${showRawMetadata ? 'rotate-90' : ''}`}>
              &gt;
            </span>
            Raw Metadata
          </button>

          {showRawMetadata && (
            <pre className="mt-2 p-3 bg-gray-900 text-green-400 text-xs rounded overflow-x-auto max-h-60 overflow-y-auto">
              {JSON.stringify(selectedEntity.metadata, null, 2)}
            </pre>
          )}
        </div>
      </div>

      {/* Source Document Modal — paragraph viewer with citation highlights */}
      {sourceDocModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
          onClick={() => setSourceDocModal(null)}
        >
          <div
            className="bg-white dark:bg-gray-800 rounded-lg shadow-xl w-[600px] max-w-[90vw] max-h-[80vh] flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal header */}
            <div className="flex items-center justify-between p-4 border-b border-gray-200 dark:border-gray-700">
              <div>
                <h4 className="text-sm font-semibold text-gray-800 dark:text-gray-100">Source Document</h4>
                <p className="text-[10px] text-gray-500 dark:text-gray-400 mt-0.5">
                  Run: {sourceDocModal.runId.slice(0, 16)}...
                  {sourceDocModal.doc && (
                    <span className="ml-2">
                      {sourceDocModal.doc.domain} &middot; {new Date(sourceDocModal.doc.storedAt).toLocaleString()}
                    </span>
                  )}
                </p>
              </div>
              <button
                onClick={() => setSourceDocModal(null)}
                className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 text-lg leading-none"
                aria-label="Close modal"
              >
                x
              </button>
            </div>

            {/* Modal body */}
            <div className="flex-1 overflow-y-auto p-4">
              {sourceDocModal.loading && (
                <div className="text-center text-gray-500 dark:text-gray-400 py-8">
                  Loading source document...
                </div>
              )}

              {sourceDocModal.error && (
                <div className="bg-red-50 dark:bg-red-900/30 text-red-700 dark:text-red-300 rounded p-3 text-sm">
                  {sourceDocModal.error}
                </div>
              )}

              {sourceDocModal.candidates && (
                <div className="space-y-2" data-testid="source-doc-candidates">
                  <p className="text-xs text-gray-600 dark:text-gray-300">
                    This entity was found in a batch of {sourceDocModal.candidates.length} pages, and its
                    references do not say which one. Pick the page to open; the cited paragraphs
                    ({sourceDocModal.highlightParagraphs.map((p) => `\u00B6${p}`).join(', ')}) are highlighted in it.
                  </p>
                  {sourceDocModal.candidates.map((c) => (
                    <button
                      key={c.runId}
                      type="button"
                      onClick={() => openSourceDocument({ runId: c.runId, paragraphs: sourceDocModal.highlightParagraphs, storedAt: c.storedAt })}
                      className="w-full text-left rounded px-3 py-2 text-xs bg-gray-50 dark:bg-gray-700/40 hover:bg-blue-50 dark:hover:bg-gray-700 border border-gray-200 dark:border-gray-600"
                    >
                      <span className="block text-gray-800 dark:text-gray-100 truncate">{c.title || c.runId}</span>
                      <span className="text-[10px] text-gray-500 dark:text-gray-400">{c.paragraphCount} paragraphs · {c.domain}</span>
                    </button>
                  ))}
                </div>
              )}

              {sourceDocModal.doc && (
                <div className="space-y-2">
                  {/* Paragraph legend */}
                  <div className="text-[10px] text-gray-500 dark:text-gray-400 mb-3 flex items-center gap-2">
                    <span className="inline-flex items-center gap-1">
                      <span className="w-2 h-2 rounded-sm bg-yellow-200 dark:bg-yellow-800 border border-yellow-400 dark:border-yellow-600" />
                      Cited paragraph
                    </span>
                    <span>{sourceDocModal.doc.paragraphs.length} paragraph{sourceDocModal.doc.paragraphs.length !== 1 ? 's' : ''} total</span>
                    <span>{sourceDocModal.highlightParagraphs.length} cited</span>
                  </div>

                  {/* Paragraphs with highlighting */}
                  {sourceDocModal.doc.paragraphs.map((para, idx) => {
                    const paraNum = idx + 1; // 1-based
                    const isCited = sourceDocModal.highlightParagraphs.includes(paraNum);
                    // Find evidence links associated with this paragraph
                    const paraLinks = sourceDocModal.doc!.evidenceLinks.filter(
                      (link) => link.paragraph === paraNum
                    );

                    return (
                      <div
                        key={idx}
                        className={`rounded px-3 py-2 text-xs leading-relaxed ${
                          isCited
                            ? 'bg-yellow-50 dark:bg-yellow-900/30 border-l-4 border-yellow-400 dark:border-yellow-600 text-gray-800 dark:text-gray-200'
                            : 'bg-gray-50 dark:bg-gray-700/30 text-gray-600 dark:text-gray-400'
                        }`}
                      >
                        <div className="flex items-start gap-2">
                          <span className="flex-shrink-0 text-[9px] text-gray-400 dark:text-gray-500 mt-0.5 font-mono w-4 text-right">
                            {'\u00B6'}{paraNum}
                          </span>
                          <span className="flex-1 whitespace-pre-wrap">{para}</span>
                        </div>
                        {/* Inline evidence links for this paragraph */}
                        {paraLinks.length > 0 && (
                          <div className="mt-1.5 ml-6 flex flex-wrap gap-1">
                            {paraLinks.map((link, linkIdx) => (
                              <a
                                key={linkIdx}
                                href={link.url}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="inline-flex items-center gap-0.5 text-[9px] text-blue-600 dark:text-blue-400 bg-blue-50 dark:bg-blue-900/30 rounded px-1.5 py-0.5 hover:bg-blue-100 dark:hover:bg-blue-800/40 transition-colors"
                                title={link.url}
                              >
                                <span>{EVIDENCE_TYPE_ICONS[link.type as EvidenceLinkType] || EVIDENCE_TYPE_ICONS.other}</span>
                                <span className="truncate max-w-[200px]">{link.label || link.type}</span>
                                <span>{'\u2197'}</span>
                              </a>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* RaaS Job Details Modal — JSON viewer for authenticated RaaS API data */}
      {raasJobModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50"
          onClick={() => setRaasJobModal(null)}
        >
          <div
            className="bg-white dark:bg-gray-800 rounded-lg shadow-xl w-[600px] max-w-[90vw] max-h-[80vh] flex flex-col"
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal header */}
            <div className="flex items-center justify-between p-4 border-b border-gray-200 dark:border-gray-700">
              <div>
                <h4 className="text-sm font-semibold text-gray-800 dark:text-gray-100">RaaS Job Details</h4>
                <p className="text-[10px] text-gray-500 dark:text-gray-400 mt-0.5 font-mono">
                  {raasJobModal.uuid}
                </p>
              </div>
              <button
                onClick={() => setRaasJobModal(null)}
                className="text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 text-lg leading-none"
                aria-label="Close modal"
              >
                x
              </button>
            </div>

            {/* Modal body */}
            <div className="flex-1 overflow-y-auto p-4">
              {raasJobModal.loading && (
                <div className="text-center text-gray-500 dark:text-gray-400 py-8">
                  Loading RaaS job details...
                </div>
              )}

              {raasJobModal.error && (
                <div className="bg-red-50 dark:bg-red-900/30 text-red-700 dark:text-red-300 rounded p-3 text-sm">
                  {raasJobModal.error}
                </div>
              )}

              {raasJobModal.data && (
                <pre className="text-xs text-gray-700 dark:text-gray-300 bg-gray-50 dark:bg-gray-900 rounded p-3 overflow-x-auto whitespace-pre-wrap font-mono">
                  {JSON.stringify(raasJobModal.data, null, 2)}
                </pre>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
