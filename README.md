# Release Gate Lab

Evaluate recorded baseline and candidate traces before promoting an agent release. Pair runs on a declared scenario and replicate grid, apply quality, latency and token budgets by slice, and keep a replayable report for review.

[Open the browser demo](https://abdulahadalikhan12.github.io/release-gate-lab/)

![A synthetic release is blocked despite 33.7 fewer tokens on average, because routing uses 73 more tokens and an outcome regresses](docs/portfolio.png)

![Release Gate Lab workflow](https://img.shields.io/github/actions/workflow/status/abdulahadalikhan12/release-gate-lab/verify.yml?label=verification)

## Run it

Node.js 24 or newer. There are no npm packages to install.

```sh
npm test
npm run demo
node cli.mjs evaluate fixtures/promotion-pass.json --summary
node cli.mjs evaluate fixtures/promotion-blocked.json --summary
```

Open [localhost:8792](http://localhost:8792/) to inspect a fixture, import a manifest or export the same JSON report the CLI produces. The browser computes the report locally. The CLI can also persist evaluations and reviews in SQLite.

```sh
node cli.mjs evaluate fixtures/promotion-pass.json --database release.db --summary
node cli.mjs history --database release.db
node cli.mjs verify 'sha256:<report hash from evaluate>' --database release.db
node cli.mjs review 'sha256:<report hash from evaluate>' --database release.db --disposition approve --reviewer "Local reviewer" --note "Reviewed policy and trace coverage"
```

The evaluate command exits with 0 for `PROMOTE`, 1 for `BLOCK`, and 2 for unreadable JSON or invalid command usage. CI can use that exit status without parsing output. A blocked evaluation can be rejected. SQLite prevents approval of a blocked report and stores each review once per receipt.

## Manifest and decisions

- Declare arm IDs and versions, explicit scenarios and replicates, global minimum coverage, and a policy for each scenario slice. See the [passing manifest](fixtures/promotion-pass.json) for a complete example.
- Map each recorded run to an arm, scenario and replicate. A pair contributes metrics only when both records have valid evidence, are complete, and occur exactly once for their arm.
- Check each slice independently. Gates can bound candidate failure rate, p95 latency, mean paired latency change, outcome regression rate, mean tokens, and mean token change.
- Inspect unmatched pairs and validation findings alongside the metrics. An unavailable metric fails its gate. Coverage thresholds control how much missing evidence a policy tolerates.
- Recompute structured trace evidence with the exported `traceDigest(trace)` function. The report binds the normalized JSON manifest and its evidence with SHA-256 receipts.

## Worked example

The synthetic passing cohort has 16 complete pairs over four workflows. The blocked cohort has 13 valid pairs. A duplicate record, a quarantined run and a digest mismatch each exclude a pair. The candidate can spend fewer tokens overall while still using too many in routing and escalation, where one matched run also goes from successful to failed. Slice gates keep that regression visible.

## Scope

The fixtures are fictional. The metrics describe the supplied paired cohort. Choose a representative cohort and set thresholds before recording runs. For production integration, use your own trace collector, independent recorder authentication and an access-controlled store. Checksums detect differences in structured evidence. A privileged operator can replace an entire SQLite file, so keep audit snapshots outside the runner if that is in your threat model.

Released under the [MIT License](LICENSE).
