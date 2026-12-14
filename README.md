# OpenCode Auto Recap

An [OpenCode](https://opencode.ai) terminal plugin that follows Claude Code's session
recap. When you switch away from a session for a few minutes, a one or two sentence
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

- A recap is written when a session's turn has finished and you are away from it. It
  is written in the background, so it is ready when you come back.
- For the session on screen, "away" follows Claude Code: `idleMinutes` (3 by default)
  have passed since the last finished turn and the terminal window has lost the
  focus. See [When you count as away](#when-you-count-as-away) for terminals that do
  not report their focus.
- For a session tab in the background, "away" means you switched to another tab. See
  [Session tabs](#session-tabs).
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
  That is the session where you looked away and a recap helps most. In a sample of
  real sessions, the first or second turn lasted three minutes or longer in 20 of
  28.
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

This is about the session on screen. The `trigger` option decides:

| `trigger` | You are away when |
| --- | --- |
| `focus` | the terminal window has lost the focus. This is what Claude Code does. While the terminal has the focus no recap is written, however long you wait. |
| `idle` | no key was pressed for `idleMinutes`. Focus plays no part. |
| `auto` (default) | as `focus`, once the terminal has reported a focus change at least once in this window. Until then, as `idle`. |

Focus comes from the terminal's focus reporting, and not every setup delivers it. A
terminal that never reports its focus would never count as unfocused, so with
`focus` only `/recap` would work there. `auto` covers that case. Its one difference
from Claude Code: before your first window switch, sitting at the terminal without
typing for `idleMinutes` also produces a recap.

| Terminal | Focus reporting |
| --- | --- |
| Ptyxis, kitty | Works (tested). |
| GNOME Terminal | Reported as supported by OpenCode; not confirmed. |
| iTerm2, Ghostty, WezTerm, Alacritty, VS Code | Reported to work; not tested here. |
| Apple Terminal | Unclear; reports conflict. |
| tmux | Needs `set -g focus-events on` in `~/.tmux.conf`. |

### Session tabs

With several session tabs open, each tab behaves like a terminal of its own.

- **Written when you leave.** The recap of a tab is written as soon as you switch to
  another tab, provided its turn has finished. If the tab is still answering when you
  leave, the recap is written when the answer is complete. The reason for not waiting:
  at that moment a model server that keeps one conversation cached still has this
  one, so the recap is quick and takes nothing away from the tab you move to.
- **Shown after a real absence.** When you come back, the recap is shown only if you
  were away from the tab for `idleMinutes`. Switch away and straight back, and you
  see nothing: a recap of what you read a moment ago would only be noise. The recap
  is kept, and shown once you have been away long enough.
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
belongs to B, and A gets no further recap until it runs a turn of its own.

`/recap` skips the guard. [`recapColdSessions`](#recapcoldsessions) switches the second
condition off.

## Commands

| Command | What it does |
| --- | --- |
| `/recap` | Writes a recap of the session on screen now, whatever its length and whether or not you were away. It is shown at once. |
| `/recap-auto` | Switches automatic recaps on or off. The choice is remembered and overrides the `auto` option. |

Both are also in the command palette.

## Install

The plugin is installed from GitHub; it is not on npm. Either let OpenCode register it:

```sh
opencode plugin add 'github:PavlovVasil/opencode-auto-recap#main'
```

or add it by hand to the `plugins` array in `cli.json` (`~/.config/opencode/cli.json`
on Linux and macOS):

```json
{
  "plugins": ["github:PavlovVasil/opencode-auto-recap#main"]
}
```

Restart OpenCode afterwards.

The two ways differ in where the plugin is registered. `opencode plugin add` writes to
`opencode.jsonc`, the server's config; the terminal then loads the plugin because its
server does. `cli.json` is the terminal's own config, and an entry there also works
when the terminal is connected to a remote server. The plugin does all its work in the
terminal; its server part is empty and exists only so that the first way works. Use
one of the two, not both.

### Updating

With `#main` the entry follows the branch, but OpenCode does not look for new commits
on every start. To get them at once:

```sh
opencode plugin check
opencode plugin update 'github:PavlovVasil/opencode-auto-recap#main'
```

Then restart OpenCode. Without a name, `opencode plugin update` updates every plugin.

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
      "package": "github:PavlovVasil/opencode-auto-recap#main",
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

What counts as being away from the session on screen. It has no effect on background
tabs, which count as left when you switch away from them.

- `"focus"`: the terminal window has lost the focus. Exactly Claude Code's rule. Use it
  if your terminal reports focus and you never want a recap while you sit in front of
  it.
- `"idle"`: no key was pressed for `idleMinutes`. Use it if your terminal does not
  report focus, or if you want a recap after reading for a while without switching
  windows. Mouse scrolling does not count as a key press.
- `"auto"`: `"focus"` once the terminal has reported a focus change in this window,
  `"idle"` until then. It works everywhere without setup.

See [When you count as away](#when-you-count-as-away).

### `idleMinutes`

A number from `0.05` to `1440`. Default `3`. Fractions are allowed: `0.5` is 30 seconds.

The waiting time. It is used in three places:

- For the session on screen, this much time must have passed since its last finished
  turn before a recap is written.
- With `trigger` `"idle"`, and with `"auto"` before the first focus report, this is
  also how long no key may have been pressed.
- For a background tab, this is how long you must have been away from it for its
  recap to be shown when you return. The recap itself is written earlier.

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

Each recap is one model request that reads the whole session context. Right after a
turn that context is cached, so the request is short. With a paid provider it is
still billed: once per finished turn that is followed by time away, and with `tabs`
once per finished turn of a tab you switch away from.

To limit it: `providers` restricts automatic recaps to the providers you list, `tabs`
set to `false` restricts them to the session on screen, and `auto` set to `false`
leaves only `/recap`.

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
