import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { applySessionRestore, armWorkerKeep } from "../mods/session-restore/model.js";

const FOLDER = "C:/project";
const USER_SHELL = "t-user-shell";

// Two layers under test. The native core keeps a terminal (`--keep`) and, after
// a power cut, recovers it in place as a bare shell at the same address, parent
// and labels; it never restarts the agent. The mod relaunches the agent under
// the restored chief. Both run here together against one fake host.
function nativeCore(initial, { refuse = new Set() } = {}) {
  let seq = 0;
  const terminals = initial.map((t) => ({ state: "live", labels: {}, ...t }));
  const launches = [];
  const find = (address) => terminals.find((t) => t.address === address);
  const hc = async (args) => {
    if (args[0] === "run") {
      launches.push(args);
      const labels = {};
      for (let i = 0; i < args.length; i++) {
        if (args[i] !== "--label") continue;
        const at = args[i + 1].indexOf("=");
        labels[args[i + 1].slice(0, at)] = args[i + 1].slice(at + 1);
      }
      const parentAt = args.indexOf("--parent");
      const argv = args.slice(args.indexOf("--") + 1);
      if (refuse.has(argv.join(" "))) return { code: 1, stdout: "", stderr: "refused" };
      const address = `n${++seq}`;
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
  // Power cut: kept terminals come back in place as bare shells with their
  // labels; unkept ones are gone. The user's own shell is outside the cut.
  const powerCut = () => {
    const after = [];
    for (const t of terminals) {
      if (t.state !== "live") continue;
      if (t.address === USER_SHELL) after.push(t);
      else if (t.keep) after.push({ ...t, argv: ["nu.exe"], foreground: { name: "nu.exe", argv: ["nu.exe"] } });
    }
    terminals.splice(0, terminals.length, ...after);
  };
  return { terminals, launches, hc, powerCut };
}

const shell = (address, labels, parent = null) => ({
  address,
  parent,
  keep: true,
  labels,
  argv: ["nu.exe"],
  foreground: { name: "nu.exe", argv: ["nu.exe"] },
});

const omp = (address, parent, session, labels) => ({
  address,
  parent,
  keep: true,
  labels,
  argv: ["omp", "--restore", session],
  foreground: { name: "omp.exe", argv: ["omp", "--restore", session] },
});

function sessionFiles(t, names) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "husk-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return Object.fromEntries(
    names.map((name) => {
      const file = path.join(dir, `${name}.jsonl`).replaceAll("\\", "/");
      fs.writeFileSync(file, `${JSON.stringify({ type: "session", id: name, cwd: FOLDER })}\n`);
      return [name, file];
    }),
  );
}

// Builds the save the host would write from its live terminals right before a cut.
function captureFromHost(core, chief, workers) {
  const omps = core.terminals.filter((x) => x.state === "live" && x.foreground?.name === "omp.exe");
  const chiefLive = omps.find((x) => x.argv.includes(chief));
  const workerRecord = (session) => {
    const live = omps.find((x) => x.argv.includes(session));
    return {
      terminal_address: live.address,
      parent_address: chiefLive.address,
      parent_session: chief,
      parent_record: {
        agent: "omp",
        agent_session: { source: "herdr:omp", agent: "omp", kind: "path", value: chief },
        argv: ["omp", "--restore", chief],
        cwd: FOLDER,
        labels: chiefLive.labels,
        die_with_parent: false,
        notify: false,
      },
      agent: "omp",
      agent_session: { source: "herdr:omp", agent: "omp", kind: "path", value: session },
      argv: ["omp", "--restore", session],
      cwd: FOLDER,
      labels: live.labels,
      die_with_parent: false,
      notify: false,
      restorable: true,
    };
  };
  return {
    version: 3,
    timestamp: Date.now(),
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
            panes: { 1: { cwd: FOLDER, label: "shell", argv: ["nu.exe"], terminal: USER_SHELL, agent: null, agent_session: null, focused: true } },
          },
        ],
      },
    ],
    workers: workers.map(workerRecord),
  };
}

function hostOptions(core) {
  return {
    force: true,
    hc: core.hc,
    spaces: () => [{ id: "s1", name: "proj", named: true, folder: FOLDER, active: true, tabs: [{ id: "tU", name: "shell", named: true }] }],
    panes: () => [{ pane: "pU", tab: "tU", terminal: USER_SHELL, cwd: FOLDER, focused: true }],
    terminals: () => core.terminals,
    agents: () => [],
    focused: () => null,
    notify: () => {},
    workerWaitMs: 50,
  };
}

const liveOmpFor = (core, session) =>
  core.terminals.filter((x) => x.state === "live" && x.foreground?.name === "omp.exe" && x.argv.includes(session));

test("chain husks: each restart leaves exactly the restored rows, labelled husks are retired, genuine shells are kept", async (t) => {
  const files = sessionFiles(t, ["chief", "worker-a", "worker-b"]);
  const labels = (name) => ({ "bunny.worker": name, "bunny.run": "run-1", "bunny.chief": "bunny-chief-3" });
  const core = nativeCore([
    omp("t-chief-0", null, files.chief, labels("chief")),
    omp("t-wa-0", "t-chief-0", files["worker-a"], labels("agents-relevant")),
    omp("t-wb-0", "t-chief-0", files["worker-b"], labels("agents-relevant-2")),
    shell("t-orphan-0", { "bunny.worker": "orphan", "bunny.run": "run-0" }),
    { address: USER_SHELL, state: "live", keep: false, labels: {}, argv: ["nu.exe"], foreground: { name: "nu.exe", argv: ["nu.exe"] } },
  ]);
  const options = hostOptions(core);
  const armState = { armed: new Set(), failures: new Map() };

  for (let boot = 1; boot <= 3; boot++) {
    await armWorkerKeep({ terminals: core.terminals, panes: options.panes(), agents: [], hc: core.hc, state: armState });
    const saved = captureFromHost(core, files.chief, [files["worker-a"], files["worker-b"]]);
    core.powerCut();
    const result = await applySessionRestore(saved, options);
    assert.equal(result.success, true, `boot ${boot} restores`);

    for (const s of [files.chief, files["worker-a"], files["worker-b"]]) {
      assert.equal(liveOmpFor(core, s).length, 1, `boot ${boot}: one live omp for ${path.basename(s)}`);
    }
    // Restored rows (chief, two workers), the user's shell, and the orphan
    // shell that no save names. No labelled husk of a restored record remains.
    const rows = core.terminals.filter((x) => x.state === "live").map((x) => x.address).sort();
    assert.equal(rows.length, 5, `boot ${boot}: no redundant labelled shell rows (live: ${rows.join(",")})`);
    assert.ok(core.terminals.some((x) => x.address === "t-orphan-0" && x.state === "live"), `boot ${boot}: unnamed shell is kept`);
    assert.equal(core.terminals.find((x) => x.address === USER_SHELL)?.keep, false, `boot ${boot}: the user's shell is untouched`);
  }
});

test("chain husks: a worker that fails to resume leaves its husk untouched", async (t) => {
  const files = sessionFiles(t, ["chief", "worker-a", "worker-b"]);
  const labels = (name) => ({ "bunny.worker": name, "bunny.run": "run-1" });
  const refused = `omp --restore ${files["worker-b"]}`;
  const core = nativeCore(
    [
      omp("t-chief-0", null, files.chief, labels("chief")),
      omp("t-wa-0", "t-chief-0", files["worker-a"], labels("agents-relevant")),
      omp("t-wb-0", "t-chief-0", files["worker-b"], labels("agents-relevant-2")),
    ],
    { refuse: new Set([refused]) },
  );
  const saved = captureFromHost(core, files.chief, [files["worker-a"], files["worker-b"]]);
  core.powerCut();
  await applySessionRestore(saved, hostOptions(core));

  assert.equal(liveOmpFor(core, files["worker-b"]).length, 0, "worker B did not resume");
  const husk = core.terminals.find((x) => x.address === "t-wb-0");
  assert.equal(husk?.state, "live", "the failed worker's husk is not killed");
  assert.equal(husk?.labels["bunny.worker"], "agents-relevant-2", "the husk keeps its labels for the user to see");
});
