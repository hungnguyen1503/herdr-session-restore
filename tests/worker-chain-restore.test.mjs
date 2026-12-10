import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  HELD_WORKER_MAX_AGE_MS,
  applySessionRestore,
  captureSession,
  isRestoreNeeded,
  workerLaunchArgs,
} from "../mods/session-restore/model.js";

const FOLDER = "C:/project";
const CHIEF = "C:/sessions/chief.jsonl";
const WORKER = "C:/sessions/worker.jsonl";
const CHAINED = "C:/sessions/chained.jsonl";
const CONVERSATION = "3c4d8a52-cff3-4e04-80fd-1628f15f2462";

const ompArgv = (sessionPath) => ["omp", "--restore", sessionPath];
const savedWorker = (sessionPath, parentSession, extra = {}) => ({
  parent_address: "t-old-parent",
  parent_session: parentSession,
  terminal_address: `t-${path.basename(sessionPath, ".jsonl")}`,
  agent: "omp",
  agent_session: { source: "herdr:omp", agent: "omp", kind: "path", value: sessionPath },
  argv: ompArgv(sessionPath),
  cwd: FOLDER,
  label: path.basename(sessionPath),
  labels: { "bunny.worker": path.basename(sessionPath, ".jsonl") },
  die_with_parent: false,
  notify: false,
  ...extra,
});

function chiefTab(sessionPath = CHIEF) {
  return {
    id: "saved-tab",
    custom_name: "chief",
    panes: {
      1: {
        id: "saved-pane",
        cwd: FOLDER,
        label: "chief",
        argv: ompArgv(sessionPath),
        agent: "omp",
        agent_session: { agent: "omp", kind: "path", value: sessionPath },
      },
    },
  };
}

// A host that already runs the chief the way the app relaunches it after a
// reboot: through a shell wrapper, so only the command line names the session.
function liveHost(extraTerminals = []) {
  const spaces = [{ id: "space", name: "chief", named: true, folder: FOLDER, tabs: [{ id: "t1", name: "chief", named: true }] }];
  const panes = [{ pane: "p1", tab: "t1", cwd: FOLDER, terminal: "chief-term" }];
  const terminals = [
    {
      address: "chief-term",
      state: "live",
      agent: "omp",
      argv: ["pwsh.exe", "-NoExit", "-Command", `& 'omp' '--restore' '${CHIEF}'`],
    },
    ...extraTerminals,
  ];
  const launches = [];
  const hc = async (args) => {
    launches.push(args);
    const dashAt = args.indexOf("--");
    const argv = args.slice(dashAt + 1);
    terminals.push({
      address: `launched-${launches.length}`,
      state: "live",
      parent: args[args.indexOf("--parent") + 1],
      argv,
      foreground: { name: "omp.exe", argv },
    });
    return { code: 0, stdout: "", stderr: "" };
  };
  return {
    launches,
    terminals,
    options: {
      force: true,
      run: () => null,
      hc,
      spaces: () => spaces,
      panes: () => panes,
      terminals: () => terminals,
      agents: () => [],
      focused: () => null,
      notify: () => {},
      workerWaitMs: 50,
    },
  };
}

const sessionOf = (workers) => ({
  version: 3,
  timestamp: Date.now(),
  workspaces: [{ id: "saved", custom_name: "chief", identity_cwd: FOLDER, tabs: [chiefTab()] }],
  workers,
});

// Measured live 2026-12-10: every saved worker carried restorable:false (the
// terminals had vanished from the host when the last saves before the reboot
// ran), so the restore skipped all of them yet reported success.
test("restore relaunches unverified (held) workers whose terminals died with the reboot", async () => {
  const held = savedWorker(WORKER, CHIEF, { restorable: false, held_since: Date.now() });
  const host = liveHost();
  const result = await applySessionRestore(sessionOf([held]), host.options);
  assert.equal(host.launches.length, 1, "the held worker is relaunched");
  assert.equal(host.launches[0][host.launches[0].indexOf("--parent") + 1], "chief-term");
  assert.deepEqual(host.launches[0].slice(host.launches[0].indexOf("--") + 1), ompArgv(WORKER));
  assert.equal(result.success, true);
  assert.equal(result.workersRestored, 1);
  assert.equal(result.workersExpected, 1);
});

test("restore does not relaunch a held worker whose session is already live", async () => {
  const held = savedWorker(WORKER, CHIEF, { restorable: false });
  const host = liveHost([
    { address: "live-worker", state: "live", parent: "chief-term", argv: ompArgv(WORKER), foreground: { name: "omp.exe", argv: ompArgv(WORKER) } },
  ]);
  const result = await applySessionRestore(sessionOf([held]), host.options);
  assert.deepEqual(host.launches, []);
  assert.equal(result.success, true);
  assert.equal(result.workersRestored, 1);
});

test("a chained worker saved before its parent worker is launched after it, under it", async () => {
  const parentWorker = savedWorker(WORKER, CHIEF, { restorable: false });
  const chained = savedWorker(CHAINED, WORKER, { restorable: false });
  const host = liveHost();
  const result = await applySessionRestore(sessionOf([chained, parentWorker]), host.options);
  assert.deepEqual(
    host.launches.map((args) => args.at(-1)),
    [WORKER, CHAINED],
    "parent worker first",
  );
  assert.equal(host.launches[0][host.launches[0].indexOf("--parent") + 1], "chief-term");
  assert.equal(host.launches[1][host.launches[1].indexOf("--parent") + 1], "launched-1", "the chained worker hangs under the relaunched worker");
  assert.equal(result.success, true);
  assert.equal(result.workersRestored, 2);
});

test("workers whose chief is gone are orphaned, not failures, and are never launched parentless", async () => {
  const orphan = savedWorker("C:/sessions/orphan.jsonl", "C:/sessions/closed-chief.jsonl", { restorable: false });
  const live = savedWorker(WORKER, CHIEF, { restorable: false });
  const host = liveHost();
  const result = await applySessionRestore(sessionOf([orphan, live]), host.options);
  assert.deepEqual(host.launches.map((args) => args.at(-1)), [WORKER]);
  assert.equal(result.success, true);
  assert.equal(result.workersRestored, 1);
  assert.equal(result.workersOrphaned, 1);

  const missing = await applySessionRestore(sessionOf([live]), {
    ...liveHost().options,
    hc: async () => ({ code: 1, stderr: "boom" }),
  });
  assert.equal(missing.success, false, "a launch that fails with a live parent is still a failure");
});

test("agy and remote chain workers are relaunched with their conversation and machine", async () => {
  const agy = {
    ...savedWorker(CONVERSATION, CHIEF, { restorable: false }),
    agent: "antigravity",
    agent_session: { source: "herdr:antigravity", agent: "antigravity", kind: "id", value: CONVERSATION },
    argv: ["agy", "--conversation", CONVERSATION, "--model", "m"],
  };
  const remote = { ...savedWorker("/home/u/remote.jsonl", CHIEF, { restorable: false }), machine: "rvc-coder", cwd: "/home/u" };
  const host = liveHost();
  const result = await applySessionRestore(sessionOf([agy, remote]), host.options);
  assert.equal(result.workersRestored, 2);
  const agyLaunch = host.launches.find((args) => args.includes("agy"));
  assert.deepEqual(agyLaunch.slice(agyLaunch.indexOf("--") + 1), agy.argv);
  const remoteLaunch = host.launches.find((args) => args.at(-1) === "/home/u/remote.jsonl");
  assert.equal(remoteLaunch[remoteLaunch.indexOf("--on") + 1], "rvc-coder");
  assert.deepEqual(workerLaunchArgs({ ...agy, machine: "m1" }, "p").slice(0, 6), ["run", "--bg", "--json", "--keep", "--on", "m1"]);
});

test("an agy worker already live under its parent is not launched twice", async () => {
  const agy = {
    ...savedWorker(CONVERSATION, CHIEF, { restorable: false }),
    agent: "antigravity",
    agent_session: { agent: "antigravity", kind: "id", value: CONVERSATION },
    argv: ["agy", "--conversation", CONVERSATION],
  };
  const host = liveHost([
    {
      address: "live-agy",
      state: "live",
      parent: "chief-term",
      argv: ["pwsh.exe", "-NoExit", "-Command", `& 'agy' '--conversation' '${CONVERSATION}'`],
    },
  ]);
  const result = await applySessionRestore(sessionOf([agy]), host.options);
  assert.deepEqual(host.launches, []);
  assert.equal(result.success, true);
});

test("the repeat-boot gate ignores workers whose parent is not running but opens for a live parent missing its worker", async () => {
  const timestamp = Date.now();
  const options = {
    shared: () => ({ appliedTimestamp: timestamp, sessionTimestamp: timestamp, appliedWorkspaces: 1, version: 1 }),
    terminals: () => [{ address: "chief-term", state: "live", agent: "omp", argv: ompArgv(CHIEF) }],
    spaces: () => [{ id: "space", tabs: [] }],
    panes: () => [{ pane: "p1", tab: "t1", terminal: "chief-term" }],
    agents: () => [],
  };
  const orphan = savedWorker("C:/sessions/orphan.jsonl", "C:/sessions/closed-chief.jsonl", { restorable: false });
  const orphaned = await isRestoreNeeded({ ...sessionOf([orphan]), timestamp }, options);
  assert.equal(orphaned, false, "an orphan can never be restored, so it must not re-open the restore on every start");

  const missing = savedWorker(WORKER, CHIEF, { restorable: false });
  const needed = await isRestoreNeeded({ ...sessionOf([missing]), timestamp }, options);
  assert.equal(needed, true, "a held worker whose parent is live and which is not running yet still needs a restore");
});

function captureHost({ created, extra = [] }) {
  const sessionsDir = fs.mkdtempSync(path.join(os.tmpdir(), "worker-chain-"));
  const spaces = [{ id: "space", folder: FOLDER, tabs: [{ id: "t1", name: "chief" }] }];
  const panes = [{ pane: "p1", tab: "t1", terminal: "chief-term", cwd: FOLDER }];
  const terminals = [
    { address: "chief-term", state: "live", foreground: { name: "omp.exe", argv: ["omp.exe", "--resume", CHIEF] } },
    {
      address: "w1",
      state: "live",
      parent: "chief-term",
      cwd: FOLDER,
      created_ms: created,
      foreground: { name: "omp.exe", argv: ["omp.exe"] },
    },
    ...extra,
  ];
  return { sessionsDir, spaces, panes, terminals };
}

// The transcript of a running worker can stop matching later (folder shared
// with other runs, listing races); the saved identity of the very same
// terminal must carry it instead of demoting it to an unverified record.
test("a live worker whose transcript can no longer be matched keeps its verified record", async () => {
  const previous = {
    workers: [savedWorker(WORKER, CHIEF, { terminal_address: "w1", parent_address: "chief-term", created_ms: 1000, restorable: false, held_since: Date.now() })],
  };
  const same = captureHost({ created: 1000 });
  const kept = await captureSession(same.spaces, same.panes, same.terminals, null, [], {
    sessionsDir: same.sessionsDir,
    previousSession: previous,
  });
  assert.equal(kept.workers.length, 1);
  assert.equal(kept.workers[0].restorable, true);
  assert.equal(kept.workers[0].agent_session.value, WORKER);
  assert.equal(kept.workers[0].parent_session, CHIEF);
  assert.equal(kept.workers[0].held_since, undefined);

  const reused = captureHost({ created: 2000 });
  const held = await captureSession(reused.spaces, reused.panes, reused.terminals, null, [], {
    sessionsDir: reused.sessionsDir,
    previousSession: previous,
  });
  assert.equal(held.workers.length, 1);
  assert.equal(held.workers[0].restorable, false, "a different incarnation at the same address does not inherit the record");
});

test("agy and remote workers under a parent are captured with their resume handle", async () => {
  const host = captureHost({
    created: 1000,
    extra: [
      {
        address: "a1",
        state: "live",
        parent: "chief-term",
        cwd: FOLDER,
        created_ms: 1100,
        agent: "antigravity",
        argv: ["agy", "--model", "m", "--conversation", CONVERSATION],
        foreground: { name: "agy.EXE", argv: ["agy", "--model", "m", "--conversation", CONVERSATION] },
      },
      {
        address: "rvc-coder/t9",
        state: "live",
        parent: "chief-term",
        cwd: "/home/u",
        agent: "omp",
        argv: ["omp", "--restore", "/home/u/remote.jsonl"],
      },
      { address: "sh1", state: "live", parent: "chief-term", cwd: FOLDER, agent: "bash", argv: ["bash"] },
    ],
  });
  const capture = await captureSession(host.spaces, host.panes, host.terminals, null, [], {
    sessionsDir: host.sessionsDir,
    previousSession: { workers: [] },
  });
  const byAddress = Object.fromEntries(capture.workers.map((w) => [w.terminal_address, w]));
  assert.deepEqual(byAddress.a1.argv, ["agy", "--conversation", CONVERSATION, "--model", "m"]);
  assert.equal(byAddress.a1.agent_session.value, CONVERSATION);
  assert.equal(byAddress.a1.parent_session, CHIEF);
  assert.equal(byAddress["rvc-coder/t9"].machine, "rvc-coder");
  assert.equal(byAddress["rvc-coder/t9"].agent_session.value, "/home/u/remote.jsonl");
  assert.equal(byAddress.sh1, undefined, "a shell under a parent has nothing to resume");
  assert.equal(byAddress.w1, undefined, "an unmatchable fresh worker is not guessed");
});

test("unverified workers are forgotten after the retention window, not before", async () => {
  const now = Date.now();
  const fresh = savedWorker(WORKER, CHIEF, { restorable: false, held_since: now - 1000 });
  const stale = savedWorker(CHAINED, CHIEF, { restorable: false, held_since: now - HELD_WORKER_MAX_AGE_MS - 1000 });
  const legacy = savedWorker("C:/sessions/legacy.jsonl", CHIEF, { restorable: false });
  const host = captureHost({ created: 1 });
  host.terminals.splice(1);
  const capture = await captureSession(host.spaces, host.panes, host.terminals, null, [], {
    sessionsDir: host.sessionsDir,
    previousSession: { workers: [fresh, stale, legacy] },
  });
  assert.deepEqual(
    capture.workers.map((w) => w.agent_session.value).sort(),
    ["C:/sessions/legacy.jsonl", WORKER].sort(),
  );
  const legacyHeld = capture.workers.find((w) => w.agent_session.value === "C:/sessions/legacy.jsonl");
  assert.ok(Number.isFinite(legacyHeld.held_since), "a record without a hold time starts its clock now");
});

// Measured live 2026-12-10: 14 of 17 saved workers hung under chiefs that were
// no longer running (closed tabs), so they were counted orphaned and never came back.
test("workers whose chief is not running are relaunched under that chief's relaunched session, once", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chief-"));
  const closedChief = path.join(dir, "closed-chief.jsonl").replaceAll("\\", "/");
  fs.writeFileSync(
    closedChief,
    `${JSON.stringify({ type: "title", title: "t" })}\n${JSON.stringify({ type: "session", id: "x", cwd: FOLDER })}\n`,
  );
  try {
    const first = savedWorker("C:/sessions/orphan-a.jsonl", closedChief);
    const second = savedWorker("C:/sessions/orphan-b.jsonl", closedChief);
    const host = liveHost();
    const launch = host.options.hc;
    host.options.hc = async (args) => {
      await launch(args);
      if (!args.includes("--parent")) host.terminals.at(-1).parent = undefined;
      return { code: 0, stdout: "", stderr: "" };
    };
    const result = await applySessionRestore(sessionOf([first, second]), host.options);
    const launched = host.launches.map((args) => args.at(-1));
    assert.deepEqual(launched, [closedChief, "C:/sessions/orphan-a.jsonl", "C:/sessions/orphan-b.jsonl"], "chief first, then its workers");
    assert.ok(host.launches[0].includes("--no-parent"));
    assert.equal(host.launches[0][host.launches[0].indexOf("--cwd") + 1], FOLDER, "chief resumes in the cwd its transcript names");
    const chiefAddress = host.terminals.find((t) => t.argv?.at(-1) === closedChief).address;
    for (const args of host.launches.slice(1)) assert.equal(args[args.indexOf("--parent") + 1], chiefAddress);
    assert.equal(result.chiefsRestored, 1);
    assert.equal(result.workersRestored, 2);
    assert.equal(result.workersOrphaned, 0);
    assert.equal(result.success, true);

    const again = await applySessionRestore(sessionOf([first, second]), host.options);
    assert.equal(host.launches.length, 3, "a re-run finds the live chief and workers and launches nothing");
    assert.equal(again.workersRestored, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a chief that cannot be relaunched leaves its workers orphaned; skipped workers are accounted", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chief-"));
  const closedChief = path.join(dir, "closed-chief.jsonl").replaceAll("\\", "/");
  fs.writeFileSync(closedChief, `${JSON.stringify({ type: "session", id: "x", cwd: FOLDER })}\n`);
  try {
    const orphan = savedWorker("C:/sessions/orphan-a.jsonl", closedChief);
    const host = liveHost();
    host.options.hc = async (args) => {
      host.launches.push(args);
      return { code: 1, stderr: "boom" };
    };
    const result = await applySessionRestore(sessionOf([orphan]), host.options);
    assert.equal(result.workersOrphaned, 0, "a failed chief launch is retryable, not an orphan");
    assert.equal(result.chiefsRestored, 0);
    assert.equal(result.success, false, "an unfinished restore must not write the success marker");
    assert.equal(host.launches.length, 1, "only the chief launch was tried");

    // A live sessionless OMP under the same parent may be the worker itself: skipped, and counted.
    const heldWorker = savedWorker(WORKER, CHIEF);
    const sameParent = liveHost([{ address: "bare", state: "live", parent: "chief-term", agent: "omp", argv: ["omp"] }]);
    const skipped = await applySessionRestore(sessionOf([heldWorker]), sameParent.options);
    assert.deepEqual(sameParent.launches, []);
    assert.equal(skipped.workersSkipped, 1);
    assert.equal(skipped.workersExpected, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// The snapshot that failed live had 14 workers under 6 chiefs that were not
// running, plus chiefs with transcripts. The restore marker must neither hide
// a recoverable chief from the next start nor re-open for a chief that is gone.
test("repeat-boot gate stays open for a relaunchable chief that is not running and retries until it comes back", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "chief-"));
  try {
    const chiefs = ["a", "b", "c"].map((name) => {
      const file = path.join(dir, `${name}.jsonl`).replaceAll("\\", "/");
      fs.writeFileSync(file, `${JSON.stringify({ type: "session", id: name, cwd: FOLDER })}\n`);
      return file;
    });
    const gone = path.join(dir, "gone.jsonl").replaceAll("\\", "/");
    const workers = [
      ...chiefs.flatMap((chief, i) => [0, 1, 2, 3].map((n) => savedWorker(`C:/sessions/w-${i}-${n}.jsonl`, chief))),
      savedWorker("C:/sessions/w-gone.jsonl", gone),
    ];
    const session = sessionOf(workers);
    const timestamp = session.timestamp;
    const host = liveHost();
    const base = { ...host.options, force: false, shared: () => ({ appliedTimestamp: timestamp, sessionTimestamp: timestamp, appliedWorkspaces: 1, version: 1 }) };

    const gate = {
      shared: base.shared,
      terminals: () => [{ address: "chief-term", state: "live", agent: "omp", argv: ompArgv(CHIEF) }],
      spaces: () => [{ id: "space", tabs: [] }],
      panes: () => [{ pane: "p1", tab: "t1", terminal: "chief-term" }],
      agents: () => [],
    };
    assert.equal(await isRestoreNeeded(session, gate), true, "chiefs with transcripts are not running: still needed");
    assert.equal(await isRestoreNeeded({ ...sessionOf([savedWorker("C:/sessions/w-gone.jsonl", gone)]), timestamp }, gate), false, "a chief whose transcript is gone never reopens it");

    // First attempt: the host refuses every launch. Nothing is orphaned or accounted, success stays false.
    const failing = await applySessionRestore(session, { ...base, force: true, hc: async () => ({ code: 1, stderr: "boom" }) });
    assert.equal(failing.success, false);
    assert.equal(failing.workersOrphaned, 1, "only the worker whose transcript is gone is an orphan");
    assert.equal(failing.workersRestored, 0);

    // Next start: launches work; every chief then its workers, once.
    const ok = await applySessionRestore(session, { ...host.options, force: true, hc: async (args) => {
      const dash = args.indexOf("--");
      const argv = args.slice(dash + 1);
      host.terminals.push({ address: `launched-${host.launches.push(args)}`, state: "live", parent: args.includes("--parent") ? args[args.indexOf("--parent") + 1] : undefined, argv, foreground: { name: "omp.exe", argv } });
      return { code: 0, stdout: "", stderr: "" };
    } });
    assert.equal(ok.chiefsRestored, 3);
    assert.equal(ok.workersRestored, 12);
    assert.equal(ok.workersOrphaned, 1);
    assert.equal(ok.success, true);
    assert.equal(host.launches.length, 15);
    assert.equal(await isRestoreNeeded(session, base), false, "once chiefs and workers run, the gate closes");
    assert.equal(await isRestoreNeeded(session, gate), true, "a host where the chiefs died again reopens it");
    const again = await applySessionRestore(session, { ...host.options, force: true, hc: async () => { throw new Error("must not launch"); } });
    assert.equal(again.workersRestored, 12);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
