# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Fixed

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
