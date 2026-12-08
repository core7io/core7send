# Proportional verification

The working defaults list the everyday checks. This explains where the expensive
checks go and how proof grows as a project moves through its stages. A project
states its stage in its own instructions; nothing here changes it.

## Per change and at checkpoints

The working defaults put the fast gate on every change and the rest at
checkpoints. That works because a well-structured project can take many changes
quickly, then find and fix the few that broke something; proving nothing broke
after every change costs more than it saves. The fast gate takes minutes, not
hours, so parallel work never builds on a broken base. A checkpoint failure
stays cheap to fix while each change is its own commit or merge, so the batch
can be bisected, and while tests pin contracts rather than restating the code.

A delegated builder's brief names the checks it may run: the tests for the code
it touches while it works, and the fast gate once at the end. Checkpoint suites
run once, at the checkpoint, not in every change of the batch.

When a build is tested by the use of whoever directs the work but the undo
can't protect what that use touches (real content, accounts, messages sent),
try it first in a sandbox with its own data and development accounts.

## Choosing what to run

Most wasted test time comes from running the wrong thing, not from running too
little.

- Choose from the diff before running anything: the tests its imports reach, and
  the tests in the slower tiers (live, end-to-end, installed-app) that call a
  contract it changed. Prefer a project command that lists them over judgement:
  an agent tends to pick the tests that confirm its patch. Static selection
  misses a test that reaches the change through a process, a dynamic import or a
  fixture, which is what the fast gate, run once at the end, is for.
- Update a slower tier's tests in the change that breaks them. A suite nobody
  runs per change rots quietly, and the next change to run it pays for the
  debugging.
- Check what code tests can't reach by its own means: a docs or comment change by
  its syntax and links, a CI change by which events and jobs will run.
- While fixing, rerun only what failed; run the full gate once, when the change
  is ready.
- Before debugging a slow suite's failure, run that test on main. A failure
  there isn't the change's: report it and fix it apart.
- A test that fakes `HOME` also points each `XDG_*_HOME` at its scratch
  directory: one that didn't resolved the real state folder from the session.
- A skipped test is not a pass. Know which tests the gate skips, and where: a CI
  runner or a worktree without the inputs they need.
- Put build order in scripts, not memory: a test that needs a built output
  builds it or says it is stale, and a packaging chain is one command.
- Run one heavy job at a time on a shared machine: parallel suites fail timing
  tests, and a build that rewrites outputs breaks the other run. To compare two
  builds' speed there, run them side by side at the same moment: one after the
  other, a neighbour's suite can make a merge look 130% slower when it is 18%.
- A test that fails intermittently is broken. Fix it or delete it when you find
  it, without asking, keeping what it was meant to catch covered: three
  wall-clock tests left in an issue cost a 30-minute gate rerun each for days.
- A backlog of stale tests suits a delegated builder in its own worktree while
  the lead carries on. Its brief names the tests to repair; it doesn't choose
  what proves the lead's change.

## Direct checks

Stage decides what must keep working; it can't tell you what this diff could
break. A change to a shared runtime path, an interaction between processes or a
stored format gets one direct run of that path before it merges, at any stage:
a real session through a rewritten route, one round trip through a changed
protocol, one read of data written in the new format. That is one narrow run,
not the slow suite the path belongs to.

A project names the paths where this matters and gives each a command (see
[What a project declares](#what-a-project-declares)). Without a command, make
the narrowest run you can and say what it covered; when the same path needs it
again, propose the command.

## Before merging

Fetch the current target branch. If it moved into the change's dependencies
since the checks ran, update the branch and rerun the checks the combination
reaches; a clean merge status says nothing about whether the combined code
works. Confirm that earlier unresolved findings were fixed or answered: a new
push doesn't settle them, and a finding deferred to an issue the pull request
links is answered.

## Breaks you can't take back

Some breaks can't be fixed after the fact by finding and reverting a change:
lost content, a leaked secret, a bypassed authority check, a message already
sent. Protect against them in one of two ways:

- Make the effect reversible and check that the undo works: keep the previous
  copy and test its restore (often cheaper than proving every import path is
  safe when replacing stored data in place), ship to a channel whose users want the bleeding
  edge and can roll back, queue sends so they can be cancelled.
- Prove before it takes effect that it won't break.

An undo nobody has exercised is a claim, not protection, so check the undo
itself, and check it again at checkpoints. When your prediction of the cheaper
path turns out wrong, note it in the project's evidence notes.

## The review seat

The review seat is an independent, adversarial review: a reviewer that didn't
build the change reads it and tries to break it, using the
[reviewer role](../roles/reviewer.md). It sits at checkpoints and on changes
whose mistakes would be expensive: a change to who may see or do something, a
new wait or concurrent path, a changed stored format, a new module boundary or
concept, a pattern others will copy, or anything touching content or secrets.
A design with one of these is reviewed before it is built. Other work needs no
review of its own; one review of a batch can cover many small changes.

The review seat doesn't hold the work. Merge on the fast gate and keep going
while it reads the batch, then fold its findings into the next change. Hold a
merge for it only when the change could lose content, leak a secret or bypass an
authority check. At iterate, while nobody uses the project and it holds no real
data, it holds no merge even then: its findings hold the checkpoint instead.

A review that runs alongside still has an owner: whoever started it. Receive
its findings before reporting the work done. If the session will end first,
hand them to someone who will act on them (the owner, an issue, the project's
evidence notes) and say where they went.

The reviewer reports, numbering its findings so each fix can name the one it
answers; whoever leads the change decides what to fix, and says why for any
finding it leaves. A finding left for later is answered once it is recorded
where it will be acted on, such as an issue the pull request links; at iterate,
[which findings wait](#iterate-nobody-relies-on-it-yet) is decided by whether
ordinary use reaches them. The lead
checks that each fix landed. A checkpoint gets one review and one round of
fixes; send it back for a second pass only when a fix is as large as the change
or a concrete correctness, security, data or architecture blocker remains.
When the same kind of finding comes back after a fix, stop patching and
reconsider the design that keeps producing it. A seat that scores the change
makes both tests concrete: a score below the bar (7 out of 10 by default)
backed by a finding that holds up is such a blocker, and a score below the bar
that rises less than a point
between rounds is that signal.

Who fills the seat is a preference
([review-seat](../preferences/review-seat.md)). A project that needs a
different occupant overrides that item with a reason.

## CI budget

Each project has a monthly CI budget: US$7 unless its manifest sets `ci_budget`
in `.agent-guidance/project.json`. Sync shows it to the project's agents, and
the inventory shows it beside the project. Count a project's CI at its runners'
list price; the free minutes a provider includes for the whole account are a
shared cushion, not part of any project's budget.

Checks run locally cost no CI budget, and a project may name a local command as
its fast gate. Keep per-change CI to the fast gate, and run jobs that cost a
multiple, such as other platforms or long installed-app suites, at checkpoints
or on demand. When you expect work to take the month's CI past the budget, say
so before you start, with your estimate.

Parallel agents multiply CI, because every push and every update before merging
reruns the gate. Where CI runs on every push, a project may skip it on draft
pull requests if its workflow also runs the gate when one is marked ready
(GitHub's `ready_for_review` event, which the default triggers leave out); its
agents then mark a pull request ready once local checks pass. Passing local
checks is the whole condition: don't add the review seat to it, or review
holds every merge again.

Count spend from the minutes each job was billed, at the runner's price, over
the runs that did work. Skipped runs cost nothing and pull a median toward
zero; a count of runs times a guessed price can be wrong by half.

## What a project declares

In its own instructions, a project names what differs from these defaults: its
fast gate, its checkpoints, any release channels, and who may merge. Its CI
budget goes in its manifest. Without them, an agent uses the defaults above.

Give repeated choices a command rather than leaving them to judgement each
time: the fast gate, the tests a diff reaches, a direct check for each path
that needs one, and the setup a fresh worktree needs before an agent starts.
Put them in the project's own runner and name them in its instructions; where
the agent's tool has a project script menu or worktree hook, expose them there
too ([T3 Code](../preferences/t3code.md)). An agent
that finds a check it keeps assembling by hand proposes the command.

## Iterate: nobody relies on it yet

The question is whether the change is useful and its code is clear.

- Checkpoints are few: usually a build others are about to use.
- Add a test when it pins down an important contract or a failure you just fixed.
  Don't hold a merge to prove that the test would have failed on the old code.
- Delete tests for behavior you removed. Change a test when the intended
  behavior changed, and say so.
- Fix structural problems before spending time on rare edge cases. Problems that
  could lose real content, leak a secret or bypass an authority check still
  need a working fix, by the checkpoint; with no real data, review doesn't hold
  a merge for them ([The review seat](#the-review-seat)).
- Fix a review finding before merging only when ordinary use reaches it, or when
  the fix is small and adds no new state or branch. Defer any other finding to
  an issue under a label the project names, recording the pull request, the
  mechanism and the reviewer's text, and link it from the pull request. The
  checkpoint sweeps the label: it fixes what still applies and closes what later
  changes made irrelevant.
- Don't build release machinery, migration paths or compatibility suites.

## Validate: a capability is chosen for real use

The question is whether it works across its real boundaries.

- The capability's run in its real runtime, with its providers, packaging and
  platforms, is a checkpoint.
- Check the failures it depends on: interruption, retry, concurrency, recovery.
- Measure performance or accessibility where the capability claims them.
- Fix important structural problems before investing in expensive proof.

## Support: customers rely on a release

The question is whether identified consumers can rely on this artifact.

- Every release candidate is a checkpoint. Run the project's declared release
  checks against the artifact you will ship, and promote that same artifact.
- Channels let the risk-tolerant take a build sooner: a bleeding-edge channel
  can ship on the fast gate with a tested rollback, while the stable channel
  waits for the full checkpoint.
- Keep supported contracts working for their declared window, or ship an
  explicit migration exercised against existing data.
- Check upgrade, rollback and recovery on the supported environments.

## Honest results

A claim covers only what was actually checked. A skipped, blocked or failed
check stays exactly that. A pass obtained by hiding a defect or quietly dropping
promised behavior is not a pass.
