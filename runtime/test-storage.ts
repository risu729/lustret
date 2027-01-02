import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { TestContext } from "vitest";
import { migrate, type Step } from "./migrations.ts";

// Run the production statements on disk. Model transactionSync with the same
// commit-on-return and rollback-on-throw behavior, including on expiry.
// steps are for the tables of a store that does not make them itself.
export function sqlite(t: TestContext, steps: Step[] = []) {
  const root = mkdtempSync(join(tmpdir(), "task-"));
  const file = join(root, "task.sqlite");
  let db: DatabaseSync;
  t.onTestFinished(() => {
    db?.close();
    rmSync(root, { recursive: true, force: true });
  });

  function open() {
    db?.close();
    db = new DatabaseSync(file);
    return steps.length ? migrate(nodeStorage(db), steps) : nodeStorage(db);
  }
  return { open, read: (query: string): any[] => db.prepare(query).all() };
}

export function nodeStorage(db: DatabaseSync) {
  const storage = {
    async sync() {},
    async deleteAll() {
      const tables = db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all();
      for (const { name } of tables) db.exec(`DROP TABLE ${name}`);
    },
    sql: {
      exec(query: string, ...values: SQLInputValue[]) {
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
    transactionSync<Result>(run: () => Result) {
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
  // The code uses no other part of it.
  return storage as unknown as DurableObjectStorage;
}
