# Session Restore Mod

Self-contained community mod for the Herdr desktop application that persists active working state across application restarts and restores workspaces, tabs, terminal panes, and running agent sessions.

## Overview

In the legacy Herdr TUI client, session persistence records the full hierarchy of workspaces, tabs, terminal labels, working directories, and active selections to `session.json` (schema version 3) alongside periodic snapshots in `session-snapshots/`.

The desktop application (`herdr-app`) natively persists only UI geometry in `window.json` and tab selection keys in `view.json`, losing working directories, spawned terminal panes, and workspace configurations on close. Furthermore, after a PC shutdown or power cycle, OMP Bunny Chief-of-Staff panes and worker agent panes were lost because bare shells (`nu`) were restored without relaunching the active agent sessions. `session-restore` brings complete session lifecycle persistence, agent session resumption, and shutdown reconciliation to `herdr-app` using the public mod API.

## Features

- **Automated Interval Snapshots**: Captures live spaces, tabs, terminal working directories (`cwd`), command arguments (`argv`), active agents (`omp`, `antigravity`), `agent_session` JSONL paths, and task prompt labels every 30 seconds via `cx.timer.every`.
- **On-Disk Agent Session Discovery**: Because `herdr-app 0.1.18` does not expose an `agent_session` path in its public API (`PaneInfo` / `terminals()`), `session-restore` discovers active OMP sessions directly from `~/.omp/agent/sessions/<slug>`. It matches normalized `cwd` on line 2, disambiguates candidate sessions using cleaned line 1 titles (stripping Nerd Font icon glyphs and `π > ` prompts), breaks ties with the newest timestamp, bounds disk I/O with a 20-file cap and 4KB partial reads, and caches discovered paths with a 60-second TTL.
- **Agent Session Resumption**: Persists `agent: "omp"` and `agent_session: { source: "herdr:omp", agent: "omp", kind: "path", value: "<path>.jsonl" }`. On restore, synthesizes `["omp", "--restore", sessionPath]` (verified via `omp --help` to resume and continue interrupted turns). If an agent is `antigravity`, it launches plain `["agy"]` without inventing non-existent on-disk session paths.
- **Touched-Pane Protection**: Inspects the initial workspace on launch. If the user or agent has already touched the terminal (`turn > 0`, running non-shell foreground application, scrollback buffer, or extra spaces), the initial workspace is preserved untouched and restored sessions are opened beside it.
- **Untouched Dummy Space Cleanup**: When the app starts with an idle untouched shell (`nu`), the mod launches the agent-configured workspace via `space.new { argv }` and cleanly closes the dummy initial space via `space.close { id, confirmed: true }`.
- **Snapshot Reconciliation Against Shutdown Rewrites**: When the desktop app or host closes, agent processes terminate before the host writes `session.json`, stripping `agent_session` and downgrading labels to `"nu"`. On startup, `loadSession()` scans both desktop and legacy `%APPDATA%/herdr/session-snapshots/` directories for the latest snapshot and heals missing agent sessions and task labels.
- **Idempotency & Workspace Deduplication**:
  - **Live Space Key Matching**: Every workspace and live space is keyed by the stable 4-tuple `${name}::${identityCwd}::${paneCwd}::${agentKind}`. Before creating new spaces during restoration, `liveSpaceKeys` are gathered from `spaces()`; any saved workspace whose key already exists live is skipped.
  - **Persistent Restore Marker**: Tracks the applied session timestamp via shared memory store (`session-restore:marker`) and on disk (`${appHome()}/session-restore-marker.json`). If `appliedTimestamp >= session.timestamp`, automatic startup restore is safely skipped, preventing duplicate space explosion on layout reloads. Manual restoration (`session-restore.restore`) forces execution through key-based dedupe.
  - **Pollution Healing on Capture**: `captureSession` and `saveSession` deduplicate workspaces by key, immediately collapsing duplicate spaces down to single unique entries.
  - **Bounded Restoration**: Never creates more spaces than the saved session contains; individual `space.new` failures are logged and skipped rather than retried.
- **Resilient Windows Shutdown Lifecycle Hooks**: Flushes working state synchronously and asynchronously across multiple triggers:
  - Document `visibilitychange` (`visibilityState === "hidden"`)
  - Window `pagehide` and `beforeunload`
  - Host mod `close(cx)` hook
  - Application palette/menu commands (`app.quit`, `app-quit`, `window.close`, `quit`, `exit`)
- **Snapshot Archive**: Writes periodic snapshot dumps to `${appHome()}/session-snapshots/` and `%APPDATA%/herdr/session-snapshots/` for rollbacks and disaster recovery.
- **Command Palette & UI Controls**: Includes commands in the command palette for on-demand manual save (`session-restore.save`), manual restore (`session-restore.restore`), and an inspection dialog overlay.

## Reference Model (Schema Version 3)

Stored state conforms to Schema Version 3 with agent metadata:

```json
{
  "version": 3,
  "workspaces": [
    {
      "id": "w1",
      "custom_name": "bunny-chief-of-staff",
      "identity_cwd": "C:/Users/a5134005/hungquangnguyen/FSP/bunny-chief-of-staff",
      "machine": null,
      "tabs": [
        {
          "id": "tab-1",
          "custom_name": "PROMPT: Slim Bunny worker dispatch prompts",
          "layout": { "Pane": 1 },
          "panes": {
            "1": {
              "cwd": "C:/Users/a5134005/hungquangnguyen/FSP/bunny-chief-of-staff",
              "label": "PROMPT: Slim Bunny worker dispatch prompts",
              "argv": [
                "omp",
                "--restore",
                "C:/Users/a5134005/.omp/agent/sessions/-hungquangnguyen-FSP-bunny-chief-of-staff/2026-11-30T01-28-32-345Z_01a22a11-6359-77d0-a9d1-bb2c06d6e966.jsonl"
              ],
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
                "value": "C:/Users/a5134005/.omp/agent/sessions/-hungquangnguyen-FSP-bunny-chief-of-staff/2026-11-30T01-28-32-345Z_01a22a11-6359-77d0-a9d1-bb2c06d6e966.jsonl"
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

## Storage Strategy

1. **Primary Session File**: `${appHome()}/session.json` (atomic writes via `writeTextFile` with `readTextFile` concurrency conflict detection).
2. **Snapshot Archive**: `${appHome()}/session-snapshots/session-<timestamp>-0.json` and `%APPDATA%/herdr/session-snapshots/session-<timestamp>-0.json`.
3. **In-Browser Fallback**: `localStorage.getItem("herdr_session_backup")` protects against filesystem lockouts.
4. **Legacy Compatibility & Reconciliation**: Reads `%APPDATA%/herdr/session.json` on fresh installs if no desktop session file exists yet, and reconciles against the newest snapshot to heal sessions rewritten by host app shutdown.

## API Gap Analysis: Mod API vs. Legacy TUI

The mod leverages `herdr.d.ts` and `gpui-kit.d.ts` exclusively. The following boundaries and trade-offs exist between the mod API and native TUI process capabilities:

| Feature | Legacy TUI | herdr-app Mod API | Mod Implementation & Gap Behavior |
|---|---|---|---|
| **Workspace & Tab Creation** | Direct core store | `space.new`, `tab.new`, `space.rename`, `tab.rename` | Fully supported. Reconstructs all spaces and tabs with original folders and names. |
| **Initial Space Alignment** | Full replacement | Reuses or amends initial space | The default empty workspace created by `herdr-app` on launch is renamed and reused if untouched with idle shell; if an agent needs to be relaunched, a new space with `argv` is spawned and the dummy empty initial space is closed via `space.close`. If the user already interacted with the space, it is kept untouched. |
| **In-Place Shell Argv Injection** | Direct PTY process spawn | Terminal allocation | **Gap**: `herdr-app` does not expose an API to inject a new `argv` command into an already running shell process in an existing pane. Relaunching agents into the primary workspace requires spawning via `space.new { argv }` and retiring the initial empty placeholder space. |
| **Terminal Working Directory (`cwd`)** | Direct PTY spawn | `folder` prop in `space.new` / `tab.new` / `terminal.open` | Fully supported. New terminals start in the persisted `cwd`. |
| **Terminal Launch Command (`argv`) & Agent Relaunch** | Shell argv spawn | `argv` prop in `space.new` / `tab.new` / `terminal.open` | Fully supported. While `herdr-app 0.1.18` exposes no `agent_session` in its public API, `session-restore` discovers active sessions from disk (`~/.omp/agent/sessions/<slug>`), matching normalized `cwd` and cleaned titles, and synthesizes `["omp", "--restore", sessionPath]` to continue interrupted turns. For Antigravity (`agy`), plain `["agy"]` is launched. |
| **Running Process Memory / Heap State** | Process tree restart | Process execution | **Gap**: Active in-memory process heaps (e.g. paused Python REPL, uncommitted vim buffers) cannot be checkpointed via the mod API without OS-level CRIU. Agents persist state through their session JSONL files and resume cleanly via `--restore`. |
| **PTY History Scrollback** | Attached daemon buffer | GPUI Ghostty terminal engine | **Gap**: Scrollback output history cannot be injected into newly allocated PTY sessions. |
| **Arbitrary Complex Grid Layouts** | Layout node tree | `pane.split { direction }`, `terminal.open { place }` | **Gap**: Complex arbitrary split DAGs are restored via directional split sequences (`right` and `down`). |
| **Custom Mod Panes** | Native widget | `tab.new { mod }` | Mod instances are reopened; internal mod properties rely on the target mod's own `setShared` / `localStorage` persistence. |

## Mod File Layout

```
mods/session-restore/
├── mod.json        # Mod metadata, command palette bindings, overlay dialog spec
├── package.json    # ES module package descriptor for Node test runner
├── main.js         # SessionRestore View class, init, close, and render hooks
├── index.js        # Re-export entrypoint for modular consumption
├── model.js        # Schema Version 3 serializer, validator, agent detector, and snapshot reconciler
├── storage.js      # Resilient filesystem I/O, snapshot scanner, and fallback loaders
├── restore.js      # Command translation, agent relaunch synthesizer, and execution engine
└── README.md       # Architecture, usage, and API gap documentation
```

## API Verification & Host Contract

All commands called by `session-restore` have been verified directly against `~/.config/herdr-app/herdr.d.ts` and the live runtime command registry in `herdr-app 0.1.18` (`herdr-app commands`):

| Command Verb | Arguments Accepted | Usage in `session-restore` |
|---|---|---|
| `space.new` | `{ name?, folder?, tab?, argv?, task?, machine?, focus? }` | Spawns configured workspace with identity folder, initial tab name, agent relaunch `argv`, and `focus: false`. |
| `space.close` | `{ id?, confirmed? }` | Closes untouched dummy initial space via `{ id: dummyId, confirmed: true }`. |
| `space.rename` | `{ id?, name? }` | Renames reused initial space when pristine without agent requirements. |
| `space.select` | `{ index?, id? }` | Restores active workspace selection by ID or 0-based index. |
| `tab.new` | `{ name?, space?, folder?, argv?, task?, mod?, props?, focus? }` | Creates subsequent tabs (`tIdx >= 1`) in target workspace with `argv` and folder. |
| `tab.rename` | `{ id?, name? }` | Names initial tab in reused pristine space. |
| `tab.select` | `{ index?, id? }` | Restores active tab selection in active workspace. |
| `terminal.open` | `{ argv?, folder?, place?, name? }` | Creates split terminal panes (`place: "right"`) with agent `argv` and folder. |
| `pane.split` | `{ direction, pane?, argv?, mod?, props? }` | Fallback for split creation (`direction: "right"`, `argv`). |
| `notify` | `{ title, body?, level?, timeout?, icon?, action? }` | Dispatches toast notifications for restore success or warning states. |

---

## Deployment and Activation Guide

Following repository rules (`AGENTS.md`), this repository never modifies `~/.config/herdr-app` directly and never executes automated third-party installers. Deployment is an intentional decision made by the engineer.

### Live-App Activation State

- **Deployed Path**: `C:/Users/a5134005/.config/herdr-app/mods/session-restore` (`herdr-app check` passed)
- **Layout Block ID**: `session-restore` (pinned to `work.children` in `layouts/Customized.json` as a 0-px headless sink block, after `auto-tile`, `dpi-zoom`, and `customize-title`)
- **Command Palette Commands**:
  - `Session Restore: Restore Previous Session` (`session-restore.restore`)
  - `Session Restore: Save Current Session` (`session-restore.save`)
  - `Session Restore: Status & Controls` (`mod.open` with `{ "name": "session-restore" }`)

> [!WARNING]
> **Urgent Redeployment Notice**: Any previously deployed copy located in `~/.config/herdr-app/mods/session-restore` (or `C:/Users/a5134005/.config/herdr-app/mods/session-restore`) MUST be updated/re-copied immediately after this fix. Prior versions lacked the restore marker and live key deduplication, allowing layout reloads (such as the 2-minute Layout Guard rewrite) to repeatedly trigger `restoreSession()` and cause exponential workspace duplication runaway. The mod is NOT safe to run until this fix and the idempotency marker exist.

### 1. Manual Installation Recipe

#### Step 1.1: Deploy Mod Files
Copy the mod directory into the client mod directory:
- **Source**: `mods/session-restore`
- **Exact Destination Target**: `C:/Users/a5134005/.config/herdr-app/mods/session-restore`

```powershell
# Copy mod directory into config home
Copy-Item -Path ".\mods\session-restore" -Destination "C:\Users\a5134005\.config\herdr-app\mods\session-restore" -Recurse -Force
```

#### Step 1.2: Register Headless Block in `Customized.json`
`session-restore` declares `"place": "none"` in its `mod.json`. In `herdr-app`, mods declaring `"place": "none"` are only loaded and instantiated when an explicit block in the layout tree names them.

To run `session-restore` automatically in the background on startup (without taking visible UI space), add a 0-pixel headless block to the children of the `work` column in `C:/Users/a5134005/.config/herdr-app/layouts/Customized.json` (alongside companion background blocks like `dpi-zoom` and `auto-tile`):

```json
{
  "id": "session-restore",
  "type": "block",
  "content": {
    "mod": "session-restore"
  },
  "size": {
    "px": 0
  },
  "min": 0
}
```

> [!IMPORTANT]
> **Layout Guard Pinning**: The scheduled Task Scheduler task `Herdr Layout Guard` runs `scripts/layout-guard.mjs --fix --quiet` every 2 minutes with `--ref` targeting `layouts/Customized.json`. To prevent the layout guard from removing `session-restore` during its periodic audit, ensure the block is also committed to `layouts/Customized.json` when permanently enabling the mod across the setup.

#### Step 1.3: Optional Keybindings in `keys.json`
To bind quick keyboard shortcuts, edit `C:/Users/a5134005/.config/herdr-app/keys.json` under the `"global"` mapping:

```json
{
  "global": {
    "ctrl-shift-s": "session-restore.save",
    "ctrl-shift-r": "session-restore.restore"
  }
}
```

---

### 2. Verification Checklist

Confirm the host has successfully loaded and initialized `session-restore`:

1. **Command Palette Availability**:
   - Press `Ctrl+Shift+P` (or run `app.palette`).
   - Type `Session Restore`.
   - Verify the three registered palette actions appear:
     - `Session Restore: Restore Previous Session` (`session-restore.restore`)
     - `Session Restore: Save Current Session` (`session-restore.save`)
     - `Session Restore: Status & Controls` (`mod.open { "name": "session-restore" }`)
2. **Host Loading & Log Output**:
   - In the dev console / debug logs of `herdr-app`, verify that `session-restore` initialized without uncaught syntax or import errors.
   - When running manual save (`session-restore.save`), a toast notification should confirm:
     `Session Restore: Working state saved to session.json`.
3. **Control Overlay Dialog**:
   - Execute palette command `Session Restore: Status & Controls` (or `run("mod.open", { name: "session-restore" })`).
   - A dialog popup (640×480) will display the current session restore status, last save timestamp, workspace count, and manual save/restore buttons.

---

### 3. Shutdown + Power-On Acceptance Test

Execute this end-to-end acceptance test to verify full persistence and agent resumption across PC reboots:

#### Acceptance Test Steps:
1. **Prepare Bunny Chief and Worker Workspaces**:
   - Open Bunny Chief-of-Staff workspace (`bunny-chief-of-staff`) in folder `C:/Users/a5134005/hungquangnguyen/FSP/bunny-chief-of-staff`.
   - Launch OMP agent in chief tab. Verify prompt is active (e.g. `π > 󰍩 PROMPT: ...`) with session `.jsonl` written in `~/.omp/agent/sessions/`.
   - Open a worker workspace (e.g. `worker-session-restore`) with an active worker OMP session in its repository directory.
2. **Snapshot Persistence**:
   - Wait 30 seconds for the periodic timer (`cx.timer.every`) to capture the working state, or explicitly trigger `Session Restore: Save Current Session` from the palette.
   - Inspect `%APPDATA%/herdr/session.json` and `%APPDATA%/herdr/session-snapshots/` to confirm that:
     - Version is `3`.
     - Each workspace pane contains `agent: "omp"`, `agent_session: { source: "herdr:omp", agent: "omp", kind: "path", value: "<path>.jsonl" }`.
     - `argv` contains `["omp", "--restore", "<path>.jsonl"]`.
3. **Shutdown and Power-On Simulation**:
   - Close `herdr-app` or perform a full Windows PC restart / shutdown + power-on.
   - Notice that upon shutdown, the host client overwrites `%APPDATA%/herdr/session.json` with bare shell entries (`nu`).
4. **Relaunch Verification**:
   - Launch `herdr-app 0.1.18`.
   - `session-restore` initializes in the layout block, invokes `loadSession()`, and heals the stripped `session.json` from the latest snapshot in `session-snapshots/`.
   - `restoreSession()` runs automatically on startup.
5. **Concrete Expected End State**:
   - **Chief Workspace**: Restored with its custom name (`bunny-chief-of-staff`), identity folder (`C:/Users/a5134005/hungquangnguyen/FSP/bunny-chief-of-staff`), and the chief OMP agent is relaunched via `["omp", "--restore", sessionPath]`, resuming its task context.
   - **Worker Workspace**: Restored in its own workspace with working directory, tab name, and worker OMP agent resumed via `["omp", "--restore", workerSessionPath]`.
   - **No Dummy Shell Leaks**: The initial untouched idle shell space (`nu`) is retired via `space.close { id, confirmed: true }`.
   - **Non-Clobbering Protection**: If the user touched the initial shell before restore executed, that initial shell is preserved untouched and restored sessions open in adjacent spaces.

---

### 4. Coexistence with Layout Guard and Window Settings

`session-restore` is engineered to operate strictly within its domain:
- **No Layout Tree Conflicts**: `session-restore` only reads/writes `session.json` and `session-snapshots/`. It never calls `layout.set`, `layout.clone`, or any `layout.*` command.
- **Immunity from Layout Guard Reversion**: The `Herdr Layout Guard` task (`layout-guard.mjs`) checks only `Customized.json`. Because `session-restore` does not mutate layout trees, it does not trigger guard drift or repairs.
- **Window Geometry Isolation**: Native desktop window positioning, geometry, and maximized state are managed separately by `herdr-app` via `window.json` and `view.json`. `session-restore` never touches those files, allowing window placement and session restoration to coexist without interference.

---

## Validation

Verify mod syntax and host contract:

```powershell
herdr-app check mods\session-restore
```

Run unit tests and round-trip harness:

```powershell
node --test tests/session-restore.test.mjs
```
