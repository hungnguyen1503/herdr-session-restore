// Storage layer for session persistence and snapshots.

import { appHome, home, readTextFile, writeTextFile, exec, window, shared, setShared, checking, spaces, panes, terminals, agents } from "herdr";
import {
  isValidSession,
  isIdleShell,
  dedupeWorkspaces,
  reconcileSessionWithSnapshot,
  getRestoreMarker as modelGetRestoreMarker,
  setRestoreMarker as modelSetRestoreMarker,
  clearRestoreMarker as modelClearRestoreMarker,
  isRestoreNeeded as modelIsRestoreNeeded,
  recordRestoreState as modelRecordRestoreState,
  withTimeout,
} from "./model.js";

export {
  cleanTitle,
  getOmpSessionSlug,
  parseOmpSessionHeader,
  scoreOmpSessionMatch,
  discoverOmpSession,
  clearSessionDiscoveryCache,
  getWorkspaceKey,
  dedupeWorkspaces,
  reconcileSessionWithSnapshot,
  RESTORE_MARKER_SHARED_KEY,
  RESTORE_MARKER_FILENAME,
  RESTORE_STATE_SHARED_KEY,
  getRestoreMarkerPath,
} from "./model.js";

/**
 * model.js cannot import "herdr" (Node tests load it directly), so without
 * this injection the restore marker would never reach the shared store or the
 * app-home marker file in the live host — the exact cause of the marker being
 * absent across deploys. Callers' own options always win over the defaults.
 */
function hostMarkerDefaults() {
  const defaults = {};
  try {
    if (typeof appHome === "function") defaults.appHomeDir = appHome();
  } catch {}
  if (typeof shared === "function") defaults.shared = shared;
  if (typeof setShared === "function") defaults.setShared = setShared;
  if (typeof readTextFile === "function") defaults.readTextFile = readTextFile;
  if (typeof writeTextFile === "function") defaults.writeTextFile = writeTextFile;
  // Fix 2 support: isRestoreNeeded must see the live space count so a stale
  // marker cannot skip restoration into an empty host after a power cycle.
  if (typeof spaces === "function") {
    defaults.spaces = () => {
      try {
        return spaces();
      } catch {
        return null;
      }
    };
  }
  // Fix 3 support: a power cycle keeps every space while killing the agents
  // inside them, so the marker check also needs the live pane view.
  const safeList = (fn) => () => {
    try {
      return typeof fn === "function" ? fn() : [];
    } catch {
      return [];
    }
  };
  defaults.panes = safeList(panes);
  defaults.terminals = safeList(terminals);
  defaults.agents = safeList(agents);
  return defaults;
}

export async function getRestoreMarker(options = {}) {
  return modelGetRestoreMarker({ ...hostMarkerDefaults(), ...options });
}

export async function setRestoreMarker(sessionTimestamp, options = {}) {
  return modelSetRestoreMarker(sessionTimestamp, { ...hostMarkerDefaults(), ...options });
}

export async function clearRestoreMarker(options = {}) {
  return modelClearRestoreMarker({ ...hostMarkerDefaults(), ...options });
}

export async function isRestoreNeeded(session, options = {}) {
  return modelIsRestoreNeeded(session, { ...hostMarkerDefaults(), ...options });
}

export async function recordRestoreState(state, options = {}) {
  return modelRecordRestoreState(state, { ...hostMarkerDefaults(), ...options });
}

const LOCAL_STORAGE_KEY = "herdr_session_backup";
// Every host call in the startup load is bounded: a call that never settles
// degrades to the next fallback (or, for the primary file, a retry) instead of
// leaving saves held with no way to tell which call is stuck.
const FILE_STEP_TIMEOUT_MS = 10000;
const LIST_EXEC_TIMEOUT_MS = 8000;
const SNAPSHOT_CANDIDATE_LIMIT = 20;
// Snapshots kept per folder (about eight hours at one every 2.5 minutes).
const SNAPSHOT_KEEP = 200;
// A prune runs on the first snapshot of a run and every this many after it.
const SNAPSHOT_PRUNE_EVERY = 40;

/**
 * Normalizes Windows file paths with forward slashes for portability.
 * @param {string} p
 * @returns {string}
 */
export function normalizePath(p) {
  if (!p) return "";
  return p.replace(/\\/g, "/");
}

export function psQuote(s) {
  return "'" + String(s).replace(/'/g, "''") + "'";
}

export function getSessionPath() {
  try {
    return `${normalizePath(appHome())}/session.json`;
  } catch {
    return "./session.json";
  }
}

export function getSnapshotsDir() {
  try {
    return `${normalizePath(appHome())}/session-snapshots`;
  } catch {
    return "./session-snapshots";
  }
}

export function getLegacyRoamingPath() {
  try {
    return `${normalizePath(home())}/AppData/Roaming/herdr/session.json`;
  } catch {
    return null;
  }
}

export function getLegacySnapshotsDir() {
  try {
    return `${normalizePath(home())}/AppData/Roaming/herdr/session-snapshots`;
  } catch {
    return null;
  }
}



/**
 * Lists session snapshot files in a directory ordered newest first.
 *
 * @param {string} dir
 * @returns {Promise<string[]>}
 */
export async function listSnapshots(dir) {
  if (!dir) return [];

  // In Node test environment, try dynamic fs
  if (typeof process !== "undefined" && process?.versions?.node) {
    try {
      const fs = await import("fs/promises");
      const files = await fs.readdir(dir);
      return files
        .filter(f => f.startsWith("session-") && f.endsWith(".json"))
        .sort((a, b) => b.localeCompare(a))
        .map(f => `${normalizePath(dir)}/${f}`);
    } catch {
      // Fall through to exec
    }
  }

  // Runtime environment via herdr exec
  try {
    if (typeof exec === "function") {
      const isWin =
        typeof window === "function"
          ? window()?.platform === "windows"
          : (typeof process !== "undefined" && process?.platform === "win32");

      if (isWin) {
        const quoted = psQuote(dir);
        const res = await exec(
          "powershell.exe",
          [
            "-NoProfile",
            "-NoLogo",
            "-Command",
            `& { [Console]::OutputEncoding=[Text.Encoding]::UTF8; $files = Get-ChildItem -LiteralPath $args[0] -Filter 'session-*.json' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -First ${SNAPSHOT_CANDIDATE_LIMIT}; foreach ($f in $files) { [Console]::Out.Write($f.FullName + [char]10) } } ${quoted}`,
          ],
          { timeout: LIST_EXEC_TIMEOUT_MS },
        );
        if (res?.stdout) {
          return res.stdout
            .split("\n")
            .map(l => l.trim())
            .filter(Boolean)
            .map(normalizePath);
        }
      } else {
        const res = await exec(
          "sh",
          ["-c", 'find "$1" -maxdepth 1 -name "session-*.json" | sort -r', "sh", dir],
          { timeout: LIST_EXEC_TIMEOUT_MS },
        );
        if (res?.stdout) {
          return res.stdout
            .split("\n")
            .map(l => l.trim())
            .filter(Boolean)
            .map(normalizePath);
        }
      }
    }
  } catch {
    // Listing errors are non-fatal
  }

  return [];
}
/**
 * Deletes all but the newest `keep` snapshot files of a directory. Snapshots
 * only repair the newest save, so older ones are dead weight that also slows
 * the startup directory scan.
 *
 * @param {string} dir
 * @param {number} [keep]
 * @returns {Promise<void>}
 */
export async function pruneSnapshots(dir, keep = SNAPSHOT_KEEP) {
  if (!dir || typeof exec !== "function") return;
  const isWin =
    typeof window === "function"
      ? window()?.platform === "windows"
      : (typeof process !== "undefined" && process?.platform === "win32");
  if (isWin) {
    await exec(
      "powershell.exe",
      [
        "-NoProfile",
        "-NoLogo",
        "-Command",
        `& { Get-ChildItem -LiteralPath $args[0] -Filter 'session-*.json' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending | Select-Object -Skip ${Number(keep)} | Remove-Item -Force -ErrorAction SilentlyContinue } ${psQuote(dir)}`,
      ],
      { timeout: LIST_EXEC_TIMEOUT_MS },
    );
  } else {
    await exec(
      "sh",
      ["-c", 'ls -1t "$1"/session-*.json 2>/dev/null | tail -n +"$2" | xargs -r rm -f', "sh", dir, String(Number(keep) + 1)],
      { timeout: LIST_EXEC_TIMEOUT_MS },
    );
  }
}

let snapshotWrites = 0;



/**
 * Loads the newest valid snapshot from desktop and legacy snapshot folders.
 *
 * @returns {Promise<object|null>}
 */
export async function loadLatestSnapshot(onStep = () => {}, stepMs = FILE_STEP_TIMEOUT_MS) {
  // One budget for the whole scan: it only repairs the primary session, so it
  // must finish (or give up) well inside the caller's own deadline.
  const deadline = Date.now() + stepMs;
  const remaining = () => Math.max(1, deadline - Date.now());
  const stalled = (err) => /timed out after/.test(String(err?.message || err));
  const dirs = [getSnapshotsDir(), getLegacySnapshotsDir()].filter(Boolean);

  // Both folders receive every snapshot, so the legacy one is only worth a
  // second host process when the primary one has nothing.
  let candidateFiles = [];
  for (const dir of dirs) {
    onStep(`list:${dir}`);
    try {
      candidateFiles = await withTimeout(listSnapshots(dir), remaining(), `list ${dir}`);
    } catch (err) {
      onStep(`list-failed:${dir}: ${err?.message || err}`);
      candidateFiles = [];
    }
    if (candidateFiles.length > 0) break;
    if (Date.now() >= deadline) return null;
  }

  // Sort files descending by name/timestamp
  candidateFiles.sort((a, b) => {
    const nameA = a.split("/").pop() || "";
    const nameB = b.split("/").pop() || "";
    return nameB.localeCompare(nameA);
  });

  for (const filePath of candidateFiles.slice(0, SNAPSHOT_CANDIDATE_LIMIT)) {
    if (Date.now() >= deadline) return null;
    try {
      let raw = null;
      onStep(`read:${filePath}`);
      if (typeof readTextFile === "function") {
        raw = await withTimeout(readTextFile(filePath), remaining(), `read ${filePath}`);
      } else if (typeof process !== "undefined" && process?.versions?.node) {
        const fs = await import("fs/promises");
        raw = await fs.readFile(filePath, "utf-8");
      }
      if (raw) {
        const parsed = JSON.parse(raw);
        if (isValidSession(parsed)) {
          if (Array.isArray(parsed.workspaces)) {
            parsed.workspaces = dedupeWorkspaces(parsed.workspaces);
          }
          return parsed;
        }
      }
    } catch (err) {
      // A stalled host read will stall the next one too: stop, do not queue more.
      if (stalled(err)) {
        onStep(`read-failed:${filePath}: ${err?.message || err}`);
        return null;
      }
      // Otherwise try the next snapshot
    }
  }

  return null;
}

/**
 * Loads session state with fallback and reconciliation strategy.
 * 1. Primary appHome/session.json
 * 2. LocalStorage backup
 * 3. Legacy Roaming path
 * 4. Reconcile against newest snapshot to recover lost agent sessions
 *
 * @returns {Promise<object|null>}
 */
export async function loadSession(options = {}) {
  const emit = typeof options.onStep === "function" ? options.onStep : () => {};
  // Remembered so a failed step can say which inner call it was waiting on.
  let lastStep = "";
  const onStep = (step) => {
    lastStep = String(step);
    emit(step);
  };
  const stepMs = options.stepTimeoutMs ?? FILE_STEP_TIMEOUT_MS;
  const primaryPath = getSessionPath();
  let baseSession = null;

  // Names the host call in flight, so a stalled boot shows which one hung.
  const timed = async (name, ms, fn) => {
    const started = Date.now();
    onStep(`start:${name}`);
    try {
      const result = await withTimeout(Promise.resolve().then(fn), ms, name);
      onStep(`done:${name} ${Date.now() - started}ms`);
      return result;
    } catch (err) {
      onStep(`failed:${name} ${Date.now() - started}ms: ${err?.message || err} (last step: ${lastStep})`);
      throw err;
    }
  };
  const stalled = (err) => /timed out after/.test(String(err?.message || err));

  let primaryStall = null;
  try {
    const raw = await timed("read session.json", stepMs, () => readTextFile(primaryPath));
    if (raw) {
      const parsed = JSON.parse(raw);
      if (isValidSession(parsed)) baseSession = parsed;
    }
  } catch (err) {
    // A stalled primary is not "no session": older copies (legacy file,
    // snapshots) would restore stale state and then overwrite the good file.
    // The localStorage mirror is written before the file on every save, so it
    // is as fresh as the file and is the only fallback allowed here.
    if (stalled(err)) primaryStall = err;
  }

  // Fallback 1: LocalStorage
  if (!baseSession) {
    try {
      if (typeof localStorage !== "undefined") {
        const stored = localStorage.getItem(LOCAL_STORAGE_KEY);
        if (stored) {
          const parsed = JSON.parse(stored);
          if (isValidSession(parsed)) baseSession = parsed;
        }
      }
    } catch {
      // Continue to legacy
    }
  }
  // Nothing fresher than the stalled file is available: retry the load.
  if (!baseSession && primaryStall) throw primaryStall;

  // Fallback 2: Legacy TUI session
  if (!baseSession) {
    const legacyPath = getLegacyRoamingPath();
    if (legacyPath) {
      try {
        const rawLegacy = await timed("read legacy session.json", stepMs, () => readTextFile(legacyPath));
        if (rawLegacy) {
          const parsed = JSON.parse(rawLegacy);
          if (isValidSession(parsed)) baseSession = parsed;
        }
      } catch {
        // No legacy session available
      }
    }
  }

  // Snapshots only repair lost agent sessions and labels. A stalled scan must
  // not hold the restore: continue with the primary session alone.
  let latestSnapshot = null;
  try {
    latestSnapshot = await timed("scan snapshots", stepMs * 2, () => loadLatestSnapshot(onStep, stepMs));
  } catch {
    latestSnapshot = null;
  }

  let sessionResult = null;
  if (baseSession && latestSnapshot) {
    sessionResult = reconcileSessionWithSnapshot(baseSession, latestSnapshot);
  } else if (baseSession) {
    sessionResult = baseSession;
  } else if (latestSnapshot) {
    sessionResult = latestSnapshot;
  }

  if (sessionResult && Array.isArray(sessionResult.workspaces)) {
    sessionResult.workspaces = dedupeWorkspaces(sessionResult.workspaces);
  }

  return sessionResult;
}

/**
 * Saves current session state atomically to primary path, legacy roaming, and snapshots.
 *
 * @param {object} sessionData
 * @param {boolean} writeSnapshot
 * @returns {Promise<boolean>}
 */
export async function saveSession(sessionData, writeSnapshot = false) {
  if (!sessionData) return false;
  if (Array.isArray(sessionData.workspaces)) {
    sessionData.workspaces = dedupeWorkspaces(sessionData.workspaces);
  }
  const text = JSON.stringify(sessionData, null, 2);
  const primaryPath = getSessionPath();
  const legacyPath = getLegacyRoamingPath();

  // LocalStorage update
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(LOCAL_STORAGE_KEY, text);
    }
  } catch {
    // Ignore storage quota or disabled localStorage
  }

  // Write to primary session.json atomically
  try {
    let currentRaw = null;
    try {
      currentRaw = await readTextFile(primaryPath);
    } catch {
      currentRaw = null;
    }

    try {
      await writeTextFile(primaryPath, text, currentRaw);
    } catch {
      const freshRaw = await readTextFile(primaryPath).catch(() => null);
      await writeTextFile(primaryPath, text, freshRaw);
    }
  } catch (err) {
    console.warn("session-restore: failed writing primary session.json", err);
  }

  // Also sync to legacy roaming path if available
  if (legacyPath) {
    try {
      let legacyRaw = null;
      try {
        legacyRaw = await readTextFile(legacyPath);
      } catch {
        legacyRaw = null;
      }
      try {
        await writeTextFile(legacyPath, text, legacyRaw);
      } catch {
        const freshLegacyRaw = await readTextFile(legacyPath).catch(() => null);
        await writeTextFile(legacyPath, text, freshLegacyRaw);
      }
    } catch {
      // Legacy write failures are non-fatal
    }
  }

  // Snapshot dump
  if (writeSnapshot) {
    const timestamp = Date.now();
    const snapshotName = `session-${timestamp}-0.json`;

    const snapshotTargets = [
      `${getSnapshotsDir()}/${snapshotName}`,
      getLegacySnapshotsDir() ? `${getLegacySnapshotsDir()}/${snapshotName}` : null,
    ].filter(Boolean);

    for (const target of snapshotTargets) {
      try {
        await writeTextFile(target, text, null).catch(async () => {
          const existing = await readTextFile(target).catch(() => null);
          await writeTextFile(target, text, existing);
        });
      } catch {
        // Snapshot target failures are non-fatal
      }
    }
  }

  if (writeSnapshot && snapshotWrites++ % SNAPSHOT_PRUNE_EVERY === 0) {
    for (const dir of [getSnapshotsDir(), getLegacySnapshotsDir()].filter(Boolean)) {
      try {
        await withTimeout(pruneSnapshots(dir), LIST_EXEC_TIMEOUT_MS + 2000, `prune ${dir}`);
      } catch {
        // Pruning is housekeeping; the next run retries it.
      }
    }
  }

  return true;
}
