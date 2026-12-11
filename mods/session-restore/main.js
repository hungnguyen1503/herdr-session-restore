// Main View and lifecycle controller for Session Restore mod.

import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import {
  checking,
  home,
  spaces,
  panes,
  terminals,
  agents,
  focused,
  nextCommand,
  notify,
  theme,
  props,
  closeOverlay,
  hc,
} from "herdr";

import {
  armWorkerKeep,
  captureSession,
  decideSessionSave,
  enrichTerminals,
  loadSessionWithRetry,
  setTimerHost,
  withTimeout,
} from "./model.js";
import {
  loadSession,
  saveSession,
  getSessionPath,
  isRestoreNeeded,
  setRestoreMarker,
  getRestoreMarker,
  recordRestoreState,
} from "./storage.js";
import { restoreSession } from "./restore.js";

// Working state is saved periodically every 30 seconds
const SNAPSHOT_INTERVAL_MS = 30000;
// Full snapshot files in session-snapshots/ are dumped every 5 ticks (2.5 minutes)
const SNAPSHOT_FILE_TICKS = 5;
// Captures are held against the last good save for this long after a restore settles.
const RESTORE_GRACE_MS = 120000;
// Every host call inside loadSession has its own shorter bound; this outer
// deadline only backstops them, so the step that stalled is the one reported.
const STARTUP_LOAD_TIMEOUT_MS = 60000;
const STARTUP_LOAD_RETRY_MS = 30000;

// Bounds one pass of arming core keep on workers so it cannot stall a save.
const WORKER_KEEP_TIMEOUT_MS = 15000;

export class SessionRestore extends View {
  init(_props, cx) {
    this.status = "Initialized";
    this.lastSavedAt = null;
    this.savedSession = null;
    this.restoredOnStartup = false;
    this.tickCount = 0;
    this.isSaving = false;
    // Startup restore holds saves from init until it settles (see the startup spawn).
    this.restoring = true;
    this.graceUntil = 0;
    // Background OMP workers already switched to core keep (see recordSessionState).
    this.workerKeep = { armed: new Set(), failures: new Map() };
    this.terminalDetails = new Map();
    // Addresses of terminals this run has seen live: one that later vanishes
    // while the host keeps running was closed, not lost to a reboot.
    this.seenLiveTerminals = new Set();
    // Diagnostic record mirrored to the shared key session-restore:state so
    // the last startup decision is readable from outside the app.
    this.diag = {
      stage: "init",
      loadedAt: null,
      loadAttempts: 0,
      previousTimestamp: null,
      gate: null,
      restored: null,
      marker: null,
      liveSpaces: null,
      savedWorkspaces: null,
      lastError: null,
      loadStep: null,
    };

    // Guard all process and file side effects during herdr-app check
    if (!checking()) {
      // The shell has no setTimeout: every delay and deadline runs on cx.timer.
      setTimerHost(cx.timer);
      const flushState = () => {
        this.recordSessionState(true).catch(() => {});
      };

      // Flush state on visibility loss, page hide, or window unload
      if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
        document.addEventListener("visibilitychange", () => {
          if (document.visibilityState === "hidden") {
            flushState();
          }
        });
      }

      if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
        window.addEventListener("pagehide", flushState);
        window.addEventListener("beforeunload", flushState);
      }

      // Load previous session and restore on app start
      cx.spawn(async (cx) => {
        try {
          this.diag.stage = "loading";
          const previous = await loadSessionWithRetry(() => loadSession({ onStep: (step) => this.noteLoadStep(step) }), {
            timeoutMs: STARTUP_LOAD_TIMEOUT_MS,
            retryMs: STARTUP_LOAD_RETRY_MS,
            onFailure: (attempt, error) => {
              this.diag.loadAttempts = attempt;
              this.diag.lastError = String(error?.message || error);
              this.flushDiagnostics();
            },
          });
          this.diag.loadedAt = Date.now();
          this.diag.previousTimestamp =
            previous && typeof previous.timestamp === "number" ? previous.timestamp : null;
          this.diag.savedWorkspaces =
            previous && Array.isArray(previous.workspaces) ? previous.workspaces.length : 0;

          if (previous) {
            this.savedSession = previous;
            this.lastSavedAt = previous.timestamp
              ? new Date(previous.timestamp).toLocaleTimeString()
              : "Loaded from disk";
            cx.notify();

            if (!this.restoredOnStartup) {
              this.restoredOnStartup = true;

              let outcome = null;
              let failure = null;
              if (await isRestoreNeeded(previous)) {
                this.diag.gate = "needed";
                this.status = "Restoring previous session...";
                this.diag.stage = "restoring";
                cx.notify();
                try {
                  // Not raced against a timeout: restore creates terminals and
                  // writes the marker, and a deadline cannot cancel it. Saves
                  // must stay held until it really settles.
                  outcome = await restoreSession(previous);
                } catch (err) {
                  failure = err;
                }
                this.status = failure
                  ? "Restore failed"
                  : outcome && outcome.success
                    ? "Previous session restored"
                    : "Restore reported failure";
                cx.notify();
              } else {
                // Already applied earlier or every workspace still live: this
                // session counts as applied, so the marker must be recorded.
                this.diag.gate = "skipped";
                outcome = { success: true, spacesRestored: 0, tabsRestored: 0, skipped: true };
                this.status = "Session already restored";
                cx.notify();
              }

              // Record the marker whenever the saved session is considered
              // applied (restored OR skipped). On restore failure the marker
              // stays absent so the next startup retries. One failing step
              // must never abort the rest of the bookkeeping.
              let marker = null;
              if (!failure && outcome?.success && previous.timestamp) {
                try {
                  marker = await setRestoreMarker(previous.timestamp, {
                    appliedWorkspaces: Array.isArray(previous.workspaces)
                      ? previous.workspaces.length
                      : 0,
                  });
                } catch (err) {
                  console.warn("session-restore: failed to record startup restore marker", err);
                }
              }
              this.recordRestoreOutcome(outcome, marker, failure);
            }
          } else {
            this.diag.gate = "no-session";
          }
        } catch (err) {
          this.diag.lastError = String(err?.message || err);
          console.error("session-restore: startup error", err);
        } finally {
          this.restoring = false;
          this.graceUntil = Date.now() + RESTORE_GRACE_MS;
          this.diag.stage = "settled";
          this.diag.liveSpaces = this.liveSpaceCount();
          this.flushDiagnostics();
        }
      });

      // Periodic working state snapshotting
      cx.timer.every(SNAPSHOT_INTERVAL_MS, async () => {
        await this.recordSessionState(false);
        cx.notify();
      });

      // Palette, key command, and quit handling
      cx.spawn(async (cx) => {
        for (;;) {
          const cmd = await nextCommand();
          if (
            cmd === "app.quit" ||
            cmd === "app-quit" ||
            cmd === "window.close" ||
            cmd === "quit" ||
            cmd === "exit"
          ) {
            await this.recordSessionState(true);
          }
          await this.handleCommand(cmd, cx);
        }
      });
    }
  }

  /**
   * Runs a restore with saves held for its duration and the grace window after it.
   *
   * @param {object} session
   * @param {object} options
   * @returns {Promise<{ success: boolean; spacesRestored: number; tabsRestored: number; skipped?: boolean }>}
   */
  async runRestore(session, options) {
    this.restoring = true;
    try {
      return await restoreSession(session, options);
    } finally {
      this.restoring = false;
      this.graceUntil = Date.now() + RESTORE_GRACE_MS;
    }
  }

  /**
   * App shutdown lifecycle hook invoked by the host.
   * Records final working state synchronously before process teardown.
   */
  async close(_cx) {
    if (checking()) return;
    try {
      await this.recordSessionState(true);
    } catch (err) {
      console.warn("session-restore: shutdown save failed", err);
    }
  }

  /**
   * Number of live spaces, or null when the host is unavailable.
   */
  liveSpaceCount() {
    try {
      if (typeof spaces === "function") {
        const list = spaces();
        return Array.isArray(list) ? list.length : null;
      }
    } catch {}
    return null;
  }

  /**
   * Records the host call the startup load is in, so a stalled boot names it.
   *
   * @param {string} step
   */
  noteLoadStep(step) {
    this.diag.loadStep = String(step);
    this.flushDiagnostics();
  }

  /**
   * Mirror the current diagnostic record into the shared store. Best effort:
   * recordRestoreState dedupes unchanged JSON and nothing here may throw.
   */
  flushDiagnostics() {
    try {
      Promise.resolve(recordRestoreState(this.diag)).catch(() => {});
    } catch {}
  }

  /**
   * Fold one restore outcome into the diagnostic record and persist it.
   *
   * @param {{ success: boolean, spacesRestored: number, tabsRestored: number, skipped?: boolean }|null} outcome
   * @param {object|null} marker
   * @param {any} error
   */
  recordRestoreOutcome(outcome, marker, error) {
    try {
      if (outcome) {
        this.diag.restored = {
          success: Boolean(outcome.success),
          spacesRestored: typeof outcome.spacesRestored === "number" ? outcome.spacesRestored : 0,
          tabsRestored: typeof outcome.tabsRestored === "number" ? outcome.tabsRestored : 0,
          skipped: Boolean(outcome.skipped),
        };
        for (const key of ["spacesMatched", "workersRestored", "workersExpected", "workersOrphaned", "workersSkipped", "chiefsRestored"]) {
          if (typeof outcome[key] === "number") this.diag.restored[key] = outcome[key];
        }
      }
      if (marker && typeof marker.appliedTimestamp === "number") {
        this.diag.marker = { appliedTimestamp: marker.appliedTimestamp };
      }
      if (error) {
        this.diag.lastError = String(error?.message || error);
      }
    } catch {}
    this.flushDiagnostics();
  }

  /**
   * Captures the live spaces, tabs, and terminal panes and writes to disk.
   *
   * @param {boolean} isFinalShutdown
   */
  async recordSessionState(isFinalShutdown = false) {
    if (this.isSaving) return;
    this.isSaving = true;

    try {
      this.tickCount++;
      const currentSpaces = typeof spaces === "function" ? spaces() : [];
      if (!currentSpaces || currentSpaces.length === 0) {
        this.isSaving = false;
        return;
      }

      const currentPanes = typeof panes === "function" ? panes() : [];
      let currentTerminals = typeof terminals === "function" ? terminals() : [];
      const currentAgents = typeof agents === "function" ? agents() : [];
      const currentFocus = typeof focused === "function" ? focused() : null;

      // Core recovers only terminals it keeps; background workers are not, so
      // arm them while they run. A shutdown capture must not wait on core.
      if (!isFinalShutdown && typeof hc === "function") {
        try {
          await withTimeout(
            armWorkerKeep({
              terminals: currentTerminals,
              panes: currentPanes,
              agents: currentAgents,
              hc,
              state: this.workerKeep,
            }),
            WORKER_KEEP_TIMEOUT_MS,
            "armWorkerKeep",
          );
        } catch (err) {
          console.warn("session-restore: arming worker keep stalled", err);
        }
      }

      // The brief terminal listing may omit argv, labels and start time.
      try {
        currentTerminals = await withTimeout(
          enrichTerminals(currentTerminals, {
            hc: !isFinalShutdown && typeof hc === "function" ? hc : null,
            cache: this.terminalDetails,
          }),
          WORKER_KEEP_TIMEOUT_MS,
          "enrichTerminals",
        );
      } catch (err) {
        console.warn("session-restore: terminal detail lookup stalled", err);
      }
      let ompHomeDir = "";
      try {
        if (typeof home === "function") ompHomeDir = home();
      } catch {}

      const session = await captureSession(
        currentSpaces,
        currentPanes,
        currentTerminals,
        currentFocus,
        currentAgents,
        {
          homeDir: ompHomeDir,
          previousSession: this.savedSession,
          carryAgents: isFinalShutdown,
          seenLive: this.seenLiveTerminals,
        },
      );

      const decision = decideSessionSave({
        capture: session,
        lastGood: this.savedSession,
        restoring: this.restoring,
        graceUntil: this.graceUntil,
        now: Date.now(),
        agentLossSince: this.agentLossSince,
      });
      if (!decision.save) {
        // A capture that kept the panes but lost an agent is held for a
        // bounded time; remember when the loss started so the hold ends. A
        // pane drop inside the grace window is NOT agent loss and must not
        // start that clock, or a later real loss would expire instantly.
        if (decision.agentLost && typeof this.agentLossSince !== "number") {
          this.agentLossSince = Date.now();
        }
        this.status = `Save held: ${decision.reason}`;
        this.diag.heldSave = decision.reason;
        this.flushDiagnostics();
        return;
      }
      this.agentLossSince = null;
      const writeSnapshot = isFinalShutdown || (this.tickCount % SNAPSHOT_FILE_TICKS === 0);
      await saveSession(session, writeSnapshot);

      this.savedSession = session;
      this.lastSavedAt = new Date().toLocaleTimeString();
      this.status = isFinalShutdown ? "Saved on shutdown" : "Auto-saved";
      this.diag.liveSpaces = currentSpaces.length;
      this.diag.heldSave = null;
      this.diag.savedWorkspaces = Array.isArray(session.workspaces) ? session.workspaces.length : 0;
      this.flushDiagnostics();
    } catch (err) {
      this.diag.lastError = String(err?.message || err);
      console.error("session-restore: failed to record session", err);
      this.flushDiagnostics();
    } finally {
      this.isSaving = false;
    }
  }

  async handleCommand(command, cx) {
    if (!command) return;

    if (command === "restore" || command === "session-restore.restore") {
      this.status = "Restoring requested...";
      cx.notify();
      const session = await loadSession();
      if (session) {
        let outcome = null;
        let failure = null;
        try {
          outcome = await this.runRestore(session, { force: true });
        } catch (err) {
          failure = err;
        }
        let marker = null;
        if (!failure && outcome?.success && session.timestamp) {
          try {
            marker = await setRestoreMarker(session.timestamp, {
              force: true,
              appliedWorkspaces: Array.isArray(session.workspaces) ? session.workspaces.length : 0,
            });
          } catch {}
        }
        this.recordRestoreOutcome(outcome, marker, failure);
        this.status = failure || !outcome?.success ? "Manual restore failed" : "Restored from session.json";
      } else {
        notify({
          title: "Session Restore",
          body: "No saved session found to restore.",
          level: "warning",
        });
      }
      cx.notify();
    } else if (command === "save" || command === "session-restore.save") {
      await this.recordSessionState(true);
      notify({
        title: "Session Restore",
        body: "Working state saved to session.json",
        level: "info",
      });
      cx.notify();
    }
  }

  render(cx) {
    const t = theme();
    const config = props() ?? {};
    const overlayId = config.overlay;

    const workspacesCount = this.savedSession?.workspaces?.length || (typeof spaces === "function" ? spaces()?.length : 0) || 0;
    const totalPanes = (typeof panes === "function" ? panes()?.length : 0) || 0;

    return v_flex()
      .w_full()
      .h_full()
      .p(16)
      .gap(12)
      .bg(t.canvas ?? "#18181b")
      .text_color(t.foreground ?? "#f4f4f5")
      .child(
        h_flex()
          .justify_between()
          .items_center()
          .child(
            div()
              .font_bold()
              .text_size(16)
              .child("Session Restore")
          )
          .child(
            overlayId
              ? div()
                  .px(8)
                  .py(4)
                  .rounded(4)
                  .bg(t.surface ?? "#27272a")
                  .cursor_pointer()
                  .on_click(() => closeOverlay(overlayId))
                  .child("✕ Close")
              : div()
          )
      )
      .child(
        v_flex()
          .p(12)
          .rounded(6)
          .bg(t.surface ?? "#27272a")
          .border(1)
          .border_color(t.border ?? "#3f3f46")
          .gap(6)
          .child(
            div()
              .font_semibold()
              .child(`Status: ${this.status}`)
          )
          .child(
            div()
              .text_color(t.muted ?? "#a1a1aa")
              .child(`Active Workspaces: ${workspacesCount} | Active Panes: ${totalPanes}`)
          )
          .child(
            div()
              .text_color(t.muted ?? "#a1a1aa")
              .child(`Last Saved: ${this.lastSavedAt || "Never"}`)
          )
          .child(
            div()
              .text_color(t.muted ?? "#a1a1aa")
              .child(`Target File: ${getSessionPath()}`)
          )
      )
      .child(
        h_flex()
          .gap(10)
          .child(
            div()
              .px(12)
              .py(6)
              .rounded(4)
              .bg(t.solid ?? "#3b82f6")
              .text_color(t.solid_foreground ?? "#ffffff")
              .cursor_pointer()
              .on_click(async () => {
                await this.recordSessionState(true);
                cx.notify();
              })
              .child("Save Current State")
          )
          .child(
            div()
              .px(12)
              .py(6)
              .rounded(4)
              .bg(t.raised ?? "#3f3f46")
              .cursor_pointer()
              .on_click(async () => {
                const session = await loadSession();
                if (session) {
                  let outcome = null;
                  let failure = null;
                  try {
                    outcome = await this.runRestore(session, { force: true });
                  } catch (err) {
                    failure = err;
                  }
                  let marker = null;
                  if (!failure && session.timestamp) {
                    try {
                      marker = await setRestoreMarker(session.timestamp, {
                        force: true,
                        appliedWorkspaces: Array.isArray(session.workspaces)
                          ? session.workspaces.length
                          : 0,
                      });
                    } catch {}
                  }
                  this.recordRestoreOutcome(outcome, marker, failure);
                  cx.notify();
                }
              })
              .child("Restore Previous Session")
          )
      );
  }
}

export default SessionRestore;
