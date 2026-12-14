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

- The recap is requested once `idleMinutes` (3 by default) have passed since the
  last finished turn and you are away. It is written in the background, so it is
  ready when you come back.
- "Away" means the terminal window has lost the focus. See [When you count as
  away](#when-you-count-as-away) for terminals that do not report their focus.
- The session needs at least `minUserMessages` turns (3 by default).
- The question goes through the server's `session.generate` call. It is answered by
  the session's own model with the session's context, and nothing is added to the
  transcript.
- A recap belongs to one state of the conversation. It disappears when a new turn
  starts, and a new one is written the next time you are away. The same state is
  never recapped twice. Switching agent or model does not count as a new state.
- Recaps are stored, so reopening a session shows its recap at once, without asking
  the model again. The last 40 sessions are kept.
- If you send a prompt while a recap is being written, the recap request is
  cancelled so that it does not hold up your turn.
- Session tabs that are open in the background get their recaps too. See
  [Session tabs](#session-tabs).

### When you count as away

The `trigger` option decides:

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

With several session tabs open, each tab behaves like a terminal of its own. A tab
counts as left once you have been on another tab for `idleMinutes`; its recap is then
written in the background and is there when you switch back. The focus of the terminal
and your key presses belong to the tab on screen and play no part for the others.

- Only one recap is written at a time. The tab on screen comes first, then the
  background tabs, the most recently finished first.
- A window writes background recaps only for tabs that were on its screen since it
  started. Tabs that OpenCode restored at startup and that you have not opened yet
  are left alone until you open them.
- The same tabs appear in every OpenCode window. The windows agree among themselves,
  so a recap is written once, whichever window gets to it first.
- With a local model that serves one conversation at a time, the guard below applies
  to tabs as well: a background tab gets its recap only if no other session has used
  the model since. In practice that means few background recaps on such a setup, on
  purpose.

Set `tabs` to `false` to recap only the session on screen.

### The single-slot guard

A local model server with one slot keeps one conversation cached. A background
recap for another session would be slow and would replace that cache. So an
automatic recap is only requested when:

- no other session on the same model is running a turn, and
- this session was the last one on that model to run a turn.

Sessions on a different model are ignored: they do not touch this model's cache.
While the guard is on, an automatic recap is also given up the moment any session on
the same model starts a turn, so that it never holds that turn up.
`/recap` skips these checks. Set `recapColdSessions` to `true` to drop the second
condition and the giving up, for example with a cloud model.

## Commands

| Command | What it does |
| --- | --- |
| `/recap` | Writes a recap of the open session now. |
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

Set `showTime` to `false` to never show a time.

## Options

```json
{
  "plugins": [
    {
      "package": "github:PavlovVasil/opencode-auto-recap#main",
      "options": { "idleMinutes": 5 }
    }
  ]
}
```

| Option | Default | Meaning |
| --- | --- | --- |
| `auto` | `true` | Write recaps automatically. `/recap-auto` overrides it and is remembered. |
| `trigger` | `"auto"` | What counts as being away: `"focus"`, `"idle"` or `"auto"`. See above. |
| `idleMinutes` | `3` | Time since the last finished turn before a recap is written. With `idle`, also the time without a key press; for a background tab, also the time since you left it. |
| `tabs` | `true` | Also write recaps for session tabs in the background. See [Session tabs](#session-tabs). |
| `minUserMessages` | `3` | Sessions with fewer turns get no automatic recap. |
| `maxChars` | `400` | Longest recap shown. |
| `providers` | all | List of provider IDs. Only sessions on these providers get automatic recaps, for example `["ollama"]` to keep them to a local model. `/recap` works everywhere. |
| `language` | follows the conversation | Language of the recap, for example `"German"`. |
| `instructions` | none | Extra instructions for the recap, for example `"Mention open pull requests."`. At most 600 characters. |
| `showTime` | `true` | Show when the recap was written. See above. |
| `recapColdSessions` | `false` | See the single-slot guard. |
| `debugLog` | none | Path of a file that receives one line per decision change. |

A wrong value keeps the default.

## Cost

Each recap is one model request that reads the whole session context. Right after a
turn that context is cached, so the request is short. With a paid provider it is
still billed, once per finished turn that is followed by time away, in every tab you
have used. The `providers` option limits automatic recaps to the providers you list,
and `tabs` limits them to the session on screen.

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

- A session that is on screen in one window and was left in the background in
  another gets its recap from the second window after `idleMinutes`, even while you
  are looking at it in the first.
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
