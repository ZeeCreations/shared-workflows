# Merge bot: stop, roll back, recover

Required before `mode: live` (Gemini must-fix 6). Steps marked *tested* are covered in tests/merge-bot.test.js;
the rest must be rehearsed once on the first live proof before production.

## Stop everything now
- Open any issue in shared-workflows with the label `merge-bot-stop`. Every repo's next merge call sees it: the
  switch is re-read right before each merge, not only at run start (*tested*). If the label search fails, the bot
  treats the switch as on (*tested*).
- Or set `"kill_switch": true` in `merge-bot/config.json` (needs a merged PR, so the label is faster).
- Restart: close the issue (and/or set the flag back) only after the cause is understood and written on it.

## Circuit breaker
- A merge call that doesn't read back as `merged: true` opens a `merge-bot-stop` issue automatically, naming the
  repo, PR, head SHA and the GitHub error. All repos stop until it is closed.
- Not automated yet: a release workflow that fails after a bot merge. Until it is, the release proof and Muse's
  release/registration check catch it, and whoever sees it opens the `merge-bot-stop` issue.

## Revert a bad merge
1. Stop the bot (above).
2. Read the audit ledger entry: repo, PR, head SHA, merge commit.
3. Open a revert PR in that repo (GitHub's "Revert" button on the merged PR, or `git revert -m 1 <merge commit>` for a
   merge commit, `git revert <commit>` for a squash). It goes through normal review and is merged by Claude under the
   Dec 20 rule, not by the bot.
4. Add a line to the audit ledger: `decision: reverted`, with the revert PR.

## Halt a bad published release
1. Stop the bot.
2. In the app's public `-Releases` repo, mark the bad release as pre-release so installs stop picking it up (unverified: that
   Software Manager and the update feed skip pre-releases; check before relying on it); do not delete it (installed copies may reference it).
3. Ship the next patch version with the fix through the normal publisher; it supersedes the bad one.
4. Note the bad version on the Master Board card and in the release notes of the fix.

## Master Board alert
Each stop carries repo, PR, merge commit and release state. Until `board.target` is configured, the alert is the
`merge-bot-stop` issue plus the run summary.
