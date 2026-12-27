import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { evaluatePromotion } from "./core.mjs";

const usage = `Release Gate Lab

  node cli.mjs evaluate MANIFEST.json [--database FILE] [--summary]
  node cli.mjs history --database FILE
  node cli.mjs verify RECEIPT --database FILE
  node cli.mjs review RECEIPT --database FILE --disposition approve|reject --reviewer NAME --note TEXT

Exit codes for evaluate: 0 PROMOTE, 1 BLOCK, 2 invalid command or unreadable manifest.
`;

function summary(report) {
  const gates = [...report.gates, ...report.slices.flatMap((slice) => slice.gates)];
  return [
    `Decision: ${report.decision}`,
    `Project: ${report.projectId}`,
    `Receipt: ${report.receipts.reportSha256}`,
    ...gates.map(gate =>
      `  ${gate.passed ? "PASS" : "FAIL"} ${gate.sliceId ?? "global"} / ${gate.metric}: ${gate.actual ?? "unavailable"} ${gate.operator} ${gate.threshold}`),
  ].join("\n");
}

async function run() {
  const { positionals, values } = parseArgs({
    allowPositionals: true,
    options: {
      database: { type: "string" },
      summary: { type: "boolean" },
      disposition: { type: "string" },
      reviewer: { type: "string" },
      note: { type: "string" },
      help: { type: "boolean" },
    },
  });
  const [action, subject] = positionals;
  if (values.help) {
    console.log(usage);
    return 0;
  }
  const expected = { evaluate: 2, history: 1, verify: 2, review: 2 };
  if (!Object.hasOwn(expected, action) || positionals.length !== expected[action]) {
    throw new Error(usage);
  }
  if (action !== "evaluate" && !values.database) throw new Error("This action requires --database FILE");

  let ledger;
  try {
    if (values.database) {
      const { ReleaseLedger } = await import("./ledger.mjs");
      ledger = new ReleaseLedger(values.database);
    }
    if (action === "evaluate") {
      const manifest = JSON.parse(await readFile(subject, "utf8"));
      const result = await (ledger ? ledger.record(manifest) : evaluatePromotion(manifest));
      console.log(values.summary ? summary(result) : JSON.stringify(result, null, 2));
      return result.decision === "PROMOTE" ? 0 : 1;
    }
    if (action === "verify") {
      const result = await ledger.verify(subject);
      console.log(JSON.stringify(result, null, 2));
      return result.consistent ? 0 : 1;
    }
    const result = action === "history"
      ? ledger.history()
      : ledger.review(subject, values.disposition, values.reviewer, values.note);
    console.log(JSON.stringify(result, null, 2));
    return 0;
  } finally {
    ledger?.close();
  }
}

try {
  process.exitCode = await run();
} catch (error) {
  console.error(error.message);
  process.exitCode = 2;
}
