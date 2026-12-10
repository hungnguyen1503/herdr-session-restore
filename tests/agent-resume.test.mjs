import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";
import { pathToFileURL } from "node:url";

import {
  agyLaunchArgv,
  applySessionRestore,
  captureSession,
  discoverAgySession,
  resolvePaneArgv,
} from "../mods/session-restore/model.js";

const FOLDER = "C:/proj/work";
const OMP_SESSION = "C:/sessions/chief.jsonl";
const AGY_ID = "47622c93-a3c9-4681-aab7-e3a2bf0d892c";
const AGY_OTHER_ID = "11111111-2222-4333-8444-555555555555";

function writeAgyHistory(home, entries) {
  const dir = path.join(home, ".gemini", "antigravity-cli");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "history.jsonl"),
    entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n",
  );
}

const promptAt = (conversationId, timestamp, workspace = "C:\\proj\\work") => ({
  display: "hi",
  timestamp,
  workspace,
  conversationId,
});

function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "session-restore-resume-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

// One space with an omp tab and an agy tab, as the live host reports them.
function liveHost() {
  const spaces = [
    {
      id: "sp1",
      name: "work",
      named: true,
      folder: FOLDER,
      active: true,
      tabs: [
        { id: "tab-omp", name: "omp tab", named: true, active: true },
        { id: "tab-agy", name: "agy tab", named: true, active: false },
      ],
    },
  ];
  const panes = [
    { pane: "p1", tab: "tab-omp", terminal: "t-omp", cwd: FOLDER, focused: true },
    { pane: "p2", tab: "tab-agy", terminal: "t-agy", cwd: FOLDER, focused: false },
  ];
  const terminals = [
    {
      address: "t-omp",
      state: "live",
      agent: "omp",
      foreground: { name: "omp.exe", argv: ["omp.exe", "--restore", OMP_SESSION] },
    },
    { address: "t-agy", state: "live", foreground: { name: "agy.exe", argv: ["agy.exe"] } },
  ];
  return { spaces, panes, terminals };
}

test("startup restore resumes omp and agy panes in their own sessions", async (t) => {
  const home = tempHome(t);
  writeAgyHistory(home, [promptAt(AGY_OTHER_ID, Date.now() - 5000, "C:\\elsewhere"), promptAt(AGY_ID, Date.now() - 1000)]);

  const live = liveHost();
  const captured = await captureSession(live.spaces, live.panes, live.terminals, null, [], { homeDir: home });
  const saved = JSON.parse(JSON.stringify(captured));

  const tabs = saved.workspaces[0].tabs;
  const ompPane = Object.values(tabs.find((tab) => tab.id === "tab-omp").panes)[0];
  const agyPane = Object.values(tabs.find((tab) => tab.id === "tab-agy").panes)[0];
  assert.deepEqual(ompPane.argv, ["omp", "--restore", OMP_SESSION]);
  assert.equal(agyPane.agent, "antigravity");
  assert.equal(agyPane.agent_session.value, AGY_ID);
  assert.deepEqual(agyPane.argv, ["agy", "--conversation", AGY_ID]);

  // Fresh boot: one idle shell in a new space.
  const boot = [{ id: "boot", folder: "C:/", active: true, tabs: [{ id: "bt", name: "", named: false, active: true }] }];
  const bootPanes = [{ pane: "bp", tab: "bt", terminal: "b0", cwd: "C:/", focused: true }];
  const bootTerminals = [{ address: "b0", state: "live", foreground: { name: "pwsh.exe", argv: ["pwsh.exe"] } }];
  const launches = [];
  let seq = 0;
  const run = (name, args = {}) => {
    seq++;
    if (name === "space.new" || name === "tab.new") {
      launches.push({ name, folder: args.folder, argv: args.argv });
      const tabId = `nt${seq}`;
      if (name === "space.new") {
        boot.push({ id: `ns${seq}`, name: args.name, named: Boolean(args.name), folder: args.folder, active: false, tabs: [{ id: tabId, name: args.tab, named: Boolean(args.tab), active: true }] });
      } else {
        boot.find((space) => space.id === args.space).tabs.push({ id: tabId, name: args.name, named: Boolean(args.name), active: false });
      }
      bootPanes.push({ pane: `rp${seq}`, tab: tabId, terminal: `r${seq}`, cwd: args.folder, focused: false });
      bootTerminals.push({ address: `r${seq}`, state: "live", foreground: { name: args.argv?.[0] || "pwsh.exe", argv: args.argv || [] } });
    }
    return null;
  };

  const result = await applySessionRestore(saved, {
    force: true,
    run,
    spaces: () => boot,
    panes: () => bootPanes,
    terminals: () => bootTerminals,
    agents: () => [],
    focused: () => null,
    notify: () => {},
    hc: async () => ({ code: 0 }),
  });
  assert.equal(result.success, true);

  const argvs = launches.map((launch) => launch.argv);
  assert.ok(argvs.some((argv) => JSON.stringify(argv) === JSON.stringify(["omp", "--restore", OMP_SESSION])), JSON.stringify(argvs));
  assert.ok(argvs.some((argv) => JSON.stringify(argv) === JSON.stringify(["agy", "--conversation", AGY_ID])), JSON.stringify(argvs));
});

test("agy discovery: newest conversation in the pane folder, never one another pane already holds", async (t) => {
  const home = tempHome(t);
  const now = Date.now();
  writeAgyHistory(home, [
    promptAt(AGY_OTHER_ID, now - 9000),
    promptAt(AGY_ID, now - 1000),
    promptAt(AGY_ID, now - 500),
    promptAt("99999999-8888-4777-8666-555555555555", now - 100, "C:\\unrelated"),
  ]);
  const claimed = new Set();
  const options = { homeDir: home, claimedSessions: claimed, bypassCache: true };
  assert.equal(await discoverAgySession({ cwd: FOLDER }, options), AGY_ID);
  claimed.add(AGY_ID);
  assert.equal(await discoverAgySession({ cwd: FOLDER }, options), AGY_OTHER_ID);
  claimed.add(AGY_OTHER_ID);
  assert.equal(await discoverAgySession({ cwd: FOLDER }, options), null);
  assert.equal(await discoverAgySession({ cwd: "C:/nowhere" }, options), null);
});

test("agy relaunch: resumes a known conversation, accepts a conversation file path, otherwise starts fresh", () => {
  assert.deepEqual(agyLaunchArgv({ agent: "antigravity", value: AGY_ID }), ["agy", "--conversation", AGY_ID]);
  assert.deepEqual(
    agyLaunchArgv({ agent: "antigravity", value: `C:/Users/x/.gemini/antigravity-cli/conversations/${AGY_ID}.db` }),
    ["agy", "--conversation", AGY_ID],
  );
  assert.deepEqual(agyLaunchArgv(null, ["agy.exe", `--resume=${AGY_ID}`]), ["agy", "--conversation", AGY_ID]);
  assert.deepEqual(agyLaunchArgv({ agent: "antigravity", value: null }), ["agy"]);
  assert.deepEqual(resolvePaneArgv({ agent: "antigravity", agent_session: { agent: "antigravity", value: AGY_ID } }), [
    "agy",
    "--conversation",
    AGY_ID,
  ]);
});

// The host's "herdr" module only exists inside herdr-app; map it to a stub.
register(
  "data:text/javascript," +
    encodeURIComponent(
      `export async function resolve(s, c, n) { if (s === "herdr") return { url: ${JSON.stringify(
        pathToFileURL(path.resolve("tests/support/herdr-stub.mjs")).href,
      )}, shortCircuit: true }; return n(s, c); }`,
    ),
);

function hostStub(files, hang = []) {
  const home = "C:/stub-home";
  globalThis.__herdrStub = { home, files: new Map(files.map(([name, text]) => [`${home}/${name}`, text])), hang: new Set(hang) };
}

const savedSession = JSON.stringify({ version: 3, timestamp: 1, workspaces: [{ id: "w", identity_cwd: FOLDER, tabs: [] }] });

test("startup load: a stalled snapshot scan degrades to the primary session and names the step", async () => {
  hostStub([["session.json", savedSession]], ["exec"]);
  const { loadSession } = await import("../mods/session-restore/storage.js");
  const steps = [];
  const started = Date.now();
  const session = await loadSession({ stepTimeoutMs: 80, onStep: (step) => steps.push(step) });
  assert.equal(session.timestamp, 1);
  assert.ok(Date.now() - started < 2000);
  assert.ok(steps.some((step) => step.startsWith("list-failed:") && step.includes("timed out")), steps.join("\n"));
});

test("startup load: a stalled snapshot read stops the scan at one budget instead of queueing every candidate", async () => {
  const names = Array.from({ length: 20 }, (_, i) => `session-${String(1000 + i)}-0.json`);
  hostStub(
    [["session.json", savedSession], ...names.map((name) => [`session-snapshots/${name}`, savedSession])],
    [],
  );
  globalThis.__herdrStub.stdout = names.map((name) => `C:/stub-home/session-snapshots/${name}`).join("\n");
  globalThis.__herdrStub.hang.add("readTextFileSnapshots");
  const { loadSession } = await import("../mods/session-restore/storage.js");
  const steps = [];
  const started = Date.now();
  const session = await loadSession({ stepTimeoutMs: 150, onStep: (step) => steps.push(step) });
  assert.equal(session.timestamp, 1);
  assert.ok(Date.now() - started < 700, `scan took ${Date.now() - started}ms`);
  assert.equal(steps.filter((step) => step.startsWith("read:")).length, 1, steps.join("\n"));
  assert.ok(steps.some((step) => step.startsWith("read-failed:")), steps.join("\n"));
});

test("startup load: a stalled primary read with no mirror rejects (so saves stay held) and names the stuck call", async () => {
  hostStub([["session.json", savedSession]], ["readTextFile"]);
  const { loadSession } = await import("../mods/session-restore/storage.js");
  const steps = [];
  await assert.rejects(loadSession({ stepTimeoutMs: 80, onStep: (step) => steps.push(step) }), /read session\.json timed out/);
  assert.equal(steps[0], "start:read session.json");
});

test("startup load: a stalled primary read restores from the localStorage mirror instead of holding every save", async () => {
  hostStub([["session.json", savedSession]], ["readTextFile"]);
  const mirror = JSON.stringify({ version: 3, timestamp: 7, workspaces: [{ id: "m", identity_cwd: FOLDER, tabs: [] }] });
  globalThis.localStorage = { getItem: () => mirror, setItem() {} };
  try {
    const { loadSession } = await import("../mods/session-restore/storage.js");
    const session = await loadSession({ stepTimeoutMs: 80 });
    assert.equal(session.timestamp, 7);
  } finally {
    delete globalThis.localStorage;
  }
});

// The engineer's literal scenario: the host (core keeping terminals) already
// brought every space and tab back, but each pane is a bare shell, and the
// marker says this session was applied. The agents must still be resumed.
test("boot with spaces already restored as bare shells still resumes omp and agy", async (t) => {
  const home = tempHome(t);
  writeAgyHistory(home, [promptAt(AGY_ID, Date.now() - 1000)]);
  const live = liveHost();
  const saved = JSON.parse(JSON.stringify(await captureSession(live.spaces, live.panes, live.terminals, null, [], { homeDir: home })));
  saved.timestamp = 1000;

  const spaces = [
    {
      id: "adopt:sp1",
      name: "work",
      named: true,
      folder: FOLDER,
      active: true,
      tabs: [
        { id: "adopt:tb-omp", name: "omp tab", named: true, active: true },
        { id: "adopt:tb-agy", name: "agy tab", named: true, active: false },
      ],
    },
  ];
  const panes = [
    { pane: "adopt:p1", tab: "adopt:tb-omp", terminal: "t1", cwd: FOLDER, focused: true },
    { pane: "adopt:p2", tab: "adopt:tb-agy", terminal: "t2", cwd: FOLDER, focused: false },
  ];
  const shell = (address) => ({ address, state: "live", foreground: { name: "nu.exe", argv: ["nu.exe"] } });
  const terminals = [shell("t1"), shell("t2")];
  const launches = [];
  let seq = 0;
  const run = (name, args = {}) => {
    seq++;
    if (name === "tab.new") {
      launches.push(args.argv);
      const tabId = `nt${seq}`;
      spaces.find((space) => space.id === args.space).tabs.push({ id: tabId, name: args.name, named: Boolean(args.name), active: false });
      panes.push({ pane: `rp${seq}`, tab: tabId, terminal: `r${seq}`, cwd: args.folder, focused: false });
      terminals.push({ address: `r${seq}`, state: "live", foreground: { name: args.argv?.[0] || "nu.exe", argv: args.argv || [] } });
    } else if (name !== "tab.close" && name !== "tab.select" && name !== "space.select") {
      throw new Error(`unexpected command ${name}`);
    }
    return null;
  };

  const store = new Map([["session-restore:marker", JSON.stringify({ appliedTimestamp: 1000, sessionTimestamp: 1000, version: 1, appliedWorkspaces: 1, appliedWorkers: 0 })]]);
  const result = await applySessionRestore(saved, {
    run,
    spaces: () => spaces,
    panes: () => panes,
    terminals: () => terminals,
    agents: () => [],
    focused: () => null,
    notify: () => {},
    shared: (key) => store.get(key) ?? null,
    setShared: (key, value) => store.set(key, value),
    hc: async () => ({ code: 0 }),
  });
  assert.equal(result.success, true);
  assert.equal(result.skipped, undefined, "an applied marker must not hide agents that died in the surviving tabs");
  const resumed = launches.map((argv) => JSON.stringify(argv)).sort();
  assert.deepEqual(resumed, [
    JSON.stringify(["agy", "--conversation", AGY_ID]),
    JSON.stringify(["omp", "--restore", OMP_SESSION]),
  ]);
});

test("agy discovery reads the tail of a history larger than the host read cap", async (t) => {
  const home = tempHome(t);
  const now = Date.now();
  // Older conversation first, then enough filler to push the file past 1 MiB, newest last.
  const filler = Array.from({ length: 12000 }, (_, i) => promptAt(AGY_OTHER_ID, now - 900000 + i, "C:\\filler\\" + "x".repeat(60)));
  writeAgyHistory(home, [promptAt(AGY_OTHER_ID, now - 800000), ...filler, promptAt(AGY_ID, now - 100)]);
  const file = path.join(home, ".gemini", "antigravity-cli", "history.jsonl");
  assert.ok(fs.statSync(file).size > 1024 * 1024);
  assert.equal(await discoverAgySession({ cwd: FOLDER }, { homeDir: home, bypassCache: true }), AGY_ID);
});
