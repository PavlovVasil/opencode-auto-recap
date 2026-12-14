// @jsxImportSource @opentui/solid
//
// Auto recap for the OpenCode terminal UI.
//
// Follows Claude Code's session recap: once a few minutes have passed since the
// last finished turn and you are away, the plugin asks the session's model for a
// one or two sentence recap and shows it above the prompt, ready for when you
// come back. "Away" means the terminal window has lost the focus, or, in a
// terminal that does not report its focus, that no key was pressed for a while.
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
  isLastToUseModel,
  isProviderAllowed,
  isOtherSessionRunning,
  prune,
  readSettings,
  recapTime,
  sessionsOnModel,
  stateKey,
  type Focus,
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
const TITLE = 'Auto recap'

/** What the other sessions on the server are doing with the model. */
interface Usage {
  readonly sessionID: string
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

export default Plugin.define({
  id: 'auto-recap',
  setup(context) {
    const settings = readSettings(context.options)

    // Durable: survives restarts and is shared by every open terminal.
    // What /recap-auto last chose. 'config' means it was never used, so the
    // `auto` option decides.
    const [choice, updateChoice] = context.storage.store('choice', {
      initial: { auto: 'config' as 'config' | 'on' | 'off' },
    })
    const autoOn = () => (choice.auto === 'config' ? settings.auto : choice.auto === 'on')
    const [saved, updateSaved] = context.storage.store('recaps', {
      initial: { bySession: {} as Record<string, Recap> },
    })
    // What the slot shows right now. A store, so the slot re-renders on change.
    const [view, setView] = context.storage.memory('view', {
      initial: { sessionID: '', text: '', time: '', working: false },
    })

    const attempted = new Map<string, string>()
    // Sessions found cold, with the state they were in. A cold session stays
    // cold until it runs a turn itself, so it is not checked again before that.
    const cold = new Map<string, string>()
    // When each session last finished a turn, as seen by this terminal.
    const turnEnds = new Map<string, number>()
    // Unknown until the terminal reports a focus change.
    let focus: Focus = 'unknown'
    // Last key press. Opening a session and starting the plugin count as well.
    let lastInput = Date.now()
    let shownSession: string | undefined
    let job: Job | undefined
    let usage: Usage | undefined
    let usageLoading = false
    let lastLogged = ''
    let tickFailures = 0
    let stopTimeUpdates: (() => void) | undefined
    let stopped = false

    /** The recap line as words, with the time as the last, unbreakable one. */
    const recapWords = (working: boolean, text: string, time: string) =>
      working
        ? ['※', 'Writing', 'a', 'recap…']
        : ['※', 'Recap', '·', ...text.split(' '), ...(time === '' ? [] : [`· ${time}`])]

    const debug = (line: string) => {
      if (settings.debugLog === undefined || line === lastLogged) return

      lastLogged = line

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

    const snapshot = (sessionID: string | undefined): Snapshot => {
      const messages = sessionID ? context.data.session.message.list(sessionID) : []
      const turnEnded = sessionID
        ? Math.max(
            context.data.session.get(sessionID)?.time?.idle ?? 0,
            ...familyOf(sessionID).map((id) => turnEnds.get(id) ?? 0),
          )
        : 0
      const known =
        usage !== undefined && usage.sessionID === sessionID && Date.now() - usage.at <= USAGE_TTL_MS
          ? usage
          : undefined

      return {
        now: Date.now(),
        auto: autoOn(),
        sessionID,
        idle: sessionID !== undefined && isIdle(sessionID),
        stateKey: stateKey(messages),
        userMessages: countUserMessages(messages),
        turnEndedAt: turnEnded,
        focus,
        lastInputAt: lastInput,
        providerAllowed: isProviderAllowed(
          settings.providers,
          sessionID ? context.data.session.get(sessionID)?.model?.providerID : undefined,
        ),
        recapKey: sessionID ? saved.bySession[sessionID]?.key : undefined,
        attemptedKey: sessionID ? attempted.get(sessionID) : undefined,
        generating: job !== undefined,
        // Until the server has been asked, assume the model is free. `tick` asks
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
        const onModel = sessionsOnModel(sessions, family, context.data.session.get(sessionID)?.model)

        usage = {
          sessionID,
          at: Date.now(),
          otherSessionRunning: isOtherSessionRunning(onModel, family),
          lastToUseModel: isLastToUseModel(onModel, family),
        }

        if (!usage.lastToUseModel && key !== undefined) cold.set(sessionID, key)
      } finally {
        usageLoading = false
      }

      if (!stopped) tick()
    }

    const show = (next: { sessionID: string; text: string; time: string; working: boolean }) => {
      if (
        view.sessionID === next.sessionID &&
        view.text === next.text &&
        view.time === next.time &&
        view.working === next.working
      ) {
        return
      }

      setView((draft) => {
        draft.sessionID = next.sessionID
        draft.text = next.text
        draft.time = next.time
        draft.working = next.working
      })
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

    /** Shows the stored recap only while it still describes the conversation. */
    const refreshView = (current: Snapshot) => {
      const sessionID = current.sessionID

      if (sessionID === undefined) {
        show({ sessionID: '', text: '', time: '', working: false })

        return
      }

      const recap = saved.bySession[sessionID]
      const fresh = recap !== undefined && current.idle && recap.key === current.stateKey
      const working = job !== undefined && job.manual && job.sessionID === sessionID

      show({
        sessionID,
        text: fresh && !working ? recap.text : '',
        time: fresh && !working ? timeOf(recap.at) : '',
        working,
      })
    }

    const generate = async (sessionID: string, key: string, manual: boolean) => {
      if (job !== undefined) return

      const controller = new AbortController()
      let timedOut = false
      const timeout = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, REQUEST_TIMEOUT_MS)

      job = { sessionID, key, manual, controller }
      attempted.set(sessionID, key)
      debug(`generate session=${sessionID} key=${key} manual=${manual}`)
      refreshView(snapshot(currentSessionID()))

      try {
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

        await updateSaved((draft) => {
          draft.bySession[sessionID] = { key, text, at: Date.now() }
          prune(draft.bySession, MAX_SAVED)
        })
        debug(`saved session=${sessionID} key=${key} chars=${text.length}`)
      } catch (error) {
        debug(
          `failed session=${sessionID} aborted=${controller.signal.aborted} timedOut=${timedOut} error=${String(error)}`,
        )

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

    function check() {
      const sessionID = currentSessionID()

      // Opening a session counts as activity: the waiting time starts over.
      if (sessionID !== shownSession) {
        shownSession = sessionID
        lastInput = Date.now()
      }

      // A new turn needs the model. Give it up at once.
      if (job !== undefined && !isIdle(job.sessionID)) job.controller.abort()

      const current = snapshot(sessionID)
      let decision = decide(current, settings)

      // Everything on this side says "recap now". Check the other sessions
      // first, with an answer that is at most a few seconds old.
      if (decision.type === 'generate' && sessionID !== undefined) {
        if (!settings.recapColdSessions && cold.get(sessionID) === current.stateKey) {
          decision = { type: 'wait', reason: 'another session used the model last' }
        } else if (
          usage === undefined ||
          usage.sessionID !== sessionID ||
          Date.now() - usage.at > USAGE_TTL_MS
        ) {
          decision = { type: 'wait', reason: 'checking other sessions' }
          void loadUsage(sessionID, current.stateKey)
        }
      }

      debug(
        `session=${sessionID ?? '-'} key=${current.stateKey ?? '-'} users=${current.userMessages} ` +
          `idle=${current.idle} focus=${focus} ` +
          `auto=${current.auto} decision=${decision.type === 'wait' ? decision.reason.replace(/\d+s ago$/, 'Ns ago') : 'generate'}`,
      )
      refreshView(current)

      if (decision.type === 'generate' && sessionID !== undefined && current.stateKey !== undefined) {
        void generate(sessionID, current.stateKey, false)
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
      focus = 'focused'
      tick()
    }
    const onBlur = () => {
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
    // A turn that starts in the session being recapped needs the model: give it
    // up at once, without waiting for the session's status to catch up.
    const onTurnStart = (event: { readonly data: { readonly sessionID: string } }) => {
      try {
        if (job !== undefined && familyOf(job.sessionID).includes(event.data.sessionID)) job.controller.abort()
      } catch {
        // `tick` aborts as well, from the session's status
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
      render: (input) => (
        <Show when={view.sessionID === input.sessionID && (view.working || view.text !== '')}>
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
            <For each={recapWords(view.working, view.text, view.time)}>
              {(word) => (
                <text fg={context.theme.text.muted} wrapMode="none" flexShrink={0}>
                  {word}
                </text>
              )}
            </For>
          </box>
        </Show>
      ),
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
      `loaded trigger=${settings.trigger} idleMs=${settings.idleMs} minUserMessages=${settings.minUserMessages} ` +
        `auto=${settings.auto} providers=${settings.providers.join(',') || 'all'} ` +
        `recapColdSessions=${settings.recapColdSessions}`,
    )
    tick()

    function stop() {
      if (stopped) return

      stopped = true
      clearInterval(interval)
      job?.controller.abort()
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
