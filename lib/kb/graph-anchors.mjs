// Where an artifact sits in the graph: its HOME (lib/kb/relation-vocabulary.mjs).
//
// Every Observation, Digest and Insight is homed by ONE `about` edge in the
// structural node it concerns — its Project (an insight built for a subsystem
// area is homed in that area by the key-insight build). The home is what keeps
// a new row from landing as an orphan, and what a viewer hangs it under.
//
// Who PRODUCED a row (the observation writer, the consolidator, a UKB run) is
// provenance, kept in `metadata.provenance`/`createdBy` — not an edge. The old
// `capturedBy` edge was that provenance dressed as a placement: every
// observation pointed at the writer, every insight at the consolidator.
//
// One implementation for every writer, so the project entity a row is homed in
// is the one the consolidator creates (PascalCase of the repo id, under the
// System root), never a near-duplicate.

/** The Project entity's name for a repo/project id: `rapid-llm-proxy` -> `RapidLlmProxy`. */
export function projectEntityName(project) {
  return String(project ?? '')
    .split(/[-_]/)
    .filter(Boolean)
    .map((seg) => seg.charAt(0).toUpperCase() + seg.slice(1).toLowerCase())
    .join('')
}

export const SYSTEM_ROOT_NAME = 'CollectiveKnowledge'

/** Add `r` unless an edge with the same (from, type, to) exists. km-core's addRelation is not idempotent. */
export async function addRelationOnce(kmStore, r) {
  const existing = await kmStore.findRelations({ from: r.from, to: r.to, type: r.type })
  if (Array.isArray(existing) && existing.length > 0) return false
  await kmStore.addRelation(r)
  return true
}

/**
 * The id of `project`'s Project entity, created (under the System root) when
 * missing. `provenance` is the writer's km-core stamp, required to create.
 * Returns null for an empty or 'unknown' project.
 */
export async function ensureProjectEntity(kmStore, project, { provenance, source } = {}) {
  const name = projectEntityName(project)
  if (!name || name === 'Unknown') return null
  const projects = await kmStore.findByOntologyClass('Project')
  let id = projects.find((p) => p && p.name === name)?.id
  if (!id) {
    if (!provenance) return null
    id = await kmStore.putEntity(
      {
        name,
        entityType: 'Project',
        ontologyClass: 'Project',
        description: `Project anchor for ${project} — created so the knowledge learned in it has a home in the graph.`,
        metadata: { source: source ?? provenance.provider, team: project, project },
      },
      { provenance },
    )
  }
  const systems = await kmStore.findByOntologyClass('System')
  const rootId = systems.find((s) => s && s.name === SYSTEM_ROOT_NAME)?.id
  if (rootId && id) {
    await addRelationOnce(kmStore, { from: rootId, to: id, type: 'contains', metadata: { source: source ?? 'graph-anchors' } })
  }
  return id
}

/**
 * Home `artifactId` in `project`'s Project entity (one `about` edge). An
 * artifact that already has a home keeps it — the key-insight build homes
 * some insights in a subsystem area, which is deeper and correct.
 */
export async function homeInProject(kmStore, artifactId, project, opts = {}) {
  if (!artifactId) return null
  const homes = await kmStore.findRelations({ from: artifactId, type: 'about' })
  if (Array.isArray(homes) && homes.length > 0) return homes[0].to
  const projectId = await ensureProjectEntity(kmStore, project, opts)
  if (!projectId) return null
  await addRelationOnce(kmStore, {
    from: artifactId, to: projectId, type: 'about',
    metadata: { source: opts.source ?? 'graph-anchors', at: new Date().toISOString() },
  })
  return projectId
}

const HOMED_CLASSES = new Set(['Observation', 'Digest', 'Insight'])

/**
 * Home every artifact an accepted changeset put. The consolidator and the writer
 * home their own rows, but a proposal (the gap miner, `kb propose`) names only the
 * entity: accepted, it stood in the graph with no link to its project.
 * @returns {Promise<string[]>} the artifacts that have a home now
 */
export async function homeChangesetArtifacts(kmStore, changeset, opts = {}) {
  const homed = []
  for (const op of changeset?.ops ?? []) {
    if (op.type !== 'putEntity' || !op.entity?.id) continue
    const e = await kmStore.getEntity(op.entity.id)
    if (!e || !HOMED_CLASSES.has(e.ontologyClass ?? e.entityType)) continue
    if (await homeInProject(kmStore, e.id, e.metadata?.project, opts)) homed.push(e.id)
  }
  return homed
}
