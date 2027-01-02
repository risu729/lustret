// What the public side of the Worker needs of its settings and bindings
// (cloudflare.config.ts).
export interface Env {
  MCP_HOST: string;
  FILES_HOST: string;
  ACCESS_ISSUER: string;
  ACCESS_AUDIENCE: string;
  OWNER_SUBJECT: string;
  ASSETS: { fetch(url: string): Promise<Response> };
  FILES_LIMIT: { limit(options: { key: string }): Promise<{ success: boolean }> };
  /** The version of Selkies' page and the digests of its scripts (desk-files.ts). */
  DESK: { version: string; inline: string[] };
}
