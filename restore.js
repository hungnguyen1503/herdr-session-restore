// Restoration engine: translates Schema Version 3 session structures into herdr-app commands.

import { run, spaces, panes, terminals, agents, focused, notify } from "herdr";
import {
  isIdleShell,
  getWorkspaceKey,
  dedupeWorkspaces,
  isPaneTouchedByUser,
  resolvePaneArgv,
  applySessionRestore,
} from "./model.js";
import { isRestoreNeeded, setRestoreMarker, getRestoreMarker } from "./storage.js";

export { isPaneTouchedByUser, resolvePaneArgv } from "./model.js";
export { isRestoreNeeded, setRestoreMarker, getRestoreMarker } from "./storage.js";

/**
 * Replays a saved session into herdr-app using supported commands.
 *
 * @param {object} session Schema Version 3 session object
 * @param {object} [options] Restore options (e.g. { force: boolean })
 * @returns {Promise<{ success: boolean; spacesRestored: number; tabsRestored: number; skipped?: boolean }>}
 */
export async function restoreSession(session, options = {}) {
  const hostContext = {
    run: typeof run === "function" ? run : () => {},
    spaces: typeof spaces === "function" ? spaces : () => [],
    panes: typeof panes === "function" ? panes : () => [],
    terminals: typeof terminals === "function" ? terminals : () => [],
    agents: typeof agents === "function" ? agents : () => [],
    focused: typeof focused === "function" ? focused : () => null,
    notify: typeof notify === "function" ? notify : () => {},
  };

  return applySessionRestore(session, { ...hostContext, ...options });
}

export default restoreSession;
