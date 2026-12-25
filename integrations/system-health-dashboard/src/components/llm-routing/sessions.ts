/**
 * Which agent session a recorded call belongs to, and what that session is called.
 *
 * A row's `taskId` is not always a session: one-off checks, benchmark cells and
 * experiments send ids of their own. Only an id an agent launch gives counts here;
 * anything else is shown on its row as it is, without a filter chip or a tint.
 */

/** What names a call's session. */
export interface SessionRef {
  group: string
  session?: string
  taskId?: string
}

export interface SessionRow extends SessionRef {
  id: number
  timestamp: string
}

/** glass-pi-20261222-110738-df861b, or with a tmux name glass-pi-e2fe-20261222-171705-65a1b0. The stamp is local time. */
const GLASS_ID = /^glass-[a-z0-9]+(?:-[0-9a-f]{4})?-\d{4}(\d{2})(\d{2})-(\d{2})(\d{2})\d{2}-[0-9a-f]{6}$/
/** Claude Code's own session id. */
const UUID = /^([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/** opencode's own session id. */
const OPENCODE_ID = /^ses_\w+$/

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

/**
 * What a session is shown as: its tmux name (glass-pi-e2fe); for a session without
 * one, the agent and when it started (pi · Dec 22 11:07); for an agent's own id,
 * the agent and enough of the id to find it. '' when the call is in no session.
 */
export function sessionLabelOf(r: SessionRef): string {
  if (r.session) return r.session
  const id = String(r.taskId || '')
  const glass = GLASS_ID.exec(id)
  if (glass) return `${r.group} · ${MONTHS[Number(glass[1]) - 1] ?? glass[1]} ${Number(glass[2])} ${glass[3]}:${glass[4]}`
  const uuid = UUID.exec(id)
  if (uuid) return `${r.group} · ${uuid[1]}`
  if (OPENCODE_ID.test(id)) return `${r.group} · …${id.slice(-6)}`
  return ''
}

/** The value ?session= is asked with: the short name, or the raw task id; '' for a call in no session. */
export const sessionKeyOf = (r: SessionRef): string => (sessionLabelOf(r) ? r.session || r.taskId || '' : '')

/**
 * A key no two rows share. `id` alone repeats: glass lists its own token DB and
 * coding's together, and each numbers its rows itself. React leaves stale rows
 * behind on a repeated key, and a click opens every row that has it.
 */
export const rowKeyOf = (r: SessionRow): string => `${r.id}|${r.timestamp}|${r.taskId || ''}`

export interface SessionSummary { key: string; label: string; taskId: string; group: string; calls: number; first: string; last: string }

/** The calls of one task id, as the decisions API counts them over the whole window. */
export interface TaskCalls extends SessionRef { calls: number; first: string; last: string }

/** A listed row as the calls of its task: what there is to count from without the API's own `sessions`. */
export const callOf = (r: SessionRow): TaskCalls => ({ group: r.group, session: r.session, taskId: r.taskId, calls: 1, first: r.timestamp, last: r.timestamp })

/** The sessions among `tasks`, most called first. One session may span several task ids. */
export function sessionsOf(tasks: readonly TaskCalls[]): SessionSummary[] {
  const m = new Map<string, SessionSummary>()
  for (const t of tasks) {
    const key = sessionKeyOf(t)
    if (!key) continue
    const s = m.get(key)
    if (!s) {
      m.set(key, { key, label: sessionLabelOf(t), taskId: t.taskId || key, group: t.group, calls: t.calls, first: t.first, last: t.last })
      continue
    }
    s.calls += t.calls
    if (t.first < s.first) s.first = t.first
    if (t.last > s.last) s.last = t.last
  }
  return [...m.values()].sort((a, b) => b.calls - a.calls || a.key.localeCompare(b.key))
}

/** Sessions by agent, for a menu: the agent whose session was last active first, and so within an agent. */
export function sessionsByAgent(sessions: readonly SessionSummary[]): { agent: string; sessions: SessionSummary[] }[] {
  const m = new Map<string, SessionSummary[]>()
  for (const s of [...sessions].sort((a, b) => b.last.localeCompare(a.last))) m.set(s.group, [...(m.get(s.group) ?? []), s])
  return [...m.entries()].map(([agent, list]) => ({ agent, sessions: list }))
}
