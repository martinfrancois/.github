# Shared workflows

Reusable GitHub Actions workflows for martinfrancois's open source repositories. They run the issue claim flow: contributors claim an issue with `/take` and give it up with `/untake`, quiet claims are released, and pull requests that collide with someone else's claim are flagged. Each repository keeps three short caller workflows; the logic lives here, so a fix lands everywhere with one release.

The flow exists so contributors don't spend time on pull requests that collide with someone else's work. Each repository's CONTRIBUTING.md explains it to contributors.

## Workflows

### `claim-issue.yml`

Called from an `issue_comment` workflow. A comment starting with `/take` (or with a line starting with `/take`, outside quotes and code) assigns the commenter if the issue has one of the claim labels, nobody holds it, no open pull request by someone else in the repository closes or mentions it, and the commenter is below the configured limit, if any. Trailing text on the same line, surrounding whitespace and spaces after `/` (such as `/ take`) are allowed. Otherwise it replies with the reason. If two claims race, the earlier assignment wins and the later claimer gets a reply. A request in plain words ("can I take this", "can I work on this", "assign me", and the other phrases listed in the workflow) gets one answer per person and issue saying whether `/take` would work; it never assigns anyone. Maintainers (`OWNER`, `MEMBER`, `COLLABORATOR`) have no cap. Comments on pull requests and comments from bots are ignored.

A comment starting with `/untake` (or with a line starting with `/untake`, outside quotes and code) unassigns the commenter, and nobody else. Trailing text, surrounding whitespace and spaces after `/` (such as `/ untake`) are allowed. If the commenter still has an open pull request that closes or mentions the issue, the reply asks them to close it unless they plan to finish it, because it keeps others from claiming the issue. An assignee who gives up in plain words ("I'm no longer working on this", "unassign me", and the other phrases listed in the workflow) gets one answer per issue that points to `/untake`; plain words never unassign anyone.

| Input             | Type   | Default                        | Meaning                                               |
| ----------------- | ------ | ------------------------------ | ----------------------------------------------------- |
| `exclude-open-prs` | boolean | `true` | Count only issues without a matching open pull request by the contributor. Set to `false` to count every open issue assigned to them. |
| `max-open-claims` | number | `3`                            | Issues that count towards the limit one contributor can hold at a time |
| `claim-labels`    | string | `help wanted,good first issue` | Comma-separated labels that open an issue for `/take` |
| `blocking-labels` | string | (empty) | Comma-separated labels that prevent claims. Setting this input also checks for open blocking issues. |
| `available-issues-url` | string | (empty) | Link in replies that direct a contributor to another issue |

By default, work that waits for review doesn't use up a slot: six assigned issues with matching open pull requests still leave three slots. A contributor at the limit can still claim an issue their open pull request covers. The workflow checks the contributor's open pull requests in this repository, including drafts. A closing link or an issue reference in the title, description or a commit message counts. Use `#123`, `owner/repo#123` or the full GitHub issue URL. A closed pull request stops counting as coverage. Availability checks still apply.

Job permissions to grant: `issues: write`, `pull-requests: read`.

### `claim-reminders.yml`

Called from an hourly scheduled workflow. For each open issue with a contributor assignee, it reminds them in the issue `nudge-after-days` after the assignment, their last comment there or the close of their last unmerged pull request for it. If `unassign-after-days` pass after the reminder without a reply or a pull request, it unassigns them with a note. An open, draft or merged pull request from the assignee that references the issue stops the reminders for good. Assignees with write access, the repository owner and bots are never touched.

| Input                 | Type   | Default | Meaning                                                |
| --------------------- | ------ | ------- | ------------------------------------------------------ |
| `nudge-after-days`    | number | `14`    | Days without a pull request before the reminder        |
| `unassign-after-days` | number | `7`     | Days after the reminder before the assignee is removed |
| `max-open-claims`, `exclude-open-prs`, `claim-labels`, `blocking-labels` | | as in `claim-issue.yml` | Set these to the same values as in the caller of `claim-issue.yml` |

It also follows up when `/take` refused a contributor because of the claim limit. Once they have room and the issue is still open, unassigned and without an open pull request, they get one comment that asks them to comment `/take` again if they still want it. Someone who was refused several issues gets one comment that lists them. It never assigns anyone, and it skips refusals older than 30 days or followed by a later answer from the bot. The hidden `claim-limit` marker in the refusal tracks this, so refusals from versions before v1.9.0 get no follow-up.

Job permissions to grant: `issues: write`, `pull-requests: read`.

### `pr-claim-check.yml`

The optional cleanup job below runs after `claim-issue.yml` returns `claimed` equal to
`true`. The claim workflow sets that output only after it verifies the assignment and
settles competing claims. If GitHub fails to post the confirmation comment, the
workflow logs a warning and cleanup still runs. The cleanup job reads current PR and issue metadata again.
It keeps a warning when another conflict remains. If a PR lists more closing references
than the query returns, the check leaves existing warnings alone.


Called from a scheduled workflow, because GitHub blocks `pull_request_target` by default on public repositories. It scans the open pull requests: one that closes an issue its author doesn't hold, or an issue that another open pull request already closes, gets one comment and the conflict label. Later runs edit the comment only when the findings change and never add the label again, so a label a maintainer removes stays removed. When the findings clear, the check removes the label. By default it updates the comment to confirm resolution. With `delete-resolved` it deletes the marked GitHub Actions comment instead, including earlier resolution notices. A pull request that closes no issue passes. Pull requests from maintainers and bots are skipped, and so are pull requests opened before `skip-opened-before` unless they carry the label. Scheduled scans run one at a time. A successful claim only checks PRs closing that issue, with a separate concurrency group per issue. It reads metadata through the API only and never checks out or runs pull request code.

| Input                | Type   | Default                | Meaning                                                                         |
| -------------------- | ------ | ---------------------- | ------------------------------------------------------------------------------- |
| `cleanup-only` | boolean | `false` | Refresh existing warnings without posting new ones. |
| `delete-resolved` | boolean | `false` | Delete the warning once every conflict clears. |
| `conflict-label`     | string | `claim conflict`       | Label for a pull request with a claim conflict; it must exist in the repository |
| `skip-opened-before` | string | `2026-11-09T00:00:00Z` | Pull requests opened before this time (ISO 8601) aren't checked                 |

Job permissions to grant: `issues: read`, `pull-requests: write`.

## Calling the workflows

A caller job must grant exactly the permissions listed for the workflow: GitHub refuses to start a run whose caller grants less than the called job requests. Pin the reference to a release commit with the version as a comment, so Renovate can update it:

```yaml
name: Claim issue
on:
  issue_comment:
    types: [created]
permissions: {}
jobs:
  claim:
    permissions:
      issues: write
      pull-requests: read
    uses: martinfrancois/.github/.github/workflows/claim-issue.yml@<release commit SHA> # v1.4.1
    with:
      max-open-claims: 3
  cleanup:
    needs: claim
    if: needs.claim.outputs.claimed == 'true'
    permissions:
      issues: read
      pull-requests: write
    uses: martinfrancois/.github/.github/workflows/pr-claim-check.yml@<release commit SHA> # v1.4.1
    with:
      cleanup-only: true
      delete-resolved: true
```

```yaml
name: Claim reminders
on:
  schedule:
    - cron: "23 * * * *"
  workflow_dispatch:
permissions: {}
concurrency:
  group: claim-reminders
  cancel-in-progress: false
jobs:
  remind:
    permissions:
      issues: write
      pull-requests: read
    uses: martinfrancois/.github/.github/workflows/claim-reminders.yml@<release commit SHA> # v1.4.1
    with:
      nudge-after-days: 14
      unassign-after-days: 7
```

```yaml
name: PR claim check
on:
  schedule:
    - cron: "41 * * * *"
  workflow_dispatch:
permissions: {}
concurrency:
  group: pr-claim-check
  cancel-in-progress: false
jobs:
  check:
    permissions:
      issues: read
      pull-requests: write
    uses: martinfrancois/.github/.github/workflows/pr-claim-check.yml@<release commit SHA> # v1.4.1
```

The repository also needs the `claim conflict` label (or the label passed as `conflict-label`) and the claim labels.

GitHub turns off scheduled workflows in a public repository after 60 days without activity there. The reminders and the pull request check then stop until someone turns them back on in the repository's Actions tab.

## Security

- No `${{ }}` expression carries comment, title or body text into a script. The scripts read the event payload as data, and there are no `run:` steps.
- Bot replies repeat only logins and numbers, never comment text. Other people's logins appear in backticks, so they aren't pinged.
- The markers that drive the reminder, hint and pull request comments only count when a bot wrote them, so nobody can fake a reminder to get someone unassigned early.
- The documented callers don't use `pull_request_target`. Scheduled runs use the default branch's workflow, so a pull request can't change what runs, and nothing here checks out pull request code.
- Comments made with `GITHUB_TOKEN` don't trigger workflows, and bot comments are skipped, so the workflows can't loop.

## Releases

Run `node --test tests/*.test.mjs` and `actionlint` before submitting a change.

Every change goes through a pull request. A release is a `vX.Y.Z` tag with a GitHub release; callers move to it through Renovate's pull requests. A change to inputs, replies or behavior that callers rely on is a new major version.

## License

[MIT](LICENSE)
