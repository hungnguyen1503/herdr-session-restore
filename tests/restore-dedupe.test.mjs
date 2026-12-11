import test from "node:test";
import assert from "node:assert/strict";

import {
  applySessionRestore,
  captureSession,
  decideSessionSave,
  reconcileSessionWithSnapshot,
  uniqueWorkerRecords,
} from "../mods/session-restore/model.js";

const FOLDER = "C:/project";
const CHIEF = "C:/sessions/chief.jsonl";
const CONV_A = "3c4d8a52-cff3-4e04-80fd-1628f15f2462";
const CONV_B = "7448ce10-b635-4c4c-9cc8-9ac8aa7e51aa";

function agyTerminal(address, conversation, extra = {}) {
  const argv = ["agy", "--conversation", conversation];
  return {
    address,
    state: "live",
    parent: "chief-term",
    cwd: FOLDER,
    created_ms: 1100,
    agent: "antigravity",
    argv,
    foreground: { name: "agy.EXE", argv },
    ...extra,
  };
}

async function capture(workerTerminals, options = {}) {
  const terminals = [
    { address: "chief-term", state: "live", foreground: { name: "omp.exe", argv: ["omp.exe", "--resume", CHIEF] } },
    ...workerTerminals,
  ];
  return captureSession(
    [{ id: "space", folder: FOLDER, tabs: [{ id: "t1", name: "chief" }] }],
    [{ pane: "p1", tab: "t1", terminal: "chief-term", cwd: FOLDER }],
    terminals,
    null,
    [],
    options,
  );
}

const save = (next, last) =>
  decideSessionSave({ capture: next, lastGood: last, restoring: false, graceUntil: 0, now: 1 });

// Measured live 2026-12-11: workers the engineer had closed before the PC was
// turned off were held (their terminal "vanished") and relaunched at the next
// start, together with their chiefs.
test("a worker closed while the app ran is dropped, not held for the next start", async () => {
  const seenLive = new Set();
  const first = await capture([agyTerminal("a1", CONV_A), agyTerminal("a2", CONV_B)], { seenLive, previousSession: { workers: [] } });
  assert.equal(first.workers.length, 2);

  const second = await capture([agyTerminal("a2", CONV_B)], { seenLive, previousSession: first });
  assert.deepEqual(second.workers.map((w) => w.terminal_address), ["a2"]);
  assert.equal(second.workers_complete, true);
  assert.deepEqual(second.workers_closed, [CONV_A]);
  assert.deepEqual(save(second, first), { save: true, reason: "settled" });
});

test("a closed worker is dropped even while another record stays held, and its absence does not hold the save", async () => {
  const seenLive = new Set();
  const first = await capture([agyTerminal("a1", CONV_A)], { seenLive, previousSession: { workers: [] } });
  const heldElsewhere = { ...first.workers[0], terminal_address: "gone", agent_session: { ...first.workers[0].agent_session, value: CONV_B }, restorable: false, held_since: Date.now() };
  const previous = { ...first, workers: [...first.workers, heldElsewhere] };

  const next = await capture([], { seenLive, previousSession: previous });
  assert.deepEqual(next.workers.map((w) => w.terminal_address), ["gone"], "only the record never seen live in this run stays held");
  assert.equal(next.workers_complete, false);
  assert.deepEqual(save(next, previous), { save: true, reason: "settled" });
});

test("workers missing at the first capture of a run are still held for relaunch (reboot)", async () => {
  const before = await capture([agyTerminal("a1", CONV_A)], { seenLive: new Set(), previousSession: { workers: [] } });
  const afterReboot = await capture([], { seenLive: new Set(), previousSession: before });
  assert.equal(afterReboot.workers.length, 1);
  assert.equal(afterReboot.workers[0].restorable, false);
});

test("a shutdown capture holds workers that vanish while terminals are torn down", async () => {
  const seenLive = new Set();
  const first = await capture([agyTerminal("a1", CONV_A)], { seenLive, previousSession: { workers: [] } });
  const shutdown = await capture([], { seenLive, previousSession: first, carryAgents: true });
  assert.equal(shutdown.workers.length, 1);
  assert.equal(shutdown.workers[0].restorable, false);
});

test("an empty host listing is not evidence that every worker was closed", async () => {
  const seenLive = new Set();
  const first = await capture([agyTerminal("a1", CONV_A)], { seenLive, previousSession: { workers: [] } });
  const next = await captureSession([], [], [], null, [], { seenLive, previousSession: first });
  assert.equal(next.workers.length, 1);
  assert.equal(next.workers[0].restorable, false);
});

test("a terminal that switched sessions keeps only its current record", async () => {
  const seenLive = new Set();
  const first = await capture([agyTerminal("a1", CONV_A)], { seenLive, previousSession: { workers: [] } });
  const second = await capture([agyTerminal("a1", CONV_B)], { seenLive, previousSession: first });
  assert.deepEqual(second.workers.map((w) => w.agent_session.value), [CONV_B]);
  assert.deepEqual(second.workers_closed, [CONV_A]);
  assert.deepEqual(save(second, first), { save: true, reason: "settled" });
});

test("several records held for one address collapse to the most recently held", async () => {
  const mk = (value, heldSince) => ({
    parent_address: "chief-term",
    parent_session: CHIEF,
    terminal_address: "a1",
    agent: "antigravity",
    agent_session: { source: "herdr:antigravity", agent: "antigravity", kind: "id", value },
    argv: ["agy", "--conversation", value],
    cwd: FOLDER,
    restorable: false,
    held_since: heldSince,
  });
  const now = Date.now();
  const next = await capture([], {
    previousSession: { workers: [mk(CONV_A, now - 2000), mk(CONV_B, now - 1000)] },
  });
  assert.deepEqual(next.workers.map((w) => w.agent_session.value), [CONV_B]);
  assert.deepEqual(next.workers_closed, [CONV_A]);
});

test("an older snapshot does not repopulate the worker list of a save that carries one", () => {
  const worker = {
    terminal_address: "closed",
    agent_session: { value: "C:/sessions/closed.jsonl" },
    argv: ["omp", "--restore", "C:/sessions/closed.jsonl"],
  };
  const ws = [{ id: "s", tabs: [{ id: "t", panes: {} }] }];
  const merged = reconcileSessionWithSnapshot(
    { workspaces: ws, workers: [], workers_complete: false },
    { workspaces: ws, workers: [worker] },
  );
  assert.deepEqual(merged.workers, []);
});

test("restore launches one worker per terminal even when the file holds several records for it", async () => {
  const record = (session, heldSince) => ({
    parent_address: "old-chief",
    parent_session: CHIEF,
    terminal_address: "dup",
    agent: "omp",
    agent_session: { source: "herdr:omp", agent: "omp", kind: "path", value: session },
    argv: ["omp", "--restore", session],
    cwd: FOLDER,
    restorable: false,
    held_since: heldSince,
  });
  const stale = record("C:/sessions/stale.jsonl", 1);
  const current = record("C:/sessions/current.jsonl", 2);
  assert.deepEqual(uniqueWorkerRecords([stale, current]), [current]);
  assert.deepEqual(uniqueWorkerRecords([current, stale]), [current]);

  const terminals = [{
    address: "chief-term",
    state: "live",
    agent: "omp",
    argv: ["pwsh.exe", "-NoExit", "-Command", `& 'omp' '--restore' '${CHIEF}'`],
  }];
  const launches = [];
  const result = await applySessionRestore(
    {
      version: 3,
      timestamp: Date.now(),
      workspaces: [{
        id: "saved",
        custom_name: "chief",
        identity_cwd: FOLDER,
        tabs: [{ id: "tab", custom_name: "chief", panes: { 1: { id: "p", cwd: FOLDER, argv: ["omp", "--restore", CHIEF], agent: "omp", agent_session: { agent: "omp", kind: "path", value: CHIEF } } } }],
      }],
      workers: [stale, current],
    },
    {
      force: true,
      run: () => null,
      hc: async (args) => {
        launches.push(args);
        const argv = args.slice(args.indexOf("--") + 1);
        terminals.push({ address: `l${launches.length}`, state: "live", parent: args[args.indexOf("--parent") + 1], argv, foreground: { name: "omp.exe", argv } });
        return { code: 0, stdout: "", stderr: "" };
      },
      spaces: () => [{ id: "space", name: "chief", named: true, folder: FOLDER, tabs: [{ id: "t1", name: "chief", named: true }] }],
      panes: () => [{ pane: "p1", tab: "t1", cwd: FOLDER, terminal: "chief-term" }],
      terminals: () => terminals,
      agents: () => [],
      focused: () => null,
      notify: () => {},
      workerWaitMs: 50,
    },
  );
  assert.equal(launches.length, 1);
  assert.deepEqual(launches[0].slice(launches[0].indexOf("--") + 1), ["omp", "--restore", "C:/sessions/current.jsonl"]);
  assert.equal(result.workersExpected, 1);
  assert.equal(result.workersRestored, 1);
});
