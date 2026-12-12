import test from "node:test";
import assert from "node:assert/strict";

import { captureSession } from "../mods/session-restore/model.js";

const FOLDER = "C:/project";
const SESSION_CHIEF = "C:/Users/u/.omp/agent/sessions/-project/chief.jsonl";
const SESSION_COST = "C:/Users/u/.omp/agent/sessions/-project/cost.jsonl";
const SESSION_SPAWN = "C:/Users/u/.omp/agent/sessions/-project/spawn.jsonl";

function ompTerminal(address, session) {
  const argv = ["omp", "--restore", session];
  return { address, state: "live", cwd: FOLDER, foreground: { name: "omp.exe", argv }, argv, status: { state: "idle" } };
}

const space = (tabs) => [{ id: "s1", name: "proj", named: true, folder: FOLDER, active: true, tabs }];
const pane = (tab, terminal) => ({ pane: `p-${terminal}`, tab, terminal, cwd: FOLDER, focused: true });

// Herdr's tab list is the only evidence a tab was closed. Terminals of the
// closed tabs stay live (kept by core), so each save must still drop them.
const CHIEF = { id: "tChief", name: "bunny", named: true, active: true };
const COST = { id: "tCost", name: "COST", named: true, active: false };
const SPAWN = { id: "tSpawn", name: "SPAWN", named: true, active: false };

const terminals = [
  ompTerminal("t-chief", SESSION_CHIEF),
  ompTerminal("t-cost", SESSION_COST),
  ompTerminal("t-spawn", SESSION_SPAWN),
];

async function fullSave() {
  return captureSession(
    space([CHIEF, COST, SPAWN]),
    [pane("tChief", "t-chief"), pane("tCost", "t-cost"), pane("tSpawn", "t-spawn")],
    terminals,
    null,
    [],
  );
}

const closedHost = () => ({
  spaces: space([CHIEF]),
  panes: [pane("tChief", "t-chief")],
});

test("close then save: a closed tab whose terminal stays live is not carried by a periodic save", async () => {
  const before = await fullSave();
  assert.equal(before.workspaces[0].tabs.length, 3);

  const host = closedHost();
  const tick = await captureSession(host.spaces, host.panes, terminals, null, [], { previousSession: before });
  assert.deepEqual(tick.workspaces[0].tabs.map((tab) => tab.id), ["tChief"]);
});

test("close, save, restart, save again: closed tabs stay gone through repeated saves and the shutdown save", async () => {
  const before = await fullSave();
  const host = closedHost();
  const first = await captureSession(host.spaces, host.panes, terminals, null, [], { previousSession: before });
  const second = await captureSession(host.spaces, host.panes, terminals, null, [], { previousSession: first });
  assert.deepEqual(second.workspaces[0].tabs.map((tab) => tab.id), ["tChief"]);
  const shutdown = await captureSession(host.spaces, host.panes, terminals, null, [], {
    previousSession: second,
    carryAgents: true,
  });
  assert.deepEqual(shutdown.workspaces[0].tabs.map((tab) => tab.id), ["tChief"]);
});

test("legacy stale save: a tab already persisted as carried is dropped by the next periodic save", async () => {
  const stale = await fullSave();
  const host = closedHost();
  const legacyCarried = await captureSession(host.spaces, host.panes, terminals, null, [], {
    previousSession: stale,
    carryAgents: true,
  });
  assert.equal(legacyCarried.workspaces[0].tabs.length, 3, "shutdown teardown keeps its tabs");

  const healed = await captureSession(host.spaces, host.panes, terminals, null, [], { previousSession: legacyCarried });
  assert.deepEqual(healed.workspaces[0].tabs.map((tab) => tab.id), ["tChief"]);
});

test("teardown: a tab the host drops during shutdown while its terminal lives is still carried", async () => {
  const before = await fullSave();
  const host = closedHost();
  const teardown = await captureSession(host.spaces, host.panes, terminals, null, [], {
    previousSession: before,
    carryAgents: true,
  });
  assert.deepEqual(teardown.workspaces[0].tabs.map((tab) => tab.id), ["tChief", "tCost", "tSpawn"]);
});
