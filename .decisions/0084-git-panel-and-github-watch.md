# 0084 How does the hub show git and GitHub activity, and which events wake the orchestrator?

- Status: decided
- Date: 2026-12-01, decided 2026-12-01
- Lenses: architecture, ui
- Builds on: 0012, 0022, 0033
- Settles: GitHub event intake = polling with git and gh every 90 s, no webhooks or tunnel; critical events (failed checks on main or worker PRs, outside push to main, force push to a worker branch, merge or close outside the hub) wake the orchestrator once, with fixed fields only and no free text from GitHub; everything else goes to the feed; hub side panel = one side panel holding the Board or Git, never both

## In short

Should the hub get a Git panel that shares the side panel with the Board and is fed by polling GitHub, with only the critical events waking the orchestrator? Matt wrote this plan and settled it himself; it's recorded here so later sessions build to it.

For you:

- A Git button sits beside Board; one side panel holds Git or the Board, never both
- The panel shows the main line, pull requests with their checks, a branch graph, worktrees and recent GitHub activity, including your own pushes and merges
- Failed checks, your own push to main, force pushes to a worker's branch, and merges or closes done outside the hub wake the orchestrator; everything else just goes in the feed
- Header buttons become icon-only, with a styled label on hover

## Decision

**A: Git panel fed by polling gh, critical events wake the orchestrator.** Every 90 s (and on Refresh, at most once per 15 s) the hub fetches, reads the worktrees, PRs, the repo's GitHub activity, CI runs and recent merges with git and gh. No webhooks, no tunnel. Events made by the hub's agents are matched to their push or merge; anything else is labelled with the GitHub actor. Critical events wake the orchestrator, at most one message per poll, never repeated after a restart. The message has fixed fields only, with no commit messages or PR text from GitHub. The Board and Git share one side panel.

Reason: Matt's own plan and calls, 2026-12-01.

## Context

Matt's plan of 2026-12-01 (Git panel, GitHub watch, worktree cleanup, settings guard, icon-only header, loop breaker, tool timeline), with a mockup, borrowing ideas from Munder Difflin (MIT). The Board today opens in its own side panel (decision 12). The orchestrator learns about merges and pushes only from workers' summaries. Matt's calls are settled and are not to be asked again.

## Options

### A: Git panel fed by polling gh, critical events wake the orchestrator (chosen) (recommended)

Every 90 s (and on Refresh, at most once per 15 s) the hub fetches, reads the worktrees, PRs, the repo's GitHub activity, CI runs and recent merges with git and gh. No webhooks, no tunnel. Events made by the hub's agents are matched to their push or merge; anything else is labelled with the GitHub actor. Critical events wake the orchestrator, at most one message per poll, never repeated after a restart. The message has fixed fields only, with no commit messages or PR text from GitHub. The Board and Git share one side panel.
- Pro: The orchestrator sees merges, failed checks and outside pushes without being told
- Pro: Nothing is exposed to the internet
- Pro: Matt sees the repo's state without opening GitHub Desktop
- Con: Up to 90 s delay
- Con: One more background job per project
- Effort: Large (several phases, one builder plus a reviewer)

## Recommendation

A (high). A, as Matt specified.

What would change this: If polling GitHub hits rate limits, slow the poll rather than adding webhooks.
