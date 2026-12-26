import { createRemoteJWKSet, jwtVerify } from "jose";

// Reuse only public signing keys. Every request still needs a current
// application claim for this audience and this user.
let cached;
function signingKeys(issuer) {
  if (cached?.issuer !== issuer) {
    const address = new URL("/cdn-cgi/access/certs", issuer);
    cached = { issuer, keys: createRemoteJWKSet(address, { timeoutDuration: 5000 }) };
  }
  return cached.keys;
}

// log notes why a login was refused.
export async function authorize(request, env, resolve = signingKeys, log = () => {}) {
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
    if (
      [payload.aud].flat().length !== 1 ||
      payload.type !== "app" ||
      !Number.isSafeInteger(payload.iat) ||
      payload.iat > Math.floor(Date.now() / 1000) + 30 ||
      !Number.isSafeInteger(payload.exp) ||
      payload.exp <= payload.iat
    )
      return { status: 401 };
    if (payload.sub !== owner || payload.common_name) return { status: 403 };
    return { status: 200, until: payload.exp * 1000 };
  } catch (error) {
    log("login refused", { reason: error.code ?? error.name });
    return { status: 401 };
  }
}
