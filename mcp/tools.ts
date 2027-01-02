import * as v from "valibot";

// The contract between the public side (server.ts) and the runtime. The runtime
// checks every handle against its own records. This side only bounds the shape.
// A reply outside these bounds is withheld, so the runtime must shorten lists
// and names itself. It must also run an admitted operation in a Durable Object
// that does not depend on the call, because this side can stop waiting.
const limits = {
  script: 64 * 1024,
  text: 128 * 1024,
  // Base64 of one screenshot, and how many one call can return.
  image: 4 * 1024 * 1024,
  images: 4,
  list: 100,
  // Vault items: how many one task can name, and how many one tab can show.
  accounts: 20,
  // Cloudflare takes no larger request body on the plans that need no contract.
  upload: 100 * 1000 * 1000,
};

// JSON Schema cannot express flags, so the patterns have none.
// An agent reads the text beside a pattern if its argument does not fit.
const uuid = v.pipe(
  v.string(),
  v.regex(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/, "must be a UUID in lowercase"),
);
const bounded = (max: number) => v.pipe(v.string(), v.minLength(1), v.maxLength(max));
// What an agent reads about one argument.
const about = <Schema extends v.GenericSchema>(schema: Schema, text: string) =>
  v.pipe(schema, v.description(text));
const count = (max = Number.MAX_SAFE_INTEGER) =>
  v.pipe(v.number(), v.safeInteger(), v.minValue(0), v.maxValue(max));
const list = <Schema extends v.GenericSchema>(schema: Schema, max: number = limits.list) =>
  v.pipe(v.array(schema), v.maxLength(max));
// What a profile is for, in the agent's words. It is one line, without spaces at
// its ends, without marks that change the direction of the text around it and
// without characters that nobody sees.
const marks = String.raw`\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff`;
const profileName = v.pipe(
  v.string(),
  v.maxLength(64),
  v.regex(
    new RegExp(String.raw`^[^\s${marks}](?:[^${marks}]*[^\s${marks}])?$`),
    "must be one line of text without spaces at its ends and without invisible characters",
  ),
);
const networkName = v.pipe(
  v.string(),
  v.regex(/^[a-z][a-z0-9]{0,31}$/, "must be a name from networks in list_profiles"),
);
const tab = bounded(64);
// What an agent passes instead of a handle to get another tab.
export const newTab = "new";
export const accounts = list(uuid, limits.accounts);
// A bare host name. The runtime finds the registrable domain.
const site = v.pipe(
  v.string(),
  v.maxLength(253),
  v.regex(/^[^\s/:@?#\\]+$/, "must be a host without a scheme, port or path"),
);
const fileName = v.pipe(
  v.string(),
  v.maxLength(255),
  v.regex(
    // oxlint-disable-next-line no-control-regex -- A file name must not carry control characters.
    /^[^/\\\u0000-\u001f\u007f]+$/,
    "must be a file name without slashes or control characters",
  ),
);

// What a script needs most. The rest of execute is in its description.
const scriptGuide = [
  "The body of an async JavaScript function that acts on page, the tab of your last script unless you pass another, with an API like Playwright's: goto, click, fill, press, getByRole, locator, frameLocator, waitForSelector and evaluate, which can last 30 seconds at most.",
  "Read a page: await snapshot() returns an outline of the page with refs, and ref('e12') is the locator of one. Return a value to get it. Console output comes back too. Return only what you need: a returned text over 100,000 characters and console output over 20,000 are cut, and the text then says [truncated N characters].",
  "Take a screenshot: return await page.screenshot({ type: 'jpeg', quality: 70 }). An image over 3 MB, which a PNG of photos can exceed, is left out and truncated is true.",
  "Files: a download of the page appears in files of a reply once it is complete. So does what the script saves below /files/out, such as page.screenshot({ path: '/files/out/a.png' }). To give a file to a site, get a link from create_upload, upload the file, and call setInputFiles with its path.",
  "Answer an alert, confirm or prompt of the page: await browse.dialog({ action: 'accept' }) or 'dismiss', with promptText for a prompt.",
  "Ask for a person, for example at a CAPTCHA: await handoff('what to do'). It ends the script there and sets personNeeded. Console output and results are lost then, so put what you need into the message.",
  "Sites see a desktop window of 1920 by 1080. To see the phone version of a site, open the page, call await browse.emulate({ viewport: { width: 412, height: 915, deviceScaleFactor: 2.625, mobile: true }, touch: true, userAgent: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Mobile Safari/537.36' }) with the Chrome version of navigator.userAgent, then reload the page. The tab keeps that shape, also for the user, until browse.emulate({ viewport: 'reset', touch: false, userAgent: 'reset' }). A tab that the site opens starts as a desktop.",
].join("\n\n");

const task = about(uuid, "The task ID from open_session.");
const nextOperation = about(
  uuid,
  "The next operation ID of this task: next in its latest reply, or the first one from open_session. An ID runs once, and the same call again then only reports on it. A refused call does not use it up, nor does clear_site_data without confirm.",
);
const repeats = v.optional(
  about(
    uuid,
    "Only to repeat an operation whose outcome is unknown, with the same arguments and after you have checked the page: the ID of that operation.",
  ),
);

export const inputs = {
  // The runtime tells an agent that passes a name as profile where the IDs are.
  open_session: v.strictObject({
    profile: v.optional(
      about(bounded(64), "The ID, not the name, of a saved profile from list_profiles."),
    ),
    newProfile: v.optional(
      about(
        profileName,
        "The name of a new profile that keeps the logins of this task for later ones. It only says what the profile is for, such as GitHub for work. The reply has its ID.",
      ),
    ),
    network: v.optional(
      about(
        networkName,
        "The network through which this task reaches websites, a name from networks in list_profiles. Choose another one only if the user asks for it or a site refuses the present one. A saved profile keeps the choice for later tasks, and a site can end a login that comes from another network. So before a change for one task note its network from list_profiles, and at the end open a session with the profile and that network again. Omit it to use the one that the profile has, or else default. Some sites always use a network of their own.",
      ),
    ),
  }),
  list_profiles: v.strictObject({}),
  execute: v.strictObject({
    task,
    operation: nextOperation,
    script: about(bounded(limits.script), scriptGuide),
    tab: v.optional(
      about(
        tab,
        "Omit it to go on in the tab of your last script, or after handoff in the tab that asked for the person or that the user opened. Pass an open tab from the latest reply to act there, or new to open another one. Without a last tab, or if it has closed, a new one opens.",
      ),
    ),
    repeats,
    accounts: v.optional(
      about(
        accounts,
        "The IDs of the accounts to sign in with, from signIn in a reply. The list replaces the earlier one, so repeat the IDs that other sites still need, and applies to every site until the task ends. [] empties it. It does not switch an account that is already signed in. Reload every tab that waits after a change.",
      ),
    ),
    keepOpenMinutes: v.optional(
      about(
        v.pipe(count(30), v.minValue(3)),
        "How long the browser stays open without use after this script. The default is 3 minutes.",
      ),
    ),
  }),
  status: v.strictObject({
    task,
    operation: v.optional(
      about(uuid, "The operation to report on, with the result of its script. Omit for the last."),
    ),
  }),
  cancel: v.strictObject({ task, operation: about(uuid, "The ID of the running operation.") }),
  close_session: v.strictObject({ task }),
  create_upload: v.strictObject({
    task,
    name: about(fileName, "The file name that the site will see."),
    bytes: about(count(limits.upload), "The exact size of the file in bytes."),
  }),
  create_download: v.strictObject({
    task,
    file: about(uuid, "The ID of a file from files in a reply."),
  }),
  clear_site_data: v.strictObject({
    task,
    operation: nextOperation,
    site: about(site, "A host without a scheme or path, such as www.example.com."),
    confirm: v.optional(
      about(site, "The domain that the first call returned in confirm. Omit it in the first call."),
    ),
    repeats,
  }),
};

const time = v.pipe(v.string(), v.isoTimestamp());
const link = v.pipe(v.string(), v.maxLength(4096), v.regex(/^https:\/\//));
const file = v.strictObject({ file: uuid, name: fileName, bytes: count() });
// A page chooses its title, and the owner the names in the vault. A long one must
// not hide the rest of the reply.
const shortened = (max: number) =>
  v.pipe(
    v.string(),
    v.transform((value) => value.slice(0, max).toWellFormed()),
  );
// What the agent has to know about the sign-in of a tab, in Pateat's words. The
// names come from the owner's vault, never from the page.
const signInSite = bounded(253);
// A code of Pateat's log, such as retry-limit or password-empty:no-passkey. Pateat
// takes none from a page, and a sentence is refused.
const signInReason = v.pipe(v.string(), v.regex(/^[a-z][a-z0-9:.-]{0,99}$/));
export const signIn = v.variant("state", [
  v.strictObject({
    site: signInSite,
    state: v.picklist(["choose_account", "unknown_account"]),
    accounts: list(
      v.strictObject({
        id: uuid,
        name: shortened(128),
        username: v.nullable(shortened(128)),
        // The one that signs in at this site in the owner's own browser.
        default: v.optional(v.literal(true)),
      }),
      limits.accounts,
    ),
    // How many more items match.
    more: v.optional(count()),
  }),
  v.strictObject({
    site: signInSite,
    // With a reason it waits for a person, as at a CAPTCHA (`captcha-shown`), or for a
    // passkey or a code that Pateat may still give (`challenge`).
    state: v.literal("running"),
    reason: v.optional(signInReason),
  }),
  v.strictObject({
    site: signInSite,
    state: v.picklist(["rejected", "stopped", "paused"]),
    // Pateat up to 0.5.0 sends an empty list.
    accounts: v.optional(v.pipe(v.array(v.never()), v.maxLength(0))),
  }),
  v.strictObject({
    site: signInSite,
    state: v.picklist(["failed", "not_started"]),
    reason: signInReason,
  }),
]);
const result = v.strictObject({
  text: v.pipe(v.string(), v.maxLength(limits.text)),
  truncated: v.boolean(),
  screenshots: list(
    v.strictObject({
      mimeType: v.picklist(["image/png", "image/jpeg", "image/webp"]),
      data: v.pipe(v.string(), v.maxLength(limits.image), v.base64()),
    }),
    limits.images,
  ),
  // The browser started without the logins that the profile had.
  loginsLost: v.optional(v.literal(true)),
});
const page = v.strictObject({ tab, title: shortened(256), signIn: v.optional(signIn) });
// Once an operation is admitted, every reply about it is a receipt.
const receipt = {
  operation: v.nullable(
    v.strictObject({
      id: uuid,
      phase: v.picklist([
        "accepted",
        "dispatched",
        "completed",
        "cancelled",
        "unknown",
        "reconciled",
      ]),
      // Whether a completed operation ended with an error. Its earlier steps
      // may still have acted. Null in every other phase.
      failed: v.nullable(v.boolean()),
      // Whether a completed operation stopped because the site asks for
      // something only a person can do.
      personNeeded: v.nullable(v.boolean()),
    }),
  ),
  next: v.nullable(uuid),
  firstUnknown: v.nullable(uuid),
};

// Validate the private reply as strictly as the request. A new runtime
// property cannot silently become a tool result.
export const outputs = {
  open_session: v.strictObject({
    task: uuid,
    next: uuid,
    network: networkName,
    profile: v.optional(uuid),
  }),
  list_profiles: v.strictObject({
    networks: list(networkName),
    profiles: list(
      v.strictObject({
        profile: uuid,
        name: profileName,
        network: networkName,
        // Null before its first use.
        lastUsed: v.nullable(time),
        busy: v.boolean(),
      }),
    ),
  }),
  execute: v.strictObject({
    ...receipt,
    tabs: list(page),
    files: list(file),
    // Null if the operation has not ended with one or the runtime no longer has it.
    result: v.nullable(result),
  }),
  status: v.strictObject({
    ...receipt,
    browser: v.picklist(["not_started", "running", "stopped"]),
    tabs: list(page),
    files: list(file),
    // Only if the call names an operation.
    result: v.optional(v.nullable(result)),
  }),
  cancel: v.strictObject(receipt),
  close_session: v.strictObject({ closed: v.literal(true) }),
  create_upload: v.strictObject({ path: bounded(512), url: link, expires: time }),
  create_download: v.strictObject({ name: fileName, bytes: count(), url: link, expires: time }),
  // Without confirm, the domain to confirm. This does not use the operation ID.
  clear_site_data: v.union([
    v.strictObject({ confirm: site, unicode: site }),
    v.strictObject({ domain: site, ...receipt }),
  ]),
};

// The runtime refuses before it admits an operation, so nothing ran and the
// operation ID is still unused. It can only choose one of these reasons. No
// error text of a page or a provider reaches the client.
export const refusals = {
  no_task:
    "This task does not exist or has ended. An operation without a confirmed result may still have run, so check the site before you repeat it in a new session.",
  no_operation: "This task has no operation with this ID. Call status without an operation ID.",
  owner_in_control:
    "The user is acting in this browser. Wait until the user tells you to go on, then call status for the next operation ID and look at the page again.",
  busy: "Another operation of this task is still running. Call status, or cancel it.",
  saving: "The profile is being saved. Try again in a few seconds with the same operation ID.",
  not_running: "That operation is not running. Call status to see how it ended.",
  stale_operation:
    "This is not the next operation ID, or it was used with other arguments. Call status to get the next one. The user may have used the browser since then, so look at the page again.",
  unknown_outcome:
    "The same operation ran before and its outcome is unknown. Check the page first. To repeat it on purpose, name that operation in repeats.",
  nothing_to_repeat:
    "No operation with the same arguments has an unknown outcome. Omit repeats. One with other arguments may still be unknown, so check the page first.",
  profile_in_use:
    "Another task is using this profile. If you need its logins, repeat this call later with the same operation ID. Otherwise open a session without the profile.",
  unknown_profile:
    "There is no profile with this ID. A profile is deleted after 29 days without use, or after three days if it never had a browser. list_profiles has the IDs. To make a new profile, open a session with its name in newProfile.",
  two_profiles:
    "Pass the ID of a profile in profile, or the name of a new one in newProfile, but not both.",
  unknown_network:
    "There is no network with this name, or the one that the profile has is gone. Pass a name from networks in list_profiles as network.",
  profile_unavailable: "This profile cannot be used until its last browser is confirmed stopped.",
  logins_unavailable:
    "The saved logins of this profile could not be loaded this time, which can happen right after an update of Lustret. Nothing ran and nothing is lost. After a minute repeat the execute or clear_site_data call with the same operation ID, not status or cancel. Until then only a session without this profile can go on.",
  too_many_browsers: "All browsers are in use. Try later or close another task.",
  no_tab: "This tab is closed. Call status to list the open tabs.",
  no_space: "This task has written too much. Open another session for this file.",
  bad_name: "The browser cannot use a file with this name. Choose a simpler one.",
  no_file: "This file is not complete, has expired or belongs to another task.",
  bad_site: "This is not a site whose data can be cleared. Pass a host such as www.example.com.",
  not_confirmed: "confirm does not match the domain. Call again without confirm to see it.",
};
type Reason = keyof typeof refusals;
const named = "unknown_outcome";
const inUse = "profile_in_use";
// What to add to profile_in_use. The runtime knows a time only for an idle task.
export const uses = {
  running:
    "It is running an operation or a sign-in, so no time is known. Try again in a few minutes",
  idle: "It is idle. Unless it is used again, it begins to save and return the profile",
  ending:
    "It is returning the profile. Try again in a minute. If this repeats, open a session without the profile",
  unknown: "It did not tell how long. Try again in a few minutes",
};
const refusal = v.variant("refused", [
  v.strictObject({ refused: v.literal(named), operation: uuid }),
  v.strictObject({
    refused: v.literal(inUse),
    use: v.picklist(Object.keys(uses) as (keyof typeof uses)[]),
    freeAt: v.nullable(time),
  }),
  v.strictObject({
    refused: v.picklist(
      (Object.keys(refusals) as Reason[]).filter((reason) => reason !== named && reason !== inUse),
    ),
  }),
]);

export type Tool = keyof typeof inputs;
export type Arguments<Name extends Tool = Tool> = v.InferOutput<(typeof inputs)[Name]>;
export type Output<Name extends Tool = Tool> = v.InferOutput<(typeof outputs)[Name]>;
export type Refusal = v.InferOutput<typeof refusal>;

// The reply of one runtime call, or the reason why the runtime refused it.
export function parseReply(name: Tool, reply: unknown): Output | Refusal {
  if (reply !== null && typeof reply === "object" && "refused" in reply)
    return v.parse(refusal, reply);
  return v.parse(outputs[name], reply);
}
