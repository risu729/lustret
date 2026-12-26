// The lines that both Workers add to Workers Logs (docs/logs.md). Each is one
// object, whose fields the log can filter by. Give it only what this service made
// up itself: kinds, IDs, times and numbers. Nothing from a script, a page, a file,
// a person or the vault, and no address, belongs here.

// The kinds of an error and of what caused it. Only a plain Error keeps its message,
// which is a fixed text of this service or of Cloudflare. A SyntaxError quotes its
// input, and other kinds can as well, so their names have to do.
function kinds(error) {
  const found = [];
  for (let each = error; each instanceof Error && found.length < 5; each = each.cause)
    found.push(each.name === "Error" ? each.message.slice(0, 200) : each.name);
  return found.length ? found.join(" < ") : "unknown";
}

// fields go into every line. With error a line counts as a failure. It is true if
// there is no more to say than the message does.
export const logger =
  (fields = {}) =>
  (message, { error, ...more } = {}) => {
    const line = { message, ...fields, ...more };
    if (error === undefined) console.log(line);
    else console.error(error === true ? line : { ...line, error: kinds(error) });
  };
