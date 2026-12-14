// Pure logic of the auto recap plugin: settings, the decision when to recap,
// the prompt, and cleaning of the model's answer. No OpenCode imports, so this
// file is covered by plain `node --test`.

/**
 * How it is known that you are away from the session on screen:
 * - `focus`: the terminal window has lost the focus.
 * - `idle`: no key was pressed for the waiting time.
 * - `auto`: `focus`, once the terminal has reported a focus change at least
 *   once; `idle` until then. Covers terminals that never report focus.
 */
export type Trigger = 'focus' | 'idle' | 'auto'

export const TRIGGERS: readonly Trigger[] = ['focus', 'idle', 'auto']

/** What the terminal has reported about its focus so far. */
export type Focus = 'unknown' | 'focused' | 'blurred'

export interface Settings {
  /** Automatic recaps are on unless the user switched them with /recap-auto. */
  readonly auto: boolean
  /** What counts as being away. */
  readonly trigger: Trigger
  /**
   * Also write recaps for session tabs that are open but not on screen. They
   * are written when the tab is left and shown when you come back after the
   * waiting time.
   */
  readonly tabs: boolean
  /**
   * How long you must be away for a recap to be shown. Without focus reporting,
   * also the silence after which one is written.
   */
  readonly idleMs: number
  /**
   * A session gets automatic recaps once the user has sent this many messages,
   * or once the model has worked in it for `minWorkMs`, whichever comes first.
   *
   * Two thresholds, because neither fits every way of working. Counting
   * messages misses the long job: one prompt, a quarter of an hour of work,
   * "too short". Measuring work misses the long conversation: twenty quick
   * answers from a fast model add up to very little. See `isSubstantial`.
   */
  readonly minUserMessages: number
  /** The other threshold: how long the model must have worked. See `minUserMessages`. */
  readonly minWorkMs: number
  /** Longest recap shown; longer answers are cut at a word boundary. */
  readonly maxChars: number
  /**
   * Also recap a session automatically when another session used the model after
   * it. Off by default: with a local model that keeps one conversation cached,
   * such a recap is slow and throws away the other session's cache.
   */
  readonly recapColdSessions: boolean
  /**
   * How long an automatic recap that is being written may keep the model once
   * another session on the same model starts a turn. 0 gives it up at once, so
   * that a recap never delays a prompt. A recap that is given up is lost: its
   * session is no longer the last to have used the model.
   */
  readonly graceMs: number
  /**
   * Providers whose sessions get automatic recaps. Empty means all. Use it to
   * keep automatic recaps to a local model, so that a paid one is never billed.
   */
  readonly providers: readonly string[]
  /** Language of the recap. Undefined follows the conversation. */
  readonly language: string | undefined
  /** Extra instructions added to the recap prompt. */
  readonly instructions: string | undefined
  /**
   * Show the time a recap was written, in the format of the message timestamps
   * plugin. Needs that plugin; without it no time is shown.
   */
  readonly showTime: boolean
  /** Optional file that receives one line per decision change, for debugging. */
  readonly debugLog: string | undefined
}

const MAX_INSTRUCTIONS = 600
const MAX_LANGUAGE = 60

/** A trimmed, single-line string of at most `max` characters, or undefined. */
function text(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined

  const cleaned = value.replace(/\s+/g, ' ').trim().slice(0, max)

  return cleaned === '' ? undefined : cleaned
}

export const DEFAULTS = {
  trigger: 'auto',
  idleMinutes: 3,
  minUserMessages: 3,
  minWorkMinutes: 3,
  maxChars: 400,
  graceSeconds: 0,
} as const

function numberIn(value: unknown, min: number, max: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
    ? value
    : fallback
}

/** Reads the plugin options from the config. Wrong or missing values keep the default. */
export function readSettings(options: Readonly<Record<string, unknown>> | undefined): Settings {
  const raw = options ?? {}

  return {
    auto: raw.auto !== false,
    trigger: TRIGGERS.includes(raw.trigger as Trigger) ? (raw.trigger as Trigger) : DEFAULTS.trigger,
    tabs: raw.tabs !== false,
    idleMs: Math.round(numberIn(raw.idleMinutes, 0.05, 24 * 60, DEFAULTS.idleMinutes) * 60_000),
    minUserMessages: Math.floor(numberIn(raw.minUserMessages, 1, 1000, DEFAULTS.minUserMessages)),
    minWorkMs: Math.round(numberIn(raw.minWorkMinutes, 0.05, 24 * 60, DEFAULTS.minWorkMinutes) * 60_000),
    maxChars: Math.floor(numberIn(raw.maxChars, 80, 2000, DEFAULTS.maxChars)),
    recapColdSessions: raw.recapColdSessions === true,
    graceMs: Math.round(numberIn(raw.graceSeconds, 0, 120, DEFAULTS.graceSeconds) * 1000),
    providers: Array.isArray(raw.providers)
      ? raw.providers.filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '').map((entry) => entry.trim())
      : [],
    language: text(raw.language, MAX_LANGUAGE),
    instructions: text(raw.instructions, MAX_INSTRUCTIONS),
    showTime: raw.showTime !== false,
    debugLog: typeof raw.debugLog === 'string' && raw.debugLog.length > 0 ? raw.debugLog : undefined,
  }
}

export interface MessageLike {
  readonly id: string
  readonly type: string
  readonly time: { readonly created: number; readonly completed?: number }
}

/**
 * How long the model has worked in a session: the time from start to completion
 * of each of its steps, added up. Steps still under way do not count.
 *
 * It is one of the two measures of whether a session is worth a recap: see
 * `isSubstantial`.
 */
export function workTime(messages: readonly MessageLike[]): number {
  let total = 0

  for (const message of messages) {
    const completed = message.time.completed

    if (message.type === 'assistant' && completed !== undefined && completed > message.time.created) {
      total += completed - message.time.created
    }
  }

  return total
}

// Entries the transcript gets when a setting is switched. They add nothing to
// the conversation, so they must not make a recap look outdated.
const SETTING_MESSAGES: ReadonlySet<string> = new Set(['agent-switched', 'model-switched', 'location-switched'])

/**
 * Identifies the state of a conversation: the ID of its newest message. A recap
 * belongs to one state and is outdated as soon as the conversation moves on.
 */
export function stateKey(messages: readonly MessageLike[]): string | undefined {
  let newest: MessageLike | undefined

  for (const message of messages) {
    if (SETTING_MESSAGES.has(message.type)) continue

    if (
      newest === undefined ||
      message.time.created > newest.time.created ||
      (message.time.created === newest.time.created && message.id > newest.id)
    ) {
      newest = message
    }
  }

  return newest?.id
}

export function countUserMessages(messages: readonly MessageLike[]): number {
  return messages.filter((message) => message.type === 'user').length
}

export interface Snapshot {
  readonly now: number
  /** Automatic recaps are switched on. */
  readonly auto: boolean
  /** The session this snapshot is about, if any. */
  readonly sessionID: string | undefined
  /**
   * The session is the one on screen in this window. False for a session tab
   * that is open in the background.
   */
  readonly onScreen: boolean
  /** Another window is already writing a recap for this state. */
  readonly claimedElsewhere: boolean
  /** The session and all its subagents are idle. */
  readonly idle: boolean
  readonly stateKey: string | undefined
  readonly userMessages: number
  /** How long the model has worked in the session so far. */
  readonly workMs: number
  /** When the last turn finished. 0 when unknown, which counts as long ago. */
  readonly turnEndedAt: number
  /** What the terminal has reported about its focus. */
  readonly focus: Focus
  /** When the terminal lost the focus. 0 while it has it, or when that is unknown. */
  readonly blurredAt: number
  /** Latest of: last key press, session opened, plugin started. */
  readonly lastInputAt: number
  /** The session's provider is one that gets automatic recaps. */
  readonly providerAllowed: boolean
  /** State the stored recap of this session belongs to. */
  readonly recapKey: string | undefined
  /** State an automatic recap was last tried for, whether it worked or not. */
  readonly attemptedKey: string | undefined
  /** A recap request is running. */
  readonly generating: boolean
  /** A session outside this one's family is running a turn. */
  readonly otherSessionRunning: boolean
  /** No other session ran a turn after this one, so the model still has it cached. */
  readonly lastToUseModel: boolean
}

export type Decision =
  | { readonly type: 'generate' }
  | { readonly type: 'wait'; readonly reason: string }

const wait = (reason: string): Decision => ({ type: 'wait', reason })

/** Decides whether an automatic recap should be requested now. */
export function decide(snapshot: Snapshot, settings: Settings): Decision {
  if (!snapshot.auto) return wait('auto off')
  if (snapshot.sessionID === undefined) return wait('no session on screen')
  if (snapshot.generating) return wait('recap in progress')
  if (!snapshot.idle) return wait('session busy')
  if (snapshot.stateKey === undefined) return wait('no messages loaded')
  if (!isSubstantial(snapshot, settings)) return wait('session too short')
  if (!snapshot.providerAllowed) return wait('provider not listed')
  if (snapshot.recapKey === snapshot.stateKey) return wait('recap is current')
  if (snapshot.attemptedKey === snapshot.stateKey) return wait('already tried for this state')
  if (snapshot.claimedElsewhere) return wait('another window is writing it')
  if (snapshot.otherSessionRunning) return wait('another session is running')
  if (!snapshot.lastToUseModel && !settings.recapColdSessions) {
    return wait('another session used the model last')
  }

  const notYet = notAwayYet(snapshot, settings)

  return notYet === undefined ? { type: 'generate' } : wait(notYet)
}

/**
 * True when the session is worth a recap: a session you can take in at a glance
 * is quicker to reread than to summarize.
 *
 * Either of two things makes a session substantial, and one is enough:
 *
 * - The user has sent `minUserMessages` messages. This catches a conversation,
 *   several exchanges, however short each one is.
 * - The model has worked in it for `minWorkMs`. This catches a job: one prompt
 *   that starts minutes of work, which is when the user looks away and a recap
 *   helps most. In the 28 Claude Code sessions of the Trace Commons agent
 *   traces dataset (huggingface.co/datasets/trace-commons/agent-traces,
 *   December 2026), the first or second turn lasted three minutes or longer
 *   in 20.
 *
 * Both are kept because people work differently, step by step or by handing
 * over whole tasks, and models differ in speed by an order of magnitude. Each
 * way of working reaches one of the two thresholds, and each can be moved
 * without touching the other.
 */
export function isSubstantial(snapshot: Snapshot, settings: Settings): boolean {
  return snapshot.userMessages >= settings.minUserMessages || snapshot.workMs >= settings.minWorkMs
}

/**
 * Why no recap is to be written for the session yet, or undefined when one is.
 *
 * Writing a recap and showing it are separate. It is written as early as it is
 * known that you have left: at that moment a model server that keeps one
 * conversation cached still has this one, so the recap is quick and takes
 * nothing from whatever you do next. Whether it is then shown depends on how
 * long you were away: see `absentLongEnough` and `wasAwayLongEnough`.
 *
 * - A background tab was left when you switched to another one.
 * - The session on screen, in a terminal that reports its focus, was left when
 *   the terminal lost the focus.
 * - The session on screen, in a terminal that does not report its focus, can
 *   only be judged by silence: the waiting time must have passed since the last
 *   turn and since the last key press. Here leaving and having been away long
 *   enough are the same moment.
 */
export function notAwayYet(snapshot: Snapshot, settings: Settings): string | undefined {
  if (!snapshot.onScreen) return undefined

  if (usesFocus(settings.trigger, snapshot.focus)) {
    return snapshot.focus !== 'blurred' ? 'terminal is focused' : undefined
  }

  const sinceTurn = snapshot.now - snapshot.turnEndedAt

  if (sinceTurn < settings.idleMs) return `turn ended ${Math.floor(sinceTurn / 1000)}s ago`

  const sinceInput = snapshot.now - snapshot.lastInputAt

  return sinceInput < settings.idleMs ? `key pressed ${Math.floor(sinceInput / 1000)}s ago` : undefined
}

/**
 * True when you have been away from the session on screen for the waiting
 * time, so that a recap of it may be shown. A recap after a glance at another
 * window would only be noise.
 *
 * With focus reporting, the time is counted from the moment the terminal lost
 * the focus. It does not matter when the turn finished: leave during a long
 * job and come back just after it ends, and you were away for all of it.
 * Without focus reporting, being away is judged by silence, as in `notAwayYet`.
 */
export function absentLongEnough(snapshot: Snapshot, settings: Settings): boolean {
  if (!snapshot.onScreen) return false

  if (usesFocus(settings.trigger, snapshot.focus)) {
    return snapshot.focus === 'blurred' && snapshot.blurredAt > 0 && snapshot.now - snapshot.blurredAt >= settings.idleMs
  }

  return notAwayYet(snapshot, settings) === undefined
}

/**
 * True when a tab you return to was left for the waiting time, so that a recap
 * written in the meantime is worth showing. A recap of something you read a
 * moment ago would only be noise. `lastOnScreen` is undefined for a session
 * this window has not shown before, which counts as a long absence.
 */
export function wasAwayLongEnough(lastOnScreen: number | undefined, now: number, settings: Settings): boolean {
  return lastOnScreen === undefined || now - lastOnScreen >= settings.idleMs
}

/**
 * True when being away is judged by the terminal's focus, false when it is
 * judged by key presses.
 */
export function usesFocus(trigger: Trigger, focus: Focus): boolean {
  if (trigger === 'focus') return true
  if (trigger === 'idle') return false

  return focus !== 'unknown'
}

/** A window's note that it is writing the recap for one state of a session. */
export interface Claim {
  readonly key: string
  readonly by: string
  readonly at: number
}

/**
 * True when another window holds a claim on this state that is still fresh.
 * Session tabs are shared between windows, so without this every open window
 * would ask for the same recap.
 */
export function isClaimedElsewhere(
  claim: Claim | undefined,
  key: string | undefined,
  me: string,
  now: number,
  ttlMs: number,
): boolean {
  return claim !== undefined && key !== undefined && claim.key === key && claim.by !== me && now - claim.at < ttlMs
}

/**
 * The order in which sessions are considered: the one on screen first, then the
 * background tabs, the most recently finished first. No session twice.
 */
export function orderCandidates(
  current: string | undefined,
  background: readonly { readonly id: string; readonly turnEndedAt: number }[],
): string[] {
  const rest = [...background]
    .sort((a, b) => b.turnEndedAt - a.turnEndedAt)
    .map((entry) => entry.id)
    .filter((id) => id !== current)

  return [...new Set(current === undefined ? rest : [current, ...rest])]
}

/** True when sessions of this provider get automatic recaps. */
export function isProviderAllowed(providers: readonly string[], providerID: string | null | undefined): boolean {
  if (providers.length === 0) return true

  return typeof providerID === 'string' && providers.includes(providerID)
}

export interface ModelLike {
  readonly id: string
  readonly providerID: string
}

export interface SessionLike {
  readonly id: string
  readonly time: { readonly busy?: number; readonly idle?: number }
  readonly model?: ModelLike | null
}

/**
 * Keeps the sessions that share a model server with `family`: the family itself
 * and every session on the same model. A session on another model does not
 * touch this model's cache. Sessions whose model is unknown are kept, to be safe.
 */
export function sessionsOnModel(
  sessions: readonly SessionLike[],
  family: ReadonlySet<string>,
  model: ModelLike | null | undefined,
): SessionLike[] {
  return sessions.filter(
    (session) =>
      family.has(session.id) ||
      model == null ||
      session.model == null ||
      (session.model.id === model.id && session.model.providerID === model.providerID),
  )
}

/** When a session last ran a turn: the later of its start and its end. */
function lastRun(session: SessionLike): number {
  return Math.max(session.time.busy ?? 0, session.time.idle ?? 0)
}

/**
 * True when no session outside `family` ran a turn after the family did. Then
 * the family's conversation is the one a single-slot model server has cached.
 */
export function isLastToUseModel(sessions: readonly SessionLike[], family: ReadonlySet<string>): boolean {
  let own = 0
  let others = 0

  for (const session of sessions) {
    if (family.has(session.id)) own = Math.max(own, lastRun(session))
    else others = Math.max(others, lastRun(session))
  }

  return own >= others
}

/** True when a session outside `family` is in the middle of a turn. */
export function isOtherSessionRunning(sessions: readonly SessionLike[], family: ReadonlySet<string>): boolean {
  return sessions.some(
    (session) => !family.has(session.id) && (session.time.busy ?? 0) > (session.time.idle ?? 0),
  )
}

export function buildPrompt(options: Pick<Settings, 'language' | 'instructions'> = { language: undefined, instructions: undefined }): string {
  const language =
    options.language === undefined ? 'the language the conversation is held in' : options.language

  return [
    'The user stepped away from this conversation and is now coming back to it.',
    `Write a recap for them in ${language}. It must be very short: two sentences at the very most, 40 words at the very most.`,
    'First say what is being worked on overall. Then give the current state: what was last done or checked, and what is waiting for the user, if anything.',
    'Answer with the recap only, as plain text: no markdown, no list, no heading, no introduction such as "Recap:".',
    'Do not call tools, do not continue the work and do not answer earlier questions.',
    ...(options.instructions === undefined ? [] : [`Also follow these instructions from the user: ${options.instructions}`]),
  ].join(' ')
}

/** Turns the model's answer into one clean line, or '' when nothing usable is left. */
export function cleanRecap(raw: unknown, maxChars: number): string {
  if (typeof raw !== 'string') return ''

  // Only markdown markup is removed. Characters that are part of the text, as in
  // snake_case, issue #12 or a > b, stay.
  let text = raw
    .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, ' ')
    .replace(/<think(?:ing)?>[\s\S]*$/i, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^[ \t]*(?:#{1,6}|>|[-*+])[ \t]+/gm, '')
    .replace(/\*\*(?=\S)(.+?)(?<=\S)\*\*/g, '$1')
    .replace(/(?<![\w*])\*(?=\S)(.+?)(?<=\S)\*(?![\w*])/g, '$1')
    .replace(/`+/g, '')
    // Control characters, such as terminal escape sequences, have no place in a
    // line of text on screen.
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  text = text.replace(/^(?:recap|summary)\s*[:\-–—]\s*/i, '').trim()

  if (text.length <= maxChars) return text

  const cut = text.slice(0, maxChars - 1)
  const space = cut.lastIndexOf(' ')

  return `${(space > maxChars * 0.6 ? cut.slice(0, space) : cut).replace(/[\s,;:.]+$/, '')}…`
}

export interface Recap {
  readonly key: string
  readonly text: string
  readonly at: number
}

/** Drops the oldest stored recaps so the store never grows past `keep` sessions. */
export function prune(bySession: Record<string, Recap>, keep: number): void {
  const ids = Object.keys(bySession)

  if (ids.length <= keep) return

  ids
    .sort((a, b) => (bySession[a]?.at ?? 0) - (bySession[b]?.at ?? 0))
    .slice(0, ids.length - keep)
    .forEach((id) => {
      delete bySession[id]
    })
}

/**
 * The service the message timestamps plugin publishes for other plugins: the
 * time format the user has chosen there. See that plugin's README.
 */
export interface TimestampService {
  readonly version: 1
  /** False while the user has timestamps switched off. */
  enabled(): boolean
  /** Formats a time in milliseconds the way message timestamps are shown. */
  format(ms: number, now?: number): string
  /** Calls the listener after the settings change. Returns a function that stops it. */
  subscribe?(listener: () => void): () => void
}

/** Where the message timestamps plugin publishes its service on `globalThis`. */
export const TIMESTAMP_SERVICE_KEY = Symbol.for('message-timestamps.api')

/**
 * Looks the service up. It is optional: undefined when the message timestamps
 * plugin is not loaded, or publishes a version this plugin does not know.
 */
export function findTimestampService(scope: object = globalThis): TimestampService | undefined {
  try {
    const candidate = (scope as Record<symbol, unknown>)[TIMESTAMP_SERVICE_KEY]

    if (
      typeof candidate === 'object' &&
      candidate !== null &&
      (candidate as { version?: unknown }).version === 1 &&
      typeof (candidate as { enabled?: unknown }).enabled === 'function' &&
      typeof (candidate as { format?: unknown }).format === 'function'
    ) {
      return candidate as TimestampService
    }
  } catch {
    // an unreadable slot means no service
  }

  return undefined
}

/**
 * The time to show behind a recap written at `at`, or '' for none. There is a
 * time only when the service is there and the user has timestamps switched on.
 */
export function recapTime(service: TimestampService | undefined, at: number, now: number): string {
  if (service === undefined || at <= 0) return ''

  try {
    if (!service.enabled()) return ''

    const text = service.format(at, now)

    return typeof text === 'string' ? text.trim() : ''
  } catch {
    return ''
  }
}
