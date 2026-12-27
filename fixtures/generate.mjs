import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { traceDigest } from '../core.mjs';

const fixtureDirectory = fileURLToPath(new URL('.', import.meta.url));
const scenarios = [
  { id: 'catalog-lookup', replicateIds: ['rep-01', 'rep-02', 'rep-03', 'rep-04'] },
  { id: 'invoice-summary', replicateIds: ['rep-01', 'rep-02', 'rep-03', 'rep-04'] },
  { id: 'policy-routing', replicateIds: ['rep-01', 'rep-02', 'rep-03', 'rep-04'] },
  { id: 'exception-triage', replicateIds: ['rep-01', 'rep-02', 'rep-03', 'rep-04'] },
];
const scenarioData = new Map([
  ['catalog-lookup', { latencyMs: 390, tokens: 350 }],
  ['invoice-summary', { latencyMs: 510, tokens: 470 }],
  ['policy-routing', { latencyMs: 640, tokens: 430 }],
  ['exception-triage', { latencyMs: 720, tokens: 620 }],
]);
const replicateOffsets = [0, 12, 24, 36];
const baselineArmId = 'arm-cedar';
const candidateArmId = 'arm-cobalt';

function manifestBase() {
  return {
    schemaVersion: 'release-gate-manifest/v1',
    project: { id: 'workflow-cost-release' },
    cohort: {
      arms: [
        { id: baselineArmId, version: '1.7.2' },
        { id: candidateArmId, version: '1.8.0-rc1' },
      ],
      baselineArmId,
      candidateArmId,
    },
    scenarios,
    policy: {
      minCoverageRate: 0.9,
      maxMissingPairs: 2,
      maxDuplicatePairs: 0,
      maxInvalidTraces: 0,
      slices: [
        {
          id: 'retrieval-and-summary',
          scenarioIds: ['catalog-lookup', 'invoice-summary'],
          minCoverageRate: 0.75,
          budget: {
            maxFailureRate: 0,
            maxP95LatencyMs: 800,
            maxMeanLatencyRegressionMs: 100,
            maxOutcomeRegressionRate: 0,
            maxMeanTokens: 500,
            maxMeanTokenRegression: 0,
          },
        },
        {
          id: 'routing-and-escalation',
          scenarioIds: ['policy-routing', 'exception-triage'],
          minCoverageRate: 0.75,
          budget: {
            maxFailureRate: 0,
            maxP95LatencyMs: 950,
            maxMeanLatencyRegressionMs: 100,
            maxOutcomeRegressionRate: 0,
            maxMeanTokens: 600,
            maxMeanTokenRegression: 0,
          },
        },
      ],
    },
    traces: [],
  };
}

async function addTrace(manifest, {
  traceId,
  armId,
  scenarioId,
  replicateId,
  status = 'complete',
  metrics = null,
  badDigest = false,
}) {
  const trace = {
    traceId,
    armId,
    scenarioId,
    replicateId,
    status,
    ...(status === 'complete' ? { metrics } : { metrics: null }),
    evidence: { artifactId: `offline-trace/${traceId}`, digest: '' },
  };
  trace.evidence.digest = badDigest ? `sha256:${'0'.repeat(64)}` : await traceDigest(trace);
  manifest.traces.push(trace);
}

async function completeCohort({ blocked }) {
  const manifest = manifestBase();
  let traceNumber = 0;
  for (const scenario of scenarios) {
    const base = scenarioData.get(scenario.id);
    for (const [index, replicateId] of scenario.replicateIds.entries()) {
      const offset = replicateOffsets[index];
      const baselineMetrics = {
        latencyMs: base.latencyMs + offset,
        tokens: base.tokens + index * 8,
        success: true,
      };
      const candidateMetrics = {
        latencyMs: base.latencyMs - 24 + offset,
        tokens: base.tokens + (
          blocked && scenario.id === 'exception-triage' ? 200
            : blocked && ['catalog-lookup', 'invoice-summary'].includes(scenario.id) ? -120
              : -42
        ) + index * 4,
        success: !(blocked && scenario.id === 'exception-triage' && replicateId === 'rep-04'),
      };
      const quarantineCandidate = blocked && scenario.id === 'exception-triage' && replicateId === 'rep-03';
      const badCandidateDigest = blocked && scenario.id === 'policy-routing' && replicateId === 'rep-02';
      await addTrace(manifest, {
        traceId: `trace-${String(++traceNumber).padStart(3, '0')}`,
        armId: baselineArmId,
        scenarioId: scenario.id,
        replicateId,
        metrics: baselineMetrics,
      });
      await addTrace(manifest, {
        traceId: `trace-${String(++traceNumber).padStart(3, '0')}`,
        armId: candidateArmId,
        scenarioId: scenario.id,
        replicateId,
        status: quarantineCandidate ? 'quarantined' : 'complete',
        metrics: quarantineCandidate ? null : candidateMetrics,
        badDigest: badCandidateDigest,
      });
      if (blocked && scenario.id === 'invoice-summary' && replicateId === 'rep-04') {
        await addTrace(manifest, {
          traceId: `trace-${String(++traceNumber).padStart(3, '0')}`,
          armId: baselineArmId,
          scenarioId: scenario.id,
          replicateId,
          metrics: { ...baselineMetrics, latencyMs: baselineMetrics.latencyMs + 2 },
        });
      }
    }
  }
  return manifest;
}

const pass = await completeCohort({ blocked: false });
const blocked = await completeCohort({ blocked: true });
await writeFile(resolve(fixtureDirectory, 'promotion-pass.json'), `${JSON.stringify(pass, null, 2)}\n`, 'utf8');
await writeFile(resolve(fixtureDirectory, 'promotion-blocked.json'), `${JSON.stringify(blocked, null, 2)}\n`, 'utf8');
