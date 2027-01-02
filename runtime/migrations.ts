/**
 * One change of the tables of an object. Never edit one after its release, except to
 * remove what only objects from before schema_migration need, once none of them is left.
 */
export type Step = (sql: SqlStorage) => void;

// Bring the tables of an object to their newest form before anything reads them.
// SQLite in a Durable Object has no PRAGMA user_version, so a table keeps the number
// of each step that has run. All of them are written together, or none is.
export function migrate<Storage extends Pick<DurableObjectStorage, "sql" | "transactionSync">>(
  storage: Storage,
  steps: Step[],
) {
  const { sql } = storage;
  storage.transactionSync(() => {
    sql.exec("CREATE TABLE IF NOT EXISTS schema_migration (version INTEGER PRIMARY KEY)");
    const { done } = sql
      .exec<{ done: number }>("SELECT coalesce(max(version), 0) AS done FROM schema_migration")
      .one();
    for (const [index, step] of steps.entries()) {
      if (index < done) continue;
      step(sql);
      sql.exec("INSERT INTO schema_migration VALUES (?)", index + 1);
    }
  });
  return storage;
}

const columnsOf = (sql: SqlStorage, table: string) =>
  sql.exec<{ name: string }>("SELECT name FROM pragma_table_info(?)", table).toArray();

// For objects from before schema_migration, whose tables can have either form.
export function dropColumns(sql: SqlStorage, table: string, columns: string[]) {
  for (const { name } of columnsOf(sql, table))
    if (columns.includes(name)) sql.exec(`ALTER TABLE ${table} DROP COLUMN ${name}`);
}
export const hasTable = (sql: SqlStorage, table: string) => columnsOf(sql, table).length > 0;
