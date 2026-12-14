import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildPrompt,
  cleanRecap,
  countUserMessages,
  decide,
  findTimestampService,
  isClaimedElsewhere,
  isLastToUseModel,
  isProviderAllowed,
  isSubstantial,
  isOtherSessionRunning,
  absentLongEnough,
  notAwayYet,
  orderCandidates,
  prune,
  readSettings,
  recapTime,
  sessionsOnModel,
  stateKey,
  type Recap,
  TIMESTAMP_SERVICE_KEY,
  usesFocus,
  workTime,
  wasAwayLongEnough,
  type Snapshot,
  type TimestampService,
} from '../src/core.ts'

const settings = readSettings({})

const ready: Snapshot = {
  now: 1_000_000,
  auto: true,
  sessionID: 'ses_1',
  onScreen: true,
  claimedElsewhere: false,
  idle: true,
  stateKey: 'msg_9',
  userMessages: 3,
  workMs: 0,
  turnEndedAt: 1_000_000 - settings.idleMs,
  focus: 'blurred',
  blurredAt: 1_000_000 - settings.idleMs,
  lastInputAt: 1_000_000 - settings.idleMs,
  providerAllowed: true,
  recapKey: undefined,
  attemptedKey: undefined,
  generating: false,
  otherSessionRunning: false,
  lastToUseModel: true,
}

test('settings: defaults', () => {
  assert.deepEqual(settings, {
    auto: true,
    trigger: 'auto',
    tabs: true,
    idleMs: 180_000,
    minUserMessages: 3,
    minWorkMs: 180_000,
    maxChars: 400,
    recapColdSessions: false,
    graceMs: 0,
    providers: [],
    language: undefined,
    instructions: undefined,
    showTime: true,
    debugLog: undefined,
  })
})

test('settings: valid options are used, wrong ones keep the default', () => {
  assert.equal(readSettings({ idleMinutes: 0.5 }).idleMs, 30_000)
  assert.equal(readSettings({ idleMinutes: '5' }).idleMs, 180_000)
  assert.equal(readSettings({ idleMinutes: 0 }).idleMs, 180_000)
  assert.equal(readSettings({ idleMinutes: Number.NaN }).idleMs, 180_000)
  assert.equal(readSettings({ minUserMessages: 1 }).minUserMessages, 1)
  assert.equal(readSettings({ minUserMessages: 0 }).minUserMessages, 3)
  assert.equal(readSettings({ maxChars: 10 }).maxChars, 400)
  assert.equal(readSettings({ debugLog: '/tmp/x.log' }).debugLog, '/tmp/x.log')
  assert.equal(readSettings({ showTime: false }).showTime, false)
  assert.equal(readSettings({ showTime: 'no' }).showTime, true)
  assert.equal(readSettings(undefined).idleMs, 180_000)
})

test('stateKey: newest message wins whatever the order', () => {
  const messages = [
    { id: 'msg_b', type: 'assistant', time: { created: 20 } },
    { id: 'msg_c', type: 'idle', time: { created: 30 } },
    { id: 'msg_a', type: 'user', time: { created: 10 } },
  ]

  assert.equal(stateKey(messages), 'msg_c')
  assert.equal(stateKey([]), undefined)
  assert.equal(
    stateKey([
      { id: 'msg_a', type: 'user', time: { created: 5 } },
      { id: 'msg_b', type: 'idle', time: { created: 5 } },
    ]),
    'msg_b',
  )
  assert.equal(countUserMessages(messages), 1)
})

test('stateKey: switching agent, model or directory does not change the state', () => {
  const turn = [
    { id: 'msg_a', type: 'user', time: { created: 10 } },
    { id: 'msg_b', type: 'idle', time: { created: 20 } },
  ]
  const switches = ['agent-switched', 'model-switched', 'location-switched'].map((type, index) => ({
    id: `msg_s${index}`,
    type,
    time: { created: 30 + index },
  }))

  assert.equal(stateKey([...turn, ...switches]), 'msg_b')
  assert.equal(stateKey(switches), undefined)
  assert.equal(stateKey([...turn, ...switches, { id: 'msg_c', type: 'user', time: { created: 40 } }]), 'msg_c')
})

test('decide: generates once everything is quiet', () => {
  assert.deepEqual(decide(ready, settings), { type: 'generate' })
})

test('decide: each blocking condition waits', () => {
  const reason = (change: Partial<Snapshot>) => {
    const decision = decide({ ...ready, ...change }, settings)

    return decision.type === 'wait' ? decision.reason : 'generate'
  }

  assert.equal(reason({ auto: false }), 'auto off')
  assert.equal(reason({ sessionID: undefined }), 'no session on screen')
  assert.equal(reason({ generating: true }), 'recap in progress')
  assert.equal(reason({ idle: false }), 'session busy')
  assert.equal(reason({ stateKey: undefined }), 'no messages loaded')
  assert.equal(reason({ userMessages: 2 }), 'session too short')
  assert.equal(reason({ recapKey: 'msg_9' }), 'recap is current')
  assert.equal(reason({ attemptedKey: 'msg_9' }), 'already tried for this state')
  assert.equal(reason({ focus: 'focused' }), 'terminal is focused')
  assert.equal(reason({ focus: 'unknown', lastInputAt: ready.now - 2000 }), 'key pressed 2s ago')
  assert.equal(reason({ providerAllowed: false }), 'provider not listed')
  assert.equal(reason({ focus: 'unknown', turnEndedAt: ready.now - 1000 }), 'turn ended 1s ago')
  assert.equal(reason({ otherSessionRunning: true }), 'another session is running')
  assert.equal(reason({ lastToUseModel: false }), 'another session used the model last')
})

test('decide: cold sessions are recapped only when asked for', () => {
  const cold = { ...ready, lastToUseModel: false }
  const allowed = readSettings({ recapColdSessions: true })

  assert.equal(decide(cold, settings).type, 'wait')
  assert.equal(decide(cold, allowed).type, 'generate')
  assert.equal(decide({ ...cold, otherSessionRunning: true }, allowed).type, 'wait')
})

test('isLastToUseModel: compares the family with every other session', () => {
  const sessions = [
    { id: 'a', time: { busy: 10, idle: 20 } },
    { id: 'a-child', time: { busy: 12, idle: 40 } },
    { id: 'b', time: { busy: 25, idle: 30 } },
    { id: 'never-ran', time: {} },
  ]

  assert.equal(isLastToUseModel(sessions, new Set(['a', 'a-child'])), true)
  assert.equal(isLastToUseModel(sessions, new Set(['a'])), false)
  assert.equal(isLastToUseModel(sessions, new Set(['b'])), false)
  assert.equal(isLastToUseModel([{ id: 'b', time: { busy: 50 } }, sessions[0]!], new Set(['a'])), false)
  assert.equal(isLastToUseModel([], new Set(['a'])), true)
})

test('sessionsOnModel: other models do not count, unknown ones do', () => {
  const local = { id: 'small-model', providerID: 'local' }
  const sessions = [
    { id: 'a', time: { idle: 20 }, model: local },
    { id: 'same', time: { idle: 30 }, model: { ...local } },
    { id: 'cloud', time: { idle: 40 }, model: { id: 'big', providerID: 'cloud' } },
    { id: 'unknown', time: { idle: 50 } },
    { id: 'a-child', time: { idle: 60 }, model: { id: 'small', providerID: 'cloud' } },
  ]
  const family = new Set(['a', 'a-child'])
  const ids = (model: typeof local | undefined) => sessionsOnModel(sessions, family, model).map((session) => session.id)

  assert.deepEqual(ids(local), ['a', 'same', 'unknown', 'a-child'])
  assert.deepEqual(ids(undefined), ['a', 'same', 'cloud', 'unknown', 'a-child'])
  assert.equal(isLastToUseModel(sessionsOnModel([sessions[0]!, sessions[2]!], new Set(['a']), local), new Set(['a'])), true)
})

test('isOtherSessionRunning: a session is running while its start is later than its end', () => {
  const idle = { id: 'b', time: { busy: 25, idle: 30 } }
  const running = { id: 'c', time: { busy: 40, idle: 30 } }
  const firstTurn = { id: 'd', time: { busy: 40 } }

  assert.equal(isOtherSessionRunning([idle], new Set(['a'])), false)
  assert.equal(isOtherSessionRunning([idle, running], new Set(['a'])), true)
  assert.equal(isOtherSessionRunning([firstTurn], new Set(['a'])), true)
  assert.equal(isOtherSessionRunning([running], new Set(['c'])), false)
  assert.equal(isOtherSessionRunning([{ id: 'e', time: {} }], new Set(['a'])), false)
})

test('decide: few messages are enough when the model has worked long', () => {
  const reason = (change: Partial<Snapshot>) => {
    const decision = decide({ ...ready, ...change }, settings)

    return decision.type === 'wait' ? decision.reason : 'generate'
  }

  assert.equal(reason({ userMessages: 1, workMs: 0 }), 'session too short')
  assert.equal(reason({ userMessages: 2, workMs: settings.minWorkMs - 1 }), 'session too short')
  assert.equal(reason({ userMessages: 1, workMs: settings.minWorkMs }), 'generate')
  assert.equal(reason({ userMessages: 3, workMs: 0 }), 'generate')
  // The amount of work does not replace the other rules.
  assert.equal(reason({ userMessages: 1, workMs: settings.minWorkMs, focus: 'focused' }), 'terminal is focused')
})

test('isSubstantial: a conversation or a job, one is enough', () => {
  const session = (userMessages: number, workMs: number): Snapshot => ({ ...ready, userMessages, workMs })

  assert.equal(isSubstantial(session(2, 20_000), settings), false, 'two quick questions')
  assert.equal(isSubstantial(session(4, 40_000), settings), true, 'four quick questions')
  assert.equal(isSubstantial(session(1, 16 * 60_000), settings), true, 'one prompt, a long review')
  assert.equal(isSubstantial(session(2, 4 * 60_000), settings), true, 'two prompts, two-minute jobs')
  assert.equal(isSubstantial(session(0, 0), settings), false)
})

test('decide: either threshold can be moved on its own', () => {
  const short: Snapshot = { ...ready, userMessages: 2, workMs: 60_000 }
  const type = (options: Record<string, unknown>) => decide(short, readSettings(options)).type

  assert.equal(type({}), 'wait')
  assert.equal(type({ minWorkMinutes: 1 }), 'generate')
  assert.equal(type({ minUserMessages: 2 }), 'generate')
  assert.equal(type({ minWorkMinutes: 10, minUserMessages: 10 }), 'wait')
  assert.equal(readSettings({ minWorkMinutes: 0.5 }).minWorkMs, 30_000)
  assert.equal(readSettings({ minWorkMinutes: 0 }).minWorkMs, 180_000)
  assert.equal(readSettings({ minWorkMinutes: '5' }).minWorkMs, 180_000)
})

test('workTime: adds up the finished steps of the model', () => {
  const messages = [
    { id: 'u1', type: 'user', time: { created: 0 } },
    { id: 'a1', type: 'assistant', time: { created: 1000, completed: 61_000 } },
    { id: 'a2', type: 'assistant', time: { created: 61_000, completed: 181_000 } },
    { id: 'a3', type: 'assistant', time: { created: 181_000 } },
    { id: 'a4', type: 'assistant', time: { created: 500, completed: 400 } },
    { id: 'i1', type: 'idle', time: { created: 181_000, completed: 999_000 } },
  ]

  assert.equal(workTime(messages), 180_000)
  assert.equal(workTime([]), 0)
})

test('decide: an outdated recap or attempt does not block a new one', () => {
  assert.equal(decide({ ...ready, recapKey: 'msg_1' }, settings).type, 'generate')
  assert.equal(decide({ ...ready, attemptedKey: 'msg_1' }, settings).type, 'generate')
})

test('with focus reporting: the recap is written the moment the terminal loses the focus', () => {
  // The turn has only just finished and the focus was only just lost.
  const justLeft: Snapshot = { ...ready, turnEndedAt: ready.now, blurredAt: ready.now, lastInputAt: ready.now }

  assert.equal(decide(justLeft, settings).type, 'generate')
  assert.equal(decide({ ...justLeft, focus: 'focused', blurredAt: 0 }, settings).type, 'wait')
  // Not while the session is still answering.
  assert.equal(decide({ ...justLeft, idle: false }, settings).type, 'wait')
})

test('with focus reporting: the recap is shown after the waiting time away', () => {
  const left = (ago: number): Snapshot => ({ ...ready, blurredAt: ready.now - ago })

  assert.equal(absentLongEnough(left(20_000), settings), false, 'a glance at another window')
  assert.equal(absentLongEnough(left(settings.idleMs - 1), settings), false)
  assert.equal(absentLongEnough(left(settings.idleMs), settings), true)
  // When the turn finished does not matter: away during a long job counts.
  assert.equal(absentLongEnough({ ...left(600_000), turnEndedAt: ready.now - 1000 }, settings), true)
  // An old answer does not make a short absence long.
  assert.equal(absentLongEnough({ ...left(20_000), turnEndedAt: 0 }, settings), false)
  assert.equal(absentLongEnough({ ...ready, focus: 'focused', blurredAt: 0 }, settings), false)
  assert.equal(absentLongEnough({ ...left(600_000), onScreen: false }, settings), false, 'tabs have their own rule')
})

test('without focus reporting: silence since the turn and since the last key decides both', () => {
  const quiet: Snapshot = { ...ready, focus: 'unknown', blurredAt: 0, turnEndedAt: ready.now, lastInputAt: 0 }

  assert.equal(decide(quiet, settings).type, 'wait')
  assert.equal(decide({ ...quiet, now: ready.now + settings.idleMs - 1 }, settings).type, 'wait')
  assert.equal(decide({ ...quiet, now: ready.now + settings.idleMs }, settings).type, 'generate')
  assert.equal(absentLongEnough(quiet, settings), false)
  assert.equal(absentLongEnough({ ...quiet, now: ready.now + settings.idleMs }, settings), true)
  assert.equal(absentLongEnough({ ...quiet, turnEndedAt: 0, lastInputAt: ready.now - 1000 }, settings), false)
})

test('decide: no recap while the terminal has the focus, however long', () => {
  const focused: Snapshot = { ...ready, focus: 'focused', turnEndedAt: 0, lastInputAt: 0 }

  assert.equal(decide(focused, settings).type, 'wait')
  assert.equal(decide({ ...focused, focus: 'blurred' }, settings).type, 'generate')
})

test('trigger: which rule applies', () => {
  assert.equal(usesFocus('focus', 'unknown'), true)
  assert.equal(usesFocus('focus', 'focused'), true)
  assert.equal(usesFocus('idle', 'blurred'), false)
  assert.equal(usesFocus('auto', 'unknown'), false)
  assert.equal(usesFocus('auto', 'focused'), true)
  assert.equal(usesFocus('auto', 'blurred'), true)
})

test('trigger auto: key presses decide until the terminal reports its focus', () => {
  const quiet: Snapshot = { ...ready, focus: 'unknown', turnEndedAt: 0 }
  const typing: Snapshot = { ...quiet, lastInputAt: ready.now - 1000 }

  // Focus never reported: the terminal may not support it, so key presses decide.
  assert.equal(decide(quiet, settings).type, 'generate')
  assert.equal(decide(typing, settings).type, 'wait')
  assert.equal(decide({ ...typing, now: typing.lastInputAt + settings.idleMs }, settings).type, 'generate')
  // Focus reported: from then on it decides, and key presses do not matter.
  assert.equal(decide({ ...quiet, focus: 'focused' }, settings).type, 'wait')
  assert.equal(decide({ ...typing, focus: 'blurred' }, settings).type, 'generate')
})

test('trigger focus: an unknown focus never counts as away', () => {
  const focusOnly = readSettings({ trigger: 'focus' })
  const quiet: Snapshot = { ...ready, focus: 'unknown', turnEndedAt: 0, lastInputAt: 0 }

  assert.equal(decide(quiet, focusOnly).type, 'wait')
  assert.equal(decide({ ...quiet, focus: 'blurred' }, focusOnly).type, 'generate')
})

test('trigger idle: key presses decide, focus does not', () => {
  const idleOnly = readSettings({ trigger: 'idle' })
  const quiet: Snapshot = { ...ready, focus: 'focused', turnEndedAt: 0 }

  assert.equal(decide(quiet, idleOnly).type, 'generate')
  assert.equal(decide({ ...quiet, focus: 'blurred', lastInputAt: ready.now - 1000 }, idleOnly).type, 'wait')
})

test('trigger: the wait after the last turn applies only where focus is not reported', () => {
  const justEnded: Snapshot = { ...ready, turnEndedAt: ready.now - 1000, lastInputAt: 0 }

  assert.equal(decide(justEnded, readSettings({ trigger: 'idle' })).type, 'wait')
  assert.equal(decide({ ...justEnded, focus: 'unknown' }, readSettings({ trigger: 'auto' })).type, 'wait')
  assert.equal(decide(justEnded, readSettings({ trigger: 'focus' })).type, 'generate')
  assert.equal(decide(justEnded, readSettings({ trigger: 'auto' })).type, 'generate')
})

test('background tab: its recap is written as soon as it is left', () => {
  const left: Snapshot = { ...ready, onScreen: false }
  const reason = (state: Snapshot) => {
    const decision = decide(state, settings)

    return decision.type === 'wait' ? decision.reason : 'generate'
  }

  assert.equal(reason(left), 'generate')
  // No waiting time after the turn: the model has the session cached right now.
  assert.equal(reason({ ...left, turnEndedAt: ready.now - 1000 }), 'generate')
  // A tab that is still answering is not recapped.
  assert.equal(reason({ ...left, idle: false }), 'session busy')
  assert.equal(notAwayYet(left, settings), undefined)
})

test('notAwayYet: when a recap is written for the session on screen', () => {
  const shown: Snapshot = { ...ready, onScreen: true }

  assert.equal(notAwayYet(shown, settings), undefined)
  assert.equal(notAwayYet({ ...shown, turnEndedAt: ready.now - 1000 }, settings), undefined, 'focus lost is enough')
  assert.equal(notAwayYet({ ...shown, focus: 'focused' }, settings), 'terminal is focused')
  assert.equal(notAwayYet({ ...shown, focus: 'unknown', turnEndedAt: ready.now - 1000 }, settings), 'turn ended 1s ago')
  assert.equal(notAwayYet({ ...shown, focus: 'unknown', lastInputAt: ready.now - 5000 }, settings), 'key pressed 5s ago')
})

test('wasAwayLongEnough: a recap is shown only after a real absence from the tab', () => {
  const now = 1_000_000

  assert.equal(wasAwayLongEnough(now - settings.idleMs, now, settings), true)
  assert.equal(wasAwayLongEnough(now - settings.idleMs + 1, now, settings), false)
  assert.equal(wasAwayLongEnough(now - 5000, now, settings), false)
  assert.equal(wasAwayLongEnough(undefined, now, settings), true, 'a session this window has not shown before')
  assert.equal(wasAwayLongEnough(now - 30_000, now, readSettings({ idleMinutes: 0.5 })), true)
})

test('background tab: focus and key presses of the tab on screen do not matter', () => {
  const left: Snapshot = { ...ready, onScreen: false, turnEndedAt: 0 }

  for (const trigger of ['focus', 'idle', 'auto']) {
    const mode = readSettings({ trigger })

    assert.equal(decide({ ...left, focus: 'focused', lastInputAt: ready.now }, mode).type, 'generate', trigger)
    assert.equal(decide({ ...left, focus: 'unknown', lastInputAt: ready.now }, mode).type, 'generate', trigger)
  }
})

test('background tab: the other rules still apply', () => {
  const left: Snapshot = { ...ready, onScreen: false, turnEndedAt: 0 }
  const blocked = (change: Partial<Snapshot>) => decide({ ...left, ...change }, settings).type === 'wait'

  assert.equal(blocked({}), false)
  assert.equal(blocked({ idle: false }), true)
  assert.equal(blocked({ userMessages: 2 }), true)
  assert.equal(blocked({ providerAllowed: false }), true)
  assert.equal(blocked({ recapKey: 'msg_9' }), true)
  assert.equal(blocked({ lastToUseModel: false }), true)
  assert.equal(blocked({ otherSessionRunning: true }), true)
  assert.equal(blocked({ auto: false }), true)
})

test('claims: another window that is writing the recap is left alone', () => {
  const claim = { key: 'msg_9', by: 'window-b', at: 1000 }

  assert.equal(isClaimedElsewhere(claim, 'msg_9', 'window-a', 2000, 60_000), true)
  assert.equal(isClaimedElsewhere(claim, 'msg_9', 'window-b', 2000, 60_000), false, 'my own claim')
  assert.equal(isClaimedElsewhere(claim, 'msg_10', 'window-a', 2000, 60_000), false, 'an older state')
  assert.equal(isClaimedElsewhere(claim, 'msg_9', 'window-a', 1000 + 60_000, 60_000), false, 'expired')
  assert.equal(isClaimedElsewhere(undefined, 'msg_9', 'window-a', 2000, 60_000), false)
  assert.equal(isClaimedElsewhere(claim, undefined, 'window-a', 2000, 60_000), false)

  const decision = decide({ ...ready, claimedElsewhere: true }, settings)

  assert.deepEqual(decision, { type: 'wait', reason: 'another window is writing it' })
})

test('orderCandidates: the session on screen first, then the latest finished tab', () => {
  const tabs = [
    { id: 'old', turnEndedAt: 10 },
    { id: 'new', turnEndedAt: 30 },
    { id: 'mid', turnEndedAt: 20 },
  ]

  assert.deepEqual(orderCandidates('shown', tabs), ['shown', 'new', 'mid', 'old'])
  assert.deepEqual(orderCandidates(undefined, tabs), ['new', 'mid', 'old'])
  assert.deepEqual(orderCandidates('mid', tabs), ['mid', 'new', 'old'])
  assert.deepEqual(orderCandidates('shown', []), ['shown'])
  assert.deepEqual(orderCandidates(undefined, []), [])
  assert.deepEqual(orderCandidates('a', [{ id: 'b', turnEndedAt: 1 }, { id: 'b', turnEndedAt: 2 }]), ['a', 'b'])
})

test('providers: an empty list allows all, otherwise only the listed ones', () => {
  assert.equal(isProviderAllowed([], 'anything'), true)
  assert.equal(isProviderAllowed([], undefined), true)
  assert.equal(isProviderAllowed(['local'], 'local'), true)
  assert.equal(isProviderAllowed(['local'], 'cloud'), false)
  assert.equal(isProviderAllowed(['local'], undefined), false)
  assert.equal(isProviderAllowed(['local'], null), false)
})

test('settings: the new options', () => {
  assert.equal(settings.auto, true)
  assert.equal(settings.trigger, 'auto')
  assert.deepEqual(settings.providers, [])
  assert.equal(settings.language, undefined)
  assert.equal(settings.instructions, undefined)

  assert.equal(settings.graceMs, 0)
  assert.equal(readSettings({ graceSeconds: 5 }).graceMs, 5000)
  assert.equal(readSettings({ graceSeconds: 0.5 }).graceMs, 500)
  assert.equal(readSettings({ graceSeconds: -1 }).graceMs, 0)
  assert.equal(readSettings({ graceSeconds: '5' }).graceMs, 0)
  assert.equal(settings.tabs, true)
  assert.equal(readSettings({ tabs: false }).tabs, false)
  assert.equal(readSettings({ tabs: 'no' }).tabs, true)
  assert.equal(readSettings({ auto: false }).auto, false)
  assert.equal(readSettings({ auto: 'no' }).auto, true)
  assert.equal(readSettings({ trigger: 'idle' }).trigger, 'idle')
  assert.equal(readSettings({ trigger: 'sometimes' }).trigger, 'auto')
  assert.deepEqual(readSettings({ providers: ['local', ' ', 7, ' ollama '] }).providers, ['local', 'ollama'])
  assert.deepEqual(readSettings({ providers: 'local' }).providers, [])
  assert.equal(readSettings({ language: '  German ' }).language, 'German')
  assert.equal(readSettings({ language: '' }).language, undefined)
  assert.equal(readSettings({ instructions: 'Mention\nopen pull requests.' }).instructions, 'Mention open pull requests.')
  assert.equal(readSettings({ instructions: 'x'.repeat(2000) }).instructions?.length, 600)
})

test('prompt: language and instructions', () => {
  assert.match(buildPrompt(), /in the language the conversation is held in\./)
  assert.match(buildPrompt(readSettings({ language: 'German' })), /Write a recap for them in German\./)
  assert.doesNotMatch(buildPrompt(), /instructions from the user/)
  assert.match(
    buildPrompt(readSettings({ instructions: 'Mention open pull requests.' })),
    /Also follow these instructions from the user: Mention open pull requests\.$/,
  )
})

test('cleanRecap: trims, flattens and strips markup', () => {
  assert.equal(cleanRecap('  Fixing the **login** bug.\n\nTests `pass`.  ', 400), 'Fixing the login bug. Tests pass.')
  assert.equal(cleanRecap('Recap: Setting up backups.', 400), 'Setting up backups.')
  assert.equal(cleanRecap('<think>hmm</think>Setting up backups.', 400), 'Setting up backups.')
  assert.equal(cleanRecap('<think>never closed', 400), '')
  assert.equal(cleanRecap(undefined, 400), '')
  assert.equal(cleanRecap('   ', 400), '')
})

test('cleanRecap: removes control characters', () => {
  assert.equal(cleanRecap('Tests\u001b[31m pass\u0007 now.\u009b', 400), 'Tests [31m pass now.')
  assert.equal(cleanRecap('one\ttwo\r\nthree\u0000', 400), 'one two three')
})

test('cleanRecap: keeps characters that are part of the text', () => {
  const kept = 'Renamed max_retries in message_timestamps.json for issue #51308; __init__ is next, and 3 > 2 * 1.'

  assert.equal(cleanRecap(kept, 400), kept)
  assert.equal(cleanRecap('Fixed `max_retries` and *one* **two_three** thing in C#.', 400), 'Fixed max_retries and one two_three thing in C#.')
  assert.equal(cleanRecap('## Status\n> Tests pass.\n- Deploy is next.', 400), 'Status Tests pass. Deploy is next.')
  assert.equal(cleanRecap('2 * 3 * 4 is 24.', 400), '2 * 3 * 4 is 24.')
})

test('cleanRecap: long text is cut at a word with an ellipsis', () => {
  const cut = cleanRecap('word '.repeat(100), 80)

  assert.ok(cut.length <= 80)
  assert.ok(cut.endsWith('word…'))
})

test('prune: keeps the newest sessions', () => {
  const bySession: Record<string, Recap> = {
    a: { key: 'k', text: 't', at: 1 },
    b: { key: 'k', text: 't', at: 3 },
    c: { key: 'k', text: 't', at: 2 },
  }

  prune(bySession, 2)
  assert.deepEqual(Object.keys(bySession).sort(), ['b', 'c'])
  prune(bySession, 5)
  assert.equal(Object.keys(bySession).length, 2)
})

test('prompt', () => {
  assert.match(buildPrompt(), /two sentences at the very most/)
})

const service = (change: Partial<TimestampService> = {}): TimestampService => ({
  version: 1,
  enabled: () => true,
  format: (ms) => `time:${ms}`,
  ...change,
})

test('findTimestampService: finds a published service and nothing else', () => {
  const published = service()

  assert.equal(findTimestampService({ [TIMESTAMP_SERVICE_KEY]: published }), published)
  assert.equal(findTimestampService({}), undefined)
  assert.equal(findTimestampService({ [TIMESTAMP_SERVICE_KEY]: { ...published, version: 2 } }), undefined)
  assert.equal(findTimestampService({ [TIMESTAMP_SERVICE_KEY]: { version: 1 } }), undefined)
  assert.equal(findTimestampService({ [TIMESTAMP_SERVICE_KEY]: 'nonsense' }), undefined)
  assert.equal(TIMESTAMP_SERVICE_KEY, Symbol.for('message-timestamps.api'))
})

test('recapTime: the time comes from the service', () => {
  assert.equal(recapTime(service(), 1234, 5000), 'time:1234')
  assert.equal(recapTime(service({ format: (ms, now) => ` ${ms}/${now} ` }), 1234, 5000), '1234/5000')
})

test('recapTime: no time without the service, when it is off, or when it fails', () => {
  assert.equal(recapTime(undefined, 1234, 5000), '')
  assert.equal(recapTime(service({ enabled: () => false }), 1234, 5000), '')
  assert.equal(recapTime(service(), 0, 5000), '')
  assert.equal(
    recapTime(
      service({
        format: () => {
          throw new Error('broken')
        },
      }),
      1234,
      5000,
    ),
    '',
  )
  assert.equal(recapTime(service({ format: () => 42 as unknown as string }), 1234, 5000), '')
})
