import test from "node:test";
import assert from "node:assert/strict";

import { applySessionRestore, getRestoreMarker } from "../mods/session-restore/model.js";

const FOLDER = "C:/project";
const UPDATE = "C:/sessions/update.jsonl";
const OTHER = "C:/sessions/other.jsonl";
const WORKER = "C:/sessions/worker.jsonl";
const ompArgv = (sessionPath) => ["omp", "--restore", sessionPath];

const savedWorker = (sessionPath, parentSession) => ({
  parent_address: "t-old-parent",
  parent_session: parentSession,
  terminal_address: "t-old-worker",
  agent: "omp",
  agent_session: { source: "herdr:omp", agent: "omp", kind: "path", value: sessionPath },
  argv: ompArgv(sessionPath),
  cwd: FOLDER,
  label: "worker",
  die_with_parent: false,
  notify: false,
});

const savedTab = (id, name, sessionPath) => ({
  id,
  custom_name: name,
  panes: {
    1: {
      id: `${id}-pane`,
      cwd: FOLDER,
      label: name,
      argv: ompArgv(sessionPath),
      agent: "omp",
      agent_session: { agent: "omp", kind: "path", value: sessionPath },
    },
  },
});

function snapshot(tabs, workers, timestamp) {
  return {
    version: 3,
    timestamp,
    active: 0,
    workspaces: [{ id: "saved", custom_name: "chief", identity_cwd: FOLDER, active_tab: 0, tabs }],
    workers,
  };
}

// A live omp that has not reported its session yet (the 16:29 shape).
const unidentifiedOmp = (address) => ({
  address,
  state: "live",
  agent: "omp",
  argv: ["omp"],
  foreground: { name: "omp.exe", argv: ["omp"] },
});
// A live omp that reports the session it runs.
const ompRunning = (address, sessionPath) => ({
  address,
  state: "live",
  agent: "omp",
  argv: ompArgv(sessionPath),
  foreground: { name: "omp.exe", argv: ompArgv(sessionPath) },
});

function host({ spaces, panes, terminals, store }) {
  const commands = [];
  const launches = [];
  const hc = async (args) => {
    launches.push(args);
    const argv = args.slice(args.indexOf("--") + 1);
    terminals.push({
      address: `launched-${launches.length}`,
      state: "live",
      parent: args[args.indexOf("--parent") + 1],
      argv,
      foreground: { name: "omp.exe", argv },
    });
    return { code: 0, stdout: "", stderr: "" };
  };
  const options = {
    run: (cmd, args) => commands.push({ cmd, args }),
    hc,
    spaces: () => spaces,
    panes: () => panes,
    terminals: () => terminals,
    agents: () => [],
    focused: () => null,
    notify: () => {},
    workerWaitMs: 0,
    shared: (key) => store.get(key),
    setShared: (key, value) => store.set(key, value),
  };
  const creates = () => commands.filter((c) => ["tab.new", "space.new", "terminal.open", "pane.split"].includes(c.cmd));
  return { commands, launches, options, creates };
}

const liveSpace = (tabs) => [{ id: "L", name: "chief", named: true, folder: FOLDER, tabs }];

// The UPDATE tab holds an unidentified omp; the OTHER tab runs its session.
function liveWithBoth(store) {
  const terminals = [unidentifiedOmp("t1xj"), ompRunning("t-other", OTHER)];
  return host({
    spaces: liveSpace([
      { id: "t1", name: "UPDATE", named: true },
      { id: "t2", name: "OTHER", named: true },
    ]),
    panes: [
      { pane: "p1", tab: "t1", cwd: FOLDER, terminal: "t1xj" },
      { pane: "p2", tab: "t2", cwd: FOLDER, terminal: "t-other" },
    ],
    terminals,
    store,
  });
}

const twoTabs = (timestamp) =>
  snapshot([savedTab("saved-update", "UPDATE", UPDATE), savedTab("saved-other", "OTHER", OTHER)], [savedWorker(WORKER, UPDATE)], timestamp);

test("a parent claimed by a live tab but not yet identified is deferred, not orphaned or replayed", async () => {
  const store = new Map();
  const timestamp = 1_800_000_000_001;
  const session = snapshot([savedTab("saved-tab", "UPDATE", UPDATE)], [savedWorker(WORKER, UPDATE)], timestamp);
  const terminals = [unidentifiedOmp("t1xj")];
  const h = host({
    spaces: liveSpace([{ id: "t1", name: "UPDATE", named: true }]),
    panes: [{ pane: "p1", tab: "t1", cwd: FOLDER, terminal: "t1xj" }],
    terminals,
    store,
  });

  const result = await applySessionRestore(session, { ...h.options, force: true });
  assert.equal(h.creates().length, 0, "the saved tab is already live: nothing is created");
  assert.equal(h.launches.length, 0, "the worker waits for its parent; it is not launched under nothing");
  assert.equal(result.workersDeferred, 1);
  assert.equal(result.success, false, "a deferred worker is not reported as restored");
  const marker = await getRestoreMarker({ shared: (key) => store.get(key) });
  assert.equal(marker?.appliedTimestamp, timestamp, "the tab pass is recorded, so it never replays");
  assert.equal(marker?.pendingWorkers?.length, 1, "the deferred worker is kept for a later start");
});

test("a tab the user closed is not replayed on the next start while other agents run", async () => {
  const store = new Map();
  const session = twoTabs(1_800_000_000_002);
  await applySessionRestore(session, { ...liveWithBoth(store).options, force: true });

  // The user closed the UPDATE tab; OTHER keeps running.
  const after = host({
    spaces: liveSpace([{ id: "t2", name: "OTHER", named: true }]),
    panes: [{ pane: "p2", tab: "t2", cwd: FOLDER, terminal: "t-other" }],
    terminals: [ompRunning("t-other", OTHER)],
    store,
  });
  const result = await applySessionRestore(session, after.options);
  assert.equal(after.creates().filter((c) => (c.args?.argv || []).includes(UPDATE)).length, 0, "the closed UPDATE tab is not created again");
  assert.equal(after.launches.length, 0);
  assert.equal(result.skipped, true);
});

test("a save made after the restore does not replay the restore", async () => {
  const store = new Map();
  const timestamp = 1_800_000_000_005;
  await applySessionRestore(twoTabs(timestamp), { ...liveWithBoth(store).options, force: true });

  // A later save of the same live host carries a later timestamp.
  const again = liveWithBoth(store);
  const result = await applySessionRestore(twoTabs(timestamp + 5000), again.options);
  assert.equal(result.skipped, true, "the live host already matches; the clock must not reopen the restore");
  assert.equal(again.creates().length, 0);
});

test("a deferred worker launches once its parent reports its session, on a later start", async () => {
  const store = new Map();
  const timestamp = 1_800_000_000_003;
  const session = snapshot([savedTab("saved-tab", "UPDATE", UPDATE)], [savedWorker(WORKER, UPDATE)], timestamp);
  const first = host({
    spaces: liveSpace([{ id: "t1", name: "UPDATE", named: true }]),
    panes: [{ pane: "p1", tab: "t1", cwd: FOLDER, terminal: "t1xj" }],
    terminals: [unidentifiedOmp("t1xj")],
    store,
  });
  await applySessionRestore(session, { ...first.options, force: true });

  // The parent finally reports the UPDATE session.
  const terminals = [ompRunning("t-update", UPDATE)];
  const later = host({
    spaces: liveSpace([{ id: "t2", name: "UPDATE", named: true }]),
    panes: [{ pane: "p2", tab: "t2", cwd: FOLDER, terminal: "t-update" }],
    terminals,
    store,
  });
  const result = await applySessionRestore(session, later.options);
  assert.equal(later.launches.length, 1, "the deferred worker is launched exactly once");
  assert.equal(later.launches[0][later.launches[0].indexOf("--parent") + 1], "t-update");
  assert.equal(later.creates().length, 0, "the pending retry creates no tab");
  assert.equal(result.workersRestored, 1);
  const marker = await getRestoreMarker({ shared: (key) => store.get(key) });
  assert.equal(marker?.pendingWorkers?.length ?? 0, 0, "the pending record clears once the worker runs");
});

test("a snapshot with two tabs for one session creates only one tab for it", async () => {
  const store = new Map();
  const session = snapshot(
    [savedTab("saved-tab", "UPDATE", UPDATE), savedTab("dup-tab", "UPDATE copy", UPDATE)],
    [],
    1_800_000_000_004,
  );
  const h = host({
    spaces: liveSpace([{ id: "x", name: "other", named: true }]),
    panes: [{ pane: "px", tab: "x", cwd: FOLDER, terminal: "tx" }],
    terminals: [unidentifiedOmp("tx")],
    store,
  });
  await applySessionRestore(session, { ...h.options, force: true });
  const updateTabs = h.creates().filter((c) => (c.args?.argv || []).includes(UPDATE));
  assert.equal(updateTabs.length, 0, "the first saved tab matched the live tab; the duplicate is not created");
});
