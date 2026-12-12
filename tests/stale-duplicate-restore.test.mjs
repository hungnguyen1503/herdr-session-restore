import test from "node:test";
import assert from "node:assert/strict";

import { applySessionRestore, captureSession } from "../mods/session-restore/model.js";

const FOLDER = "C:/project";
const SESSION_A = "C:/Users/u/.omp/agent/sessions/-project/a.jsonl";
const SESSION_B = "C:/Users/u/.omp/agent/sessions/-project/b.jsonl";

function ompTerminal(address, session) {
  const argv = ["omp", "--restore", session];
  return { address, state: "live", cwd: FOLDER, foreground: { name: "omp.exe", argv }, argv, status: { state: "idle" } };
}

function shellTerminal(address) {
  return { address, state: "live", cwd: FOLDER, foreground: { name: "nu.exe", argv: ["nu.exe"] }, status: { state: "idle" } };
}

test("carry: a tab whose live terminal is a bare shell is not kept after its agent tab already holds the session", async () => {
  const spaces = [
    { id: "s1", name: "proj", named: true, folder: FOLDER, active: true, tabs: [{ id: "tA", name: "UPDATE", named: true, active: true }] },
  ];
  const panes = [{ pane: "pA", tab: "tA", terminal: "tA-term", cwd: FOLDER, focused: true }];
  const terminals = [ompTerminal("tA-term", SESSION_A)];
  const previous = await captureSession(
    [
      { ...spaces[0], tabs: [{ id: "tA", name: "UPDATE", named: true, active: true }, { id: "tB", name: "UPDATE", named: true, active: false }] },
    ],
    [...panes, { pane: "pB", tab: "tB", terminal: "tB-term", cwd: FOLDER, focused: false }],
    [...terminals, ompTerminal("tB-term", SESSION_A)],
    null,
    [],
  );
  assert.equal(previous.workspaces[0].tabs.length, 2);

  // The duplicate tab's terminal is now a bare shell the host still reports as live.
  const next = await captureSession(spaces, panes, [...terminals, shellTerminal("tB-term")], null, [], {
    previousSession: previous,
  });
  assert.deepEqual(next.workspaces[0].tabs.map((tab) => tab.id), ["tA"]);
});

test("carry: a tab whose live terminal still runs its saved session is kept when its pane was dropped", async () => {
  const spaces = [
    { id: "s1", name: "proj", named: true, folder: FOLDER, active: true, tabs: [{ id: "tA", name: "A", named: true, active: true }, { id: "tB", name: "B", named: true, active: false }] },
  ];
  const panes = [{ pane: "pA", tab: "tA", terminal: "tA-term", cwd: FOLDER, focused: true }];
  const bPane = { pane: "pB", tab: "tB", terminal: "tB-term", cwd: FOLDER, focused: false };
  const previous = await captureSession(spaces, [...panes, bPane], [ompTerminal("tA-term", SESSION_A), ompTerminal("tB-term", SESSION_B)], null, []);

  const eroded = await captureSession(spaces, panes, [ompTerminal("tA-term", SESSION_A), ompTerminal("tB-term", SESSION_B)], null, [], {
    previousSession: previous,
  });
  assert.deepEqual(eroded.workspaces[0].tabs.map((tab) => tab.id), ["tA", "tB"]);
});

test("restore: a matched space selects the saved active tab by where it now sits, not by its saved index", async () => {
  // Saved: tab X (index 0), tab Y (index 1, active). Live host lists Y before X.
  const savedSpaces = [
    {
      id: "s1", name: "proj", named: true, folder: FOLDER, active: true,
      tabs: [{ id: "tX", name: "X", named: true, active: false }, { id: "tY", name: "Y", named: true, active: true }],
    },
  ];
  const savedPanes = [
    { pane: "pX", tab: "tX", terminal: "x", cwd: FOLDER, focused: true },
    { pane: "pY", tab: "tY", terminal: "y", cwd: FOLDER, focused: true },
  ];
  const savedTerms = [ompTerminal("x", SESSION_A), ompTerminal("y", SESSION_B)];
  const session = await captureSession(savedSpaces, savedPanes, savedTerms, null, []);
  assert.equal(session.workspaces[0].active_tab, 1);

  const liveSpaces = [
    {
      id: "L1", name: "proj", named: true, folder: FOLDER, active: true,
      tabs: [{ id: "tY-live", name: "Y", named: true, active: false }, { id: "tX-live", name: "X", named: true, active: true }],
    },
  ];
  const livePanes = [
    { pane: "lY", tab: "tY-live", terminal: "y", cwd: FOLDER, focused: true },
    { pane: "lX", tab: "tX-live", terminal: "x", cwd: FOLDER, focused: true },
  ];
  const commands = [];
  const result = await applySessionRestore(session, {
    force: true,
    run: (cmd, args) => commands.push({ cmd, args }),
    spaces: () => liveSpaces,
    panes: () => livePanes,
    terminals: () => [ompTerminal("x", SESSION_A), ompTerminal("y", SESSION_B)],
    agents: () => [],
    focused: () => null,
    notify: () => {},
    workerWaitMs: 0,
  });
  assert.equal(result.success, true);
  assert.equal(commands.filter((c) => c.cmd === "tab.new").length, 0, "both tabs are live already");
  const selects = commands.filter((c) => c.cmd === "tab.select");
  assert.deepEqual(selects.map((c) => c.args), [{ index: 0 }], "Y is live at index 0");
});
