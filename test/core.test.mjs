import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { evaluatePromotion, traceDigest } from '../core.mjs';

const testDirectory = fileURLToPath(new URL('.', import.meta.url));
const fixtureDirectory = resolve(testDirectory, '..', 'fixtures');

async function readFixture(name) {
  return JSON.parse(await readFile(resolve(fixtureDirectory, name), 'utf8'));
}

test('the recorded good cohort promotes with paired, descriptive metrics', async () => {
  const manifest = await readFixture('promotion-pass.json');
  const report = await evaluatePromotion(manifest);

  assert.equal(report.schemaVersion, 'release-gate-report/v1');
  assert.equal(report.decision, 'PROMOTE');
  assert.equal(report.coverage.expectedPairs, 16);
  assert.equal(report.coverage.matchedPairs, 16);
  assert.equal(report.coverage.rate, 1);
  assert.equal(report.metrics.matchedPairCount, 16);
  assert.ok(report.metrics.meanTokenSavings > 0);
  assert.equal(report.validation.validTraceCount, 32);
  assert.equal(report.validation.invalidTraceCount, 0);
  assert.ok(report.gates.every((gate) => gate.scope === 'global'));
  assert.ok(report.gates.every((gate) => gate.passed));
  assert.ok(report.slices.every((slice) => slice.decision === 'PASS'));
  assert.equal(report.receipts.traceReceipts.length, 32);
  assert.match(report.receipts.manifestSha256, /^sha256:[a-f0-9]{64}$/);
  assert.match(report.receipts.reportSha256, /^sha256:[a-f0-9]{64}$/);
});

test('the blocked cohort exposes duplicate, quarantined, and invalid evidence coverage', async () => {
  const report = await evaluatePromotion(await readFixture('promotion-blocked.json'));

  assert.equal(report.decision, 'BLOCK');
  assert.equal(report.coverage.expectedPairs, 16);
  assert.equal(report.coverage.matchedPairs, 13);
  assert.equal(report.coverage.duplicatePairs, 1);
  assert.equal(report.coverage.quarantinedPairs, 1);
  assert.equal(report.coverage.invalidPairs, 1);
  assert.equal(report.coverage.missingPairs, 0);
  assert.equal(report.coverage.byArm.baseline.duplicate, 1);
  assert.equal(report.coverage.byArm.candidate.quarantined, 1);
  assert.equal(report.coverage.byArm.candidate.invalid, 1);
  assert.equal(report.validation.invalidTraceCount, 1);
  const routingSlice = report.slices.find((slice) => slice.id === 'routing-and-escalation');
  assert.equal(routingSlice.decision, 'BLOCK');
  assert.ok(routingSlice.gates.some((gate) => gate.id.endsWith('budget.maxMeanTokens') && !gate.passed));
  assert.ok(routingSlice.gates.some((gate) => gate.id.endsWith('budget.maxMeanTokenRegression') && !gate.passed));
  assert.ok(report.metrics.meanTokenSavings > 0);
  assert.ok(report.metrics.candidate.meanTokens < report.metrics.baseline.meanTokens);
  assert.ok(routingSlice.metrics.meanTokenSavings < 0);
  assert.deepEqual(Object.keys(report.metrics), Object.keys(routingSlice.metrics));
  assert.ok(report.gates.some((gate) => gate.id === 'global.coverage.maximum_duplicate_pairs' && !gate.passed));
  assert.ok(report.gates.some((gate) => gate.id === 'global.evidence.invalid_trace_count' && !gate.passed));
  const failedReceipt = report.receipts.traceReceipts.find((receipt) => receipt.reason === 'digest_mismatch');
  assert.equal(failedReceipt.integrity, 'failed');
  assert.match(failedReceipt.computedDigest, /^sha256:[a-f0-9]{64}$/);
});

test('a trace whose structured metrics change without a new digest is rejected', async () => {
  const manifest = await readFixture('promotion-pass.json');
  const trace = manifest.traces.find((item) => item.armId === manifest.cohort.candidateArmId);
  trace.metrics.tokens += 1;
  const report = await evaluatePromotion(manifest);

  assert.equal(report.decision, 'BLOCK');
  assert.equal(report.validation.invalidTraceCount, 1);
  assert.equal(report.coverage.invalidPairs, 1);
  assert.equal(report.coverage.matchedPairs, 15);
});

test('an allowed missing replicate still reports reduced coverage and local slice thresholds', async () => {
  const manifest = await readFixture('promotion-pass.json');
  manifest.traces = manifest.traces.filter((trace) => !(
    trace.armId === manifest.cohort.candidateArmId
    && trace.scenarioId === 'catalog-lookup'
    && trace.replicateId === 'rep-01'
  ));
  const report = await evaluatePromotion(manifest);

  assert.equal(report.decision, 'PROMOTE');
  assert.equal(report.coverage.matchedPairs, 15);
  assert.equal(report.coverage.missingPairs, 1);
  assert.equal(report.coverage.byArm.candidate.missing, 1);
  const slice = report.slices.find((item) => item.id === 'retrieval-and-summary');
  assert.equal(slice.coverage.rate, 0.875);
  assert.equal(slice.decision, 'PASS');
});

test('invalid manifests return a deterministic blocked report without throwing', async () => {
  const report = await evaluatePromotion({ schemaVersion: 'wrong-version' });
  const repeat = await evaluatePromotion({ schemaVersion: 'wrong-version' });

  assert.equal(report.decision, 'BLOCK');
  assert.ok(report.validation.findingCount > 0);
  assert.equal(report.receipts.reportSha256, repeat.receipts.reportSha256);
  assert.equal(report.gates.find((gate) => gate.id === 'global.validation.no_blocking_findings').passed, false);
});

test('trace receipts use stable SHA-256 canonicalization', async () => {
  const manifest = await readFixture('promotion-pass.json');
  const trace = manifest.traces[0];
  assert.equal(await traceDigest(trace), trace.evidence.digest);
  const reordered = {
    evidence: trace.evidence,
    metrics: { success: trace.metrics.success, tokens: trace.metrics.tokens, latencyMs: trace.metrics.latencyMs },
    replicateId: trace.replicateId,
    scenarioId: trace.scenarioId,
    status: trace.status,
    armId: trace.armId,
    traceId: trace.traceId,
  };
  assert.equal(await traceDigest(reordered), trace.evidence.digest);
  const repointed = {
    ...reordered,
    evidence: { ...reordered.evidence, artifactId: 'offline-trace/repointed' },
  };
  assert.notEqual(await traceDigest(repointed), trace.evidence.digest);
});
