# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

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
