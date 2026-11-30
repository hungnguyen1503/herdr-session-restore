// Session state data model adhering to schema version 3 reference.
import * as fs from "fs/promises";
import os from "os";
import path from "path";

/**
 * Cross-runtime existence check. The herdr host's fs/promises exposes `exists`;
 * Node < 22.4 does not, so fall back to `stat`.
 *
 * @param {string} target
 * @returns {Promise<boolean>}
 */
async function pathExists(target) {
  if (!target) return false;
  if (typeof fs.exists === "function") {
    try {
      return Boolean(await fs.exists(target));
    } catch {
      return false;
    }
  }
  if (typeof fs.stat === "function") {
    try {
      await fs.stat(target);
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * mtime in ms for a file: null when the runtime provides no stat API (herdr
 * host), -1 when the file is unreadable and must be skipped.
 *
 * @param {string} target
 * @returns {Promise<number|null>}
 */
async function fileMtimeMs(target) {
  if (typeof fs.stat !== "function") return null;
  try {
    const st = await fs.stat(target);
    return typeof st?.mtimeMs === "number" ? st.mtimeMs : null;
  } catch {
    return -1;
  }
}

/**
 * Reads the first `chunkSize` bytes of a session file. Uses a file-handle
 * partial read when the runtime provides `open` (Node); otherwise reads the
 * file as UTF-8 text and slices the header.
 *
 * @param {string} target
 * @param {number} chunkSize
 * @returns {Promise<string|Uint8Array>}
 */
async function readSessionHead(target, chunkSize) {
  if (typeof fs.open === "function" && typeof Buffer === "function") {
    const fh = await fs.open(target, "r");
    try {
      const buffer = Buffer.alloc(chunkSize);
      const { bytesRead } = await fh.read(buffer, 0, chunkSize, 0);
      return buffer.subarray(0, bytesRead);
    } finally {
      await fh.close();
    }
  }
  const raw = await fs.readFile(target, "utf8");
  return typeof raw === "string" ? raw.slice(0, chunkSize) : raw;
}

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
 * Detect agent type (e.g. "omp", "antigravity") from pane, terminal, and agent records.
 *
 * @param {any} pane
 * @param {any} terminal
 * @param {any} agentEntry
 * @returns {string|null}
 */
export function detectAgent(pane, terminal, agentEntry) {
  if (pane?.agent) {
    if (pane.agent === "agy" || pane.agent === "antigravity") return "antigravity";
    return pane.agent;
  }
  if (pane?.agent_session?.agent) {
    if (pane.agent_session.agent === "agy" || pane.agent_session.agent === "antigravity") return "antigravity";
    return pane.agent_session.agent;
  }
  if (terminal?.agent_session?.agent) {
    if (terminal.agent_session.agent === "agy" || terminal.agent_session.agent === "antigravity") return "antigravity";
    return terminal.agent_session.agent;
  }
  if (agentEntry?.agent_session?.agent) {
    if (agentEntry.agent_session.agent === "agy" || agentEntry.agent_session.agent === "antigravity") return "antigravity";
    return agentEntry.agent_session.agent;
  }

  if (terminal?.agent && terminal.agent !== "bash") {
    if (terminal.agent === "agy" || terminal.agent === "antigravity") return "antigravity";
    return terminal.agent;
  }

  const appCandidate =
    terminal?.status?.app ||
    terminal?.report?.app ||
    pane?.app ||
    agentEntry?.status?.app;
  if (appCandidate && appCandidate !== "shell") {
    if (appCandidate === "agy" || appCandidate === "antigravity") return "antigravity";
    return appCandidate;
  }

  const fgName = terminal?.foreground?.name || "";
  if (/omp(\.exe)?$/i.test(fgName)) return "omp";
  if (/(antigravity|agy)(\.exe)?$/i.test(fgName)) return "antigravity";

  const progName =
    pane?.program?.name ||
    terminal?.program?.name ||
    agentEntry?.program?.key;
  if (progName && /omp/i.test(progName)) return "omp";
  if (progName && /(antigravity|agy)/i.test(progName)) return "antigravity";

  return null;
}

/**
 * Strips shell prompts, tab indices, icon glyphs (e.g. Nerd Font), and surrounding whitespace.
 *
 * @param {string} raw
 * @returns {string}
 */
export function cleanTitle(raw) {
  if (!raw || typeof raw !== "string") return "";
  let s = raw.trim();
  // Strip shell prompt prefix e.g. "π > " or "> "
  s = s.replace(/^(\s*π\s*>\s*)+/gi, "");
  s = s.replace(/^(\s*>\s*)+/g, "");
  // Strip tab prefix e.g. "1 · " or "1 - "
  s = s.replace(/^\s*\d+\s*[·\-–—:]\s*/g, "");
  // Strip Nerd Font / PUA glyphs and surrogate pairs
  s = s.replace(/[\uE000-\uF8FF]/g, "");
  s = s.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]/g, "");
  return s.trim();
}

/**
 * Computes the directory slug for OMP sessions given a working directory.
 *
 * @param {string} cwd
 * @param {string} [userHome]
 * @returns {string|null}
 */
export function getOmpSessionSlug(cwd, userHome) {
  if (!cwd || typeof cwd !== "string") return null;
  const normCwd = normalizePath(cwd).replace(/\/+$/, "");
  const normHome = userHome ? normalizePath(userHome).replace(/\/+$/, "") : "";

  let rel = "";
  if (normHome && (normCwd === normHome || normCwd.toLowerCase() === normHome.toLowerCase())) {
    rel = "";
  } else if (normHome && normCwd.toLowerCase().startsWith(normHome.toLowerCase() + "/")) {
    rel = normCwd.slice(normHome.length);
  } else {
    // Strip drive letter if present, e.g. "C:"
    rel = normCwd.replace(/^[a-zA-Z]:/, "");
  }

  const slug = rel.replace(/[\/\\]+/g, "-");
  return slug.startsWith("-") ? slug : `-${slug}`;
}

/**
 * Parses the first chunk of an OMP session .jsonl file, extracting line 1 (title) and line 2 (session).
 *
 * @param {string|Buffer} chunk
 * @returns {{ titleRecord: object|null, sessionRecord: object|null }}
 */
export function parseOmpSessionHeader(chunk) {
  if (!chunk) return { titleRecord: null, sessionRecord: null };
  const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
  const lines = text.split(/\r?\n/);

  let titleRecord = null;
  let sessionRecord = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const record = JSON.parse(trimmed);
      if (record.type === "title" && !titleRecord) {
        titleRecord = record;
      } else if (record.type === "session" && !sessionRecord) {
        sessionRecord = record;
      }
      if (titleRecord && sessionRecord) break;
    } catch {
      // Ignore partial or invalid JSON
    }
  }

  return { titleRecord, sessionRecord };
}

/**
 * Scores an OMP session header against a target pane/terminal { cwd, title, custom_name, label, name }.
 * Returns score > 0 if cwd matches, plus extra points for title matches, and timestamp for tie-breaking.
 *
 * @param {{ titleRecord: object|null, sessionRecord: object|null }} sessionHeader
 * @param {object} target
 * @returns {{ score: number, timestamp: number, titleMatched: boolean }}
 */
export function scoreOmpSessionMatch(sessionHeader, target) {
  if (!sessionHeader?.sessionRecord?.cwd || !target?.cwd) {
    return { score: -1, timestamp: 0, titleMatched: false };
  }

  const sessionCwd = normalizePath(sessionHeader.sessionRecord.cwd).replace(/\/+$/, "").toLowerCase();
  const targetCwd = normalizePath(target.cwd).replace(/\/+$/, "").toLowerCase();

  if (sessionCwd !== targetCwd) {
    return { score: -1, timestamp: 0, titleMatched: false };
  }

  let score = 100; // Base score for exact normalized cwd match

  const candidateRawTitle = sessionHeader.titleRecord?.title || "";
  const candidateClean = cleanTitle(candidateRawTitle).toLowerCase();

  const targetTitles = [
    target.title,
    target.custom_name,
    target.label,
    target.name,
  ].filter(t => t && typeof t === "string" && !isIdleShell(t) && t !== "terminal");

  let titleMatched = false;
  let bestTitleMatchScore = 0;

  for (const rawTarget of targetTitles) {
    const targetClean = cleanTitle(rawTarget).toLowerCase();
    if (!targetClean || !candidateClean) continue;

    if (targetClean === candidateClean) {
      bestTitleMatchScore = Math.max(bestTitleMatchScore, 50);
      titleMatched = true;
    } else if (
      targetClean.length >= 4 &&
      candidateClean.length >= 4 &&
      (targetClean.includes(candidateClean) || candidateClean.includes(targetClean))
    ) {
      bestTitleMatchScore = Math.max(bestTitleMatchScore, 25);
      titleMatched = true;
    }
  }

  score += bestTitleMatchScore;

  let timestamp = 0;
  if (sessionHeader.titleRecord?.updatedAt) {
    const t = Date.parse(sessionHeader.titleRecord.updatedAt);
    if (!isNaN(t)) timestamp = t;
  }
  if (!timestamp && sessionHeader.sessionRecord?.timestamp) {
    const t = Date.parse(sessionHeader.sessionRecord.timestamp);
    if (!isNaN(t)) timestamp = t;
  }

  return { score, timestamp, titleMatched };
}

const DISCOVERY_CACHE = new Map();
const DEFAULT_TTL_MS = 60000;

export function clearSessionDiscoveryCache() {
  DISCOVERY_CACHE.clear();
}

/**
 * Discovers the active OMP session file on disk matching cwd and title.
 * Paths already present in options.claimedSessions (normalized, lowercase)
 * are skipped so one transcript is never handed to two panes; the caller's
 * claims are applied at selection time, never baked into the cache.
 *
 * @param {{ cwd: string, title?: string, custom_name?: string, label?: string, name?: string }} target
 * @param {object} [options]
 * @returns {Promise<string|null>}
 */
export async function discoverOmpSession(target, options = {}) {
  if (!target || !target.cwd) return null;

  const targetCwd = target.cwd;
  const targetTitle = target.title || target.custom_name || target.label || target.name || "";
  const cacheKey = `${normalizePath(targetCwd).toLowerCase()}::${cleanTitle(targetTitle).toLowerCase()}`;
  const claimed = options.claimedSessions instanceof Set ? options.claimedSessions : null;
  const isClaimed = (p) => Boolean(claimed && claimed.has(normalizePath(p).toLowerCase()));

  const now = Date.now();
  if (!options.bypassCache && DISCOVERY_CACHE.has(cacheKey)) {
    const entry = DISCOVERY_CACHE.get(cacheKey);
    if (now - entry.timestamp < (options.ttlMs ?? DEFAULT_TTL_MS)) {
      // Cache hit: re-apply the current claim set without touching disk.
      for (const p of entry.paths) {
        if (!isClaimed(p)) return p;
      }
      return null;
    }
  }

  let userHome = options.homeDir;
  if (!userHome) {
    try {
      if (typeof os.homedir === "function") {
        userHome = os.homedir();
      }
    } catch {}
  }
  if (!userHome && typeof process !== "undefined" && process.env) {
    userHome = process.env.USERPROFILE || process.env.HOME;
  }

  const baseSessionsDir = options.sessionsDir || (userHome ? `${normalizePath(userHome)}/.omp/agent/sessions` : "");
  if (!baseSessionsDir || !(await pathExists(baseSessionsDir))) {
    DISCOVERY_CACHE.set(cacheKey, { paths: [], timestamp: now });
    return null;
  }

  const maxFiles = options.maxFiles ?? options.readLimit ?? 20;
  const maxAgeMs = options.maxAgeMs ?? (14 * 24 * 60 * 60 * 1000);
  const cutoffTime = now - maxAgeMs;
  const chunkSize = options.chunkSize ?? 4096;

  const candidateDirs = [];
  const slug = getOmpSessionSlug(targetCwd, userHome);
  if (slug) {
    const slugDir = path.join(baseSessionsDir, slug);
    if (await pathExists(slugDir)) {
      candidateDirs.push(slugDir);
    }
  }

  const matches = [];
  let readCount = 0;

  const scanDir = async (dirPath) => {
    try {
      const entries = await fs.readdir(dirPath);
      const jsonlFiles = entries.filter(f => f.endsWith(".jsonl"));
      jsonlFiles.sort((a, b) => b.localeCompare(a));

      let inspected = 0;
      for (const file of jsonlFiles) {
        if (inspected >= maxFiles) break;

        const fullPath = path.join(dirPath, file);
        try {
          const mtimeMs = await fileMtimeMs(fullPath);
          if (mtimeMs === -1) continue;
          if (mtimeMs !== null && mtimeMs < cutoffTime) {
            continue;
          }

          inspected++;
          readCount++;
          if (typeof options.onInspectFile === "function") {
            options.onInspectFile(fullPath, inspected);
          }

          const head = await readSessionHead(fullPath, chunkSize);
          const header = parseOmpSessionHeader(head);
          const match = scoreOmpSessionMatch(header, target);

          if (match.score > 0) {
            matches.push({
              path: normalizePath(fullPath),
              score: match.score,
              timestamp: match.timestamp || mtimeMs || 0,
            });
          }
        } catch {
          // File read error
        }
      }
    } catch {
      // Readdir error
    }
  };

  for (const dir of candidateDirs) {
    await scanDir(dir);
  }

  if (matches.length === 0) {
    try {
      const topEntries = await fs.readdir(baseSessionsDir, { withFileTypes: true });
      for (const ent of topEntries) {
        if (ent.isDirectory()) {
          const subDir = path.join(baseSessionsDir, ent.name);
          if (!candidateDirs.includes(subDir)) {
            await scanDir(subDir);
            if (matches.some((m) => m.score >= 150)) {
              break;
            }
          }
        }
      }
    } catch {}
  }

  if (options.report) {
    options.report.readCount = readCount;
  }

  // Best-first ordering: higher score wins, then newest.
  matches.sort((a, b) => b.score - a.score || b.timestamp - a.timestamp);

  // De-duplicate paths while preserving the best-first order.
  const orderedPaths = [];
  const seenPaths = new Set();
  for (const m of matches) {
    const key = m.path.toLowerCase();
    if (seenPaths.has(key)) continue;
    seenPaths.add(key);
    orderedPaths.push(m.path);
  }

  DISCOVERY_CACHE.set(cacheKey, { paths: orderedPaths, timestamp: now });

  for (const p of orderedPaths) {
    if (!isClaimed(p)) return p;
  }
  return null;
}

/**
 * Extract or reconstruct the agent_session object.
 *
 * @param {any} pane
 * @param {any} terminal
 * @param {any} agentEntry
 * @param {string|null} agentKind
 * @param {object} [options]
 * @returns {Promise<object|null>}
 */
export async function resolveAgentSession(pane, terminal, agentEntry, agentKind, options = {}) {
  // Record a session path the moment this pane is given it, so later panes in
  // the same capture skip it (options.claimedSessions is a Set owned by
  // captureSession). No-op when no claim set is threaded through.
  const claim = (value) => {
    const set = options && options.claimedSessions;
    if (set && typeof set.add === "function" && typeof value === "string" && value) {
      set.add(normalizePath(value).toLowerCase());
    }
    return value;
  };

  if (pane?.agent_session && typeof pane.agent_session === "object") {
    claim(pane.agent_session.value);
    return pane.agent_session;
  }
  if (terminal?.agent_session && typeof terminal.agent_session === "object") {
    claim(terminal.agent_session.value);
    return terminal.agent_session;
  }
  if (agentEntry?.agent_session && typeof agentEntry.agent_session === "object") {
    claim(agentEntry.agent_session.value);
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
        const resumeIdx = argv.findIndex(a => a === "--restore" || a === "--resume");
        if (resumeIdx !== -1 && argv[resumeIdx + 1]) {
          const value = claim(argv[resumeIdx + 1]);
          return {
            source: "herdr:omp",
            agent: "omp",
            kind: "path",
            value,
          };
        }
        const jsonlArg = argv.find(a => typeof a === "string" && a.endsWith(".jsonl"));
        if (jsonlArg) {
          const value = claim(jsonlArg);
          return {
            source: "herdr:omp",
            agent: "omp",
            kind: "path",
            value,
          };
        }
      }
    }

    // On-disk session discovery
    let discoveredPath = null;
    const cwd = pane?.cwd || terminal?.cwd || options?.cwd;
    const title = pane?.title || terminal?.title;
    const custom_name = pane?.custom_name || terminal?.custom_name;
    const label = pane?.label;
    const name = pane?.name || terminal?.name;

    if (cwd && options?.discover !== false) {
      try {
        discoveredPath = await discoverOmpSession({ cwd, title, custom_name, label, name }, options);
      } catch {
        // Fallback gracefully
      }
    }

    return {
      source: "herdr:omp",
      agent: "omp",
      kind: "path",
      value: claim(discoveredPath) || null,
    };
  }

  if (agentKind === "antigravity" || agentKind === "agy") {
    return {
      source: "herdr:antigravity",
      agent: "antigravity",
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
    return ["omp", "--restore", agentSession.value];
  }

  if (agentKind === "omp") {
    if (Array.isArray(pane?.argv) && (pane.argv.includes("--restore") || pane.argv.includes("--resume"))) {
      return pane.argv;
    }
    return ["omp"];
  }

  if (agentKind === "antigravity" || agentKind === "agy") {
    return ["agy"];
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
 * Resolves a stable name key for a live SpaceInfo or saved Workspace object.
 *
 * @param {any} item
 * @returns {string}
 */
export function resolveWorkspaceNameKey(item) {
  if (!item || typeof item !== "object") return "";

  // 1. Explicit custom_name on workspace or space
  if (item.custom_name && typeof item.custom_name === "string") {
    return cleanTitle(item.custom_name).toLowerCase();
  }
  // 2. Named space in live spaces()
  if (item.named && item.name && typeof item.name === "string") {
    return cleanTitle(item.name).toLowerCase();
  }
  const firstTab = Array.isArray(item.tabs) ? item.tabs[0] : null;
  // 3. Explicitly renamed first tab (user-owned, stable)
  if (firstTab?.custom_name && typeof firstTab.custom_name === "string") {
    return cleanTitle(firstTab.custom_name).toLowerCase();
  }

  // Everything below is an UNNAMED space: its identity is the folder, which
  // getWorkspaceKey folds into the key directly. The name slot must stay
  // empty here because the remaining candidates are volatile: OMP rewrites
  // tab titles on every prompt, pane labels track those titles, and
  // SpaceInfo.name for an unnamed space follows the first terminal's cwd
  // (herdr.d.ts: "where its first terminal is now (repo, else folder, ~)").
  // A volatile name slot was the duplicate-space runaway vector: the saved
  // key stopped matching the live key after a prompt renamed a tab.
  const folder = item.identity_cwd || item.folder || "";
  if (folder) {
    return "";
  }

  // Folder empty: fall back to the basename of where the terminals actually
  // are (the pane cwd), which is the auto-derived folder name.
  const primaryPane = firstTab?.panes
    ? (Array.isArray(firstTab.panes)
        ? firstTab.panes[0]
        : (firstTab.panes["1"] || Object.values(firstTab.panes)[0]))
    : null;
  const paneCwd = primaryPane?.cwd;
  if (paneCwd) {
    const norm = normalizePath(paneCwd).replace(/\/+$/, "");
    const base = path.basename(norm);
    if (base) {
      return cleanTitle(base).toLowerCase();
    }
  }

  // Both folder and basename empty: last resort, the tab title or pane
  // label, so degenerate spaces still get some distinguishing handle.
  const volatileName =
    (firstTab?.name && typeof firstTab.name === "string" && !isIdleShell(firstTab.name) && firstTab.name !== "terminal"
      ? firstTab.name
      : null) ||
    (primaryPane?.label && typeof primaryPane.label === "string" && !isIdleShell(primaryPane.label) && primaryPane.label !== "terminal"
      ? primaryPane.label
      : null);
  if (volatileName) {
    return cleanTitle(volatileName).toLowerCase();
  }

  return "";
}

/**
 * Builds a stable idempotency key for a saved workspace or live space.
 * Key format: `${name}::${machine}::${identityCwd}::${paneCwd}::${agentKind}`
 * The name slot is non-empty only for explicitly renamed spaces/tabs (or
 * degenerate folder-less fallbacks); unnamed spaces are identified by
 * machine + normalized folder so volatile tab titles cannot break the
 * saved-vs-live match.
 *
 * @param {any} item - Saved workspace or live SpaceInfo
 * @param {object} [context] - Context with live panes, terminals, agentsList
 * @returns {string}
 */
export function getWorkspaceKey(item, context = {}) {
  if (!item || typeof item !== "object") return "";

  const name = resolveWorkspaceNameKey(item);
  const rawIdentityCwd = item.identity_cwd || item.folder || "";
  let identityCwd = normalizePath(rawIdentityCwd).toLowerCase().replace(/\/+$/, "");
  const rawMachine = item.machine;
  const machine =
    rawMachine === null || rawMachine === undefined || rawMachine === ""
      ? ""
      : String(rawMachine).toLowerCase().trim();

  let paneCwd = identityCwd;
  let agentKind = "";

  const firstTab = Array.isArray(item.tabs) ? item.tabs[0] : null;

  // Case A: item is a saved workspace (panes is an object or array on tab)
  if (firstTab?.panes && typeof firstTab.panes === "object") {
    const pane1 = Array.isArray(firstTab.panes)
      ? firstTab.panes[0]
      : (firstTab.panes["1"] || Object.values(firstTab.panes)[0]);
    if (pane1?.cwd) {
      paneCwd = normalizePath(pane1.cwd).toLowerCase().replace(/\/+$/, "");
    }
    agentKind = pane1?.agent || pane1?.app || pane1?.program?.name || "";
  } else if (firstTab && (context.panes || context.terminals || context.agents)) {
    // Case B: item is a live space, panes/terminals/agents provided in context
    const panesList = Array.isArray(context.panes) ? context.panes : [];
    const termList = Array.isArray(context.terminals) ? context.terminals : [];
    const agentList = Array.isArray(context.agents) ? context.agents : [];

    const p = panesList.find((pane) => pane.tab === firstTab.id);
    const term = p?.terminal ? termList.find((t) => t.address === p.terminal) : null;
    const ag = p?.terminal ? agentList.find((a) => a.address === p.terminal) : null;

    if (p?.cwd || term?.cwd) {
      paneCwd = normalizePath(p?.cwd || term?.cwd).toLowerCase().replace(/\/+$/, "");
    }
    agentKind = detectAgent(p, term, ag) || p?.agent || p?.app || term?.agent || "";
  }

  const cleanAgent = String(agentKind || "").toLowerCase().trim();
  const safeAgent = cleanAgent === "null" || cleanAgent === "undefined" ? "" : cleanAgent;

  if (!identityCwd && paneCwd) {
    identityCwd = paneCwd;
  }
  if (!paneCwd && identityCwd) {
    paneCwd = identityCwd;
  }

  return [name, machine, identityCwd, paneCwd, safeAgent].join("::");
}

/**
 * Deduplicates a list of workspaces by stable key, preserving first occurrence.
 *
 * @param {any[]} workspaces
 * @param {object} [context]
 * @returns {any[]}
 */
export function dedupeWorkspaces(workspaces, context = {}) {
  if (!Array.isArray(workspaces)) return [];
  const seenKeys = new Set();
  const deduped = [];

  for (const ws of workspaces) {
    if (!ws) continue;
    const key = getWorkspaceKey(ws, context);
    if (!key || !seenKeys.has(key)) {
      if (key) seenKeys.add(key);
      deduped.push(ws);
    }
  }

  return deduped;
}

/**
 * Capture the working state of the app into a Schema Version 3 session object.
 *
 * @param {import("herdr").SpaceInfo[]} spaces
 * @param {import("herdr").PaneInfo[]} panes
 * @param {any[]} terminals
 * @param {any} focused
 * @param {any[]} agentsList
 * @returns {Promise<object>} Session data structure matching schema version 3
 */
export async function captureSession(
  spaces = [],
  panes = [],
  terminals = [],
  focused = null,
  agentsList = [],
  options = {},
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

  // Session paths claimed during this capture; pass an explicit Set via
  // options.claimedSessions to share claims across captures.
  const claimedSessions = options.claimedSessions instanceof Set
    ? options.claimedSessions
    : new Set();
  const paneOptions = { ...options, claimedSessions };

  const workspaces = [];
  for (let sIdx = 0; sIdx < spaces.length; sIdx++) {
    const space = spaces[sIdx];
    const spaceId = space.id || `w${sIdx + 1}`;
    const tabsList = space.tabs || [];
    const activeTabIndex = Math.max(0, tabsList.findIndex(t => t.active));

    const publicPaneNumbers = {};
    const publicTabNumbers = [];
    let nextPaneNum = 1;

    const tabs = [];
    for (let tIdx = 0; tIdx < tabsList.length; tIdx++) {
      const tab = tabsList[tIdx];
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
        for (let pIdx = 0; pIdx < tabPanes.length; pIdx++) {
          const p = tabPanes[pIdx];
          const numStr = String(pIdx + 1);
          publicPaneNumbers[numStr] = pIdx + 1;
          const term = p.terminal ? terminalMap.get(p.terminal) : null;
          const agentEntry = p.terminal ? agentMap.get(p.terminal) : null;

          const agentKind = detectAgent(p, term, agentEntry);
          const agentSession = await resolveAgentSession(p, term, agentEntry, agentKind, paneOptions);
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
        }
      }

      const primaryPane = paneRecords["1"];
      const customName = tab.named
        ? tab.name
        : (primaryPane?.label && !isIdleShell(primaryPane.label) && primaryPane.label !== "terminal"
            ? primaryPane.label
            : null);

      tabs.push({
        id: tab.id,
        custom_name: customName,
        layout: { Pane: focusedPaneNum },
        panes: paneRecords,
        zoomed: Boolean(tab.zoomed),
        focused: focusedPaneNum,
        root_pane: 1,
      });
    }

    workspaces.push({
      id: spaceId,
      custom_name: space.custom_name || (space.named ? space.name : null),
      identity_cwd: space.identity_cwd || space.folder || "",
      machine: space.machine || null,
      branch: space.branch || null,
      public_pane_numbers: publicPaneNumbers,
      next_public_pane_number: nextPaneNum,
      public_tab_numbers: publicTabNumbers,
      next_public_tab_number: tabsList.length + 1,
      tabs,
      active_tab: activeTabIndex,
    });
  }

  const dedupedWorkspaces = dedupeWorkspaces(workspaces);
  let activeIndex = 0;
  if (activeSpaceIndex >= 0 && spaces[activeSpaceIndex]) {
    const activeKey = getWorkspaceKey(spaces[activeSpaceIndex], {
      panes,
      terminals,
      agents: agentsList,
    });
    const foundIdx = dedupedWorkspaces.findIndex((ws) => getWorkspaceKey(ws) === activeKey);
    activeIndex = foundIdx >= 0 ? foundIdx : 0;
  }

  return {
    version: 3,
    workspaces: dedupedWorkspaces,
    active: activeIndex,
    selected: activeIndex,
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
        return ["omp", "--restore", agentSession.value];
      }
      return ["omp"];
    }
    if (agentSession.agent === "antigravity" || agentSession.source === "herdr:antigravity" || agentSession.agent === "agy") {
      return ["agy"];
    }
  }

  if (pane.agent === "omp" || pane.app === "omp") {
    if (Array.isArray(pane.argv) && (pane.argv.includes("--restore") || pane.argv.includes("--resume"))) {
      return pane.argv;
    }
    return ["omp"];
  }

  if (pane.agent === "antigravity" || pane.app === "antigravity" || pane.agent === "agy" || pane.app === "agy") {
    return ["agy"];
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

  if (Array.isArray(result.workspaces)) {
    result.workspaces = dedupeWorkspaces(result.workspaces);
  }

  return result;
}

export const RESTORE_MARKER_SHARED_KEY = "session-restore:marker";
export const RESTORE_MARKER_FILENAME = "session-restore-marker.json";
export const RESTORE_STATE_SHARED_KEY = "session-restore:state";

let lastRestoreStateJson = "";

/**
 * Persists the startup/tick diagnostic record to the shared store under
 * `session-restore:state`. Writes only when the JSON changed, and never
 * throws: observability must not break the mod.
 *
 * @param {object} state
 * @param {object} [options] { setShared, force }
 * @returns {Promise<boolean>} whether a write happened
 */
export async function recordRestoreState(state, options = {}) {
  try {
    const json = JSON.stringify(state ?? null);
    if (!options.force && json === lastRestoreStateJson) {
      return false;
    }
    const putShared = typeof options.setShared === "function" ? options.setShared : null;
    if (putShared) {
      putShared(RESTORE_STATE_SHARED_KEY, json);
    }
    lastRestoreStateJson = json;
    return true;
  } catch {
    return false;
  }
}

let inMemoryRestoreMarker = null;

export function getRestoreMarkerPath(baseDir) {
  try {
    const dir = baseDir || (typeof appHome === "function" ? appHome() : "");
    if (!dir) return null;
    return `${normalizePath(dir)}/${RESTORE_MARKER_FILENAME}`;
  } catch {
    return null;
  }
}

/**
 * Gets the current restore marker from shared store, memory, or disk.
 *
 * @param {object} [options]
 * @returns {Promise<{ appliedTimestamp: number, sessionTimestamp: number, restoredAt: number, version: number }|null>}
 */
export async function getRestoreMarker(options = {}) {
  // 1. Try shared store. The host serializes setShared values, so after a
  // restart shared() may hand back a JSON string instead of the object.
  try {
    const getShared = typeof options.shared === "function" ? options.shared : null;
    if (getShared) {
      let s = getShared(RESTORE_MARKER_SHARED_KEY);
      if (typeof s === "string") {
        try {
          s = JSON.parse(s);
        } catch {
          s = null;
        }
      }
      if (s && typeof s === "object") {
        return s;
      }
    }
  } catch {}

  // 2. Try in-memory cache
  if (inMemoryRestoreMarker) {
    return inMemoryRestoreMarker;
  }

  // 3. Try reading marker file: host readTextFile when injected, else fs.
  const markerPath = options.markerPath || getRestoreMarkerPath(options.appHomeDir);
  if (markerPath) {
    try {
      let raw = null;
      if (typeof options.readTextFile === "function") {
        raw = await options.readTextFile(markerPath);
      } else if (typeof fs.readFile === "function" && (await pathExists(markerPath))) {
        raw = await fs.readFile(markerPath, "utf8");
      }
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          inMemoryRestoreMarker = parsed;
          return parsed;
        }
      }
    } catch {}
  }

  return null;
}

/**
 * Persists the restore marker to memory, shared store, and marker file.
 *
 * @param {number} sessionTimestamp
 * @param {object} [options]
 * @returns {Promise<object>} The persisted marker
 */
export async function setRestoreMarker(sessionTimestamp, options = {}) {
  const ts = typeof sessionTimestamp === "number" ? sessionTimestamp : Number(sessionTimestamp) || Date.now();
  const marker = {
    appliedTimestamp: ts,
    sessionTimestamp: ts,
    restoredAt: Date.now(),
    version: 1,
  };

  inMemoryRestoreMarker = marker;

  // Only an explicit options.checking() from the caller suppresses the
  // persistence below. The bare herdr `checking()` global is not importable
  // in this module (Node tests load it directly) and, during a real app
  // start, checking() is false — init() already gates every startup call
  // site on it, so refusing the write here on a stale/ambient "checking"
  // reading could only ever lose the marker (the live bug: the marker file
  // and shared key never appeared across deploys).
  const isChecking = typeof options.checking === "function" && options.checking();
  if (isChecking && !options.force) {
    return marker;
  }

  try {
    const putShared = typeof options.setShared === "function" ? options.setShared : null;
    if (putShared) {
      putShared(RESTORE_MARKER_SHARED_KEY, marker);
    }
  } catch {}

  const markerPath = options.markerPath || getRestoreMarkerPath(options.appHomeDir);
  if (markerPath) {
    const text = JSON.stringify(marker, null, 2);
    try {
      if (typeof options.writeTextFile === "function") {
        // Host storage API with optimistic concurrency, same pattern as
        // saveSession: pass the current content as the write condition.
        let existing = null;
        try {
          existing = typeof options.readTextFile === "function"
            ? await options.readTextFile(markerPath)
            : null;
        } catch {
          existing = null;
        }
        try {
          await options.writeTextFile(markerPath, text, existing);
        } catch {
          const fresh = typeof options.readTextFile === "function"
            ? await options.readTextFile(markerPath).catch(() => null)
            : null;
          await options.writeTextFile(markerPath, text, fresh);
        }
      } else if (typeof fs.writeFile === "function") {
        const dir = path.dirname(markerPath);
        if (typeof fs.mkdir === "function" && !(await pathExists(dir))) {
          await fs.mkdir(dir, { recursive: true });
        }
        await fs.writeFile(markerPath, text);
      }
    } catch (err) {
      console.warn("session-restore: failed to persist restore marker", err);
    }
  }

  return marker;
}

/**
 * Clears the restore marker.
 *
 * @param {object} [options]
 */
export async function clearRestoreMarker(options = {}) {
  inMemoryRestoreMarker = null;
  try {
    const putShared = typeof options.setShared === "function" ? options.setShared : null;
    if (putShared) {
      putShared(RESTORE_MARKER_SHARED_KEY, null);
    }
  } catch {}

  const markerPath = options.markerPath || getRestoreMarkerPath(options.appHomeDir);
  if (markerPath) {
    try {
      if (typeof fs.unlink === "function" && (await pathExists(markerPath))) {
        await fs.unlink(markerPath);
      }
    } catch {}
    try {
      // Host file stores may not allow deletion; neutralizing the content is
      // equivalent because getRestoreMarker rejects non-object JSON.
      if (typeof options.writeTextFile === "function") {
        const existing = typeof options.readTextFile === "function"
          ? await options.readTextFile(markerPath).catch(() => null)
          : null;
        await options.writeTextFile(markerPath, "null", existing);
      }
    } catch {}
  }
}

/**
 * Checks whether automatic restore is needed for a session.
 * Returns false if the session was already restored (marker.appliedTimestamp >= session.timestamp).
 *
 * @param {object} session
 * @param {object} [options]
 * @returns {Promise<boolean>}
 */
export async function isRestoreNeeded(session, options = {}) {
  if (!session || !Array.isArray(session.workspaces) || session.workspaces.length === 0) {
    return false;
  }
  if (options.force) {
    return true;
  }
  if (typeof session.timestamp === "number") {
    const marker = await getRestoreMarker(options);
    if (
      marker &&
      typeof marker.appliedTimestamp === "number" &&
      marker.appliedTimestamp >= session.timestamp
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Executes idempotent restoration of session workspaces.
 *
 * @param {object} session Schema Version 3 session object
 * @param {object} [options] Options and host hooks
 * @returns {Promise<{ success: boolean; spacesRestored: number; tabsRestored: number; skipped?: boolean }>}
 */
export async function applySessionRestore(session, options = {}) {
  if (!session || !Array.isArray(session.workspaces) || session.workspaces.length === 0) {
    return { success: false, spacesRestored: 0, tabsRestored: 0 };
  }

  // Idempotency check 1: Restore marker check (skip automatic restore if already restored)
  if (!options.force && !(await isRestoreNeeded(session, options))) {
    return { success: true, spacesRestored: 0, tabsRestored: 0, skipped: true };
  }

  let spacesRestored = 0;
  let tabsRestored = 0;

  const runCmd = typeof options.run === "function" ? options.run : () => {};
  const notifyCmd = typeof options.notify === "function" ? options.notify : () => {};
  const getSpaces = typeof options.spaces === "function" ? options.spaces : () => [];
  const getPanes = typeof options.panes === "function" ? options.panes : () => [];
  const getTerminals = typeof options.terminals === "function" ? options.terminals : () => [];
  const getAgents = typeof options.agents === "function" ? options.agents : () => [];
  const getFocus = typeof options.focused === "function" ? options.focused : () => null;

  try {
    const currentSpaces = getSpaces();
    const currentPanes = getPanes();
    const currentTerminals = getTerminals();
    const currentAgents = getAgents();
    const currentFocus = getFocus();

    const liveContext = {
      panes: currentPanes,
      terminals: currentTerminals,
      agents: currentAgents,
    };

    // Idempotency check 2: Collect keys of currently live spaces
    const liveSpaceKeys = new Set();
    for (const s of currentSpaces) {
      const key = getWorkspaceKey(s, liveContext);
      if (key) liveSpaceKeys.add(key);
    }

    // Dedupe input workspaces as well
    const candidateWorkspaces = dedupeWorkspaces(session.workspaces);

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

    for (let wIdx = 0; wIdx < candidateWorkspaces.length; wIdx++) {
      const ws = candidateWorkspaces[wIdx];
      const wsKey = getWorkspaceKey(ws);

      // Skip every workspace whose key is already live!
      if (wsKey && liveSpaceKeys.has(wsKey)) {
        const existingSpace = currentSpaces.find(
          (s) => getWorkspaceKey(s, liveContext) === wsKey,
        );
        if (existingSpace) {
          restoredSpaceIds.push(existingSpace.id);
        }
        if (wIdx === 0) {
          canReuseFirst = false;
        }
        continue;
      }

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
          try {
            runCmd("space.rename", { id: spaceTargetId, name: ws.custom_name });
          } catch (err) {
            console.warn("session-restore: space.rename failed", err);
          }
        }
        if (firstTabTitle) {
          try {
            runCmd("tab.rename", {
              id: currentSpaces[0]?.tabs?.[0]?.id || undefined,
              name: firstTabTitle,
            });
          } catch (err) {
            console.warn("session-restore: tab.rename failed", err);
          }
        }
        spacesRestored++;
        tabsRestored++;
        if (wsKey) liveSpaceKeys.add(wsKey);

        // Restore any extra split panes in tab 0
        for (let pIdx = 1; pIdx < firstTabPaneKeys.length; pIdx++) {
          const extraPane = firstTabPanes[firstTabPaneKeys[pIdx]];
          const extraFolder = extraPane?.cwd || firstFolder;
          const extraArgv = resolvePaneArgv(extraPane);
          try {
            runCmd("terminal.open", {
              folder: extraFolder,
              argv: extraArgv,
              place: "right",
              name: extraPane?.label || undefined,
            });
          } catch {
            try {
              runCmd("pane.split", { direction: "right", argv: extraArgv });
            } catch (err) {
              console.warn("session-restore: pane.split failed", err);
            }
          }
        }
      } else {
        // Requirement 4: Log/skip instead of retrying when space.new fails
        try {
          runCmd("space.new", {
            name: ws.custom_name || undefined,
            folder: firstFolder,
            tab: firstTabTitle || undefined,
            argv: primaryArgv || undefined,
            machine: ws.machine || undefined,
            focus: false,
          });
        } catch (err) {
          console.warn(
            "session-restore: space.new failed for workspace",
            ws.custom_name || firstFolder,
            err,
          );
          continue;
        }

        spacesRestored++;
        tabsRestored++;
        if (wsKey) liveSpaceKeys.add(wsKey);

        const updatedSpaces = getSpaces();
        const newlyCreatedSpace =
          (updatedSpaces || []).find((s) => !knownSpaceIds.has(s.id)) ||
          updatedSpaces[updatedSpaces.length - 1];

        if (newlyCreatedSpace) {
          spaceTargetId = newlyCreatedSpace.id;
          knownSpaceIds.add(newlyCreatedSpace.id);
          restoredSpaceIds.push(spaceTargetId);
        }

        if (wIdx === 0 && canReuseFirst && !dummySpaceToClose) {
          dummySpaceToClose = currentSpaces[0].id;
        }

        // Restore any extra split panes in first tab
        for (let pIdx = 1; pIdx < firstTabPaneKeys.length; pIdx++) {
          const extraPane = firstTabPanes[firstTabPaneKeys[pIdx]];
          const extraFolder = extraPane?.cwd || firstFolder;
          const extraArgv = resolvePaneArgv(extraPane);
          try {
            runCmd("terminal.open", {
              folder: extraFolder,
              argv: extraArgv,
              place: "right",
              name: extraPane?.label || undefined,
            });
          } catch {
            try {
              runCmd("pane.split", { direction: "right", argv: extraArgv });
            } catch (err) {
              console.warn("session-restore: pane.split failed", err);
            }
          }
        }
      }

      // Restore tabs 1..n
      for (let tIdx = 1; tIdx < tabs.length; tIdx++) {
        const tab = tabs[tIdx];
        const tabPanes = tab?.panes || {};
        const tabPaneKeys = Object.keys(tabPanes);
        const tabPrimaryPane = tabPaneKeys.length > 0 ? tabPanes[tabPaneKeys[0]] : null;
        const tabArgv = resolvePaneArgv(tabPrimaryPane);
        const tabFolder = tabPrimaryPane?.cwd || ws.identity_cwd || undefined;
        const tabTitle =
          tab?.custom_name ||
          (tabPrimaryPane?.label &&
          !isIdleShell(tabPrimaryPane.label) &&
          tabPrimaryPane.label !== "terminal"
            ? tabPrimaryPane.label
            : undefined);

        try {
          runCmd("tab.new", {
            folder: tabFolder,
            name: tabTitle,
            argv: tabArgv || undefined,
            space: spaceTargetId || undefined,
          });
          tabsRestored++;
        } catch (err) {
          console.warn("session-restore: tab.new failed", err);
          continue;
        }

        for (let pIdx = 1; pIdx < tabPaneKeys.length; pIdx++) {
          const extraPane = tabPanes[tabPaneKeys[pIdx]];
          const extraFolder = extraPane?.cwd || tabFolder;
          const extraArgv = resolvePaneArgv(extraPane);
          try {
            runCmd("terminal.open", {
              folder: extraFolder,
              argv: extraArgv,
              place: "right",
              name: extraPane?.label || undefined,
            });
          } catch {
            try {
              runCmd("pane.split", { direction: "right", argv: extraArgv });
            } catch (err) {
              console.warn("session-restore: pane.split failed", err);
            }
          }
        }
      }
    }

    if (dummySpaceToClose) {
      try {
        runCmd("space.close", { id: dummySpaceToClose, confirmed: true });
      } catch (err) {
        console.warn("session-restore: closing initial dummy space failed", err);
      }
    }

    // Restore active workspace and active tab selection
    if (restoredSpaceIds.length > 0) {
      const targetSpaceIdx = Math.min(
        Math.max(0, session.active || 0),
        restoredSpaceIds.length - 1,
      );
      const targetSpaceId = restoredSpaceIds[targetSpaceIdx];
      if (targetSpaceId) {
        try {
          runCmd("space.select", { id: targetSpaceId });
        } catch {}
      } else {
        try {
          runCmd("space.select", { index: targetSpaceIdx });
        } catch {}
      }

      const activeWs = candidateWorkspaces[targetSpaceIdx];
      if (activeWs && Array.isArray(activeWs.tabs) && activeWs.tabs.length > 0) {
        const targetTabIdx = Math.min(
          Math.max(0, activeWs.active_tab || 0),
          activeWs.tabs.length - 1,
        );
        try {
          runCmd("tab.select", { index: targetTabIdx });
        } catch {}
      }
    }

    // Persist restore marker timestamp upon successful execution
    if (session.timestamp) {
      await setRestoreMarker(session.timestamp, options);
    }

    if (spacesRestored > 0) {
      notifyCmd({
        title: "Session Restore",
        body: `Restored ${spacesRestored} workspace(s) and ${tabsRestored} tab(s) from previous session.`,
        level: "info",
      });
    }

    return {
      success: true,
      spacesRestored,
      tabsRestored,
    };
  } catch (error) {
    console.error("session-restore: error during restoration", error);
    notifyCmd({
      title: "Session Restore Error",
      body: String(error?.message || error),
      level: "error",
    });
    return { success: false, spacesRestored, tabsRestored };
  }
}
