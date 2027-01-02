// What one instance of this Worker keeps for a short time, so that it does not ask
// again for each request. Two requests at once may both ask: one cannot wait for what
// another one has started.

/** Cloudflare signs a token that names this Worker. */
export interface Tokens {
  getToken(): Promise<string>;
}
// A token is valid for five minutes.
const tokenLimit = 2 * 60_000;
/** The token of one binding. */
export function keepToken(clock: () => number = Date.now) {
  let kept: { token: string; until: number } | null = null;
  return async (tokens: Tokens) => {
    if (kept && clock() < kept.until) return kept.token;
    const until = clock() + tokenLimit;
    const token = await tokens.getToken();
    kept = { token, until };
    return token;
  };
}

const knownLimit = 5000;
/** Whether check has accepted a name. Only a yes is kept. */
export function keepKnown(clock: () => number = Date.now) {
  const known = new Map<string, number>();
  return async (name: string, check: () => Promise<boolean>) => {
    const now = clock();
    if ((known.get(name) ?? 0) > now) return true;
    if (!(await check())) return false;
    for (const [other, until] of known) if (until <= now) known.delete(other);
    known.set(name, now + knownLimit);
    return true;
  };
}
