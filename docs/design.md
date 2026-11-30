# Session Restore — Design

## Why this shape

The desktop host persists only window geometry and tab selection keys. Everything
a working session actually consists of — spaces, tabs, pane `cwd`, launch `argv`,
running agent turns and their JSONL transcripts — lives in process memory and is
gone on quit. The mod therefore acts as an external ledger for that state and
replays it through the public command surface only; it never mutates the layout
tree, `window.json` or `view.json`.

## Storage layers

1. **Primary ledger** — `${appHome()}/session.json`, schema version 3, written
   atomically (temp file + rename) so a crash mid-write cannot truncate history.
2. **Snapshot archive** — full captures under `${appHome()}/session-snapshots/`
   (and the legacy `%APPDATA%` equivalent) named `session-<timestamp>-0.json`,
   dumped on a slower tick than the in-memory capture.
3. **`localStorage` fallback** — key `herdr_session_backup`, used only when a
   filesystem write fails (lock, permissions), so a save is never silently lost.
4. **Legacy read path** — `%APPDATA%/herdr/session.json` is consulted on fresh
   installs so an old session still restores once.

## The reconciliation pass

On host shutdown, agent processes die before the final `session.json` write, so
the file the mod reads back has `agent_session` stripped and labels downgraded
to a bare shell. `loadSession()` therefore does not trust the ledger alone: it
scans the snapshot directories, takes the newest snapshot via
`loadLatestSnapshot()`, and heals the stripped record with
`reconcileSessionWithSnapshot()` — agent kinds, session paths and prompt labels
are restored from the snapshot while the ledger keeps the authoritative space
set and timestamps.

A second reconciliation happens during capture: `dedupeWorkspaces()` collapses
spaces that duplicate by identity key (a layout reload racing a restore), and
OMP sessions are discovered on disk under `~/.omp/agent/sessions/<slug>` because
the host exposes no `agent_session` path — matched by normalized `cwd` on the
record header, disambiguated by cleaned titles, bounded by a 20-file scan cap.

## Idempotency

- **Identity key** — every workspace is keyed
  `${name}::${machine}::${identityCwd}`. Volatile data (tab titles, agent kind,
  drifted first-pane `cwd`) is deliberately excluded so a retitled tab cannot
  fork a duplicate space.
- **Live match before create** — `applySessionRestore()` compares each saved key
  against live spaces; an existing space is never re-created, even with `force`.
- **Restore marker** — `session-restore:marker` (shared store) plus
  `session-restore-marker.json` (app home) records `appliedTimestamp`; automatic
  restore is skipped once a session timestamp is applied, so layout reloads stop
  re-triggering the pass — the exact cause of the earlier duplication bug.
- **Touched-pane protection** — if the initial workspace already has turns, a
  running app or scrollback, it is preserved and restored sessions open beside
  it; only an idle untouched shell is closed after launching the real workspaces.

## Boundaries

Side effects (timers, file reads, `run` commands) are guarded by `cx.checking()`
so `herdr-app check` loads the mod silently. Time-dependent logic takes an
injected clock; the view layer stays untested; pure helpers in `model.js` and
`storage.js` carry the unit tests.
