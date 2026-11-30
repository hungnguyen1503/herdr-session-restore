// Session state data model adhering to schema version 3 reference.

/**
 * Shell executables considered bare/idle shells.
 */
const IDLE_SHELLS = new Set([
  "nu",
  "nu.exe",
  "cmd",
  "cmd.exe",
  "powershell",
  "powershell.exe",
  "pwsh",
  "pwsh.exe",
  "bash",
  "bash.exe",
  "zsh",
  "sh",
]);

/**
 * Normalizes Windows file paths with forward slashes for portability.
 *
 * @param {string} p
 * @returns {string}
 */
export function normalizePath(p) {
  if (!p || typeof p !== "string") return "";
  return p.replace(/\\/g, "/");
}

export function psQuote(s) {
  return "'" + String(s).replace(/'/g, "''") + "'";
}

/**
 * Checks if a program or label is a bare idle shell.
 *
 * @param {string} name
 * @returns {boolean}
 */
export function isIdleShell(name) {
  if (!name || typeof name !== "string") return false;
  const base = name.trim().split(/[\/\\]/).pop().toLowerCase();
  return IDLE_SHELLS.has(base);
}

/**
 * Detect agent type (e.g. "omp") from pane, terminal, and agent records.
 *
 * @param {any} pane
 * @param {any} terminal
 * @param {any} agentEntry
 * @returns {string|null}
 */
export function detectAgent(pane, terminal, agentEntry) {
  if (pane?.agent) return pane.agent;
  if (pane?.agent_session?.agent) return pane.agent_session.agent;
  if (terminal?.agent_session?.agent) return terminal.agent_session.agent;
  if (agentEntry?.agent_session?.agent) return agentEntry.agent_session.agent;

  if (terminal?.agent && terminal.agent !== "bash") return terminal.agent;

  const appCandidate =
    terminal?.status?.app ||
    terminal?.report?.app ||
    pane?.app ||
    agentEntry?.status?.app;
  if (appCandidate && appCandidate !== "shell") return appCandidate;

  const fgName = terminal?.foreground?.name || "";
  if (/omp(\.exe)?$/i.test(fgName)) return "omp";

  const progName =
    pane?.program?.name ||
    terminal?.program?.name ||
    agentEntry?.program?.key;
  if (progName && /omp/i.test(progName)) return "omp";

  return null;
}

/**
 * Extract or reconstruct the agent_session object.
 *
 * @param {any} pane
 * @param {any} terminal
 * @param {any} agentEntry
 * @param {string|null} agentKind
 * @returns {object|null}
 */
export function resolveAgentSession(pane, terminal, agentEntry, agentKind) {
  if (pane?.agent_session && typeof pane.agent_session === "object") {
    return pane.agent_session;
  }
  if (terminal?.agent_session && typeof terminal.agent_session === "object") {
    return terminal.agent_session;
  }
  if (agentEntry?.agent_session && typeof agentEntry.agent_session === "object") {
    return agentEntry.agent_session;
  }

  if (agentKind === "omp") {
    // Look for .jsonl session path in argv
    const argvSources = [
      terminal?.foreground?.argv,
      terminal?.argv,
      pane?.argv,
      agentEntry?.run,
    ];
    for (const argv of argvSources) {
      if (Array.isArray(argv)) {
        const resumeIdx = argv.indexOf("--resume");
        if (resumeIdx !== -1 && argv[resumeIdx + 1]) {
          return {
            source: "herdr:omp",
            agent: "omp",
            kind: "path",
            value: argv[resumeIdx + 1],
          };
        }
        const jsonlArg = argv.find(a => typeof a === "string" && a.endsWith(".jsonl"));
        if (jsonlArg) {
          return {
            source: "herdr:omp",
            agent: "omp",
            kind: "path",
            value: jsonlArg,
          };
        }
      }
    }

    return {
      source: "herdr:omp",
      agent: "omp",
      kind: "path",
      value: null,
    };
  }

  return null;
}

/**
 * Resolve the effective command arguments to persist.
 *
 * @param {any} pane
 * @param {any} terminal
 * @param {string|null} agentKind
 * @param {object|null} agentSession
 * @returns {string[]}
 */
export function resolveEffectiveArgv(pane, terminal, agentKind, agentSession) {
  if (agentSession?.agent === "omp" && agentSession.kind === "path" && agentSession.value) {
    return ["omp", "--resume", agentSession.value];
  }

  if (agentKind === "omp") {
    if (Array.isArray(pane?.argv) && pane.argv.includes("--resume")) {
      return pane.argv;
    }
    return ["omp"];
  }

  const fgArgv = terminal?.foreground?.argv;
  if (Array.isArray(fgArgv) && fgArgv.length > 0) {
    const fgName = terminal?.foreground?.name || fgArgv[0];
    if (!isIdleShell(fgName)) {
      return fgArgv;
    }
  }

  if (Array.isArray(pane?.argv) && pane.argv.length > 0) {
    if (pane.argv.length > 1 || !isIdleShell(pane.argv[0])) {
      return pane.argv;
    }
  }

  if (Array.isArray(terminal?.argv) && terminal.argv.length > 0) {
    if (terminal.argv.length > 1 || !isIdleShell(terminal.argv[0])) {
      return terminal.argv;
    }
  }

  return [];
}

/**
 * Resolve effective label preserving agent task prompts and titles instead of bare shells.
 *
 * @param {any} pane
 * @param {any} terminal
 * @param {any} agentEntry
 * @returns {string}
 */
export function resolveEffectiveLabel(pane, terminal, agentEntry) {
  const candidates = [
    pane?.title,
    pane?.name,
    terminal?.title,
    agentEntry?.title,
    agentEntry?.tab_name,
    terminal?.labels?.where,
    terminal?.name,
    pane?.program?.name,
  ];

  for (const c of candidates) {
    if (c && typeof c === "string" && !isIdleShell(c) && c !== "terminal") {
      return c;
    }
  }

  return pane?.name || pane?.title || terminal?.name || "terminal";
}

/**
 * Capture the working state of the app into a Schema Version 3 session object.
 *
 * @param {import("herdr").SpaceInfo[]} spaces
 * @param {import("herdr").PaneInfo[]} panes
 * @param {any[]} terminals
 * @param {any} focused
 * @param {any[]} agentsList
 * @returns {object} Session data structure matching schema version 3
 */
export function captureSession(
  spaces = [],
  panes = [],
  terminals = [],
  focused = null,
  agentsList = [],
) {
  const terminalMap = new Map();
  for (const t of terminals) {
    if (t?.address) terminalMap.set(t.address, t);
  }

  const agentMap = new Map();
  if (Array.isArray(agentsList)) {
    for (const a of agentsList) {
      if (a?.address) agentMap.set(a.address, a);
    }
  }

  const activeSpaceIndex = Math.max(0, spaces.findIndex(s => s.active));

  const workspaces = spaces.map((space, sIdx) => {
    const spaceId = space.id || `w${sIdx + 1}`;
    const tabsList = space.tabs || [];
    const activeTabIndex = Math.max(0, tabsList.findIndex(t => t.active));

    const publicPaneNumbers = {};
    const publicTabNumbers = [];
    let nextPaneNum = 1;

    const tabs = tabsList.map((tab, tIdx) => {
      publicTabNumbers.push(tIdx + 1);
      const tabPanes = panes.filter(p => p.tab === tab.id);

      const paneRecords = {};
      let focusedPaneNum = 1;

      if (tabPanes.length === 0) {
        paneRecords["1"] = {
          cwd: space.folder || "",
          label: tab.name || "terminal",
          argv: [],
          terminal: null,
          branch: space.branch || null,
          status: tab.status || null,
          app: null,
          program: null,
          agent: null,
          agent_session: null,
          focused: true,
          zoomed: false,
        };
        publicPaneNumbers["1"] = 1;
        nextPaneNum = 2;
      } else {
        tabPanes.forEach((p, pIdx) => {
          const numStr = String(pIdx + 1);
          publicPaneNumbers[numStr] = pIdx + 1;
          const term = p.terminal ? terminalMap.get(p.terminal) : null;
          const agentEntry = p.terminal ? agentMap.get(p.terminal) : null;

          const agentKind = detectAgent(p, term, agentEntry);
          const agentSession = resolveAgentSession(p, term, agentEntry, agentKind);
          const argv = resolveEffectiveArgv(p, term, agentKind, agentSession);
          const cwd = p.cwd || term?.cwd || space.folder || "";
          const label = resolveEffectiveLabel(p, term, agentEntry);

          paneRecords[numStr] = {
            id: p.pane || p.id,
            cwd,
            label,
            argv,
            terminal: p.terminal,
            branch: p.branch || term?.branch || null,
            status: p.status || term?.status || null,
            app: agentKind || p.app || term?.report?.app || null,
            program: p.program?.name || term?.program?.name || (agentKind ? { name: agentKind } : null),
            agent: agentKind,
            agent_session: agentSession,
            focused: Boolean(p.focused),
            zoomed: Boolean(p.zoomed),
          };

          if (p.focused) {
            focusedPaneNum = pIdx + 1;
          }
          nextPaneNum = Math.max(nextPaneNum, pIdx + 2);
        });
      }

      const primaryPane = paneRecords["1"];
      const customName = tab.named
        ? tab.name
        : (primaryPane?.label && !isIdleShell(primaryPane.label) && primaryPane.label !== "terminal"
            ? primaryPane.label
            : null);

      return {
        id: tab.id,
        custom_name: customName,
        layout: { Pane: focusedPaneNum },
        panes: paneRecords,
        zoomed: Boolean(tab.zoomed),
        focused: focusedPaneNum,
        root_pane: 1,
      };
    });

    return {
      id: spaceId,
      custom_name: space.named ? space.name : null,
      identity_cwd: space.folder || "",
      machine: space.machine || null,
      branch: space.branch || null,
      public_pane_numbers: publicPaneNumbers,
      next_public_pane_number: nextPaneNum,
      public_tab_numbers: publicTabNumbers,
      next_public_tab_number: tabsList.length + 1,
      tabs,
      active_tab: activeTabIndex,
    };
  });

  return {
    version: 3,
    workspaces,
    active: activeSpaceIndex,
    selected: activeSpaceIndex,
    sidebar_width: null,
    sidebar_section_split: null,
    collapsed_space_keys: [],
    timestamp: Date.now(),
  };
}

/**
 * Validate that loaded session data conforms to expected schema.
 *
 * @param {any} data
 * @returns {boolean}
 */
export function isValidSession(data) {
  if (!data || typeof data !== "object") return false;
  if (!Array.isArray(data.workspaces)) return false;
  return data.workspaces.length > 0;
}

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
            p.argv = ["omp", "--resume", p.agent_session.value];
          } else if (p.agent === "omp") {
            p.argv = ["omp"];
          }
        }
      }
    }
  }

  return result;
}
