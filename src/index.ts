// The server part. It does nothing.
//
// The plugin lives entirely in the terminal (./tui.tsx). OpenCode's server still
// needs an entry point of its own: without one, a plugin that is registered in
// opencode.jsonc, which is what `opencode plugin add` does, fails to load with
// "Plugin entrypoint not found" and its terminal part is never started.
import { Plugin } from '@opencode/plugin'

export default Plugin.define({
  id: 'auto-recap',
  setup() {},
})
