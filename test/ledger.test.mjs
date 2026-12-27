import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmdirSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReleaseLedger } from "../ledger.mjs";

const fixture = (name) => JSON.parse(readFileSync(new URL(`../fixtures/promotion-${name}.json`, import.meta.url), "utf8"));

test("evaluation receipts are stable across connections and reviews are idempotent", async () => {
  const directory = mkdtempSync(join(tmpdir(), "release-gate-"));
  const database = join(directory, "releases.sqlite");
  const first = new ReleaseLedger(database);
  try {
    const accepted = await first.record(fixture("pass"));
    const receipt = accepted.receipts.reportSha256;
    assert.equal(accepted.decision, "PROMOTE");
    const second = new ReleaseLedger(database);
    try {
      const retry = await second.record(fixture("pass"));
      assert.equal(retry.receipts.reportSha256, receipt);
      assert.equal(second.history().length, 1);
      assert.deepEqual(await second.verify(receipt), { receipt, consistent: true });
      const approval = first.review(receipt, "approve", "Sam Reviewer", "Reviewed the matched cohort");
      assert.deepEqual(second.review(receipt, "approve", "Sam Reviewer", "Reviewed the matched cohort"), approval);
      assert.throws(() => second.review(receipt, "reject", "Sam Reviewer", "Changed my mind"), /immutable/);
    } finally {
      second.close();
    }
  } finally {
    first.close();
    rmSync(database, { force: true });
    rmdirSync(directory);
  }
});

test("blocked evaluations reject approval and raw writes cannot rewrite a receipt", async () => {
  const directory = mkdtempSync(join(tmpdir(), "release-gate-"));
  const database = join(directory, "releases.sqlite");
  const ledger = new ReleaseLedger(database);
  try {
    const blocked = await ledger.record(fixture("blocked"));
    assert.equal(blocked.decision, "BLOCK");
    const receipt = blocked.receipts.reportSha256;
    assert.throws(() => ledger.review(receipt, "approve", "Sam Reviewer", "Reviewed"), /cannot be approved/);
    const raw = new DatabaseSync(database, { enableForeignKeyConstraints: true });
    try {
      assert.throws(() => raw.exec("UPDATE evaluations SET decision = 'PROMOTE'"), /append-only/);
      assert.throws(() => raw.prepare("INSERT INTO decisions (receipt, disposition, reviewer, note) VALUES (?, 'approve', 'Sam', 'Review')").run(receipt), /cannot be approved/);
    } finally {
      raw.close();
    }
    assert.equal(ledger.review(receipt, "reject", "Sam Reviewer", "Slice failed").disposition, "reject");
  } finally {
    ledger.close();
    rmSync(database, { force: true });
    rmdirSync(directory);
  }
});
