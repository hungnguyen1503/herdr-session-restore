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
} from "herdr";

import { captureSession } from "./model.js";
import {
  loadSession,
  saveSession,
  getSessionPath,
  isRestoreNeeded,
  setRestoreMarker,
  getRestoreMarker,
} from "./storage.js";
import { restoreSession } from "./restore.js";

// Working state is saved periodically every 30 seconds
const SNAPSHOT_INTERVAL_MS = 30000;
// Full snapshot files in session-snapshots/ are dumped every 5 ticks (2.5 minutes)
const SNAPSHOT_FILE_TICKS = 5;

export class SessionRestore extends View {
  init(_props, cx) {
    this.status = "Initialized";
    this.lastSavedAt = null;
    this.savedSession = null;
    this.restoredOnStartup = false;
    this.tickCount = 0;
    this.isSaving = false;

    // Guard all process and file side effects during herdr-app check
    if (!checking()) {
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
          const previous = await loadSession();
          if (previous) {
            this.savedSession = previous;
            this.lastSavedAt = previous.timestamp
              ? new Date(previous.timestamp).toLocaleTimeString()
              : "Loaded from disk";
            cx.notify();

            if (!this.restoredOnStartup) {
              this.restoredOnStartup = true;
              if (!(await isRestoreNeeded(previous))) {
                this.status = "Session already restored";
                cx.notify();
              } else {
                this.status = "Restoring previous session...";
                cx.notify();
                await restoreSession(previous);
                if (previous.timestamp) {
                  await setRestoreMarker(previous.timestamp);
                }
                this.status = "Previous session restored";
                cx.notify();
              }
            }
          }
        } catch (err) {
          console.error("session-restore: startup error", err);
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
      const currentTerminals = typeof terminals === "function" ? terminals() : [];
      const currentAgents = typeof agents === "function" ? agents() : [];
      const currentFocus = typeof focused === "function" ? focused() : null;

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
        { homeDir: ompHomeDir },
      );

      const writeSnapshot = isFinalShutdown || (this.tickCount % SNAPSHOT_FILE_TICKS === 0);
      await saveSession(session, writeSnapshot);

      this.savedSession = session;
      this.lastSavedAt = new Date().toLocaleTimeString();
      this.status = isFinalShutdown ? "Saved on shutdown" : "Auto-saved";
    } catch (err) {
      console.error("session-restore: failed to record session", err);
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
        await restoreSession(session, { force: true });
        if (session.timestamp) {
          await setRestoreMarker(session.timestamp, { force: true });
        }
        this.status = "Restored from session.json";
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
                  await restoreSession(session, { force: true });
                  if (session.timestamp) {
                    await setRestoreMarker(session.timestamp, { force: true });
                  }
                  cx.notify();
                }
              })
              .child("Restore Previous Session")
          )
      );
  }
}

export default SessionRestore;
