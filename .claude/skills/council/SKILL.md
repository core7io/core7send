---
name: council
description: Review a change with a council of models from different vendors, each scoring it out of 10, and let the scores decide what gets fixed and when review stops. Use when the owner says "council", or for the review seat at a checkpoint or on a change whose mistakes would be expensive; not for a small diff or checking one fix unless the owner asks for a council.
---

# Council review

Several reviewers from different vendors read the same change on their own. Each
returns numbered findings and a score; you, the lead, decide what to fix. The
scores make the stopping point explicit: review ends when every member clears
the bar, when the scores stop rising, or when the rounds run out.

## 1. Choose the members

Use the members the owner names, or else those in the project's review-seat
preference, with the effort and speed it gives: find it through the guidance
list in the project's `AGENTS.md`, where a project's own replacement comes
first. Without either, take the current flagship model of three vendors, none
of them the model that built the change. A member the preference names that
is also the builder's model still runs, as a fresh agent; its score isn't an
independent one, so say so in the record. If the preference names one reviewer,
run that review, not a council, unless the owner asks for one. If a member is
unavailable, say so once and run with the others; don't substitute a model
unasked. If none of the remaining members comes from a vendor other than the
builder's, say the review isn't independent.

Unless the owner asks for a council, a small diff or one fix gets one reviewer
at low or medium effort instead.

## 2. Prepare the change

When you own the change, fix what you already know before the first round:
answer open review comments, fix known issues and run the fast gate. Push, so
the council reads a fixed commit. When the owner asks only for a review, change
nothing: give the council the base and head as they are, run one round, record
how you would settle each finding, and put the §6 table in your report to the
owner.

## 3. Brief each member

Start each member as a new agent, all in parallel, using the harness's durable
delegated tasks where it has them so results arrive after your turn ends. Tell
it to review only: no edits, commits or comments, and no builds or test runs
unless a finding needs that proof. Members that only read can share one
checkout at the head you name, apart from the one you work in, so you can fix
findings as results land; give a member its own checkout only when it must run
something. Set the round's deadline when you start it: 14 minutes, since
members only read, or longer when you can say why the change needs it. Keep it
to yourself and out of the brief, so a member reviews as it normally would
rather than to the clock. Give each the same brief, short enough to read
quickly:

- The intended outcome, and the owning spec or instructions to read, named by
  section rather than whole long documents.
- The base and head commits to review, kept even if the branch moves, and what
  is out of scope.
- The project's stage, and which findings it lets wait.
- The checks already run and their results.
- From the second round: review the whole change at the new head first, then
  check the earlier numbered findings and how each was answered (not the
  earlier scores), and say when a finding repeats an earlier one. A deferred
  finding is answered: score what remains.
- The scale below, and what to return: numbered findings, each with location,
  consequence, the smallest fix, and whether it belongs in this change or can
  follow; what it couldn't check; then one whole-number score and what would
  raise it, in at most about 1,000 words.

| Score | Meaning |
| --- | --- |
| 9–10 | Sound: merge as it is, with nits at most |
| 7–8 | Sound once the listed findings are fixed; the lead can check those fixes without another round |
| 5–6 | A concrete correctness, security, data or architecture blocker needs another look once fixed |
| 0–4 | The approach is wrong: rethink it before fixing details |

## 4. Act on each result as it arrives

Don't wait for every member. When a result lands, check each finding against the
source and settle it: fix it, defer it, or answer why it doesn't hold. If a
finding that holds up says the approach is wrong, as a score of 4 or below
does, decide the approach first, with the owner if it changes the plan, before
fixing anything that depends on it. Weigh findings by their evidence, not by
how many members raised them.

Keep the change to its scope, and follow the project's rule for which findings
wait. At the iterate stage, fix one before merging only when ordinary use
reaches it or the fix is small and adds no state or branch; defer the rest, and
anything outside the change, to an issue under the project's label for deferred
findings, linked from the pull request.

## 5. Decide whether to run another round

A round closes when every member has returned or been recorded as
unavailable: one that failed, or one still out past the deadline you set when
the round started. A round needs at least three members' results, or every
member's in a smaller council: if fewer have returned at the deadline, extend
it until they have, and close short of that only when failures leave too few,
saying so. Until then, keep the round open; if your session must end first,
hand the pending result to whoever will act on it. Decide on the scores
returned; a member that gave findings but no score counts by its findings. If
nobody scored, report the review as incomplete rather than passed.

The bar is 7 for every member unless the project's instructions set a higher
one. Run at most 2 rounds per change or checkpoint at the iterate stage and 3
at later stages, counting across a redesign. A design reviewed before building
gets one round: settle its findings and the revised design is final, unless a
finding that holds says the approach is wrong, when rule 2 applies and the
reworked design gets one more round. Once every finding is settled,
take the first that applies:

1. At least one member scored, and every member that scored is at or above
   the bar, or below it only on findings you deferred or found not to hold,
   with the reason recorded: stop. Check that each fix you accepted landed,
   and finish. A fix as large as the change, or a concrete blocker you fixed
   whatever its score, still gets another round while rounds remain.
2. A score of 4 or below whose finding holds up: stop patching and settle the
   approach as §4 says. A reworked change gets a round if one remains;
   otherwise report as in 4.
3. A member still below the bar scored less than a point above its last round,
   or the same kind of finding came back from it: stop patching. The design is
   producing the findings; reconsider it, and tell the owner if that changes
   the plan.
4. Out of rounds: stop, and report the scores and open findings to the owner.
   Don't loop.
5. Otherwise: push the fixes and run a fresh round with new agents.

A result that arrives after its round closed is still read and settled like
any other; record its score as late (`8/10 (late)`), and if it holds a blocker,
fix or defer it and update the record.

The council decides what to fix and when review stops, not who may merge or
when. It holds a merge only when the change could lose content, leak a secret
or bypass an authority check, and not even then while the project is iterating
with no users or real data: there its open findings hold the checkpoint.
Otherwise merge on the project's checks and fold its findings into the next
change.

## 6. Record the scores

Put the results in the pull request description, edited in place rather than
posted as a comment, above any closing attribution lines. For a checkpoint
review of work already merged, or a review-only council, put them in your
report instead.

```markdown
## Council review

Rounds: 2 · Bar: 7

| Member | Round 1 (`abc1234`) | Round 2 (`def5678`) |
| --- | --- | --- |
| GPT-6.2 Sol | 6/10 | 8/10 |
| Gemini 4 Neon | 7/10 | 9/10 (late) |
| Muse Wonder Full 1.0 | no score | 8/10 |

Stopped: every member at or above the bar. Deferred: #41, #42.
```

Write `no score` when a member gave none and `unavailable` when it failed or ran
past the round's deadline; never invent a score. A member misses a round when
it is past the deadline and not among the first three to finish, so one whose
result the extension waited for hasn't missed. On a member's second miss in a
row in this project, or its third since its effort was last changed, say so in
your
report and propose one effort tier lower for it, as a small pull request to the
review-seat preference where that is kept. Without a pull request, put
the same table in your final report.
