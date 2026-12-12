import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  applySessionRestore,
  captureSession,
  discoverWorkerSession,
  enrichTerminals,
  loadSessionWithRetry,
  setTimerHost,
  withTimeout,
  workerLaunchArgs,
  workerLaunchArgv,
} from "../mods/session-restore/model.js";

const CHIEF_CWD = "C:/proj/chief";
const WORKER_CWD_NAME = "worker";
const chiefSession = (n) => `C:/sessions/chief-${n}.jsonl`;

function chiefTerminal(address, n) {
  return {
    address,
    state: "live",
    labels: { "bunny.role": "chief", "bunny.chief": `bunny-chief-${n}`, "herdr.space": "sp1", where: "w" },
    foreground: { name: "omp.exe", argv: ["omp.exe", "--restore", chiefSession(n)] },
  };
}

function shellTerminal(address) {
  return { address, state: "live", foreground: { name: "pwsh.exe", argv: ["pwsh.exe"] } };
}

// A herdr host before the power cut: one space, three main-agent tabs.
function liveHost() {
  const spaces = [
    {
      id: "sp1",
      name: "bunny",
      named: true,
      folder: CHIEF_CWD,
      active: true,
      tabs: [1, 2, 3].map((n) => ({ id: `tab${n}`, name: `chief ${n}`, named: true, active: n === 1 })),
    },
  ];
  const panes = [1, 2, 3].map((n) => ({
    pane: `p${n}`,
    tab: `tab${n}`,
    terminal: `c${n}`,
    cwd: CHIEF_CWD,
    focused: n === 1,
  }));
  return { spaces, panes, terminals: [1, 2, 3].map((n) => chiefTerminal(`c${n}`, n)) };
}

function writeWorkerTranscript(home) {
  const cwd = `${home.replace(/\\/g, "/")}/proj/${WORKER_CWD_NAME}`;
  const dir = path.join(home, ".omp", "agent", "sessions", `-proj-${WORKER_CWD_NAME}`);
  fs.mkdirSync(dir, { recursive: true });
  const write = (name, iso) =>
    fs.writeFileSync(
      path.join(dir, name),
      `${JSON.stringify({ type: "session", version: 3, id: name, timestamp: iso, cwd })}\n`,
    );
  // An older transcript in the same folder must not be mistaken for the worker's.
  write("2026-12-08T09-00-00-000Z_old.jsonl", "2026-12-08T09:00:00.000Z");
  write("2026-12-08T13-48-40-970Z_mine.jsonl", "2026-12-08T13:48:40.970Z");
  return {
    cwd,
    session: `${home.replace(/\\/g, "/")}/.omp/agent/sessions/-proj-${WORKER_CWD_NAME}/2026-12-08T13-48-40-970Z_mine.jsonl`,
    createdMs: Date.parse("2026-12-08T13:48:38.443Z"),
  };
}

function workerTerminal(w) {
  return {
    address: "w1",
    parent: "c1",
    state: "live",
    agent: "omp",
    cwd: w.cwd,
    created_ms: w.createdMs,
    title: "worker title",
    argv: ["omp", `--cwd=${w.cwd}`, "--approval-mode=yolo", "--model=m"],
    labels: {
      "bunny.chief": "bunny-chief-1",
      "bunny.workspace": "bunny-chief-1.fix",
      "bunny.worker": "fix",
      "herdr.seen": "0",
      where: "bunny / chief 1",
    },
    die_with_parent: false,
    notify: false,
  };
}

test("timers: delays and deadlines run on the host timer when the shell has no setTimeout", async () => {
  const realSetTimeout = globalThis.setTimeout;
  const scheduled = [];
  setTimerHost({
    after(ms, handler) {
      const task = { cancelled: false, cancel() { task.cancelled = true; } };
      scheduled.push({ ms, task });
      // Short delays elapse at once; long deadlines (timeoutMs) never do, as on a healthy host.
      if (ms <= 50) queueMicrotask(() => { if (!task.cancelled) handler(); });
      return task;
    },
  });
  globalThis.setTimeout = undefined;
  try {
    let attempts = 0;
    const loaded = await loadSessionWithRetry(
      async () => {
        if (++attempts < 3) throw new Error("not yet");
        return { workspaces: [] };
      },
      { timeoutMs: 1000, retryMs: 50 },
    );
    assert.deepEqual(loaded, { workspaces: [] });
    assert.equal(attempts, 3);
    assert.ok(scheduled.some((s) => s.ms === 50), "retry delay used the host timer");
    await assert.rejects(withTimeout(new Promise(() => {}), 10, "stalled"), /stalled timed out after 10ms/);
  } finally {
    globalThis.setTimeout = realSetTimeout;
    setTimerHost(null);
  }
});

test("worker session: found by start time in its own folder, never the older transcript", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "session-restore-worker-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const w = writeWorkerTranscript(home);
  const found = await discoverWorkerSession(workerTerminal(w), { homeDir: home });
  assert.equal(found, w.session);

  // No start time and no title match: refuse to guess between transcripts.
  const { created_ms, ...noStart } = workerTerminal(w);
  noStart.address = "w-other";
  assert.equal(await discoverWorkerSession(noStart, { homeDir: home }), null);
});

test("worker relaunch keeps the agent's own flags and resumes its session", () => {
  assert.deepEqual(
    workerLaunchArgv({ argv: ["omp", "--cwd=C:/x", "--restore", "old.jsonl", "--model=m"] }, "new.jsonl"),
    ["omp", "--restore", "new.jsonl", "--cwd=C:/x", "--model=m"],
  );
  const args = workerLaunchArgs(
    {
      terminal_address: "w1",
      cwd: "C:/x",
      argv: ["omp", "--restore", "s.jsonl", "--model=m"],
      labels: { "bunny.workspace": "bunny-chief-1.fix" },
      die_with_parent: false,
      notify: false,
    },
    "t9",
  );
  assert.deepEqual(args, [
    "run", "--bg", "--json", "--keep", "--parent", "t9", "--outlive-parent", "--no-notify",
    "--cwd", "C:/x", "--label", "bunny.workspace=bunny-chief-1.fix", "--label", "session-restore.from=w1",
    "--", "omp", "--restore", "s.jsonl", "--model=m",
  ]);
  assert.ok(workerLaunchArgs({ argv: ["omp"], cwd: "" }, null).includes("--no-parent"));
});

test("power cycle: panes dropped while terminals live on stay saved, then boot restores agents with labels and parents", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "session-restore-boot-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const w = writeWorkerTranscript(home);
  const live = liveHost();
  const terminals = [...live.terminals, workerTerminal(w)];

  // Periodic tick before shutdown.
  const good = await captureSession(live.spaces, live.panes, terminals, null, [], { homeDir: home });
  assert.equal(good.workers.length, 1);
  assert.equal(good.workers_complete, false, "no previous session yet, so not provably complete");
  assert.equal(good.workers[0].agent_session.value, w.session);
  assert.deepEqual(good.workers[0].argv, [
    "omp", "--restore", w.session, `--cwd=${w.cwd}`, "--approval-mode=yolo", "--model=m",
  ]);
  assert.deepEqual(good.workers[0].labels, {
    "bunny.chief": "bunny-chief-1",
    "bunny.workspace": "bunny-chief-1.fix",
    "bunny.worker": "fix",
  });

  // Teardown: the app drops panes one at a time while core still reports the terminals live.
  live.spaces[0].tabs.splice(1);
  live.panes.splice(1);
  const eroded = await captureSession(live.spaces, live.panes, terminals, null, [], {
    homeDir: home,
    previousSession: good,
    carryAgents: true,
  });
  const tabIds = eroded.workspaces[0].tabs.map((tab) => tab.id);
  assert.deepEqual(tabIds, ["tab1", "tab2", "tab3"]);
  assert.equal(eroded.workers.length, 1, "worker under a carried chief still resolves its parent");
  assert.equal(eroded.workers[0].parent_session, chiefSession(1));

  // A periodic save trusts the host tab list: tab2 and tab3 are gone from it,
  // so they stay closed even though core still reports their terminals live.
  // Only a teardown capture (carryAgents) carries dropped tabs.
  const closed = await captureSession(
    live.spaces,
    live.panes,
    terminals.map((term) => (term.address === "c3" ? { ...term, state: "finished" } : term)),
    null,
    [],
    { homeDir: home, previousSession: good },
  );
  assert.deepEqual(closed.workspaces[0].tabs.map((tab) => tab.id), ["tab1"]);

  // Disk round trip, then a fresh boot: one pristine space, nothing else.
  const file = path.join(home, "session.json");
  fs.writeFileSync(file, JSON.stringify(eroded));
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));

  const spaces = [{ id: "boot", folder: "C:/", active: true, tabs: [{ id: "bt", name: "", named: false, active: true }] }];
  const panes = [{ pane: "bp", tab: "bt", terminal: "b0", cwd: "C:/", focused: true }];
  const bootTerminals = [shellTerminal("b0")];
  let seq = 0;
  const addPane = (tabId, folder, argv) => {
    seq++;
    panes.push({ pane: `rp${seq}`, tab: tabId, terminal: `r${seq}`, cwd: folder, focused: false });
    bootTerminals.push({ address: `r${seq}`, state: "live", foreground: { name: "omp.exe", argv: [...argv] } });
  };
  const run = (name, args = {}) => {
    seq++;
    if (name === "space.new") {
      const tabId = `nt${seq}`;
      spaces.push({ id: `ns${seq}`, name: args.name, named: Boolean(args.name), folder: args.folder, active: false, tabs: [{ id: tabId, name: args.tab, named: Boolean(args.tab), active: true }] });
      addPane(tabId, args.folder, args.argv || []);
    } else if (name === "tab.new") {
      const tabId = `nt${seq}`;
      spaces.find((s) => s.id === args.space).tabs.push({ id: tabId, name: args.name, named: Boolean(args.name), active: false });
      addPane(tabId, args.folder, args.argv || []);
    } else if (name === "space.close") {
      spaces.splice(spaces.findIndex((s) => s.id === args.id), 1);
    }
    return null;
  };
  const hcCalls = [];
  const hc = async (args) => {
    hcCalls.push(args);
    if (args[0] === "run") {
      const dashes = args.indexOf("--");
      bootTerminals.push({
        address: `rw${hcCalls.length}`,
        state: "live",
        parent: args[args.indexOf("--parent") + 1],
        foreground: { name: "omp.exe", argv: args.slice(dashes + 1) },
      });
    }
    return { code: 0 };
  };

  const result = await applySessionRestore(saved, {
    force: true,
    run,
    spaces: () => spaces,
    panes: () => panes,
    terminals: () => bootTerminals,
    agents: () => [],
    focused: () => null,
    notify: () => {},
    hc,
    workerWaitMs: 500,
  });
  assert.equal(result.success, true);

  // Every main agent is back, each in its own prior session.
  const resumed = bootTerminals
    .filter((term) => term.address.startsWith("r") && !term.address.startsWith("rw"))
    .map((term) => term.foreground.argv[2])
    .sort();
  assert.deepEqual(resumed, [chiefSession(1), chiefSession(2), chiefSession(3)]);

  // The worker is relaunched under its restored chief with its labels and own session.
  const launch = hcCalls.find((args) => args[0] === "run");
  const chiefAddress = bootTerminals.find((term) => term.foreground?.argv?.[2] === chiefSession(1)).address;
  assert.equal(launch[launch.indexOf("--parent") + 1], chiefAddress);
  assert.ok(launch.includes("bunny.workspace=bunny-chief-1.fix"));
  assert.deepEqual(launch.slice(launch.indexOf("--") + 1, launch.indexOf("--") + 3), ["omp", "--restore"]);
  assert.equal(launch[launch.indexOf("--") + 3], w.session);

  // Main agents get their bunny.* labels back and core keep, so the ledgers still resolve them.
  const labelled = hcCalls.filter((args) => args[0] === "label");
  assert.equal(labelled.length, 3);
  assert.ok(labelled.every((args) => args.some((arg) => arg.startsWith("bunny.chief=bunny-chief-"))));
  assert.equal(hcCalls.filter((args) => args[0] === "keep").length, 3);
});

test("terminal detail: brief listings gain argv, labels and start time from hc get; the shutdown capture reuses the cache", async () => {
  const cache = new Map();
  const calls = [];
  const hc = async (args) => {
    calls.push(args);
    return {
      code: 0,
      stdout: JSON.stringify({ address: args[1], argv: ["omp"], labels: { "bunny.role": "chief" }, created_ms: 5, cwd: "C:\\x" }),
    };
  };
  const brief = [{ address: "t1", state: "live", cwd: "C:/host" }, { address: "m/t2", state: "live" }];
  const [enriched, remote] = await enrichTerminals(brief, { hc, cache });
  assert.deepEqual(calls, [["get", "t1", "--json"]], "remote terminals are not queried");
  assert.equal(enriched.labels["bunny.role"], "chief");
  assert.equal(enriched.created_ms, 5);
  assert.equal(enriched.cwd, "C:/host", "host-reported fields win");
  assert.equal(remote.labels, undefined);

  const [fromCache] = await enrichTerminals(brief, { hc: null, cache });
  assert.equal(fromCache.labels["bunny.role"], "chief");
  assert.equal(calls.length, 1);
});
