# 0088 Where do the permission check's 'not sure' answers go?

- Status: decided
- Date: 2026-12-01, decided 2026-12-01
- Lenses: architecture
- Builds on: 0021, 0034, 0073
- Settles: permission check doubts = the one-shot check's 'not sure' goes to the project's orchestrator as an answerable request; the human gets it only when the orchestrator escalates or times out; hard stops go straight to the human

## In short

Should the permission check's 'not sure' answers go to the project's orchestrator first, which allows what's contained and part of the task and passes the rest to you? Matt decided yes, so routine doubts stop reaching him as cards.

For you:

- When the check isn't sure, the orchestrator answers first; you get a card only when it escalates, or when it hasn't answered in time
- Hard stops still come straight to you, as before
- Every orchestrator answer is still logged in its thread for you to audit

## Decision

**A: Orchestrator first, Matt after it escalates or times out.** A check 'escalate' becomes an answerable '[Permission request <id>]' to the project's orchestrator, with the check's reason. The orchestrator allows, denies or escalates under R005; if it hasn't answered within the usual timeout, the card goes to Matt. Hard stops and requests where the orchestrator is itself held by a card (R013) still go straight to Matt.

Reason: Matt, 2026-12-01.

## Context

Under decision 73 the one-shot check answers allow, deny or escalate, and 'escalate' goes straight to Matt as a card. On 2026-12-01 a worker's screenshot run reached Matt because of an unseen script and an unrecorded test-hub port, both things the orchestrator could have judged from the task. R005 already says unclear requests go to the orchestrator, with Matt after 2 minutes. Matt (2026-12-01): 'permission check's unsure answers can come to you, then you can send to me if it needs elevated.'

## Options

### A: Orchestrator first, Matt after it escalates or times out (chosen) (recommended)

A check 'escalate' becomes an answerable '[Permission request <id>]' to the project's orchestrator, with the check's reason. The orchestrator allows, denies or escalates under R005; if it hasn't answered within the usual timeout, the card goes to Matt. Hard stops and requests where the orchestrator is itself held by a card (R013) still go straight to Matt.
- Pro: Fewer cards for Matt
- Pro: The orchestrator knows each worker's task and can judge it
- Con: Costs orchestrator tokens on each 'not sure' (about $0.08 each, M061)
- Effort: Small

## Recommendation

A (high). A.

What would change this: If the orchestrator's answers start costing too much, tighten the check's rules rather than send doubts back to Matt.
