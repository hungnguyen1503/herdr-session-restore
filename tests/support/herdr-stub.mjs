// Stand-in for the host's "herdr" module so storage.js can load under node.
// Behaviour is steered per test through globalThis.__herdrStub:
//   { home, files: Map<path, text>, hang: Set<"readTextFile"|"readTextFileSnapshots"|"exec">, stdout?: string }
const state = () => globalThis.__herdrStub;
const never = () => new Promise(() => {});

export const appHome = () => state().home;
export const home = () => state().home;
export const checking = () => false;
export const window = () => ({ platform: "linux" });
export const shared = () => null;
export const setShared = () => null;
export const spaces = () => [];
export const panes = () => [];
export const terminals = () => [];
export const agents = () => [];
// "readTextFileSnapshots" hangs only reads inside session-snapshots/; `stdout`
// is what exec (the directory listing) returns.
export const readTextFile = (file) =>
  state().hang.has("readTextFile") || (state().hang.has("readTextFileSnapshots") && file.includes("/session-snapshots/"))
    ? never()
    : Promise.resolve(state().files.get(file) ?? null);
export const writeTextFile = () => Promise.resolve(null);
export const exec = () => (state().hang.has("exec") ? never() : Promise.resolve({ code: 0, stdout: state().stdout ?? "", stderr: "" }));
