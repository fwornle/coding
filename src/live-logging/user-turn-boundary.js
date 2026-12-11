/**
 * Which user-role transcript entries start a new turn.
 *
 * Claude Code writes much more than the developer's prompts as `type:'user'`,
 * `role:'user'` entries: the body of a skill the agent just invoked, the image
 * attached to a prompt, the compaction summary, a command caveat, a background
 * task's completion notice, a message from another session. Treating every one
 * of them as a new prompt cut real turns apart. A turn that invoked a skill was
 * observed as "invoked a skill, no artifacts", and everything it did afterwards
 * went to an exchange whose "prompt" was the skill text. A prompt with an image
 * became two turns, the second "prompted" by the image path. Each fragment
 * fired its own observation with a fraction of the turn's tool calls, so the
 * Artifacts line read "none" for work that wrote files, and the semantic dedup
 * then dropped the fragments that mattered.
 *
 * Claude Code marks these entries:
 *   origin.kind 'human'              the developer's prompt
 *   origin.kind 'task-notification' background task finished
 *   origin.kind 'peer'               another session's message (also isMeta)
 *   isMeta / sourceToolUseID         skill body, image, caveat, system reminder
 *   isCompactSummary                 the summary a compaction writes
 * Older transcripts have no `origin`; the fallbacks below keep their behaviour
 * except for the injected kinds that carry isMeta / isCompactSummary.
 */

/**
 * @param {object} message one transcript entry
 * @returns {'tool_result'|'prompt'|'trigger'|'injected'|null}
 *   null for entries that are not user-role at all;
 *   'prompt'   a person typed it — always a new turn;
 *   'trigger'  an automated event (background task done, peer message);
 *   'injected' context Claude Code added (skill body, image, compaction summary).
 * Use opensTurn() for the boundary decision; the kinds are for logging.
 */
export function userEntryKind(message) {
  if (!message || message.type !== 'user' || message.message?.role !== 'user') return null;
  const content = message.message.content;
  if (Array.isArray(content) && content.some((b) => b?.type === 'tool_result' && b.tool_use_id)) {
    return 'tool_result';
  }

  const origin = message.origin && typeof message.origin === 'object' ? message.origin.kind : undefined;
  if (origin === 'task-notification' || origin === 'peer') return 'trigger';
  if (origin === 'human') return 'prompt';

  if (message.isCompactSummary || message.isMeta || message.sourceToolUseID) return 'injected';

  // Transcripts written before `origin` existed.
  const text = typeof content === 'string'
    ? content
    : Array.isArray(content) ? content.map((b) => (typeof b?.text === 'string' ? b.text : '')).join('\n') : '';
  if (/^\s*<task-notification>/.test(text)) return 'trigger';
  return 'prompt';
}

/**
 * True when the exchange's last assistant message ended the turn.
 */
export function turnHasEnded(exchange) {
  return Boolean(exchange) && exchange.stopReason === 'end_turn';
}

/**
 * Does this entry open a new turn, given the turn in progress?
 *
 * A prompt always does. Anything else does only when no turn is open or the
 * open one has ended — measured over 101 transcripts (2026-10..12):
 *   while a turn runs: skill bodies, attached images, slash-command bodies,
 *     notifications that land mid-turn — all part of that turn;
 *   after a turn ended: background-task notices (154), peer messages (28),
 *     the compaction summary (43), "Continue: …" instructions — each makes the
 *     agent start new work, which is a turn of its own.
 *
 * @param {object} message transcript entry
 * @param {{stopReason?: string}|null} current the open turn (null: none)
 */
export function opensTurn(message, current) {
  const kind = userEntryKind(message);
  if (kind === 'prompt') return true;
  if (kind === 'trigger' || kind === 'injected') return !current || turnHasEnded(current);
  return false;
}
