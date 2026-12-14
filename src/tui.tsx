// @jsxImportSource @opentui/solid
//
// Auto recap for the OpenCode terminal UI.
//
// Modelled on Claude Code's session recap: when you have been away from a session
// for a few minutes, a one or two sentence recap is waiting above the prompt when
// you come back.
//
// The recap is written when you leave: when the terminal window loses the focus,
// or when you switch to another session tab. At that moment the model still has
// the conversation cached. It is shown only if you then stay away for the waiting
// time. In a terminal that does not report its focus, being away is judged by
// silence instead: no key pressed for the waiting time.
// The question goes through `session.generate`, which answers from the session's
// context without adding anything to the transcript.
import { appendFileSync } from 'node:fs'
import { Plugin } from '@opencode/plugin/tui'
import { For, Show } from 'solid-js'
import {
  buildPrompt,
  cleanRecap,
  countUserMessages,
  decide,
  findTimestampService,
  isClaimedElsewhere,
  isLastToUseModel,
  isProviderAllowed,
  isOtherSessionRunning,
  absentLongEnough,
  orderCandidates,
  prune,
  readSettings,
  recapTime,
  sessionsOnModel,
  stateKey,
  wasAwayLongEnough,
  workTime,
  type Claim,
  type Decision,
  type Focus,
  type ModelLike,
  type Recap,
  type SessionLike,
  type Snapshot,
} from './core.ts'

const TICK_MS = 2_000
// A recap of a large session that the model no longer has cached reads the whole
// context first, which can take minutes on a local model.
const REQUEST_TIMEOUT_MS = 600_000
// Consecutive failed ticks after which the plugin stops instead of failing forever.
const MAX_TICK_FAILURES = 5
// How long an answer about the other sessions on the server stays valid.
const USAGE_TTL_MS = 10_000
// The server lists sessions newest first; the model's last users are among these.
const USAGE_SESSIONS = 30
const MAX_SAVED = 40
// A claim on a recap is honoured for as long as the request may take. After a
// crash it expires by itself.
const CLAIM_TTL_MS = REQUEST_TIMEOUT_MS
// Time for a claim to reach the other windows before it is checked again. Shared
// storage was measured to arrive within about 200 ms.
const CLAIM_SETTLE_MS = 600
// Longest wait for a write to shared storage. A write that never returns must
// not leave the plugin waiting forever.
const STORAGE_TIMEOUT_MS = 5_000
// After shared storage has not answered, a recap is left alone for this long
// and then tried again.
const STORAGE_RETRY_MS = 30_000
const TITLE = 'Auto recap'

/** What the other sessions on the server are doing with the model. */
interface Usage {
  readonly at: number
  readonly otherSessionRunning: boolean
  readonly lastToUseModel: boolean
}

interface Job {
  readonly sessionID: string
  readonly key: string
  readonly manual: boolean
  readonly controller: AbortController
}

/** What the slot shows for one session. */
interface View {
  text: string
  time: string
  working: boolean
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

/** Shared storage did not confirm a write in time. It may well do so later. */
class StorageBusy extends Error {
  constructor() {
    super('Shared storage did not answer.')
  }
}

/** Waits for a storage write, but not forever. */
const written = (write: Promise<void>) =>
  Promise.race([
    write,
    sleep(STORAGE_TIMEOUT_MS).then(() => {
      throw new StorageBusy()
    }),
  ])

/**
 * True unless the window that wrote a claim is known to be gone. A window's
 * name starts with its process ID, and all windows that share the storage run
 * on this machine. A window that is closed, or crashes, in the middle of a
 * recap leaves its claim behind; without this check the others would wait for
 * it until the claim expires.
 *
 * A claim that carries this process's ID under another name was written by an
 * earlier run of the plugin in this same window, before it was reloaded. That
 * run is over, so its claim counts as gone too.
 *
 * A process ID can be given to a new, unrelated process after the window is
 * gone. The claim then looks alive and is honoured until it expires. That is
 * rare and costs one late recap, so nothing more is done about it.
 */
const windowAlive = (name: string, me: string): boolean => {
  const pid = Number(name.split('-')[0])

  if (!Number.isInteger(pid) || pid <= 0) return true
  if (pid === process.pid) return name === me

  try {
    process.kill(pid, 0)

    return true
  } catch (error) {
    // No permission to signal it means it exists.
    return (error as { code?: string }).code === 'EPERM'
  }
}

export default Plugin.define({
  id: 'auto-recap',
  setup(context) {
    const settings = readSettings(context.options)
    // Tells this window apart from the others that share the same storage.
    const me = `${process.pid}-${Math.random().toString(36).slice(2, 10)}`

    // Durable: survives restarts and is shared by every open window.
    // What /recap-auto last chose. 'config' means it was never used, so the
    // `auto` option decides.
    const [choice, updateChoice] = context.storage.store('choice', {
      initial: { auto: 'config' as 'config' | 'on' | 'off' },
    })
    const autoOn = () => (choice.auto === 'config' ? settings.auto : choice.auto === 'on')
    const [saved, updateSaved] = context.storage.store('recaps', {
      initial: { bySession: {} as Record<string, Recap> },
    })
    // Which window is writing which recap. Session tabs are shared between
    // windows, so each of them would otherwise ask for the same one.
    const [claims, updateClaims] = context.storage.store('claims', {
      initial: { bySession: {} as Record<string, Claim> },
    })
    // What the slot shows right now, per session. A store, so the slot re-renders
    // on change.
    const [views, setViews] = context.storage.memory('views', {
      initial: { bySession: {} as Record<string, View> },
    })

    const attempted = new Map<string, string>()
    // Sessions found cold, with the state they were in. A cold session stays
    // cold until it runs a turn itself, so it is not checked again before that.
    const cold = new Map<string, string>()
    // When each session last finished a turn, as seen by this window.
    const turnEnds = new Map<string, number>()
    // When each session was last on screen in this window. A background tab is
    // only recapped by a window that has shown it: the same tabs appear in every
    // window, and another window may be the one you are reading it in.
    const lastOnScreen = new Map<string, number>()
    // The state of each session for which a recap may be shown. A recap is
    // written as soon as you leave a session, but shown only once you have
    // really been away: see `reveal`.
    const revealed = new Map<string, string>()
    // Sessions you have just returned to after a long absence, until their
    // messages are loaded and the state they are in is known.
    const returned = new Set<string>()
    const usages = new Map<string, Usage>()
    // Sessions whose recap is not to be tried before the given time, because
    // shared storage did not answer.
    const retryAfter = new Map<string, number>()
    const lastLogged = new Map<string, string>()
    // Unknown until the terminal reports a focus change.
    let focus: Focus = 'unknown'
    // When the terminal lost the focus; 0 while it has it.
    let blurredAt = 0
    // Last key press. Opening a session and starting the plugin count as well.
    let lastInput = Date.now()
    let shownSession: string | undefined
    let job: Job | undefined
    let usageLoading = false
    let tickFailures = 0
    let stopTimeUpdates: (() => void) | undefined
    // The timer that gives a recap up after `graceSeconds`, while it is pending.
    let graceTimer: ReturnType<typeof setTimeout> | undefined
    let stopped = false

    /** The recap line as words, with the time as the last, unbreakable one. */
    const recapWords = (view: View | undefined) => {
      if (view === undefined) return []
      if (view.working) return ['※', 'Writing', 'a', 'recap…']

      return ['※', 'Recap', '·', ...view.text.split(' '), ...(view.time === '' ? [] : [`· ${view.time}`])]
    }

    /** Writes a line to the debug log, once per change and per subject. */
    const debug = (line: string, subject = '') => {
      if (settings.debugLog === undefined || lastLogged.get(subject) === line) return

      lastLogged.set(subject, line)

      try {
        appendFileSync(settings.debugLog, `${new Date().toISOString()} ${line}\n`)
      } catch {
        // debugging aid only
      }
    }

    const currentSessionID = () => {
      const route = context.ui.router.current()

      return route.type === 'session' ? route.sessionID : undefined
    }

    const familyOf = (sessionID: string) => [sessionID, ...context.data.session.family(sessionID)]

    const isIdle = (sessionID: string) =>
      familyOf(sessionID).every((id) => context.data.session.status(id) === 'idle')

    const modelOf = (sessionID: string): ModelLike | null | undefined =>
      context.data.session.get(sessionID)?.model

    const turnEndedAt = (sessionID: string) =>
      Math.max(
        context.data.session.get(sessionID)?.time?.idle ?? 0,
        ...familyOf(sessionID).map((id) => turnEnds.get(id) ?? 0),
      )

    /**
     * The session tabs this window writes background recaps for: open tabs that
     * were on its screen at some point since it started.
     */
    const backgroundTabs = (current: string | undefined): string[] => {
      if (!settings.tabs) return []

      try {
        if (!context.ui.tabs.enabled()) return []

        return context.ui.tabs
          .list()
          .map((tab) => tab.sessionID)
          .filter((id) => id !== current && lastOnScreen.has(id))
      } catch {
        // No tabs in this OpenCode version: the session on screen is all there is.
        return []
      }
    }

    /** True when another window that still exists is writing the recap for this state. */
    const claimedElsewhere = (sessionID: string | undefined, key: string | undefined): boolean => {
      const held = sessionID ? claims.bySession[sessionID] : undefined

      return isClaimedElsewhere(held, key, me, Date.now(), CLAIM_TTL_MS) && windowAlive(held!.by, me)
    }

    const snapshot = (sessionID: string | undefined, current: string | undefined): Snapshot => {
      const now = Date.now()
      const messages = sessionID ? context.data.session.message.list(sessionID) : []
      const key = stateKey(messages)
      const usage = sessionID ? usages.get(sessionID) : undefined
      const known = usage !== undefined && now - usage.at <= USAGE_TTL_MS ? usage : undefined

      return {
        now,
        auto: autoOn(),
        sessionID,
        onScreen: sessionID !== undefined && sessionID === current,
        claimedElsewhere: claimedElsewhere(sessionID, key),
        idle: sessionID !== undefined && isIdle(sessionID),
        stateKey: key,
        userMessages: countUserMessages(messages),
        workMs: workTime(messages),
        turnEndedAt: sessionID ? turnEndedAt(sessionID) : 0,
        focus,
        blurredAt,
        lastInputAt: lastInput,
        providerAllowed: isProviderAllowed(settings.providers, sessionID ? modelOf(sessionID)?.providerID : undefined),
        recapKey: sessionID ? saved.bySession[sessionID]?.key : undefined,
        attemptedKey: sessionID ? attempted.get(sessionID) : undefined,
        generating: job !== undefined,
        // Until the server has been asked, assume the model is free. `check` asks
        // before it lets a recap start.
        otherSessionRunning: known?.otherSessionRunning ?? false,
        lastToUseModel: known?.lastToUseModel ?? true,
      }
    }

    /**
     * Asks the server what every session is doing, in all directories. The
     * terminal's own session list covers only the current directory.
     */
    const loadUsage = async (sessionID: string, key: string | undefined) => {
      if (usageLoading) return

      usageLoading = true

      let sessions: readonly SessionLike[] = []

      try {
        const response = (await context.client.session.list({ limit: USAGE_SESSIONS })) as
          | { data?: readonly SessionLike[] }
          | readonly SessionLike[]

        sessions = Array.isArray(response) ? response : ((response as { data?: readonly SessionLike[] }).data ?? [])
      } catch (error) {
        // If the server cannot answer, the recap request will fail on its own.
        debug(`usage check failed error=${String(error)}`)
      }

      try {
        const family = new Set(familyOf(sessionID))
        const onModel = sessionsOnModel(sessions, family, modelOf(sessionID))
        const usage: Usage = {
          at: Date.now(),
          otherSessionRunning: isOtherSessionRunning(onModel, family),
          lastToUseModel: isLastToUseModel(onModel, family),
        }

        usages.set(sessionID, usage)

        if (!usage.lastToUseModel && key !== undefined) cold.set(sessionID, key)
      } finally {
        usageLoading = false
      }

      if (!stopped) tick()
    }

    /**
     * The time behind the recap comes from the message timestamps plugin, when
     * it is loaded and switched on. It is looked up on every check, so it does
     * not matter which plugin loads first or whether that one is reloaded.
     */
    const timeOf = (at: number) => {
      if (!settings.showTime) return ''

      const service = findTimestampService()

      // Hear about setting changes at once. The subscription outlives a reload
      // of that plugin, so one is enough.
      if (service?.subscribe !== undefined && stopTimeUpdates === undefined) {
        try {
          stopTimeUpdates = service.subscribe(() => tick())
        } catch {
          // the next check picks a change up anyway
        }
      }

      return recapTime(service, at, Date.now())
    }

    /**
     * Notes that a recap for the session's present state may be shown. That is
     * the case when you have just come back to its tab after a long absence, and
     * when it is on screen and you have been away from the terminal for the
     * waiting time. Once noted, it stays shown until the conversation moves on.
     */
    const reveal = (state: Snapshot) => {
      const sessionID = state.sessionID

      if (sessionID === undefined || state.stateKey === undefined || !state.onScreen) return

      if (returned.delete(sessionID) || (state.idle && absentLongEnough(state, settings))) {
        if (revealed.get(sessionID) !== state.stateKey) debug(`reveal session=${sessionID} key=${state.stateKey}`)

        revealed.set(sessionID, state.stateKey)
      }
    }

    /** Shows a session's stored recap only while it still describes the conversation. */
    const refreshView = (state: Snapshot) => {
      const sessionID = state.sessionID

      if (sessionID === undefined) return

      const recap = saved.bySession[sessionID]
      const fresh =
        recap !== undefined &&
        state.idle &&
        recap.key === state.stateKey &&
        revealed.get(sessionID) === recap.key
      const working = job !== undefined && job.manual && job.sessionID === sessionID
      const next: View = {
        text: fresh && !working ? recap.text : '',
        time: fresh && !working ? timeOf(recap.at) : '',
        working,
      }
      const shown = views.bySession[sessionID]

      if (shown !== undefined && shown.text === next.text && shown.time === next.time && shown.working === next.working) {
        return
      }

      setViews((draft) => {
        draft.bySession[sessionID] = next
      })
    }

    /** Forgets the views of sessions that are no longer considered. */
    const dropViews = (keep: ReadonlySet<string>) => {
      const gone = Object.keys(views.bySession).filter((id) => !keep.has(id))

      if (gone.length === 0) return

      setViews((draft) => {
        for (const id of gone) delete draft.bySession[id]
      })
    }

    /**
     * Takes the recap for one state of a session, so that the other windows leave
     * it alone. Returns false when another window got there first.
     */
    const claim = async (sessionID: string, key: string): Promise<boolean> => {
      if (claimedElsewhere(sessionID, key)) return false

      await written(
        updateClaims((draft) => {
          const now = Date.now()

          // Claims left behind by a window that is gone go out with the next one.
          for (const [id, other] of Object.entries(draft.bySession)) {
            if (now - other.at >= CLAIM_TTL_MS || !windowAlive(other.by, me)) delete draft.bySession[id]
          }

          draft.bySession[sessionID] = { key, by: me, at: now }
        }),
      )
      // Two windows can claim in the same moment. The storage keeps one of the
      // two; after it has settled, both read the same winner.
      await sleep(CLAIM_SETTLE_MS)

      return claims.bySession[sessionID]?.by === me
    }

    /**
     * Gives the claim back. Not waited for. If the write fails, `releaseStale`
     * gives it back at a later check.
     */
    const release = (sessionID: string) => {
      if (claims.bySession[sessionID]?.by !== me) return

      void updateClaims((draft) => {
        if (draft.bySession[sessionID]?.by === me) delete draft.bySession[sessionID]
      }).catch(() => {})
    }

    /**
     * Gives back every claim of this window that no recap is being written for
     * any more. A claim can outlive its recap when the write that gives it back
     * fails, or is confirmed only after the plugin stopped waiting for it. This
     * window is still running, so the other windows would honour such a claim
     * until it expires.
     */
    const releaseStale = () => {
      const stale = Object.entries(claims.bySession)
        .filter(([sessionID, held]) => held.by === me && job?.sessionID !== sessionID)
        .map(([sessionID]) => sessionID)

      if (stale.length === 0) return

      void updateClaims((draft) => {
        for (const sessionID of stale) {
          if (draft.bySession[sessionID]?.by === me) delete draft.bySession[sessionID]
        }
      }).catch(() => {})
    }

    const generate = async (sessionID: string, key: string, manual: boolean) => {
      if (job !== undefined) return

      const controller = new AbortController()
      let timedOut = false
      let claimed = false
      const timeout = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, REQUEST_TIMEOUT_MS)

      job = { sessionID, key, manual, controller }
      // A recap you asked for is shown whatever the absence.
      if (manual) revealed.set(sessionID, key)
      // Noted before anything can fail, so that a failure is not tried again on
      // every check.
      attempted.set(sessionID, key)
      debug(`generate session=${sessionID} key=${key} manual=${manual}`)
      refreshView(snapshot(sessionID, currentSessionID()))

      try {
        claimed = await claim(sessionID, key)

        if (!claimed) {
          // Not a failure: the other window is doing it. Should that come to
          // nothing, this window may try once its claim is gone.
          attempted.delete(sessionID)
          debug(`yield session=${sessionID} key=${key} to another window`)

          if (manual && !stopped) {
            context.ui.toast.show({
              title: TITLE,
              message: 'Another window is already writing this recap.',
              variant: 'info',
            })
          }

          return
        }

        if (controller.signal.aborted) throw new Error('Cancelled before the request.')

        const result = (await context.client.session.generate(
          { sessionID, prompt: buildPrompt(settings) },
          { signal: controller.signal },
        )) as { text?: unknown; data?: { text?: unknown } }
        const text = cleanRecap(result.text ?? result.data?.text, settings.maxChars)

        if (text === '') throw new Error('The model returned no recap text.')

        // The conversation moved on while the recap was written: it is outdated.
        if (stateKey(context.data.session.message.list(sessionID)) !== key) {
          debug(`discard session=${sessionID} key=${key}`)

          return
        }

        await written(
          updateSaved((draft) => {
            draft.bySession[sessionID] = { key, text, at: Date.now() }
            prune(draft.bySession, MAX_SAVED)
          }),
        )
        debug(`saved session=${sessionID} key=${key} chars=${text.length}`)
      } catch (error) {
        debug(
          `failed session=${sessionID} aborted=${controller.signal.aborted} timedOut=${timedOut} error=${String(error)}`,
        )

        // Storage that did not answer is not a reason to give this recap up for
        // good. Leave it alone for a while, then let it be tried again.
        if (error instanceof StorageBusy) {
          attempted.delete(sessionID)
          retryAfter.set(sessionID, Date.now() + STORAGE_RETRY_MS)
        }

        if (manual && !stopped) {
          context.ui.toast.show({
            title: TITLE,
            message: timedOut
              ? 'The recap took too long and was stopped.'
              : controller.signal.aborted
                ? 'The recap was cancelled.'
                : 'The recap could not be created.',
            variant: 'warning',
          })
        }
      } finally {
        clearTimeout(timeout)
        clearTimeout(graceTimer)
        graceTimer = undefined

        // Not while stopping: see `stop`.
        if (claimed && !stopped) release(sessionID)

        job = undefined

        if (!stopped) tick()
      }
    }

    /**
     * Runs one check. It is called from a timer and from host events, where an
     * error would surface in the terminal over and over, so errors stop here. The
     * host API can change between OpenCode versions: after a few failures in a
     * row the plugin switches itself off and says so once.
     */
    function tick() {
      if (stopped) return

      try {
        check()
        tickFailures = 0
      } catch (error) {
        tickFailures += 1
        debug(`tick failed count=${tickFailures} error=${String(error)}`)

        if (tickFailures >= MAX_TICK_FAILURES) {
          stop()

          try {
            context.ui.toast.show({
              title: TITLE,
              message: 'Auto recap stopped after repeated errors. It may not match this OpenCode version.',
              variant: 'warning',
            })
          } catch {
            // nothing more to do
          }
        }
      }
    }

    /**
     * Decides for one session, including the question to the server about the
     * other sessions. Returns the state the decision was made for.
     */
    const consider = (sessionID: string, current: string | undefined): { state: Snapshot; decision: Decision } => {
      const state = snapshot(sessionID, current)
      let decision = decide(state, settings)

      // Everything on this side says "recap now". Check the other sessions
      // first, with an answer that is at most a few seconds old.
      if (decision.type === 'generate') {
        const usage = usages.get(sessionID)

        if ((retryAfter.get(sessionID) ?? 0) > Date.now()) {
          decision = { type: 'wait', reason: 'shared storage did not answer, trying again later' }
        } else if (!settings.recapColdSessions && cold.get(sessionID) === state.stateKey) {
          decision = { type: 'wait', reason: 'another session used the model last' }
        } else if (usage === undefined || Date.now() - usage.at > USAGE_TTL_MS) {
          decision = { type: 'wait', reason: 'checking other sessions' }
          void loadUsage(sessionID, state.stateKey)
        }
      }

      debug(
        `session=${sessionID} key=${state.stateKey ?? '-'} users=${state.userMessages} ` +
          `work=${Math.floor(state.workMs / 60_000)}min ` +
          `idle=${state.idle} focus=${focus} onScreen=${state.onScreen} ` +
          `auto=${state.auto} decision=${decision.type === 'wait' ? decision.reason.replace(/\d+s ago$/, 'Ns ago') : 'generate'}`,
        sessionID,
      )

      return { state, decision }
    }

    function check() {
      const current = currentSessionID()
      const now = Date.now()

      // Opening a session counts as activity: the waiting time starts over.
      if (current !== shownSession) {
        shownSession = current
        lastInput = now

        // Coming back to a session after a real absence: its recap may be shown.
        if (current !== undefined && wasAwayLongEnough(lastOnScreen.get(current), now, settings)) {
          returned.add(current)
        }
      }

      if (current !== undefined) lastOnScreen.set(current, now)

      // A new turn in the session being recapped needs the model. Give it up at once.
      if (job !== undefined && !isIdle(job.sessionID)) job.controller.abort()

      releaseStale()

      const candidates = orderCandidates(
        current,
        backgroundTabs(current).map((id) => ({ id, turnEndedAt: turnEndedAt(id) })),
      )

      if (current === undefined) debug('no session on screen')

      dropViews(new Set(candidates))

      let started = false

      for (const sessionID of candidates) {
        const { state, decision } = consider(sessionID, current)

        reveal(state)
        refreshView(state)

        // One recap at a time: the first session that is due gets it.
        if (!started && decision.type === 'generate' && state.stateKey !== undefined) {
          started = true
          void generate(sessionID, state.stateKey, false)
        }
      }
    }

    const recapNow = () => {
      const sessionID = currentSessionID()
      const warn = (message: string) => context.ui.toast.show({ title: TITLE, message, variant: 'warning' })

      if (sessionID === undefined) return warn('Open a session first.')
      if (job !== undefined) return warn('A recap is already being written.')
      if (!isIdle(sessionID)) return warn('The session is busy. Try again when it has finished.')

      const key = stateKey(context.data.session.message.list(sessionID))

      if (key === undefined) return warn('This session has no messages yet.')

      void generate(sessionID, key, true)
    }

    const toggleAuto = async () => {
      const next = !autoOn()

      try {
        await updateChoice((draft) => {
          draft.auto = next ? 'on' : 'off'
        })
      } catch {
        context.ui.toast.show({ title: TITLE, message: 'The setting could not be saved.', variant: 'warning' })

        return
      }

      context.ui.toast.show({
        title: TITLE,
        message: next ? 'Automatic recaps are on.' : 'Automatic recaps are off. /recap still works.',
        variant: 'info',
      })
      tick()
    }

    const onFocus = () => {
      // Judge the absence at the moment it ends, before it is forgotten. The
      // regular check may not have run since the waiting time passed: it runs
      // every few seconds, and not at all while the computer sleeps.
      if (focus === 'blurred') {
        try {
          const current = currentSessionID()

          if (current !== undefined) reveal(snapshot(current, current))
        } catch {
          // the check below reports what is wrong
        }
      }

      focus = 'focused'
      blurredAt = 0
      tick()
    }
    const onBlur = () => {
      // A terminal may report the loss of focus more than once. The absence is
      // counted from the first report.
      if (focus !== 'blurred') blurredAt = Date.now()

      focus = 'blurred'
      tick()
    }

    const onInput = () => {
      lastInput = Date.now()
    }

    context.renderer.on('focus', onFocus)
    context.renderer.on('blur', onBlur)
    context.renderer.keyInput.on('keypress', onInput)
    context.renderer.keyInput.on('paste', onInput)

    const onTurnEnd = (event: { readonly data: { readonly sessionID: string } }) => {
      turnEnds.set(event.data.sessionID, Date.now())
      tick()
    }
    /**
     * A turn has started somewhere. If it is in the session being recapped, the
     * recap is outdated and in the way: give it up at once, without waiting for
     * the session's status to catch up. If it is in another session on the same
     * model, and the model is treated as one that serves a single conversation
     * at a time, an automatic recap holds that turn up. By default it is given
     * up at once: a recap must not delay a prompt, and how long the model thinks
     * about one varies from a few seconds to many. The `graceSeconds` option
     * lets it run that much longer first, for those who would sooner wait a
     * moment than lose the recap. It is lost when given up, since its session
     * is no longer the last to have used the model afterwards.
     */
    const onTurnStart = (event: { readonly data: { readonly sessionID: string } }) => {
      // What was known about the other sessions is out of date now: the next
      // recap asks the server again before it starts.
      usages.clear()

      try {
        if (job !== undefined) {
          const started = event.data.sessionID

          if (familyOf(job.sessionID).includes(started)) {
            job.controller.abort()
          } else if (!job.manual && !settings.recapColdSessions) {
            const mine = modelOf(job.sessionID)
            const theirs = modelOf(started)
            const sameModel =
              mine == null || theirs == null || (mine.id === theirs.id && mine.providerID === theirs.providerID)

            if (sameModel) {
              const waiting = job
              const giveUp = () => {
                if (job !== waiting) return

                debug(`give up session=${waiting.sessionID}: another session is waiting for the model`)
                attempted.delete(waiting.sessionID)
                waiting.controller.abort()
              }

              if (settings.graceMs === 0) giveUp()
              else if (graceTimer === undefined) graceTimer = setTimeout(giveUp, settings.graceMs)
            }
          }
        }
      } catch {
        // `check` aborts as well, from the session's status
      }

      tick()
    }

    const stopEvents = [
      context.data.on('session.execution.started', onTurnStart),
      context.data.on('session.execution.succeeded', onTurnEnd),
      context.data.on('session.execution.failed', onTurnEnd),
      context.data.on('session.execution.interrupted', onTurnEnd),
    ]
    const interval = setInterval(tick, TICK_MS)

    const stopSlot = context.ui.slot({
      append: 'session.composer.top',
      render: (input) => {
        const view = () => views.bySession[input.sessionID]

        return (
          <Show when={view() !== undefined && (view()!.working || view()!.text !== '')}>
            {/*
              One text per word in a wrapping row. A single wrapped text would let
              the terminal break the time after a colon when it lands on the edge.
            */}
            <box
              paddingLeft={3}
              paddingRight={2}
              paddingBottom={1}
              width="100%"
              flexDirection="row"
              flexWrap="wrap"
              columnGap={1}
            >
              <For each={recapWords(view())}>
                {(word) => (
                  <text fg={context.theme.text.muted} wrapMode="none" flexShrink={0}>
                    {word}
                  </text>
                )}
              </For>
            </box>
          </Show>
        )
      },
    })

    context.keymap.layer(() => ({
      mode: 'global',
      commands: [
        {
          id: 'auto-recap.now',
          title: 'Recap this session',
          group: 'Session',
          palette: true,
          slash: { name: 'recap' },
          run: recapNow,
        },
        {
          id: 'auto-recap.toggle',
          title: 'Toggle automatic recaps',
          group: 'Session',
          palette: true,
          slash: { name: 'recap-auto' },
          run: toggleAuto,
        },
      ],
    }))

    debug(
      `loaded window=${me} trigger=${settings.trigger} tabs=${settings.tabs} idleMs=${settings.idleMs} ` +
        `minUserMessages=${settings.minUserMessages} minWorkMs=${settings.minWorkMs} auto=${settings.auto} ` +
        `providers=${settings.providers.join(',') || 'all'} recapColdSessions=${settings.recapColdSessions} ` +
        `graceMs=${settings.graceMs}`,
    )
    tick()

    function stop() {
      if (stopped) return

      stopped = true
      clearInterval(interval)
      clearTimeout(graceTimer)
      job?.controller.abort()

      // Nothing is written to shared storage here, on purpose. The plugin is
      // usually stopped because the window is closing, and a write cut short by
      // the end of the process leaves OpenCode's storage lock behind, which
      // blocks the other windows' writes for about a minute. A claim that is
      // left over is harmless: the others see that this window is gone, or that
      // the plugin was reloaded, and take the recap over.
      context.renderer.off('focus', onFocus)
      context.renderer.off('blur', onBlur)
      context.renderer.keyInput.off('keypress', onInput)
      context.renderer.keyInput.off('paste', onInput)
      stopEvents.forEach((unsubscribe) => unsubscribe())
      stopSlot()

      try {
        stopTimeUpdates?.()
      } catch {
        // the other plugin may be gone already
      }
    }

    return stop
  },
})
