# OpenCode Auto Recap

An [OpenCode](https://opencode.ai) terminal plugin modelled on Claude Code's session
recap. When you have been away from a session for a few minutes, a one or two sentence
recap is waiting above the prompt when you come back:

```
※ Recap · You were moving the nightly backup to the new server. The dry run passed;
the cutover is waiting for your go-ahead. · 14:32:07
```

## Status

Pre-1.0, written for and tested with OpenCode 2.5. It uses the plugin API and the
server's `session.generate` call. Both may change between OpenCode versions; if the
plugin stops matching, it switches itself off and says so.

## How it works

- **Written when you leave, shown if you stayed away.** A recap is written as soon as
  you leave a session whose turn has finished: when the terminal window loses the
  focus, or when you switch to another session tab. If the session is still answering
  when you leave, the recap is written when the answer is complete. It is shown only
  if you then stay away for `idleMinutes` (3 by default).
- **Why it is written so early.** At the moment you leave, the model still has the
  conversation cached, so the recap takes seconds and is ready before you are back.
  Waiting would gain nothing and, with a model server that keeps one conversation
  cached, would often make the recap impossible.
- **Why it is not always shown.** A recap after a glance at another window would be
  noise. Come back within `idleMinutes` and you see nothing. The recap is kept, and
  shown the next time you have been away long enough.
- **What counts is your absence, not the age of the answer.** Leave during a ten-minute
  job and come back a minute after it ends: you were away ten minutes, and the recap
  is there. Read an answer for ten minutes and look away for twenty seconds: nothing.
- The session must be worth recapping: at least `minUserMessages` messages of yours
  (3 by default), or at least `minWorkMinutes` of work by the model (3 by default),
  whichever comes first. See [Which sessions get a recap](#which-sessions-get-a-recap).
- The question goes through the server's `session.generate` call. It is answered by
  the session's own model with the session's context, and nothing is added to the
  transcript.
- A recap belongs to one state of the conversation. It disappears when a new turn
  starts. The same state is never recapped twice. Switching agent or model does not
  count as a new state.
- Recaps are stored, so reopening a session shows its recap at once, without asking
  the model again. The last 40 sessions are kept.
- The recap is shown on the line above the prompt. See
  [Known limitations](#known-limitations) for what that looks like in a short
  conversation.
- A recap never holds up your work: if you send a prompt while one is being written,
  it is given up. See [`graceSeconds`](#graceseconds).
- Nothing is shown while an automatic recap is being written; the line appears when
  it is ready. Only `/recap` shows "Writing a recap…" in the meantime.
- In a terminal that does not report its focus, the plugin cannot tell when you
  leave. See [When you count as away](#when-you-count-as-away).

**How this differs from Claude Code.** Claude Code writes a recap once three minutes
have passed since the last finished turn and the terminal is unfocused. This plugin
measures your absence instead of the age of the answer, for two reasons: under Claude
Code's rule, time away during a long job does not count, and a short glance away from
an old answer does. The result you see is the same in the common case, an answer
finishes, you leave for a while, a recap is waiting.

### Which sessions get a recap

A recap of a session you can take in at a glance is noise, so a session has to be
substantial before it gets automatic recaps. There are two ways to be substantial,
and a session needs only one of them:

| Threshold | Default | It catches |
| --- | --- | --- |
| [`minUserMessages`](#minusermessages) | 3 messages of yours | a conversation: several exchanges, each perhaps short |
| [`minWorkMinutes`](#minworkminutes) | 3 minutes of work by the model | a job: one prompt, after which the model works for a long time |

Why both, and not one:

- **Messages alone miss long jobs.** You send one prompt, the model works for a
  quarter of an hour, and by the count of your messages the session is "too short".
  That is the session where you looked away and a recap helps most. In the
  28 Claude Code sessions of the open
  [Trace Commons agent traces](https://huggingface.co/datasets/trace-commons/agent-traces)
  dataset, as of December 2026, the first or second turn lasted three minutes or
  longer in 20. It is a small sample, and a turn's length there includes time spent
  waiting for approvals.
- **Work alone misses conversations.** With a fast model, a long back-and-forth of
  quick answers never adds up to much working time, yet after twenty exchanges you may
  well have lost the thread.
- **People work differently.** Some go step by step, some hand over a whole task; a
  local model takes minutes where a hosted one takes seconds. No single number fits
  all of that, so each way of working has its own threshold, and you can move either.

Examples with the defaults:

| Session | Your messages | Model's work | Recap? |
| --- | --- | --- | --- |
| Two quick questions | 2 | 20 seconds | No |
| Four quick questions | 4 | 40 seconds | Yes, by messages |
| One prompt, a long review | 1 | 16 minutes | Yes, by work |
| Two prompts, each a two-minute job | 2 | 4 minutes | Yes, by work |

The model's work is the time it was busy in the session, with all its steps and tool
calls added up over all turns. It is unrelated to [`idleMinutes`](#idleminutes), which
is about how long you are away. `/recap` ignores both thresholds.

### When you count as away

This is about the session on screen, and about how the plugin learns that you left
it. The `trigger` option decides:

| `trigger` | How the plugin knows you are away | Recap written | Recap shown |
| --- | --- | --- | --- |
| `focus` | The terminal window has lost the focus. | At once, if the turn has finished. | Once the terminal has been unfocused for `idleMinutes`. |
| `idle` | No key was pressed for `idleMinutes`, and that long has passed since the last turn. | Then. | Then, at once. |
| `auto` (default) | As `focus`, once the terminal has reported a focus change at least once in this window. Until then, as `idle`. | | |

With `focus`, the plugin sees the moment you leave, so it can write the recap right
away and decide later whether to show it. With `idle` it only sees silence: it cannot
tell reading from being away until the silence has lasted, so writing and showing
happen together, after the wait.

Focus comes from the terminal's focus reporting, and not every setup delivers it. A
terminal that never reports its focus would never count as unfocused, so with
`focus` only `/recap` would work there. `auto` covers that case: until the terminal
has reported a focus change, sitting at it without typing for `idleMinutes` produces
a recap.

| Terminal | Focus reporting |
| --- | --- |
| Ptyxis, kitty, kitty with tmux | Works (tested). |
| GNOME Terminal | Reported as supported by OpenCode; not confirmed. |
| iTerm2, Ghostty, WezTerm, Alacritty, VS Code | Reported to work; not tested here. |
| Apple Terminal | Unclear; reports conflict. |
| tmux | Needs `set -g focus-events on` in `~/.tmux.conf`. |

### Session tabs

With several session tabs open, each tab behaves like a terminal of its own, by the
same rule: the recap of a tab is written when you switch to another tab, and shown
when you come back if you were away from it for `idleMinutes`.

- **One at a time.** The session on screen comes first, then the background tabs, the
  most recently finished first.
- **Only tabs this window has shown.** A window writes background recaps for tabs
  that were on its screen since it started. Tabs that OpenCode restored at startup
  and that you have not opened yet are left alone until you open them.
- **Several windows.** The same tabs appear in every OpenCode window. The windows
  agree among themselves, so a recap is written once, whichever window gets to it
  first. If that window is closed in the middle, another one takes over.

Set [`tabs`](#tabs) to `false` to recap only the session on screen.

### The single-slot guard

A local model server with one slot keeps one conversation cached. A recap for a
session it no longer has cached would be slow, because the whole context is read
again, and would replace the cache of the session you are working in. So an automatic
recap is only requested when:

- no other session on the same model is running a turn, and
- this session was the last one on that model to run a turn.

Sessions on a different model are ignored: they do not touch this model's cache.

In practice: you finish a turn in tab A and switch to tab B. Tab A's recap is written
right then, while A is still cached. Once you send a prompt in tab B, the cache
belongs to B, and A gets no further recap until it runs a turn of its own. This is
why recaps are written the moment you leave and not after a wait.

`/recap` skips the guard. [`recapColdSessions`](#recapcoldsessions) switches the second
condition off.

## Commands

| Command | What it does |
| --- | --- |
| `/recap` | Writes a recap of the session on screen now, whatever its length and whether or not you were away. It is shown at once. |
| `/recap-auto` | Switches automatic recaps on or off. The choice is remembered and overrides the `auto` option. |

Both are also in the command palette.

## Install

Either let OpenCode register the plugin:

```sh
opencode plugin add opencode-auto-recap
```

or add it by hand to the `plugins` array in `cli.json` (`~/.config/opencode/cli.json`
on Linux and macOS):

```json
{
  "plugins": ["opencode-auto-recap@latest"]
}
```

Restart OpenCode afterwards.

The two ways differ in where the plugin is registered. `opencode plugin add` writes to
`opencode.jsonc`, the server's config; the terminal then loads the plugin because its
server does. `cli.json` is the terminal's own config, and an entry there also works
when the terminal is connected to a remote server. The plugin does all its work in the
terminal; its server part is empty and exists only so that the first way works. Use
one of the two, not both.

To run the development version instead, use `github:PavlovVasil/opencode-auto-recap#main`
in place of the package name.

### Updating

OpenCode does not look for a new version on every start. To get one at once:

```sh
opencode plugin check
opencode plugin update opencode-auto-recap
```

Use the entry exactly as `opencode plugin check` lists it. Then restart OpenCode: a
plugin is loaded when OpenCode starts, and opening a new session does not reload it.
Without a name, `opencode plugin update` updates every plugin.

## The time behind the recap

The time at the end of the line is not formatted by this plugin. It comes from
[opencode-message-timestamps](https://github.com/alextanase24/opencode-message-timestamps),
which publishes its time format as a service for other plugins, so a recap looks
like the message timestamps next to it and follows the same settings
(`/timestamp-settings`).

The dependency is optional:

| Message timestamps plugin | Recap shows |
| --- | --- |
| installed and switched on | the time, in that plugin's format |
| switched off with `/timestamp` | no time |
| not installed, or older than 0.6.0 | no time |

The service is in opencode-message-timestamps 0.6.0 and later. To install that plugin,
add it to the `plugins` array in `cli.json`:

```json
{
  "plugins": ["opencode-message-timestamps@latest"]
}
```

## Options

The plugin works without any. To set one, write the plugin's entry as an object with
`options`, in the file where you registered it:

```json
{
  "plugins": [
    {
      "package": "opencode-auto-recap@latest",
      "options": {
        "idleMinutes": 5,
        "providers": ["ollama"]
      }
    }
  ]
}
```

Restart OpenCode after changing options. A value of the wrong type, or outside the
allowed range, is ignored and the default is used; the plugin does not report it.

| Option | Default | In one line |
| --- | --- | --- |
| [`auto`](#auto) | `true` | Write recaps automatically. |
| [`trigger`](#trigger) | `"auto"` | What counts as being away from the session on screen. |
| [`idleMinutes`](#idleminutes) | `3` | How long you must be away. |
| [`minUserMessages`](#minusermessages) | `3` | A session qualifies for recaps after this many messages of yours, |
| [`minWorkMinutes`](#minworkminutes) | `3` | or after the model has worked in it this long. |
| [`tabs`](#tabs) | `true` | Also recap session tabs in the background. |
| [`providers`](#providers) | all | Limit automatic recaps to some providers. |
| [`recapColdSessions`](#recapcoldsessions) | `false` | Recap sessions the model no longer has cached. |
| [`graceSeconds`](#graceseconds) | `0` | Let a recap finish before a prompt in another session. |
| [`language`](#language) | follows the conversation | Language of the recap. |
| [`instructions`](#instructions) | none | Extra wording for the recap. |
| [`maxChars`](#maxchars) | `400` | Longest recap shown. |
| [`showTime`](#showtime) | `true` | Show when the recap was written. |
| [`debugLog`](#debuglog) | none | Write the plugin's decisions to a file. |

### `auto`

`true` or `false`. Default `true`.

Whether recaps are written without being asked for. With `false`, nothing is ever sent
to the model unless you type `/recap`.

`/recap-auto` switches the same thing from inside OpenCode. Its choice is remembered
across restarts and wins over this option, in both directions: if you once switched
recaps off with `/recap-auto`, setting `auto` to `true` does not bring them back; run
`/recap-auto` again.

Set it to `false` if you only ever want recaps on demand.

### `trigger`

`"focus"`, `"idle"` or `"auto"`. Default `"auto"`.

How the plugin learns that you are away from the session on screen. It has no effect
on background tabs, which count as left when you switch away from them.

- `"focus"`: the terminal window has lost the focus. The recap is written at that
  moment and shown once the terminal has been unfocused for `idleMinutes`. Use it if
  your terminal reports focus and you never want a recap while you sit in front of
  it.
- `"idle"`: no key was pressed for `idleMinutes`, and that long has passed since the
  last turn. The recap is written and shown then. Use it if your terminal does not
  report focus, or if you want a recap after reading for a while without switching
  windows. Mouse scrolling does not count as a key press.
- `"auto"`: `"focus"` once the terminal has reported a focus change in this window,
  `"idle"` until then. It works everywhere without setup.

See [When you count as away](#when-you-count-as-away).

### `idleMinutes`

A number from `0.05` to `1440`. Default `3`. Fractions are allowed: `0.5` is 30 seconds.

How long you must be away from a session for its recap to be shown.

- With focus reporting, it is counted from the moment the terminal lost the focus.
- For a session tab in the background, it is counted from the moment you switched to
  another tab.
- Without focus reporting (`trigger` `"idle"`, or `"auto"` before the first focus
  report), it is the time without a key press, and also the time that must have
  passed since the last turn.

It does not delay the writing of a recap where the plugin can see you leave; only the
showing. So a larger value does not mean fewer requests to the model, it means recaps
appear only after longer absences.

Raise it if recaps appear after absences that feel too short to you. Lower it if you
switch between tasks quickly.

### `minUserMessages`

A whole number from `1` to `1000`. Default `3`.

One of two thresholds that decide whether a session is worth an automatic recap. The
other is [`minWorkMinutes`](#minworkminutes). A session qualifies as soon as it
reaches either of them; it does not need both.

This one counts the messages you have sent. A short exchange is quicker to reread
than to summarize, so below this number there is no recap, unless the model has
worked long enough to reach the other threshold. Slash commands and switching agent
or model do not count as messages.

Set it to `1` to recap every session. Raise it if you find recaps on short exchanges
pointless; sessions with long jobs still qualify through `minWorkMinutes`. `/recap`
ignores both thresholds. See
[Which sessions get a recap](#which-sessions-get-a-recap) for why there are two.

### `minWorkMinutes`

A number from `0.05` to `1440`. Default `3`. Fractions are allowed: `0.5` is 30 seconds.

The second threshold, next to [`minUserMessages`](#minusermessages). A session in which
the model has worked for this long gets automatic recaps however few messages you
sent. One prompt can start a long job, and that is when you look away and a recap
helps most.

What is counted is how long the model was busy in the session, with all its steps and
tool calls added up over all turns. It is not the time since you started the session,
and it has nothing to do with [`idleMinutes`](#idleminutes), which is about how long
you are away.

Lower it if you want recaps after shorter jobs, for example with a fast model. Raise
it to leave short jobs alone. To recap by the number of your messages only, set it to
a value no session reaches, such as `1440`.

Why there are two thresholds is explained under
[Which sessions get a recap](#which-sessions-get-a-recap).

### `tabs`

`true` or `false`. Default `true`.

Whether session tabs that are open in the background get recaps. With `false`, only
the session on screen is ever recapped, and a tab gets its recap only while you are
looking at it and count as away.

Set it to `false` if you pay per request and switch tabs often: with `true`, leaving a
tab after a new turn costs one request each time, also when you return right away.
Leaving the terminal window costs a request in the same way, with or without tabs.

See [Session tabs](#session-tabs).

### `providers`

A list of provider IDs, for example `["ollama"]`. Default: all providers.

Only sessions whose model belongs to one of the listed providers get automatic recaps.
The IDs are the ones in your OpenCode configuration, the part before the slash in a
model name such as `ollama/llama3`. An empty list means no restriction.

Use it to keep automatic recaps to a local model, so that a paid provider is never
billed for one. `/recap` ignores this option and works for any session.

### `recapColdSessions`

`true` or `false`. Default `false`.

Whether a session is recapped automatically even though another session has used the
same model after it. With `false`, the [single-slot guard](#the-single-slot-guard)
applies in full.

Set it to `true` with a cloud provider, or a local server that runs several requests
side by side with a cache for each: there a recap for an older session costs nothing
extra. Leave it `false` with a server that keeps one conversation cached; `true` there
means every such recap reads a whole context again and pushes your current session
out of the cache.

With `true`, the plugin also stops giving recaps up when another session starts a
turn, so `graceSeconds` has no effect.

### `graceSeconds`

A number from `0` to `120`. Default `0`.

What happens when a recap is being written and another session on the same model
starts a turn, for example because you sent a prompt in another tab. A server with one
slot answers one request at a time, so the turn would wait for the recap.

- `0`: the recap is given up at once. Your prompt is not delayed: in tests the answer
  began within a second of sending it.
- A positive number: the recap may run that many seconds longer. If it finishes in
  time it is kept; if not, it is given up then. Your prompt waits up to that long.

A recap that is given up is lost for that state of the conversation: afterwards its
session is no longer the last to have used the model, and the guard holds it back.

How long a recap takes depends mostly on how long the model thinks before answering,
and that varies from one request to the next. Measured on one local reasoning model,
with the context fully cached: 4 to 17 seconds. So a small value such as `5` saves
many recaps at the price of an occasional short wait, and no value guarantees that a
recap finishes.

A recap in the session where the new turn starts is always given up at once, since it
is outdated. `/recap` is never given up for another session's sake. With
`recapColdSessions` `true` this option has no effect.

### `language`

Text, up to 60 characters, for example `"German"`. Default: the language of the
conversation.

The language the recap is written in. It is passed to the model as an instruction, so
it works as well as the model follows instructions.

### `instructions`

Text, up to 600 characters. Default: none.

Added to the recap question as extra instructions, for example
`"Mention open pull requests."` or `"Start with the name of the project."`. The
built-in instructions stay in force: at most two sentences and 40 words, plain text,
what is being worked on and the current state.

Longer text is cut off at 600 characters. Line breaks are turned into spaces.

### `maxChars`

A whole number from `80` to `2000`. Default `400`.

The longest recap that is shown. A longer answer is cut at a word boundary and ends in
`…`. The model is asked for 40 words in any case; this is the safety net for when it
does not comply.

### `showTime`

`true` or `false`. Default `true`.

Whether the time the recap was written is shown at the end of the line. The time
comes from the message timestamps plugin; without that plugin there is no time,
whatever this option says. See [The time behind the recap](#the-time-behind-the-recap).

Set it to `false` if you use that plugin but do not want a time on recaps.

### `debugLog`

A file path, for example `"/tmp/auto-recap.log"`. Default: none.

When set, the plugin appends a line to that file whenever its decision about a session
changes: which session, whether it is on screen, and why a recap is or is not being
written, for example `decision=terminal is focused`. Requests, results and failures
are logged as well.

Use it to find out why a recap did not appear. The file contains session and message
IDs and the plugin's decisions; it never contains conversation or recap text. It grows
without limit, so remove the option when you are done.

## Cost

Each recap is one model request that reads the whole session context. It is made right
after a turn, when that context is cached, so the request is short. With a paid
provider it is still billed.

A recap is written once for every finished turn that you leave: by switching away from
the terminal, or, with `tabs`, by switching to another tab. That includes short
absences, since the recap is written when you leave and only its showing waits for
`idleMinutes`. A turn you follow with another prompt without leaving costs nothing.

To limit it: `providers` restricts automatic recaps to the providers you list, `tabs`
set to `false` restricts them to the session on screen, `trigger` set to `"idle"`
writes a recap only after `idleMinutes` of silence, and `auto` set to `false` leaves
only `/recap`.

## Privacy

- The plugin talks only to your own OpenCode server. It sends two kinds of request:
  the recap question, and a list of recent sessions for the single-slot guard. It
  contacts nothing else and collects no data.
- The recap question is answered by the session's model, with the session's context.
  With a cloud provider that means the conversation is sent to that provider once
  more, exactly as it is for a normal turn.
- Recap texts are kept in OpenCode's own plugin storage on your machine, next to the
  sessions they describe.
- The `debugLog` option, when set, writes session and message IDs and the plugin's
  decisions to the file you name. It never writes conversation or recap text.

## Known limitations

- **The recap sits directly above the prompt, not under the last message.** This is by
  design. OpenCode offers plugins one place in the conversation area, and it is the
  line above the prompt. In a conversation that fills the screen the recap therefore
  appears right below the last message. In a conversation shorter than the screen the
  messages end near the top while the recap stays above the prompt, with empty space
  in between. Placing it under the last message would mean reaching into OpenCode's
  internal screen structure, which can change with any release and would make the
  plugin fragile.
- **Being away means the terminal is not focused.** Once your terminal has reported
  its focus, walking away from the computer with the OpenCode window still focused
  does not count, and no recap is written. Whether locking the screen takes the focus
  away depends on the desktop. Set `trigger` to `"idle"` if you want silence at the
  keyboard to count instead.
- **Coming back restarts the count.** The time away is counted from the moment the
  terminal last lost the focus. If the terminal gets the focus in between, even for a
  moment, the absence starts over.
- A session that is on screen in one window and was left in the background in
  another gets its recap written by the second window. It is only shown in a window
  where you have been away from it long enough.
- With a server that keeps one conversation cached, a tab gets no recap if you send a
  prompt in another tab before its recap is finished. `graceSeconds` trades that
  against a wait.
- An automatic recap that fails is not tried again until the next turn.
- A single word wider than the terminal overflows the recap line.

## Development

```sh
npm install
npm test
npm run typecheck
```

The tests cover the decision logic in `src/core.ts` and need Node 24 or later.

## License

MIT. See [LICENSE](./LICENSE).
