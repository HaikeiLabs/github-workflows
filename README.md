# github-workflows

Reusable GitHub Actions workflows from [Haikei Labs](https://haikeilabs.com), shared across HaikeiLabs repos.

[Docs](https://docs.haikeilabs.com) · [Discord](https://discord.gg/g6QaTYWXDa)

## Release announcements

Call the reusable workflow when a GitHub release is published. Pass the organization webhook secret through the `webhook` secret; the workflow masks it and does not expose it in the payload.

```yaml
on:
  release:
    types: [published]

jobs:
  announce:
    uses: HaikeiLabs/github-workflows/.github/workflows/release-discord.yml@main
    with:
      tag: ${{ github.event.release.tag_name }}
      notes: ${{ github.event.release.body }}
    secrets:
      webhook: ${{ secrets.DISCORD_RELEASES_WEBHOOK }}
```

Repositories that publish tags without creating GitHub releases can call the workflow from a tag-push workflow using `on: push` with a `tags` filter and pass `github.ref_name` as `tag`.

## Agent evals rotation

Run [Kei](https://haikeilabs.com)-governed agent or skill evals in CI around the clock: a few cases every hour instead of one big nightly sweep. Each repository calls the reusable workflow from its own hourly schedule. Every run takes the next slice of each model profile's work, and the score that counts is the rolling score over the last 24 hours.

Why slices: a nightly sweep starts every suite × model × repeat at once. That bursts provider rate limits, the eval runners' memory, and the runner queue that pull request gates wait on. Slices spread the same work across the day.

### How a run works

1. **plan** lists the slice artifacts of the last 72 hours. For each model profile it splits the suites into `slices` (default 8) and picks the slice that ran longest ago, if one is due. With `passes-per-day: 3` every case of a profile runs about three times a day. A run takes at most one slice per profile, so `slices` × `passes-per-day` can be at most 24. Nothing is kept between runs except those artifacts, so a late, dropped or deferred cron run never skips a slice: the next run picks it up.
2. **slice** runs each picked slice in its own job (`slice (<profile> <k>/<n>)`) and uploads `slice.json` with the result of every case.
3. **score** adds up all slices of the last 24 hours per suite × profile, writes a table to the run summary, and opens, updates or closes one `Agent evals below 90% (rolling 24h)` issue. A suite × profile is decided once every case has run in the window. A gating suite × profile where no version of the suite has run for 36 hours also opens the issue; that check starts 36 hours after the profile's first slice. A changed suite (any file in it) starts a fresh score, and has 36 hours to run its new version.

Agent suites (`kind: agent`) are JSON files with `cases[].id`, graded by the agentware eval runner. A slice is a set of whole suites. Skill suites (`kind: skill`) are directories with `evals/evals.json`, graded by a skills runner that takes `--cases`. A slice is a range of cases.

### Model profiles

Model profiles live in `evals/model-profiles.yaml` in the calling repository or in the grader (`profiles-files` sets the search order). A profile names its endpoint by an environment variable (`base_url_env`), never a URL. A `backend: kei` profile names a Kei model profile instead, so the grader gets the model, endpoint and key from a `kei-proxy serve` daemon over a Unix socket, and the run happens as that runtime's Kei agent. The key is read by reference and never stored in the repository or the workflow.

### Kei through GitHub OIDC

For profiles listed in `oidc-profiles`, the slice job:

1. declares `oidc-environment`, which the AWS role's trust policy names,
2. assumes `aws-role-arn` through GitHub OIDC (no stored AWS keys),
3. reads the Kei runtime credential `kei-runtime-secret-id` from AWS Secrets Manager with that session,
4. starts its own `kei-proxy serve` on a socket in the job's temp directory, and points the grader at it.

The session and the credential go only to the steps that need them, never to `GITHUB_ENV`, and are never printed. The runner needs `kei-proxy`, `uv`, `jq` and `curl`. The role should allow only `secretsmanager:GetSecretValue` on the runtime credential and the model keys, and trust only `repo:<owner>/<repo>:environment:<oidc-environment>`.

### Rate-limited profiles

Some providers limit requests per account, not per job. For example, Workers AI allows a model 20 requests a minute for the whole account. Running two eval jobs against it at once, in any repository, ends in HTTP 429.

List such a profile in `rate-limited-profiles` with:

- `hours`: the UTC hours it may run in
- `slices`: how many slices its work is split into (default 1)
- `watch`: other repositories that use the same account

It then runs at most one slice per listed hour, and only when no job of that profile is queued or running in this repository or a watched one. A matching job is any job whose name contains `(<profile> `, such as a pull request gate's `eval (<profile> 1/1)` or another rotation's `slice (<profile> 2/9)`. The check runs at plan time and again when the slice job starts. If another job is running, or the check fails, the slice is deferred: no artifact is written, and the profile's next hour runs it.

Give each repository that shares the account its own hours. A run can read the jobs of a public repository with its own token, but not of a private one. So the repositories can't see a private repository's jobs: keep its hours apart from the others, with an empty hour after its block for late cron runs.

Its passes per day are its hours divided by its slices, and it needs at least as many hours as slices. For example, `"hours": "1,6,11", "slices": 1` runs every case three times a day. A deferred hour postpones that slice, so give it a spare hour if every case must run each day.

The check protects the rotation from other jobs, not the other way round. A pull request gate that uses the same profile should run the same check before it starts (`node .github/scripts/agent-evals/cli.mjs gate`, with `PROFILE`, `EVAL_RATE_LIMITED_PROFILES` and `GITHUB_TOKEN` set). Otherwise a gate that starts after a slice's check runs alongside the slice. Two profile names for the same model and account are not matched, so give each such model one profile name.

### Calling it

```yaml
name: Agent evals rotation

on:
  schedule:
    - cron: "11 * * * *" # hourly, away from the top of the hour
  workflow_dispatch:
    inputs:
      hour:
        description: Run as this UTC hour (0-23); empty uses the clock
        default: ""
      only-profiles:
        description: Only these profiles (comma-separated); empty means all
        default: ""

permissions: {}

concurrency:
  group: agent-evals-rotation
  cancel-in-progress: false

jobs:
  rotation:
    uses: HaikeiLabs/github-workflows/.github/workflows/agent-evals-rotation.yml@<sha>
    permissions:
      contents: read
      actions: read
      issues: write
      id-token: write
    with:
      workflows-ref: <sha> # the same SHA as in uses
      kind: agent
      suites: evals/suites/*.json
      profiles: '["kei-fast-model", "kei-rate-limited-model"]'
      rate-limited-profiles: '{"kei-rate-limited-model": {"hours": "1,6,11", "watch": ["<owner>/<other-repo>"]}}'
      runners: '{"*": "<eval-runner-label>"}'
      grader-repository: HaikeiLabs/agentware
      grader-ref: <grader commit sha>
      agent-extras: evals,aws
      oidc-profiles: kei-*
      oidc-environment: <environment>
      aws-role-arn: ${{ vars.<ROLE_ARN_VARIABLE> }}
      kei-runtime-secret-id: <secret id of the Kei runtime credential>
      kei-control-plane-url: <Kei runtime control plane URL>
      hour: ${{ inputs.hour }}
      only-profiles: ${{ inputs.only-profiles }}
```

Keep the `concurrency` block: it runs one rotation at a time, so two runs never take the same slice or open two issues. Slice jobs run on Linux runners with bash 4 or later.

Pin both `uses` and `workflows-ref` to the same commit SHA. Pin `grader-ref` to a commit SHA too. To try one slice by hand, run the workflow with `hour` set to one of a rate-limited profile's hours and `only-profiles` set to that profile.

The rotation only runs on `schedule` and `workflow_dispatch`, so only the default branch's code reaches your eval runners. Keep a pull request gate for changes, and don't call the rotation from `pull_request_target`.

Tests: `node --test 'tests/agent-evals/*.test.mjs'`.

## Agent evals: re-run lost shards

`agent-evals-rerun-lost.yml` re-runs an agent-evals run once when one of its eval shards lost its self-hosted runner, so a Spot reclaim or a killed runner does not turn the gate red. It looks at the run that just completed. If the run failed, this was its first attempt, and at least one `eval (...)` job failed because its runner died, it re-runs the failed jobs. A job counts as lost when GitHub annotated it "lost communication with the server" or "received a shutdown signal", or its step ended on exit 130 or 143 without a job timeout. A score failure never triggers a re-run, and a second attempt is never re-run.

"Re-run failed jobs" also re-runs the shards that failed on a score. The agent-evals shard job must therefore reuse the result a shard recorded in an earlier attempt instead of running it again (the "Reuse this shard's earlier result" step in HaikeiLabs/kei `docs/agent-evals/agent-evals.template.yaml`). Only the shards that recorded nothing run again, and a score failure stays a failure.

```yaml
name: Agent evals re-run lost shards

on:
  workflow_run:
    workflows: ["Agent evals"] # the name: of the agent-evals workflow
    types: [completed]

permissions: {}

jobs:
  rerun-lost:
    if: github.event.workflow_run.conclusion == 'failure' && github.event.workflow_run.run_attempt == 1
    uses: HaikeiLabs/github-workflows/.github/workflows/agent-evals-rerun-lost.yml@<sha>
    permissions:
      actions: write
      checks: read
    with:
      workflows-ref: <sha> # the same SHA as in uses
```

`workflow_run` always runs the default branch's copy of this workflow, and the job runs no repository code and holds no secret.
