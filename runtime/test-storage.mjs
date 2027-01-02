import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

// Run the production statements on disk. Model transactionSync with the same
// commit-on-return and rollback-on-throw behavior, including on expiry.
export function sqlite(t) {
  const root = mkdtempSync(join(tmpdir(), "task-"));
  const file = join(root, "task.sqlite");
  let db;
  t.onTestFinished(() => {
    db?.close();
    rmSync(root, { recursive: true, force: true });
  });

  function open() {
    db?.close();
    db = new DatabaseSync(file);
    return nodeStorage(db);
  }
  return { open, read: (query) => db.prepare(query).all() };
}

export function nodeStorage(db) {
  return {
    async sync() {},
    async deleteAll() {
      const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all();
      for (const { name } of tables) db.exec(`DROP TABLE ${name}`);
    },
    sql: {
      exec(query, ...values) {
        const rows = db.prepare(query).all(...values);
        return {
          toArray: () => rows,
          one() {
            if (rows.length !== 1) throw new Error("Expected exactly one result");
            return rows[0];
          },
        };
      },
    },
    transactionSync(run) {
      db.exec("BEGIN");
      try {
        const result = run();
        db.exec("COMMIT");
        return result;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}
