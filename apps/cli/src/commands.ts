import {
  sourceKeys,
  deploymentKeyMode,
  type SourceKeyDeps,
} from "./source-keys";
import type { VenueTable } from "@litscout/sources/sources/venue";
import { mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import { privateJson, readState, secureDir, type LocalState } from "./state";
import { operationalReason } from "./operational-errors";
import { cfLine, type RunOptions } from "./runtime";
import { UsageError } from "./command-types";
import { writeBuildOutput, type WorkerDatabaseBinding } from "./build-output";
import {
  createdDatabaseId,
  d1ListArgs,
  findDatabaseByName,
  isAuthenticated,
} from "./d1-runtime";
import {
  applyMigrations,
  checkMigrationBudget,
  migrationMessages,
  migrationPlan,
} from "./migration-deploy";
export interface WorkerDeployBindings {
  readonly database?: WorkerDatabaseBinding;
  readonly assetsDir?: string;
  readonly crons?: readonly string[];
}
export interface CliDeps extends SourceKeyDeps {
  workerName?: string;
  workerVars?: Readonly<Record<string, string>>;
  publicUrl?: string;
  workerBindings?: WorkerDeployBindings;
  fetchVenues: () => Promise<VenueTable>;
  dir: string;
  bundlePath: string;
  run: (args: readonly string[], options?: RunOptions) => Promise<string>;
  prompt: (label: string, secret?: boolean) => Promise<string>;
  fetch: typeof fetch;
  print: (text: string) => void;
}
const commands = [
  "deploy",
  "pair",
  "clients",
  "revoke",
  "status",
  "keys",
  "destroy",
];
async function writeWorkerOutput(
  deps: CliDeps,
  state: LocalState,
  bindings?: WorkerDeployBindings,
): Promise<void> {
  const effective = bindings ?? deps.workerBindings;
  await writeBuildOutput({
    dir: deps.dir,
    bundlePath: deps.bundlePath,
    name: state.name,
    publicUrl:
      deps.publicUrl ?? state.endpoint ?? "https://not-configured.invalid",
    namespaceId: state.namespaceId,
    vars: deps.workerVars,
    database: effective?.database,
    assetsDir: effective?.assetsDir,
    crons: effective?.crons,
  });
}
/** Extract the deployed HTTPS origin from `cf deploy` stdout/stderr (including clack/ANSI prefixes). */
export function extractDeploymentUrl(output: string): string | undefined {
  const clean = stripVTControlCharacters(output);
  let found: string | undefined;
  for (const line of clean.split(/\r?\n/)) {
    const stripped = line.replace(/^[\s│┃├┝┠┣└┕┖┗┌─━●○◆◇■□✓✔•]+/, "").trim();
    if (/^https:\/\/[^\s"'<>]+$/.test(stripped)) {
      found = stripped.replace(/\/$/, "");
    }
  }
  return found;
}
async function withSecretFile<T>(
  deps: CliDeps,
  payload: unknown,
  use: (file: string) => Promise<T>,
): Promise<T> {
  const directory = await mkdtemp(path.join(deps.dir, "secrets-"));
  const file = path.join(directory, "secrets.json");
  try {
    await privateJson(file, payload);
    return await use(file);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
async function deploymentState(deps: CliDeps): Promise<LocalState> {
  const previous = await readState(deps.dir).catch(() => undefined);
  if (previous && (!deps.workerName || deps.workerName === previous.name))
    return previous;
  if (previous)
    await privateJson(
      path.join(deps.dir, `state.${previous.name}.json`),
      previous,
    );
  const name =
    deps.workerName ??
    ((await deps.prompt("Worker name (litscout)")).trim() || "litscout");
  if (!/^[a-z][a-z0-9-]{0,62}$/.test(name))
    throw new Error("Invalid Worker name");
  const state = {
    name,
    token: crypto.randomUUID() + crypto.randomUUID(),
    consentSecret: crypto.randomUUID() + crypto.randomUUID(),
  };
  await privateJson(path.join(deps.dir, "state.json"), state);
  return state;
}
type DatabaseBindings = (uuid: string) => WorkerDeployBindings;

function deploymentSteps(
  deps: CliDeps,
  bindDatabase?: DatabaseBindings,
  allowOverBudget = false,
) {
  const name = deps.workerName ?? "WORKER_NAME";
  const database = name + "-db";
  let uuid: string | undefined;
  let needsLogin = false;
  let state: LocalState;
  let endpoint: string;
  let workerBindings = deps.workerBindings;
  let migrations: Awaited<ReturnType<typeof migrationPlan>>;
  // Preview and execution traverse this same list. Only execution resolves
  // deployment state and substitutes generated values in cf arguments.
  const steps: { line?: string; execute?: () => Promise<void> }[] = [];
  const cf = (
    args: string[],
    execute: (
      run: (
        substitute?: Record<string, string>,
        options?: RunOptions,
      ) => Promise<string>,
    ) => Promise<void>,
    note?: string,
  ) => {
    steps.push({
      line: cfLine(args) + (note ? " # " + note : ""),
      execute: () =>
        execute((substitute, options) =>
          deps.run(
            substitute
              ? args.map((arg) =>
                  Object.hasOwn(substitute, arg) ? substitute[arg]! : arg,
                )
              : args,
            options,
          ),
        ),
    });
  };
  if (bindDatabase) {
    cf(["auth", "whoami", "--json"], async (run) => {
      const identity = await run().catch(() => "");
      if (!isAuthenticated(identity))
        throw new UsageError("Run pnpm exec cf auth login before deploying.");
    });
    cf(d1ListArgs(database), async (run) => {
      uuid = await findDatabaseByName(deps, database, await run());
      migrations = await migrationPlan(deps, uuid);
      checkMigrationBudget(migrations, allowOverBudget);
      migrationMessages(migrations, allowOverBudget).forEach(deps.print);
    });
    cf(
      ["d1", "create", "--name", database],
      async (run) => {
        if (!uuid) uuid = createdDatabaseId(await run());
      },
      "only if missing",
    );
    cf(
      d1ListArgs(database),
      async (run) => {
        const id =
          uuid ?? (await findDatabaseByName(deps, database, await run()));
        if (!id)
          throw new UsageError(
            "cf did not return the new database; retry deploy",
          );
        uuid = id;
        workerBindings = bindDatabase(id);
      },
      "after creation",
    );
  }
  cf(
    ["auth", "whoami", "--json"],
    async (run) => {
      await secureDir(deps.dir);
      try {
        needsLogin = !isAuthenticated(await run());
      } catch {
        needsLogin = true;
      }
    },
    bindDatabase ? "recheck before MCP provisioning" : undefined,
  );
  const retry = "if the recheck fails";
  cf(
    ["auth", "login"],
    async (run) => {
      if (needsLogin) await run();
    },
    retry,
  );
  cf(
    ["auth", "whoami", "--json"],
    async (run) => {
      if (needsLogin) await run();
    },
    retry,
  );
  const namespace = name + "-oauth";
  cf(
    ["kv", "namespaces", "create", "--title", namespace],
    async (run) => {
      state = await deploymentState(deps);
      if (uuid && state.databaseId !== uuid) {
        state = { ...state, databaseId: uuid };
        await privateJson(path.join(deps.dir, "state.json"), state);
      }
      if (state.namespaceId) return;
      const result = await run({ [namespace]: state.name + "-oauth" });
      const namespaceId = result.match(/"id"\s*:\s*"([\w-]+)"/)?.[1];
      if (!namespaceId) throw new Error("cf did not return a KV namespace id");
      state = { ...state, namespaceId };
      await privateJson(path.join(deps.dir, "state.json"), state);
    },
    "if no OAuth namespace is recorded for this Worker",
  );
  steps.push({
    execute: () => writeWorkerOutput(deps, state, workerBindings),
  });
  if (bindDatabase)
    steps.push({
      line: "# Apply the listed D1 migrations with cf and charge the daily write budget.",
      execute: () => applyMigrations(deps, uuid!, migrations, allowOverBudget),
    });
  const venuesFile = path.join(deps.dir, "venues.json");
  const namespacePlaceholder = "KV_NAMESPACE_ID";
  cf(
    [
      "kv",
      "keys",
      "put",
      "litscout:venues",
      "--file",
      venuesFile,
      "--namespace-id",
      namespacePlaceholder,
    ],
    async (run) => {
      let venueStep = "download";
      try {
        const table = await deps.fetchVenues();
        venueStep = "local file";
        await privateJson(venuesFile, table);
        venueStep = "KV put";
        await run({ [namespacePlaceholder]: state.namespaceId! });
      } catch (error) {
        deps.print(
          `Venue tables ${venueStep} failed (${operationalReason(error)}). Search remains available; rerun deploy to retry.`,
        );
      }
    },
    "after fetching and saving CCF and ICORE tables",
  );
  const secretFile = "PRIVATE_TEMP_FILE";
  const deploySecretsArgs = [
    "deploy",
    "--prebuilt",
    "--no-provision",
    "--secrets-file",
    secretFile,
  ];
  cf(
    deploySecretsArgs,
    async (run) => {
      // Keep source keys only in the short-lived private upload file.
      const output = await withSecretFile(
        deps,
        {
          ...(await sourceKeys(deps)),
          MGMT_TOKEN: state.token,
          ...(state.consentSecret
            ? { CONSENT_SECRET: state.consentSecret }
            : {}),
        },
        (file) =>
          run({ [secretFile]: file }, { cwd: deps.dir, includeStderr: true }),
      );
      const resolved = extractDeploymentUrl(output) ?? state.endpoint;
      if (!resolved)
        throw new Error(
          "Deployment URL missing; local state preserved for retry.",
        );
      endpoint = resolved;
      state = {
        ...state,
        endpoint: deps.publicUrl ?? endpoint,
        ...(uuid ? { databaseId: uuid } : {}),
      };
      await writeWorkerOutput(deps, state, workerBindings);
    },
    "upload Worker, assets, and secrets atomically",
  );
  const mode = deps.sourceKeyMode;
  const keys =
    mode === "skip"
      ? "no source keys"
      : mode === "env"
        ? "nonempty source keys from the environment"
        : "source keys entered privately";
  steps.push({
    line: `# Upload MGMT_TOKEN, CONSENT_SECRET on first setup, and ${keys}. Remove the temporary file afterward.`,
  });
  cf(
    ["deploy", "--prebuilt", "--no-provision"],
    async (run) => {
      await run(undefined, { cwd: deps.dir });
      await privateJson(path.join(deps.dir, "state.json"), {
        ...state,
        consentSecret: undefined,
      });
      deps.print(`Deployed: ${endpoint}/mcp\nNext: litscout pair`);
    },
    "bind the configured or returned public origin for MCP",
  );
  return steps;
}

export async function deployWorker(
  deps: CliDeps,
  bindDatabase?: DatabaseBindings,
  dryRun = false,
  allowOverBudget = false,
) {
  const steps = deploymentSteps(deps, bindDatabase, allowOverBudget);
  if (dryRun) {
    const database = deps.workerName + "-db";
    const uuid = await findDatabaseByName(deps, database).catch(() => {
      throw new UsageError(
        "cf could not list D1 databases. Check your Cloudflare authentication before previewing deploy.",
      );
    });
    const plan = await migrationPlan(deps, uuid);
    return {
      commands: [
        ...migrationMessages(plan, allowOverBudget),
        ...steps.flatMap(({ line }) => (line ? [line] : [])),
      ],
      migrations: plan.migrations,
      remaining: plan.remaining,
      resetAt: plan.resetAt,
    };
  }
  deploymentKeyMode(deps);
  for (const { execute } of steps) {
    if (execute) await execute();
  }
}
async function admin(
  deps: CliDeps,
  state: LocalState,
  command: string,
  id?: string,
): Promise<void> {
  if (!state.endpoint)
    throw new Error("Deployment incomplete; run litscout deploy again.");
  const response = await deps.fetch(`${state.endpoint}/admin/${command}`, {
    method: ["pair", "revoke"].includes(command) ? "POST" : "GET",
    headers: {
      authorization: `Bearer ${state.token}`,
      "content-type": "application/json",
    },
    body: id ? JSON.stringify({ id }) : undefined,
  });
  if (!response.ok)
    throw new Error(`Management request failed (HTTP ${response.status})`);
  const data = (await response.json()) as { code?: string };
  deps.print(
    command === "pair"
      ? `Connector: ${state.endpoint}/mcp\nPairing code: ${data.code}\nExpires in 10 minutes.`
      : JSON.stringify(data, null, 2),
  );
}
export function managementOptions(args: readonly string[]) {
  const [command, id, ...extra] = args;
  if (!command || ["help", "--help", "-h"].includes(command)) {
    if (id !== undefined) throw new Error("Use help without arguments");
    return { command: "help" };
  }
  if (!commands.includes(command))
    throw new Error("Unknown command; use --help");
  if (extra.length || (id && command !== "revoke") || id?.startsWith("-"))
    throw new Error("Unexpected arguments; enter keys at the private prompt");
  if (command === "revoke" && !id)
    throw new Error("Client id required: litscout revoke <id>");
  return { command, id };
}
export async function runCli(
  args: readonly string[],
  deps: CliDeps,
): Promise<void> {
  const { command, id } = managementOptions(args);
  if (command === "help") {
    deps.print(
      `LitScout: ${commands.join(", ")}, watch, abstracts\nKeys are entered privately, never as arguments.\nwatch --since YYYY-MM-DD --venues <file>: journal and conference papers as JSON Lines (see docs/sources.md).\nabstracts < items.jsonl: fill missing abstracts by DOI, arXiv ID or title, JSON Lines in and out (see docs/sources.md).`,
    );
    return;
  }
  if (command === "deploy") {
    await deployWorker(deps);
    return;
  }
  const state = await readState(deps.dir);
  if (command === "keys") {
    const secrets = await sourceKeys(deps);
    if (Object.keys(secrets).length) {
      await withSecretFile(
        deps,
        {
          secrets: Object.fromEntries(
            Object.entries(secrets).map(([k, text]) => [
              k,
              { type: "secret_text", text },
            ]),
          ),
        },
        (file) =>
          deps.run([
            "workers",
            "secrets",
            "bulk-edit",
            "--worker",
            state.name,
            "--file",
            file,
          ]),
      );
    }
    deps.print("Source keys updated.");
    return;
  }
  if (command === "destroy") {
    if (
      (await deps.prompt("Delete this Worker and its OAuth KV? Type yes")) !==
      "yes"
    ) {
      deps.print("Cancelled.");
      return;
    }
    await deps.run(["workers", "delete", state.name, "--force"]);
    if (state.namespaceId)
      await deps.run([
        "kv",
        "namespaces",
        "delete",
        state.namespaceId,
        "--force",
      ]);
    await rm(path.join(deps.dir, "state.json"));
    await rm(path.join(deps.dir, ".cloudflare"), {
      recursive: true,
      force: true,
    });
    await rm(path.join(deps.dir, "wrangler.jsonc"), { force: true });
    deps.print("Deployment removed.");
    return;
  }
  await admin(deps, state, command, id);
}
