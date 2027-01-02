import { domainToUnicode } from "node:url";
import { parse } from "tldts";

// The registrable domain of a host, or null. A private suffix such as github.io
// counts as a public suffix, as it does in Chrome.
export function siteOf(host: string) {
  // The parser would drop line breaks and take these for other parts of an address.
  if (/[\p{Cc}\s/\\?#@:]/u.test(host)) return null;
  const { hostname } = URL.parse(`https://${host}/`) ?? {};
  const domain = hostname && parse(hostname, { allowPrivateDomains: true }).domain;
  // The guest accepts only these characters.
  if (!domain || !/^[a-z0-9.-]{1,253}$/u.test(domain)) return null;
  return { domain, unicode: domainToUnicode(domain) };
}
