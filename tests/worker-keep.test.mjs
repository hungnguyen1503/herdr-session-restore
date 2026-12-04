import test from "node:test";
import assert from "node:assert/strict";

import {
  armWorkerKeep,
  loadSessionWithRetry,
  selectWorkersToKeep,
  WORKER_KEEP_MAX_FAILURES,
} from "../mods/session-restore/model.js";

// hc ls shape: workers started by `hc run --bg --parent` have a parent and no pane.
function worker(address, parent, extra = {}) {
  return { address, parent, agent: "omp", state: "live", ...extra };
}

function freshState() {
  return { armed: new Set(), failures: new Map() };
}

test("selectWorkersToKeep: picks unpaned OMP workers, including a worker chained under a worker", () => {
  const terminals = [
    { address: "t1", agent: "omp", state: "live" }, // chief: no parent, host keeps its pane
    worker("t2", "t1"),
    worker("t3", "t2"), // chain: worker spawned by a worker
    worker("t4", "t1", { keep: true }),
    worker("t5", "t1", { state: "finished" }),
    worker("t6", "t1", { agent: "node" }),
    worker("t7", "t1"), // has a pane: host already keeps it
    worker("rvc-coder/t8", "rvc-coder/t1"), // remote core owns its own lifecycle
  ];
  const panes = [{ pane: "p7", terminal: "t7" }];
  assert.deepEqual(selectWorkersToKeep(terminals, panes, []), ["t2", "t3"]);
});

test("selectWorkersToKeep: recognises an OMP worker only visible through its foreground process", () => {
  const terminals = [{ address: "t2", parent: "t1", foreground: { name: "omp.exe", argv: ["omp.exe"] } }];
  assert.deepEqual(selectWorkersToKeep(terminals), ["t2"]);
});

test("armWorkerKeep: arms each worker once across repeated passes", async () => {
  const calls = [];
  const hc = async (args) => {
    calls.push(args);
    return { code: 0 };
  };
  const state = freshState();
  const terminals = [worker("t2", "t1"), worker("t3", "t2")];

  assert.deepEqual(await armWorkerKeep({ terminals, hc, state }), ["t2", "t3"]);
  terminals.push(worker("t4", "t1"));
  assert.deepEqual(await armWorkerKeep({ terminals, hc, state }), ["t4"]);
  assert.deepEqual(calls, [["keep", "t2"], ["keep", "t3"], ["keep", "t4"]]);
});

test("armWorkerKeep: retries a failing worker, then leaves it alone; others are unaffected", async () => {
  let attempts = 0;
  const hc = async (args) => {
    if (args[1] === "t2") {
      attempts++;
      if (attempts % 2) throw new Error("core busy");
      return { code: 3, stderr: "not_found" };
    }
    return { code: 0 };
  };
  const state = freshState();
  const terminals = [worker("t2", "t1"), worker("t3", "t1")];

  assert.deepEqual(await armWorkerKeep({ terminals, hc, state }), ["t3"]);
  for (let i = 1; i < WORKER_KEEP_MAX_FAILURES + 2; i++) {
    await armWorkerKeep({ terminals, hc, state });
  }
  assert.equal(attempts, WORKER_KEEP_MAX_FAILURES);
  assert.equal(state.armed.has("t2"), false);
  assert.equal(state.armed.has("t3"), true);
});

test("loadSessionWithRetry: a load that never settles is retried instead of pinning startup", async () => {
  const session = { version: 3, workspaces: [] };
  let calls = 0;
  const failures = [];
  const result = await loadSessionWithRetry(
    () => (++calls === 1 ? new Promise(() => {}) : Promise.resolve(session)),
    { timeoutMs: 20, retryMs: 5, onFailure: (attempt, error) => failures.push([attempt, error.message]) },
  );
  assert.equal(result, session);
  assert.equal(calls, 2);
  assert.deepEqual(failures, [[1, "loadSession timed out after 20ms"]]);
});

test("loadSessionWithRetry: a load that settles with no session is final, not retried", async () => {
  let calls = 0;
  const result = await loadSessionWithRetry(async () => (calls++, null), { timeoutMs: 20, retryMs: 5 });
  assert.equal(result, null);
  assert.equal(calls, 1);
});
