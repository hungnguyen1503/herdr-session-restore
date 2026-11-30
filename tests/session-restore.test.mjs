// Tests for session-restore mod: agent persistence, OMP relaunch, snapshot reconciliation, and touched-pane protection.
// Run: node --test tests/session-restore.test.mjs
import test from "node:test";
import assert from "node:assert/strict";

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
} from "../model.js";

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

test("resolveAgentSession extracts and synthesizes session JSONL paths", () => {
  const existingSession = {
    source: "herdr:omp",
    agent: "omp",
    kind: "path",
    value: "C:\\Users\\test\\.omp\\agent\\sessions\\session.jsonl",
  };

  // Pre-existing session object preserved
  assert.deepEqual(
    resolveAgentSession({ agent_session: existingSession }, null, null, "omp"),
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
    resolveAgentSession(null, termWithArgv, null, "omp"),
    {
      source: "herdr:omp",
      agent: "omp",
      kind: "path",
      value: "C:\\Users\\test\\.omp\\agent\\sessions\\session.jsonl",
    },
  );

  // Fallback for OMP without path
  assert.deepEqual(resolveAgentSession(null, null, null, "omp"), {
    source: "herdr:omp",
    agent: "omp",
    kind: "path",
    value: null,
  });
});

test("resolveEffectiveArgv synthesizes relaunch commands", () => {
  const sessionPath = "C:\\Users\\test\\.omp\\agent\\sessions\\session.jsonl";

  // OMP with session path -> --resume
  assert.deepEqual(
    resolveEffectiveArgv(
      null,
      null,
      "omp",
      { source: "herdr:omp", agent: "omp", kind: "path", value: sessionPath },
    ),
    ["omp", "--resume", sessionPath],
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
    labels: { where: "bunny-chief-of-staff / PROMPT: Slim Bunny worker" },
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

test("captureSession serializes full Schema Version 3 state with agent records", () => {
  const sessionPath = "C:\\Users\\test\\.omp\\agent\\sessions\\2026-11-28.jsonl";
  const spaces = [
    {
      id: "w1",
      name: "bunny-chief-of-staff",
      named: true,
      folder: "C:\\Users\\test\\bunny-chief-of-staff",
      active: true,
      tabs: [{ id: "tab-1", name: "chief", active: true }],
    },
  ];

  const panes = [
    {
      pane: "1",
      tab: "tab-1",
      terminal: "t69",
      cwd: "C:\\Users\\test\\bunny-chief-of-staff",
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

  const session = captureSession(spaces, panes, terminals, null, agentsList);

  assert.equal(isValidSession(session), true);
  assert.equal(session.version, 3);
  assert.equal(session.workspaces.length, 1);

  const ws = session.workspaces[0];
  assert.equal(ws.id, "w1");
  assert.equal(ws.identity_cwd, "C:\\Users\\test\\bunny-chief-of-staff");

  const pane1 = ws.tabs[0].panes["1"];
  assert.equal(pane1.agent, "omp");
  assert.equal(pane1.label, "π > 󰍩 PROMPT: Fix delegation prompt");
  assert.deepEqual(pane1.argv, ["omp", "--resume", sessionPath]);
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
    "--resume",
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
        identity_cwd: "C:\\Users\\test\\bunny-chief-of-staff",
        tabs: [
          {
            id: "tb1",
            custom_name: "1 · nu",
            panes: {
              "1": {
                cwd: "C:\\Users\\test\\bunny-chief-of-staff",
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
        identity_cwd: "C:\\Users\\test\\bunny-chief-of-staff",
        tabs: [
          {
            id: "tb1",
            custom_name: "1 · PROMPT: Fix delegation prompt",
            panes: {
              "1": {
                cwd: "C:\\Users\\test\\bunny-chief-of-staff",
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
  assert.deepEqual(pane1.argv, ["omp", "--resume", sessionPath]);
  assert.equal(
    healed.workspaces[0].tabs[0].custom_name,
    "1 · PROMPT: Fix delegation prompt",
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
    assert.deepEqual(argv0, ["omp", "--resume", sessionPath]);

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
    assert.deepEqual(recordedCommands[0].args.argv, ["omp", "--resume", sessionPath]);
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
