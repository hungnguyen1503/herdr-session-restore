// Tests for session-restore mod: agent persistence, OMP relaunch, snapshot reconciliation, and touched-pane protection.
// Run: node --test tests/session-restore.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  isIdleShell,
  detectAgent,
  resolveAgentSession,
  resolveEffectiveArgv,
  resolveEffectiveLabel,
  captureSession,
  isValidSession,
  isPaneTouchedByUser,
  resolvePaneArgv,
  reconcileSessionWithSnapshot,
  normalizePath,
  cleanTitle,
  getOmpSessionSlug,
  parseOmpSessionHeader,
  scoreOmpSessionMatch,
  discoverOmpSession,
  clearSessionDiscoveryCache,
  getWorkspaceKey,
  dedupeWorkspaces,
  isRestoreNeeded,
  getRestoreMarker,
  setRestoreMarker,
  clearRestoreMarker,
  applySessionRestore,
  decideSessionSave,
  countAgentPanes,
  AGENT_LOSS_HOLD_MS,
  recordRestoreState,
  RESTORE_MARKER_SHARED_KEY,
  RESTORE_MARKER_FILENAME,
  RESTORE_STATE_SHARED_KEY,
} from "../mods/session-restore/model.js";

test("isIdleShell correctly identifies shell binaries", () => {
  assert.equal(isIdleShell("nu"), true);
  assert.equal(isIdleShell("nu.exe"), true);
  assert.equal(isIdleShell("C:\\Programs\\nu\\bin\\nu.exe"), true);
  assert.equal(isIdleShell("cmd.exe"), true);
  assert.equal(isIdleShell("powershell.exe"), true);
  assert.equal(isIdleShell("pwsh.exe"), true);
  assert.equal(isIdleShell("bash"), true);
  assert.equal(isIdleShell("zsh"), true);

  assert.equal(isIdleShell("omp.exe"), false);
  assert.equal(isIdleShell("omp"), false);
  assert.equal(isIdleShell("node.exe"), false);
  assert.equal(isIdleShell(""), false);
  assert.equal(isIdleShell(null), false);
});

test("detectAgent recognizes OMP across terminal, foreground, and pane records", () => {
  // Direct agent property
  assert.equal(detectAgent({ agent: "omp" }, null, null), "omp");
  assert.equal(detectAgent(null, { agent: "omp" }, null), "omp");

  // Foreground process
  assert.equal(
    detectAgent(
      null,
      { foreground: { name: "omp.exe", argv: ["C:\\bin\\omp.exe"] } },
      null,
    ),
    "omp",
  );

  // Status app
  assert.equal(
    detectAgent(null, { status: { app: "omp", state: "done" } }, null),
    "omp",
  );

  // Pane program
  assert.equal(
    detectAgent({ program: { name: "omp" } }, null, null),
    "omp",
  );

  // Agent entry
  assert.equal(
    detectAgent(null, null, { program: { key: "omp" }, status: { app: "omp" } }),
    "omp",
  );

  // Non-agent terminal
  assert.equal(
    detectAgent(
      { program: null },
      { agent: "bash", foreground: { name: "nu.exe" } },
      null,
    ),
    null,
  );
});

test("resolveAgentSession extracts and synthesizes session JSONL paths", async () => {
  const existingSession = {
    source: "herdr:omp",
    agent: "omp",
    kind: "path",
    value: "C:\\Users\\test\\.omp\\agent\\sessions\\session.jsonl",
  };

  // Pre-existing session object preserved
  assert.deepEqual(
    await resolveAgentSession({ agent_session: existingSession }, null, null, "omp"),
    existingSession,
  );

  // Extracted from terminal argv
  const termWithArgv = {
    argv: [
      "omp",
      "--resume",
      "C:\\Users\\test\\.omp\\agent\\sessions\\session.jsonl",
    ],
  };
  assert.deepEqual(
    await resolveAgentSession(null, termWithArgv, null, "omp"),
    {
      source: "herdr:omp",
      agent: "omp",
      kind: "path",
      value: "C:\\Users\\test\\.omp\\agent\\sessions\\session.jsonl",
    },
  );

  // Fallback for OMP without path
  assert.deepEqual(await resolveAgentSession(null, null, null, "omp"), {
    source: "herdr:omp",
    agent: "omp",
    kind: "path",
    value: null,
  });
});

test("resolveEffectiveArgv synthesizes relaunch commands", () => {
  const sessionPath = "C:\\Users\\test\\.omp\\agent\\sessions\\session.jsonl";

  // OMP with session path -> --restore
  assert.deepEqual(
    resolveEffectiveArgv(
      null,
      null,
      "omp",
      { source: "herdr:omp", agent: "omp", kind: "path", value: sessionPath },
    ),
    ["omp", "--restore", sessionPath],
  );

  // OMP without path -> bare omp
  assert.deepEqual(
    resolveEffectiveArgv(null, null, "omp", null),
    ["omp"],
  );

  // Non-shell foreground process
  assert.deepEqual(
    resolveEffectiveArgv(
      null,
      { foreground: { name: "node.exe", argv: ["node", "app.js"] } },
      null,
      null,
    ),
    ["node", "app.js"],
  );

  // Bare shell is excluded
  assert.deepEqual(
    resolveEffectiveArgv(
      null,
      { foreground: { name: "nu.exe", argv: ["nu.exe"] } },
      null,
      null,
    ),
    [],
  );
});

test("resolveEffectiveLabel preserves agent prompts and titles", () => {
  const termWithPrompt = {
    name: "nu",
    title: "π > 󰍩 PROMPT: Slim Bunny worker dispatch prompts",
    labels: { where: "tool-alpha / PROMPT: Slim Bunny worker" },
  };

  assert.equal(
    resolveEffectiveLabel({ name: "nu", title: null }, termWithPrompt, null),
    "π > 󰍩 PROMPT: Slim Bunny worker dispatch prompts",
  );

  assert.equal(
    resolveEffectiveLabel(
      { name: "nu" },
      { name: "nu", title: null, labels: { where: "workspace / worker" } },
      null,
    ),
    "workspace / worker",
  );
});

test("captureSession serializes full Schema Version 3 state with agent records", async () => {
  const sessionPath = "C:\\Users\\test\\.omp\\agent\\sessions\\2026-11-28.jsonl";
  const spaces = [
    {
      id: "w1",
      name: "tool-alpha",
      named: true,
      folder: "C:\\Users\\test\\tool-alpha",
      active: true,
      tabs: [{ id: "tab-1", name: "chief", active: true }],
    },
  ];

  const panes = [
    {
      pane: "1",
      tab: "tab-1",
      terminal: "t69",
      cwd: "C:\\Users\\test\\tool-alpha",
      focused: true,
      app: "omp",
    },
  ];

  const terminals = [
    {
      address: "t69",
      agent: "omp",
      title: "π > 󰍩 PROMPT: Fix delegation prompt",
      foreground: {
        name: "omp.exe",
        argv: ["omp.exe", "--resume", sessionPath],
      },
      status: { app: "omp", state: "done" },
    },
  ];

  const agentsList = [
    {
      address: "t69",
      space: "w1",
      status: "done",
      title: "PROMPT: Fix delegation prompt",
    },
  ];

  const session = await captureSession(spaces, panes, terminals, null, agentsList);

  assert.equal(isValidSession(session), true);
  assert.equal(session.version, 3);
  assert.equal(session.workspaces.length, 1);

  const ws = session.workspaces[0];
  assert.equal(ws.id, "w1");
  assert.equal(ws.identity_cwd, "C:\\Users\\test\\tool-alpha");

  const pane1 = ws.tabs[0].panes["1"];
  assert.equal(pane1.agent, "omp");
  assert.equal(pane1.label, "π > 󰍩 PROMPT: Fix delegation prompt");
  assert.deepEqual(pane1.argv, ["omp", "--restore", sessionPath]);
  assert.deepEqual(pane1.agent_session, {
    source: "herdr:omp",
    agent: "omp",
    kind: "path",
    value: sessionPath,
  });
});

test("isPaneTouchedByUser detects user interaction and protects active pane", () => {
  // Pristine single idle workspace
  const cleanSpaces = [{ id: "w1", tabs: [{ id: "t1" }] }];
  const cleanPanes = [{ pane: "1", tab: "t1" }];
  const cleanTerminals = [{ address: "t1", turn: 0, foreground: { name: "nu.exe" } }];

  assert.equal(
    isPaneTouchedByUser(cleanSpaces, cleanPanes, cleanTerminals, null),
    false,
  );

  // User ran a command (turn > 0)
  assert.equal(
    isPaneTouchedByUser(
      cleanSpaces,
      cleanPanes,
      [{ address: "t1", turn: 1, foreground: { name: "nu.exe" } }],
      null,
    ),
    true,
  );

  // Running non-shell foreground application
  assert.equal(
    isPaneTouchedByUser(
      cleanSpaces,
      cleanPanes,
      [{ address: "t1", turn: 0, foreground: { name: "omp.exe" } }],
      null,
    ),
    true,
  );

  // Terminal has scrollback history
  assert.equal(
    isPaneTouchedByUser(
      cleanSpaces,
      cleanPanes,
      [{ address: "t1", turn: 0, scroll: { total: 120 } }],
      null,
    ),
    true,
  );

  // Multiple workspaces open
  assert.equal(
    isPaneTouchedByUser(
      [{ id: "w1" }, { id: "w2" }],
      cleanPanes,
      cleanTerminals,
      null,
    ),
    true,
  );
});

test("resolvePaneArgv translates agent_session into relaunch command for restore", () => {
  const paneWithSession = {
    agent_session: {
      source: "herdr:omp",
      agent: "omp",
      kind: "path",
      value: "C:\\sessions\\test.jsonl",
    },
  };
  assert.deepEqual(resolvePaneArgv(paneWithSession), [
    "omp",
    "--restore",
    "C:\\sessions\\test.jsonl",
  ]);

  const paneWithAgentOnly = {
    agent: "omp",
  };
  assert.deepEqual(resolvePaneArgv(paneWithAgentOnly), ["omp"]);

  const paneWithShell = {
    argv: ["nu.exe"],
  };
  assert.equal(resolvePaneArgv(paneWithShell), undefined);
});

test("reconcileSessionWithSnapshot restores stripped agent state after app rewrite", () => {
  const sessionPath = "C:\\Users\\test\\.omp\\agent\\sessions\\2026-11-28.jsonl";

  // Degraded session.json rewritten by app during shutdown
  const degradedSession = {
    version: 3,
    workspaces: [
      {
        id: "w1Y",
        identity_cwd: "C:\\Users\\test\\tool-alpha",
        tabs: [
          {
            id: "tb1",
            custom_name: "1 · nu",
            panes: {
              "1": {
                cwd: "C:\\Users\\test\\tool-alpha",
                label: "nu",
                argv: ["nu.exe"],
              },
            },
          },
        ],
      },
    ],
  };

  // Full snapshot saved before shutdown
  const snapshot = {
    version: 3,
    workspaces: [
      {
        id: "w1Y",
        identity_cwd: "C:\\Users\\test\\tool-alpha",
        tabs: [
          {
            id: "tb1",
            custom_name: "1 · PROMPT: Fix delegation prompt",
            panes: {
              "1": {
                cwd: "C:\\Users\\test\\tool-alpha",
                label: "PROMPT: Fix delegation prompt",
                agent: "omp",
                agent_session: {
                  source: "herdr:omp",
                  agent: "omp",
                  kind: "path",
                  value: sessionPath,
                },
              },
            },
          },
        ],
      },
    ],
    workers: [{
      parent_session: sessionPath,
      agent: "omp",
      agent_session: {
        source: "herdr:omp",
        agent: "omp",
        kind: "path",
        value: "C:\\Users\\test\\.omp\\agent\\sessions\\worker.jsonl",
      },
      argv: ["omp", "--restore", "C:\\Users\\test\\.omp\\agent\\sessions\\worker.jsonl"],
      cwd: "C:\\Users\\test\\bunny-chief-of-staff",
    }],
  };

  const healed = reconcileSessionWithSnapshot(degradedSession, snapshot);

  const pane1 = healed.workspaces[0].tabs[0].panes["1"];
  assert.equal(pane1.label, "PROMPT: Fix delegation prompt");
  assert.equal(pane1.agent, "omp");
  assert.deepEqual(pane1.agent_session, {
    source: "herdr:omp",
    agent: "omp",
    kind: "path",
    value: sessionPath,
  });
  assert.deepEqual(pane1.argv, ["omp", "--restore", sessionPath]);
  assert.equal(healed.workers[0].parent_session, sessionPath);
  assert.equal(healed.workers[0].agent_session.value, "C:\\Users\\test\\.omp\\agent\\sessions\\worker.jsonl");
  assert.equal(
    healed.workspaces[0].tabs[0].custom_name,
    "1 · PROMPT: Fix delegation prompt",
  );
});

test("snapshot worker recovery preserves legacy ledgers but respects authoritative emptiness", async () => {
  const captured = await captureSession(
    [{ id: "chief-space", folder: "C:/project", tabs: [{ id: "chief-tab", name: "chief" }] }],
    [{ pane: "chief-pane", tab: "chief-tab", terminal: "chief-terminal", cwd: "C:/project" }],
    [{ address: "chief-terminal", cwd: "C:/project", foreground: { name: "nu.exe", argv: ["nu.exe"] } }],
  );
  assert.deepEqual(captured.workers, []);
  assert.equal(captured.workers_complete, false, "a capture without prior worker identities cannot prove removals");

  const makeWorker = (value, label) => ({
    parent_session: "C:/sessions/chief.jsonl",
    agent: "omp",
    agent_session: { source: "herdr:omp", agent: "omp", kind: "path", value },
    argv: ["omp", "--restore", value],
    cwd: "C:/project",
    label,
  });
  const snapshotWorker = makeWorker("C:/sessions/worker.jsonl", "snapshot worker");
  const legacyCapture = { ...captured };
  delete legacyCapture.workers_complete;
  const recovered = reconcileSessionWithSnapshot(legacyCapture, {
    ...captured,
    workers: [snapshotWorker],
  });
  assert.deepEqual(
    recovered.workers,
    [{ ...snapshotWorker, restorable: false }],
    "legacy snapshot recovery preserves data without treating stale worker state as launch authority",
  );

  const authoritativeEmpty = reconcileSessionWithSnapshot(
    { ...captured, workers_complete: true, workers: [] },
    { ...captured, workers: [snapshotWorker] },
  );
  assert.deepEqual(authoritativeEmpty.workers, [], "a complete current capture must not resurrect removed workers");

  const primaryWorker = makeWorker("C:\\Sessions\\Worker.jsonl", "primary worker");
  const duplicateSnapshotWorker = makeWorker("c:/sessions/worker.jsonl", "stale snapshot worker");
  const additionalSnapshotWorker = makeWorker("C:/sessions/worker-2.jsonl", "second worker");
  const merged = reconcileSessionWithSnapshot(
    { ...legacyCapture, workers: [primaryWorker] },
    { ...captured, workers: [duplicateSnapshotWorker, additionalSnapshotWorker] },
  );
  assert.deepEqual(merged.workers, [
    primaryWorker,
    { ...additionalSnapshotWorker, restorable: false },
  ]);
});

test("captureSession marks workers removed only when their prior terminal is explicitly non-live", async () => {
  const before = {
    workspaces: [{ id: "chief-space", tabs: [{ id: "chief-tab", panes: {} }] }],
    workers: [{
      terminal_address: "worker-1",
      parent_address: "chief-terminal",
      parent_session: "C:/sessions/chief.jsonl",
      agent: "omp",
      agent_session: { value: "C:/sessions/worker.jsonl" },
      argv: ["omp", "--restore", "C:/sessions/worker.jsonl"],
    }],
  };
  const capture = await captureSession(
    [{ id: "chief-space", folder: "C:/project", tabs: [{ id: "chief-tab", name: "chief" }] }],
    [{ pane: "chief-pane", tab: "chief-tab", terminal: "chief-terminal", cwd: "C:/project" }],
    [
      { address: "chief-terminal", foreground: { name: "omp.exe", argv: ["omp", "--resume", "C:/sessions/chief.jsonl"] } },
      { address: "worker-1", parent: "chief-terminal", state: "exited", foreground: { name: "omp.exe" } },
    ],
    null,
    [],
    { previousSession: before },
  );
  assert.deepEqual(capture.workers, []);
  assert.equal(capture.workers_complete, true);
  const reconciled = reconcileSessionWithSnapshot(capture, { ...before, workers: before.workers });
  assert.deepEqual(reconciled.workers, [], "explicit exit is authoritative and does not resurrect the ledger worker");
  const ambiguous = await captureSession(
    [{ id: "chief-space", folder: "C:/project", tabs: [{ id: "chief-tab", name: "chief" }] }],
    [{ pane: "chief-pane", tab: "chief-tab", terminal: "chief-terminal", cwd: "C:/project" }],
    [{ address: "chief-terminal", foreground: { name: "omp.exe", argv: ["omp", "--resume", "C:/sessions/chief.jsonl"] } }],
    null,
    [],
    { previousSession: before },
  );
  assert.equal(ambiguous.workers.length, 1);
  assert.equal(ambiguous.workers[0].restorable, false);
  assert.ok(Number.isFinite(ambiguous.workers[0].held_since), "an unverified record carries the time it was first held");
  assert.deepEqual({ ...ambiguous.workers[0], restorable: undefined, held_since: undefined }, { ...before.workers[0], restorable: undefined, held_since: undefined });
  assert.equal(ambiguous.workers_complete, false, "a missing terminal is ambiguous, not removal evidence");
  assert.deepEqual(
    decideSessionSave({
      capture: ambiguous,
      lastGood: before,
      restoring: false,
      graceUntil: 9999,
      now: 10000,
    }),
    { save: true, reason: "settled" },
    "quarantining the prior worker preserves its data without blocking other saves",
  );
});

test("reconcileSessionWithSnapshot handles missing or empty sessions gracefully", () => {
  const snapshot = {
    version: 3,
    workspaces: [{ id: "w1", tabs: [] }],
  };

  assert.deepEqual(reconcileSessionWithSnapshot(null, snapshot), snapshot);
  assert.deepEqual(
    reconcileSessionWithSnapshot({ version: 3, workspaces: [] }, snapshot),
    snapshot,
  );
  assert.deepEqual(reconcileSessionWithSnapshot(snapshot, null), snapshot);
});

test("headless harness: persisted agent pane round-trips to relaunch commands without clobbering touched pane", () => {
  const sessionPath = "C:\\Users\\test\\.omp\\agent\\sessions\\worker-session.jsonl";

  // Reconciled session ready for restore
  const sessionToRestore = {
    version: 3,
    active: 0,
    workspaces: [
      {
        id: "wChief",
        custom_name: "chief-workspace",
        identity_cwd: "C:\\Users\\test\\chief",
        tabs: [
          {
            id: "tab1",
            custom_name: "chief-agent",
            panes: {
              "1": {
                cwd: "C:\\Users\\test\\chief",
                label: "PROMPT: Task orchestration",
                agent: "omp",
                agent_session: {
                  source: "herdr:omp",
                  agent: "omp",
                  kind: "path",
                  value: sessionPath,
                },
              },
              "2": {
                cwd: "C:\\Users\\test\\chief",
                label: "worker-agent",
                agent: "omp",
              },
            },
          },
        ],
      },
    ],
  };

  // Case A: Untouched initial pane -> launches new space with argv and closes dummy initial space
  {
    const recordedCommands = [];
    const mockRun = (cmd, args) => {
      recordedCommands.push({ cmd, args });
    };

    const initialSpaces = [{ id: "init-1", tabs: [{ id: "tab-init" }] }];
    const initialPanes = [{ pane: "1", tab: "tab-init" }];
    const initialTerminals = [{ address: "init-term", turn: 0, foreground: { name: "nu.exe" } }];

    const touched = isPaneTouchedByUser(initialSpaces, initialPanes, initialTerminals, null);
    assert.equal(touched, false);

    // Run headless restore simulation
    const ws = sessionToRestore.workspaces[0];
    const firstPane = ws.tabs[0].panes["1"];
    const argv0 = resolvePaneArgv(firstPane);
    assert.deepEqual(argv0, ["omp", "--restore", sessionPath]);

    // Untouched space allows closing initial dummy space after spawning configured space
    mockRun("space.new", {
      name: ws.custom_name,
      folder: ws.identity_cwd,
      tab: ws.tabs[0].custom_name,
      argv: argv0,
      focus: false,
    });
    mockRun("space.close", { id: initialSpaces[0].id, confirmed: true });

    // Second split pane
    const secondPane = ws.tabs[0].panes["2"];
    const argv1 = resolvePaneArgv(secondPane);
    assert.deepEqual(argv1, ["omp"]);
    mockRun("terminal.open", {
      folder: secondPane.cwd,
      argv: argv1,
      place: "right",
      name: secondPane.label,
    });

    // Verifications
    assert.equal(recordedCommands.length, 3);
    assert.equal(recordedCommands[0].cmd, "space.new");
    assert.equal(recordedCommands[0].args.tab, "chief-agent");
    assert.deepEqual(recordedCommands[0].args.argv, ["omp", "--restore", sessionPath]);
    assert.equal(recordedCommands[1].cmd, "space.close");
    assert.equal(recordedCommands[1].args.id, "init-1");
    assert.equal(recordedCommands[2].cmd, "terminal.open");
    assert.deepEqual(recordedCommands[2].args.argv, ["omp"]);
    assert.equal(recordedCommands[2].args.name, "worker-agent");
  }

  // Case B: User already touched initial pane -> does NOT close initial pane
  {
    const recordedCommands = [];
    const mockRun = (cmd, args) => {
      recordedCommands.push({ cmd, args });
    };

    const touchedSpaces = [{ id: "init-touched", tabs: [{ id: "tab-touched" }] }];
    const touchedPanes = [{ pane: "1", tab: "tab-touched" }];
    const touchedTerminals = [
      { address: "touched-term", turn: 2, foreground: { name: "nu.exe" } },
    ];

    const touched = isPaneTouchedByUser(touchedSpaces, touchedPanes, touchedTerminals, null);
    assert.equal(touched, true);

    const ws = sessionToRestore.workspaces[0];
    const firstPane = ws.tabs[0].panes["1"];
    const argv0 = resolvePaneArgv(firstPane);

    // Spawns new space without closing touched space
    mockRun("space.new", {
      name: ws.custom_name,
      folder: ws.identity_cwd,
      tab: ws.tabs[0].custom_name,
      argv: argv0,
      focus: false,
    });

    const closeCall = recordedCommands.find(c => c.cmd === "space.close");
    assert.equal(closeCall, undefined, "Touched space must never be closed");
    assert.equal(recordedCommands.length, 1);
  }
});

test("cleanTitle and getOmpSessionSlug format sessions and titles correctly", () => {
  // Strips shell prompts, tab indices, icon glyphs
  assert.equal(
    cleanTitle("π > 󰆓 SESS: Fix herdr OMP session restore on Windows"),
    "SESS: Fix herdr OMP session restore on Windows",
  );
  assert.equal(
    cleanTitle("1 · 󰗴 TITLE: Fix herdr theme loading"),
    "TITLE: Fix herdr theme loading",
  );
  assert.equal(
    cleanTitle("  >  2 - Task title  "),
    "Task title",
  );

  // Slug derivation
  assert.equal(
    getOmpSessionSlug(
      "C:/workspace/demo/src/tool-alpha",
      "C:/workspace/demo",
    ),
    "-src-tool-alpha",
  );
  assert.equal(
    getOmpSessionSlug("C:/workspace/demo", "C:/workspace/demo"),
    "-",
  );
  assert.equal(
    getOmpSessionSlug("C:/tmp/project", "C:/workspace/demo"),
    "-tmp-project",
  );
});

test("discoverOmpSession performs exact-cwd match and ignores mismatched cwds", async (t) => {
  const tmpBase = path.join(process.cwd(), ".tmp", `test-omp-discovery-${Date.now()}`);
  fs.mkdirSync(tmpBase, { recursive: true });
  t.after(() => {
    try {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    } catch {}
  });

  const homeDir = "C:/workspace/user";
  const repoA = "C:/workspace/user/repo-a";
  const repoB = "C:/workspace/user/repo-b";

  const slugDirA = path.join(tmpBase, "-repo-a");
  const slugDirB = path.join(tmpBase, "-repo-b");
  fs.mkdirSync(slugDirA, { recursive: true });
  fs.mkdirSync(slugDirB, { recursive: true });

  const fileA = path.join(slugDirA, "2026-11-30T01-00-00-000Z_uuid-a.jsonl");
  const contentA =
    JSON.stringify({ type: "title", v: 1, title: "Session A" }) + "\n" +
    JSON.stringify({ type: "session", version: 3, id: "uuid-a", cwd: repoA, timestamp: "2026-11-30T01:00:00.000Z" }) + "\n";
  fs.writeFileSync(fileA, contentA, "utf8");

  const fileB = path.join(slugDirB, "2026-11-30T02-00-00-000Z_uuid-b.jsonl");
  const contentB =
    JSON.stringify({ type: "title", v: 1, title: "Session B" }) + "\n" +
    JSON.stringify({ type: "session", version: 3, id: "uuid-b", cwd: repoB, timestamp: "2026-11-30T02:00:00.000Z" }) + "\n";
  fs.writeFileSync(fileB, contentB, "utf8");

  const discoveredA = await discoverOmpSession(
    { cwd: repoA },
    { sessionsDir: tmpBase, homeDir, bypassCache: true },
  );
  assert.equal(normalizePath(discoveredA), normalizePath(fileA));

  const discoveredB = await discoverOmpSession(
    { cwd: repoB },
    { sessionsDir: tmpBase, homeDir, bypassCache: true },
  );
  assert.equal(normalizePath(discoveredB), normalizePath(fileB));
});

test("discoverOmpSession title disambiguation between two sessions in the same cwd", async (t) => {
  const tmpBase = path.join(process.cwd(), ".tmp", `test-omp-title-${Date.now()}`);
  const slugDir = path.join(tmpBase, "-repo");
  fs.mkdirSync(slugDir, { recursive: true });
  t.after(() => {
    try {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    } catch {}
  });

  const repo = "C:/workspace/user/repo";

  // Older session 1
  const file1 = path.join(slugDir, "2026-11-30T01-00-00-000Z_uuid-1.jsonl");
  const content1 =
    JSON.stringify({ type: "title", v: 1, title: "󰆓 SESS: Fix herdr OMP session restore on Windows", updatedAt: "2026-11-30T01:00:00.000Z" }) + "\n" +
    JSON.stringify({ type: "session", version: 3, id: "uuid-1", cwd: repo, timestamp: "2026-11-30T01:00:00.000Z" }) + "\n";
  fs.writeFileSync(file1, content1, "utf8");

  // Newer session 2
  const file2 = path.join(slugDir, "2026-11-30T02-00-00-000Z_uuid-2.jsonl");
  const content2 =
    JSON.stringify({ type: "title", v: 1, title: "󰗴 TITLE: Fix herdr theme loading lag", updatedAt: "2026-11-30T02:00:00.000Z" }) + "\n" +
    JSON.stringify({ type: "session", version: 3, id: "uuid-2", cwd: repo, timestamp: "2026-11-30T02:00:00.000Z" }) + "\n";
  fs.writeFileSync(file2, content2, "utf8");

  // Title matching session 1 selects session 1 even though session 2 is newer
  const match1 = await discoverOmpSession(
    { cwd: repo, title: "π > 󰆓 SESS: Fix herdr OMP session restore on Windows" },
    { sessionsDir: tmpBase, homeDir: "C:/workspace/user", bypassCache: true },
  );
  assert.equal(normalizePath(match1), normalizePath(file1));

  // Title matching session 2 selects session 2
  const match2 = await discoverOmpSession(
    { cwd: repo, title: "Fix herdr theme loading lag" },
    { sessionsDir: tmpBase, homeDir: "C:/workspace/user", bypassCache: true },
  );
  assert.equal(normalizePath(match2), normalizePath(file2));
});

test("discoverOmpSession newest-wins tie-break when titles are equal or not specified", async (t) => {
  const tmpBase = path.join(process.cwd(), ".tmp", `test-omp-tiebreak-${Date.now()}`);
  const slugDir = path.join(tmpBase, "-repo");
  fs.mkdirSync(slugDir, { recursive: true });
  t.after(() => {
    try {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    } catch {}
  });

  const repo = "C:/workspace/user/repo";

  const fileOld = path.join(slugDir, "2026-11-30T01-00-00-000Z_uuid-old.jsonl");
  const contentOld =
    JSON.stringify({ type: "title", v: 1, title: "Common task", updatedAt: "2026-11-30T01:00:00.000Z" }) + "\n" +
    JSON.stringify({ type: "session", version: 3, id: "uuid-old", cwd: repo, timestamp: "2026-11-30T01:00:00.000Z" }) + "\n";
  fs.writeFileSync(fileOld, contentOld, "utf8");

  const fileNew = path.join(slugDir, "2026-11-30T03-00-00-000Z_uuid-new.jsonl");
  const contentNew =
    JSON.stringify({ type: "title", v: 1, title: "Common task", updatedAt: "2026-11-30T03:00:00.000Z" }) + "\n" +
    JSON.stringify({ type: "session", version: 3, id: "uuid-new", cwd: repo, timestamp: "2026-11-30T03:00:00.000Z" }) + "\n";
  fs.writeFileSync(fileNew, contentNew, "utf8");

  const result = await discoverOmpSession(
    { cwd: repo, title: "Common task" },
    { sessionsDir: tmpBase, homeDir: "C:/workspace/user", bypassCache: true },
  );
  assert.equal(normalizePath(result), normalizePath(fileNew));
});

test("discoverOmpSession no-match fallback degrades to bare ['omp']", async () => {
  const emptyBase = path.join(process.cwd(), ".tmp", "non-existent-sessions-dir");

  const result = await discoverOmpSession(
    { cwd: "C:/nonexistent/path" },
    { sessionsDir: emptyBase, bypassCache: true },
  );
  assert.equal(result, null);

  const agentSession = await resolveAgentSession(
    { cwd: "C:/nonexistent/path" },
    null,
    null,
    "omp",
    { sessionsDir: emptyBase, bypassCache: true },
  );
  assert.deepEqual(agentSession, {
    source: "herdr:omp",
    agent: "omp",
    kind: "path",
    value: null,
  });

  const argv = resolveEffectiveArgv(null, null, "omp", agentSession);
  assert.deepEqual(argv, ["omp"]);

  const paneArgv = resolvePaneArgv({ agent_session: agentSession });
  assert.deepEqual(paneArgv, ["omp"]);
});

test("discoverOmpSession bounds work with read cap (maxFiles)", async (t) => {
  const tmpBase = path.join(process.cwd(), ".tmp", `test-omp-cap-${Date.now()}`);
  const slugDir = path.join(tmpBase, "-capped-repo");
  fs.mkdirSync(slugDir, { recursive: true });
  t.after(() => {
    try {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    } catch {}
  });

  const repo = "C:/workspace/user/capped-repo";

  // Generate 25 session files
  for (let i = 1; i <= 25; i++) {
    const pad = String(i).padStart(2, "0");
    const filename = `2026-11-30T01-${pad}-00-000Z_uuid-${pad}.jsonl`;
    const content =
      JSON.stringify({ type: "title", v: 1, title: `Task ${pad}` }) + "\n" +
      JSON.stringify({ type: "session", version: 3, id: `uuid-${pad}`, cwd: repo }) + "\n";
    fs.writeFileSync(path.join(slugDir, filename), content, "utf8");
  }

  const report = {};
  const inspectedFiles = [];

  await discoverOmpSession(
    { cwd: repo, title: "Task 01" },
    {
      sessionsDir: tmpBase,
      homeDir: "C:/workspace/user",
      maxFiles: 5,
      bypassCache: true,
      report,
      onInspectFile: (filePath) => inspectedFiles.push(filePath),
    },
  );

  assert.equal(report.readCount, 5, "Must respect maxFiles cap");
  assert.equal(inspectedFiles.length, 5);
});

test("antigravity agent without a known conversation launches plain agy", async () => {
  // detectAgent recognizes antigravity and agy
  assert.equal(detectAgent({ app: "antigravity" }, null, null), "antigravity");
  assert.equal(detectAgent({ app: "agy" }, null, null), "antigravity");
  assert.equal(detectAgent(null, { agent: "antigravity" }, null), "antigravity");
  assert.equal(
    detectAgent(null, { foreground: { name: "agy.exe" } }, null),
    "antigravity",
  );

  // no folder to look in: a plain record, no invented conversation id
  const session = await resolveAgentSession(null, null, null, "antigravity");
  assert.deepEqual(session, {
    source: "herdr:antigravity",
    agent: "antigravity",
    kind: "id",
    value: null,
  });

  // resolveEffectiveArgv & resolvePaneArgv return ["agy"]
  assert.deepEqual(resolveEffectiveArgv(null, null, "antigravity", session), ["agy"]);
  assert.deepEqual(resolvePaneArgv({ agent: "antigravity" }), ["agy"]);
  assert.deepEqual(resolvePaneArgv({ agent_session: session }), ["agy"]);
});

test("discoverOmpSession in-memory cache avoids redundant disk reads within TTL", async (t) => {
  const tmpBase = path.join(process.cwd(), ".tmp", `test-omp-cache-${Date.now()}`);
  const slugDir = path.join(tmpBase, "-cached-repo");
  fs.mkdirSync(slugDir, { recursive: true });
  t.after(() => {
    try {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    } catch {}
    clearSessionDiscoveryCache();
  });

  const repo = "C:/workspace/user/cached-repo";
  const file = path.join(slugDir, "2026-11-30T01-00-00-000Z_uuid-cache.jsonl");
  const content =
    JSON.stringify({ type: "title", v: 1, title: "Cached Task" }) + "\n" +
    JSON.stringify({ type: "session", version: 3, id: "uuid-cache", cwd: repo }) + "\n";
  fs.writeFileSync(file, content, "utf8");

  clearSessionDiscoveryCache();

  let readCount = 0;
  const opt = {
    sessionsDir: tmpBase,
    homeDir: "C:/workspace/user",
    onInspectFile: () => readCount++,
  };

  // First call reads from disk
  const res1 = await discoverOmpSession({ cwd: repo, title: "Cached Task" }, opt);
  assert.equal(normalizePath(res1), normalizePath(file));
  assert.equal(readCount, 1);

  // Second call uses in-memory cache (no file read)
  const res2 = await discoverOmpSession({ cwd: repo, title: "Cached Task" }, opt);
  assert.equal(normalizePath(res2), normalizePath(file));
  assert.equal(readCount, 1, "Cache hit must not inspect files again");
});

test("restore applied twice with the same session creates spaces only the first time", async (t) => {
  const tmpBase = path.join(process.cwd(), ".tmp", `test-restore-twice-${Date.now()}`);
  const markerFile = path.join(tmpBase, "session-restore-marker.json");
  fs.mkdirSync(tmpBase, { recursive: true });
  t.after(async () => {
    try {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    } catch {}
    await clearRestoreMarker({ markerPath: markerFile });
  });

  await clearRestoreMarker({ markerPath: markerFile });

  let liveSpaces = [
    { id: "init-space-1", folder: "C:/workspace/default", tabs: [{ id: "tab-init" }] },
  ];
  const livePanes = [{ pane: "1", tab: "tab-init", cwd: "C:/workspace/default" }];
  const liveTerminals = [{ address: "term-init", turn: 0, cwd: "C:/workspace/default", foreground: { name: "nu.exe" } }];

  const commands = [];
  let nextId = 100;
  const mockRun = (cmd, args) => {
    commands.push({ cmd, args });
    if (cmd === "space.new") {
      const newSpace = {
        id: `space-${nextId++}`,
        custom_name: args.name,
        folder: args.folder,
        tabs: [{ id: `tab-${nextId}`, custom_name: args.tab }],
      };
      liveSpaces.push(newSpace);
    } else if (cmd === "space.rename") {
      const target = liveSpaces.find((s) => s.id === args.id);
      if (target) {
        target.custom_name = args.name;
        target.folder = "C:/workspace/dev-a";
        livePanes[0].cwd = "C:/workspace/dev-a";
      }
    }
  };

  const session = {
    version: 3,
    timestamp: 1732950000000,
    active: 0,
    workspaces: [
      {
        custom_name: "dev-a",
        identity_cwd: "C:/workspace/dev-a",
        tabs: [
          {
            custom_name: "dev-a",
            panes: {
              "1": {
                cwd: "C:/workspace/dev-a",
                label: "nu.exe",
                argv: ["nu.exe"],
              },
            },
          },
        ],
      },
      {
        custom_name: "dev-b",
        identity_cwd: "C:/workspace/dev-b",
        tabs: [
          {
            custom_name: "dev-b",
            panes: {
              "1": {
                cwd: "C:/workspace/dev-b",
                label: "nu.exe",
                argv: ["nu.exe"],
              },
            },
          },
        ],
      },
    ],
  };

  const env = {
    run: mockRun,
    spaces: () => liveSpaces,
    panes: () => livePanes,
    terminals: () => liveTerminals,
    agents: () => [],
    focused: () => null,
    markerPath: markerFile,
  };

  // First restore call
  const firstResult = await applySessionRestore(session, env);
  assert.equal(firstResult.success, true);
  assert.equal(firstResult.spacesRestored, 2);
  const spaceNewCallsFirst = commands.filter((c) => c.cmd === "space.new").length;

  // Second restore call with identical session
  const secondResult = await applySessionRestore(session, env);
  assert.equal(secondResult.success, true);
  assert.equal(secondResult.skipped, true);
  assert.equal(secondResult.spacesRestored, 0);

  const spaceNewCallsSecond = commands.filter((c) => c.cmd === "space.new").length;
  assert.equal(spaceNewCallsSecond, spaceNewCallsFirst, "No additional space.new commands on second restore");

  // Even if forced on second restore, key deduplication prevents recreating existing spaces
  const forcedResult = await applySessionRestore(session, { ...env, force: true });
  assert.equal(forcedResult.success, true);
  assert.equal(forcedResult.spacesRestored, 0, "Forced restore must create 0 duplicate spaces when all exist");
  const spaceNewCallsForced = commands.filter((c) => c.cmd === "space.new").length;
  assert.equal(spaceNewCallsForced, spaceNewCallsFirst, "Key dedupe prevents duplicate spaces even when forced");
});

test("restore does nothing when every workspace already exists", async (t) => {
  const tmpBase = path.join(process.cwd(), ".tmp", `test-restore-exists-${Date.now()}`);
  const markerFile = path.join(tmpBase, "session-restore-marker.json");
  fs.mkdirSync(tmpBase, { recursive: true });
  t.after(async () => {
    try {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    } catch {}
    await clearRestoreMarker({ markerPath: markerFile });
  });

  await clearRestoreMarker({ markerPath: markerFile });

  // Live spaces already have dev-a and dev-b
  const liveSpaces = [
    {
      id: "live-space-1",
      custom_name: "dev-a",
      folder: "C:/workspace/dev-a",
      tabs: [{ id: "tab-1", custom_name: "dev-a" }],
    },
    {
      id: "live-space-2",
      custom_name: "dev-b",
      folder: "C:/workspace/dev-b",
      tabs: [{ id: "tab-2", custom_name: "dev-b" }],
    },
  ];
  const livePanes = [
    { pane: "1", tab: "tab-1", cwd: "C:/workspace/dev-a" },
    { pane: "2", tab: "tab-2", cwd: "C:/workspace/dev-b" },
  ];
  const liveTerminals = [
    { address: "term-1", cwd: "C:/workspace/dev-a", foreground: { name: "nu.exe" } },
    { address: "term-2", cwd: "C:/workspace/dev-b", foreground: { name: "nu.exe" } },
  ];

  const commands = [];
  const mockRun = (cmd, args) => {
    commands.push({ cmd, args });
  };

  const session = {
    version: 3,
    timestamp: 1732951000000,
    active: 0,
    workspaces: [
      {
        custom_name: "dev-a",
        identity_cwd: "C:/workspace/dev-a",
        tabs: [
          {
            custom_name: "dev-a",
            panes: {
              "1": { cwd: "C:/workspace/dev-a", label: "nu.exe" },
            },
          },
        ],
      },
      {
        custom_name: "dev-b",
        identity_cwd: "C:/workspace/dev-b",
        tabs: [
          {
            custom_name: "dev-b",
            panes: {
              "1": { cwd: "C:/workspace/dev-b", label: "nu.exe" },
            },
          },
        ],
      },
    ],
  };

  // Run with force: true so it checks live space keys instead of skipping on marker
  const result = await applySessionRestore(session, {
    force: true,
    run: mockRun,
    spaces: () => liveSpaces,
    panes: () => livePanes,
    terminals: () => liveTerminals,
    agents: () => [],
    focused: () => null,
    markerPath: markerFile,
  });

  assert.equal(result.success, true);
  assert.equal(result.spacesRestored, 0);
  assert.equal(result.tabsRestored, 0);

  const spaceNewCalls = commands.filter((c) => c.cmd === "space.new");
  assert.equal(spaceNewCalls.length, 0, "Must not create any spaces when every workspace is already live");
});

test("capture dedupes a session containing 3 identical workspaces down to 1", async () => {
  // 3 identical spaces representing the duplication runaway bug reported by the engineer
  const duplicateSpaces = [
    { id: "space-1", custom_name: "dev-a", folder: "C:/workspace/dev-a", tabs: [{ id: "tab-1", custom_name: "dev-a" }] },
    { id: "space-2", custom_name: "dev-a", folder: "C:/workspace/dev-a", tabs: [{ id: "tab-2", custom_name: "dev-a" }] },
    { id: "space-3", custom_name: "dev-a", folder: "C:/workspace/dev-a", tabs: [{ id: "tab-3", custom_name: "dev-a" }] },
  ];
  const duplicatePanes = [
    { pane: "1", tab: "tab-1", cwd: "C:/workspace/dev-a", terminal: "term-1" },
    { pane: "2", tab: "tab-2", cwd: "C:/workspace/dev-a", terminal: "term-2" },
    { pane: "3", tab: "tab-3", cwd: "C:/workspace/dev-a", terminal: "term-3" },
  ];
  const duplicateTerminals = [
    { address: "term-1", cwd: "C:/workspace/dev-a", foreground: { name: "nu.exe" } },
    { address: "term-2", cwd: "C:/workspace/dev-a", foreground: { name: "nu.exe" } },
    { address: "term-3", cwd: "C:/workspace/dev-a", foreground: { name: "nu.exe" } },
  ];

  // Capture session should deduplicate 3 spaces into 1
  const session = await captureSession(
    duplicateSpaces,
    duplicatePanes,
    duplicateTerminals,
    null,
    [],
  );

  assert.equal(session.workspaces.length, 1, "Must collapse 3 identical workspaces down to 1");
  assert.equal(session.workspaces[0].custom_name, "dev-a");
  assert.equal(normalizePath(session.workspaces[0].identity_cwd), "C:/workspace/dev-a");

  // Also test direct dedupeWorkspaces helper
  const rawWorkspaces = [
    {
      custom_name: "dev-a",
      identity_cwd: "C:/workspace/dev-a",
      tabs: [{ panes: { "1": { cwd: "C:/workspace/dev-a", label: "nu.exe" } } }],
    },
    {
      custom_name: "dev-a",
      identity_cwd: "C:/workspace/dev-a",
      tabs: [{ panes: { "1": { cwd: "C:/workspace/dev-a", label: "nu.exe" } } }],
    },
    {
      custom_name: "dev-a",
      identity_cwd: "C:/workspace/dev-a",
      tabs: [{ panes: { "1": { cwd: "C:/workspace/dev-a", label: "nu.exe" } } }],
    },
  ];
  const deduped = dedupeWorkspaces(rawWorkspaces);
  assert.equal(deduped.length, 1, "dedupeWorkspaces collapses 3 identical workspaces to 1");
});

test("the marker blocks automatic restore on re-init but not a manual restore", async (t) => {
  const tmpBase = path.join(process.cwd(), ".tmp", `test-marker-blocks-${Date.now()}`);
  const markerFile = path.join(tmpBase, "session-restore-marker.json");
  fs.mkdirSync(tmpBase, { recursive: true });
  t.after(async () => {
    try {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    } catch {}
    await clearRestoreMarker({ markerPath: markerFile });
  });

  await clearRestoreMarker({ markerPath: markerFile });

  const sessionTimestamp = 1732952000000;
  const session = {
    version: 3,
    timestamp: sessionTimestamp,
    workspaces: [
      {
        custom_name: "worker",
        identity_cwd: "C:/workspace/test/worker",
        tabs: [{ custom_name: "main", panes: { "1": { cwd: "C:/workspace/test/worker" } } }],
      },
    ],
  };

  const markerOptions = { markerPath: markerFile };

  // Initial state: no marker -> automatic restore is needed
  assert.equal(await isRestoreNeeded(session, markerOptions), true);

  // Set marker to applied session timestamp (simulating successful restore or previous run)
  await setRestoreMarker(sessionTimestamp, markerOptions);

  const readMarker = await getRestoreMarker(markerOptions);
  assert.ok(readMarker, "Marker must exist on disk / memory");
  assert.equal(readMarker.appliedTimestamp, sessionTimestamp);
  assert.equal(readMarker.sessionTimestamp, sessionTimestamp);

  // Automatic check on re-init with same timestamp -> blocked!
  assert.equal(await isRestoreNeeded(session, markerOptions), false, "Marker blocks automatic restore on re-init");

  // Automatic check on re-init with older timestamp -> blocked!
  const olderSession = { ...session, timestamp: sessionTimestamp - 5000 };
  assert.equal(await isRestoreNeeded(olderSession, markerOptions), false, "Marker blocks older session restore");

  // A save after an applied restore is newer by definition; the live state decides, not the clock.
  const newerSession = { ...session, timestamp: sessionTimestamp + 5000 };
  assert.equal(await isRestoreNeeded(newerSession, markerOptions), false, "Newer session timestamp alone does not reopen the restore");

  // Manual restore (force: true) -> NEVER blocked by marker!
  assert.equal(await isRestoreNeeded(session, { ...markerOptions, force: true }), true, "Manual restore (force: true) is not blocked");

  // Verify applySessionRestore respects marker vs manual force
  let createdCount = 0;
  const mockRun = (cmd) => {
    if (cmd === "space.new") createdCount++;
  };
  const env = {
    run: mockRun,
    spaces: () => [],
    panes: () => [],
    terminals: () => [],
    agents: () => [],
    markerPath: markerFile,
  };

  // Automatic restore call with marker present -> skipped
  const autoResult = await applySessionRestore(session, env);
  assert.equal(autoResult.skipped, true);
  assert.equal(autoResult.spacesRestored, 0);
  assert.equal(createdCount, 0);

  // Manual restore call with force: true -> proceeds
  const manualResult = await applySessionRestore(session, { ...env, force: true });
  assert.equal(manualResult.success, true);
  assert.equal(manualResult.spacesRestored, 1);
  assert.equal(createdCount, 1);
});


test("discoverOmpSession skips claimed session paths and returns the next-best candidate", async (t) => {
  const tmpBase = path.join(process.cwd(), ".tmp", `test-omp-claims-${Date.now()}`);
  const slugDir = path.join(tmpBase, "-claimrepo");
  fs.mkdirSync(slugDir, { recursive: true });
  t.after(() => {
    try {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    } catch {}
    clearSessionDiscoveryCache();
  });

  const homeDir = "C:/workspace/user";
  const repo = "C:/workspace/user/claimrepo";

  const mkFile = (name, ts) => {
    const file = path.join(slugDir, name);
    const content =
      JSON.stringify({ type: "title", v: 1, title: `Claim task ${ts}` }) + "\n" +
      JSON.stringify({ type: "session", version: 3, id: `uuid-${ts}`, cwd: repo, timestamp: ts }) + "\n";
    fs.writeFileSync(file, content, "utf8");
    return file;
  };
  const fileOld = mkFile("2026-11-30T01-00-00-000Z_uuid-old.jsonl", "2026-11-30T01:00:00.000Z");
  const fileNew = mkFile("2026-11-30T02-00-00-000Z_uuid-new.jsonl", "2026-11-30T02:00:00.000Z");

  const baseOpts = { sessionsDir: tmpBase, homeDir, bypassCache: true };

  // No claims: newest session in the cwd wins.
  const first = await discoverOmpSession({ cwd: repo }, baseOpts);
  assert.equal(normalizePath(first), normalizePath(fileNew));

  // Newest claimed: discovery falls back to the next-best candidate.
  const claimedNew = new Set([normalizePath(fileNew).toLowerCase()]);
  const second = await discoverOmpSession({ cwd: repo }, { ...baseOpts, claimedSessions: claimedNew });
  assert.equal(normalizePath(second), normalizePath(fileOld));

  // Every candidate claimed: null, so the pane degrades to a bare ["omp"].
  const claimedBoth = new Set([
    normalizePath(fileNew).toLowerCase(),
    normalizePath(fileOld).toLowerCase(),
  ]);
  const third = await discoverOmpSession({ cwd: repo }, { ...baseOpts, claimedSessions: claimedBoth });
  assert.equal(third, null);

  // The claim filter also applies on cache hits: the cache stores the full
  // ordered candidate list, not a single frozen answer.
  clearSessionDiscoveryCache();
  const cachedOpts = { sessionsDir: tmpBase, homeDir };
  const c1 = await discoverOmpSession({ cwd: repo, title: "Unrelated" }, cachedOpts);
  assert.equal(normalizePath(c1), normalizePath(fileNew));
  const c2 = await discoverOmpSession(
    { cwd: repo, title: "Unrelated" },
    { ...cachedOpts, claimedSessions: claimedNew },
  );
  assert.equal(normalizePath(c2), normalizePath(fileOld));
});

test("captureSession never hands the same OMP session file to two panes", async (t) => {
  const tmpBase = path.join(process.cwd(), ".tmp", `test-omp-dupcapture-${Date.now()}`);
  const slugDir = path.join(tmpBase, "-duprepo");
  fs.mkdirSync(slugDir, { recursive: true });
  t.after(() => {
    try {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    } catch {}
    clearSessionDiscoveryCache();
  });

  const homeDir = "C:/workspace/user";
  const repo = "C:/workspace/user/duprepo";

  const mkFile = (name, ts) => {
    const file = path.join(slugDir, name);
    const content =
      JSON.stringify({ type: "title", v: 1, title: `Task ${ts}` }) + "\n" +
      JSON.stringify({ type: "session", version: 3, id: `uuid-${ts}`, cwd: repo, timestamp: ts }) + "\n";
    fs.writeFileSync(file, content, "utf8");
    return file;
  };
  const fileOld = mkFile("2026-11-30T01-00-00-000Z_uuid-a.jsonl", "2026-11-30T01:00:00.000Z");
  const fileNew = mkFile("2026-11-30T02-00-00-000Z_uuid-b.jsonl", "2026-11-30T02:00:00.000Z");

  // Three live omp panes share one cwd and match only on the exact-cwd rule,
  // so before the claim fix every pane pinned the same newest transcript
  // (the store.json bug: bunny-chief-2 and bunny-chief-1 both restored
  // 2026-11-30T04-08-08-558Z_01a22aa3....jsonl).
  const dupSpaces = [
    { id: "s1", custom_name: "alpha", folder: repo, tabs: [{ id: "t1", name: "pane-one" }] },
    { id: "s2", custom_name: "beta", folder: repo, tabs: [{ id: "t2", name: "pane-two" }] },
    { id: "s3", custom_name: "gamma", folder: repo, tabs: [{ id: "t3", name: "pane-three" }] },
  ];
  const dupPanes = [
    { pane: "1", tab: "t1", terminal: "term-1", cwd: repo },
    { pane: "1", tab: "t2", terminal: "term-2", cwd: repo },
    { pane: "1", tab: "t3", terminal: "term-3", cwd: repo },
  ];
  const dupTerminals = [
    { address: "term-1", foreground: { name: "omp.exe" } },
    { address: "term-2", foreground: { name: "omp.exe" } },
    { address: "term-3", foreground: { name: "omp.exe" } },
  ];

  const session = await captureSession(
    dupSpaces,
    dupPanes,
    dupTerminals,
    null,
    [],
    { sessionsDir: tmpBase, homeDir, bypassCache: true },
  );

  assert.equal(session.workspaces.length, 3);
  const argvs = session.workspaces.map((ws) => ws.tabs[0].panes["1"].argv);
  const restorePaths = argvs
    .filter((argv) => argv.includes("--restore"))
    .map((argv) => argv[argv.length - 1]);
  assert.equal(restorePaths.length, 2, "Exactly two panes may claim a transcript");
  assert.notEqual(
    normalizePath(restorePaths[0]).toLowerCase(),
    normalizePath(restorePaths[1]).toLowerCase(),
    "Claimed transcripts must be distinct",
  );
  const claimed = new Set(restorePaths.map((p) => normalizePath(p).toLowerCase()));
  assert.ok(claimed.has(normalizePath(fileNew).toLowerCase()));
  assert.ok(claimed.has(normalizePath(fileOld).toLowerCase()));
  assert.deepEqual(argvs[2], ["omp"], "The pane with no remaining candidate launches bare omp");
});

test("captureSession keeps background workers linked to the correct chief session", async () => {
  const chiefs = [
    { id: "chief-a", path: "C:/sessions/chief-a.jsonl", worker: "C:/sessions/worker-a.jsonl" },
    { id: "chief-b", path: "C:/sessions/chief-b.jsonl", worker: "C:/sessions/worker-b.jsonl" },
  ];
  const spaces = chiefs.map((chief, i) => ({
    id: `space-${i}`,
    custom_name: `chief-${i}`,
    folder: "C:/project",
    tabs: [{ id: `tab-${i}`, name: `chief-${i}` }],
  }));
  const panes = chiefs.map((chief, i) => ({
    pane: `pane-${i}`,
    tab: `tab-${i}`,
    terminal: chief.id,
    cwd: "C:/project",
  }));
  const terminals = chiefs.flatMap((chief) => [
    {
      address: chief.id,
      foreground: { name: "omp.exe", argv: ["omp", "--resume", chief.path] },
    },
    {
      address: `worker-${chief.id}`,
      parent: chief.id,
      cwd: "C:/project",
      foreground: { name: "omp.exe", argv: ["omp", "--resume", chief.worker] },
    },
  ]);

  const session = await captureSession(spaces, panes, terminals);
  assert.deepEqual(
    session.workers.map(({ parent_session, agent_session }) => [
      parent_session,
      agent_session.value,
    ]),
    chiefs.map(({ path, worker }) => [path, worker]),
  );
});
test("captureSession rejects ambiguous parent session identities instead of mislinking workers", async () => {
  const spaces = [
    { id: "space-a", folder: "C:/project", tabs: [{ id: "tab-a", name: "chief-a" }] },
    { id: "space-b", folder: "C:/project", tabs: [{ id: "tab-b", name: "chief-b" }] },
  ];
  const panes = [
    { pane: "pane-a", tab: "tab-a", terminal: "chief-a", cwd: "C:/project" },
    { pane: "pane-b", tab: "tab-b", terminal: "chief-b", cwd: "C:/project" },
  ];
  const sharedChiefPath = "C:/sessions/shared-chief.jsonl";
  const terminals = [
    { address: "chief-a", foreground: { name: "omp.exe", argv: ["omp", "--resume", sharedChiefPath] } },
    { address: "chief-b", foreground: { name: "omp.exe", argv: ["omp", "--resume", sharedChiefPath] } },
    { address: "worker-a", parent: "chief-a", foreground: { name: "omp.exe", argv: ["omp", "--resume", "C:/sessions/worker-a.jsonl"] } },
    { address: "worker-b", parent: "chief-b", foreground: { name: "omp.exe", argv: ["omp", "--resume", "C:/sessions/worker-b.jsonl"] } },
  ];

  const capture = await captureSession(spaces, panes, terminals);
  assert.deepEqual(capture.workers, [], "a parent session path shared by distinct live terminals cannot identify a restore parent");
  assert.equal(capture.workers_complete, false);
});

test("captureSession rejects session identities shared by distinct parent or worker terminals", async () => {
  const spaces = [{ id: "space", folder: "C:/project", tabs: [{ id: "tab", name: "chief" }] }];
  const panes = [{ pane: "pane", tab: "tab", terminal: "chief", cwd: "C:/project" }];
  const terminal = (address, session, parent) => ({
    address,
    parent,
    foreground: { name: "omp.exe", argv: ["omp", "--resume", session] },
  });
  const chief = "C:/sessions/chief.jsonl";
  const worker = "C:/sessions/worker.jsonl";

  for (const terminals of [
    [terminal("chief", chief), terminal("worker-a", worker, "chief"), terminal("worker-b", worker, "chief")],
    [terminal("chief", chief), terminal("worker-a", chief, "chief")],
  ]) {
    const capture = await captureSession(spaces, panes, terminals);
    assert.deepEqual(capture.workers, []);
    assert.equal(capture.workers_complete, false);
  }
});

test("captureSession preserves a worker that is also the parent of another worker", async () => {
  const spaces = [{ id: "space", folder: "C:/project", tabs: [{ id: "tab", name: "chief" }] }];
  const panes = [{ pane: "pane", tab: "tab", terminal: "chief", cwd: "C:/project" }];
  const terminal = (address, parent, session) => ({
    address, parent, foreground: { name: "omp.exe", argv: ["omp", "--resume", session] },
  });
  const capture = await captureSession(spaces, panes, [
    terminal("chief", null, "C:/sessions/chief.jsonl"),
    terminal("worker", "chief", "C:/sessions/worker.jsonl"),
    terminal("grandchild", "worker", "C:/sessions/grandchild.jsonl"),
  ]);
  assert.deepEqual(capture.workers.map((worker) => [worker.parent_session, worker.agent_session.value]), [
    ["C:/sessions/chief.jsonl", "C:/sessions/worker.jsonl"],
    ["C:/sessions/worker.jsonl", "C:/sessions/grandchild.jsonl"],
  ]);
});


test("captureSession does not guess a background worker session from disk discovery", async (t) => {
  const baseDir = path.join(process.cwd(), ".tmp", `test-worker-discovery-${Date.now()}`);
  const homeDir = "C:/workspace/user";
  const cwd = "C:/workspace/user/worker-project";
  const sessionDir = path.join(baseDir, getOmpSessionSlug(cwd, homeDir));
  fs.mkdirSync(sessionDir, { recursive: true });
  const discoveredPath = path.join(sessionDir, "2026-12-03T01-00-00-000Z_worker.jsonl");
  fs.writeFileSync(
    discoveredPath,
    JSON.stringify({ type: "session", version: 3, id: "worker-id", cwd, timestamp: "2026-12-03T01:00:00.000Z" }) + "\n",
    "utf8",
  );
  t.after(() => {
    try { fs.rmSync(baseDir, { recursive: true, force: true }); } catch {}
    clearSessionDiscoveryCache();
  });

  const claimedSessions = new Set();
  const capture = await captureSession(
    [{ id: "space", folder: cwd, tabs: [{ id: "chief-tab", name: "chief" }] }],
    [{ pane: "chief-pane", tab: "chief-tab", terminal: "chief", cwd }],
    [
      { address: "chief", foreground: { name: "omp.exe", argv: ["omp", "--resume", "C:/sessions/chief.jsonl"] } },
      { address: "worker", parent: "chief", cwd, foreground: { name: "omp.exe" } },
    ],
    null,
    [],
    { sessionsDir: baseDir, homeDir, bypassCache: true, claimedSessions },
  );
  assert.deepEqual(capture.workers, [], "a nearby disk session does not prove the worker's identity");
  assert.equal(capture.workers_complete, false);
  assert.equal(claimedSessions.has(normalizePath(discoveredPath).toLowerCase()), false);
});

test("setRestoreMarker persists through injected host storage APIs and getRestoreMarker reads them back", async () => {
  // Model.js cannot import herdr, so the host storage APIs arrive through
  // options (storage.js injects them). Verify that seam directly.
  await clearRestoreMarker({});

  const fakeHome = "C:/workspace/user/AppData/herdr";
  const writes = [];
  const sharedStore = {};
  const opts = {
    appHomeDir: fakeHome,
    shared: (key) => sharedStore[key],
    setShared: (key, value) => {
      sharedStore[key] = value;
    },
    readTextFile: async (p) => {
      const hits = writes.filter((w) => w.path === p);
      return hits.length ? hits[hits.length - 1].text : null;
    },
    writeTextFile: async (p, text) => {
      writes.push({ path: p, text });
      return null;
    },
  };

  const sessionTimestamp = 1732953000000;
  const marker = await setRestoreMarker(sessionTimestamp, { ...opts, appliedWorkers: 2 });
  assert.equal(marker.appliedTimestamp, sessionTimestamp);
  assert.equal(marker.appliedWorkers, 2);

  const expectedPath = `${fakeHome}/${RESTORE_MARKER_FILENAME}`;
  assert.equal(writes.length, 1, "Marker file must be written once through the host API");
  assert.equal(writes[0].path, expectedPath);
  assert.equal(JSON.parse(writes[0].text).sessionTimestamp, sessionTimestamp);
  assert.equal(sharedStore[RESTORE_MARKER_SHARED_KEY].appliedTimestamp, sessionTimestamp);
  // main.js rewrites this same-timestamp marker with workspace data only.
  const rewritten = await setRestoreMarker(sessionTimestamp, { ...opts, appliedWorkspaces: 2 });
  assert.equal(rewritten.appliedWorkers, 2);
  assert.equal(writes.length, 2);
  assert.equal(JSON.parse(writes[1].text).appliedWorkers, 2);
  assert.equal(sharedStore[RESTORE_MARKER_SHARED_KEY].appliedWorkers, 2);

  // Read back through the same injected seam.
  const reread = await getRestoreMarker(opts);
  assert.equal(reread.appliedTimestamp, sessionTimestamp);
  assert.equal(reread.appliedWorkers, 2);

  // After a host restart the shared store hands back the serialized string.
  const viaString = await getRestoreMarker({
    shared: () => JSON.stringify({ appliedTimestamp: 42 }),
  });
  assert.equal(viaString.appliedTimestamp, 42);

  // The persisted marker gates automatic restore; the clock does not reopen it.
  // Only live state (checked in isRestoreNeeded) can require a new restore.
  const session = { workspaces: [{ name: "ws-1" }], timestamp: sessionTimestamp };
  assert.equal(await isRestoreNeeded(session, opts), false);
  assert.equal(await isRestoreNeeded({ ...session, timestamp: sessionTimestamp - 5000 }, opts), false);
  assert.equal(await isRestoreNeeded({ ...session, timestamp: sessionTimestamp + 5000 }, opts), false);

  // Clearing neutralizes both stores; host file stores that cannot delete
  // get a "null" payload which the reader rejects.
  await clearRestoreMarker(opts);
  assert.equal(sharedStore[RESTORE_MARKER_SHARED_KEY], null);
  assert.equal(writes.length, 3);
  assert.equal(writes[2].text, "null");
  assert.equal(await getRestoreMarker(opts), null);
  assert.equal(await isRestoreNeeded(session, opts), true, "No ambient checking() may suppress the marker write");
});

test("recordRestoreState writes session-restore:state once per change and never throws", async () => {
  const puts = [];
  const opts = {
    setShared: (key, value) => {
      puts.push([key, value]);
    },
  };
  const state = {
    loadedAt: 1,
    previousTimestamp: 2,
    gate: "needed",
    restored: { success: true, spacesRestored: 7, tabsRestored: 9, skipped: false },
    marker: { appliedTimestamp: 2 },
    liveSpaces: 7,
    savedWorkspaces: 7,
    lastError: null,
  };

  const wrote = await recordRestoreState(state, opts);
  assert.equal(wrote, true);
  assert.equal(puts.length, 1);
  assert.equal(puts[0][0], "session-restore:state");
  assert.equal(RESTORE_STATE_SHARED_KEY, "session-restore:state");
  assert.deepEqual(JSON.parse(puts[0][1]), state);

  // Identical record on a later tick: no redundant shared-store write.
  const again = await recordRestoreState({ ...state }, opts);
  assert.equal(again, false);
  assert.equal(puts.length, 1);

  // A changed field writes again.
  const changed = await recordRestoreState({ ...state, liveSpaces: 8 }, opts);
  assert.equal(changed, true);
  assert.equal(puts.length, 2);

  // A hostile host must not be able to throw out of the tick path, and a
  // failed put must not poison the dedupe cache: the same record is retried.
  let threw = false;
  let result;
  try {
    result = await recordRestoreState({ ...state, liveSpaces: 9 }, {
      setShared: () => {
        throw new Error("host gone");
      },
    });
  } catch {
    threw = true;
  }
  assert.equal(threw, false, "recordRestoreState must never throw out");
  assert.equal(result, false);

  const retry = await recordRestoreState({ ...state, liveSpaces: 9 }, opts);
  assert.equal(retry, true, "A failed write is retried on the next flush");
});

test("dedupeWorkspaces collapses two unnamed workspaces whose only difference is a volatile tab title", () => {
  const folder = "C:/workspace/demo/src/acme/web";
  const mk = (title) => ({
    custom_name: null,
    identity_cwd: folder,
    machine: null,
    tabs: [{ id: "t", custom_name: null, panes: { "1": { cwd: folder, label: title, agent: "omp" } } }],
  });
  const deduped = dedupeWorkspaces([
    mk("SESS: Fix herdr session restore on Windows"),
    mk("SESR: Fix session-restore duplicate json"),
  ]);
  assert.equal(deduped.length, 1, "Unnamed spaces at one folder must collapse despite retitled tabs");
});

test("a saved unnamed workspace key equals the live space key even when the tab title changed", () => {
  const folder = "C:/workspace/demo/src/acme/web";
  const saved = {
    custom_name: null,
    identity_cwd: folder,
    machine: null,
    tabs: [{ id: "t1", custom_name: null, panes: { "1": { cwd: folder, label: "SESR: Fix session-restore duplicate json", agent: "omp" } } }],
  };
  const live = {
    id: "sp1",
    name: "web",
    named: false,
    folder,
    machine: null,
    tabs: [{ id: "t1", name: "SESS: Fix herdr session restore on Windows" }],
  };
  const context = {
    panes: [{ pane: "1", tab: "t1", cwd: folder, terminal: "term-1" }],
    terminals: [{ address: "term-1", foreground: { name: "omp.exe" } }],
    agents: [],
  };
  assert.equal(
    getWorkspaceKey(saved),
    getWorkspaceKey(live, context),
    "Retitling a tab on the live side must not break the saved-vs-live match",
  );
});

test("two named spaces at the same folder stay distinct", () => {
  const folder = "C:/workspace/demo/repo";
  const mk = (name) => ({
    custom_name: name,
    identity_cwd: folder,
    machine: null,
    tabs: [{ id: "t", custom_name: null, panes: { "1": { cwd: folder, label: "nu.exe", agent: "" } } }],
  });
  assert.equal(dedupeWorkspaces([mk("alpha"), mk("beta")]).length, 2);
});

test("an unnamed space whose auto-derived name is the repo still matches the saved workspace at its folder", () => {
  // Unnamed SpaceInfo.name follows the first terminal's cwd (here a repo one
  // level below the space folder), so it must not enter the key at all.
  const folder = "C:\\workspace\\demo";
  const saved = {
    custom_name: null,
    identity_cwd: folder,
    machine: null,
    tabs: [{ id: "t1", custom_name: null, panes: { "1": { cwd: folder, label: "tool-alpha", agent: null } } }],
  };
  const live = {
    id: "sp0",
    name: "tool-alpha",
    named: false,
    folder,
    machine: null,
    tabs: [{ id: "t1", name: "tool-alpha" }],
  };
  const context = {
    panes: [{ pane: "1", tab: "t1", cwd: folder, terminal: "term-1" }],
    terminals: [{ address: "term-1", foreground: { name: "pwsh.exe" } }],
    agents: [],
  };
  assert.equal(getWorkspaceKey(saved), getWorkspaceKey(live, context));
});

test("the same folder on two machines stays distinct", () => {
  const folder = "/srv/dev-b/repos/acme/web";
  const mk = (machine) => ({
    custom_name: null,
    identity_cwd: folder,
    machine,
    tabs: [{ id: "t", custom_name: null, panes: { "1": { cwd: folder, label: "omp", agent: "omp" } } }],
  });
  assert.equal(
    dedupeWorkspaces([mk("dev-b@build-1"), mk("dev-a@build-2")]).length,
    2,
    "Machine must be part of the identity key",
  );
});

test("a legacy saved workspace whose tab custom_name holds a captured OMP title still matches the live unnamed space", () => {
  // Regression for the hot-reload incident: older captures persisted the pane
  // label into tabs[0].custom_name. That field must not enter the key, or
  // every startup against such a session.json duplicates the space again.
  const folder = "C:/workspace/demo/src/acme/web";
  const legacySaved = {
    id: "ws-1",
    custom_name: null,
    identity_cwd: folder,
    machine: null,
    tabs: [{
      id: "t1",
      custom_name: "SESS: Fix herdr session restore on Windows",
      panes: { "1": { cwd: folder, label: "SESS: Fix herdr session restore on Windows", agent: "omp" } },
    }],
  };
  const live = {
    id: "sp1",
    name: "web",
    named: false,
    folder,
    machine: null,
    tabs: [{ id: "t1", name: "2", named: false }],
  };
  const context = {
    panes: [{ pane: "1", tab: "t1", cwd: folder, terminal: "term-1" }],
    terminals: [{ address: "term-1", foreground: { name: "omp.exe" } }],
    agents: [],
  };
  assert.equal(getWorkspaceKey(legacySaved), getWorkspaceKey(live, context));

  // And the fixed capture must no longer write titles into tab custom_name.
  return captureSession(
    [{ id: "s1", folder, tabs: [{ id: "t1", name: "SESS: Whatever", named: false }] }],
    [{ pane: "1", tab: "t1", cwd: folder, terminal: "term-1" }],
    [{ address: "term-1", foreground: { name: "omp.exe" }, title: "SESS: Whatever" }],
    null,
    [],
    { bypassCache: true },
  ).then((session) => {
    assert.equal(session.workspaces[0].tabs[0].custom_name, null, "Unnamed tabs must not persist titles");
  });
});

test("saved and live keys match when only the agent kind differs (antigravity vs idle bash)", () => {
  const folder = "/srv/dev-b";
  const saved = {
    custom_name: null,
    identity_cwd: folder,
    machine: "remote-1",
    tabs: [{ id: "t1", custom_name: null, panes: { "1": { cwd: folder, label: "dev-b", agent: "antigravity" } } }],
  };
  const live = {
    name: "dev-b",
    named: false,
    folder,
    machine: "remote-1",
    tabs: [{ id: "t1", name: "dev-b", named: false }],
  };
  const context = {
    panes: [{ pane: "1", tab: "t1", cwd: folder, terminal: "term-1" }],
    terminals: [{ address: "term-1", foreground: { name: "bash" } }],
    agents: [],
  };
  assert.equal(getWorkspaceKey(saved), getWorkspaceKey(live, context));
});

test("saved and live keys match when the first pane cwd drifted but the folder held", () => {
  const folder = "C:/workspace/demo/src/acme/web";
  const drifted = "C:/workspace/demo/src/tool-alpha";
  const saved = {
    custom_name: null,
    identity_cwd: folder,
    machine: null,
    tabs: [{ id: "t1", custom_name: null, panes: { "1": { cwd: folder, label: "SESS: x", agent: "omp" } } }],
  };
  const live = {
    name: "web",
    named: false,
    folder,
    machine: null,
    tabs: [{ id: "t1", name: "1", named: false }],
  };
  const context = {
    panes: [{ pane: "1", tab: "t1", cwd: drifted, terminal: "term-1" }],
    terminals: [{ address: "term-1", foreground: { name: "omp.exe" } }],
    agents: [],
  };
  assert.equal(getWorkspaceKey(saved), getWorkspaceKey(live, context));
});

test("saved and live keys match when live detectAgent yields an absolute nu.exe path", () => {
  const folder = "C:/workspace/demo/src/acme/api";
  const saved = {
    custom_name: null,
    identity_cwd: folder,
    machine: null,
    tabs: [{ id: "t1", custom_name: null, panes: { "1": { cwd: folder, label: "Git", agent: "" } } }],
  };
  const live = {
    name: "api",
    named: false,
    folder,
    machine: null,
    tabs: [{ id: "t1", name: "api", named: false }],
  };
  const context = {
    panes: [{ pane: "1", tab: "t1", cwd: folder, terminal: "term-1" }],
    terminals: [{
      address: "term-1",
      foreground: { name: "C:\\Tools\\nu\\bin\\nu.exe" },
    }],
    agents: [],
  };
  assert.equal(getWorkspaceKey(saved), getWorkspaceKey(live, context));
});

test("two unnamed spaces at the same folder+machine with different agents collapse to one", () => {
  const folder = "C:/workspace/user/repo";
  const mk = (agent) => ({
    custom_name: null,
    identity_cwd: folder,
    machine: null,
    tabs: [{ id: "t", custom_name: null, panes: { "1": { cwd: folder, label: "term", agent } } }],
  });
  assert.equal(dedupeWorkspaces([mk("omp"), mk("agy"), mk("nu")]).length, 1, "folder+machine is the identity");
});

test("named spaces at the same folder+machine with different custom_name stay two", () => {
  const folder = "C:/workspace/user/repo";
  const mk = (name) => ({
    custom_name: name,
    identity_cwd: folder,
    machine: null,
    tabs: [{ id: "t", custom_name: null, panes: { "1": { cwd: folder, label: "term", agent: "omp" } } }],
  });
  assert.equal(dedupeWorkspaces([mk("one"), mk("two")]).length, 2);
});

test("plain duplicate spaces at the same folder+machine still dedupe to one", () => {
  const folder = "C:/workspace/dev-a";
  const mk = (id) => ({
    id,
    custom_name: null,
    identity_cwd: folder,
    machine: null,
    tabs: [{ id: `t-${id}`, custom_name: null, panes: { "1": { cwd: folder, label: "nu.exe", agent: "" } } }],
  });
  assert.equal(dedupeWorkspaces([mk("s1"), mk("s2"), mk("s3")]).length, 1);
});

// --- Fix 1: tab reconciliation inside a matched space ---

function chiefSession(tabSpecs) {
  const home = "C:/workspace/user/home";
  return {
    version: 3,
    timestamp: 1732960000000,
    active: 0,
    workspaces: [
      {
        custom_name: "chief",
        identity_cwd: home,
        machine: null,
        tabs: tabSpecs.map((spec, i) => ({
          id: `st${i + 1}`,
          custom_name: spec.name,
          panes: {
            "1": {
              cwd: home,
              label: spec.label || "omp",
              argv: spec.argv,
            },
          },
        })),
      },
    ],
  };
}

const AGENT_TABS = [
  { name: "SESS: Fix herdr session restore on Windows", argv: ["omp", "--restore", "C:/s/01a229f3.jsonl"] },
  { name: "ZOOM: Make DPI zoom user-adjustable", argv: ["omp", "--restore", "C:/s/01a22a78.jsonl"] },
  { name: "MODS: Create herdr mod creation skill", argv: ["omp", "--restore", "C:/s/01a22aa3.jsonl"] },
];

function chiefEnv(liveSpaces, livePanes, liveTerminals) {
  const commands = [];
  return {
    commands,
    env: {
      force: true,
      run: (cmd, args) => {
        commands.push({ cmd, args });
      },
      spaces: () => liveSpaces,
      panes: () => livePanes,
      terminals: () => liveTerminals,
      agents: () => [],
      focused: () => null,
    },
  };
}

test("matched space with 3 saved tabs and 1 live idle tab gets tab.new x3 and closes only the idle tab", async (t) => {
  const tmpBase = path.join(process.cwd(), ".tmp", `test-reconcile-idle-${Date.now()}`);
  const markerFile = path.join(tmpBase, "session-restore-marker.json");
  fs.mkdirSync(tmpBase, { recursive: true });
  t.after(async () => {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
    await clearRestoreMarker({ markerPath: markerFile });
  });

  const home = "C:/workspace/user/home";
  const liveSpaces = [
    { id: "s1", custom_name: "chief", folder: home, machine: null, tabs: [{ id: "t1", index: 0, name: "1", named: false }] },
  ];
  const livePanes = [{ pane: "p1", tab: "t1", cwd: home, terminal: "term-1" }];
  const liveTerminals = [
    { address: "term-1", foreground: { name: "pwsh.exe" }, turn: 0, scroll: { total: 0 }, status: { state: "idle" } },
  ];
  const { commands, env } = chiefEnv(liveSpaces, livePanes, liveTerminals);
  env.markerPath = markerFile;

  const result = await applySessionRestore(chiefSession(AGENT_TABS), env);
  assert.equal(result.success, true);
  assert.equal(result.spacesRestored, 0, "matched space must not be recreated");
  assert.equal(result.tabsRestored, 3);

  const tabNews = commands.filter((c) => c.cmd === "tab.new");
  assert.equal(tabNews.length, 3, "all three saved agent tabs must be created");
  for (const tn of tabNews) assert.equal(tn.args.space, "s1");
  assert.deepEqual(tabNews.map((c) => c.args.argv), AGENT_TABS.map((s) => s.argv));
  assert.deepEqual(tabNews.map((c) => c.args.name), AGENT_TABS.map((s) => s.name));

  const tabCloses = commands.filter((c) => c.cmd === "tab.close");
  assert.equal(tabCloses.length, 1, "only the idle first tab may close");
  assert.equal(tabCloses[0].args.id, "t1");
  assert.equal(tabCloses[0].args.confirmed, true);

  const firstNew = commands.findIndex((c) => c.cmd === "tab.new");
  const closeIdx = commands.findIndex((c) => c.cmd === "tab.close");
  assert.ok(closeIdx > firstNew, "idle tab closes only after the replacement exists");

  assert.equal(commands.filter((c) => c.cmd === "space.new").length, 0);
  assert.equal(commands.filter((c) => c.cmd === "tab.rename").length, 0);
});

test("matched space whose live tabs already run the saved agents gets zero tab.new and zero tab.close", async (t) => {
  const tmpBase = path.join(process.cwd(), ".tmp", `test-reconcile-full-${Date.now()}`);
  const markerFile = path.join(tmpBase, "session-restore-marker.json");
  fs.mkdirSync(tmpBase, { recursive: true });
  t.after(async () => {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
    await clearRestoreMarker({ markerPath: markerFile });
  });

  const home = "C:/workspace/user/home";
  const liveSpaces = [
    {
      id: "s1",
      custom_name: "chief",
      folder: home,
      machine: null,
      tabs: AGENT_TABS.map((spec, i) => ({ id: `t${i + 1}`, index: i, name: spec.name, named: true })),
    },
  ];
  const livePanes = AGENT_TABS.map((spec, i) => ({ pane: `p${i + 1}`, tab: `t${i + 1}`, cwd: home, terminal: `term-${i + 1}` }));
  const liveTerminals = AGENT_TABS.map((spec, i) => ({ address: `term-${i + 1}`, foreground: { name: "omp.exe" }, turn: 3 }));
  const { commands, env } = chiefEnv(liveSpaces, livePanes, liveTerminals);
  env.markerPath = markerFile;

  const result = await applySessionRestore(chiefSession(AGENT_TABS), env);
  assert.equal(result.success, true);
  assert.equal(result.spacesRestored, 0);
  assert.equal(result.tabsRestored, 0);
  assert.equal(commands.filter((c) => c.cmd === "tab.new").length, 0);
  assert.equal(commands.filter((c) => c.cmd === "tab.close").length, 0);
});

test("matched space with 2 live tabs equal to saved tabs 1-2 creates only saved tab 3", async (t) => {
  const tmpBase = path.join(process.cwd(), ".tmp", `test-reconcile-partial-${Date.now()}`);
  const markerFile = path.join(tmpBase, "session-restore-marker.json");
  fs.mkdirSync(tmpBase, { recursive: true });
  t.after(async () => {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
    await clearRestoreMarker({ markerPath: markerFile });
  });

  const home = "C:/workspace/user/home";
  const liveSpaces = [
    {
      id: "s1",
      custom_name: "chief",
      folder: home,
      machine: null,
      tabs: [
        { id: "t1", index: 0, name: AGENT_TABS[0].name, named: true },
        { id: "t2", index: 1, name: AGENT_TABS[1].name, named: true },
      ],
    },
  ];
  const livePanes = [
    { pane: "p1", tab: "t1", cwd: home, terminal: "term-1" },
    { pane: "p2", tab: "t2", cwd: home, terminal: "term-2" },
  ];
  const liveTerminals = [
    { address: "term-1", foreground: { name: "omp.exe" }, turn: 2 },
    { address: "term-2", foreground: { name: "omp.exe" }, turn: 1 },
  ];
  const { commands, env } = chiefEnv(liveSpaces, livePanes, liveTerminals);
  env.markerPath = markerFile;

  const result = await applySessionRestore(chiefSession(AGENT_TABS), env);
  assert.equal(result.tabsRestored, 1);
  const tabNews = commands.filter((c) => c.cmd === "tab.new");
  assert.equal(tabNews.length, 1);
  assert.equal(tabNews[0].args.name, AGENT_TABS[2].name);
  assert.deepEqual(tabNews[0].args.argv, AGENT_TABS[2].argv);
  assert.equal(commands.filter((c) => c.cmd === "tab.close").length, 0);
});

test("OMP title churn does not duplicate an agent tab: folder/agent identity falls back", async (t) => {
  const tmpBase = path.join(process.cwd(), ".tmp", `test-reconcile-churn-${Date.now()}`);
  const markerFile = path.join(tmpBase, "session-restore-marker.json");
  fs.mkdirSync(tmpBase, { recursive: true });
  t.after(async () => {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
    await clearRestoreMarker({ markerPath: markerFile });
  });

  const home = "C:/workspace/user/home";
  // Live tab: unnamed by the user, host shows the churned OMP title
  // (named=false); its terminal runs omp. Saved tab: no custom_name
  // (capture stopped persisting titles), primary pane cwd identical.
  const liveSpaces = [
    { id: "s1", custom_name: "chief", folder: home, machine: null, tabs: [{ id: "t1", index: 0, name: "SESS: brand new churned title", named: false }] },
  ];
  const livePanes = [{ pane: "p1", tab: "t1", cwd: home, terminal: "term-1" }];
  const liveTerminals = [{ address: "term-1", foreground: { name: "omp.exe" }, turn: 9 }];
  const { commands, env } = chiefEnv(liveSpaces, livePanes, liveTerminals);
  env.markerPath = markerFile;

  const session = chiefSession([
    { name: null, label: "ZOOM: stale captured title", argv: ["omp", "--restore", "C:/s/keep.jsonl"] },
  ]);
  const result = await applySessionRestore(session, env);
  assert.equal(result.tabsRestored, 0);
  assert.equal(commands.filter((c) => c.cmd === "tab.new").length, 0, "churned title must not look like a missing tab");
  assert.equal(commands.filter((c) => c.cmd === "tab.close").length, 0, "running agent tab is never closed");
});

// --- Fix 2: marker-skip must not leave an empty app ---

test("marker-skip is not honoured when the live host lost the applied spaces", async (t) => {
  const tmpBase = path.join(process.cwd(), ".tmp", `test-gate-empty-${Date.now()}`);
  const markerFile = path.join(tmpBase, "session-restore-marker.json");
  fs.mkdirSync(tmpBase, { recursive: true });
  t.after(async () => {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
    await clearRestoreMarker({ markerPath: markerFile });
  });

  const ts = 1732961000000;
  const session = {
    version: 3,
    timestamp: ts,
    workspaces: [
      { custom_name: "one", identity_cwd: "C:/workspace/user/one", machine: null, tabs: [{ id: "t1", panes: { "1": { cwd: "C:/workspace/user/one" } } }] },
      { custom_name: "two", identity_cwd: "C:/workspace/user/two", machine: null, tabs: [{ id: "t2", panes: { "1": { cwd: "C:/workspace/user/two" } } }] },
    ],
  };

  await setRestoreMarker(ts, { markerPath: markerFile, appliedWorkspaces: 2 });

  // Empty host after a power cycle: restore must proceed despite the marker.
  assert.equal(await isRestoreNeeded(session, { markerPath: markerFile, spaces: () => [] }), true);
  // One pristine space left but two applied: still proceed.
  assert.equal(await isRestoreNeeded(session, { markerPath: markerFile, spaces: () => [{ id: "pristine" }] }), true);
  // Host still carries both applied spaces: marker honoured.
  assert.equal(
    await isRestoreNeeded(session, { markerPath: markerFile, spaces: () => [{ id: "a" }, { id: "b" }] }),
    false,
  );

  // End to end: applySessionRestore with the marker present but empty host.
  const commands = [];
  const result = await applySessionRestore(session, {
    markerPath: markerFile,
    run: (cmd, args) => commands.push({ cmd, args }),
    spaces: () => [],
    panes: () => [],
    terminals: () => [],
    agents: () => [],
    focused: () => null,
  });
  assert.notEqual(result.skipped, true, "gate must not skip an empty host");
  assert.equal(result.spacesRestored, 2);
  assert.equal(commands.filter((c) => c.cmd === "space.new").length, 2);

  // Legacy markers (no recorded count) keep the plain marker behaviour even
  // against an empty host - they cannot be trusted with a re-restore storm.
  await clearRestoreMarker({ markerPath: markerFile });
  await setRestoreMarker(ts, { markerPath: markerFile });
  assert.equal(await isRestoreNeeded(session, { markerPath: markerFile, spaces: () => [] }), false);
});

test("final-shutdown capture keeps a pane's OMP agent after its process exited; ticks do not", async () => {
  const sessionPath = "C:/Users/test/.omp/agent/sessions/-proj/2026-11-30T10-00-00Z_abc.jsonl";
  const spaces = [
    {
      id: "w1",
      name: "proj",
      named: true,
      folder: "C:/Users/test/proj",
      active: true,
      tabs: [{ id: "tab-1", name: "work", active: true }],
    },
  ];
  const livePanes = [{ pane: "p1", tab: "tab-1", terminal: "t1", cwd: "C:/Users/test/proj", focused: true }];
  const ompTerminals = [{ address: "t1", foreground: { name: "omp.exe", argv: ["omp.exe", "--resume", sessionPath] } }];
  const exitedTerminals = [{ address: "t1", foreground: { name: "node.exe", argv: ["node.exe"] } }];

  const before = await captureSession(spaces, livePanes, ompTerminals, null, []);
  assert.equal(before.workspaces[0].tabs[0].panes["1"].agent, "omp");

  const shutdown = await captureSession(spaces, livePanes, exitedTerminals, null, [], {
    previousSession: before,
    carryAgents: true,
  });
  const carried = shutdown.workspaces[0].tabs[0].panes["1"];
  assert.equal(carried.agent, "omp");
  assert.equal(carried.agent_session.value, sessionPath);
  assert.deepEqual(resolvePaneArgv(carried), ["omp", "--restore", sessionPath]);

  const tick = await captureSession(spaces, livePanes, exitedTerminals, null, [], {
    previousSession: before,
  });
  assert.equal(tick.workspaces[0].tabs[0].panes["1"].agent, null);
  assert.equal(tick.workspaces[0].tabs[0].panes["1"].agent_session, null);
});

// --- Power cycle: space survives, the agent inside it does not ---

test("power cycle: a name-matched live shell tab with a saved agent argv is relaunched, not skipped", async (t) => {
  const tmpBase = path.join(process.cwd(), ".tmp", `test-relaunch-dead-agent-${Date.now()}`);
  const markerFile = path.join(tmpBase, "session-restore-marker.json");
  fs.mkdirSync(tmpBase, { recursive: true });
  t.after(async () => {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
    await clearRestoreMarker({ markerPath: markerFile });
  });

  const home = "C:/workspace/user/home";
  const resume = "C:/Users/u/.omp/agent/sessions/-proj/2026-11-30T16-26-22-986Z_a.jsonl";
  // Measured shape at 2026-12-01 07:22: the tab kept its user name and the
  // pane came back as a bare `nu` shell with argv [] and no agent.
  const liveSpaces = [
    {
      id: "s1",
      custom_name: "chief",
      folder: home,
      machine: null,
      tabs: [{ id: "t1", index: 0, name: "oh-my-pi", named: true }],
    },
  ];
  const livePanes = [{ pane: "p1", tab: "t1", cwd: home, terminal: "term-1", program: { name: "nu" } }];
  const liveTerminals = [{ address: "term-1", foreground: { name: "nu.exe" }, status: { state: "idle" } }];
  const { commands, env } = chiefEnv(liveSpaces, livePanes, liveTerminals);
  env.markerPath = markerFile;

  const session = chiefSession([{ name: "oh-my-pi", argv: ["omp", "--restore", resume] }]);
  const result = await applySessionRestore(session, env);

  assert.equal(result.success, true);
  const tabNews = commands.filter((c) => c.cmd === "tab.new");
  assert.equal(tabNews.length, 1, "the dead agent must be relaunched");
  assert.equal(tabNews[0].args.space, "s1");
  assert.deepEqual(tabNews[0].args.argv, ["omp", "--restore", resume]);
  assert.equal(tabNews[0].args.name, "oh-my-pi");
  assert.equal(
    commands.filter((c) => c.cmd === "tab.close").length,
    0,
    "a shell tab whose scrollback is unknown is never closed",
  );
});

test("power cycle: a folder-matched live shell tab with a saved agent argv is relaunched", async (t) => {
  const tmpBase = path.join(process.cwd(), ".tmp", `test-relaunch-dead-agent-folder-${Date.now()}`);
  const markerFile = path.join(tmpBase, "session-restore-marker.json");
  fs.mkdirSync(tmpBase, { recursive: true });
  t.after(async () => {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
    await clearRestoreMarker({ markerPath: markerFile });
  });

  const home = "C:/workspace/user/home";
  const resume = "C:/Users/u/.omp/agent/sessions/-proj/2026-11-30T16-26-22-986Z_a.jsonl";
  const liveSpaces = [
    {
      id: "s1",
      custom_name: "chief",
      folder: home,
      machine: null,
      tabs: [{ id: "t1", index: 0, name: "~\\hungquangnguyen", named: false }],
    },
  ];
  const livePanes = [{ pane: "p1", tab: "t1", cwd: home, terminal: "term-1", program: { name: "nu" } }];
  const liveTerminals = [{ address: "term-1", foreground: { name: "nu.exe" }, status: { state: "idle" } }];
  const { commands, env } = chiefEnv(liveSpaces, livePanes, liveTerminals);
  env.markerPath = markerFile;

  const session = chiefSession([{ name: null, label: "π > bunny-chief-of-staff", argv: ["omp", "--restore", resume] }]);
  const result = await applySessionRestore(session, env);

  assert.equal(result.success, true);
  const tabNews = commands.filter((c) => c.cmd === "tab.new");
  assert.equal(tabNews.length, 1, "a churned shell title must still relaunch the dead agent");
  assert.deepEqual(tabNews[0].args.argv, ["omp", "--restore", resume]);
});

test("power cycle: marker honours the applied session but still restores when every agent died", async (t) => {
  const tmpBase = path.join(process.cwd(), ".tmp", `test-gate-dead-agents-${Date.now()}`);
  const markerFile = path.join(tmpBase, "session-restore-marker.json");
  fs.mkdirSync(tmpBase, { recursive: true });
  t.after(async () => {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
    await clearRestoreMarker({ markerPath: markerFile });
  });

  const home = "C:/workspace/user/home";
  const resume = "C:/Users/u/.omp/agent/sessions/-proj/2026-11-30T16-26-22-986Z_a.jsonl";
  const ts = 1796079140382;
  const session = {
    version: 3,
    timestamp: ts,
    workspaces: [
      {
        id: "spcc",
        custom_name: "chief",
        identity_cwd: home,
        machine: null,
        tabs: [{ id: "tb4", custom_name: "oh-my-pi", panes: { "1": { id: "p1", cwd: home, agent: "omp", argv: ["omp", "--restore", resume] } } }],
      },
    ],
  };
  assert.equal(countAgentPanes(session), 1);
  await setRestoreMarker(ts, { markerPath: markerFile, appliedWorkspaces: 1 });

  const liveSpaces = [{ id: "spcc", custom_name: "chief", folder: home, machine: null, tabs: [{ id: "tb4", name: "oh-my-pi", named: true }] }];
  const deadPanes = [{ pane: "p1", tab: "tb4", cwd: home, terminal: "t1", program: { name: "nu" } }];
  const deadTerminals = [{ address: "t1", foreground: { name: "nu.exe" }, status: { state: "idle" } }];

  // Spaces all survived, so the old space-only check called this "applied".
  assert.equal(
    await isRestoreNeeded(session, { markerPath: markerFile, spaces: () => liveSpaces }),
    false,
  );
  // The live pane view shows no agent anywhere: restore must run again.
  assert.equal(
    await isRestoreNeeded(session, {
      markerPath: markerFile,
      spaces: () => liveSpaces,
      panes: () => deadPanes,
      terminals: () => deadTerminals,
      agents: () => [],
    }),
    true,
  );
  // The agent came back: the marker stands.
  assert.equal(
    await isRestoreNeeded(session, {
      markerPath: markerFile,
      spaces: () => liveSpaces,
      panes: () => [{ pane: "p1", tab: "tb4", cwd: home, terminal: "t1" }],
      terminals: () => [{ address: "t1", foreground: { name: "omp.exe" } }],
      agents: () => [],
    }),
    false,
  );
});

test("decideSessionSave holds a capture that kept the panes but lost an agent, then releases it", () => {
  const resume = "C:/s/01a229f3.jsonl";
  const before = {
    workspaces: [{ id: "w", tabs: [{ id: "t", panes: { "1": { agent: "omp", agent_session: { value: resume } } } }] }],
  };
  const lost = {
    workspaces: [{ id: "w", tabs: [{ id: "t", panes: { "1": { agent: null, agent_session: null } } }] }],
  };
  const now = 1000000;
  const graceUntil = now - 1; // grace long over: this is the crash signature

  assert.deepEqual(
    decideSessionSave({ capture: lost, lastGood: before, restoring: false, graceUntil, now }),
    { save: false, reason: "agent-lost", agentLost: true },
  );
  assert.deepEqual(
    decideSessionSave({
      capture: lost,
      lastGood: before,
      restoring: false,
      graceUntil,
      now: now + AGENT_LOSS_HOLD_MS,
      agentLossSince: now,
    }),
    { save: true, reason: "agent-lost-settled", agentLost: true },
  );
  // Same agent count but a pane closed is the user's call and saves at once.
  const closed = { workspaces: [{ id: "w", tabs: [{ id: "t", panes: {} }] }] };
  assert.equal(
    decideSessionSave({ capture: closed, lastGood: before, restoring: false, graceUntil, now }).save,
    true,
  );
});
test("decideSessionSave preserves unresolved worker data beyond the bounded agent-loss hold", () => {
  const workerPath = "C:/sessions/worker.jsonl";
  const workspaces = [{ id: "w", tabs: [{ id: "t", panes: { "1": { agent: "omp", agent_session: { value: "C:/sessions/chief.jsonl" } } } }] }];
  const worker = {
    terminal_address: "worker-1",
    parent_session: "C:/sessions/chief.jsonl",
    agent: "omp",
    agent_session: { value: workerPath },
    argv: ["omp", "--restore", workerPath],
  };
  const lastGood = { workspaces, workers: [worker] };
  const now = 1000000;
  const graceUntil = now - 1;

  assert.deepEqual(
    decideSessionSave({
      capture: { workspaces, workers: [], workers_complete: false },
      lastGood,
      restoring: false,
      graceUntil,
      now: now + AGENT_LOSS_HOLD_MS,
      agentLossSince: now,
    }),
    { save: false, reason: "workers-unresolved" },
  );
  assert.deepEqual(
    decideSessionSave({
      capture: { workspaces, workers: [], workers_complete: true },
      lastGood,
      restoring: false,
      graceUntil,
      now,
    }),
    { save: true, reason: "settled" },
    "explicitly complete worker removal saves immediately instead of being held or resurrected",
  );
});

test("power cycle: the first tab's dead agent is relaunched exactly once, never twice", async (t) => {
  const tmpBase = path.join(process.cwd(), ".tmp", `test-relaunch-idx0-${Date.now()}`);
  const markerFile = path.join(tmpBase, "session-restore-marker.json");
  fs.mkdirSync(tmpBase, { recursive: true });
  t.after(async () => {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
    await clearRestoreMarker({ markerPath: markerFile });
  });

  const home = "C:/workspace/user/home";
  const resume = "C:/Users/u/.omp/agent/sessions/-proj/2026-11-30T16-26-22-986Z_a.jsonl";
  // The pending agent-bearing tab is saved[0], so BOTH the idle-replace
  // reservation and the relaunch pass can see it. It must fire once.
  const liveSpaces = [
    {
      id: "s1",
      custom_name: "chief",
      folder: home,
      machine: null,
      tabs: [{ id: "t1", index: 0, name: "oh-my-pi", named: true }],
    },
  ];
  const livePanes = [{ pane: "p1", tab: "t1", cwd: home, terminal: "term-1", program: { name: "nu" } }];
  const liveTerminals = [
    { address: "term-1", foreground: { name: "nu.exe" }, turn: 0, scroll: { total: 0 }, status: { state: "idle" } },
  ];
  const { commands, env } = chiefEnv(liveSpaces, livePanes, liveTerminals);
  env.markerPath = markerFile;

  const session = chiefSession([{ name: "oh-my-pi", argv: ["omp", "--restore", resume] }]);
  const result = await applySessionRestore(session, env);

  assert.equal(result.tabsRestored, 1, "one relaunch, counted once");
  const tabNews = commands.filter((c) => c.cmd === "tab.new");
  assert.equal(tabNews.length, 1, "the pair is claimed by exactly one branch");
  assert.deepEqual(tabNews[0].args.argv, ["omp", "--restore", resume]);
  const order = commands.map((c) => c.cmd);
  assert.ok(
    order.lastIndexOf("tab.new") <= (order.indexOf("tab.close") === -1 ? Infinity : order.indexOf("tab.close")),
    "the replacement exists before any close",
  );
});

test("decideSessionSave: a pane drop inside grace does not arm the agent-loss clock", () => {
  const resume = "C:/s/01a229f3.jsonl";
  const before = {
    workspaces: [{ id: "w", tabs: [{ id: "t", panes: {
      "1": { agent: "omp", agent_session: { value: resume } },
      "2": { agent: null, agent_session: null },
    } }] }],
  };
  // User closes a shell pane inside the grace window: panes drop, agents do not.
  const paneDrop = {
    workspaces: [{ id: "w", tabs: [{ id: "t", panes: { "1": { agent: "omp", agent_session: { value: resume } } } }] }],
  };
  const now = 1000000;
  const graceUntil = now + 120000;
  const drop = decideSessionSave({ capture: paneDrop, lastGood: before, restoring: false, graceUntil, now });
  assert.deepEqual(drop, { save: false, reason: "degraded-during-grace" });
  assert.equal(drop.agentLost, undefined, "a pane drop must not be reported as agent loss");
});

test("power cycle: a second boot that already seeded the replacement does not append another", async (t) => {
  const tmpBase = path.join(process.cwd(), ".tmp", `test-relaunch-repeat-boot-${Date.now()}`);
  const markerFile = path.join(tmpBase, "session-restore-marker.json");
  fs.mkdirSync(tmpBase, { recursive: true });
  t.after(async () => {
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
    await clearRestoreMarker({ markerPath: markerFile });
  });

  const home = "C:/workspace/user/home";
  const resume = "C:/Users/u/.omp/agent/sessions/-proj/2026-11-30T16-26-22-986Z_a.jsonl";
  // Second boot after a failed omp start: the previous attempt's tab.new
  // shell is still there beside the husk, so the space is over the saved cap.
  const liveSpaces = [
    {
      id: "s1",
      custom_name: "chief",
      folder: home,
      machine: null,
      tabs: [
        { id: "t1", index: 0, name: "oh-my-pi", named: true },
        { id: "t2", index: 1, name: "oh-my-pi", named: true },
      ],
    },
  ];
  const livePanes = [
    { pane: "p1", tab: "t1", cwd: home, terminal: "term-1", program: { name: "nu" } },
    { pane: "p2", tab: "t2", cwd: home, terminal: "term-2", program: { name: "nu" } },
  ];
  const liveTerminals = [
    { address: "term-1", foreground: { name: "nu.exe" }, status: { state: "idle" } },
    { address: "term-2", foreground: { name: "nu.exe" }, status: { state: "idle" } },
  ];
  const { commands, env } = chiefEnv(liveSpaces, livePanes, liveTerminals);
  env.markerPath = markerFile;

  const session = chiefSession([{ name: "oh-my-pi", argv: ["omp", "--restore", resume] }]);
  const result = await applySessionRestore(session, env);

  assert.equal(result.success, true);
  assert.equal(commands.filter((c) => c.cmd === "tab.new").length, 0, "no shell pile-up across boots");
  assert.equal(result.tabsRestored, 0);
});
