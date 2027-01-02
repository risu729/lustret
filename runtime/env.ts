import type { Env as PublicEnv } from "../mcp/env.ts";
import type { PackageReceipt } from "../managed/receipt.ts";
import type { Route } from "./network.ts";
import type { Networks } from "./networks.ts";
import type { Account, Vault } from "./vault.ts";

/** Only this Worker may call its objects. Each release makes a new key. */
export interface KeyEnv {
  OBJECTS_KEY: string;
}
/** The earlier public Worker, which its token names. */
export interface CallerEnv {
  CLOUDFLARE_ACCOUNT_ID: string;
  MCP_WORKER_ID: string;
}
/** Cloudflare signs a token that names this Worker. */
interface Tokens {
  getToken(): Promise<string>;
}
/** What Recludat gives for a token. It runs a call only once it has accepted that. */
export interface OpenVault extends Vault, Disposable, PromiseLike<unknown> {
  catch(handler: () => void): unknown;
  session(): Promise<Account | null>;
}

/** The settings and bindings of the Worker (cloudflare.config.ts). */
export interface Env extends PublicEnv, KeyEnv, CallerEnv, Networks<Route> {
  ASSETS: PublicEnv["ASSETS"] & { fetch(request: Request): Promise<Response> };
  FILES: R2Bucket;
  /** The pinned release. Only tests leave it out. */
  PATEAT?: PackageReceipt;
  VAULT: { open(token: string): OpenVault };
  VAULT_TOKEN: Tokens;
  SERVICE: { fetch(url: string, init: RequestInit): Promise<Response> };
  SERVICE_TOKEN: Tokens;
}
