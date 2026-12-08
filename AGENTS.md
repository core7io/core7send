# Working in core7send

Read `README.md`, `docs/SELF_HOSTING.md`, `docs/ARCHITECTURE.md`, and `docs/API.md` before changing this repository.

## Stage: validate

Core7 Send is in active validation with internal Core7 callers (`core7web`'s email module and
`core7mail`). Keep working for them: `POST /v1/messages` with its bearer tokens and scopes,
`Idempotency-Key` and `not_after`, the responses documented in `docs/API.md`, delivery status,
the `c7send domain add --json` plan output, the MCP tools, and suppressions and withdrawals. A
change to any of those updates callers in the same change or preserves the existing form until they
move. Everything else may change freely. Live-provider runs are checkpoints, never routine tests.
A change to the send path proves before it reaches real recipients that it cannot send wrongly, or
that queued mail can be cancelled.

## Engineering boundaries

- Tenant identity and permissions come from verified credentials, never trusted request fields.
  Test cross-tenant access and domain authorization explicitly.
- Persist message acceptance and its outbox atomically before sending.
- Provider timeouts can mean the email was sent. Preserve uncertain outcomes; never silently retry
  them or route around a provider suspension.
- Subscription withdrawals and suppressions survive provider changes.
- Keep this service independent of WordPress and of any single Core7 application.
- Keep credentials, recipient data, and message contents out of source, logs, model context, and
  test evidence. Use synthetic data and redacted fixtures.
- Tests and local dev default to `DELIVERY_MODE=capture`. Deployments, live sends, and DNS changes
  must stay within the explicitly authorized task and environment.
- Preserve Apache-2.0 licensing and attribution (`LICENSE`, `NOTICE`).
- Report evidence accurately. Do not claim runtime verification from static review.

## Working here

- Keep implementation work on a branch and use a pull request.
- Fast gate: `pnpm verify`. End-to-end local runtime check: `pnpm proof:local`.
- Keep worktrees inside `.worktrees/` or `.claude/worktrees/` (both gitignored), and never run
  Git in a parent multi-repo directory.
- `t3.json` defines install, dev, verify, and local-proof scripts (`runOnWorktreeCreate: true`,
  `async: false`).

<!-- agent-guidance:start -->
## Shared agent guidance

Deliver the requested outcome with code that is easy to read and change. The
task and the project's own instructions come first; these are defaults.

- Read the owning code and its callers before changing it. Give each behavior
  and each kind of state one clear owner. Keep related logic together,
  interfaces small, names concrete, and persistence and external calls visible.
- Take the smallest complete change: leave out what the task doesn't need, then
  reuse existing code, the platform and installed dependencies before writing
  new code. Avoid generic helper buckets, pass-through layers and speculative
  extension points. A focused refactor is often the simplest complete change.
- When you replace something, update its callers and delete the old path in the
  same change. Keep compatibility only for consumers the project's stage
  statement names; without one, ask before breaking something people use.
- Treat confusing ownership, duplicated policy and leftover old paths as defects
  when they'd make the next likely change harder, even if tests pass. Name the
  consequence and the fix; a different taste is not a defect.
- Make routine reversible decisions and keep going. Ask before changing product
  direction, authority or a support promise. Protect other people's work,
  secrets and real content.
- Work on a branch, never main; push every commit so a broken machine loses
  nothing. Finish at a ready pull request. Merge once checks pass if the owner
  asked for a merge or approved your plan ("let's build it"), unless they said
  they'd review or choose when. Remove a worktree once its branch is merged or
  dropped; builds reach tens of gigabytes.
- Whoever starts a check, review or watch owns its result until it is received
  or handed on.

### Verify in proportion

Check what the change could break, with the cheapest check that would catch it.
Stage sets what must keep working; the diff sets the proof. A changed shared
runtime path, process interaction or stored format gets one direct run of that
path before merging, by the project's command where one exists.

- Code changes: pick the tests your diff reaches before running any, rerun only
  failures, then run the fast gate (lint, types and unit tests by default) once.
  Look at user-visible results. Keep main green on that gate. Add a test for a
  meaningful failure, not one that restates the implementation.
- Slow suites, other platforms, live runtimes and the review seat belong at
  checkpoints: a release, a build others will use, the end of a batch, a spike
  whose experiment is the test, and any the project declares. Run those its
  changes bear on. Don't wait on the review seat; fold in its findings. A build
  for whoever directs the work, which they can undo, is tested by their use. Keep
  CI within budget. When a checkpoint fails, fix the change that broke it, and
  move a check that would have caught it sooner into the fast gate.
- Breaks you can't take back: either make the effect reversible and check that
  the undo works, or prove before it takes effect that it won't break. Take the
  cheaper one, never both, and say which and why.
- A failure the change can't cause doesn't hold it up: confirm it's unrelated,
  report it and carry on.

When you predict a cheaper way to the same confidence, take it and say so.

### Examples

- A button label: check the rendered wording. No plan document, no extra reviewer.
- A session-routing rewrite while iterating: the fast gate plus one real
  session through the new route. No full end-to-end suite.
- A data format no supported consumer relies on: change it, update readers and
  writers, rebuild fixtures and test data. No compatibility layer.

Report what changed, what you checked and what's unproved, linking files by
absolute path. Don't create plans, contracts or decision records for routine
work; leave a short note only when another session needs it.

This project's CI budget is US$7 a month (wayof7's default).

### Read when relevant

- `.agent-guidance/guidance/code-design.md`: Where code belongs, small interfaces, visible effects, replacing old paths and truthful contracts.
- `.agent-guidance/guidance/proportional-verification.md` (trial): Where expensive checks go, protecting against breaks you can't take back, the review seat, and proof by stage.
- `.agent-guidance/preferences/models.md`: Preferred models for kinds of work.
- `.agent-guidance/preferences/review-seat.md` (trial): Who fills the independent review seat, a council of five models.
- `.agent-guidance/preferences/t3code.md` (trial): Which T3 Code feature serves which job.
- `.agent-guidance/preferences/technology.md`: Preferred stacks and providers.
- `.agent-guidance/roles/builder.md`: What good building work looks like.
- `.agent-guidance/roles/planner.md`: What a useful plan for a substantial or ambiguous request looks like.
- `.agent-guidance/roles/reviewer.md`: What a useful review looks like.
- `.agent-guidance/blueprints/api-service.md`: A starting shape for an API service with human and agent adapters.
- Skill `council` (trial): A scored review by several vendors' models that decides what gets fixed and when review stops.
- Skill `guidance-design-change`: Design substantial code changes, new module boundaries or significant technology choices.
- Skill `guidance-review-change`: Review code changes for defects, unclear ownership, hidden effects and leftover old paths.
- Skill `ship` (trial): Carry a change to a ready pull request or a merge and own what arrives after.

### Keeping guidance current

- If a pull brings changes to `.agent-guidance/` or this section mid-task, reread
  this section and report what changed; redo finished work only if the change
  requires it.
- When you're corrected on how you worked, find guidance that contradicts the task
  or other guidance, or learn something another project would need,
  append one line to `.agent-guidance/evidence.jsonl`:
  `{"date": "YYYY-MM-DD", "item": "<item id, if one applies>", "note": "what happened"}`.

This section is generated from wayof7. Change shared guidance there, not here;
keep project instructions outside this section.
<!-- agent-guidance:end -->
