import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  applySessionRestore,
  captureSession,
  countSessionPanes,
  decideSessionSave,
  getRestoreMarker,
  isValidSession,
  setRestoreMarker,
} from "../mods/session-restore/model.js";

const GRACE_MS = 120000;
const CHIEF_CWD = "C:/Users/test/proj/chief";
const SCOPE_CWD = "C:/Users/test/proj/scope";
const CHIEF = "C:/Users/test/.omp/agent/sessions/-proj-chief/2026-11-30T10-00-00Z_chief.jsonl";
const WORKER_A = "C:/Users/test/.omp/agent/sessions/-proj-scope/2026-11-30T10-05-00Z_wa.jsonl";
const WORKER_B = "C:/Users/test/.omp/agent/sessions/-proj-scope/2026-11-30T10-06-00Z_wb.jsonl";

function ompTerminal(address, sessionPath) {
  return { address, foreground: { name: "omp.exe", argv: ["omp.exe", "--resume", sessionPath] } };
}

function shellTerminal(address) {
  return { address, foreground: { name: "pwsh.exe", argv: ["pwsh.exe"] } };
}

// Live host before the reboot: a chief space and a worker space with two tabs, each pane running OMP.
function liveHostBeforeReboot() {
  const spaces = [
    {
      id: "wsChief",
      name: "chief",
      named: true,
      folder: CHIEF_CWD,
      active: true,
      tabs: [{ id: "tChief", name: "chief", named: true, active: true }],
    },
    {
      id: "wsWork",
      name: "workers",
      named: true,
      folder: SCOPE_CWD,
      active: false,
      tabs: [
        { id: "tA", name: "worker-a", named: true, active: true },
        { id: "tB", name: "worker-b", named: true, active: false },
      ],
    },
  ];
  const panes = [
    { pane: "pChief", tab: "tChief", terminal: "tmChief", cwd: CHIEF_CWD, focused: true },
    { pane: "pA", tab: "tA", terminal: "tmA", cwd: SCOPE_CWD, focused: true },
    { pane: "pB", tab: "tB", terminal: "tmB", cwd: SCOPE_CWD, focused: false },
  ];
  const terminals = [ompTerminal("tmChief", CHIEF), ompTerminal("tmA", WORKER_A), ompTerminal("tmB", WORKER_B)];
  return { spaces, panes, terminals };
}

// Fresh app start: one pristine space with an idle shell, as the host boots it.
function bootHost() {
  return {
    spaces: [
      {
        id: "boot",
        folder: "C:/Users/test",
        active: true,
        tabs: [{ id: "bootTab", name: "", named: false, active: true }],
      },
    ],
    panes: [{ pane: "bootPane", tab: "bootTab", terminal: "bootTerm", cwd: "C:/Users/test", focused: true }],
    terminals: [shellTerminal("bootTerm")],
  };
}

// In-memory stand-in for the herdr command surface used by applySessionRestore.
// A launched terminal starts as an idle shell; bootOmp() makes its agent visible,
// the way a restored omp process shows up once it has started.
function createFakeHost(initial) {
  const spaces = initial.spaces;
  const panes = initial.panes;
  const terminals = initial.terminals;
  const launches = [];
  const launchedTerminals = [];
  let seq = 0;

  const addPane = (tabId, folder, argv) => {
    seq++;
    const terminalId = `rt${seq}`;
    panes.push({ pane: `rp${seq}`, tab: tabId, terminal: terminalId, cwd: folder, focused: false });
    terminals.push(shellTerminal(terminalId));
    if (Array.isArray(argv)) {
      launches.push(argv);
      launchedTerminals.push({ terminalId, argv });
    }
  };

  const run = (name, args = {}) => {
    switch (name) {
      case "space.new": {
        seq++;
        const tabId = `rtab${seq}`;
        spaces.push({
          id: `rs${seq}`,
          name: args.name,
          named: Boolean(args.name),
          folder: args.folder,
          active: false,
          tabs: [{ id: tabId, name: args.tab, named: Boolean(args.tab), active: true }],
        });
        addPane(tabId, args.folder, args.argv);
        return null;
      }
      case "tab.new": {
        seq++;
        const tabId = `rtab${seq}`;
        const space = spaces.find((s) => s.id === args.space);
        space.tabs.push({ id: tabId, name: args.name, named: Boolean(args.name), active: false });
        addPane(tabId, args.folder, args.argv);
        return null;
      }
      case "space.close": {
        const idx = spaces.findIndex((s) => s.id === args.id);
        const tabIds = new Set(spaces[idx].tabs.map((t) => t.id));
        for (const p of panes.filter((p) => tabIds.has(p.tab))) {
          terminals.splice(terminals.findIndex((t) => t.address === p.terminal), 1);
        }
        for (let i = panes.length - 1; i >= 0; i--) if (tabIds.has(panes[i].tab)) panes.splice(i, 1);
        spaces.splice(idx, 1);
        return null;
      }
      case "space.select":
      case "tab.select":
        return null;
      default:
        throw new Error(`unexpected command ${name}`);
    }
  };

  return {
    spaces: () => spaces,
    panes: () => panes,
    terminals: () => terminals,
    launches,
    bootOmp() {
      for (const { terminalId, argv } of launchedTerminals) {
        const term = terminals.find((t) => t.address === terminalId);
        term.foreground = { name: "omp.exe", argv: [...argv] };
      }
    },
    restoreOptions() {
      return {
        force: true,
        run,
        spaces: () => spaces,
        panes: () => panes,
        terminals: () => terminals,
        agents: () => [],
        focused: () => null,
        notify: () => {},
      };
    },
  };
}

function resumeValues(session) {
  const values = [];
  for (const ws of session.workspaces) {
    for (const tab of ws.tabs) {
      for (const rec of Object.values(tab.panes)) {
        if (rec.agent_session?.value) values.push(rec.agent_session.value);
      }
    }
  }
  return values;
}

test("reboot: every OMP pane is relaunched exactly once and no early capture replaces the saved session", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "session-restore-reboot-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const sessionFile = path.join(home, "session.json");

  // Before the reboot: ticks persist the live session, chief and worker panes all running OMP.
  const live = liveHostBeforeReboot();
  const beforeReboot = await captureSession(live.spaces, live.panes, live.terminals, null, []);
  assert.equal(countSessionPanes(beforeReboot).agentSessions, 3);
  fs.writeFileSync(sessionFile, JSON.stringify(beforeReboot, null, 2));

  // App shutdown: agent processes are already gone, so the final capture sees shells.
  // Carry-forward keeps the OMP records of panes that still exist.
  const exited = [shellTerminal("tmChief"), shellTerminal("tmA"), shellTerminal("tmB")];
  const shutdown = await captureSession(live.spaces, live.panes, exited, null, [], {
    previousSession: beforeReboot,
    carryAgents: true,
  });
  assert.equal(
    decideSessionSave({ capture: shutdown, lastGood: beforeReboot, restoring: false, graceUntil: 0, now: Date.now() }).save,
    true,
  );
  fs.writeFileSync(sessionFile, JSON.stringify(shutdown, null, 2));

  // Fresh startup. The app rewrites a layout file while starting; restore reads only session.json.
  fs.mkdirSync(path.join(home, "layouts"), { recursive: true });
  fs.writeFileSync(path.join(home, "layouts", "Customized.json"), '{"blocks":[]}');
  const diskBeforeStartup = fs.readFileSync(sessionFile, "utf8");
  const loaded = JSON.parse(diskBeforeStartup);
  assert.equal(isValidSession(loaded), true);

  const host = createFakeHost(bootHost());

  // Early tick while the restore is pending: the host holds only the boot shell.
  const earlyTick = await captureSession(host.spaces(), host.panes(), host.terminals(), null, []);
  assert.deepEqual(
    decideSessionSave({ capture: earlyTick, lastGood: loaded, restoring: true, graceUntil: 0, now: Date.now() }),
    { save: false, reason: "restore-pending" },
  );

  const result = await applySessionRestore(loaded, host.restoreOptions());
  assert.equal(result.success, true);

  // OMP's documented --restore mode resumes the transcript and continues its unfinished turn.
  // Keep the generated command exact: --resume would restore context but not retry that work.
  assert.deepEqual(
    host.launches.filter((argv) => argv[0] === "omp"),
    [
      ["omp", "--restore", CHIEF],
      ["omp", "--restore", WORKER_A],
      ["omp", "--restore", WORKER_B],
    ],
  );

  // Grace window after the restore settles: restored panes have not started yet, so a tick is held.
  const graceUntil = Date.now() + GRACE_MS;
  const midTick = await captureSession(host.spaces(), host.panes(), host.terminals(), null, []);
  assert.deepEqual(
    decideSessionSave({ capture: midTick, lastGood: loaded, restoring: false, graceUntil, now: Date.now() }),
    { save: false, reason: "degraded-during-grace", agentLost: true },
  );
  assert.equal(fs.readFileSync(sessionFile, "utf8"), diskBeforeStartup);

  // Restored OMP processes start: the next tick carries all three resume commands and saves.
  host.bootOmp();
  const okTick = await captureSession(host.spaces(), host.panes(), host.terminals(), null, []);
  assert.deepEqual(
    decideSessionSave({ capture: okTick, lastGood: loaded, restoring: false, graceUntil, now: Date.now() }),
    { save: true, reason: "grace-ok" },
  );
  fs.writeFileSync(sessionFile, JSON.stringify(okTick, null, 2));
  assert.deepEqual([...resumeValues(okTick)].sort(), [CHIEF, WORKER_A, WORKER_B].sort());
  assert.equal(host.launches.length, 3, "no pane is relaunched by the ticks");
});

test("decideSessionSave lets a deliberate pane close persist once the grace window has passed", () => {
  const before = {
    workspaces: [
      {
        id: "w",
        tabs: [
          {
            id: "t",
            panes: {
              1: { agent_session: { value: CHIEF } },
              2: { agent_session: { value: WORKER_A } },
            },
          },
        ],
      },
    ],
  };
  const closedOne = {
    workspaces: [{ id: "w", tabs: [{ id: "t", panes: { 1: { agent_session: { value: CHIEF } } } }] }],
  };
  const now = Date.now();

  assert.equal(
    decideSessionSave({ capture: closedOne, lastGood: before, restoring: false, graceUntil: now + GRACE_MS, now }).save,
    false,
  );
  assert.equal(
    decideSessionSave({ capture: closedOne, lastGood: before, restoring: false, graceUntil: now - 1, now }).save,
    true,
  );
  assert.equal(
    decideSessionSave({ capture: closedOne, lastGood: null, restoring: false, graceUntil: now + GRACE_MS, now }).save,
    true,
  );
});
test("reboot restores background workers under their matching chiefs once without replacing live spaces", async () => {
  const chiefs = [
    { name: "chief-a", session: "C:/sessions/chief-a.jsonl", worker: "C:/sessions/worker-a.jsonl" },
    { name: "chief-b", session: "C:/sessions/chief-b.jsonl", worker: "C:/sessions/worker-b.jsonl" },
  ];
  const workspaces = chiefs.map((chief, i) => ({
    id: `saved-${i}`,
    custom_name: chief.name,
    identity_cwd: "C:/project",
    tabs: [
      {
        id: `saved-tab-${i}`,
        custom_name: "Chief",
        panes: {
          1: {
            id: `saved-pane-${i}`,
            cwd: "C:/project",
            label: "Chief",
            argv: ["omp", "--restore", chief.session],
            agent: "omp",
            agent_session: { agent: "omp", kind: "path", value: chief.session },
          },
        },
      },
    ],
  }));
  const workers = chiefs.map((chief) => ({
    parent_session: chief.session,
    agent: "omp",
    agent_session: { agent: "omp", kind: "path", value: chief.worker },
    argv: ["omp", "--restore", chief.worker],
    cwd: "C:/project",
    label: "Worker",
  }));
  const session = { version: 3, timestamp: Date.now(), workspaces, workers };
  assert.equal(countSessionPanes(session).agentSessions, 4);
  const now = Date.now();
  assert.deepEqual(
    decideSessionSave({
      capture: { workspaces, workers: [] },
      lastGood: session,
      restoring: false,
      graceUntil: now - 1,
      now,
    }),
    { save: false, reason: "workers-unresolved" },
    "a post-reboot capture cannot overwrite the only saved worker sessions",
  );

  const spaces = [
    {
      id: "existing",
      name: "existing",
      named: true,
      folder: "C:/existing",
      active: true,
      tabs: [{ id: "existing-tab", name: "existing", named: true, active: true }],
    },
  ];
  const panes = [{ pane: "existing-pane", tab: "existing-tab", terminal: "existing-terminal", cwd: "C:/existing" }];
  const terminals = [
    {
      address: "existing-terminal",
      foreground: { name: "omp.exe", argv: ["omp", "--restore", "C:/sessions/existing.jsonl"] },
    },
  ];
  const launches = [];
  let seq = 0;
  const run = (command, args = {}) => {
    if (command === "space.new") {
      seq++;
      const id = `live-${seq}`;
      const tabId = `live-tab-${seq}`;
      const terminalId = `live-terminal-${seq}`;
      spaces.push({
        id,
        name: args.name,
        named: Boolean(args.name),
        folder: args.folder,
        active: false,
        tabs: [{ id: tabId, name: args.tab, named: Boolean(args.tab), active: true }],
      });
      panes.push({ pane: `live-pane-${seq}`, tab: tabId, terminal: terminalId, cwd: args.folder });
      terminals.push({
        address: terminalId,
        cwd: args.folder,
        argv: args.argv,
        foreground: { name: "omp.exe", argv: args.argv },
      });
      return null;
    }
    return null;
  };
  const hc = async (args) => {
    launches.push(args);
    const parent = args[args.indexOf("--parent") + 1];
    const workerPath = args.at(-1);
    const workerArgv = ["omp", "--restore", workerPath];
    terminals.push({
      address: `worker-${launches.length}`,
      parent,
      cwd: "C:/project",
      argv: workerArgv,
      foreground: { name: "omp.exe", argv: workerArgv },
    });
    return { code: 0, stdout: "", stderr: "" };
  };
  const options = {
    force: true,
    run,
    hc,
    spaces: () => spaces,
    panes: () => panes,
    terminals: () => terminals,
    agents: () => [],
    focused: () => null,
    notify: () => {},
    workerWaitMs: 0,
  };

  const failed = await applySessionRestore(session, {
    ...options,
    hc: async () => ({ code: 1, stderr: "worker launch failed" }),
  });
  assert.equal(failed.success, false, "missing workers must not be reported as restored");

  const first = await applySessionRestore(session, options);
  assert.equal(first.success, true);
  assert.deepEqual(
    launches.map((args) => [args[args.indexOf("--parent") + 1], args.at(-1)]),
    chiefs.map((chief, i) => [`live-terminal-${i + 1}`, chief.worker]),
  );
  assert.equal(spaces[0].id, "existing", "the user's existing space remains untouched");

  await setRestoreMarker(session.timestamp, {
    appliedWorkspaces: workspaces.length,
    checking: () => true,
  });
  assert.equal((await getRestoreMarker()).appliedWorkers, 2, "marker rewrites retain the applied worker count");
  for (let index = terminals.length - 1; index >= 0; index--) {
    if (terminals[index].parent) terminals.splice(index, 1);
  }

  const second = await applySessionRestore(session, { ...options, force: false });
  assert.equal(second.success, true);
  assert.equal(launches.length, 4, "a rebooted host relaunches missing workers");
  assert.deepEqual(
    launches.slice(2).map((args) => [args[args.indexOf("--parent") + 1], args.at(-1)]),
    chiefs.map((chief, i) => [`live-terminal-${i + 1}`, chief.worker]),
  );

  const third = await applySessionRestore(session, { ...options, force: false });
  assert.equal(third.skipped, true, "a complete live restore respects its marker");
  assert.equal(launches.length, 4, "a complete live restore does not duplicate workers");
  assert.equal(spaces.length, 3, "restarts neither duplicate chiefs nor remove the existing space");
});

test("worker restore refuses ambiguous parents, duplicate workers, and unresolved live workers", async () => {
  const chiefPath = "C:/sessions/chief.jsonl";
  const workerPath = "C:/sessions/worker.jsonl";
  const session = {
    version: 3,
    timestamp: Date.now(),
    workspaces: [{ id: "saved", custom_name: "chief", identity_cwd: "C:/project", tabs: [] }],
    workers: [{
      parent_session: chiefPath,
      agent_session: { agent: "omp", kind: "path", value: workerPath },
      argv: ["omp", "--restore", workerPath],
    }],
  };
  const spaces = [{ id: "space", name: "chief", named: true, folder: "C:/project", tabs: [] }];
  const chief = ompTerminal("chief", chiefPath);
  const liveWorker = (address) => ({ ...ompTerminal(address, workerPath), parent: "chief" });
  const scenarios = [
    [chief, ompTerminal("other-chief", chiefPath)],
    [chief, liveWorker("worker-a"), liveWorker("worker-b")],
    [chief, { address: "unknown", parent: "chief", state: "live", agent: "omp" }],
  ];
  for (const terminals of scenarios) {
    const launches = [];
    const result = await applySessionRestore(session, {
      force: true,
      spaces: () => spaces,
      panes: () => [],
      terminals: () => terminals,
      agents: () => [],
      focused: () => null,
      run: () => null,
      hc: async (args) => { launches.push(args); return { code: 0 }; },
      workerWaitMs: 0,
    });
    assert.equal(result.success, false);
    assert.deepEqual(launches, []);
  }
});

// Measured live 2026-12-10: core survived the app restart, the chief started by
// hand held the first tab, and the restore (a) matched that fresh chief to the
// saved chief's tab, so the saved chief was never relaunched, and (b) could not
// read the session of tabs the host launched through `pwsh -Command "& 'omp'
// '--restore' '<path>'"`, so the workers under them were never relaunched and
// every boot reported failure.
test("restore relaunches a saved chief whose tab is held by another session and resolves shell-wrapped parents", async () => {
  const folder = "C:/project";
  const oldChief = "C:/sessions/old-chief.jsonl";
  const newChief = "C:/sessions/new-chief.jsonl";
  const jobPath = "C:/sessions/job.jsonl";
  const workerPath = "C:/sessions/job-worker.jsonl";
  const savedTab = (id, name, sessionPath) => ({
    id,
    custom_name: name,
    panes: {
      1: {
        id: `${id}-pane`,
        cwd: folder,
        label: name,
        argv: ["omp", "--restore", sessionPath],
        agent: "omp",
        agent_session: { agent: "omp", kind: "path", value: sessionPath },
      },
    },
  });
  const session = {
    version: 3,
    workspaces: [{
      id: "saved",
      custom_name: "chief",
      identity_cwd: folder,
      tabs: [savedTab("s1", "CHEETA", oldChief), savedTab("s2", "JOB", jobPath)],
    }],
    workers: [{
      parent_session: jobPath,
      agent: "omp",
      agent_session: { agent: "omp", kind: "path", value: workerPath },
      argv: ["omp", "--restore", workerPath],
      cwd: folder,
    }],
  };
  const spaces = [{
    id: "space",
    name: "chief",
    named: true,
    folder,
    tabs: [
      { id: "t1", name: "Fresh chief", named: true },
      { id: "t2", name: "JOB", named: true },
    ],
  }];
  const panes = [
    { pane: "p1", tab: "t1", cwd: folder, terminal: "term-new", agent_session: { agent: "omp", kind: "path", value: newChief } },
    { pane: "p2", tab: "t2", cwd: folder, terminal: "term-job" },
  ];
  const terminals = [
    { address: "term-new", state: "live", agent: "omp", argv: ["nu.exe"] },
    {
      address: "term-job",
      state: "live",
      agent: "omp",
      argv: ["pwsh.exe", "-NoExit", "-Command", `& 'omp' '--restore' '${jobPath}'`],
    },
  ];
  const commands = [];
  const launches = [];
  const result = await applySessionRestore(session, {
    force: true,
    run: (cmd, args) => { commands.push({ cmd, args }); },
    spaces: () => spaces,
    panes: () => panes,
    terminals: () => terminals,
    agents: () => [],
    focused: () => null,
    hc: async (args) => {
      launches.push(args);
      terminals.push({ address: "term-worker", parent: "term-job", state: "live", argv: ["omp", "--restore", workerPath] });
      return { code: 0 };
    },
    workerWaitMs: 50,
  });

  const tabNews = commands.filter((c) => c.cmd === "tab.new");
  assert.equal(tabNews.length, 1, "only the saved chief tab is missing");
  assert.equal(tabNews[0].args.name, "CHEETA");
  assert.deepEqual(tabNews[0].args.argv, ["omp", "--restore", oldChief]);
  assert.equal(commands.filter((c) => c.cmd === "tab.close").length, 0, "the live chief is never closed");
  assert.equal(launches.length, 1);
  assert.equal(launches[0][launches[0].indexOf("--parent") + 1], "term-job");
  assert.equal(result.success, true);
  assert.equal(result.spacesRestored, 0);
  assert.equal(result.spacesMatched, 1, "a reconciled space is reported as matched");
  assert.equal(result.workersRestored, 1);
  assert.equal(result.workersExpected, 1);
});

test("a live agent tab whose session is unknown still counts as the saved tab at the same folder", async () => {
  const folder = "C:/project";
  const saved = "C:/sessions/saved.jsonl";
  const session = {
    version: 3,
    workspaces: [{
      id: "saved",
      custom_name: "chief",
      identity_cwd: folder,
      tabs: [{
        id: "s1",
        custom_name: "Saved name",
        panes: { 1: { id: "p", cwd: folder, label: "x", argv: ["omp", "--restore", saved], agent: "omp" } },
      }],
    }],
  };
  const spaces = [{ id: "space", name: "chief", named: true, folder, tabs: [{ id: "t1", name: "Renamed", named: true }] }];
  const commands = [];
  const result = await applySessionRestore(session, {
    force: true,
    run: (cmd, args) => { commands.push({ cmd, args }); },
    spaces: () => spaces,
    panes: () => [{ pane: "p1", tab: "t1", cwd: folder, terminal: "term-1" }],
    terminals: () => [{ address: "term-1", state: "live", agent: "omp", argv: ["nu.exe"] }],
    agents: () => [],
    focused: () => null,
  });
  assert.equal(result.success, true);
  assert.equal(commands.filter((c) => c.cmd === "tab.new").length, 0);
});
