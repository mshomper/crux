# 0087 How should agents take screenshots of their work?

- Status: decided
- Date: 2026-12-01, decided 2026-12-01
- Lenses: architecture
- Builds on: 0043, 0067, 0073
- Settles: agent screenshots = a hub tool drives the installed Edge headless against local addresses only (never the live hub) and posts the stills as visuals; agents don't write their own browser scripts

## In short

Should the hub give every agent a 'take stills' tool that photographs a page on this PC with Edge and posts the pictures, instead of each agent writing its own screenshot script? I recommend it: it works in every project and branch, and screenshots stop reaching you as permission cards.

For you:

- Agents start their app as usual, then ask the hub for stills at desktop and phone width; the pictures arrive already posted, ready for a question card
- No more permission cards for screenshot runs: the hub takes the pictures itself, so there's no unseen script for the check to doubt
- Only addresses on this PC are accepted, never the live hub on 4747 and never a site on the internet
- Uses the Edge already on your PC; nothing is installed

## Decision

**A: Hub tool: take_stills.** A new agent tool, take_stills(url, shots). Each shot gives a width (desktop or phone), an optional dark or light scheme, and a few simple steps: click a button by its label or selector, type into a box, wait for text. The hub opens a headless Edge with a throwaway profile, takes each shot, closes Edge, and posts the pictures as visuals, returning their ids. Only http://127.0.0.1 or localhost addresses, never port 4747 or 4748; capped at about 8 shots and 60 s per call; logged like other tool calls.

Reason: Matt pressed B by mistake and corrected it to A in chat straight away (2026-12-01).

## Context

Workers take stills for every visible change (Matt's rule: nothing a user sees is ready without his yes on screenshots). Today each one writes a throwaway browser script, often in a temp folder. The permission check can't see an unseen script, so it says 'not sure' (decisions 67 and 73) and the run reaches Matt as a card; on 2026-12-01 a Git panel stills run did exactly that. crux has no committed screenshot tool. A committed per-repo script would cover only the crux hub's pages and only branches cut after it landed. The hub already gives agents post_visual, and Node 22 has a built-in WebSocket that can drive Edge's DevTools protocol without a new package.

## Options

### A: Hub tool: take_stills (chosen) (recommended)

A new agent tool, take_stills(url, shots). Each shot gives a width (desktop or phone), an optional dark or light scheme, and a few simple steps: click a button by its label or selector, type into a box, wait for text. The hub opens a headless Edge with a throwaway profile, takes each shot, closes Edge, and posts the pictures as visuals, returning their ids. Only http://127.0.0.1 or localhost addresses, never port 4747 or 4748; capped at about 8 shots and 60 s per call; logged like other tool calls.
- Pro: Works in every project and every branch, now
- Pro: Screenshot runs no longer reach Matt as cards
- Pro: One reviewed piece of code instead of a new script per worker
- Pro: No new package
- Con: A new hub capability to keep working as Edge updates
- Con: Simple steps only; an unusual page may still need a hand-made script
- Effort: Medium (one implementer, then a reviewer)

### B: Committed stills script in crux

A tool under hub/tools that starts a safe test hub, takes the pictures, stops it and cleans up. The check knows it because it's committed and unchanged from main.
- Pro: Simple; no new agent tool
- Con: Crux hub pages only; other projects need their own
- Con: Branches cut before it lands don't have it
- Effort: Small

### C: Keep as is

Workers keep writing their own scripts inside their worktree, and briefs remind them to start test hubs the proper way.
- Pro: Nothing to build
- Con: Unseen scripts keep reaching Matt as cards
- Effort: None

## Recommendation

A (medium). A: a hub tool that takes stills with Edge, so every project gets screenshots without permission cards.

What would change this: If driving Edge headless proves flaky on this PC, fall back to B for crux and revisit.
