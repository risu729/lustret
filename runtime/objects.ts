import type { Arguments, Tool } from "../mcp/tools.ts";
import type { Handle, operations } from "./caller.ts";
import type { Lender } from "./move.ts";
import type { Usage } from "./task-browser.ts";
import type { Browsers, Transfers } from "./worker.ts";

// What a task answers to other objects, and to the entry points.
export interface TaskOperations extends Lender {
  open(profile: string | null, network: string): { task: string; next: string | null };
  call(name: OwnTool, args: Omit<Arguments, "task">): Promise<unknown>;
  usage(): Usage;
  giveWay(): Promise<void>;
  stop(): void;
  runs(key: string): boolean;
  allow(bytes: number): boolean;
  fits(bytes: number): boolean;
  askVault(launch: string, body: unknown): Promise<unknown>;
  isCurrent(launch: string): boolean;
}
export type OwnTool = Exclude<Tool, "open_session" | "list_profiles">;
// The entry points that only a running Container gets, with what names it.
export interface ContainerProps {
  task: string;
  key: string;
}
export interface NetworkProps extends ContainerProps {
  network: string;
}
export interface PateatProps {
  task: string;
  launch: string;
}
type Entry<Props> = (options: { props: Props }) => Fetcher;
interface Exports {
  Browsers: Objects<Browsers[typeof operations]>;
  Transfers: Objects<Transfers[typeof operations]>;
  Task: Objects<TaskOperations>;
  Files: Entry<ContainerProps>;
  Network: Entry<NetworkProps>;
  Pateat: Entry<PateatProps>;
}
// Cloudflare makes these from the exports of worker.ts.
export const exportsOf = (ctx: object) => (ctx as { exports: Exports }).exports;

// Near the owner and most of the owner's sites.
export const home = "apac-ne";
interface Objects<Own> {
  getByName(name: string, options?: { locationHint: DurableObjectLocationHint }): Handle<Own>;
}
// The one object of a class that all tasks share. The hint counts only when an
// object is first used, so a move takes a new name and leaves the data behind.
export const sharedOf = <Own>(objects: Objects<Own>) =>
  objects.getByName(home, { locationHint: home });
