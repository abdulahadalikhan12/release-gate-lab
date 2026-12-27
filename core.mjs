const MANIFEST_SCHEMA = 'release-gate-manifest/v1';
const REPORT_SCHEMA = 'release-gate-report/v1';
const MAX_SLICES = 100;
const MAX_SCENARIOS = 500;
const MAX_REPLICATES_PER_SCENARIO = 100;
const MAX_TRACES = 100_000;
const MAX_EXPECTED_PAIRS = 50_000;
const MAX_ID_LENGTH = 128;

const ALLOWED_BUDGETS = new Set([
  'maxFailureRate',
  'maxP95LatencyMs',
  'maxMeanLatencyRegressionMs',
  'maxOutcomeRegressionRate',
  'maxMeanTokens',
  'maxMeanTokenRegression',
]);

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isId(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_ID_LENGTH
    && value.trim() === value
    && /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(value);
}

function canonicalize(value, seen = new Set()) {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Only finite numbers can be canonicalized');
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    if (seen.has(value)) throw new TypeError('Cyclic data cannot be canonicalized');
    seen.add(value);
    const result = `[${value.map((item) => canonicalize(item, seen)).join(',')}]`;
    seen.delete(value);
    return result;
  }
  if (isRecord(value)) {
    if (seen.has(value)) throw new TypeError('Cyclic data cannot be canonicalized');
    seen.add(value);
    const keys = Object.keys(value).sort();
    const fields = keys.map((key) => {
      if (value[key] === undefined) throw new TypeError('Undefined values cannot be canonicalized');
      return `${JSON.stringify(key)}:${canonicalize(value[key], seen)}`;
    });
    seen.delete(value);
    return `{${fields.join(',')}}`;
  }
  throw new TypeError('Only JSON-compatible data can be canonicalized');
}

function bytesToHex(bytes) {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function sha256(text) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof TextEncoder === 'undefined') {
    throw new Error('Web Crypto SHA-256 is unavailable in this runtime');
  }
  const bytes = new TextEncoder().encode(text);
  const digest = await subtle.digest('SHA-256', bytes);
  return `sha256:${bytesToHex(new Uint8Array(digest))}`;
}

function traceCore(trace) {
  if (!isRecord(trace)) throw new TypeError('trace must be an object');
  return {
    traceId: trace.traceId,
    armId: trace.armId,
    scenarioId: trace.scenarioId,
    replicateId: trace.replicateId,
    status: trace.status,
    metrics: trace.metrics ?? null,
    artifactId: trace.evidence?.artifactId ?? null,
  };
}

/** Return the SHA-256 receipt for a trace's immutable structured fields. */
export async function traceDigest(trace) {
  return sha256(canonicalize(traceCore(trace)));
}

function finding(code, path, message, traceId = null) {
  return { code, path, message, ...(traceId ? { traceId } : {}) };
}

function numberInRange(value, minimum, maximum) {
  return typeof value === 'number' && Number.isFinite(value) && value >= minimum && value <= maximum;
}

function mean(values) {
  if (values.length === 0) return null;
  return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function p95(values) {
  if (values.length === 0) return null;
  const sorted = values.slice().sort((left, right) => left - right);
  return sorted[Math.ceil(sorted.length * 0.95) - 1];
}

function closeNumber(value, digits = 6) {
  if (value === null || !Number.isFinite(value)) return value;
  const factor = 10 ** digits;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function makeGate({ id, scope, sliceId, metric, operator, threshold, actual }) {
  const passed = actual !== null && (operator === '>='
    ? actual >= threshold
    : operator === '<='
      ? actual <= threshold
      : operator === '=='
        ? actual === threshold
        : false);
  return {
    id,
    scope,
    ...(sliceId ? { sliceId } : {}),
    metric,
    operator,
    threshold,
    actual,
    passed,
  };
}

function slotKey(scenarioId, replicateId) {
  return `${scenarioId}\u0000${replicateId}`;
}

function armSlotKey(armId, scenarioId, replicateId) {
  return `${armId}\u0000${scenarioId}\u0000${replicateId}`;
}

function emptyArmCoverage(expected) {
  return { expected, complete: 0, missing: 0, duplicate: 0, quarantined: 0, invalid: 0 };
}

function aggregateMetrics(pairs) {
  if (pairs.length === 0) {
    return {
      matchedPairCount: 0,
      baseline: { meanLatencyMs: null, p95LatencyMs: null, meanTokens: null, failureRate: null },
      candidate: { meanLatencyMs: null, p95LatencyMs: null, meanTokens: null, failureRate: null },
      meanLatencyRegressionMs: null,
      outcomeRegressionRate: null,
      meanTokenRegression: null,
      meanTokenSavings: null,
    };
  }
  const baselineLatencies = pairs.map((pair) => pair.baseline.metrics.latencyMs);
  const candidateLatencies = pairs.map((pair) => pair.candidate.metrics.latencyMs);
  const baselineTokens = pairs.map((pair) => pair.baseline.metrics.tokens);
  const candidateTokens = pairs.map((pair) => pair.candidate.metrics.tokens);
  const baselineFailures = pairs.filter((pair) => !pair.baseline.metrics.success).length;
  const candidateFailures = pairs.filter((pair) => !pair.candidate.metrics.success).length;
  const regressions = pairs.filter((pair) => pair.baseline.metrics.success && !pair.candidate.metrics.success).length;
  return {
    matchedPairCount: pairs.length,
    baseline: {
      meanLatencyMs: closeNumber(mean(baselineLatencies)),
      p95LatencyMs: p95(baselineLatencies),
      meanTokens: closeNumber(mean(baselineTokens)),
      failureRate: closeNumber(baselineFailures / pairs.length),
    },
    candidate: {
      meanLatencyMs: closeNumber(mean(candidateLatencies)),
      p95LatencyMs: p95(candidateLatencies),
      meanTokens: closeNumber(mean(candidateTokens)),
      failureRate: closeNumber(candidateFailures / pairs.length),
    },
    meanLatencyRegressionMs: closeNumber(mean(pairs.map((pair) => pair.candidate.metrics.latencyMs - pair.baseline.metrics.latencyMs))),
    outcomeRegressionRate: closeNumber(regressions / pairs.length),
    meanTokenRegression: closeNumber(mean(pairs.map((pair) => pair.candidate.metrics.tokens - pair.baseline.metrics.tokens))),
    meanTokenSavings: closeNumber(mean(pairs.map((pair) => pair.baseline.metrics.tokens - pair.candidate.metrics.tokens))),
  };
}

function resolveSlot(entries) {
  if (entries.length === 0) return { state: 'missing', trace: null };
  if (entries.length > 1) return { state: 'duplicate', trace: null };
  const entry = entries[0];
  if (!entry.valid) return { state: 'invalid', trace: null };
  if (entry.trace.status === 'quarantined') return { state: 'quarantined', trace: null };
  return { state: 'complete', trace: entry.trace };
}

function summarizeCoverage(expectedSlots, slotStates, baselineArmId, candidateArmId) {
  const baseline = emptyArmCoverage(expectedSlots.length);
  const candidate = emptyArmCoverage(expectedSlots.length);
  const pairs = [];
  let duplicatePairs = 0;
  let quarantinedPairs = 0;
  let invalidPairs = 0;
  let missingPairs = 0;

  for (const slot of expectedSlots) {
    const baselineState = slotStates.get(armSlotKey(baselineArmId, slot.scenarioId, slot.replicateId)) ?? { state: 'missing', trace: null };
    const candidateState = slotStates.get(armSlotKey(candidateArmId, slot.scenarioId, slot.replicateId)) ?? { state: 'missing', trace: null };
    baseline[baselineState.state] += 1;
    candidate[candidateState.state] += 1;
    if (baselineState.state === 'complete' && candidateState.state === 'complete') {
      pairs.push({
        scenarioId: slot.scenarioId,
        replicateId: slot.replicateId,
        baseline: baselineState.trace,
        candidate: candidateState.trace,
      });
    } else {
      if (baselineState.state === 'duplicate' || candidateState.state === 'duplicate') duplicatePairs += 1;
      if (baselineState.state === 'quarantined' || candidateState.state === 'quarantined') quarantinedPairs += 1;
      if (baselineState.state === 'invalid' || candidateState.state === 'invalid') invalidPairs += 1;
      if (baselineState.state === 'missing' || candidateState.state === 'missing') missingPairs += 1;
    }
  }
  return {
    coverage: {
      expectedPairs: expectedSlots.length,
      matchedPairs: pairs.length,
      unmatchedPairs: expectedSlots.length - pairs.length,
      rate: expectedSlots.length === 0 ? null : closeNumber(pairs.length / expectedSlots.length),
      missingPairs,
      duplicatePairs,
      quarantinedPairs,
      invalidPairs,
      byArm: { baseline, candidate },
    },
    pairs,
  };
}

function parseManifest(manifest, findings) {
  const result = {
    projectId: isRecord(manifest.project) && isId(manifest.project.id) ? manifest.project.id : 'unknown-project',
    arms: [],
    baselineArmId: null,
    candidateArmId: null,
    scenarios: [],
    policy: { minCoverageRate: 1, maxMissingPairs: null, maxDuplicatePairs: 0, maxInvalidTraces: 0, slices: [] },
    rawTraces: [],
  };

  if (manifest.schemaVersion !== MANIFEST_SCHEMA) {
    findings.push(finding('unsupported_schema', 'schemaVersion', `Expected ${MANIFEST_SCHEMA}.`));
  }
  if (!isRecord(manifest.project) || !isId(manifest.project.id)) {
    findings.push(finding('invalid_project_id', 'project.id', 'project.id must be a short stable identifier.'));
  }
  const cohort = manifest.cohort;
  if (!isRecord(cohort) || !Array.isArray(cohort.arms)) {
    findings.push(finding('invalid_cohort', 'cohort', 'cohort.arms must list exactly two opaque arms.'));
  } else {
    if (cohort.arms.length !== 2) findings.push(finding('invalid_arm_count', 'cohort.arms', 'Exactly two arms are required.'));
    const seenArmIds = new Set();
    for (const [index, arm] of cohort.arms.entries()) {
      if (!isRecord(arm) || !isId(arm.id) || !isId(arm.version)) {
        findings.push(finding('invalid_arm', `cohort.arms[${index}]`, 'Each arm needs valid id and version identifiers.'));
        continue;
      }
      if (seenArmIds.has(arm.id)) findings.push(finding('duplicate_arm_id', `cohort.arms[${index}].id`, 'Arm ids must be unique.'));
      seenArmIds.add(arm.id);
      result.arms.push({ id: arm.id, version: arm.version });
    }
    if (!isId(cohort.baselineArmId) || !seenArmIds.has(cohort.baselineArmId)) {
      findings.push(finding('invalid_baseline_arm', 'cohort.baselineArmId', 'baselineArmId must identify one declared arm.'));
    } else result.baselineArmId = cohort.baselineArmId;
    if (!isId(cohort.candidateArmId) || !seenArmIds.has(cohort.candidateArmId)) {
      findings.push(finding('invalid_candidate_arm', 'cohort.candidateArmId', 'candidateArmId must identify one declared arm.'));
    } else result.candidateArmId = cohort.candidateArmId;
    if (result.baselineArmId && result.baselineArmId === result.candidateArmId) {
      findings.push(finding('same_cohort_arm', 'cohort', 'Baseline and candidate must be different arms.'));
    }
  }

  if (!Array.isArray(manifest.scenarios) || manifest.scenarios.length === 0 || manifest.scenarios.length > MAX_SCENARIOS) {
    findings.push(finding('invalid_scenarios', 'scenarios', `scenarios must contain 1 to ${MAX_SCENARIOS} entries.`));
  } else {
    const seenScenarioIds = new Set();
    for (const [index, scenario] of manifest.scenarios.entries()) {
      const path = `scenarios[${index}]`;
      if (!isRecord(scenario) || !isId(scenario.id) || !Array.isArray(scenario.replicateIds)
        || scenario.replicateIds.length === 0 || scenario.replicateIds.length > MAX_REPLICATES_PER_SCENARIO) {
        findings.push(finding('invalid_scenario', path, `Each scenario needs an id and 1 to ${MAX_REPLICATES_PER_SCENARIO} replicateIds.`));
        continue;
      }
      if (seenScenarioIds.has(scenario.id)) {
        findings.push(finding('duplicate_scenario_id', `${path}.id`, 'Scenario ids must be unique.'));
        continue;
      }
      seenScenarioIds.add(scenario.id);
      const replicateIds = [];
      const seenReplicateIds = new Set();
      for (const replicateId of scenario.replicateIds) {
        if (!isId(replicateId)) {
          findings.push(finding('invalid_replicate_id', `${path}.replicateIds`, 'Replicate ids must be stable identifiers.'));
          continue;
        }
        if (seenReplicateIds.has(replicateId)) {
          findings.push(finding('duplicate_replicate_id', `${path}.replicateIds`, 'Replicate ids must be unique within a scenario.'));
          continue;
        }
        seenReplicateIds.add(replicateId);
        replicateIds.push(replicateId);
      }
      if (replicateIds.length > 0) result.scenarios.push({ id: scenario.id, replicateIds });
    }
  }

  const policy = manifest.policy;
  if (!isRecord(policy)) {
    findings.push(finding('invalid_policy', 'policy', 'policy must be an object.'));
  } else {
    if (!numberInRange(policy.minCoverageRate, 0, 1)) {
      findings.push(finding('invalid_min_coverage', 'policy.minCoverageRate', 'minCoverageRate must be between 0 and 1.'));
    } else result.policy.minCoverageRate = policy.minCoverageRate;
    for (const [key, min, max, fallback] of [
      ['maxMissingPairs', 0, MAX_EXPECTED_PAIRS, null],
      ['maxDuplicatePairs', 0, MAX_EXPECTED_PAIRS, 0],
      ['maxInvalidTraces', 0, MAX_TRACES, 0],
    ]) {
      if (policy[key] === undefined) result.policy[key] = fallback;
      else if (!Number.isInteger(policy[key]) || policy[key] < min || policy[key] > max) {
        findings.push(finding(`invalid_${key}`, `policy.${key}`, `${key} must be an integer from ${min} to ${max}.`));
      } else result.policy[key] = policy[key];
    }
    if (!Array.isArray(policy.slices) || policy.slices.length === 0 || policy.slices.length > MAX_SLICES) {
      findings.push(finding('invalid_slices', 'policy.slices', `policy.slices must contain 1 to ${MAX_SLICES} entries.`));
    } else {
      const sliceIds = new Set();
      for (const [index, slice] of policy.slices.entries()) {
        const path = `policy.slices[${index}]`;
        if (!isRecord(slice) || !isId(slice.id) || !Array.isArray(slice.scenarioIds) || slice.scenarioIds.length === 0) {
          findings.push(finding('invalid_slice', path, 'Each slice needs an id and scenarioIds.'));
          continue;
        }
        if (sliceIds.has(slice.id)) {
          findings.push(finding('duplicate_slice_id', `${path}.id`, 'Slice ids must be unique.'));
          continue;
        }
        sliceIds.add(slice.id);
        const scenarioIds = [];
        const uniqueScenarioIds = new Set();
        for (const scenarioId of slice.scenarioIds) {
          if (!isId(scenarioId)) {
            findings.push(finding('invalid_slice_scenario_id', `${path}.scenarioIds`, 'Slice scenario ids must be identifiers.'));
            continue;
          }
          if (uniqueScenarioIds.has(scenarioId)) {
            findings.push(finding('duplicate_slice_scenario', `${path}.scenarioIds`, 'Scenario ids must be unique within a slice.'));
            continue;
          }
          uniqueScenarioIds.add(scenarioId);
          scenarioIds.push(scenarioId);
        }
        if (slice.minCoverageRate !== undefined && !numberInRange(slice.minCoverageRate, 0, 1)) {
          findings.push(finding('invalid_slice_coverage', `${path}.minCoverageRate`, 'minCoverageRate must be between 0 and 1.'));
        }
        const budget = isRecord(slice.budget) ? slice.budget : {};
        if (slice.budget !== undefined && !isRecord(slice.budget)) {
          findings.push(finding('invalid_slice_budget', `${path}.budget`, 'budget must be an object.'));
        }
        const cleanBudget = {};
        for (const key of Object.keys(budget)) {
          if (!ALLOWED_BUDGETS.has(key)) findings.push(finding('unknown_budget', `${path}.budget.${key}`, 'Budget name is not supported by this schema version.'));
        }
        for (const key of ALLOWED_BUDGETS) {
          if (budget[key] === undefined) continue;
          const range = key.endsWith('Rate') ? [0, 1]
            : key === 'maxMeanLatencyRegressionMs' ? [-10_000_000, 10_000_000]
              : key === 'maxMeanTokenRegression' ? [-1_000_000_000, 1_000_000_000]
                : [0, 1_000_000_000];
          if (!numberInRange(budget[key], range[0], range[1])) {
            findings.push(finding('invalid_budget_value', `${path}.budget.${key}`, `${key} must be a finite number from ${range[0]} to ${range[1]}.`));
          } else cleanBudget[key] = budget[key];
        }
        result.policy.slices.push({
          id: slice.id,
          scenarioIds,
          minCoverageRate: numberInRange(slice.minCoverageRate, 0, 1) ? slice.minCoverageRate : null,
          budget: cleanBudget,
        });
      }
    }
  }

  if (!Array.isArray(manifest.traces) || manifest.traces.length > MAX_TRACES) {
    findings.push(finding('invalid_traces', 'traces', `traces must be an array with at most ${MAX_TRACES} entries.`));
  } else result.rawTraces = manifest.traces;

  const scenarioIds = new Set(result.scenarios.map((scenario) => scenario.id));
  const slicedScenarioIds = new Set();
  for (const slice of result.policy.slices) {
    for (const scenarioId of slice.scenarioIds) {
      if (!scenarioIds.has(scenarioId)) findings.push(finding('unknown_slice_scenario', `policy.slices.${slice.id}`, `Unknown scenario id ${scenarioId}.`));
      else slicedScenarioIds.add(scenarioId);
    }
  }
  for (const scenarioId of scenarioIds) {
    if (!slicedScenarioIds.has(scenarioId)) {
      findings.push(finding('scenario_without_slice', 'policy.slices', `Scenario ${scenarioId} must belong to at least one budget slice.`));
    }
  }

  const expectedPairCount = result.scenarios.reduce((sum, scenario) => sum + scenario.replicateIds.length, 0);
  if (expectedPairCount > MAX_EXPECTED_PAIRS) {
    findings.push(finding('too_many_expected_pairs', 'scenarios', `Expected pair count exceeds ${MAX_EXPECTED_PAIRS}.`));
  }
  return result;
}

function validateMetrics(trace) {
  return isRecord(trace.metrics)
    && numberInRange(trace.metrics.latencyMs, 0, 10_000_000)
    && Number.isSafeInteger(trace.metrics.tokens)
    && trace.metrics.tokens >= 0
    && typeof trace.metrics.success === 'boolean';
}

function validateExpectedSlotTrace(trace, armIds, scenarioMap) {
  if (!isRecord(trace)) return { valid: false, reason: 'trace_not_object' };
  if (!isId(trace.traceId)) return { valid: false, reason: 'invalid_trace_id' };
  if (!isId(trace.armId) || !armIds.has(trace.armId)) return { valid: false, reason: 'unknown_arm' };
  if (!isId(trace.scenarioId) || !scenarioMap.has(trace.scenarioId)) return { valid: false, reason: 'unknown_scenario' };
  if (!isId(trace.replicateId) || !scenarioMap.get(trace.scenarioId).has(trace.replicateId)) return { valid: false, reason: 'unexpected_replicate' };
  if (trace.status !== 'complete' && trace.status !== 'quarantined') return { valid: false, reason: 'invalid_status' };
  if (trace.status === 'complete' && !validateMetrics(trace)) return { valid: false, reason: 'invalid_metrics' };
  if (trace.status === 'quarantined' && trace.metrics !== null && trace.metrics !== undefined) return { valid: false, reason: 'quarantined_trace_has_metrics' };
  if (!isRecord(trace.evidence) || !isId(trace.evidence.artifactId)
    || typeof trace.evidence.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(trace.evidence.digest)) {
    return { valid: false, reason: 'invalid_evidence_receipt' };
  }
  return { valid: true, reason: null };
}

async function checkTraceDigest(trace) {
  try {
    const expected = await traceDigest(trace);
    return { valid: trace.evidence?.digest === expected, expected };
  } catch {
    return { valid: false, expected: null };
  }
}

function makeSliceGates(slice, metrics, coverage, minCoverageRate) {
  const gates = [makeGate({
    id: `slice.${slice.id}.coverage.minimum_matched_pair_rate`,
    scope: 'slice', sliceId: slice.id, metric: 'coverage.rate', operator: '>=',
    threshold: minCoverageRate, actual: coverage.rate,
  })];
  const budgetMetrics = {
    maxFailureRate: ['candidate.failureRate', metrics.candidate.failureRate, '<='],
    maxP95LatencyMs: ['candidate.p95LatencyMs', metrics.candidate.p95LatencyMs, '<='],
    maxMeanLatencyRegressionMs: ['meanLatencyRegressionMs', metrics.meanLatencyRegressionMs, '<='],
    maxOutcomeRegressionRate: ['outcomeRegressionRate', metrics.outcomeRegressionRate, '<='],
    maxMeanTokens: ['candidate.meanTokens', metrics.candidate.meanTokens, '<='],
    maxMeanTokenRegression: ['meanTokenRegression', metrics.meanTokenRegression, '<='],
  };
  for (const [budgetKey, [metric, actual, operator]] of Object.entries(budgetMetrics)) {
    if (slice.budget[budgetKey] === undefined) continue;
    gates.push(makeGate({
      id: `slice.${slice.id}.budget.${budgetKey}`,
      scope: 'slice', sliceId: slice.id, metric, operator,
      threshold: slice.budget[budgetKey], actual,
    }));
  }
  return gates;
}

/**
 * Evaluate an offline recorded-trace promotion cohort. No clocks, random values,
 * network access, host-specific imports, or inferential tests are used.
 */
export async function evaluatePromotion(manifest) {
  if (!isRecord(manifest)) throw new TypeError('manifest must be a JSON object');
  const manifestSha256 = await sha256(canonicalize(manifest));
  const findings = [];
  const parsed = parseManifest(manifest, findings);
  const manifestFindingCount = findings.length;
  const armIds = new Set(parsed.arms.map((arm) => arm.id));
  const scenarioMap = new Map(parsed.scenarios.map((scenario) => [scenario.id, new Set(scenario.replicateIds)]));
  const expectedSlots = parsed.scenarios.flatMap((scenario) => scenario.replicateIds.map((replicateId) => ({
    scenarioId: scenario.id,
    replicateId,
  })));
  const traceIdCounts = new Map();
  for (const trace of parsed.rawTraces) {
    if (isRecord(trace) && isId(trace.traceId)) traceIdCounts.set(trace.traceId, (traceIdCounts.get(trace.traceId) ?? 0) + 1);
  }

  const receipts = [];
  const grouped = new Map();
  let invalidTraceCount = 0;
  let unexpectedTraceCount = 0;
  let verifiedTraceCount = 0;
  for (const [index, trace] of parsed.rawTraces.entries()) {
    const baseCheck = validateExpectedSlotTrace(trace, armIds, scenarioMap);
    const repeatedId = isRecord(trace) && isId(trace.traceId) && traceIdCounts.get(trace.traceId) > 1;
    let valid = baseCheck.valid && !repeatedId;
    let reason = repeatedId ? 'duplicate_trace_id' : baseCheck.reason;
    let verifiedDigest = false;
    let computedDigest = null;
    if (valid) {
      const digestCheck = await checkTraceDigest(trace);
      computedDigest = digestCheck.expected;
      verifiedDigest = digestCheck.valid;
      if (!digestCheck.valid) {
        valid = false;
        reason = 'digest_mismatch';
      }
    }
    if (valid) verifiedTraceCount += 1;
    else {
      invalidTraceCount += 1;
      if (['unknown_arm', 'unknown_scenario', 'unexpected_replicate'].includes(reason)) unexpectedTraceCount += 1;
      findings.push(finding(reason ?? 'invalid_trace', `traces[${index}]`, `Trace could not be accepted: ${reason ?? 'invalid trace'}.`, isRecord(trace) && isId(trace.traceId) ? trace.traceId : null));
    }
    const receipt = {
      traceId: isRecord(trace) && isId(trace.traceId) ? trace.traceId : `invalid-index-${index}`,
      integrity: valid ? 'verified' : 'failed',
      ...(isRecord(trace) && isId(trace.armId) ? { armId: trace.armId } : {}),
      ...(isRecord(trace) && isId(trace.scenarioId) ? { scenarioId: trace.scenarioId } : {}),
      ...(isRecord(trace) && isId(trace.replicateId) ? { replicateId: trace.replicateId } : {}),
      ...(typeof trace?.evidence?.digest === 'string' ? { suppliedDigest: trace.evidence.digest } : {}),
      ...(computedDigest ? { computedDigest } : {}),
      ...(reason ? { reason } : {}),
    };
    receipts.push(receipt);
    if (!isRecord(trace) || !isId(trace.armId) || !isId(trace.scenarioId) || !isId(trace.replicateId)) continue;
    const key = armSlotKey(trace.armId, trace.scenarioId, trace.replicateId);
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push({ trace, valid });
  }

  const slotStates = new Map();
  for (const arm of parsed.arms) {
    for (const slot of expectedSlots) {
      const key = armSlotKey(arm.id, slot.scenarioId, slot.replicateId);
      slotStates.set(key, resolveSlot(grouped.get(key) ?? []));
    }
  }
  const { coverage, pairs } = summarizeCoverage(expectedSlots, slotStates, parsed.baselineArmId, parsed.candidateArmId);
  const globalMetrics = aggregateMetrics(pairs);
  const globalGates = [];
  globalGates.push(makeGate({
    id: 'global.validation.no_blocking_findings', scope: 'global', metric: 'validation.findingCount',
    operator: '==', threshold: 0, actual: manifestFindingCount,
  }));
  globalGates.push(makeGate({
    id: 'global.evidence.invalid_trace_count', scope: 'global', metric: 'validation.invalidTraceCount',
    operator: '<=', threshold: parsed.policy.maxInvalidTraces, actual: invalidTraceCount,
  }));
  globalGates.push(makeGate({
    id: 'global.coverage.minimum_matched_pair_rate', scope: 'global', metric: 'coverage.rate',
    operator: '>=', threshold: parsed.policy.minCoverageRate, actual: coverage.rate,
  }));
  globalGates.push(makeGate({
    id: 'global.coverage.maximum_duplicate_pairs', scope: 'global', metric: 'coverage.duplicatePairs',
    operator: '<=', threshold: parsed.policy.maxDuplicatePairs, actual: coverage.duplicatePairs,
  }));
  if (parsed.policy.maxMissingPairs !== null) {
    globalGates.push(makeGate({
      id: 'global.coverage.maximum_missing_pairs', scope: 'global', metric: 'coverage.missingPairs',
      operator: '<=', threshold: parsed.policy.maxMissingPairs, actual: coverage.missingPairs,
    }));
  }
  const slices = [];
  const allSliceGates = [];
  for (const slice of parsed.policy.slices) {
    const scenarioIds = new Set(slice.scenarioIds);
    const sliceSlots = expectedSlots.filter((slot) => scenarioIds.has(slot.scenarioId));
    const sliceSummary = summarizeCoverage(sliceSlots, slotStates, parsed.baselineArmId, parsed.candidateArmId);
    const sliceMetrics = aggregateMetrics(sliceSummary.pairs);
    const sliceCoverageThreshold = slice.minCoverageRate ?? parsed.policy.minCoverageRate;
    const sliceGates = makeSliceGates(slice, sliceMetrics, sliceSummary.coverage, sliceCoverageThreshold);
    allSliceGates.push(...sliceGates);
    slices.push({
      id: slice.id,
      decision: sliceGates.every((gate) => gate.passed) ? 'PASS' : 'BLOCK',
      scenarioIds: slice.scenarioIds,
      coverage: sliceSummary.coverage,
      metrics: sliceMetrics,
      budget: slice.budget,
      gates: sliceGates,
    });
  }

  const armsById = new Map(parsed.arms.map((arm) => [arm.id, arm]));
  const baseline = parsed.baselineArmId ? armsById.get(parsed.baselineArmId) : undefined;
  const candidate = parsed.candidateArmId ? armsById.get(parsed.candidateArmId) : undefined;
  const report = {
    schemaVersion: REPORT_SCHEMA,
    decision: [...globalGates, ...allSliceGates].every((gate) => gate.passed) ? 'PROMOTE' : 'BLOCK',
    projectId: parsed.projectId,
    cohort: {
      baseline: baseline ? { armId: baseline.id, version: baseline.version } : null,
      candidate: candidate ? { armId: candidate.id, version: candidate.version } : null,
    },
    coverage,
    metrics: globalMetrics,
    validation: {
      validTraceCount: verifiedTraceCount,
      invalidTraceCount,
      unexpectedTraceCount,
      findingCount: findings.length,
      findings,
    },
    slices,
    gates: globalGates,
    receipts: {
      manifestSha256,
      traceReceipts: receipts,
      reportSha256: null,
    },
  };
  const hashableReport = {
    ...report,
    receipts: { ...report.receipts },
  };
  delete hashableReport.receipts.reportSha256;
  report.receipts.reportSha256 = await sha256(canonicalize(hashableReport));
  return report;
}

export { MANIFEST_SCHEMA, REPORT_SCHEMA };
