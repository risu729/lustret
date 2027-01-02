// The networks of the account through which a task can reach sites. A release
// names them, so neither their names nor their IDs are in the repository.
export const standard = "default";
const prefix = "NETWORK_";
const pair = /^([a-z][a-z0-9]{0,31})=([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/u;

// The bindings for a list such as "first=<ID> second=<ID>". bind makes one from
// the ID of a virtual network.
export function networkBindings<Binding>(list = "", bind: (id: string) => Binding) {
  const pairs = list
    .split(/\s+/u)
    .filter(Boolean)
    .map((text) => pair.exec(text));
  const ids = new Map(pairs.map((found) => [found?.[1], found?.[2] ?? ""]));
  // The value stays out of the public log.
  if (ids.has(undefined) || ids.has(standard) || ids.size < pairs.length)
    throw new Error("NETWORKS must list different networks as name=ID, separated by spaces");
  return Object.fromEntries([...ids].map(([name, id]) => [`${prefix}${name}`, bind(id)]));
}

/** The networks of a release, which are bindings of the Worker. */
export interface Networks<Network> {
  NETWORK: Network;
  [name: `NETWORK_${string}`]: Network | undefined;
}

export const networksOf = (env: object) => [
  standard,
  ...Object.keys(env)
    .filter((name) => name.startsWith(prefix))
    .map((name) => name.slice(prefix.length)),
];

// Undefined for a network that a later release no longer has.
export const routeOf = <Network>(env: Networks<Network>, network: string) =>
  network === standard ? env.NETWORK : env[`${prefix}${network}`];
