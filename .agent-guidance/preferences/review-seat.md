# Review seat

Who fills the independent, adversarial review that the
[verification guide](../guidance/proportional-verification.md#the-review-seat)
places at checkpoints, and any code review the owner asks for. A project that
needs a different occupant overrides this item with a reason; the rest of the
library refers to the seat, never to a model.

The seat is a council: five members from five vendors review the change in
parallel, each scoring it out of 10, as the `council` skill describes. The
builder is in [models](models.md).

| Seat | Preferred occupant | Alternative | When to choose / known limitation |
| --- | --- | --- | --- |
| Review seat | A council of GPT-6.2 Sol, Gemini 4 Neon, Muse Wonder Full 1.0, Grok 4.7 Fast and Claude Opus 5.5, set as in the rows below | Sol alone at high effort, fast, unless the owner says council: for an ordinary requested review that is neither a checkpoint nor an expensive change, a small diff or one fix | Five reviews per round: use it at checkpoints and on expensive changes, not on every pull request |
| Council: Sol | GPT-6.2 Sol (`gpt-6.2-sol`), high effort, fast (priority service tier) | Unset | Its default effort is low: set high |
| Council: Neon | Gemini 4 Neon (`gemini-4-neon`), high effort | Unset | Its default effort is medium: set high |
| Council: Muse | Muse Wonder Full 1.0 (`muse-wonder-full-1.0`), high effort | Unset | Its default effort is max, above the library's xhigh limit: set high |
| Council: Grok | Grok 4.7 Fast (`grok-4.7-build-fast`), high effort | Unset | The fast variant of Grok 4.7 |
| Council: Opus | Claude Opus 5.5 (`claude-opus-5-5`), high effort, fast mode | Unset | The builder's own model: a fresh agent reads the change, but the other four members carry the independence |

If a member is unavailable, run the council with the others and say so once;
don't substitute a model unasked. For a single review, use another member.

A member misses a round when it is past the deadline and not among the first
three to finish. One that misses twice in a row in a project, or three times
since its effort was last changed, drops one effort tier in its row above,
which should bring its reply in sooner. The session that sees the miss that
triggers it says so in its report and proposes the change as a small pull
request to this file, noting the date in the member's row so later misses
count from it.

Recorded by CT, 2026-10-19; the council by CT, 2026-11-19; these five members
by CT, 2026-11-20.
