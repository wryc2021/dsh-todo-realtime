/**
 * dsh-todo-realtime — host-side todo watchdog for DeepSeek Harness.
 *
 * The todo list is still written by the model; this plugin makes the model
 * reconcile it at every model-step boundary where actual work happened after
 * the last todo update. It never edits the list itself and never fabricates
 * progress: it only appends a short, source-attributed context reminder.
 *
 * Mechanics:
 *  - one host-only session projection (`todoRealtime`) folds `todo/write`,
 *    `tool/call`, `assistant/message` and our own reminder `user/message`
 *    events into plain JSON state;
 *  - an `agent/pre-step` listener appends the reminder to the step's messages
 *    once the recorded list is still unfinished, at least `intervalSteps`
 *    assistant messages have passed since the last update (or reminder), and
 *    at least one non-todo tool call happened since the last todo update.
 */

import { z as zod } from 'zod'
import z from '@deepseek-ai/schemastery'
import { createUserMessage } from '@deepseek-ai/dsh-llm'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'todo-realtime'

/** Services this plugin needs before it activates. */
export const inject = ['tools', 'sessionProjections']

/** Source kind stamped on the context-only messages this plugin injects. */
export const SOURCE_KIND = 'plugin:todo-realtime'

/** Host-only projection key (not part of SessionProjectionMap, no wire view). */
export const PROJECTION_KEY = 'todoRealtime'

/** Bump whenever the persisted state shape or fold semantics change. */
const STATE_VERSION = 2

/** Wording shared by the normal reminder and its emergency fallback. */
const QUIET_NOTE = 'Maintenance reminder only — no need to tell the user about this note unless they ask.'

/** Tools whose execution replaces the recorded todo list. */
const TODO_TOOLS = new Set(['todo_write', 'todo_write_plus'])

/** Upper bound on distinct tool names kept in the projection. */
const MAX_TRACKED_TOOLS = 10

/** Schemastery validation for the plugin row config. */
export const Config = z.object({
  intervalSteps: z.number().step(1).min(1).max(1000).default(1),
  maxReminderChars: z.number().step(1).min(1500).max(16000).default(2600),
})

const todoItemSchema = zod.object({
  content: zod.string(),
  status: zod.union([zod.literal('pending'), zod.literal('in_progress'), zod.literal('completed')]),
})

/** Runtime validator for persisted projection cells. */
export const stateSchema = zod.object({
  todos: zod.array(todoItemSchema).nullable(),
  writes: zod.number(),
  lastWriteSeq: zod.number().nullable(),
  stepsSinceAnchor: zod.number(),
  // Work since the last todo/write (what the recorded list has yet to account for).
  work: zod.array(zod.object({ name: zod.string(), count: zod.number() })),
  workTotal: zod.number(),
  // Work since the last reminder (the "since the last check" delta).
  checkWork: zod.array(zod.object({ name: zod.string(), count: zod.number() })),
  checkTotal: zod.number(),
  reminders: zod.number(),
  lastReminderSeq: zod.number().nullable(),
})

/** Initial projection state for a fresh session log. */
export function initialState() {
  return {
    todos: null,
    writes: 0,
    lastWriteSeq: null,
    stepsSinceAnchor: 0,
    work: [],
    workTotal: 0,
    checkWork: [],
    checkTotal: 0,
    reminders: 0,
    lastReminderSeq: null,
  }
}

/** Add one tool call to a bounded, ordered name/count list. */
function tally(entries, toolName) {
  const index = entries.findIndex(entry => entry.name === toolName)
  if (index >= 0) {
    const next = entries.slice()
    next[index] = { name: toolName, count: entries[index].count + 1 }
    return next
  }
  const next = [...entries, { name: toolName, count: 1 }]
  return next.length > MAX_TRACKED_TOOLS ? next.slice(next.length - MAX_TRACKED_TOOLS) : next
}

/** Whether a recorded list exists and still has open items. */
export function hasUnfinished(todos) {
  return Array.isArray(todos) && todos.some(todo => todo.status !== 'completed')
}

/**
 * Pure projection transition. Uninterested events return the same reference.
 * @param {ReturnType<typeof initialState>} state
 * @param {{type: string, seq: number, data: any}} event
 */
export function applyEvent(state, event) {
  if (event.type === 'todo/write') {
    const raw = event.data?.todos
    if (!Array.isArray(raw)) return state
    const todos = raw.map(todo => ({ content: String(todo.content), status: todo.status }))
    return {
      ...state,
      todos,
      writes: state.writes + 1,
      lastWriteSeq: event.seq,
      stepsSinceAnchor: 0,
      work: [],
      workTotal: 0,
      checkWork: [],
      checkTotal: 0,
    }
  }
  if (event.type === 'tool/call') {
    const toolName = event.data?.name
    if (typeof toolName !== 'string' || toolName.length === 0 || TODO_TOOLS.has(toolName)) return state
    return {
      ...state,
      work: tally(state.work, toolName),
      workTotal: state.workTotal + 1,
      checkWork: tally(state.checkWork, toolName),
      checkTotal: state.checkTotal + 1,
    }
  }
  if (event.type === 'assistant/message') {
    if (!hasUnfinished(state.todos)) return state
    return { ...state, stepsSinceAnchor: state.stepsSinceAnchor + 1 }
  }
  if (event.type === 'user/message' && event.data?.source?.kind === SOURCE_KIND) {
    // A reminder starts a new watch window: the next one needs fresh tool work
    // after this reminder, so an unchanged list is never re-nagged without work.
    // `work`/`workTotal` stay intact: they describe the whole span since the
    // last todo/write, which the recorded list has still not accounted for.
    return {
      ...state,
      stepsSinceAnchor: 0,
      checkWork: [],
      checkTotal: 0,
      reminders: state.reminders + 1,
      lastReminderSeq: event.seq,
    }
  }
  return state
}

/** Clip text to a maximum length, marking the cut with an ellipsis. */
function clip(text, max) {
  return text.length <= max ? text : text.slice(0, max - 1) + '…'
}

/** Compact one-line summary of a tool tally. */
function formatWork(work, total) {
  if (total === 0) return ''
  const parts = work.map(entry => (entry.count > 1 ? `${entry.name} ×${entry.count}` : entry.name))
  return clip(parts.join(', '), 140)
}

/**
 * Render the model-facing reminder. Never exceeds `maxChars`.
 * @param {ReturnType<typeof initialState>} state
 * @param {string[]} toolNames todo tools available to the agent, preferred first
 * @param {number} maxChars
 */
export function renderReminder(state, toolNames, maxChars = 2600) {
  const todos = state.todos ?? []
  const unfinished = todos.filter(todo => todo.status !== 'completed')
  const completed = todos.length - unfinished.length
  const active = unfinished.filter(todo => todo.status === 'in_progress').length
  const toolHint = toolNames.map(n => '`' + n + '`').join(' or ')
  const toolsText = formatWork(state.work, state.workTotal)
  const checkText = formatWork(state.checkWork, state.checkTotal)
  const delta = state.checkTotal > 0 && state.reminders > 0
    ? ` (${state.checkTotal} more since the last check${checkText ? `: ${checkText}` : ''})`
    : ''

  const head = [
    '<system-reminder>',
    '[todo-realtime] Automatic todo check: tool calls happened after the recorded task list was last written.',
    `Since the last todo/write: ${state.workTotal} tool call(s)${toolsText ? ` — ${toolsText}` : ''}${delta}.`,
    `Recorded list: ${completed} completed, ${active} in progress, ${unfinished.length - active} pending.`,
    'Unfinished items:',
  ]
  const itemLines = unfinished.map((todo, index) =>
    `${index + 1}. [${todo.status}] ${JSON.stringify(clip(todo.content, 240))}`)
  const tail = [
    'Reconcile the list with what actually happened before your next action: mark an item `completed` only when its work or tool results verify it is finished; mark what is genuinely underway `in_progress`; keep later work `pending`. Rewrite, add, or drop items when they no longer match the task. Call ' +
      toolHint + ' with `todos` set to the complete replacement array. If tracking no longer helps, clear the list with `todos: []`. ' + QUIET_NOTE,
    '</system-reminder>',
  ]

  // Reserve room for the omission note up front when the whole list cannot fit,
  // so a truncated list is always announced as truncated.
  const fixed = head.join('\n').length + tail.join('\n').length
  const allItems = itemLines.map(line => line + '\n').join('').length
  const noteFor = omitted => `[${omitted} more unfinished item(s) omitted here; refer to the full list you wrote earlier and rebuild it accurately.]`
  const fitsAll = fixed + allItems <= maxChars
  const reserve = fitsAll ? 0 : noteFor(unfinished.length).length + 1
  let budget = maxChars - fixed - reserve
  const kept = []
  for (const line of itemLines) {
    const cost = line.length + 1
    if (cost > budget) break
    kept.push(line)
    budget -= cost
  }
  const omitted = unfinished.length - kept.length
  if (omitted > 0) kept.push(noteFor(omitted))
  const text = [...head, ...kept, ...tail].join('\n')
  if (text.length <= maxChars) return text
  return [
    '<system-reminder>',
    `[todo-realtime] Automatic todo check: ${state.workTotal} tool call(s) happened since the last todo/write; reconcile the list now with ${toolHint} by sending the complete replacement \`todos\` array (mark verified finished work \`completed\`, what is underway \`in_progress\`, later work \`pending\`).`,
    QUIET_NOTE,
    '</system-reminder>',
  ].join('\n')
}

/** Todo tools currently resolvable for this agent, preferred order. */
export function availableTodoTools(ctx, agent) {
  const names = []
  for (const toolName of ['todo_write_plus', 'todo_write']) {
    try {
      if (ctx.tools.get(toolName, agent) !== undefined) names.push(toolName)
    } catch {
      // Ambiguous or unavailable registry view: skip that name.
    }
  }
  return names
}

/**
 * Decide whether a reminder belongs in this pre-step. Pure; exported for tests.
 * @returns {string | null} the reminder text, or null when no reminder should be sent
 */
export function reminderFor(state, toolNames, intervalSteps, maxChars) {
  if (toolNames.length === 0) return null
  if (!hasUnfinished(state.todos)) return null
  if (state.stepsSinceAnchor < intervalSteps) return null
  // Fresh tool work is required since the last reminder (first check: since the
  // last todo/write). Without it the list is not re-nagged on every step.
  if (state.checkTotal === 0) return null
  return renderReminder(state, toolNames, maxChars)
}

/**
 * Register the projection and the pre-step listener.
 * @param {any} ctx Cordis context carrying tools, sessionProjections and agent events
 * @param {{intervalSteps?: number, maxReminderChars?: number}} [config]
 */
export function apply(ctx, config) {
  const intervalSteps = config?.intervalSteps ?? 1
  const maxReminderChars = config?.maxReminderChars ?? 2600

  const ready = ctx.sessionProjections.register({
    key: PROJECTION_KEY,
    stateVersion: STATE_VERSION,
    stateSchema,
    init: initialState,
    apply: applyEvent,
  })

  // The outermost listener appends the snapshot after downstream pre-step context.
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const handle = await ready
    ctx.fiber.assertActive()
    const decision = await next()
    if (decision.kind === 'reject' || signal.aborted) return decision

    const toolNames = availableTodoTools(ctx, agent)
    if (toolNames.length === 0) return decision

    const state = handle.stateOf(agent.session)
    const text = reminderFor(state, toolNames, intervalSteps, maxReminderChars)
    if (text === null) return decision

    return {
      ...decision,
      messages: [
        ...decision.messages,
        createUserMessage({
          content: [{ type: 'text', text }],
          source: {
            kind: SOURCE_KIND,
            form: 'snapshot',
            sections: [{ name: PROJECTION_KEY, text }],
          },
        }),
      ],
    }
  }, { prepend: true })
}
