// The lines that both Workers add to Workers Logs (docs/logs.md). Each is one
// object, whose fields the log can filter by. Give it only what this service made
// up itself: kinds, IDs, times and numbers. Nothing from a script, a page, a file,
// a person or the vault, and no address, belongs here.

// Plain words, as in every fixed text of this service and of Cloudflare. An address,
// a header, a key, a quotation or a number does not fit. The codes of jose are longer
// than any word.
const words = /^(?=.{1,100}$)[A-Z][\w'-]{0,19}(?:[.,]? (?:[\w'()-]{1,20}|\([A-Z_]{1,45}\)))*\.?$/u;
const plain = (text) => words.test(text) && !/\d/u.test(text);

// The kinds of an error and of what caused it. Only a plain Error can keep its message,
// but a library can throw one that quotes its input. A SyntaxError does that, and other
// kinds can as well, so their names have to do.
function kind({ name, message }) {
  if (name === "Error" && plain(message)) return message;
  return /^\w{1,50}$/u.test(name) ? name : "Error";
}

function kinds(error) {
  const found = [];
  for (let each = error; each instanceof Error && found.length < 5; each = each.cause)
    found.push(kind(each));
  return found.length ? found.join(" < ") : "unknown";
}

// fields go into every line. With error a line counts as a failure. It is true if
// there is no more to say than the message does.
export const logger =
  (fields = {}) =>
  (message, { error, ...more } = {}) => {
    const line = { ...fields, ...more, message };
    if (error === undefined || error === false) console.log(line);
    else console.error(error === true ? line : { ...line, error: kinds(error) });
  };
