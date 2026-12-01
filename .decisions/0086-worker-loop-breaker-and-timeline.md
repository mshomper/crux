# 0086 How does the hub catch a worker stuck in a loop, and show what it has been doing?

- Status: decided
- Date: 2026-12-01, decided 2026-12-01
- Lenses: architecture
- Builds on: 0065, 0084
- Settles: worker loop breaker = ordinary workers only; trips on repeats (5 in 10 min), failures (5 in a row), no file change (20 min) or spend rate (3x median for 10 min); steps note to worker, note to orchestrator, pause with a card; never retires, hands off or kills; waiting on the human never counts

## In short

Should the hub watch ordinary workers for loops (the same call repeated, failures in a row, no file changes, or spending too fast) and step in gently, plus show each worker's tool calls as a timeline? Matt settled this in his plan, with the thresholds as written.

For you:

- A stuck worker gets a note first, then the orchestrator is told, then it is paused with a card offering Resume, Hand off or Retire
- It never retires, hands off or kills a worker on its own; waiting on you never counts as stuck
- Click a worker's activity line to see its calls as bars: how long each took, and whether it passed or failed

## Decision

**A: Three-step breaker for workers, plus a tool timeline.** Trips: the same call 5 times in 10 minutes, 5 failed calls in a row, no file change in the worker's worktree for 20 minutes while working, or spending at 3x the project's median worker rate for 10 minutes (defaults in hub.json). Steps, one at a time: a note to the worker, a note to the orchestrator 5 minutes later, then a pause with a Needs you card. It steps down after 10 healthy minutes. The tool record holds the last 200 calls per agent in memory, hashed and never with their contents.

Reason: Matt's own plan and calls, 2026-12-01.

## Context

Matt's plan of 2026-12-01, phases F to H, borrowing from Munder Difflin's breaker and tool waterfall (MIT). Expeditions already have their own watchdog; ordinary workers have none.

## Options

### A: Three-step breaker for workers, plus a tool timeline (chosen) (recommended)

Trips: the same call 5 times in 10 minutes, 5 failed calls in a row, no file change in the worker's worktree for 20 minutes while working, or spending at 3x the project's median worker rate for 10 minutes (defaults in hub.json). Steps, one at a time: a note to the worker, a note to the orchestrator 5 minutes later, then a pause with a Needs you card. It steps down after 10 healthy minutes. The tool record holds the last 200 calls per agent in memory, hashed and never with their contents.
- Pro: Catches runaway spend early
- Pro: Gentle: never acts beyond a pause
- Con: A new card type can reach Matt
- Effort: Medium

## Recommendation

A (high). A, as Matt specified.

What would change this: If the breaker pauses healthy work, loosen the defaults in hub.json.
