import assert from "node:assert/strict";
import { test } from "node:test";
import { siteOf } from "./site.mjs";

test("a host belongs to its registrable domain", () => {
  const domains = {
    "www.example.com": "example.com",
    "Example.COM": "example.com",
    "a.b.example.co.jp": "example.co.jp",
    "a.someone.github.io": "someone.github.io",
    "nas.home.example": "home.example",
    "例え.jp": "xn--r8jz45g.jp",
  };
  assert.deepEqual(
    Object.keys(domains).map((host) => siteOf(host).domain),
    Object.values(domains),
  );
  assert.deepEqual(siteOf("www.例え.jp"), { domain: "xn--r8jz45g.jp", unicode: "例え.jp" });
});

test("a suffix, an address or a malformed host is no site", () => {
  const hosts = [
    "com",
    "co.jp",
    "github.io",
    "localhost",
    "127.0.0.1",
    "2130706433",
    "a..com",
    "%",
    "someone@example.com",
    "example.com:8443",
    "example.com/path",
    "example.com\\path",
    "example.com?query",
    "example.com#part",
    "example.com\n",
    "exa\tmple.com",
    " example.com",
    "example.com\0",
  ];
  assert.deepEqual(
    hosts.map(siteOf),
    hosts.map(() => null),
  );
});
