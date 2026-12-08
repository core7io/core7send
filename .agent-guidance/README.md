# Project guidance snapshot

wayof7 resolved this snapshot for the project. Don't edit it here: change shared
guidance in wayof7, or the project's choices in `project.json`.

The marked section of the project's AGENTS.md says when to read each item.
`source.json` records the source revision, the items and their hashes.
From the project root, `python3 .agent-guidance/query.py find --task "<the task>"` suggests
guidance for a task and `python3 .agent-guidance/query.py pref <key>` reads one preference.

## Items

- `code-design` (principle, on-demand): Where code belongs, small interfaces, visible effects, replacing old paths and truthful contracts. Read it when designing or reviewing code.
- `proportional-verification` (principle, on-demand): Where expensive checks go, protecting against breaks you can't take back, the review seat, and proof by stage. Read it when deciding what to check before merging or at a release.
- `working` (principle, always): How agents work by default.
- `models` (preference, on-demand): Preferred models for kinds of work. Read it when choosing a model.
- `review-seat` (preference, on-demand): Who fills the independent review seat, a council of five models. Read it when a change needs that review; a project may override it.
- `t3code` (preference, on-demand): Which T3 Code feature serves which job. Read it before delegating, following a pull request, or setting up worktrees or project scripts in T3 Code.
- `technology` (preference, on-demand): Preferred stacks and providers. Read it before choosing a technology.
- `builder` (role, on-demand): What good building work looks like.
- `planner` (role, on-demand): What a useful plan for a substantial or ambiguous request looks like.
- `reviewer` (role, on-demand): What a useful review looks like.
- `api-service` (blueprint, on-demand): A starting shape for an API service with human and agent adapters.
- `council` (skill, on-demand): A scored review by several vendors' models that decides what gets fixed and when review stops. Invoke it with council.
- `guidance-design-change` (skill, on-demand): Design substantial code changes, new module boundaries or significant technology choices. Use for requested architecture or design; routine edits need no separate workflow.
- `guidance-review-change` (skill, on-demand): Review code changes for defects, unclear ownership, hidden effects and leftover old paths. Use for a requested code review or assessment; not prose review or automatic review stages.
- `ship` (skill, on-demand): Carry a change to a ready pull request or a merge and own what arrives after. Invoke it with ship, ship ready or ship merge.
- `references` (reference, on-demand): The sources these ideas build on.
