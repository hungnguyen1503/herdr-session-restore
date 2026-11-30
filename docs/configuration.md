# Configuration

`session-restore` has no user-editable settings file; everything is fixed in the
payload or derived from the host. Values below are shown literally as the code
uses them.

## Mod manifest (`mods/session-restore/mod.json`)

| Option | Default | Values |
|:---|:---|:---|
| `version` | `1.0.0` | mod version |
| `place` | `"none"` | claims no automatic slot; a layout block names the mod |
| `title` | `"Session Restore"` | panel title when placed |
| `overlay.kind` | `"dialog"` | status dialog popup |
| `overlay.width` | `640` | dialog width in px |
| `overlay.height` | `480` | dialog height in px |

## Palette commands

| Option | Default | Values |
|:---|:---|:---|
| `session-restore.save` | unbound | capture the live session now |
| `session-restore.restore` | unbound | restore the saved session now |
| `mod.open { "name": "session-restore" }` | unbound | open the status dialog |

## Timers (`main.js`)

| Option | Default | Values |
|:---|:---|:---|
| `SNAPSHOT_INTERVAL_MS` | `30000` ms | capture cadence via `cx.timer.every`; never below the host floor of 5000 ms for disk work |
| `SNAPSHOT_FILE_TICKS` | `5` ticks | full snapshot file dumped every 2.5 minutes |

## Storage locations (`storage.js`)

| Option | Default | Values |
|:---|:---|:---|
| Session ledger (`getSessionPath`) | `${appHome()}/session.json` | schema version 3; atomic writes |
| Snapshot archive (`getSnapshotsDir`) | `${appHome()}/session-snapshots/` | files `session-<timestamp>-0.json` |
| Legacy ledger (`getLegacyRoamingPath`) | `${home()}/AppData/Roaming/herdr/session.json` | read as fallback on fresh installs |
| Legacy snapshots (`getLegacySnapshotsDir`) | `${home()}/AppData/Roaming/herdr/session-snapshots/` | scanned during reconciliation |
| `localStorage` fallback (`LOCAL_STORAGE_KEY`) | `herdr_session_backup` | used when filesystem writes fail |

## Restore marker and state

| Option | Default | Values |
|:---|:---|:---|
| Marker shared key (`RESTORE_MARKER_SHARED_KEY`) | `session-restore:marker` | `{ appliedTimestamp }` |
| Marker file (`RESTORE_MARKER_FILENAME`) | `session-restore-marker.json` in app home | persists across host restarts |
| State shared key (`RESTORE_STATE_SHARED_KEY`) | `session-restore:state` | last capture stats, written once per change |

Automatic restore is skipped when the marker's `appliedTimestamp` is at or ahead
of the session `timestamp` (`isRestoreNeeded` in `storage.js`).

## Agent discovery (`model.js`)

| Option | Default | Values |
|:---|:---|:---|
| Discovery cache TTL (`DEFAULT_TTL_MS`) | `60000` ms | results cached per normalized `cwd` |
| Scan cap | 20 files | newest-first inside `~/.omp/agent/sessions/<slug>/` |
| Header read size | 4 KB | partial read of each `.jsonl` |
| Idle shells (`IDLE_SHELLS`) | set of bare shell names | panes running only these are "untouched" |

## Layout block

A mod with `place: "none"` loads only where a layout block names it. The
background sink used in `~/.config/herdr-app/layouts/Customized.json`:

```json
{ "id": "session-restore", "type": "block", "content": { "mod": "session-restore" },
  "size": { "px": 0 }, "min": 0 }
```

## Optional keybindings

In the `"global"` mapping of `~/.config/herdr-app/keys.json`:

```json
{ "global": { "ctrl-shift-s": "session-restore.save",
              "ctrl-shift-r": "session-restore.restore" } }
```
