# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

- Restore brought back far more workers than were running at shutdown (23
  workers and six stale chiefs from days-old sessions after a reboot). A worker
  closed while the app ran vanished from the host and was held for relaunch
  like one lost to a reboot, then relaunched at every start. The mod now
  remembers which terminals it saw live in this run: one that disappears while
  the host keeps listing others was closed and its record is dropped. Only
  records missing at a run's first capture (a reboot) or at a shutdown capture
  are held. A record is also dropped when its terminal switched to another
  session (agy conversations produced five records for one address), when its
  session runs in a pane, or when it was held past retention; records still
  held for one address collapse to the latest. A snapshot no longer merges
  workers into a save that carries its own worker list, restore launches one
  worker per terminal and session even if an older file holds duplicates, and
  snapshot files are pruned to the newest 200 per folder (3,500 files made the
  startup scan take 10 s).

- Workers whose chief was no longer running (closed tab) were only counted as
  orphaned. Restore now relaunches the saved chief session first (its saved
  launch record, else `omp --restore <transcript>` in the transcript's cwd, or
  `agy --conversation`), once, then the workers parents-first under it. Only a
  chief whose transcript is gone leaves its workers orphaned; a failed chief
  launch stays unfinished, so the restore marker is not written and the next
  start retries. Workers skipped on purpose (ambiguous or already-live sessions) are
  now reported as `workersSkipped` instead of vanishing from the tally.

- Workers did not come back after a reboot while the restore reported success.
  Saved worker records the last save could not re-verify were marked
  `restorable:false`, and restore skipped them for good. They are now relaunched
  (the flag only means "unverified"), record a `held_since` time and are forgotten
  after seven days. A live worker keeps its verified record when its transcript
  can no longer be matched, as long as it is the same terminal incarnation.
  Workers are relaunched parents first, so a chained worker hangs under its
  relaunched parent; a worker whose chief session is not running is counted under
  `workersOrphaned` instead of failing the restore. Antigravity children and
  remote (`machine/tNN`) children with a resume handle in their own command line
  are now captured and relaunched (`--conversation <id>`, `--on <machine>`).
- Antigravity (`agy`) panes now resume their own conversation after a restart.
  Their conversation id is read from agy's prompt history (newest conversation
  in the pane's folder that no other pane holds) or from a `--conversation`/`--resume`
  flag, and restore launches `agy --conversation <id>` instead of a fresh `agy`.
- Startup load calls (primary read, snapshot listing and reads) each have their
  own deadline, and `session-restore:state` gains `loadStep`, which names the call
  in flight. A stalled snapshot scan degrades to the primary session. A stalled
  primary `session.json` read now falls back to the localStorage mirror (written
  before the file on every save) so the restore still runs; with no mirror it is
  retried while saves stay held, so the last good session is never overwritten.
- A restore after the app restarted over a surviving core relaunched nothing for
  the saved chief: the chief the user had started by hand held its first tab, and
  tab matching took any live agent tab in the same folder for it. Agent tabs that
  both name a session now match only when the sessions are the same. Parents
  started through `pwsh -Command "& 'omp' '--restore' …"` are now recognised by
  that argument, so the workers under them are relaunched instead of the restore
  reporting failure on every boot. `session-restore:state` gains `spacesMatched`,
  `workersRestored` and `workersExpected` under `restored`.
- The startup snapshot scan shares one time budget, lists only the primary
  snapshot folder unless it is empty, and stops at the first stalled read. The listing returns only the newest
  candidates instead of streaming every path of a 3,000-file folder through the
  host. The repeat-boot gate counts the same restorable workers as the restore.
  A failed load step reports the call it was waiting on.
- Restoring into spaces that came back as bare shells relaunched only the first
  dead agent tab: the repeat-boot guard counted the tabs the restore itself had
  just created. It now counts the tabs present before the restore started.
- Startup restore, the load retry and every worker wait used `setTimeout`, which
  the herdr shell does not provide: the load threw on every boot, no session was
  loaded, nothing was restored, and worker keep never armed. All delays and
  deadlines now run on the host timer (`cx.timer`).
- A teardown that drops panes while core still reports their terminals live no
  longer shrinks the saved session; those tabs are carried forward until the
  terminal itself ends.
- Background OMP workers and parentless main agents labelled `bunny.role=chief`
  are captured with their own session (found from the transcript written when
  they started), original flags and labels. Restore relaunches them with `hc run
  --keep`, their parent and `bunny.*` labels, and relabels restored panes so
  Bunny ledgers can resolve them (`session-restore.from` records the old address).
- Background OMP workers (and workers chained under workers) now survive a power
  cycle: the mod arms core `hc keep` on them while they run, so core recovers
  them in place under their recovered chief. Previously only pane terminals were
  kept, and every worker ended at reboot.
- A startup session load that never settles is retried every 30 s instead of
  holding every save for the whole run (the load is read-only, so a stalled
  attempt is safe to abandon; restore is never raced against a timeout). The
  shared `session-restore:state` gains `stage` and `loadAttempts`, and a stale
  `heldSave` clears once a save succeeds.
- A power cycle keeps every space, tab, and pane while killing the agents inside
  them. Restore now relaunches a saved agent tab whose only live match is a bare
  shell tab, instead of counting the name match as already restored.
- The restore marker no longer skips a session whose live host has lost every
  agent; the check reads the live pane view as well as the space count.
- Saves no longer erase a survived pane's agent record: a capture that kept the
  panes but lost an agent session is held for a bounded window so the resume
  path survives a crash or suspend.

## [1.0.0] - 2026-11-30

### Added

- Initial public release under the MIT licence.

### Changed

- Repository restructured to the herdr-scope house layout: mod payload moved to
  `mods/session-restore/`, tests consolidated under `tests/`, root docs, changelog
  and CI workflow added.

[Unreleased]: https://github.com/hungnguyen1503/herdr-session-restore/compare/v1.0.0...HEAD
[1.0.0]: https://github.com/hungnguyen1503/herdr-session-restore/releases/tag/v1.0.0
