import { DatabaseSync } from "node:sqlite";
import { evaluatePromotion } from "./core.mjs";

const schema = `
  CREATE TABLE IF NOT EXISTS evaluations (
    receipt TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    decision TEXT NOT NULL CHECK (decision IN ('PROMOTE', 'BLOCK')),
    observed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    manifest TEXT NOT NULL CHECK (json_valid(manifest)),
    report TEXT NOT NULL CHECK (json_valid(report))
  ) STRICT;

  CREATE TABLE IF NOT EXISTS decisions (
    receipt TEXT PRIMARY KEY REFERENCES evaluations(receipt),
    reviewer TEXT NOT NULL CHECK (length(reviewer) BETWEEN 1 AND 120),
    disposition TEXT NOT NULL CHECK (disposition IN ('approve', 'reject')),
    note TEXT NOT NULL CHECK (length(note) BETWEEN 1 AND 500),
    observed_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
  ) STRICT;

  CREATE TRIGGER IF NOT EXISTS reject_blocked_approval
  BEFORE INSERT ON decisions WHEN NEW.disposition = 'approve'
    AND (SELECT decision FROM evaluations WHERE receipt = NEW.receipt) <> 'PROMOTE'
  BEGIN SELECT RAISE(ABORT, 'Blocked evaluations cannot be approved'); END;

  CREATE TRIGGER IF NOT EXISTS evaluations_no_updates BEFORE UPDATE ON evaluations
  BEGIN SELECT RAISE(ABORT, 'Evaluations are append-only'); END;
  CREATE TRIGGER IF NOT EXISTS evaluations_no_deletes BEFORE DELETE ON evaluations
  BEGIN SELECT RAISE(ABORT, 'Evaluations are append-only'); END;
  CREATE TRIGGER IF NOT EXISTS decisions_no_updates BEFORE UPDATE ON decisions
  BEGIN SELECT RAISE(ABORT, 'Decisions are append-only'); END;
  CREATE TRIGGER IF NOT EXISTS decisions_no_deletes BEFORE DELETE ON decisions
  BEGIN SELECT RAISE(ABORT, 'Decisions are append-only'); END;
`;

function text(value, maximum, label) {
  if (typeof value !== "string" || !value.trim() || value.trim().length > maximum) {
    throw new Error(`${label} must contain between 1 and ${maximum} characters`);
  }
  return value.trim();
}

export class ReleaseLedger {
  #db;

  constructor(path) {
    this.#db = new DatabaseSync(path, { timeout: 5000, enableForeignKeyConstraints: true });
    try {
      this.#db.exec(schema);
    } catch (error) {
      this.#db.close();
      throw error;
    }
  }

  close() {
    this.#db.close();
  }

  async record(manifest) {
    const snapshot = structuredClone(manifest);
    const report = await evaluatePromotion(snapshot);
    const receipt = report.receipts.reportSha256;
    this.#db.prepare(`
      INSERT INTO evaluations (receipt, project, decision, manifest, report)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT (receipt) DO NOTHING
    `).run(receipt, report.projectId, report.decision, JSON.stringify(snapshot), JSON.stringify(report));
    return report;
  }

  history() {
    return this.#db.prepare(`
      SELECT e.receipt, e.project, e.decision, e.observed_at AS observedAt,
             d.disposition, d.reviewer, d.note
      FROM evaluations e LEFT JOIN decisions d USING (receipt)
      ORDER BY e.observed_at DESC, e.receipt
    `).all();
  }

  review(receipt, disposition, reviewer, note) {
    if (!["approve", "reject"].includes(disposition)) throw new Error("Use approve or reject");
    const author = text(reviewer, 120, "Reviewer");
    const rationale = text(note, 500, "Review note");
    this.#db.exec("BEGIN IMMEDIATE");
    try {
      const evaluation = this.#db.prepare("SELECT decision FROM evaluations WHERE receipt = ?").get(receipt);
      if (!evaluation) throw new Error("Unknown evaluation receipt");
      if (disposition === "approve" && evaluation.decision !== "PROMOTE") {
        throw new Error("Blocked evaluations cannot be approved");
      }
      const lookup = this.#db.prepare("SELECT * FROM decisions WHERE receipt = ?");
      const existing = lookup.get(receipt);
      if (existing && (existing.disposition !== disposition || existing.reviewer !== author || existing.note !== rationale)) {
        throw new Error("An immutable review already exists for this receipt");
      }
      if (!existing) {
        this.#db.prepare("INSERT INTO decisions (receipt, disposition, reviewer, note) VALUES (?, ?, ?, ?)")
          .run(receipt, disposition, author, rationale);
      }
      const result = lookup.get(receipt);
      this.#db.exec("COMMIT");
      return result;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  async verify(receipt) {
    const record = this.#db.prepare("SELECT manifest, report FROM evaluations WHERE receipt = ?").get(receipt);
    if (!record) throw new Error("Unknown evaluation receipt");
    const regenerated = await evaluatePromotion(JSON.parse(record.manifest));
    const consistent = regenerated.receipts.reportSha256 === receipt && JSON.stringify(regenerated) === record.report;
    return { receipt, consistent };
  }
}
