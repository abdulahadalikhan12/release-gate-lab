import { evaluatePromotion } from "./core.mjs";

const byId = (id) => document.getElementById(id);
const reportElement = byId("report");
const select = byId("samples");
const input = byId("manifest-file");
const download = byId("export");
const feedback = byId("feedback");
const sources = {
  blocked: { file: "promotion-blocked.json", label: "Synthetic · slice regression" },
  pass: { file: "promotion-pass.json", label: "Synthetic · within policy" },
};
const maxFileBytes = 2 * 1024 * 1024;
let current;
let run = 0;

function tag(name, text, className) {
  const element = document.createElement(name);
  if (text !== undefined) element.textContent = text;
  if (className) element.className = className;
  return element;
}

function pill(passed) {
  return tag("span", passed ? "PASS" : "BLOCK", passed ? "pill" : "pill fail");
}

const percentage = (value) => typeof value === "number" ? `${(100 * value).toFixed(1)}%` : "—";
function valueText(value) {
  if (value === null || value === undefined) return "Unavailable";
  return typeof value === "number" ? Intl.NumberFormat("en", { maximumFractionDigits: 4 }).format(value) : String(value);
}

function signed(value) {
  if (typeof value !== "number") return "—";
  return `${value > 0 ? "+" : ""}${valueText(value)}`;
}

function metric(label, value, description) {
  const article = tag("article", undefined, "metric");
  article.append(tag("span", label, "field-label"), tag("strong", value), tag("small", description));
  return article;
}

function updateGates() {
  if (!current) return;
  const filter = byId("filter").value;
  const relevant = allGates(current).filter((gate) =>
    filter === "all" || gate.passed === (filter === "passed"));
  const rows = relevant.map((gate) => {
    const item = tag("li");
    const disclosure = tag("details");
    const heading = tag("summary");
    heading.append(tag("strong", gate.metric), tag("span", gate.sliceId ?? "Global", "gate-scope"), pill(gate.passed));
    const detail = tag("p", `Actual ${valueText(gate.actual)} · Rule ${gate.operator} ${valueText(gate.threshold)}`, "gate-detail");
    disclosure.append(heading, detail);
    item.append(disclosure);
    return item;
  });
  byId("gates").replaceChildren(...(rows.length ? rows : [tag("li", "No checks match this filter.", "empty")]));
}

function allGates(report) {
  return [...report.gates, ...report.slices.flatMap((slice) => slice.gates)];
}

function render() {
  const report = current;
  const gates = allGates(report);
  const allowed = report.decision === "PROMOTE";
  const failed = gates.filter((gate) => !gate.passed);
  const blockedSlices = report.slices.filter((slice) => slice.decision === "BLOCK");
  byId("headline").dataset.state = report.decision.toLowerCase();
  byId("decision-heading").textContent = allowed ? "Candidate passes policy" : "Candidate blocked";
  byId("decision-detail").textContent = allowed
    ? `All ${gates.length} checks passed for ${report.projectId}.`
    : `${failed.length} of ${gates.length} checks failed for ${report.projectId}.`;
  byId("baseline").textContent = report.cohort.baseline?.version ?? "—";
  byId("candidate").textContent = report.cohort.candidate?.version ?? "—";
  byId("summary").replaceChildren(
    metric("Paired coverage", percentage(report.coverage.rate), `${report.coverage.matchedPairs} / ${report.coverage.expectedPairs} complete pairs`),
    metric("Mean token change", signed(report.metrics.meanTokenRegression), "Candidate minus baseline"),
    metric("Policy checks", `${gates.length - failed.length} / ${gates.length}`, "Checks passed"),
    metric("Blocked slices", `${blockedSlices.length} / ${report.slices.length}`, "Slices with a failed check"),
  );
  byId("slice-rows").replaceChildren(...report.slices.map((slice) => {
    const row = tag("tr");
    const header = tag("th", slice.id);
    header.scope = "row";
    const verdict = tag("td");
    verdict.append(pill(slice.decision === "PASS"));
    const checks = slice.gates.filter((gate) => gate.passed).length;
    const comparison = tag("td", undefined, "slice-metrics");
    comparison.append(
      tag("strong", `${signed(slice.metrics.meanTokenRegression)} mean tokens`),
      tag("small", `${signed(slice.metrics.meanLatencyRegressionMs)} ms mean latency`),
    );
    row.append(header, verdict, tag("td", percentage(slice.coverage.rate)), comparison, tag("td", `${checks} / ${slice.gates.length} passed`));
    return row;
  }));
  byId("manifest-hash").textContent = report.receipts.manifestSha256;
  byId("report-hash").textContent = report.receipts.reportSha256;
  byId("validation").textContent = JSON.stringify(report.validation, null, 2);
  byId("filter").value = "all";
  updateGates();
  reportElement.hidden = false;
  download.disabled = false;
}

async function evaluate(loadManifest, label) {
  const attempt = ++run;
  reportElement.hidden = true;
  download.disabled = true;
  byId("current-input").textContent = label;
  feedback.textContent = "Evaluating manifest…";
  try {
    const manifest = await loadManifest();
    const result = await evaluatePromotion(manifest);
    if (attempt !== run) return;
    current = result;
    render();
    feedback.textContent = "";
  } catch (error) {
    if (attempt !== run) return;
    current = undefined;
    feedback.textContent = `Could not evaluate the manifest. ${error.message}`;
  }
}

function loadSample() {
  const sample = sources[select.value];
  return evaluate(async () => {
    const response = await fetch(new URL(`./fixtures/${sample.file}`, import.meta.url));
    if (!response.ok) throw new Error(`The fixture returned HTTP ${response.status}.`);
    return response.json();
  }, sample.label);
}

select.addEventListener("change", loadSample);
input.addEventListener("change", () => {
  const file = input.files?.[0];
  input.value = "";
  if (!file) return;
  evaluate(async () => {
    if (file.size > maxFileBytes) throw new Error("Choose a JSON file of 2 MB or smaller.");
    return JSON.parse(await file.text());
  }, file.name);
  select.value = "";
});
byId("filter").addEventListener("change", updateGates);
download.addEventListener("click", () => {
  if (!current) return;
  const url = URL.createObjectURL(new Blob([JSON.stringify(current, null, 2) + "\n"], { type: "application/json" }));
  const anchor = tag("a");
  anchor.href = url;
  anchor.download = "release-gate-report.json";
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
for (const anchor of document.querySelectorAll("nav a")) {
  anchor.addEventListener("click", () => {
    for (const link of document.querySelectorAll("nav a")) link.removeAttribute("aria-current");
    anchor.setAttribute("aria-current", "location");
  });
}

await loadSample();
