import { createRemoteJWKSet, errors, jwtVerify, type JWTVerifyGetKey } from "jose";
import type { Log } from "./log.ts";
import type { Env } from "./env.ts";

// Reuse only public signing keys. Every request still needs a current
// application claim for this audience and this user.
let cached: { issuer: string; keys: JWTVerifyGetKey } | undefined;
function signingKeys(issuer: string) {
  if (cached?.issuer !== issuer) {
    const address = new URL("/cdn-cgi/access/certs", issuer);
    cached = { issuer, keys: createRemoteJWKSet(address, { timeoutDuration: 5000 }) };
  }
  return cached.keys;
}

/** The keys of Access for its issuer. Tests replace them. */
export type ResolveKeys = (issuer: string) => JWTVerifyGetKey;

/** What to answer. With 200 it says when the login ends, as a time in milliseconds. */
export type Authorized = { status: 200; until: number } | { status: 401 | 403 | 503 };

const isSeconds = (value: unknown): value is number => Number.isSafeInteger(value);

function reasonOf(error: unknown) {
  if (error instanceof errors.JOSEError) return error.code;
  return error instanceof Error ? error.name : "unknown";
}

// log notes why a login was refused.
export async function authorize(
  request: Request,
  env: Partial<Pick<Env, "ACCESS_ISSUER" | "ACCESS_AUDIENCE" | "OWNER_SUBJECT">>,
  resolve: ResolveKeys = signingKeys,
  log: Log = () => {},
): Promise<Authorized> {
  const { ACCESS_ISSUER: issuer, ACCESS_AUDIENCE: audience, OWNER_SUBJECT: owner } = env;
  if (
    typeof issuer !== "string" ||
    !/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/u.test(issuer) ||
    typeof audience !== "string" ||
    !/^[a-zA-Z0-9_-]{1,256}$/u.test(audience) ||
    typeof owner !== "string" ||
    !/^\S{1,256}$/u.test(owner)
  )
    return { status: 503 };
  const jwt = request.headers.get("cf-access-jwt-assertion");
  if (!jwt || jwt.length > 16384) return { status: 401 };
  try {
    const { payload } = await jwtVerify(jwt, resolve(issuer), {
      issuer,
      audience,
      algorithms: ["RS256"],
      requiredClaims: ["exp", "iat", "sub"],
    });
    const { iat, exp } = payload;
    if (
      [payload.aud].flat().length !== 1 ||
      payload["type"] !== "app" ||
      !isSeconds(iat) ||
      iat > Math.floor(Date.now() / 1000) + 30 ||
      !isSeconds(exp) ||
      exp <= iat
    )
      return { status: 401 };
    if (payload.sub !== owner || payload["common_name"]) return { status: 403 };
    return { status: 200, until: exp * 1000 };
  } catch (error) {
    log("login refused", { reason: reasonOf(error) });
    return { status: 401 };
  }
}
