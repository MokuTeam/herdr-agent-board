# Verifying a done: code

For lanes whose work is code: name this file in `threads.verify.brief` (`{ "<lane>":
"docs/agents/verify-checklist-code.md" }`). It is the general checklist (`verify-checklist.md`)
plus what experiment #308 found a code reviewer must check on the commit itself.

Do not run tests or `bun run check`. The worker runs them while building, and the owner's gate runs
the touched tests and `bun run check` once on the pull request merged with main (owner's rule,
2026-12-09: tests are not run again in circles). Check the tests by reading them.

- **Each acceptance line has evidence you looked at yourself**, each claim in the done entry checked
  against the commit, the run or the pull request it names; what you could not check said plainly
  (an `unsure` verdict).
- **No duplicate.** Search the open pull requests and issues for the same change
  (`gh pr list --search`, `gh issue list --search`). Work that repeats an open pull request is a fail.
- **The whole issue.** Read the issue's scope and "done when"; each point is in the change or the
  verdict says which is missing.
- **The new test proves the fix.** Read it: it asserts the behaviour the diff adds, so it could not
  pass on the base's sources. A test that would pass without the change is a finding.
- **The named code really changed.** The function or file the summary names is in the diff, changed
  the way the summary says.
- **Suite parity.** The pull request names what it ran and what already failed on the base; check that
  the list covers every test file the diff touches. Do not run them yourself.
- **One commit to revert.** The change reverts cleanly as one commit (or one squash), with nothing
  outside the task in it.

## Report format

A pass needs a report (`--file`): one line per acceptance line and per point above, each with what
you looked at. Findings format adapted from [Ponytail](https://github.com/DietrichGebert/ponytail)
(MIT):

- **Group findings into three sections** (skip empty ones): **Must fix** (bug, security, data loss,
  breaks at expected load), **Should fix** (untested risky code, real slowness, duplication, mixed
  jobs, unneeded code), and **Nice to have** (small speed-ups, shorter forms).
- **Number findings continuously across all groups** so the author can refer to them by number. Each
  finding has four short parts: **What this is**, **Problem**, **Fix**, and **If we skip it**.
- **End with two lines:** `Verdict: Ship.` (or `Verdict: fix 1 and 3 first.`), and `Not checked:`
  naming anything that mattered and could not be checked (or `none`).
