import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { applySessionRestore, captureSession } from "../mods/session-restore/model.js";

const FOLDER = "C:/project";
const sessionFile = (t, name) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "closed-chief-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, `${name}.jsonl`).replaceAll("\\", "/");
  fs.writeFileSync(file, `${JSON.stringify({ type: "session", id: name, cwd: FOLDER })}\n`);
  return file;
};

// A host with live terminals, a fake core that records launches, and kill/rm
// that match herdr's behaviour: an explicitly closed terminal is `finished`
// and, after rm, absent from the listing.
function fakeHost(initial) {
  const terminals = initial.map((t) => ({ state: "live", labels: {}, ...t }));
  const launches = [];
  const find = (address) => terminals.find((t) => t.address === address);
  const hc = async (args) => {
    if (args[0] === "run") {
      const labels = {};
      for (let i = 0; i < args.length; i++) {
        if (args[i] !== "--label") continue;
        const at = args[i + 1].indexOf("=");
        labels[args[i + 1].slice(0, at)] = args[i + 1].slice(at + 1);
      }
      const parentAt = args.indexOf("--parent");
      const argv = args.slice(args.indexOf("--") + 1);
      launches.push(argv.join(" "));
      const address = `n${terminals.length + 1}`;
      terminals.push({
        address,
        state: "live",
        parent: parentAt >= 0 ? args[parentAt + 1] : null,
        argv,
        labels,
        keep: args.includes("--keep"),
        foreground: { name: "omp.exe", argv },
      });
      return { code: 0, stdout: JSON.stringify({ address }), stderr: "" };
    }
    if (args[0] === "get") {
      const t = find(args[1]);
      if (!t) return { code: 1, stdout: "", stderr: "no such terminal" };
      return { code: 0, stdout: JSON.stringify({ address: t.address, state: t.state, labels: t.labels }), stderr: "" };
    }
    if (args[0] === "keep") {
      const t = find(args[1]);
      if (t) t.keep = !args.includes("--off");
    } else if (args[0] === "kill") {
      const t = find(args[1]);
      if (!t) return { code: 1, stdout: "", stderr: "no such terminal" };
      t.state = "finished";
      t.keep = false;
    } else if (args[0] === "rm") {
      const at = terminals.findIndex((t) => t.address === args[1] && t.state === "finished");
      if (at < 0) return { code: 1, stdout: "", stderr: "not finished" };
      terminals.splice(at, 1);
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  return { terminals, launches, hc, close: (address) => { const t = find(address); t.state = "finished"; t.keep = false; } };
}

const omp = (address, session, labels, parent = null) => ({
  address,
  parent,
  keep: true,
  cwd: FOLDER,
  labels,
  argv: ["omp", "--restore", session],
  foreground: { name: "omp.exe", argv: ["omp", "--restore", session] },
});

const tab = (id, name, active) => ({ id, name, named: true, active });
const paneOf = (tabId, terminal) => ({ pane: `p-${terminal}`, tab: tabId, terminal, cwd: FOLDER, focused: true });

test("closed detached chiefs and tabs stay gone; live detached chain is preserved, across two restores", async (t) => {
  const chief1 = sessionFile(t, "chief-1");
  const chief2 = sessionFile(t, "chief-2");
  const worker2 = sessionFile(t, "worker-2");
  const chief3 = sessionFile(t, "chief-3");
  const worker3 = sessionFile(t, "worker-3");
  const chief5 = sessionFile(t, "chief-5");
  const worker5 = sessionFile(t, "worker-5");
  const cost = sessionFile(t, "cost");
  const host = fakeHost([
    omp("t-chief1", chief1, { "bunny.role": "chief", "bunny.chief": "bunny-chief-1" }),
    omp("t-chief2", chief2, { "bunny.role": "chief", "bunny.chief": "bunny-chief-2" }),
    omp("t-w2", worker2, { "bunny.worker": "agents-relevant" }, "t-chief2"),
    omp("t-chief3", chief3, { "bunny.role": "chief", "bunny.chief": "bunny-chief-3" }),
    omp("t-w3", worker3, { "bunny.worker": "agents-relevant-3" }, "t-chief3"),
    omp("t-chief5", chief5, { "bunny.role": "chief", "bunny.chief": "bunny-chief-5" }),
    omp("t-w5", worker5, { "bunny.worker": "agents-relevant-5" }, "t-chief5"),
    omp("t-cost", cost, {}),
  ]);
  const seenLive = new Set();
  const space = (tabs) => [{ id: "s1", name: "proj", named: true, folder: FOLDER, active: true, tabs }];
  const capture = (tabs, panes, options) =>
    captureSession(space(tabs), panes, host.terminals, null, [], { seenLive, ...options });
  const restoreOptions = (tabs, panes) => ({
    force: true,
    hc: host.hc,
    spaces: () => space(tabs),
    panes: () => panes,
    terminals: () => host.terminals,
    agents: () => [],
    focused: () => null,
    notify: () => {},
    workerWaitMs: 50,
  });
  const chiefTabs = [tab("tChief", "bunny", true), tab("tCost", "COST", false)];
  const chiefPanes = [paneOf("tChief", "t-chief1"), paneOf("tCost", "t-cost")];

  // Save while everything runs: detached chiefs and their workers are records.
  const before = await capture(chiefTabs, chiefPanes, {});
  const parentOf = (session, address) => session.workers.find((w) => w.terminal_address === address)?.parent_address ?? null;
  for (const address of ["t-chief2", "t-w2", "t-chief3", "t-w3", "t-chief5", "t-w5"]) {
    assert.ok(before.workers.some((w) => w.terminal_address === address), `${address} is captured before close`);
  }
  assert.equal(parentOf(before, "t-w3"), "t-chief3", "live chain keeps its parent before close");

  // Explicit close: chief-2 and chief-5 with their workers are closed; the COST
  // tab is closed in Herdr while its terminal stays live under core keep.
  for (const address of ["t-chief2", "t-w2", "t-chief5", "t-w5"]) host.close(address);
  const closedTabs = [tab("tChief", "bunny", true)];
  const closedPanes = [paneOf("tChief", "t-chief1")];
  const liveChain = ["t-chief3", "t-w3"];

  const tick = await capture(closedTabs, closedPanes, { previousSession: before });
  const tickAddresses = tick.workers.map((w) => w.terminal_address).sort();
  assert.deepEqual(tickAddresses, ["t-chief3", "t-w3"], "periodic save keeps only the live detached chain");
  assert.equal(parentOf(tick, "t-w3"), "t-chief3", "live worker keeps its chief as parent");
  assert.equal(parentOf(tick, "t-chief3"), null, "live detached chief has no parent");
  assert.deepEqual(tick.workspaces[0].tabs.map((x) => x.id), ["tChief"], "periodic save drops the closed COST tab");

  const restoredFirst = await applySessionRestore(tick, restoreOptions(closedTabs, closedPanes));
  assert.equal(restoredFirst.success, true);
  const forbidden = [chief2, worker2, chief5, worker5, cost];
  assert.ok(!host.launches.some((x) => forbidden.some((f) => x.includes(f))), "first restore relaunches no closed chief, worker, or tab");
  for (const address of liveChain) {
    assert.equal(host.terminals.find((x) => x.address === address)?.state, "live", `${address} stays live after first restore`);
  }

  const recaptured = await capture(closedTabs, closedPanes, { previousSession: tick });
  assert.deepEqual(recaptured.workers.map((w) => w.terminal_address).sort(), ["t-chief3", "t-w3"], "recapture keeps the live chain only");
  assert.equal(parentOf(recaptured, "t-w3"), "t-chief3", "recapture keeps the worker's parent");
  const restoredSecond = await applySessionRestore(recaptured, restoreOptions(closedTabs, closedPanes));
  assert.equal(restoredSecond.success, true);
  assert.ok(!host.launches.some((x) => forbidden.some((f) => x.includes(f))), "second restore relaunches no closed chief, worker, or tab");
  for (const address of liveChain) {
    assert.equal(host.terminals.find((x) => x.address === address)?.state, "live", `${address} stays live after second restore`);
  }
});

// A saved worker record names its terminal only by address. A stale label set
// on a terminal that is no longer that worker (repurposed as a non-shell, or
// used by a pane) must never be killed, even when a replacement names it.
function staleHusk(address, session, labels, extra) {
  return { ...omp(address, session, labels), ...extra };
}

const workerRecord = (address, session, labels) => ({
  terminal_address: address,
  parent_address: null,
  parent_session: null,
  agent: "omp",
  agent_session: { source: "herdr:omp", agent: "omp", kind: "path", value: session },
  argv: ["omp", "--restore", session],
  cwd: FOLDER,
  label: "w",
  labels,
  die_with_parent: false,
  notify: false,
  restorable: true,
});

const userSession = (workers) => ({
  version: 3,
  workspaces: [
    {
      id: "s1",
      custom_name: "proj",
      identity_cwd: FOLDER,
      tabs: [
        {
          id: "tU",
          custom_name: "shell",
          layout: { Pane: 1 },
          focused: 1,
          root_pane: 1,
          panes: { 1: { cwd: FOLDER, label: "shell", argv: ["nu.exe"], terminal: "t-user", agent: null, agent_session: null, focused: true } },
        },
      ],
    },
  ],
  workers,
});

for (const [name, huskExtra] of [
  ["repurposed as a non-shell program", { state: "live", foreground: { name: "claude.exe", argv: ["claude"] }, argv: ["claude"] }],
  ["used by a pane", { state: "live", foreground: { name: "nu.exe", argv: ["nu.exe"] }, argv: ["nu.exe"] }],
]) {
  test(`shell cleanup: a labelled husk ${name} is not killed`, async (t) => {
    const worker = sessionFile(t, "worker");
    const labels = { "bunny.worker": "w", "bunny.run": "r1" };
    const husk = staleHusk("t-husk", sessionFile(t, "other"), labels, { keep: true, ...huskExtra });
    const host = fakeHost([husk, { address: "t-user", state: "live", keep: false, labels: {}, argv: ["nu.exe"], foreground: { name: "nu.exe", argv: ["nu.exe"] } }]);
    const panes = name === "used by a pane"
      ? [{ pane: "pU", tab: "tU", terminal: "t-user", cwd: FOLDER, focused: true }, { pane: "pH", tab: "tU", terminal: "t-husk", cwd: FOLDER, focused: false }]
      : [{ pane: "pU", tab: "tU", terminal: "t-user", cwd: FOLDER, focused: true }];
    const session = userSession([workerRecord("t-husk", worker, labels)]);
    await applySessionRestore(session, {
      force: true,
      hc: host.hc,
      spaces: () => [{ id: "s1", name: "proj", named: true, folder: FOLDER, active: true, tabs: [{ id: "tU", name: "shell", named: true }] }],
      panes: () => panes,
      terminals: () => host.terminals,
      agents: () => [],
      focused: () => null,
      notify: () => {},
      workerWaitMs: 50,
    });
    const after = host.terminals.find((x) => x.address === "t-husk");
    const replacement = host.terminals.find((x) => x.labels["session-restore.from"] === "t-husk");
    assert.ok(replacement, "the worker was relaunched with a replacement naming the husk");
    assert.ok(after && after.state === "live", "the husk is still live");
    assert.equal(after.keep, true, "the husk is not touched: it is not an idle shell with no pane");
  });
}
