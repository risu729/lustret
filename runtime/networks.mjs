// The networks of the account through which a task can reach sites. A release
// names them, so neither their names nor their IDs are in the repository.
export const standard = "default";
const prefix = "NETWORK_";
const pair = /^([a-z][a-z0-9]{0,31})=([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/u;

// The bindings for a list such as "first=<ID> second=<ID>". bind makes one from
// the ID of a virtual network.
export function networkBindings(list = "", bind) {
  const pairs = list
    .split(/\s+/u)
    .filter(Boolean)
    .map((text) => pair.exec(text));
  const names = new Set(pairs.map((found) => found?.[1]));
  // The value stays out of the public log.
  if (names.has(undefined) || names.has(standard) || names.size < pairs.length)
    throw new Error("NETWORKS must list different networks as name=ID, separated by spaces");
  return Object.fromEntries(pairs.map(([, name, id]) => [prefix + name, bind(id)]));
}

export const networksOf = (env) => [
  standard,
  ...Object.keys(env)
    .filter((name) => name.startsWith(prefix))
    .map((name) => name.slice(prefix.length)),
];

// Undefined for a network that a later release no longer has.
export const routeOf = (env, network) =>
  network === standard ? env.NETWORK : env[prefix + network];
