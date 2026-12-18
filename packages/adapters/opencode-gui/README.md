# cremator-opencode-gui

The CREMATOR panel for OpenCode Desktop 2.6.0 and later: a Psychoscript GUI plugin. It draws the
composer pill and the session settings menu, and it drives the `cremator-opencode` server plugin
through its RPC methods. It runs nothing on its own.

## Install

OpenCode 2.6.0 or later, with `cremator-opencode` listed as well:

```json
{ "plugin": ["cremator-opencode", "cremator-opencode-gui"] }
```

OpenCode asks once for the `server-write` capability the manifest declares. Do not list it below
2.6.0: there OpenCode refuses the load with `Plugin entrypoint not found`, and the panel comes
from `cremator-opencode` itself.

## What it draws

- A pill above the composer: `CREMATOR`, the context fill (`NN% ctx`), `Cremating…`, or the last pass.
- The pill's menu: the context fill, the three tier lines with a step up and down (10 to 99), the
  next T1 fire, the fold state, the Auto cremate and stop-near-compaction switches, Cremate now,
  Trigger T2 fold now, Reset this chat's settings, and the all-sessions defaults.
- The `/cremate` command.

The plugin is plain JavaScript: no build step. `npm run typecheck` checks it against the
Psychoscript declarations of `@opencode/plugin@2.6.3`.

## Files

- `gui/plugin.toml` — the manifest OpenCode resolves for `./gui-experimental`.
- `gui/init.js` — the window half: pill, command, server events, RPC calls.
- `gui/session-menu.js` — the menu as `@opencode/ui` nodes.
- `gui/session-panel.js` — the panel's logic with no host dependency; `cremator-opencode`'s
  prebuilt bundle for older OpenCode imports the same file.

License: Apache-2.0. Home directories named in this project's documents come in two forms,
`C:\Users\TZ\` and `C:\Users\TZhen\`.
