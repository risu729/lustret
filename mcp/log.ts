// The lines that the Worker adds to Workers Logs (docs/logs.md). Each is one
// object, whose fields the log can filter by. Give it only what this service made
// up itself: kinds, IDs, times and numbers. Nothing from a script, a page, a file,
// a person or the vault, and no address, belongs here.

// A word of a sentence, the name of a setting or function, or a code of jose. Nothing
// of an address, a header, a key, a quotation or a number fits.
const word = /^(?:\(?[A-Za-z_'-]{1,20}(?:\(\))?\)?|\([A-Z_]{1,45}\))[.,;]?$/u;
// R2 puts the operation before its texts.
const operation = /^(?:get|head|put|list|delete): /u;

// The text up to the first part that can be a value. One word alone can be one too.
function plain(message: string) {
  const [prefix = ""] = operation.exec(message) ?? [];
  const parts = message.slice(prefix.length).split(" ");
  const other = parts.findIndex((part, index) => index === 20 || !word.test(part));
  const kept = other < 0 ? parts : parts.slice(0, other);
  if (kept.length < 2) return "Error";
  return prefix + kept.join(" ") + (other < 0 ? "" : " …");
}

// The kinds of an error and of what caused it. Only a plain Error keeps its text, which
// this service, Cloudflare or a library wrote. A SyntaxError quotes its input, and other
// kinds can as well, so their names have to do.
function kind({ name, message }: Error) {
  if (name === "Error") return plain(message);
  return /^\w{1,50}$/u.test(name) ? name : "Error";
}

function kinds(error: unknown) {
  const found: string[] = [];
  for (let each = error; each instanceof Error && found.length < 5; each = each.cause)
    found.push(kind(each));
  return found.length ? found.join(" < ") : "unknown";
}

/** The kind of an error, for a line that must not have its text. */
export const nameOf = (error: unknown) => (error instanceof Error ? error.name : undefined);

export type Fields = Record<string, unknown>;
export type Log = (message: string, fields?: Fields & { error?: unknown }) => void;

// fields go into every line. With error a line counts as a failure. It is true if
// there is no more to say than the message does.
export const logger =
  (fields: Fields = {}): Log =>
  (message, { error, ...more } = {}) => {
    const line = { ...fields, ...more, message };
    if (error === undefined || error === false) console.log(line);
    else console.error(error === true ? line : { ...line, error: kinds(error) });
  };
