# Session Restore

<p align="center">
  <a href="https://github.com/hungnguyen1503/herdr-session-restore/actions/workflows/ci.yml"><img alt="tests" src="https://github.com/hungnguyen1503/herdr-session-restore/actions/workflows/ci.yml/badge.svg?branch=master"></a>
  <img alt="Node 22" src="https://img.shields.io/badge/Node-22-3C873A?logo=node.js&logoColor=white">
  <img alt="Herdr 0.1.18+" src="https://img.shields.io/badge/Herdr-0.1.18%2B-89b4fa">
  <a href="LICENSE"><img alt="license MIT" src="https://img.shields.io/badge/license-MIT-blue"></a>
</p>

<p align="center">
  <a href="#features">Features</a> •
  <a href="#install">Install</a> •
  <a href="#configuration">Configuration</a> •
  <a href="#troubleshooting">Troubleshooting</a> •
  <a href="#development">Development</a> •
  <a href="#license">License</a>
</p>

A background mod for the Herdr desktop app (`herdr-app`) that persists the working session — workspaces, tabs, terminal panes, working directories, launch commands and running agent sessions — across application restarts and PC reboots. On launch it re-creates the recorded spaces, relaunches OMP agents with `omp --restore <session>.jsonl` so interrupted turns resume where they stopped, and brings back chained background workers under their resumed chiefs once those chiefs are live; the desktop app itself only remembers window geometry and tab selection keys, losing everything else. `session-restore` reads and writes only its own session files: it never mutates the layout tree, never touches `window.json` or `view.json`, and never closes a workspace the user has already interacted with.

## Features

![session-restore: workspaces and agent turns come back after a restart](docs/demo/session-restore.gif)

- **Interval snapshots** — captures live spaces, tabs, terminal `cwd` and `argv`, active agents (`omp`, `antigravity`), `agent_session` JSONL paths and task prompt labels every 30 seconds via `cx.timer.every`.
- **On-disk agent session discovery** — `herdr-app 0.1.18` exposes no `agent_session` path in its public API, so the mod discovers active OMP sessions from `~/.omp/agent/sessions/<slug>`: it matches the normalized `cwd` on line 2, disambiguates candidates by cleaned line-1 titles, breaks ties with the newest timestamp, bounds disk I/O with a 20-file cap and 4 KB partial reads, and caches results for 60 seconds.
- **Agent resumption** — persists `agent: "omp"` with `agent_session: { source: "herdr:omp", agent: "omp", kind: "path", value: "<path>.jsonl" }` and synthesizes `["omp", "--restore", sessionPath]` on restore. An `antigravity` agent persists `agent_session: { source: "herdr:antigravity", agent: "antigravity", kind: "id", value: "<conversation id>" }`, found from `~/.gemini/antigravity-cli/history.jsonl` (newest conversation in the pane's folder that no other pane holds) or from the running `--conversation`/`--resume` flag, and restores as `["agy", "--conversation", id]`; with no known conversation it relaunches as plain `["agy"]`.
- **Worker recovery by core** — background OMP workers (`hc run --bg --parent`, including workers chained under workers) are not kept by core, so a power cycle ended every one of them while the chief came back in place. While a worker runs, the mod runs `hc keep <address>` once on it; after a reboot core then recovers it in place, with the same address and parent, resuming its own `--restore` session. Panes, remote terminals and non-OMP children are left alone.
- **Stall-proof startup** — startup holds saves until the saved session has loaded. Every host call in the load (primary read, snapshot listing, snapshot reads) has its own deadline: a stalled snapshot scan degrades to the primary session, while a stalled primary read is retried (never bypassed, so saves cannot overwrite it with unrestored state). Restore itself is never abandoned on a deadline, so saves stay held until it settles. `session-restore:state` reports `stage`, `loadAttempts`, `lastError` and `loadStep` (the call in flight).
- **Background worker restoration** — OMP child terminals and parentless main agents labelled `bunny.role=chief` are captured with their own session path (found from the transcript OMP created when they started, matched on the terminal's start time and cwd), original flags and labels (`bunny.*`). Restore relaunches them with `hc run --bg --keep`, their parent, labels and `--restore <own session>`; restored pane terminals get their labels back via `hc label`, and `session-restore.from=<old address>` maps old to new address. Ambiguous or missing worker identities are retained without automatic relaunch rather than guessed. A confirmed finished terminal can be removed from the saved worker set.
- **Teardown-safe snapshots** — when the app drops panes while core still reports their terminals live, the previous snapshot's tabs for those terminals are carried forward; a finished or killed terminal is a deliberate close and is not.
- **Host timers only** — the herdr shell has no `setTimeout`; every delay and deadline runs on `cx.timer`.
- **Touched-pane protection** — if the user or an agent already touched the initial workspace (turn count, running foreground app, scrollback, extra spaces), it is preserved untouched and restored sessions open beside it.
- **Dummy space cleanup** — when the app starts with an idle untouched shell, the mod launches the configured workspace via `space.new { argv }` and closes the placeholder space via `space.close { id, confirmed: true }`.
- **Snapshot reconciliation** — on host shutdown agent processes die before `session.json` is written, stripping `agent_session` and downgrading labels to bare shells; `loadSession()` scans the desktop and legacy `%APPDATA%/herdr/session-snapshots/` directories on startup and heals the stripped record from the newest snapshot.
- **Idempotent restore** — every workspace is keyed by `${name}::${identityCwd}::${paneCwd}::${agentKind}` and matched against live spaces before creation; a persistent restore marker (shared key `session-restore:marker`, file `session-restore-marker.json`) skips automatic re-restore on layout reloads, and capture collapses already-duplicated workspaces by key. The marker also verifies each saved background worker is live under the terminal resumed from its saved chief session: a power cycle that killed workers while leaving chief panes alive runs restore again, and marker rewrites preserve the completed worker count.
- **Resilient shutdown hooks** — working state is flushed on document `visibilitychange`, window `pagehide` and `beforeunload`, the mod `close(cx)` hook, and quit commands (`app.quit`, `window.close`, `quit`, `exit`).
- **Layered storage** — primary `${appHome()}/session.json` with atomic writes, snapshot archives under `${appHome()}/session-snapshots/` and `%APPDATA%/herdr/session-snapshots/`, a `localStorage` fallback (`herdr_session_backup`) against filesystem lockouts, and legacy fallback to `%APPDATA%/herdr/session.json` on fresh installs.
- **Palette controls** — `session-restore.save` and `session-restore.restore` commands plus a 640×480 status dialog (`mod.open`) showing last save timestamp, workspace count and manual buttons.

## Install

Copy the payload into the client mod directory:

```bash
mkdir -p ~/.config/herdr-app/mods
cp -R mods/session-restore ~/.config/herdr-app/mods/
```

On Windows (PowerShell):

```powershell
Copy-Item -Recurse -Force .\mods\session-restore "$env:USERPROFILE\.config\herdr-app\mods\session-restore"
```

The mod declares `"place": "none"` in `mod.json`, so it loads only where a layout block names it. To run it in the background on startup without taking visible UI space, add a zero-height sink block to the `work` column children in `~/.config/herdr-app/layouts/Customized.json`:

```json
{
  "id": "session-restore",
  "type": "block",
  "content": { "mod": "session-restore" },
  "size": { "px": 0 },
  "min": 0
}
```

Then verify the manifest and `init` load clean:

```bash
herdr-app check mods/session-restore
```

> [!IMPORTANT]
> If an older copy of `session-restore` is already deployed, re-copy it and restart the app. Versions before the restore marker and live-key deduplication let layout reloads re-trigger `restoreSession()` repeatedly, causing exponential workspace duplication.

## Configuration

The mod has no user-editable settings file; everything is fixed or host-derived:

| Option | Default | Values |
|:---|:---|:---|
| Snapshot interval | `30000` ms | fixed (`SNAPSHOT_INTERVAL_MS` in `main.js`) |
| Session file | `${appHome()}/session.json` | schema version 3; legacy fallback `%APPDATA%/herdr/session.json` |
| Snapshot archive | `${appHome()}/session-snapshots/`, `%APPDATA%/herdr/session-snapshots/` | `session-<timestamp>-0.json` |
| Restore marker | `session-restore-marker.json` in app home; shared key `session-restore:marker` | `{ appliedTimestamp }`; automatic restore skips when it is at or ahead of the session timestamp |
| Discovery cache | 60 s TTL | 20-file scan cap, 4 KB partial reads |
| `localStorage` fallback | key `herdr_session_backup` | written when filesystem writes fail |
| Layout block | `null` | required — `place: "none"` loads only where a block names the mod |
| Overlay dialog | 640×480 | opened by `mod.open { "name": "session-restore" }` |

### Session schema (version 3)

```json
{
  "version": 3,
  "workspaces": [
    {
      "id": "w1",
      "custom_name": "my-project",
      "identity_cwd": "<home>/work/my-project",
      "machine": null,
      "tabs": [
        {
          "id": "tab-1",
          "custom_name": "PROMPT: fix the flaky test",
          "layout": { "Pane": 1 },
          "panes": {
            "1": {
              "cwd": "<home>/work/my-project",
              "label": "PROMPT: fix the flaky test",
              "argv": ["omp", "--restore", "<home>/.omp/agent/sessions/-work-my-project/<session>.jsonl"],
              "terminal": "t69",
              "branch": "master",
              "status": { "app": "omp", "state": "done" },
              "app": "omp",
              "program": { "name": "omp" },
              "agent": "omp",
              "agent_session": {
                "source": "herdr:omp",
                "agent": "omp",
                "kind": "path",
                "value": "<home>/.omp/agent/sessions/-work-my-project/<session>.jsonl"
              },
              "focused": true,
              "zoomed": false
            }
          },
          "zoomed": false,
          "focused": 1,
          "root_pane": 1
        }
      ],
      "active_tab": 0
    }
  ],
  "active": 0,
  "selected": 0,
  "timestamp": 1732958400000
}
```

### Optional keybindings

To bind quick shortcuts, add entries to the `"global"` mapping in `~/.config/herdr-app/keys.json`:

```json
{
  "global": {
    "ctrl-shift-s": "session-restore.save",
    "ctrl-shift-r": "session-restore.restore"
  }
}
```

## Troubleshooting

Diagnostics from the terminal:

```bash
herdr-app check mods/session-restore
node --test tests/session-restore.test.mjs tests/session-restore-reboot.test.mjs
```

- **Duplicate workspaces after a layout reload.** The deployed copy predates the restore-marker fix. Re-copy `mods/session-restore` into `~/.config/herdr-app/mods/` and restart; `session-restore-marker.json` in the app home confirms the marker is active.
- **`agent_session` missing or labels downgraded to `nu` in `session.json`.** Expected — the host rewrites the file after agents die on shutdown. The mod heals the record from the newest snapshot under `session-snapshots/` on next startup; keep the mod installed for recovery to happen.
- **Agents gone after a suspend or power cycle.** The app keeps every space, tab, and pane across a power cycle but the agent processes inside them die, so the live tabs come back as bare shells. Restore relaunches those tabs from the saved `argv`; the marker no longer counts "every space is still here" as "already restored".
- **Agents do not resume.** Check that `~/.omp/agent/sessions/<slug>/` contains the session `.jsonl` recorded in `argv`; a session file deleted out from under the record cannot be restored and the pane relaunches as a bare shell workspace instead.
- **Background workers do not come back.** Workers launched before the mod ran `hc keep` on them, or before the mod was installed, are not recovered by core. Relaunch-by-session additionally needs an explicit session path in terminal or agent metadata or launch arguments; cwd-based disk discovery cannot safely identify a background worker. Unresolved or snapshot-only worker records are retained but not automatically relaunched. Workers also require their parent session to resume; a worker already live under another parent is left alone.
- **The mod never loads.** `place: "none"` means no automatic slot: the layout sink block must exist in `~/.config/herdr-app/layouts/Customized.json`, and the block is lost if the layout file is regenerated.
- **Initial shell stays open after restore.** By design — the workspace was touched (turn count, scrollback or extra spaces) and is preserved; restored sessions open beside it.

## Development

```bash
npm test     # node --test tests/*.test.mjs
npm run check  # herdr-app check mods/session-restore
```

The mod payload lives in `mods/session-restore/` (`mod.json`, `main.js`, `model.js`, `storage.js`, `restore.js`); tests import it from there and exercise the pure helpers — schema serialization, snapshot reconciliation, session discovery, background worker capture/relaunch and restore idempotency. `gpui-kit.d.ts` is generated typing, committed for editor support, never edited by hand. Every side effect in `main.js` is guarded by `cx.checking()` so `herdr-app check` loads the mod silently.

## License

MIT, see [LICENSE](LICENSE). No third-party code is vendored; `gpui-kit.d.ts` is generated from the Herdr runtime's own type definitions.
