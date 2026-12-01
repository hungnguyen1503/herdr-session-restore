// Storage layer for session persistence and snapshots.

import { appHome, home, readTextFile, writeTextFile, exec, window, shared, setShared, checking, spaces, panes, terminals, agents } from "herdr";
import {
  isValidSession,
  isIdleShell,
  dedupeWorkspaces,
  getRestoreMarker as modelGetRestoreMarker,
  setRestoreMarker as modelSetRestoreMarker,
  clearRestoreMarker as modelClearRestoreMarker,
  isRestoreNeeded as modelIsRestoreNeeded,
  recordRestoreState as modelRecordRestoreState,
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
            `& { [Console]::OutputEncoding=[Text.Encoding]::UTF8; $files = Get-ChildItem -LiteralPath $args[0] -Filter 'session-*.json' -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending; foreach ($f in $files) { [Console]::Out.Write($f.FullName + [char]10) } } ${quoted}`,
          ],
          {},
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
          {},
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
 * Reconcile a session object with the latest snapshot, restoring missing agent sessions
 * or labels overwritten by app shutdown.
 *
 * @param {object} session
 * @param {object} snapshot
 * @returns {object} Reconciled session
 */
export function reconcileSessionWithSnapshot(session, snapshot) {
  if (!session || !Array.isArray(session.workspaces) || session.workspaces.length === 0) {
    return snapshot;
  }
  if (!snapshot || !Array.isArray(snapshot.workspaces) || snapshot.workspaces.length === 0) {
    return session;
  }

  const result = JSON.parse(JSON.stringify(session));

  for (let wIdx = 0; wIdx < result.workspaces.length; wIdx++) {
    const ws = result.workspaces[wIdx];
    const snapWs =
      snapshot.workspaces.find(s => s.id === ws.id) ||
      snapshot.workspaces.find(
        s =>
          s.identity_cwd &&
          ws.identity_cwd &&
          normalizePath(s.identity_cwd) === normalizePath(ws.identity_cwd),
      ) ||
      snapshot.workspaces[wIdx];

    if (!snapWs) continue;

    if (!ws.custom_name && snapWs.custom_name) {
      ws.custom_name = snapWs.custom_name;
    }

    const tabs = Array.isArray(ws.tabs) ? ws.tabs : [];
    const snapTabs = Array.isArray(snapWs.tabs) ? snapWs.tabs : [];

    for (let tIdx = 0; tIdx < tabs.length; tIdx++) {
      const tab = tabs[tIdx];
      const snapTab = snapTabs.find(t => t.id === tab.id) || snapTabs[tIdx];

      if (!snapTab) continue;

      if (
        (!tab.custom_name || isIdleShell(tab.custom_name) || tab.custom_name.endsWith(" · nu")) &&
        snapTab.custom_name &&
        !isIdleShell(snapTab.custom_name) &&
        !snapTab.custom_name.endsWith(" · nu")
      ) {
        tab.custom_name = snapTab.custom_name;
      }

      const panesObj = tab.panes || {};
      const snapPanesObj = snapTab.panes || {};

      for (const pKey of Object.keys(panesObj)) {
        const p = panesObj[pKey];
        const snapP = snapPanesObj[pKey];
        if (!snapP) continue;

        if (!p.agent_session && snapP.agent_session) {
          p.agent_session = snapP.agent_session;
        }

        if (!p.agent && (snapP.agent || snapP.agent_session?.agent)) {
          p.agent = snapP.agent || snapP.agent_session?.agent;
        }

        if (
          (!p.label || isIdleShell(p.label) || p.label === "terminal") &&
          snapP.label &&
          !isIdleShell(snapP.label) &&
          snapP.label !== "terminal"
        ) {
          p.label = snapP.label;
        }

        const isShellArgv =
          !Array.isArray(p.argv) ||
          p.argv.length === 0 ||
          (p.argv.length === 1 && isIdleShell(p.argv[0]));

        if (isShellArgv) {
          if (Array.isArray(snapP.argv) && snapP.argv.length > 0) {
            p.argv = snapP.argv;
          } else if (p.agent_session?.agent === "omp" && p.agent_session?.value) {
            p.argv = ["omp", "--restore", p.agent_session.value];
          } else if (p.agent_session?.agent === "antigravity" || p.agent === "antigravity") {
            p.argv = ["agy"];
          } else if (p.agent === "omp") {
            p.argv = ["omp"];
          }
        }
      }
    }
  }

  return result;
}

/**
 * Loads the newest valid snapshot from desktop and legacy snapshot folders.
 *
 * @returns {Promise<object|null>}
 */
export async function loadLatestSnapshot() {
  const dirs = [getSnapshotsDir(), getLegacySnapshotsDir()].filter(Boolean);
  const candidateFiles = [];

  for (const dir of dirs) {
    const list = await listSnapshots(dir);
    candidateFiles.push(...list);
  }

  // Sort files descending by name/timestamp
  candidateFiles.sort((a, b) => {
    const nameA = a.split("/").pop() || "";
    const nameB = b.split("/").pop() || "";
    return nameB.localeCompare(nameA);
  });

  for (const filePath of candidateFiles) {
    try {
      let raw = null;
      if (typeof readTextFile === "function") {
        raw = await readTextFile(filePath);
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
    } catch {
      // Try next snapshot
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
export async function loadSession() {
  const primaryPath = getSessionPath();
  let baseSession = null;

  try {
    const raw = await readTextFile(primaryPath);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (isValidSession(parsed)) baseSession = parsed;
    }
  } catch {
    // Continue to fallbacks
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

  // Fallback 2: Legacy TUI session
  if (!baseSession) {
    const legacyPath = getLegacyRoamingPath();
    if (legacyPath) {
      try {
        const rawLegacy = await readTextFile(legacyPath);
        if (rawLegacy) {
          const parsed = JSON.parse(rawLegacy);
          if (isValidSession(parsed)) baseSession = parsed;
        }
      } catch {
        // No legacy session available
      }
    }
  }

  // Scan snapshots for reconciliation or fallback
  const latestSnapshot = await loadLatestSnapshot();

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

  return true;
}
