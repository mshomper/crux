# 0085 Should merged branches be deleted?

- Status: decided
- Date: 2026-12-01, decided 2026-12-01
- Lenses: architecture
- Builds on: 0022, 0034, 0045, 0084
- Settles: branch deletion = merged branches are deleted (locally and by GitHub's auto-delete after merge); agents never delete an unmerged branch, only the human does after seeing what is lost; force push and history rewrites stay forbidden

## In short

Should merged branches be deleted, on the PC and on GitHub, while unmerged ones stay protected? Matt decided yes: it's what most git users do, and nothing is lost because the work lives on in main.

For you:

- Merged branches go away by themselves: GitHub deletes them after a merge (switched on for crux), and the hub deletes a retired worker's local branch once its work is merged
- Agents never delete a branch that isn't merged; only you do, from the Git panel, after it shows what would be lost
- Force-pushes and history rewrites stay forbidden
- Hard to undo: GitHub can restore a deleted branch from its merged pull request

## Decision

**A: Delete merged branches, protect unmerged ones.** Merged branches are deleted locally (git branch -d, which refuses unmerged work, or after the PR shows merged) and on GitHub (auto-delete after merge). Agents never delete an unmerged branch; Matt does, from the Git panel, after it names what is lost. Force-push and history rewrites are unchanged.

Reason: Matt, 2026-12-01: change the standing rule for all projects.

## Context

Until now Matt's rule was never to delete branches, and the hub's fixed stops (decisions 22, 34 and 45) send every branch deletion to him. His Git panel plan (decision 84) removes a retired worker's local branch once it is merged. Matt asked (2026-12-01) whether power users keep merged branches; they generally don't. On 2026-12-01 the orchestrator switched on GitHub's 'delete head branches after merge' setting for crux at Matt's request. This amends the fixed stop 'branch deletion' in decisions 22, 34 and 45: deleting a merged branch is allowed; deleting an unmerged branch stays a stop.

## Options

### A: Delete merged branches, protect unmerged ones (chosen) (recommended)

Merged branches are deleted locally (git branch -d, which refuses unmerged work, or after the PR shows merged) and on GitHub (auto-delete after merge). Agents never delete an unmerged branch; Matt does, from the Git panel, after it names what is lost. Force-push and history rewrites are unchanged.
- Pro: Branch lists stay short
- Pro: Nothing merged is lost; GitHub keeps a Restore button
- Con: The hub's branch-deletion stop must tell merged from unmerged
- Effort: Small, built inside decision 84's worktree cleanup

## Recommendation

A (high). A.
