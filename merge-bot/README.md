# Central merge bot

Brief: Zee, Dec 20 2026, with the Gemini pre-audit must-fixes. Record: issue #31.

The bot merges a pull request in a managed ZeeCreations repo only when **every** gate passes at merge time. In any
doubt it does not merge, and it says why.

## How a pull request gets merged

1. Claude (or Zee) adds the `merge-queue` label **after** the last push. Any later push cancels the queue until the
   label is added again. A label from anyone not in `queue_actors` does nothing.
2. Order-sensitive work puts one line in its body: `Merge-After: ZeeCreations/<repo>#<number>`.
3. The bot (Actions → *Merge bot*, from `main` only) checks, in this order:
   open and not a draft · not from a fork · no `hold` label · base branch allowed · queue label valid ·
   GitHub's own push record shows the head was pushed **before** the label (commit dates are not trusted) ·
   no file under `.github/` (workflow changes could rewrite their own checks; Claude merges those by hand) ·
   `mergeable` known and clean (`null` waits for the next run) · predecessor `merged === true` · every required check
   passed on the exact head commit, from the expected App (the Mac's may still be open, see `platform`).
4. Right before the merge call it re-reads the kill switch and the whole PR (head, labels, draft, base, body), writes the audit record (a failed
   write stops the merge), then merges with `sha` = that head. One merge per repo per run.

## config.json

| Key | Meaning |
| --- | --- |
| `mode` | `dry-run` (reports, merges nothing) or `live`. `live` is refused while `audit.store` is null. |
| `kill_switch` | `true` stops every merge. So does any **open issue in shared-workflows labelled `kill_label`**. Both are re-read before every merge call. |
| `queue_actors` | GitHub logins whose `merge-queue` label counts. `arpeggi5150` is the account Zee and Claude both act as. |
| `rate.reserve` | The bot stops when the App installation has fewer calls left than this, so the publisher always has room. |
| `audit.store` | `{ "type": "github-contents", "repo": "ZeeCreations/merge-bot-audit", "path": "ledger" }`: one create-only file per decision. Must be set before `live`. Open blocker: on GitHub Free a private repo can't forbid force-push or ref deletion, so the ledger is not yet tamper-proof against the App token. |
| `board.target` | Master Board public push address (Funnel, `https://<host>.ts.net:8443`); token in the `MASTER_BOARD_TOKEN` secret. One card per repo, schema 1.0. A failed push warns and retries; it never blocks a merge. |
| `repos` | The only repos the bot touches. A repo not listed here is ignored. `shared-workflows` itself is always refused. |

A repo entry:

```json
"ZeeCreations/Example": {
  "allowed_bases": ["main"],
  "merge_method": "squash",
  "required_checks": [{ "name": "test", "app_slug": "github-actions", "app_id": 15368 }],
  "docs_only_paths": ["*.md", "docs/**"],
  "duplicate_checks": "block"
}
```

- `required_checks` pins the check **name and the App** that must have made it. A check of that name from any other
  App blocks the merge (spoofing). A legacy commit status counts only as `{ "status": "<context>", "creator": "<login>" }`, and
  needs the App's "Commit statuses: read" plus `permission-statuses: read` in the workflow.
- Two runs of one required check on the same commit block, unless `duplicate_checks` says otherwise:
  `"all-success"` (every run must pass: e.g. the push run and the pull_request run of one job) or
  `"latest-completed"`. Re-runs are collapsed first (the latest try per check suite counts).
- `"platform": "mac"` beside a check with `"platform": "windows"`: a waiting Mac never holds Windows back (Zee, Dec 26 2026).
  The Mac's check may be in line, running or not started at the merge; a red one blocks. `mergeable_state: unstable` passes
  only when open Mac checks are the whole reason.
- An empty `required_checks` blocks every pull request, except one whose files all match `docs_only_paths`.

## App permissions the bot uses

Per repo token: Contents + Pull requests (read in dry-run, write in live), Checks: read, Metadata. The kill-switch
issue search uses this repo's own `GITHUB_TOKEN` (issues: read), not the App.
