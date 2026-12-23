// One private instance for all tasks of the owner. It limits how many
// browsers can run at once. A task holds its slot until its guest is confirmed
// stopped, so a lost controller cannot free a browser that may still run.
const browsers = 5;

export function slots(storage) {
  const { sql } = storage;
  sql.exec("CREATE TABLE IF NOT EXISTS slots (task TEXT PRIMARY KEY)");
  return {
    // Taking a slot again keeps the same one.
    take(task) {
      return storage.transactionSync(() => {
        const held = sql.exec("SELECT task FROM slots").toArray();
        if (held.some((row) => row.task === task)) return true;
        if (held.length >= browsers) return false;
        sql.exec("INSERT INTO slots VALUES (?)", task);
        return true;
      });
    },
    release(task) {
      sql.exec("DELETE FROM slots WHERE task = ?", task);
    },
  };
}
