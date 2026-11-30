// Restoration engine: translates Schema Version 3 session structures into herdr-app commands.

import { run, spaces, panes, terminals, focused, notify } from "herdr";
import { isIdleShell } from "./model.js";

/**
 * Check if the initial workspace or terminal has been touched by the user.
 *
 * @param {any[]} initialSpaces
 * @param {any[]} initialPanes
 * @param {any[]} initialTerminals
 * @param {any} initialFocused
 * @returns {boolean}
 */
export function isPaneTouchedByUser(
  initialSpaces = [],
  initialPanes = [],
  initialTerminals = [],
  initialFocused = null,
) {
  if (!Array.isArray(initialSpaces) || initialSpaces.length > 1) return true;
  if (initialSpaces.length === 1 && (initialSpaces[0]?.tabs?.length || 0) > 1) return true;
  if (Array.isArray(initialPanes) && initialPanes.length > 1) return true;

  if (Array.isArray(initialTerminals)) {
    for (const t of initialTerminals) {
      if (!t) continue;
      if (typeof t.turn === "number" && t.turn > 0) return true;
      if (t.foreground?.name && !isIdleShell(t.foreground.name)) return true;
      if (t.scroll?.total && t.scroll.total > 0) return true;
      if (t.status?.state === "working") return true;
    }
  }

  return false;
}

/**
 * Resolve the command arguments required to restore or relaunch an agent or process.
 *
 * @param {any} pane
 * @returns {string[]|undefined}
 */
export function resolvePaneArgv(pane) {
  if (!pane) return undefined;

  const agentSession = pane.agent_session;
  if (agentSession) {
    if (agentSession.agent === "omp" || agentSession.source === "herdr:omp") {
      if (agentSession.kind === "path" && agentSession.value) {
        return ["omp", "--resume", agentSession.value];
      }
      return ["omp"];
    }
  }

  if (pane.agent === "omp" || pane.app === "omp") {
    if (Array.isArray(pane.argv) && pane.argv.includes("--resume")) {
      return pane.argv;
    }
    return ["omp"];
  }

  if (Array.isArray(pane.argv) && pane.argv.length > 0) {
    if (pane.argv.length === 1 && isIdleShell(pane.argv[0])) {
      return undefined;
    }
    return pane.argv;
  }

  return undefined;
}

/**
 * Replays a saved session into herdr-app using supported commands.
 *
 * @param {object} session Schema Version 3 session object
 * @returns {Promise<{ success: boolean; spacesRestored: number; tabsRestored: number }>}
 */
export async function restoreSession(session) {
  if (!session || !Array.isArray(session.workspaces) || session.workspaces.length === 0) {
    return { success: false, spacesRestored: 0, tabsRestored: 0 };
  }

  let spacesRestored = 0;
  let tabsRestored = 0;

  try {
    const currentSpaces = typeof spaces === "function" ? spaces() : [];
    const currentPanes = typeof panes === "function" ? panes() : [];
    const currentTerminals = typeof terminals === "function" ? terminals() : [];
    const currentFocus = typeof focused === "function" ? focused() : null;

    const userTouched = isPaneTouchedByUser(
      currentSpaces,
      currentPanes,
      currentTerminals,
      currentFocus,
    );

    let canReuseFirst =
      !userTouched &&
      Array.isArray(currentSpaces) &&
      currentSpaces.length === 1 &&
      (currentSpaces[0].tabs?.length || 0) <= 1;

    let dummySpaceToClose = null;
    const knownSpaceIds = new Set((currentSpaces || []).map((s) => s.id));
    const restoredSpaceIds = [];

    for (let wIdx = 0; wIdx < session.workspaces.length; wIdx++) {
      const ws = session.workspaces[wIdx];
      let spaceTargetId = null;

      const tabs = Array.isArray(ws.tabs) ? ws.tabs : [];
      const firstTab = tabs[0];
      const firstTabPanes = firstTab?.panes || {};
      const firstTabPaneKeys = Object.keys(firstTabPanes);
      const primaryPane = firstTabPaneKeys.length > 0 ? firstTabPanes[firstTabPaneKeys[0]] : null;
      const primaryArgv = resolvePaneArgv(primaryPane);
      const firstFolder = primaryPane?.cwd || ws.identity_cwd || undefined;
      const firstTabTitle =
        firstTab?.custom_name ||
        (primaryPane?.label && !isIdleShell(primaryPane.label) && primaryPane.label !== "terminal"
          ? primaryPane.label
          : undefined);

      if (wIdx === 0 && canReuseFirst && (!primaryArgv || primaryArgv.length === 0)) {
        // Pristine initial space with idle default shell can be reused directly
        spaceTargetId = currentSpaces[0].id;
        restoredSpaceIds.push(spaceTargetId);
        if (ws.custom_name) {
          run("space.rename", { id: spaceTargetId, name: ws.custom_name });
        }
        if (firstTabTitle) {
          run("tab.rename", {
            id: currentSpaces[0]?.tabs?.[0]?.id || undefined,
            name: firstTabTitle,
          });
        }
        spacesRestored++;
        tabsRestored++;

        // Restore any extra split panes in tab 0
        for (let pIdx = 1; pIdx < firstTabPaneKeys.length; pIdx++) {
          const extraPane = firstTabPanes[firstTabPaneKeys[pIdx]];
          const extraFolder = extraPane?.cwd || firstFolder;
          const extraArgv = resolvePaneArgv(extraPane);
          try {
            run("terminal.open", {
              folder: extraFolder,
              argv: extraArgv,
              place: "right",
              name: extraPane?.label || undefined,
            });
          } catch {
            run("pane.split", { direction: "right", argv: extraArgv });
          }
        }
      } else {
        // When launching an agent (e.g. omp --resume) or restoring subsequent workspaces,
        // spawn configured workspace with initial tab, folder, and argv.
        run("space.new", {
          name: ws.custom_name || undefined,
          folder: firstFolder,
          tab: firstTabTitle || undefined,
          argv: primaryArgv || undefined,
          machine: ws.machine || undefined,
          focus: false,
        });
        spacesRestored++;
        tabsRestored++;

        const updatedSpaces = typeof spaces === "function" ? spaces() : [];
        const newlyCreatedSpace =
          (updatedSpaces || []).find((s) => !knownSpaceIds.has(s.id)) ||
          updatedSpaces[updatedSpaces.length - 1];

        if (newlyCreatedSpace) {
          spaceTargetId = newlyCreatedSpace.id;
          knownSpaceIds.add(newlyCreatedSpace.id);
          restoredSpaceIds.push(newlyCreatedSpace.id);
        }

        // If replacing initial pristine space because it needed an agent command, mark dummy space for closing
        if (wIdx === 0 && canReuseFirst) {
          dummySpaceToClose = currentSpaces[0].id;
          canReuseFirst = false;
        }

        // Restore any extra split panes in tab 0
        for (let pIdx = 1; pIdx < firstTabPaneKeys.length; pIdx++) {
          const extraPane = firstTabPanes[firstTabPaneKeys[pIdx]];
          const extraFolder = extraPane?.cwd || firstFolder;
          const extraArgv = resolvePaneArgv(extraPane);
          try {
            run("terminal.open", {
              folder: extraFolder,
              argv: extraArgv,
              place: "right",
              name: extraPane?.label || undefined,
            });
          } catch {
            run("pane.split", { direction: "right", argv: extraArgv });
          }
        }
      }

      // Recreate subsequent tabs for this workspace (tabs 1..N)
      for (let tIdx = 1; tIdx < tabs.length; tIdx++) {
        const tab = tabs[tIdx];
        const panesObj = tab.panes || {};
        const paneKeys = Object.keys(panesObj);
        const pane0 = paneKeys.length > 0 ? panesObj[paneKeys[0]] : null;

        const folder = pane0?.cwd || ws.identity_cwd || undefined;
        const argv = resolvePaneArgv(pane0);
        const tabTitle =
          tab.custom_name ||
          (pane0?.label && !isIdleShell(pane0.label) && pane0.label !== "terminal"
            ? pane0.label
            : undefined);

        run("tab.new", {
          space: spaceTargetId || undefined,
          name: tabTitle,
          folder,
          argv,
          focus: false,
        });
        tabsRestored++;

        // Restore split panes if multiple panes existed in tab
        for (let pIdx = 1; pIdx < paneKeys.length; pIdx++) {
          const extraPane = panesObj[paneKeys[pIdx]];
          const extraFolder = extraPane?.cwd || folder;
          const extraArgv = resolvePaneArgv(extraPane);

          try {
            run("terminal.open", {
              folder: extraFolder,
              argv: extraArgv,
              place: "right",
              name: extraPane?.label || undefined,
            });
          } catch {
            run("pane.split", { direction: "right", argv: extraArgv });
          }
        }
      }

      if (dummySpaceToClose) {
        try {
          run("space.close", { id: dummySpaceToClose, confirmed: true });
          knownSpaceIds.delete(dummySpaceToClose);
        } catch (err) {
          console.warn("session-restore: failed to close initial dummy space", err);
        }
        dummySpaceToClose = null;
      }
    }

    // Restore active space and tab selection
    const targetSpaceIdx = Math.min(Math.max(0, session.active || 0), session.workspaces.length - 1);
    const targetSpaceId = restoredSpaceIds[targetSpaceIdx];
    if (targetSpaceId) {
      run("space.select", { id: targetSpaceId });
    } else {
      run("space.select", { index: targetSpaceIdx });
    }

    const activeWs = session.workspaces[targetSpaceIdx];
    if (activeWs && Array.isArray(activeWs.tabs) && activeWs.tabs.length > 0) {
      const targetTabIdx = Math.min(Math.max(0, activeWs.active_tab || 0), activeWs.tabs.length - 1);
      run("tab.select", { index: targetTabIdx });
    }

    notify({
      title: "Session Restore",
      body: `Restored ${session.workspaces.length} workspace(s) and ${tabsRestored} tab(s) from previous session.`,
      level: "info",
    });

    return { success: true, spacesRestored: session.workspaces.length, tabsRestored };
  } catch (error) {
    console.error("session-restore: error during restoration", error);
    notify({
      title: "Session Restore Error",
      body: String(error?.message || error),
      level: "error",
    });
    return { success: false, spacesRestored, tabsRestored };
  }
}
