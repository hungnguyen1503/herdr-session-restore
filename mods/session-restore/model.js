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

const AGY_CONVERSATION_FLAGS = ["--conversation", "--resume", "-r"];
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const AGY_HISTORY_CACHE = { key: null, timestamp: 0, byWorkspace: new Map() };

/**
 * The agy conversation id carried by a saved value: a bare id, or a path to
 * the conversation file (`<id>.db`). Anything else is not resumable.
 *
 * @param {any} value
 * @returns {string|null}
 */
export function agyConversationId(value) {
  if (typeof value !== "string" || !value) return null;
  const match = UUID_RE.exec(value);
  return match ? match[0].toLowerCase() : null;
}

/**
 * The conversation id a running agy was started with (`--conversation <id>`,
 * `--resume <id>`, `-r <id>` or the `=` forms), or null.
 *
 * @param {any} argv
 * @returns {string|null}
 */
export function agyConversationFromArgv(argv) {
  if (!Array.isArray(argv)) return null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (typeof arg !== "string") continue;
    if (AGY_CONVERSATION_FLAGS.includes(arg)) {
      const id = agyConversationId(argv[i + 1]);
      if (id) return id;
    }
    const eq = /^(?:--conversation|--resume|-r)=(.+)$/.exec(arg);
    if (eq) {
      const id = agyConversationId(eq[1]);
      if (id) return id;
    }
  }
  return null;
}

/**
 * The command that brings an agy pane back: it continues its conversation when
 * the id is known and starts fresh only when it is not.
 *
 * @param {object|null} agentSession
 * @param {...any} argvSources Argv lists that may already carry the resume flag
 * @returns {string[]}
 */
export function agyLaunchArgv(agentSession, ...argvSources) {
  let id = agyConversationId(agentSession?.value);
  for (const argv of argvSources) {
    if (id) break;
    id = agyConversationFromArgv(argv);
  }
  return id ? ["agy", "--conversation", id] : ["agy"];
}

const AGY_HISTORY_TAIL_BYTES = 1024 * 1024;

/**
 * Reads agy's prompt history, newest entries last. The file grows past the
 * host's 1 MiB read ceiling, and a head slice would hand back the OLDEST
 * conversations as the latest, so read the tail when the runtime can seek and
 * refuse a whole-file read that came back short of the file's size.
 *
 * @param {string} file
 * @returns {Promise<string>}
 */
async function readAgyHistory(file) {
  if (typeof fs.open === "function" && typeof fs.stat === "function") {
    const size = (await fs.stat(file)).size;
    if (typeof size === "number" && size > AGY_HISTORY_TAIL_BYTES) {
      const handle = await fs.open(file, "r");
      try {
        const buffer = new Uint8Array(AGY_HISTORY_TAIL_BYTES);
        const { bytesRead } = await handle.read(buffer, 0, AGY_HISTORY_TAIL_BYTES, size - AGY_HISTORY_TAIL_BYTES);
        const tail = new TextDecoder().decode(buffer.subarray(0, bytesRead));
        return tail.slice(tail.indexOf("\n") + 1); // the first line is cut mid-entry
      } finally {
        await handle.close();
      }
    }
  }
  const text = String(await fs.readFile(file, "utf-8"));
  if (typeof fs.stat === "function") {
    const size = (await fs.stat(file)).size;
    if (typeof size === "number" && text.length < size / 2) {
      throw new Error("agy history read came back truncated");
    }
  }
  return text;
}

/**
 * Finds the agy conversation a pane was running from agy's own prompt
 * history, which records the workspace and conversation id of every prompt.
 * The newest conversation in the pane's folder that no other pane claimed wins.
 *
 * @param {{ cwd?: string }} target
 * @param {object} [options] homeDir, agyHistoryPath, claimedSessions, ttlMs, maxAgeMs, bypassCache
 * @returns {Promise<string|null>}
 */
export async function discoverAgySession(target, options = {}) {
  if (!target?.cwd) return null;
  let userHome = options.homeDir;
  if (!userHome) {
    try {
      if (typeof os.homedir === "function") userHome = os.homedir();
    } catch {}
  }
  const historyPath =
    options.agyHistoryPath || (userHome ? `${normalizePath(userHome)}/.gemini/antigravity-cli/history.jsonl` : "");
  if (!historyPath || typeof fs.readFile !== "function") return null;

  const now = Date.now();
  const ttlMs = options.ttlMs ?? 15000;
  if (options.bypassCache || AGY_HISTORY_CACHE.key !== historyPath || now - AGY_HISTORY_CACHE.timestamp >= ttlMs) {
    const byWorkspace = new Map();
    try {
      const text = await readAgyHistory(historyPath);
      for (const line of String(text).split("\n")) {
        if (!line || !line.includes("conversationId")) continue;
        let entry;
        try {
          entry = JSON.parse(line);
        } catch {
          continue;
        }
        const id = agyConversationId(entry?.conversationId);
        if (!id || typeof entry.workspace !== "string") continue;
        const key = normalizePath(entry.workspace).toLowerCase();
        const stamp = Number(entry.timestamp) || 0;
        const ids = byWorkspace.get(key) || new Map();
        if (stamp >= (ids.get(id) ?? -1)) ids.set(id, stamp);
        byWorkspace.set(key, ids);
      }
    } catch {
      // No history: the pane relaunches as a fresh agy
    }
    AGY_HISTORY_CACHE.key = historyPath;
    AGY_HISTORY_CACHE.timestamp = now;
    AGY_HISTORY_CACHE.byWorkspace = byWorkspace;
  }

  const ids = AGY_HISTORY_CACHE.byWorkspace.get(normalizePath(target.cwd).toLowerCase());
  if (!ids) return null;
  const claimed = options.claimedSessions instanceof Set ? options.claimedSessions : null;
  const cutoff = now - (options.maxAgeMs ?? 14 * 24 * 60 * 60 * 1000);
  const ordered = [...ids.entries()].filter(([, stamp]) => stamp >= cutoff).sort((a, b) => b[1] - a[1]);
  for (const [id] of ordered) {
    if (!claimed || !claimed.has(id)) return id;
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
    const argvSources = [terminal?.foreground?.argv, terminal?.argv, pane?.argv, agentEntry?.run];
    let id = null;
    for (const argv of argvSources) {
      id = agyConversationFromArgv(argv);
      if (id) break;
    }
    const cwd = pane?.cwd || terminal?.cwd || options?.cwd;
    if (!id && cwd && options?.discover !== false) {
      try {
        id = await discoverAgySession({ cwd }, options);
      } catch {
        // Fall back to a fresh agy
      }
    }
    return {
      source: "herdr:antigravity",
      agent: "antigravity",
      kind: "id",
      value: claim(id) || null,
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
    return agyLaunchArgv(agentSession, pane?.argv, terminal?.foreground?.argv);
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
 * Resolves the name slot of the workspace identity key: non-empty ONLY for
 * explicitly renamed spaces (live SpaceInfo.custom_name/named, or saved
 * workspace custom_name captured from a renamed space).
 *
 * Tab-level custom_name is deliberately not consulted: builds before this
 * fix persisted the pane's volatile OMP title into saved tabs' custom_name
 * while live TabInfo exposes no such field, and trusting it re-opened the
 * duplicate-space vector (a hot-reload restore created 4 duplicate spaces
 * from a title-polluted session.json).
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

  return "";
}

/**
 * Builds the stable idempotency key for a saved workspace or live space.
 *
 * Key: `${name}::${machine}::${identityCwd}` — a space's identity is its
 * space, not whichever program its first terminal happens to run and not
 * wherever that terminal cd'd. Measured live mismatches that the old
 * paneCwd/agentKind slots produced even after the title fix:
 *   - saved agent "antigravity" vs live "bash" (agy had not been started in
 *     the restored space yet — the agent only appears once agy runs);
 *   - saved agent "" vs live detectAgent returning the absolute nu.exe path;
 *   - paneCwd drifting after a terminal cd while the space folder held.
 * Agent kind and pane cwd are therefore dropped from the key entirely.
 *
 * Degenerate fallback chain for the identity slot, in order:
 *   1. normalized identity_cwd || folder;
 *   2. if empty: normalized cwd of the first pane (saved tab panes, or the
 *      live pane/terminal looked up via context);
 *   3. if still empty: a volatile tab title or pane label, as a last-resort
 *      handle so folder-less spaces do not all collapse together.
 *
 * Accepted consequence: two DIFFERENT unnamed spaces at the exact same
 * folder on the same machine collapse into one on capture. folder+machine
 * is the identity, this is intended (documented in README).
 *
 * @param {any} item - Saved workspace or live SpaceInfo
 * @param {object} [context] - Context with live panes, terminals, agentsList
 * @returns {string}
 */
export function getWorkspaceKey(item, context = {}) {
  if (!item || typeof item !== "object") return "";

  const name = resolveWorkspaceNameKey(item);
  const rawMachine = item.machine;
  const machine =
    rawMachine === null || rawMachine === undefined || rawMachine === ""
      ? ""
      : String(rawMachine).toLowerCase().trim();

  const rawIdentityCwd = item.identity_cwd || item.folder || "";
  let identityCwd = normalizePath(rawIdentityCwd).toLowerCase().replace(/\/+$/, "");

  const firstTab = Array.isArray(item.tabs) ? item.tabs[0] : null;

  // Step 2 of the degenerate chain: first pane cwd (saved record or live context).
  if (!identityCwd && firstTab) {
    if (firstTab.panes && typeof firstTab.panes === "object") {
      const pane1 = Array.isArray(firstTab.panes)
        ? firstTab.panes[0]
        : (firstTab.panes["1"] || Object.values(firstTab.panes)[0]);
      if (pane1?.cwd) {
        identityCwd = normalizePath(pane1.cwd).toLowerCase().replace(/\/+$/, "");
      }
    } else if (context.panes || context.terminals) {
      const panesList = Array.isArray(context.panes) ? context.panes : [];
      const termList = Array.isArray(context.terminals) ? context.terminals : [];
      const p = panesList.find((pane) => pane.tab === firstTab.id);
      const term = p?.terminal ? termList.find((t) => t.address === p.terminal) : null;
      if (p?.cwd || term?.cwd) {
        identityCwd = normalizePath(p?.cwd || term?.cwd).toLowerCase().replace(/\/+$/, "");
      }
    }
  }

  // Step 3 of the degenerate chain: volatile title handle, folder-less only.
  if (!identityCwd && firstTab) {
    const pane1 = firstTab.panes && typeof firstTab.panes === "object"
      ? (Array.isArray(firstTab.panes)
          ? firstTab.panes[0]
          : (firstTab.panes["1"] || Object.values(firstTab.panes)[0]))
      : null;
    const volatileName =
      (firstTab.name && typeof firstTab.name === "string" && !isIdleShell(firstTab.name) && firstTab.name !== "terminal"
        ? firstTab.name
        : null) ||
      (pane1?.label && typeof pane1.label === "string" && !isIdleShell(pane1.label) && pane1.label !== "terminal"
        ? pane1.label
        : null);
    if (volatileName) {
      identityCwd = cleanTitle(volatileName).toLowerCase();
    }
  }

  return [name, machine, identityCwd].join("::");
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
 * Indexes the OMP agent records of a previous capture by pane id, so a
 * capture that runs after the agent processes exited can keep them.
 *
 * @param {object|null} session
 * @returns {Map<string, { agent: string, agent_session: object, label: string|null }>}
 */
function indexCarriedAgents(session) {
  const index = new Map();
  for (const ws of session?.workspaces || []) {
    for (const tab of ws?.tabs || []) {
      for (const rec of Object.values(tab?.panes || {})) {
        const value = rec?.agent_session?.value;
        if (rec?.id && rec.agent === "omp" && typeof value === "string" && value) {
          index.set(String(rec.id), {
            agent: rec.agent,
            agent_session: rec.agent_session,
            label: rec.label || null,
          });
        }
      }
    }
  }
  return index;
}
/**
 * Captures OMP workers running as background terminals, whose parent links
 * and sessions are not represented by the workspace pane tree.
 */
async function captureBackgroundWorkers(
  terminals,
  terminalMap,
  agentMap,
  paneTerminalIds,
  paneSessions,
  options,
) {
  const sessionByAddress = new Map(paneSessions);
  const resolving = new Set();
  let complete = Boolean(options.previousSession);
  const previousByAddress = new Map();
  for (const previous of options.previousSession?.workers || []) {
    if (previous?.terminal_address) previousByAddress.set(previous.terminal_address, previous);
  }
  // The record saved for this terminal, provided it is still the same
  // incarnation (same start time, or same folder and run when the record
  // predates start times). Resolution is rebuilt from scratch on every save,
  // so a worker whose transcript can no longer be matched would otherwise be
  // demoted to an unverified record while it is still running.
  const previousRecord = (terminal) => {
    const previous = previousByAddress.get(terminal.address);
    if (!previous) return null;
    const folder = (value) => normalizePath(value || "").replace(/\/+$/, "").toLowerCase();
    if (folder(previous.cwd) !== folder(terminal.cwd)) return null;
    if (Number.isFinite(previous.created_ms) && Number.isFinite(terminal.created_ms)) {
      return previous.created_ms === terminal.created_ms ? previous : null;
    }
    const run = previous.labels?.["bunny.run"];
    const liveRun = terminal.labels?.["bunny.run"];
    return run && liveRun && run !== liveRun ? null : previous;
  };
  const resolveTerminal = async (address) => {
    if (sessionByAddress.has(address)) return sessionByAddress.get(address);
    if (resolving.has(address)) {
      complete = false;
      return null;
    }
    const terminal = terminalMap.get(address);
    if (!terminal) {
      complete = false;
      return null;
    }
    resolving.add(address);
    try {
      const agentKind = detectAgent(null, terminal, agentMap.get(address));
      if (agentKind !== "omp" && agentKind !== "antigravity") return null;
      const remote = address.includes("/");
      let agentSession = await resolveAgentSession(
        null,
        terminal,
        agentMap.get(address),
        agentKind,
        { ...options, discover: false },
      );
      // Transcripts and conversations live on this computer: a remote
      // worker is only resumable when its own argv names the session.
      if (!agentSession?.value && !remote) {
        if (agentKind === "omp") {
          // Terminal data never names a worker's session; recover it from the
          // transcript OMP created when this worker started.
          const found = await discoverWorkerSession(terminal, options);
          if (found) agentSession = { source: "herdr:omp", agent: "omp", kind: "path", value: found };
        } else {
          const id = await discoverAgySession({ cwd: terminal.cwd }, options).catch(() => null);
          if (id) agentSession = { source: "herdr:antigravity", agent: "antigravity", kind: "id", value: id };
        }
      }
      if (!agentSession?.value) {
        const previous = previousRecord(terminal);
        if (previous?.agent === agentKind && previous.agent_session?.value) agentSession = previous.agent_session;
      }
      if (!agentSession?.value) {
        complete = false;
        return null;
      }
      const record = {
        agent: agentKind,
        agent_session: agentSession,
        argv:
          agentKind === "omp"
            ? workerLaunchArgv(terminal, agentSession.value)
            : agyWorkerLaunchArgv(terminal, agentSession),
        cwd: terminal.cwd || "",
        label: resolveEffectiveLabel(null, terminal, agentMap.get(address)),
        labels: restorableLabels(terminal),
        die_with_parent: typeof terminal.die_with_parent === "boolean" ? terminal.die_with_parent : null,
        notify: typeof terminal.notify === "boolean" ? terminal.notify : null,
      };
      if (Number.isFinite(terminal.created_ms)) record.created_ms = terminal.created_ms;
      if (remote) record.machine = address.slice(0, address.indexOf("/"));
      sessionByAddress.set(address, record);
      return record;
    } finally {
      resolving.delete(address);
    }
  };

  const candidates = [];
  for (const terminal of terminals) {
    if (
      !terminal?.address ||
      paneTerminalIds.has(terminal.address) ||
      (terminal.state && terminal.state !== "live")
    ) continue;
    // A parentless terminal is a main agent only when Bunny labelled it one.
    if (!terminal.parent && terminal.labels?.["bunny.role"] !== "chief") continue;
    // Only agents with a resume handle (OMP, agy) are workers; a shell
    // started under a parent has nothing to resume.
    const agentKind = detectAgent(null, terminal, agentMap.get(terminal.address));
    if (agentKind !== "omp" && agentKind !== "antigravity") continue;
    const parent = terminal.parent ? await resolveTerminal(terminal.parent) : null;
    const worker = await resolveTerminal(terminal.address);
    let parentSession = parent?.agent_session?.value || null;
    if (!parentSession && terminal.parent) {
      const previous = previousRecord(terminal);
      if (previous?.parent_address === terminal.parent) parentSession = previous.parent_session || null;
    }
    const workerSession = worker?.agent_session?.value;
    if (!workerSession || (terminal.parent && !parentSession)) {
      complete = false;
      continue;
    }
    candidates.push({
      parent_address: terminal.parent || null,
      parent_session: parentSession,
      terminal_address: terminal.address,
      agent: worker.agent,
      agent_session: worker.agent_session,
      argv: worker.argv,
      cwd: worker.cwd,
      label: worker.label,
      labels: worker.labels,
      die_with_parent: worker.die_with_parent,
      notify: worker.notify,
      ...(worker.created_ms !== undefined ? { created_ms: worker.created_ms } : {}),
      ...(worker.machine ? { machine: worker.machine } : {}),
      ...(parent && Array.isArray(parent.argv) && parent.argv.length > 0
        ? {
            parent_record: {
              agent: parent.agent,
              agent_session: parent.agent_session,
              argv: parent.argv,
              cwd: parent.cwd,
              labels: parent.labels,
              die_with_parent: parent.die_with_parent,
              notify: parent.notify,
              ...(parent.machine ? { machine: parent.machine } : {}),
            },
          }
        : {}),
      restorable: true,
    });
  }

  // A prior record is settled when something certain accounts for it: its
  // terminal exited, was closed while this run watched it live, was replaced by
  // another session at the same address, or its session now runs in a pane.
  // Only an address that vanished with none of those (a reboot takes every
  // terminal at once) stays unresolved and is held for relaunch. Holding a
  // closed worker as well would bring it back at the next start.
  const isLive = (terminal) => !terminal.state || terminal.state === "live";
  const seenLive = options.seenLive instanceof Set ? options.seenLive : null;
  const listingHealthy = terminals.some((terminal) => terminal?.address && isLive(terminal));
  // A shutdown capture runs while terminals are being torn down: absence then
  // proves nothing.
  const watching = Boolean(seenLive) && listingHealthy && !options.carryAgents;
  const paneSessionKeys = new Set();
  for (const record of paneSessions.values()) {
    const value = record?.agent_session?.value;
    if (typeof value === "string" && value) paneSessionKeys.add(normalizePath(value).toLowerCase());
  }
  const candidateAddresses = new Set(candidates.map((worker) => worker.terminal_address));
  const isSettled = (previous) => {
    const value = previous?.agent_session?.value;
    if (typeof value === "string" && value && paneSessionKeys.has(normalizePath(value).toLowerCase())) return true;
    const address = previous?.terminal_address;
    if (!address) return false;
    const terminal = terminalMap.get(address);
    if (!terminal) return watching && seenLive.has(address);
    if (!isLive(terminal)) return true;
    return candidateAddresses.has(address);
  };
  for (const previous of options.previousSession?.workers || []) {
    if (!previous?.terminal_address) {
      complete = false;
      continue;
    }
    if (isSettled(previous)) continue;
    const terminal = terminalMap.get(previous.terminal_address);
    if (!terminal || (isLive(terminal) && !candidateAddresses.has(previous.terminal_address))) {
      complete = false;
    }
  }

  // Session paths are payload, not terminal identity. If a path maps to
  // multiple live identities, omit those links rather than guessing.
  const uniqueCountBy = (items, value, identity) => {
    const groups = new Map();
    for (const item of items) {
      const key = value(item);
      if (!groups.has(key)) groups.set(key, new Set());
      groups.get(key).add(identity(item));
    }
    return groups;
  };
  const sessionAddresses = uniqueCountBy(
    candidates.flatMap((worker) => [
      ...(worker.parent_session
        ? [{ session: worker.parent_session, address: worker.parent_address }]
        : []),
      { session: worker.agent_session.value, address: worker.terminal_address },
    ]),
    (entry) => normalizePath(entry.session).toLowerCase(),
    (entry) => entry.address,
  );
  const workers = [];
  const seenAddresses = new Set();
  for (const worker of candidates) {
    if (
      (worker.parent_session &&
        sessionAddresses.get(normalizePath(worker.parent_session).toLowerCase()).size > 1) ||
      sessionAddresses.get(normalizePath(worker.agent_session.value).toLowerCase()).size > 1 ||
      seenAddresses.has(worker.terminal_address)
    ) {
      complete = false;
      continue;
    }
    seenAddresses.add(worker.terminal_address);
    workers.push(worker);
  }
  const capturedWorkerSessions = new Set(
    workers.map((worker) => normalizePath(worker.agent_session?.value || "").toLowerCase()).filter(Boolean),
  );
  // Sessions of prior records dropped for certain, so the save guard does not
  // read their absence as a lost worker.
  const closed = [];
  const settle = (previous) => {
    const value = previous?.agent_session?.value;
    if (typeof value === "string" && value) closed.push(value);
  };
  const heldAt = Date.now();
  const heldByAddress = new Map();
  for (const previous of options.previousSession?.workers || []) {
    const value = previous?.agent_session?.value;
    const key = typeof value === "string" && value ? normalizePath(value).toLowerCase() : null;
    if (key && capturedWorkerSessions.has(key)) continue;
    if (isSettled(previous)) {
      settle(previous);
      continue;
    }
    // A held record is the only trace of a worker the host no longer lists
    // (it died with a reboot): restore relaunches it. It is forgotten once it
    // has stayed unverified for HELD_WORKER_MAX_AGE_MS, so workers that ended
    // long ago are not resurrected on every start.
    const heldSince = Number.isFinite(previous.held_since) ? previous.held_since : heldAt;
    if (heldAt - heldSince > HELD_WORKER_MAX_AGE_MS) {
      settle(previous);
      continue;
    }
    complete = false;
    const record = { ...previous, restorable: false, held_since: heldSince };
    // One terminal runs one session at a time: of several records held for the
    // same address (an agy conversation switched while it ran), the most
    // recently held one is the session that was live last.
    const address = previous.terminal_address;
    const earlier = address ? heldByAddress.get(address) : null;
    if (earlier) {
      if (heldSince < earlier.held_since) {
        settle(previous);
        continue;
      }
      settle(earlier);
      workers[workers.indexOf(earlier)] = record;
    } else {
      workers.push(record);
    }
    if (address) heldByAddress.set(address, record);
    if (key) capturedWorkerSessions.add(key);
  }
  if (seenLive && listingHealthy && !options.carryAgents) {
    for (const terminal of terminals) {
      if (terminal?.address && isLive(terminal)) seenLive.add(terminal.address);
    }
  }
  return { workers, complete, closed };
}

const RESTORE_LABEL_SKIP = /^(herdr\.|session-restore\.)|^where$/;

/**
 * Labels worth carrying over a relaunch (Bunny's bunny.* ownership keys and
 * anything else a launcher set). Host-owned herdr.* labels, the derived
 * `where` label and this mod's own bookkeeping labels are regenerated.
 *
 * @param {any} terminal
 * @returns {Record<string, string>|null}
 */
export function restorableLabels(terminal) {
  const out = {};
  const labels = terminal?.labels;
  if (labels && typeof labels === "object") {
    for (const [key, value] of Object.entries(labels)) {
      if (key && typeof value === "string" && !RESTORE_LABEL_SKIP.test(key)) out[key] = value;
    }
  }
  return Object.keys(out).length > 0 ? out : null;
}

/**
 * Relaunch argv for an OMP terminal: its own flags (model, config,
 * extensions, approval mode) with the session to resume inserted, so the
 * agent comes back configured as it was and in its own session.
 *
 * @param {any} terminal
 * @param {string} sessionPath
 * @returns {string[]}
 */
export function workerLaunchArgv(terminal, sessionPath) {
  const isOmp = (argv) =>
    Array.isArray(argv) && argv.length > 0 && /(^|[\\/])omp(\.exe)?$/i.test(String(argv[0]));
  const source = isOmp(terminal?.argv) ? terminal.argv : isOmp(terminal?.foreground?.argv) ? terminal.foreground.argv : null;
  const rest = [];
  const args = source ? source.slice(1) : [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--restore" || arg === "--resume") {
      i++;
      continue;
    }
    if (typeof arg === "string" && (arg.startsWith("--restore=") || arg.startsWith("--resume="))) continue;
    rest.push(arg);
  }
  return ["omp", "--restore", sessionPath, ...rest];
}

/** How long an unverified worker record is kept before it is forgotten. */
export const HELD_WORKER_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Relaunch argv for an agy worker: its own flags (model, permissions) with
 * the conversation to resume, so the agent returns configured as it was.
 *
 * @param {any} terminal
 * @param {{ value?: string|null }|null} agentSession
 * @returns {string[]}
 */
export function agyWorkerLaunchArgv(terminal, agentSession) {
  const isAgy = (argv) =>
    Array.isArray(argv) && argv.length > 0 && /(^|[\\/])agy(\.exe)?$/i.test(String(argv[0]));
  const source = isAgy(terminal?.argv) ? terminal.argv : isAgy(terminal?.foreground?.argv) ? terminal.foreground.argv : null;
  const id = agyConversationId(agentSession?.value);
  const rest = [];
  const args = source ? source.slice(1) : [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (AGY_CONVERSATION_FLAGS.includes(arg)) {
      i++;
      continue;
    }
    if (typeof arg === "string" && /^(?:--conversation|--resume|-r)=/.test(arg)) continue;
    rest.push(arg);
  }
  return ["agy", ...(id ? ["--conversation", id] : []), ...rest];
}

const WORKER_SESSION_BEFORE_MS = 5000;
const WORKER_SESSION_AFTER_MS = 120000;
const WORKER_SESSION_CACHE = new Map();
const WORKER_SESSION_TTL_MS = 60000;

function sessionFileTimestamp(name) {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z_/.exec(name);
  return m ? Date.parse(`${m[1]}T${m[2]}:${m[3]}:${m[4]}.${m[5]}Z`) : NaN;
}

/**
 * Finds the session transcript of a background OMP worker. Core terminal data
 * never exposes it for a worker launched without --restore, but OMP names the
 * transcript after its start time, so the one created right after the
 * terminal started, in the worker's cwd, is the worker's. Without a start time
 * only a unique title match is accepted.
 *
 * @param {any} terminal
 * @param {object} [options]
 * @returns {Promise<string|null>}
 */
export async function discoverWorkerSession(terminal, options = {}) {
  const cwd = terminal?.cwd || terminal?.last_cwd;
  if (!cwd) return null;
  const created = [terminal.created_ms, terminal.created].find((value) => Number.isFinite(value));
  const cacheKey = `${options.sessionsDir || options.homeDir || ""}|${terminal.address}|${created ?? ""}`;
  const claimed = options.claimedSessions instanceof Set ? options.claimedSessions : null;
  const isClaimed = (p) => Boolean(claimed && claimed.has(normalizePath(p).toLowerCase()));
  const claim = (p) => {
    if (claimed) claimed.add(normalizePath(p).toLowerCase());
    return p;
  };
  const now = Date.now();
  const cached = WORKER_SESSION_CACHE.get(cacheKey);
  if (cached && now - cached.at < (options.ttlMs ?? WORKER_SESSION_TTL_MS) && !isClaimed(cached.path)) {
    return claim(cached.path);
  }

  let userHome = options.homeDir;
  if (!userHome) {
    try {
      userHome = os.homedir();
    } catch {}
  }
  const baseSessionsDir = options.sessionsDir || (userHome ? `${normalizePath(userHome)}/.omp/agent/sessions` : "");
  const slug = getOmpSessionSlug(cwd, userHome);
  if (!baseSessionsDir || !slug) return null;
  const dir = path.join(baseSessionsDir, slug);
  let entries;
  try {
    entries = await fs.readdir(dir);
  } catch {
    return null;
  }
  const files = entries.filter((f) => f.endsWith(".jsonl")).sort((a, b) => b.localeCompare(a));
  const target = { cwd, title: terminal.title };
  let pick = null;

  if (created !== undefined) {
    const candidates = files
      .map((file) => ({ file, delta: sessionFileTimestamp(file) - created }))
      .filter((c) => c.delta >= -WORKER_SESSION_BEFORE_MS && c.delta <= WORKER_SESSION_AFTER_MS)
      .sort((a, b) => Math.abs(a.delta) - Math.abs(b.delta));
    for (const candidate of candidates) {
      const full = normalizePath(path.join(dir, candidate.file));
      if (isClaimed(full)) continue;
      const header = parseOmpSessionHeader(await readSessionHead(full, options.chunkSize ?? 4096));
      if (scoreOmpSessionMatch(header, target).score > 0) {
        pick = full;
        break;
      }
    }
  } else {
    let best = null;
    let tied = false;
    for (const file of files.slice(0, options.maxFiles ?? 20)) {
      const full = normalizePath(path.join(dir, file));
      if (isClaimed(full)) continue;
      const header = parseOmpSessionHeader(await readSessionHead(full, options.chunkSize ?? 4096));
      const match = scoreOmpSessionMatch(header, target);
      if (!match.titleMatched || match.score < 150) continue;
      if (!best || match.score > best.score) {
        best = { full, score: match.score };
        tied = false;
      } else if (match.score === best.score) {
        tied = true;
      }
    }
    if (best && !tied) pick = best.full;
  }

  if (!pick) return null;
  WORKER_SESSION_CACHE.set(cacheKey, { path: pick, at: now });
  return claim(pick);
}

/**
 * Keeps tabs whose terminal still runs after the host dropped their pane.
 * While the app tears down, panes disappear one by one although the
 * terminals live on; capturing that would shrink the saved session to
 * whatever pane died last. A terminal that is gone (finished, killed) is a
 * deliberate close and is not carried.
 *
 * @param {object[]} workspaces captured workspaces, extended in place
 * @param {object|null} previous last saved session
 * @param {Map<string, any>} terminalMap
 * @param {Set<string>} paneTerminalIds extended with carried terminals
 * @param {Map<string, object>} paneSessions extended with carried pane records
 */
function carryLivePanes(workspaces, previous, terminalMap, paneTerminalIds, paneSessions, { carryAgents = false } = {}) {
  // Carrying is teardown-only. While the app runs the host's tab list is the
  // truth: a tab missing from it was closed, even when its terminal lives on
  // (core keeps it). Carrying it from the previous save resurrected closed tabs
  // on every save, and each carried copy was then carried again.
  if (!carryAgents) return;
  const isLive = (address) => {
    const terminal = terminalMap.get(address);
    return Boolean(terminal) && (!terminal.state || terminal.state === "live");
  };
  // A session already shown by a captured pane (or by an earlier carried tab)
  // is the same conversation: a second tab for it is a stale duplicate.
  const claimedSessions = new Set();
  for (const rec of paneSessions.values()) {
    if (rec?.agent_session?.value) claimedSessions.add(sessionKey(rec.agent_session.value));
  }
  const clone = (value) => JSON.parse(JSON.stringify(value));
  for (const prevWs of previous?.workspaces || []) {
    if (!prevWs?.id) continue;
    let ws = workspaces.find((candidate) => candidate.id === prevWs.id);
    const prevTabs = prevWs.tabs || [];
    for (let tIdx = 0; tIdx < prevTabs.length; tIdx++) {
      const prevTab = prevTabs[tIdx];
      if (!prevTab?.id || ws?.tabs.some((tab) => tab.id === prevTab.id)) continue;
      const entries = Object.entries(prevTab.panes || {});
      const kept = entries.filter(
        ([, rec]) =>
          rec?.terminal &&
          !paneTerminalIds.has(rec.terminal) &&
          isLive(rec.terminal) &&
          !(rec.agent_session?.value && claimedSessions.has(sessionKey(rec.agent_session.value))),
      );
      if (kept.length === 0) continue;
      let tab;
      if (kept.length === entries.length) {
        tab = clone(prevTab);
      } else {
        tab = {
          ...clone({ ...prevTab, panes: undefined, layout: undefined }),
          layout: { Pane: 1 },
          panes: Object.fromEntries(kept.map(([, rec], i) => [String(i + 1), clone(rec)])),
          focused: 1,
          root_pane: 1,
        };
      }
      if (!ws) {
        ws = { ...clone({ ...prevWs, tabs: undefined }), tabs: [], active_tab: 0 };
        workspaces.push(ws);
      }
      const at = Math.min(tIdx, ws.tabs.length);
      ws.tabs.splice(at, 0, tab);
      for (const rec of Object.values(tab.panes)) {
        paneTerminalIds.add(rec.terminal);
        paneSessions.set(rec.terminal, rec);
        if (rec.agent_session?.value) claimedSessions.add(sessionKey(rec.agent_session.value));
      }
    }
  }
}

// A pane the host launched through a shell wrapper carries the agent command
// as ONE argument: pwsh -NoExit -Command "& 'omp' '--restore' 'C:/x/s.jsonl'".
const SHELL_RESUME_PATTERN = /--(?:restore|resume)['"]?\s+(?:'([^']+)'|"([^"]+)"|(\S+))/;

function terminalSessionPath(terminal) {
  if (typeof terminal?.agent_session?.value === "string") return terminal.agent_session.value;
  for (const argv of [terminal?.foreground?.argv, terminal?.argv]) {
    if (!Array.isArray(argv)) continue;
    const resumeIdx = argv.findIndex((arg) => arg === "--restore" || arg === "--resume");
    if (resumeIdx !== -1 && typeof argv[resumeIdx + 1] === "string") return argv[resumeIdx + 1];
    const pathArg = argv.find((arg) => typeof arg === "string" && arg.endsWith(".jsonl"));
    if (pathArg) return pathArg;
    for (const arg of argv) {
      if (typeof arg !== "string" || !arg.includes(" ")) continue;
      const wrapped = SHELL_RESUME_PATTERN.exec(arg);
      const value = wrapped && (wrapped[1] || wrapped[2] || wrapped[3]);
      if (value && value.endsWith(".jsonl")) return value;
    }
  }
  return null;
}

const AGY_WRAPPED_PATTERN =
  /(?:--conversation|--resume|-r)(?:=|['"]?\s+)['"]?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i;

/**
 * Comparable identity of a saved or live session: OMP transcripts by
 * normalized path, agy conversations by id.
 *
 * @param {string|null|undefined} value
 * @returns {string}
 */
function sessionKey(value) {
  if (typeof value !== "string" || !value) return "";
  const id = /[\\/]/.test(value) ? null : agyConversationId(value);
  return id ? `agy:${id}` : normalizePath(value).toLowerCase();
}

/** sessionKey of the session a live terminal runs, from its report or argv; "" when unknown. */
function terminalSessionKey(terminal) {
  const sessionPath = terminalSessionPath(terminal);
  if (sessionPath) return sessionKey(sessionPath);
  for (const argv of [terminal?.foreground?.argv, terminal?.argv]) {
    const id = agyConversationFromArgv(argv);
    if (id) return sessionKey(id);
    if (!Array.isArray(argv)) continue;
    for (const arg of argv) {
      if (typeof arg !== "string" || !arg.includes(" ")) continue;
      const wrapped = AGY_WRAPPED_PATTERN.exec(arg);
      if (wrapped) return sessionKey(wrapped[1]);
    }
  }
  return "";
}

function sessionIdentity(path) {
  return typeof path === "string" && path ? normalizePath(path).toLowerCase() : "";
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

  // Only set for a final-shutdown capture (options.carryAgents): live detection
  // then runs after the agent processes are gone and would drop every agent.
  const carriedAgents = options.carryAgents
    ? indexCarriedAgents(options.previousSession)
    : new Map();
  const paneTerminalIds = new Set();
  const paneSessions = new Map();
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
          if (p.terminal) paneTerminalIds.add(p.terminal);
          let agentKind = detectAgent(p, term, agentEntry);
          let agentSession = await resolveAgentSession(p, term, agentEntry, agentKind, paneOptions);
          const paneKey = p.pane || p.id;
          const carried = !agentKind && paneKey ? carriedAgents.get(String(paneKey)) : null;
          if (carried) {
            agentKind = carried.agent;
            agentSession = carried.agent_session;
            claimedSessions.add(normalizePath(agentSession.value).toLowerCase());
          }
          const argv = resolveEffectiveArgv(p, term, agentKind, agentSession);
          const cwd = p.cwd || term?.cwd || space.folder || "";
          const liveLabel = resolveEffectiveLabel(p, term, agentEntry);
          const label = carried?.label && (liveLabel === "terminal" || isIdleShell(liveLabel))
            ? carried.label
            : liveLabel;

          paneRecords[numStr] = {
            id: p.pane || p.id,
            cwd,
            label,
            argv,
            terminal: p.terminal,
            labels: restorableLabels(term),
            branch: p.branch || term?.branch || null,
            status: p.status || term?.status || null,
            app: agentKind || p.app || term?.report?.app || null,
            program: p.program?.name || term?.program?.name || (agentKind ? { name: agentKind } : null),
            agent: agentKind,
            agent_session: agentSession,
            focused: Boolean(p.focused),
            zoomed: Boolean(p.zoomed),
          };
          if (p.terminal) paneSessions.set(p.terminal, paneRecords[numStr]);

          if (p.focused) {
            focusedPaneNum = pIdx + 1;
          }
          nextPaneNum = Math.max(nextPaneNum, pIdx + 2);
        }
      }

      // Only a genuinely renamed tab is user-owned. Storing the pane label
      // here leaked volatile OMP titles into session files, which fed the
      // duplicate-space key bug; the label already lives in
      // paneRecords, so nothing is lost.
      const customName = tab.named ? tab.name : null;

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
  carryLivePanes(workspaces, options.previousSession, terminalMap, paneTerminalIds, paneSessions, {
    carryAgents: Boolean(options.carryAgents),
  });
  const workerCapture = await captureBackgroundWorkers(
    terminals,
    terminalMap,
    agentMap,
    paneTerminalIds,
    paneSessions,
    paneOptions,
  );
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
    workers: workerCapture.workers,
    workers_complete: workerCapture.complete,
    workers_closed: workerCapture.closed,
    active: activeIndex,
    selected: activeIndex,
    sidebar_width: null,
    sidebar_section_split: null,
    collapsed_space_keys: [],
    timestamp: Date.now(),
  };
}

/**
 * Counts the panes of a session and the subset that carries a resumable agent session.
 *
 * @param {object|null} session
 * @returns {{ panes: number, paneAgentSessions: number, workerSessions: number, agentSessions: number }}
 */
export function countSessionPanes(session) {
  let panes = 0;
  let paneAgentSessions = 0;
  let workerSessions = 0;
  for (const ws of session?.workspaces || []) {
    for (const tab of ws?.tabs || []) {
      for (const rec of Object.values(tab?.panes || {})) {
        panes++;
        if (rec?.agent_session?.value) paneAgentSessions++;
      }
    }
  }
  for (const worker of session?.workers || []) {
    if (worker?.agent_session?.value) workerSessions++;
  }
  return { panes, paneAgentSessions, workerSessions, agentSessions: paneAgentSessions + workerSessions };
}

/**
 * Counts the panes of a saved session that are supposed to run an agent.
 * A pane counts even when its agent_session is missing, because the
 * relaunch argv ("omp", "agy") is still enough to bring it back.
 *
 * @param {object|null} session
 * @returns {number}
 */
export function countAgentPanes(session) {
  let agents = 0;
  for (const ws of session?.workspaces || []) {
    for (const tab of ws?.tabs || []) {
      for (const rec of Object.values(tab?.panes || {})) {
        const prog = rec?.agent === "omp" || rec?.agent === "antigravity"
          ? rec.agent
          : agentProgramFromArgv(rec?.argv);
        if (prog) agents++;
      }
    }
  }
  return agents;
}

/**
 * Counts the live panes that currently run an agent program.
 *
 * @param {{ panes?: any[], terminals?: any[], agents?: any[] }} context
 * @returns {number}
 */
export function countLiveAgents(context = {}) {
  const panesList = Array.isArray(context.panes) ? context.panes : [];
  const termList = Array.isArray(context.terminals) ? context.terminals : [];
  const agentList = Array.isArray(context.agents) ? context.agents : [];
  let agents = 0;
  for (const p of panesList) {
    const term = p?.terminal ? termList.find((t) => t.address === p.terminal) : null;
    const ag = p?.terminal ? agentList.find((a) => a.address === p.terminal) : null;
    if (agentProgramFromDetected(detectAgent(p, term, ag))) agents++;
  }
  return agents;
}

/**
 * Decides whether a capture may replace the last good save.
 * - While a restore is pending nothing is saved: the host is empty or half-built.
 * - Within the grace window after a restore, a capture with fewer panes or agent
 *   sessions than the last good save is held: restored panes launch after the
 *   restore returns, so an early capture sees shells.
 * - After the grace window the same reduction is still held when every pane
 *   survived: an agent that died inside a pane that is still there is a crash or
 *   a power cycle, not a user closing work, and the saved resume paths are the
 *   only record the mod can restore from. Panes that went away are deliberate,
 *   so that capture saves and the close persists.
 * - That hold is bounded: once the loss has stood for agentLossHoldMs the capture
 *   saves anyway, so a pane the user really did reduce to a shell cannot pin a
 *   stale session forever.
 *
 * @param {{ capture: object, lastGood: object|null, restoring: boolean, graceUntil: number, now: number, agentLossSince?: number|null, agentLossHoldMs?: number }} input
 * @returns {{ save: boolean, reason: string }}
 */
export function decideSessionSave({
  capture,
  lastGood,
  restoring,
  graceUntil,
  now,
  agentLossSince = null,
  agentLossHoldMs = AGENT_LOSS_HOLD_MS,
}) {
  if (restoring) return { save: false, reason: "restore-pending" };
  if (!lastGood) return { save: true, reason: "settled" };
  // Closed or replaced workers are accounted for; only a vanished one with no
  // such evidence counts as a loss.
  const currentWorkerSessions = new Set(
    [
      ...(Array.isArray(capture?.workers) ? capture.workers.map((worker) => worker?.agent_session?.value) : []),
      ...(Array.isArray(capture?.workers_closed) ? capture.workers_closed : []),
    ]
      .filter((value) => typeof value === "string" && value)
      .map((value) => normalizePath(value).toLowerCase()),
  );
  const unresolvedWorkerLoss = (lastGood.workers || []).some((worker) => {
    const value = worker?.agent_session?.value;
    return typeof value === "string" && value &&
      !currentWorkerSessions.has(normalizePath(value).toLowerCase());
  });
  if (unresolvedWorkerLoss && capture.workers_complete !== true) {
    return { save: false, reason: "workers-unresolved" };
  }
  const next = countSessionPanes(capture);
  const prev = countSessionPanes(lastGood);
  const panesSurvived = next.panes >= prev.panes;
  if (next.paneAgentSessions < prev.paneAgentSessions && panesSurvived) {
    const since = typeof agentLossSince === "number" ? agentLossSince : now;
    if (now - since < agentLossHoldMs) {
      return {
        save: false,
        reason: now >= graceUntil ? "agent-lost" : "degraded-during-grace",
        agentLost: true,
      };
    }
    return { save: true, reason: "agent-lost-settled", agentLost: true };
  }
  if (now >= graceUntil) return { save: true, reason: "settled" };
  if (next.panes < prev.panes) return { save: false, reason: "degraded-during-grace" };
  return { save: true, reason: "grace-ok" };
}

/**
 * Picks the live background OMP workers whose loss a power cycle would make
 * permanent. Core recovers only terminals with its keep flag set, and
 * workers started with `hc run --bg --parent` do not carry it: after a reboot
 * the chief comes back in place while every worker (and every chained worker
 * under a worker) ends as host_shutdown. Panes are already kept by the host,
 * remote terminals belong to their own core, and non-agent children would
 * only come back as empty shells, so none of those are selected.
 *
 * @param {any[]} terminals
 * @param {any[]} panes
 * @param {any[]} agentsList
 * @param {Set<string>} [skip] addresses already armed or given up on
 * @returns {string[]}
 */
export function selectWorkersToKeep(terminals, panes = [], agentsList = [], skip = new Set()) {
  const paneTerminals = new Set();
  for (const pane of Array.isArray(panes) ? panes : []) {
    if (pane?.terminal) paneTerminals.add(pane.terminal);
  }
  const agentMap = new Map();
  for (const agent of Array.isArray(agentsList) ? agentsList : []) {
    if (agent?.address) agentMap.set(agent.address, agent);
  }
  const selected = [];
  for (const terminal of Array.isArray(terminals) ? terminals : []) {
    const address = terminal?.address;
    if (typeof address !== "string" || !address || address.includes("/")) continue;
    if (!terminal.parent || terminal.keep === true) continue;
    if (terminal.state && terminal.state !== "live") continue;
    if (paneTerminals.has(address) || skip.has(address)) continue;
    if (detectAgent(null, terminal, agentMap.get(address)) !== "omp") continue;
    selected.push(address);
  }
  return selected;
}

/** Failed `hc keep` attempts per worker before it is left alone. */
export const WORKER_KEEP_MAX_FAILURES = 3;

/**
 * Arms core keep on live background OMP workers so core recovers them in place
 * (same address, same parent, its own resume command) after a power cycle.
 * Idempotent: addresses in `state.armed` are never touched again, and a worker
 * that keeps failing is abandoned after WORKER_KEEP_MAX_FAILURES attempts.
 *
 * @param {{ terminals: any[], panes?: any[], agents?: any[], hc: (args: string[]) => Promise<{ code: number, stderr?: string }>, state: { armed: Set<string>, failures: Map<string, number> } }} input
 * @returns {Promise<string[]>} addresses armed by this call
 */
export async function armWorkerKeep({ terminals, panes = [], agents = [], hc, state }) {
  if (typeof hc !== "function") return [];
  const skip = new Set(state.armed);
  for (const [address, count] of state.failures) {
    if (count >= WORKER_KEEP_MAX_FAILURES) skip.add(address);
  }
  const armed = [];
  for (const address of selectWorkersToKeep(terminals, panes, agents, skip)) {
    try {
      const result = await hc(["keep", address]);
      if (result?.code === 0) {
        state.armed.add(address);
        state.failures.delete(address);
        armed.push(address);
        continue;
      }
      console.warn("session-restore: hc keep failed for worker", address, result?.stderr || result?.code);
    } catch (error) {
      console.warn("session-restore: hc keep failed for worker", address, error);
    }
    state.failures.set(address, (state.failures.get(address) || 0) + 1);
  }
  return armed;
}

/**
 * Adds the detail the brief terminal listing may lack (argv, labels, start
 * time, parent policy) from `hc get`, which is what worker capture and label
 * restore depend on. Fields the host already reports win. Without `hc` (final
 * shutdown capture, which must not wait on core) only details cached by an
 * earlier call are merged.
 *
 * @param {any[]} terminals
 * @param {{ hc?: Function|null, cache: Map<string, object>, timeoutMs?: number }} options
 * @returns {Promise<any[]>}
 */
export async function enrichTerminals(terminals, { hc, cache, timeoutMs = 5000 }) {
  const complete = (t) => t.labels && Array.isArray(t.argv) && Number.isFinite(t.created_ms);
  const fetchDetail = async (address) => {
    try {
      const result = await withTimeout(hc(["get", address, "--json"]), timeoutMs, `hc get ${address}`);
      if (result?.code !== 0) return;
      const detail = JSON.parse(result.stdout);
      if (detail && typeof detail === "object") cache.set(address, detail);
    } catch (error) {
      console.warn("session-restore: hc get failed for", address, error);
    }
  };
  const wanted = (terminals || []).filter(
    (t) => t?.address && !String(t.address).includes("/") && (!t.state || t.state === "live") && !complete(t),
  );
  if (typeof hc === "function") await Promise.all(wanted.map((t) => fetchDetail(t.address)));
  const live = new Set((terminals || []).map((t) => t?.address));
  for (const address of [...cache.keys()]) if (!live.has(address)) cache.delete(address);
  return (terminals || []).map((t) => {
    const detail = t?.address ? cache.get(t.address) : null;
    return detail && !complete(t) ? { ...detail, ...t } : t;
  });
}

let timerHost = null;

/**
 * Registers the host's cx.timer. The herdr shell has no setTimeout, so every
 * delay and deadline in this module goes through here; the global is only a
 * fallback for runtimes (tests) that have one.
 *
 * @param {{ after: (ms: number, handler: () => void) => { cancel?: () => void } }|null} timer
 */
export function setTimerHost(timer) {
  timerHost = timer && typeof timer.after === "function" ? timer : null;
}

function scheduleAfter(ms, handler) {
  if (timerHost) {
    const task = timerHost.after(ms, () => handler());
    return () => {
      try {
        task?.cancel?.();
      } catch {}
    };
  }
  if (typeof setTimeout === "function") {
    const id = setTimeout(handler, ms);
    return () => clearTimeout(id);
  }
  throw new Error("session-restore: no timer available; register cx.timer with setTimerHost");
}

/**
 * @param {number} ms
 * @returns {Promise<void>}
 */
export function sleep(ms) {
  return new Promise((resolve) => {
    scheduleAfter(ms, resolve);
  });
}

/**
 * Rejects when a host call does not settle in time, so one stalled call
 * cannot pin an entire lifecycle step.
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {string} label
 * @returns {Promise<T>}
 */
export function withTimeout(promise, ms, label) {
  let cancel = () => {};
  const timeout = new Promise((_, reject) => {
    cancel = scheduleAfter(ms, () => reject(new Error(`${label} timed out after ${ms}ms`)));
  });
  return Promise.race([promise, timeout]).finally(() => cancel());
}

/**
 * Loads the saved session, retrying while the load stalls or throws. Startup
 * holds every save until this returns, so a load that never settles would
 * leave the whole run unsaved; retrying keeps the hold self-healing instead
 * of pinning it, and never saves over the last good session in the meantime.
 *
 * @param {() => Promise<any>} load
 * @param {{ timeoutMs?: number, retryMs?: number, onFailure?: (attempt: number, error: any) => void }} [options]
 * @returns {Promise<any>} whatever `load` resolves with, once it settles
 */
export async function loadSessionWithRetry(load, options = {}) {
  const timeoutMs = options.timeoutMs ?? 30000;
  const retryMs = options.retryMs ?? 30000;
  for (let attempt = 1; ; attempt++) {
    try {
      return await withTimeout(Promise.resolve().then(load), timeoutMs, "loadSession");
    } catch (error) {
      if (typeof options.onFailure === "function") options.onFailure(attempt, error);
      await sleep(retryMs);
    }
  }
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
      return agyLaunchArgv(agentSession, pane.argv);
    }
  }

  if (pane.agent === "omp" || pane.app === "omp") {
    if (Array.isArray(pane.argv) && (pane.argv.includes("--restore") || pane.argv.includes("--resume"))) {
      return pane.argv;
    }
    return ["omp"];
  }

  if (pane.agent === "antigravity" || pane.app === "antigravity" || pane.agent === "agy" || pane.app === "agy") {
    return agyLaunchArgv(null, pane.argv);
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
  // The mod's own saves always say whether their worker list is complete and
  // are the newest word on which workers exist: a snapshot only seeds a file
  // that carries no worker ledger (rewritten by the app), or an older snapshot
  // would bring back workers closed since.
  if (Array.isArray(snapshot.workers) && typeof result.workers_complete !== "boolean") {
    const workers = Array.isArray(result.workers) ? result.workers : [];
    const workerIdentity = (worker) => {
      const value = worker?.agent_session?.value;
      if (typeof value === "string" && value) return `session:${normalizePath(value).toLowerCase()}`;
      if (worker?.terminal_address) return `terminal:${worker.terminal_address}`;
      return null;
    };
    const seenWorkers = new Set();
    for (const worker of workers) {
      const key = workerIdentity(worker);
      if (key) seenWorkers.add(key);
    }
    for (const worker of snapshot.workers) {
      const key = workerIdentity(worker);
      if (key && seenWorkers.has(key)) continue;
      workers.push(key && key.startsWith("terminal:")
        ? worker
        : { ...worker, restorable: false });
      if (key) seenWorkers.add(key);
    }
    result.workers = workers;
  }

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
            p.argv = agyLaunchArgv(p.agent_session);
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
// How long a capture that kept every pane but lost an agent's session is held
// before it is written anyway (crash, power cycle, or a real close to a shell).
export const AGENT_LOSS_HOLD_MS = 15 * 60 * 1000;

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
  const previousMarker =
    typeof options.appliedWorkers !== "number" ? await getRestoreMarker(options) : null;
  const previousAppliedWorkers = [previousMarker, inMemoryRestoreMarker].find(
    (candidate) =>
      candidate &&
      (candidate.sessionTimestamp === ts || candidate.appliedTimestamp === ts) &&
      typeof candidate.appliedWorkers === "number",
  )?.appliedWorkers;
  const marker = {
    appliedTimestamp: ts,
    sessionTimestamp: ts,
    restoredAt: Date.now(),
    version: 1,
  };
  // appliedWorkspaces records how many workspaces this session carried when
  // it was marked applied. isRestoreNeeded only honours the empty-host
  // escape for markers that recorded it, so a marker written by hand or by
  // an older build cannot be second-guessed into a duplicate restore storm.
  if (typeof options.appliedWorkspaces === "number") {
    marker.appliedWorkspaces = options.appliedWorkspaces;
  }
  if (typeof options.appliedWorkers === "number") {
    marker.appliedWorkers = options.appliedWorkers;
  } else if (typeof previousAppliedWorkers === "number") {
    marker.appliedWorkers = previousAppliedWorkers;
  }
  // Workers still waiting for their parent; retried by later starts without a tab pass.
  if (Array.isArray(options.pendingWorkers)) {
    marker.pendingWorkers = options.pendingWorkers;
  }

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
    // Every save after an applied restore carries a later timestamp for the
    // same host, so the clock says nothing here: the live checks below decide
    // whether a restore is needed again.
    if (marker && typeof marker.appliedTimestamp === "number") {
      const savedWorkers = uniqueWorkerRecords(session.workers).filter(
        (worker) => worker?.parent_session && worker?.agent_session?.value,
      );
      if (savedWorkers.length > 0) {
        const readTerminals = typeof options.terminals === "function" ? options.terminals : null;
        let liveTerminals = null;
        if (readTerminals) {
          try {
            const current = readTerminals();
            liveTerminals = Array.isArray(current) ? current : null;
          } catch {
            liveTerminals = null;
          }
        }
        if (liveTerminals) {
          const activeTerminals = liveTerminals.filter(
            (terminal) => !terminal.state || terminal.state === "live",
          );
          const verdicts = savedTabVerdicts(session, options);
          const pendingKeys = new Set(
            (Array.isArray(marker.pendingWorkers) ? marker.pendingWorkers : []).map((w) =>
              sessionKey(w?.agent_session?.value),
            ),
          );
          for (const worker of savedWorkers) {
            const parentKey = sessionKey(worker.parent_session);
            const workerKey = sessionKey(worker.agent_session.value);
            const parents = activeTerminals.filter((terminal) => terminalSessionKey(terminal) === parentKey);
            // A parent that is not running: a saved tab that needs the restore
            // again reopens the gate; a held, closed, or unidentified-but-running
            // tab does not. A chief in no saved tab is relaunched by the restore,
            // so the gate stays open for it.
            if (parents.length === 0) {
              const verdict = verdicts.get(parentKey);
              if (verdict === "relaunch") return true;
              if (verdict === "hold") continue;
              if (await chiefLaunchSpec(worker)) return true;
              continue;
            }
            // A worker deferred earlier is retried by the pending pass, which
            // creates no tab: its absence is not a reason for the tab pass.
            if (pendingKeys.has(workerKey)) continue;
            const workers = activeTerminals.filter((terminal) => terminalSessionKey(terminal) === workerKey);
            if (
              parents.length !== 1 || workers.length !== 1 ||
              !parents[0].address ||
              String(workers[0].parent || "").toLowerCase() !== String(parents[0].address).toLowerCase()
            ) {
              return true;
            }
          }
        } else if (
          typeof marker.appliedWorkers === "number" &&
          savedWorkers.length > marker.appliedWorkers
        ) {
          return true;
        }
      }
      // Fix 2: the marker only proves the session was APPLIED once, not
      // that the spaces still exist. A real power cycle keeps the marker
      // but loses every space (host boots to zero or one pristine space),
      // so a marker-skip is only honoured while the live host actually
      // carries at least as many spaces as the applied session. Markers
      // recorded by callers that never counted the workspaces (older
      // builds, direct test writes) keep the plain marker behaviour.
      const getSpaces =
        typeof options.spaces === "function" &&
        typeof marker.appliedWorkspaces === "number"
          ? options.spaces
          : null;
      if (getSpaces) {
        let liveCount = null;
        try {
          const liveList = getSpaces();
          liveCount = Array.isArray(liveList) ? liveList.length : null;
        } catch {
          liveCount = null;
        }
        if (liveCount !== null) {
          const savedCount = Math.max(session.workspaces.length, marker.appliedWorkspaces);
          if (liveCount === 0) return true;
          if (savedCount > liveCount) return true;
        }
      }
      // Fix 3: a power cycle keeps every space, tab, and pane id while killing
      // the agent processes inside them (measured live 2026-12-01 07:20: five
      // live spaces, four applied workspaces, every agent gone). Counting
      // spaces alone therefore called that host "restored" and the saved
      // omp --resume paths were never replayed. Retry only on TOTAL agent
      // loss, the signature of a reboot: a partial loss is the user closing
      // one agent on purpose and must not re-open it every startup.
      if (typeof options.panes === "function") {
        const wanted = countAgentPanes(session);
        if (wanted > 0) {
          let liveAgents = null;
          try {
            liveAgents = countLiveAgents({
              panes: options.panes(),
              terminals: typeof options.terminals === "function" ? options.terminals() : [],
              agents: typeof options.agents === "function" ? options.agents() : [],
            });
          } catch {
            liveAgents = null;
          }
          if (liveAgents === 0) return true;
        }
      }
      return false;
    }
  }
  return true;
}

/**
 * Normalize a live/saved tab name for identity comparison.
 */
function tabNameId(value) {
  if (!value || typeof value !== "string") return null;
  const cleaned = cleanTitle(value).toLowerCase();
  return cleaned || null;
}

/**
 * Normalize a folder for identity comparison: lowercased, native-ish
 * separators collapsed, trailing slashes trimmed.
 */
function tabFolderId(cwd) {
  if (!cwd || typeof cwd !== "string") return null;
  const norm = normalizePath(cwd).toLowerCase();
  return norm.replace(/\/+$/, "") || null;
}

/**
 * Canonical agent program name for comparing a saved launch argv with a
 * live detected agent: "omp", "antigravity", or null for plain shells and
 * other programs.
 */
function agentProgramFromArgv(argv) {
  if (!Array.isArray(argv) || argv.length === 0) return null;
  const base = String(argv[0] || "")
    .trim()
    .split(/[\/\\]/)
    .pop()
    .toLowerCase()
    .replace(/\.exe$/, "");
  if (base === "omp") return "omp";
  if (base === "agy" || base === "antigravity") return "antigravity";
  return null;
}

/**
 * Canonicalize detectAgent()'s answer for tab identity: bare "omp" /
 * "antigravity" programs, and null for everything else - including the
 * absolute nu.exe paths detectAgent returns for plain shells (the same
 * live-host noise that forced agentKind out of the workspace key).
 */
function agentProgramFromDetected(agent) {
  if (!agent || typeof agent !== "string") return null;
  const base = agent
    .trim()
    .split(/[\/\\]/)
    .pop()
    .toLowerCase()
    .replace(/\.exe$/, "");
  if (base === "omp") return "omp";
  if (base === "agy" || base === "antigravity") return "antigravity";
  return null;
}

/**
 * True only when BOTH safety facts hold for a live tab: its terminal runs
 * no agent and shows a plain idle shell, AND the terminal record exposes
 * scrollback counters that are empty (turn / scroll.total). If the host
 * gives no way to establish that, returns false and the tab is never
 * closed.
 */
function isPristineIdleTab(tab, panesList, termList, agentList) {
  const p = (panesList || []).find((x) => x.tab === tab.id);
  if (!p) return false;
  const term = p.terminal ? (termList || []).find((t) => t.address === p.terminal) : null;
  if (!term) return false;
  const ag = p.terminal ? (agentList || []).find((a) => a.address === p.terminal) : null;
  if (ag || detectAgent(p, term, ag)) return false;
  const fgName = term.foreground?.name || p.program?.name || term.program?.name || p.app;
  if (!fgName || !isIdleShell(fgName)) return false;
  const st = term.status?.state;
  if (st && st !== "idle") return false;
  const scrollKnown =
    typeof term.turn === "number" || typeof term.scroll?.total === "number";
  if (!scrollKnown) return false;
  if (typeof term.turn === "number" && term.turn > 0) return false;
  if (typeof term.scroll?.total === "number" && term.scroll.total > 0) return false;
  return true;
}

/**
 * Fix 1: the saved space matched a LIVE space, but a key match alone used
 * to skip it wholesale - losing every tab when a power cycle left only one
 * pristine idle shell in it (measured live: chief-of-staff's three OMP tabs
 * were skipped because only the workspace key matched). Reconcile tab by
 * tab: create missing tabs with tab.new {folder,name,argv,space} in saved
 * order, carry split panes via terminal.open place:"right", and only ever
 * close a live tab when it is the space's FIRST tab, provably pristine
 * idle, and the saved first tab has a program to start (new tab created
 * and verified before the close). Existing live tabs are never renamed or
 * closed otherwise. Hard cap: never create more tabs than the saved
 * workspace contains.
 *
 * Tab equivalence, in order:
 *   1. exact user-name identity (cleaned lowercased custom_name/name);
 *   2. class-aware identity - an agent tab matches a live tab running the
 *      same agent (or at the same folder); an unnamed shell tab matches a
 *      live shell tab at the same folder. OMP title churn therefore falls
 *      back to agent+folder and never re-creates a running tab;
 *   3. otherwise the saved tab is created.
 *
 * Pure: runs no host command. Returns the pairing that reconcileTabsIntoSpace
 * acts on (saved[i].liveIdx when matched; needsRelaunch for a bare-shell match).
 * The repeat-boot gate reads the same pairing, so both always agree.
 *
 * @returns {{ saved: object[], live: object[], usedSaved: Set<number>, usedLive: Set<number>, replaceTarget: object|null, liveTabCountAtStart: number, firstPaneOf: Function, panesList: any[], termList: any[], agentList: any[] }}
 */
export function matchSavedTabs(ws, space, liveContext) {
  const tabs = Array.isArray(ws.tabs) ? ws.tabs : [];
  const liveTabs = Array.isArray(space.tabs) ? space.tabs : [];
  // Counted before any tab is created: a live host list grows as relaunches
  // land, and the repeat-boot guard must only see what earlier boots left.
  const liveTabCountAtStart = liveTabs.length;

  const panesList = Array.isArray(liveContext.panes) ? liveContext.panes : [];
  const termList = Array.isArray(liveContext.terminals) ? liveContext.terminals : [];
  const agentList = Array.isArray(liveContext.agents) ? liveContext.agents : [];

  const firstPaneOf = (tab) => {
    const keys = tab?.panes ? Object.keys(tab.panes) : [];
    return keys.length ? tab.panes[keys[0]] : null;
  };

  const saved = tabs.map((tab, idx) => {
    const p1 = firstPaneOf(tab);
    const argv = resolvePaneArgv(p1);
    return {
      idx,
      tab,
      keys: tab?.panes ? Object.keys(tab.panes) : [],
      name: tabNameId(tab?.custom_name),
      folder: tabFolderId(p1?.cwd || ws.identity_cwd),
      agent: agentProgramFromArgv(argv),
      argv,
      session: sessionIdentity(terminalSessionPath(p1) || terminalSessionPath({ argv })),
    };
  });

  const live = liveTabs.map((tab, idx) => {
    const p = panesList.find((x) => x.tab === tab.id) || null;
    const term = p?.terminal
      ? termList.find((t) => t.address === p.terminal) || null
      : null;
    const ag = p?.terminal
      ? agentList.find((a) => a.address === p.terminal) || null
      : null;
    const agent = detectAgent(p, term, ag);
    // A live tab counts as a plain shell only when its foreground or program
    // is a known shell binary: that is the shape a power cycle leaves behind
    // when the agent process died inside a surviving tab (measured live:
    // the tab kept its user name and the pane came back as `nu`).
    const shellName =
      term?.foreground?.name || p?.program?.name || term?.program?.name || p?.app;
    return {
      idx,
      tab,
      name: tabNameId((tab.named && tab.name) || tab.custom_name),
      folder: tabFolderId(p?.cwd),
      agent: agentProgramFromDetected(agent),
      isShell: !agentProgramFromDetected(agent) && isIdleShell(shellName),
      session: sessionIdentity(
        terminalSessionPath(p) || terminalSessionPath(term) || terminalSessionPath(ag),
      ),
    };
  });

  const usedSaved = new Set();
  const usedLive = new Set();

  // Round 1: exact name identity both sides. When several live tabs carry the
  // same name (an agent tab plus the shell tab it degraded into, see Round 3),
  // prefer the one whose agent class matches the saved tab.
  for (const s of saved) {
    if (!s.name) continue;
    const named = live.filter((lt) => !usedLive.has(lt.idx) && lt.name === s.name);
    if (named.length === 0) continue;
    const hit =
      named.find((lt) => (s.agent ? lt.agent === s.agent : !lt.agent)) || named[0];
    usedSaved.add(s.idx);
    usedLive.add(hit.idx);
    s.liveIdx = hit.idx;
    if (s.agent && !hit.agent && hit.isShell) s.needsRelaunch = hit;
  }

  // Reserve the live FIRST tab for the idle-replace dance when the saved
  // first tab has a program to start and that live tab is provably
  // pristine idle. Reserved tabs leave round 2 (they never absorb another
  // saved tab); the close happens only after the replacement exists.
  let replaceTarget = null;
  const s0 = saved[0];
  const l0 = live[0];
  if (
    s0 &&
    !usedSaved.has(0) &&
    Array.isArray(s0.argv) &&
    s0.argv.length > 0 &&
    l0 &&
    !usedLive.has(l0.idx) &&
    isPristineIdleTab(l0.tab, panesList, termList, agentList)
  ) {
    replaceTarget = l0;
    usedLive.add(l0.idx);
  }

  // Round 2: class-aware equivalence. An agent tab matches a live tab at
  // the same folder, or (both agents, OMP cwd drift) at any folder still
  // under the saved workspace's identity_cwd - agents cd away from where
  // the session was captured and that churn must not look like a missing
  // tab. A plain shell tab matches a live shell tab at the exact folder.
  const wsRoot = tabFolderId(ws.identity_cwd);
  const underRoot = (folder) =>
    wsRoot && folder && (folder === wsRoot || folder.startsWith(wsRoot + "/"));
  // A live tab with no observable name, folder, or agent (e.g. its
  // machine is currently unreachable) is opaque: assume it IS the saved
  // tab rather than risk duplicating a running pane. Opaque tabs are only
  // consumed last.
  const isOpaque = (lt) => !lt.name && !lt.folder && !lt.agent;
  for (const s of saved) {
    if (usedSaved.has(s.idx)) continue;
    // Two agent tabs that both name a session are the same tab only when the
    // sessions are the same: a different live session is another conversation
    // (the chief started after a reboot is not the saved chief's tab).
    const otherSession = (lt) => Boolean(s.session && lt.session && s.session !== lt.session);
    const attempts = s.agent
      ? [
          (lt) => lt.agent === s.agent && Boolean(s.session) && lt.session === s.session,
          (lt) => lt.agent === s.agent && !otherSession(lt) && lt.folder && s.folder && lt.folder === s.folder,
          (lt) =>
            lt.agent === s.agent &&
            !otherSession(lt) &&
            !(lt.folder && s.folder && lt.folder !== s.folder && !(underRoot(s.folder) && underRoot(lt.folder))),
          // A bare shell at the saved folder is the tab the agent died in.
          (lt) => !lt.agent && lt.isShell && lt.folder && s.folder && lt.folder === s.folder,
          isOpaque,
        ]
      : [(lt) => !lt.agent && lt.folder && s.folder && lt.folder === s.folder, isOpaque];
    let hit = null;
    for (const test of attempts) {
      hit = live.find((lt) => !usedLive.has(lt.idx) && test(lt));
      if (hit) break;
    }
    if (hit) {
      usedSaved.add(s.idx);
      usedLive.add(hit.idx);
      s.liveIdx = hit.idx;
      if (s.agent && !hit.agent && hit.isShell) s.needsRelaunch = hit;
    }
  }

  return { saved, live, usedSaved, usedLive, replaceTarget, liveTabCountAtStart, firstPaneOf, panesList, termList, agentList };
}

/**
 * Creates the saved tabs that no live tab holds (pairing: matchSavedTabs). A
 * saved tab whose session is already in place is never created a second time.
 *
 * @param {Set<string>} restoredIdentities session identities already in place; extended here
 * @returns {{ created: number, closedIdle: boolean, activeLiveIndex: number|null }}
 */
function reconcileTabsIntoSpace(ws, space, liveContext, runCmd, restoredIdentities = new Set()) {
  const tabs = Array.isArray(ws.tabs) ? ws.tabs : [];
  if (tabs.length === 0) return { created: 0, closedIdle: false, activeLiveIndex: null };
  const matched = matchSavedTabs(ws, space, liveContext);
  const { saved, live, usedSaved, liveTabCountAtStart, firstPaneOf, panesList, termList, agentList } = matched;
  let { replaceTarget } = matched;
  for (const lt of live) if (lt.session) restoredIdentities.add(lt.session);
  for (const s of saved) if (usedSaved.has(s.idx) && s.session) restoredIdentities.add(s.session);

  let created = 0;
  let closedIdle = false;

  // Round 3: a saved agent tab whose only live match is a BARE SHELL tab.
  // A power cycle keeps the tab's user name but kills the agent inside it
  // (measured live 2026-12-01 07:22: tab 'oh-my-pi' survived as `nu` with
  // argv []). Round 1 pairs the two by name, which used to count as
  // "already restored" and skip the tab entirely, so no omp --resume was
  // ever issued and the workspace came back empty. The host cannot restart
  // a program inside an existing terminal, so start the agent again in a
  // new tab; the shell tab is only closed when it is provably pristine
  // (never when it may still hold the user's scrollback).
  for (const s of saved) {
    const dead = s.needsRelaunch;
    if (!dead) continue;
    // Repeat-boot guard: a live tab count beyond the saved set means an
    // earlier boot already seeded the replacement (and omp failed to stay
    // up). Retrying would append one more shell every boot.
    if (liveTabCountAtStart > tabs.length) continue;
    const primary = firstPaneOf(s.tab);
    const tabFolder = primary?.cwd || ws.identity_cwd || undefined;
    const tabTitle =
      s.tab?.custom_name ||
      (primary?.label && !isIdleShell(primary.label) && primary.label !== "terminal"
        ? primary.label
        : undefined);
    try {
      runCmd("tab.new", {
        folder: tabFolder,
        name: tabTitle || undefined,
        argv: s.argv || undefined,
        space: space.id,
      });
      created++;
    } catch (err) {
      console.warn("session-restore: relaunching a dead agent tab failed", err);
      continue;
    }
    if (dead.tab && isPristineIdleTab(dead.tab, panesList, termList, agentList)) {
      try {
        runCmd("tab.close", { id: dead.tab.id, confirmed: true });
        closedIdle = true;
      } catch (err) {
        console.warn("session-restore: closing the dead agent tab failed", err);
      }
    }
    const relFolder = primary?.cwd || tabFolder;
    for (let pIdx = 1; pIdx < s.keys.length; pIdx++) {
      const extraPane = s.tab.panes[s.keys[pIdx]];
      const extraFolder = extraPane?.cwd || relFolder;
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
          console.warn("session-restore: pane.split during relaunch failed", err);
        }
      }
    }
  }

  for (const s of saved) {
    if (usedSaved.has(s.idx)) continue;
    if (created >= tabs.length) break; // cap: never exceed the saved tab count
    // Already in place (a live tab or an earlier tab of this restore): a second tab would be a duplicate conversation.
    if (s.session && restoredIdentities.has(s.session)) continue;
    const primary = firstPaneOf(s.tab);
    const tabFolder = primary?.cwd || ws.identity_cwd || undefined;
    const tabTitle =
      s.tab?.custom_name ||
      (primary?.label && !isIdleShell(primary.label) && primary.label !== "terminal"
        ? primary.label
        : undefined);
    try {
      runCmd("tab.new", {
        folder: tabFolder,
        name: tabTitle || undefined,
        argv: s.argv || undefined,
        space: space.id,
      });
      created++;
      if (s.session) restoredIdentities.add(s.session);
    } catch (err) {
      console.warn("session-restore: tab.new during matched-space reconcile failed", err);
      continue;
    }
    // The idle first tab may only go away once its replacement exists.
    if (s.idx === 0 && replaceTarget) {
      try {
        runCmd("tab.close", { id: replaceTarget.tab.id, confirmed: true });
        closedIdle = true;
      } catch (err) {
        console.warn("session-restore: tab.close of idle first tab failed", err);
      }
      replaceTarget = null;
    }
    for (let pIdx = 1; pIdx < s.keys.length; pIdx++) {
      const extraPane = s.tab.panes[s.keys[pIdx]];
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
          console.warn("session-restore: pane.split during reconcile failed", err);
        }
      }
    }
  }

  // Where the saved active tab now sits in the live tab list; null when it was
  // relaunched or created, so the caller cannot know its index.
  const activeSaved = Number.isInteger(ws.active_tab) ? saved[ws.active_tab] : null;
  const activeLiveIndex = Number.isInteger(activeSaved?.liveIdx) ? activeSaved.liveIdx : null;
  return { created, closedIdle, activeLiveIndex };
}

/**
 * One record per worker: a terminal runs one session at a time and a session
 * runs in one terminal, so saved files that carry several records for the same
 * address or the same session (an agy conversation switched while it ran, a
 * record held again after a relaunch) must not launch each of them. A verified
 * record beats a held one, then the most recently held, then the later one.
 *
 * @param {any[]|null|undefined} workers
 * @returns {any[]}
 */
export function uniqueWorkerRecords(workers) {
  if (!Array.isArray(workers)) return [];
  const rank = (worker, index) => [
    worker?.restorable === false ? 0 : 1,
    Number.isFinite(worker?.held_since) ? worker.held_since : 0,
    index,
  ];
  const better = (a, b) => {
    const left = rank(a.worker, a.index);
    const right = rank(b.worker, b.index);
    for (let i = 0; i < left.length; i++) {
      if (left[i] !== right[i]) return left[i] > right[i];
    }
    return false;
  };
  let entries = workers.map((worker, index) => ({ worker, index }));
  for (const identity of [
    (worker) => (worker?.terminal_address ? `terminal:${worker.terminal_address}` : ""),
    (worker) => (worker?.agent_session?.value ? `session:${sessionKey(worker.agent_session.value)}` : ""),
  ]) {
    const best = new Map();
    for (const entry of entries) {
      const key = identity(entry.worker);
      if (!key) continue;
      const current = best.get(key);
      if (!current || better(entry, current)) best.set(key, entry);
    }
    entries = entries.filter((entry) => {
      const key = identity(entry.worker);
      return !key || best.get(key) === entry;
    });
  }
  return entries.map((entry) => entry.worker);
}

/**
 * Launch record for a saved worker's chief when no terminal runs it: the saved
 * record, else the transcript's own cwd (OMP) or conversation id (agy). Null
 * when the chief can never be relaunched (transcript missing, unreadable).
 *
 * @param {any} worker
 * @returns {Promise<object|null>}
 */
async function chiefLaunchSpec(worker) {
  const parentPath = worker?.parent_session;
  if (!parentPath) return null;
  const saved = worker.parent_record;
  const hasSaved = saved && Array.isArray(saved.argv) && saved.argv.length > 0;
  const spec = (extra) => ({
    die_with_parent: false,
    notify: false,
    machine: worker.machine,
    terminal_address: worker.parent_address,
    ...extra,
  });
  if (/\.jsonl$/i.test(parentPath)) {
    try {
      const { sessionRecord } = parseOmpSessionHeader(await readSessionHead(parentPath, 4096));
      if (!sessionRecord) return null;
      if (hasSaved) return { ...saved, terminal_address: worker.parent_address };
      return spec({ argv: ["omp", "--restore", parentPath], cwd: sessionRecord.cwd || worker.cwd });
    } catch {
      return null;
    }
  }
  if (hasSaved) return { ...saved, terminal_address: worker.parent_address };
  const id = agyConversationId(parentPath);
  return id ? spec({ argv: ["agy", "--conversation", id], cwd: worker.cwd }) : null;
}

/**
 * Relaunches the saved background workers (OMP and agy, local and remote)
 * under the live terminal that runs their parent's session.
 *
 * A worker whose parent session is neither live nor about to be restored
 * (its chief was closed on purpose or never came back) cannot be re-parented
 * and is counted as orphaned, not as a failure. Workers are launched parents
 * first, so a chained worker finds the worker it hangs under.
 *
 * @param {object} session
 * @param {object} options
 * @returns {Promise<{ restored: number, orphaned: number }>}
 */
async function restoreBackgroundWorkers(session, options) {
  const workers = uniqueWorkerRecords(session?.workers);
  const result = { restored: 0, orphaned: 0, skipped: 0, chiefsRestored: 0, deferred: [] };
  if (!Array.isArray(workers) || workers.length === 0 || typeof options.hc !== "function") {
    return result;
  }
  const getTerminals = typeof options.terminals === "function" ? options.terminals : () => [];
  const waitMs = Number.isFinite(options.workerWaitMs) ? options.workerWaitMs : 10000;
  // A pending retry launches no chief: every parent it cannot find is deferred.
  const deferUnresolved = options.deferUnresolved === true;
  // A deferred worker waits in the marker; its record keeps the first time it was deferred.
  const defer = (worker) => result.deferred.push({ ...worker, deferred_since: worker.deferred_since ?? Date.now() });
  const isLive = (terminal) => !terminal.state || terminal.state === "live";
  const currentTerminals = () => {
    try {
      const live = getTerminals();
      return Array.isArray(live) ? live : [];
    } catch {
      return [];
    }
  };
  const liveWith = (key) => currentTerminals().filter((candidate) => isLive(candidate) && terminalSessionKey(candidate) === key);

  // Sessions this restore itself brings back: chief tabs and the workers.
  const arriving = new Set();
  for (const ws of session.workspaces || []) {
    for (const tab of ws?.tabs || []) {
      for (const rec of Object.values(tab?.panes || {})) {
        if (rec?.agent_session?.value) arriving.add(sessionKey(rec.agent_session.value));
      }
    }
  }
  for (const worker of workers) {
    if (worker?.agent_session?.value) arriving.add(sessionKey(worker.agent_session.value));
  }

  const parentLookups = new Map();
  const waitForSession = (key) => {
    if (parentLookups.has(key)) return parentLookups.get(key);
    const lookup = (async () => {
      const until = Date.now() + (arriving.has(key) ? waitMs : 0);
      while (true) {
        const matches = liveWith(key);
        if (matches.length > 1) return { terminal: null, ambiguous: true };
        if (matches.length === 1 || Date.now() >= until) return { terminal: matches[0] || null, ambiguous: false };
        await sleep(100);
      }
    })();
    parentLookups.set(key, lookup);
    return lookup;
  };

  // Parents first: a chained worker hangs under another worker's session.
  const bySession = new Map();
  for (const worker of workers) {
    const key = sessionKey(worker?.agent_session?.value);
    if (key) bySession.set(key, worker);
  }
  const ordered = [];
  const visited = new Set();
  const visit = (worker) => {
    if (visited.has(worker)) return;
    visited.add(worker);
    const parent = bySession.get(sessionKey(worker?.parent_session));
    if (parent) visit(parent);
    ordered.push(worker);
  };
  for (const worker of workers) visit(worker);

  // Chief sessions nothing else brings back: launched once each, never again
  // while a live terminal already runs the session (re-runs find it).
  const chiefOutcome = new Map();
  const relaunchChief = async (key, worker) => {
    if (chiefOutcome.has(key)) return chiefOutcome.get(key) === "launched";
    const spec = await chiefLaunchSpec(worker);
    if (!spec) {
      chiefOutcome.set(key, "unrecoverable");
      return false;
    }
    chiefOutcome.set(key, "failed");
    try {
      const launched = await options.hc(workerLaunchArgs(spec, null));
      if (launched?.code !== 0) {
        console.warn("session-restore: chief launch failed", launched?.stderr || launched?.code);
        return false;
      }
    } catch (error) {
      console.warn("session-restore: chief launch failed", error);
      return false;
    }
    chiefOutcome.set(key, "launched");
    result.chiefsRestored++;
    arriving.add(key);
    parentLookups.delete(key);
    const arrived = await awaitArrival(key, spec.terminal_address, options);
    await retireSupersededShell(spec.terminal_address, arrived, spec.labels, options, currentTerminals());
    return true;
  };

  for (const worker of ordered) {
    const parentPath = worker?.parent_session;
    const workerPath = worker?.agent_session?.value;
    const argv = Array.isArray(worker?.argv) ? worker.argv : [];
    if (!workerPath || argv.length === 0) {
      result.skipped++;
      continue;
    }
    if (worker?.parent_address && !parentPath) {
      result.orphaned++;
      continue;
    }
    let parent = null;
    if (parentPath) {
      const parentKey = sessionKey(parentPath);
      let found = await waitForSession(parentKey);
      if (found.ambiguous) {
        result.skipped++;
        continue;
      }
      // The chief is not running and is not coming back by itself: relaunch
      // its saved session first, so the worker has a parent to hang under.
      if (!found.terminal?.address && !arriving.has(parentKey) && !deferUnresolved) {
        if (await relaunchChief(parentKey, worker)) found = await waitForSession(parentKey);
      }
      if (!found.terminal?.address) {
        // Only a chief that can never be relaunched makes its workers orphans.
        // A parent this restore brings back (or a pending retry) still absent
        // after the wait is deferred: its worker waits in the marker, and no
        // tab is replayed for it. A failed relaunch stays unaccounted, so the
        // marker is not written and the next start retries that chief.
        if (chiefOutcome.get(parentKey) === "unrecoverable") result.orphaned++;
        else if (deferUnresolved || arriving.has(parentKey)) defer(worker);
        continue;
      }
      parent = found.terminal;
    }
    const parentAddress = parent ? String(parent.address).toLowerCase() : "";
    const underParent = (terminal) => String(terminal.parent || "").toLowerCase() === parentAddress;
    const workerKey = sessionKey(workerPath);

    const liveTerminals = currentTerminals();
    const matches = liveTerminals.filter(
      (terminal) => isLive(terminal) && terminalSessionKey(terminal) === workerKey,
    );
    if (matches.length > 1) {
      result.skipped++;
      continue;
    }
    const sameSession = matches[0];
    if (sameSession) {
      if (underParent(sameSession)) {
        result.restored++;
      } else {
        console.warn("session-restore: worker session is already live under another parent", workerPath);
        result.skipped++;
      }
      continue;
    }
    if (parent && liveTerminals.some((terminal) =>
      isLive(terminal) &&
      underParent(terminal) &&
      detectAgent(null, terminal, null) === "omp" &&
      !terminalSessionKey(terminal)
    )) {
      result.skipped++;
      continue;
    }

    const args = workerLaunchArgs(worker, parent ? parent.address : null);
    try {
      const launched = await options.hc(args);
      if (launched?.code !== 0) {
        console.warn("session-restore: background worker launch failed", launched?.stderr || launched?.code);
        defer(worker);
        continue;
      }
      const appeared = await (async () => {
        const until = Date.now() + waitMs;
        while (true) {
          const live = currentTerminals().find(
            (terminal) => isLive(terminal) && underParent(terminal) && terminalSessionKey(terminal) === workerKey,
          );
          if (live || Date.now() >= until) return live ?? null;
          await sleep(100);
        }
      })();
      if (appeared) {
        result.restored++;
        await retireSupersededShell(worker.terminal_address, appeared, worker.labels, options, currentTerminals());
      } else defer(worker);
    } catch (error) {
      console.warn("session-restore: background worker launch failed", error);
      defer(worker);
    }
  }
  return result;
}

/**
 * Argument list for relaunching one saved OMP terminal as a background
 * terminal: same parent (or none), same labels, kept by core so the next power
 * cycle recovers it in place too. `--` ends hc's own options before the agent
 * argv, whose flags would otherwise be read as hc's.
 *
 * @param {any} worker
 * @param {string|null} parentAddress
 * @returns {string[]}
 */
export function workerLaunchArgs(worker, parentAddress) {
  const args = ["run", "--bg", "--json", "--keep"];
  if (worker.machine) args.push("--on", worker.machine);
  args.push(...(parentAddress ? ["--parent", parentAddress] : ["--no-parent"]));
  if (worker.die_with_parent === false) args.push("--outlive-parent");
  if (worker.notify === false) args.push("--no-notify");
  if (worker.cwd) args.push("--cwd", worker.cwd);
  for (const [key, value] of Object.entries(worker.labels || {})) {
    args.push("--label", `${key}=${value}`);
  }
  if (worker.terminal_address) args.push("--label", `session-restore.from=${worker.terminal_address}`);
  args.push("--", ...worker.argv);
  return args;
}

/**
 * Gives relaunched pane terminals back the labels (bunny.* ownership) their
 * previous incarnation carried, and arms core keep. Panes are recreated by
 * host commands that take no labels, so the terminal is found by its session.
 *
 * @param {object} session
 * @param {object} options
 * @returns {Promise<number>} terminals relabelled
 */
async function relabelRestoredPanes(session, options) {
  if (typeof options.hc !== "function") return 0;
  const getTerminals = typeof options.terminals === "function" ? options.terminals : () => [];
  const waitMs = Number.isFinite(options.workerWaitMs) ? options.workerWaitMs : 10000;
  const sessionKey = (value) => normalizePath(value).toLowerCase();
  const pending = [];
  for (const ws of session?.workspaces || []) {
    for (const tab of ws?.tabs || []) {
      for (const rec of Object.values(tab?.panes || {})) {
        if (rec?.agent_session?.value && rec.labels && Object.keys(rec.labels).length > 0) pending.push(rec);
      }
    }
  }
  const until = Date.now() + waitMs;
  let done = 0;
  while (pending.length > 0) {
    let live = [];
    try {
      const all = getTerminals();
      live = (Array.isArray(all) ? all : []).filter((t) => !t.state || t.state === "live");
    } catch {}
    for (let i = pending.length - 1; i >= 0; i--) {
      const rec = pending[i];
      const key = sessionKey(rec.agent_session.value);
      const matches = live.filter((t) => sessionKey(terminalSessionPath(t) || "") === key);
      if (matches.length === 0) continue;
      pending.splice(i, 1);
      if (matches.length > 1) continue;
      const address = matches[0].address;
      const labels = Object.entries(rec.labels).map(([k, v]) => `${k}=${v}`);
      if (rec.terminal && rec.terminal !== address) labels.push(`session-restore.from=${rec.terminal}`);
      try {
        await options.hc(["label", address, ...labels]);
        await options.hc(["keep", address]);
        if (rec.terminal && rec.terminal !== address) {
          await retireSupersededShell(rec.terminal, matches[0], rec.labels, options, live);
        }
        done++;
      } catch (error) {
        console.warn("session-restore: relabelling a restored terminal failed", address, error);
      }
    }
    if (pending.length === 0 || Date.now() >= until) break;
    await sleep(100);
  }
  return done;
}

/**
 * Waits for the one live terminal that carries a session to appear, excluding
 * the superseded husk. Ambiguous (several matches) or absent: null.
 *
 * @param {string} key session key
 * @param {string|null} supersededAddress
 * @param {object} options
 * @returns {Promise<any|null>}
 */
async function awaitArrival(key, supersededAddress, options) {
  const getTerminals = typeof options.terminals === "function" ? options.terminals : () => [];
  const waitMs = Number.isFinite(options.workerWaitMs) ? options.workerWaitMs : 10000;
  const until = Date.now() + waitMs;
  while (true) {
    let all = [];
    try {
      all = getTerminals() || [];
    } catch {}
    const matches = all.filter(
      (t) => (!t.state || t.state === "live") && t.address !== supersededAddress && terminalSessionKey(t) === key,
    );
    if (matches.length > 0 || Date.now() >= until) return matches.length === 1 ? matches[0] : null;
    await sleep(100);
  }
}

/** Labels of one terminal from `hc get`, or null when they cannot be read. */
async function labelsOf(address, options) {
  try {
    const result = await options.hc(["get", address, "--json"]);
    if (result?.code !== 0) return null;
    const detail = JSON.parse(result.stdout);
    return detail?.labels && typeof detail.labels === "object" ? detail.labels : null;
  } catch {
    return null;
  }
}

/**
 * Retires a superseded husk once its replacement is proven live. Core keeps the
 * husk's labels through recovery, so after a power cut it shows as a labelled
 * bare shell beside the replacement: a duplicate row. Positive identity is
 * required before it is killed and removed: the husk still carries every saved
 * label the replacement was launched with, and the replacement's
 * session-restore.from label names this husk. Otherwise only keep is released.
 *
 * @param {string|null} address terminal the restored record came from
 * @param {any|null} replacement live terminal that carries the restored session
 * @param {Record<string, string>|undefined} labels labels the record was saved with
 * @param {object} options
 * @param {any[]} terminals current host terminal listing
 * @returns {Promise<boolean>} true when the husk was released (keep off)
 */
async function retireSupersededShell(address, replacement, labels, options, terminals) {
  const released = await releaseSupersededShell(address, options, terminals);
  if (!released || !replacement?.address || replacement.address === address) return released;
  const expected = Object.entries(labels || {});
  if (expected.length === 0) return released;
  const husk = await labelsOf(address, options);
  const next = await labelsOf(replacement.address, options);
  if (!husk || !next) return released;
  if (!expected.every(([key, value]) => husk[key] === value)) return released;
  if (next["session-restore.from"] !== address) return released;
  try {
    const killed = await options.hc(["kill", address]);
    if (killed?.code !== 0) return released;
    const removed = await options.hc(["rm", address]);
    if (removed?.code !== 0) console.warn("session-restore: removing retired shell failed", address);
  } catch (error) {
    console.warn("session-restore: retiring superseded shell failed", address, error);
  }
  return true;
}

/**
 * Releases a superseded husk from core keep. Core recovers a kept terminal in
 * place after a power cut, but only as a bare shell: its agent is gone and the
 * restore has launched a replacement under the current parent. Left kept, the
 * husk is recovered again at every power cut, so the shell chain grows with
 * each restart. Only a live, idle, unpaned shell with no session is released,
 * and it is never closed: the terminal stays as the user left it.
 *
 * @param {string|null} address terminal the restored record came from
 * @param {{ hc?: Function, panes?: Function }} options
 * @param {any[]} terminals current host terminal listing
 * @returns {Promise<boolean>} true when keep was released
 */
async function releaseSupersededShell(address, options, terminals) {
  if (!address || typeof options.hc !== "function") return false;
  const terminal = terminals.find((t) => t?.address === address);
  if (!terminal || (terminal.state && terminal.state !== "live") || terminalSessionKey(terminal)) return false;
  if (!isIdleShell(terminal.foreground?.name)) return false;
  const paned = typeof options.panes === "function" ? options.panes() || [] : [];
  if (paned.some((pane) => pane?.terminal === address)) return false;
  try {
    const result = await options.hc(["keep", address, "--off"]);
    return result?.code === 0;
  } catch (error) {
    console.warn("session-restore: releasing superseded shell failed", address, error);
    return false;
  }
}

/** Session identity of a saved pane's agent: the key tab matching uses. */
function paneSessionIdentity(pane) {
  const argv = resolvePaneArgv(pane);
  return sessionIdentity(terminalSessionPath(pane) || terminalSessionPath({ argv }));
}

/**
 * Verdict per saved agent session that is not running now, from its saved tab's
 * live state. "relaunch": its live tab is a bare shell the restore starts again.
 * "hold": the tab is held, closed by the user, or still runs an agent that has
 * not reported its session. A workspace with no live space is absent: the
 * restore must create it, so it contributes no verdict.
 */
function savedTabVerdicts(session, options) {
  const verdicts = new Map();
  const list = (fn) => {
    try {
      const value = typeof fn === "function" ? fn() : [];
      return Array.isArray(value) ? value : [];
    } catch {
      return [];
    }
  };
  const liveContext = {
    panes: list(options.panes),
    terminals: list(options.terminals),
    agents: list(options.agents),
  };
  const spaces = list(options.spaces);
  for (const ws of session.workspaces || []) {
    const wsKey = getWorkspaceKey(ws);
    const space = wsKey ? spaces.find((candidate) => getWorkspaceKey(candidate, liveContext) === wsKey) : null;
    if (!space) continue;
    // Relaunch only where the restore acts: reconcile's repeat-boot guard.
    const mayRelaunch = (space.tabs?.length || 0) <= (ws.tabs?.length || 0);
    for (const s of matchSavedTabs(ws, space, liveContext).saved) {
      if (!s.session) continue;
      const verdict = s.needsRelaunch && mayRelaunch ? "relaunch" : "hold";
      if (verdicts.get(s.session) !== "relaunch") verdicts.set(s.session, verdict);
    }
  }
  return verdicts;
}

/**
 * Retries the workers a restore left waiting for their parent. Only workers
 * are retried: no tab is created and no chief is relaunched, so a closed tab
 * stays closed. A record expires after HELD_WORKER_MAX_AGE_MS; the session
 * ledger keeps the worker either way.
 *
 * @returns {Promise<{ left: number, tally: { workersRestored: number, workersPending: number } }>}
 */
async function resumePendingWorkers(session, options) {
  const marker = await getRestoreMarker(options);
  const pending = Array.isArray(marker?.pendingWorkers) ? marker.pendingWorkers : [];
  if (pending.length === 0) return { left: 0, tally: { workersRestored: 0, workersPending: 0 } };
  if (typeof options.hc !== "function") return { left: pending.length, tally: { workersRestored: 0, workersPending: pending.length } };
  const now = Date.now();
  const live = pending.filter((worker) => now - (worker?.deferred_since ?? now) < HELD_WORKER_MAX_AGE_MS);
  const result = await restoreBackgroundWorkers(
    { workspaces: [], workers: live },
    { ...options, deferUnresolved: true, workerWaitMs: 0 },
  );
  const left = result.deferred;
  await setRestoreMarker(marker.appliedTimestamp, {
    ...options,
    appliedWorkspaces: marker.appliedWorkspaces,
    appliedWorkers: marker.appliedWorkers,
    pendingWorkers: left,
  });
  return { left: left.length, tally: { workersRestored: result.restored, workersPending: left.length } };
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
    // The tab pass is settled; only workers still waiting for a parent are retried.
    const pending = await resumePendingWorkers(session, options);
    return { success: pending.left === 0, spacesRestored: 0, tabsRestored: 0, skipped: true, ...pending.tally };
  }

  let spacesRestored = 0;
  let spacesMatched = 0;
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
    // Each restored space keeps the saved workspace it came from and the live
    // index of the tab to select (null: leave focus alone, undefined: the saved
    // active index, valid because such a space was created in saved order).
    const restoredSpaces = [];
    // Session identities already in place: live terminals now, then each tab
    // this restore matches or creates. A second saved tab for one of them is a
    // stale duplicate and is not created.
    const restoredIdentities = new Set();
    for (const terminal of currentTerminals) {
      const key = terminalSessionKey(terminal);
      if (key && (!terminal.state || terminal.state === "live")) restoredIdentities.add(key);
    }

    for (let wIdx = 0; wIdx < candidateWorkspaces.length; wIdx++) {
      const ws = candidateWorkspaces[wIdx];
      const wsKey = getWorkspaceKey(ws);

      // A key match means the SPACE is live; it does not mean its tabs are.
      // Reconcile the saved tabs into it (never closing or renaming live
      // tabs except a provably pristine idle first tab being replaced).
      if (wsKey && liveSpaceKeys.has(wsKey)) {
        const existingSpace = currentSpaces.find(
          (s) => getWorkspaceKey(s, liveContext) === wsKey,
        );
        if (existingSpace) {
          spacesMatched++;
          let activeTab = null;
          try {
            const rec = reconcileTabsIntoSpace(ws, existingSpace, liveContext, runCmd, restoredIdentities);
            tabsRestored += rec.created;
            activeTab = rec.activeLiveIndex;
          } catch (err) {
            console.warn("session-restore: tab reconciliation in matched space failed", err);
          }
          restoredSpaces.push({ id: existingSpace.id, source: wIdx, activeTab });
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
      const primaryIdentity = paneSessionIdentity(primaryPane);
      // A saved first tab whose session is already in place opens no second copy.
      const primaryLaunch = primaryIdentity && restoredIdentities.has(primaryIdentity) ? undefined : primaryArgv;
      const firstFolder = primaryPane?.cwd || ws.identity_cwd || undefined;
      const firstTabTitle =
        firstTab?.custom_name ||
        (primaryPane?.label && !isIdleShell(primaryPane.label) && primaryPane.label !== "terminal"
          ? primaryPane.label
          : undefined);

      if (wIdx === 0 && canReuseFirst && (!primaryArgv || primaryArgv.length === 0)) {
        // Pristine initial space with idle default shell can be reused directly
        spaceTargetId = currentSpaces[0].id;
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
        restoredSpaces.push({ id: currentSpaces[0].id, source: wIdx });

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
            argv: primaryLaunch || undefined,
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

        if (primaryIdentity) restoredIdentities.add(primaryIdentity);
        const updatedSpaces = getSpaces();
        const newlyCreatedSpace =
          (updatedSpaces || []).find((s) => !knownSpaceIds.has(s.id)) ||
          updatedSpaces[updatedSpaces.length - 1];

        if (newlyCreatedSpace) {
          spaceTargetId = newlyCreatedSpace.id;
          knownSpaceIds.add(newlyCreatedSpace.id);
          restoredSpaces.push({ id: spaceTargetId, source: wIdx });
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

        // A saved tab whose session is already in place is a stale duplicate.
        const tabIdentity = paneSessionIdentity(tabPrimaryPane);
        if (tabIdentity && restoredIdentities.has(tabIdentity)) continue;
        try {
          runCmd("tab.new", {
            folder: tabFolder,
            name: tabTitle,
            argv: tabArgv || undefined,
            space: spaceTargetId || undefined,
          });
          tabsRestored++;
          if (tabIdentity) restoredIdentities.add(tabIdentity);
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
    if (restoredSpaces.length > 0) {
      const savedActive = Math.min(Math.max(0, session.active || 0), candidateWorkspaces.length - 1);
      const target = restoredSpaces.find((entry) => entry.source === savedActive) || restoredSpaces[0];
      if (target.id) {
        try {
          runCmd("space.select", { id: target.id });
        } catch {}
      }

      const activeWs = candidateWorkspaces[target.source];
      if (target.activeTab !== null && activeWs && Array.isArray(activeWs.tabs) && activeWs.tabs.length > 0) {
        const targetTabIdx = target.activeTab ?? Math.min(
          Math.max(0, activeWs.active_tab || 0),
          activeWs.tabs.length - 1,
        );
        try {
          runCmd("tab.select", { index: targetTabIdx });
        } catch {}
      }
    }
    const workerResult = await restoreBackgroundWorkers(session, {
      ...options,
      terminals: getTerminals,
    });
    const workersRestored = workerResult.restored;
    const workersOrphaned = workerResult.orphaned;
    const workersSkipped = workerResult.skipped;
    const chiefsRestored = workerResult.chiefsRestored;
    try {
      await relabelRestoredPanes(session, { ...options, terminals: getTerminals });
    } catch (err) {
      console.warn("session-restore: relabelling restored panes failed", err);
    }
    const expectedWorkers = uniqueWorkerRecords(session.workers).filter(
      (worker) => worker?.agent_session?.value,
    ).length;
    // Spaces that were already live count as handled: spacesRestored only
    // counts spaces this run created, so 0 does not mean nothing was applied.
    // Deferred workers wait in the marker for their parent. The tab pass is
    // settled, so the marker is written even while they wait.
    const deferred = workerResult.deferred;
    const tally = { spacesMatched, workersRestored, workersExpected: expectedWorkers, workersOrphaned, workersSkipped, chiefsRestored, workersDeferred: deferred.length };
    if (workersRestored + workersOrphaned + deferred.length < expectedWorkers) {
      return { success: false, spacesRestored, tabsRestored, ...tally };
    }


    // Persist restore marker timestamp upon successful execution
    if (session.timestamp) {
      await setRestoreMarker(session.timestamp, {
        ...options,
        appliedWorkspaces: candidateWorkspaces.length,
        appliedWorkers: workersRestored + workersOrphaned,
        pendingWorkers: deferred,
      });
    }

    if (spacesRestored > 0) {
      notifyCmd({
        title: "Session Restore",
        body: `Restored ${spacesRestored} workspace(s) and ${tabsRestored} tab(s) from previous session.`,
        level: "info",
      });
    }

    return {
      success: deferred.length === 0,
      spacesRestored,
      tabsRestored,
      ...tally,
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
