/** Portable restore and local launch. Run from a clone on the destination PC. */
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dir, "..");
const data = resolve(process.env.SYNTHIA_WORKSTATION_DATA_DIR || join(homedir(), ".synthia-workstation"));
const env = { ...process.env };
const bun = process.execPath;
const snapshotName = "synthia-workstation-20261222.tar.gz.gpg";
const snapshotSha256 = "1c84d8660dbca1b29d9b55883fa7c82d18d882c491cae423bc4d5e63f8806152";
const releaseUrl = "https://github.com/whosl/Synthia/releases/download/workstation-migration-20261222";

function required(name: string): string {
  const value = env[name];
  if (!value) throw new Error(`Set ${name} in your local .env.workstation file.`);
  return value;
}

async function run(command: string[], cwd = root, childEnv = env, capture = false): Promise<string> {
  const child = Bun.spawn(command, { cwd, env: childEnv, stdin: "ignore", stdout: capture ? "pipe" : "inherit", stderr: "inherit" });
  const output = capture ? await new Response(child.stdout as ReadableStream).text() : "";
  if (await child.exited !== 0) throw new Error(`${command[0]} failed`);
  return output;
}

export async function fileSha256(path: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

interface SnapshotPart {
  name: string;
  size: number;
  sha256: string;
}

/** A published encrypted archive may be distributed in verified chunks. */
async function downloadArchive(archive: string): Promise<void> {
  if (await access(archive).then(() => true, () => false)) return;
  if (basename(archive) !== snapshotName) throw new Error(`Migration archive not found: ${archive}`);
  const directory = dirname(archive);
  await mkdir(directory, { recursive: true });
  const manifestPath = join(directory, "migration-parts.json");
  if (!await access(manifestPath).then(() => true, () => false)) {
    const response = await fetch(`${releaseUrl}/migration-parts.json`);
    if (!response.ok) throw new Error(`Cannot download migration manifest (${response.status})`);
    await Bun.write(manifestPath, response);
  }
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as {
    archive: string; size: number; sha256: string; parts: SnapshotPart[];
  };
  if (manifest.archive !== snapshotName || manifest.sha256 !== snapshotSha256 || !Array.isArray(manifest.parts)
    || manifest.parts.length < 1 || manifest.parts.length > 100
    || manifest.parts.some((part, index) => part.name !== `${snapshotName}.part-${String(index).padStart(3, "0")}`
      || !Number.isSafeInteger(part.size) || part.size < 1 || part.size > 64 * 1024 * 1024 || !/^[a-f0-9]{64}$/.test(part.sha256))
    || manifest.size !== manifest.parts.reduce((sum, part) => sum + part.size, 0)) {
    throw new Error("Invalid migration parts manifest");
  }
  const stage = await mkdtemp(join(directory, ".synthia-download-"));
  try {
    const pending = [...manifest.parts];
    async function downloadPart(part: SnapshotPart): Promise<void> {
      const path = join(directory, part.name);
      if (await access(path).then(() => true, () => false)) {
        if (Bun.file(path).size === part.size && await fileSha256(path) === part.sha256) return;
        throw new Error(`Invalid existing migration part: ${path}`);
      }
      const tempPath = join(stage, part.name);
      const response = await fetch(`${releaseUrl}/${part.name}`);
      if (!response.ok) throw new Error(`Cannot download ${part.name} (${response.status})`);
      await Bun.write(tempPath, response);
      if (Bun.file(tempPath).size !== part.size || await fileSha256(tempPath) !== part.sha256) {
        throw new Error(`Migration part hash mismatch: ${part.name}`);
      }
      await rename(tempPath, path);
      console.log(`Verified ${part.name}`);
    }
    const downloads = await Promise.allSettled(Array.from({ length: 4 }, async () => {
      for (let part = pending.shift(); part; part = pending.shift()) await downloadPart(part);
    }));
    const failed = downloads.find(result => result.status === "rejected");
    if (failed?.status === "rejected") throw failed.reason;
    const assembled = join(stage, snapshotName);
    for (const part of manifest.parts) {
      await writeFile(assembled, await readFile(join(directory, part.name)), { flag: "a", mode: 0o600 });
    }
    if (Bun.file(assembled).size !== manifest.size || await fileSha256(assembled) !== snapshotSha256) {
      throw new Error("Assembled migration archive SHA-256 mismatch");
    }
    await rename(assembled, archive);
    console.log(`Verified assembled migration archive: ${archive}`);
  } finally {
    await rm(stage, { recursive: true, force: true });
  }
}

function localEnvironment(): Record<string, string | undefined> {
  const coreUrl = `http://127.0.0.1:${env.PORT || "5130"}`;
  const runtimeUrl = `http://127.0.0.1:${env.SYNTHIA_RUNTIME_PORT || "8791"}`;
  return {
    ...env,
    PORT: env.PORT || "5130",
    SYNTHIA_RUNTIME_PORT: env.SYNTHIA_RUNTIME_PORT || "8791",
    SYNTHIA_RUNTIME_HOST: "127.0.0.1",
    SYNTHIA_RUNTIME_MODE: "core",
    SYNTHIA_CORE_URL: coreUrl,
    SYNTHIA_RUNTIME_URL: runtimeUrl,
    SYNTHIA_CONNECTOR_CONFIG: undefined,
    SYNTHIA_WORKSPACES_DIR: join(data, "workspaces"),
    SYNTHIA_TASK_WORKSPACES_DIR: join(data, "workspaces", ".task-workspaces"),
    SYNTHIA_RUNS_DIR: join(data, "runs"),
    SYNTHIA_EVOLUTION_STATE_FILE: join(data, "evolution-scheduler-state.json"),
    SYNTHIA_HISTORICAL_EVIDENCE_DIR: join(data, "evidence"),
    SYNTHIA_FEATURE_HISTORICAL_MATERIALS: "1",
    SYNTHIA_FEATURE_SIDE_TASKS: "1",
    SYNTHIA_FEATURE_FORMAL_DELIVERY: "1",
    SYNTHIA_FEATURE_SELF_EVOLUTION: "1",
    VITE_API_BASE_URL: coreUrl,
    VITE_FEATURE_HISTORICAL_MATERIALS: "1",
    VITE_FEATURE_SIDE_TASKS: "1",
    VITE_FEATURE_FORMAL_DELIVERY: "1",
    VITE_FEATURE_SELF_EVOLUTION: "1",
  };
}

async function install(): Promise<void> {
  for (const dir of [root, join(root, "web"), join(root, "vivado-mcp")]) {
    await run([bun, "install", "--frozen-lockfile"], dir);
  }
  await run([bun, "run", "build"], join(root, "web"), localEnvironment());
}

async function restore(): Promise<void> {
  const archive = resolve(required("SYNTHIA_MIGRATION_ARCHIVE"));
  const passphrase = resolve(required("SYNTHIA_DB_BACKUP_PASSPHRASE_FILE"));
  const database = required("DATABASE_URL");
  await downloadArchive(archive);
  await access(passphrase);
  if (env.SYNTHIA_MIGRATION_SHA256 && await fileSha256(archive) !== env.SYNTHIA_MIGRATION_SHA256.toLowerCase()) {
    throw new Error("Migration archive SHA-256 mismatch");
  }
  try {
    await access(data);
    throw new Error(`Destination data directory already exists: ${data}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const count = await run(["psql", "--no-psqlrc", "--dbname", database, "-At", "-v", "ON_ERROR_STOP=1", "-c",
    "SELECT count(*) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind IN ('r','p','v','m','S','f') AND n.nspname NOT LIKE 'pg_%' AND n.nspname <> 'information_schema'"], root, env, true);
  if (count.trim() !== "0") throw new Error("Restore requires a new, empty PostgreSQL database.");
  await mkdir(dirname(data), { recursive: true });
  const stage = await mkdtemp(join(dirname(data), ".synthia-restore-"));
  const tar = join(stage, "snapshot.tar.gz");
  const extracted = join(stage, "data");
  let databaseRestored = false;
  try {
    await run(["gpg", "--batch", "--yes", "--pinentry-mode", "loopback", "--passphrase-file", passphrase,
      "--output", tar, "--decrypt", archive]);
    // The GPG authentication check must finish before the archive is unpacked.
    await mkdir(extracted, { mode: 0o700 });
    await run(["tar", "-xzf", tar, "-C", extracted]);
    const metadata = JSON.parse(await readFile(join(extracted, "migration.json"), "utf8"));
    if (metadata.format !== "synthia-workstation-v1") throw new Error("Unsupported migration format");
    for (const name of ["database.pgdump", "workspaces", "runs", "evidence"]) await access(join(extracted, name));
    const schedulerState = join(extracted, "runs", "evolution-scheduler-state.json");
    if (await access(schedulerState).then(() => true, () => false)) {
      await rename(schedulerState, join(extracted, "evolution-scheduler-state.json"));
    }
    await run(["pg_restore", "--list", join(extracted, "database.pgdump")], root, env, true);
    await run(["pg_restore", "--single-transaction", "--exit-on-error", "--no-owner", "--no-privileges",
      "--dbname", database, join(extracted, "database.pgdump")]);
    databaseRestored = true;
    await rename(extracted, data);
    // The encrypted source archive remains the backup of the restored database.
    await rm(join(data, "database.pgdump"));
    console.log(`Restored database and data files to ${data}.`);
  } finally {
    if (databaseRestored && await access(extracted).then(() => true, () => false)) {
      console.error(`Database restored. Move the preserved data directory ${extracted} to ${data} before starting Synthia.`);
      await rm(tar, { force: true });
    } else await rm(stage, { recursive: true, force: true });
  }
}

async function configure(): Promise<void> {
  await access(join(data, "migration.json"));
  await run([bun, "run", "db:migrate"]);
  const tokensPath = join(data, "tokens.env");
  if (await access(tokensPath).then(() => true, () => false)) return;
  const tokens = await run([bun, "run", "core/scripts/bootstrap-admin.ts"], root, env, true);
  if (!/^ADMIN_TOKEN=syn_\w+$/m.test(tokens) || !/^TASK_RUNTIME_TOKEN=syn_\w+$/m.test(tokens)) {
    throw new Error("Bootstrap did not return the expected tokens");
  }
  await writeFile(tokensPath, `${tokens.trim()}\nVIVADO_MCP_TOKEN=${randomBytes(32).toString("hex")}\n`, { mode: 0o600, flag: "wx" });
  console.log(`New local credentials saved to ${tokensPath}.`);
}

async function start(): Promise<void> {
  required("DATABASE_URL");
  required("SYNTHIA_MODEL_KEY");
  required("SYNTHIA_MODEL_URL");
  required("SYNTHIA_MODEL_NAME");
  const tokens = Object.fromEntries((await readFile(join(data, "tokens.env"), "utf8")).trim().split(/\r?\n/).map(line => {
    const at = line.indexOf("=");
    return [line.slice(0, at), line.slice(at + 1)];
  }));
  const base = localEnvironment();
  const mcpToken = env.SYNTHIA_VIVADO_MCP_TOKEN || tokens.VIVADO_MCP_TOKEN;
  const mcpPort = env.VIVADO_MCP_PORT || "8450";
  const mcpUrl = env.SYNTHIA_VIVADO_MCP_URL || `http://127.0.0.1:${mcpPort}/mcp`;
  const externalMcp = Boolean(env.SYNTHIA_VIVADO_MCP_URL);
  if (externalMcp && !env.SYNTHIA_VIVADO_MCP_TOKEN) throw new Error("Set SYNTHIA_VIVADO_MCP_TOKEN for the existing MCP server");
  if (!externalMcp) required("VIVADO_BINARY");
  const serviceEnv = {
    ...base,
    SYNTHIA_CORE_TOKEN: tokens.SERVICE_TOKEN,
    SYNTHIA_TASK_RUNTIME_TOKEN: tokens.TASK_RUNTIME_TOKEN,
    SYNTHIA_VIVADO_MCP_URL: mcpUrl,
    SYNTHIA_VIVADO_MCP_TOKEN: mcpToken,
    SYNTHIA_EVOLUTION_DISTILLER_TOKEN: tokens.EVOLUTION_DISTILLER_TOKEN,
    SYNTHIA_EVOLUTION_CURATOR_TOKEN: tokens.EVOLUTION_CURATOR_TOKEN,
    SYNTHIA_EVOLUTION_SCHEDULER_TOKEN: tokens.EVOLUTION_SCHEDULER_TOKEN,
    SYNTHIA_EVOLUTION_EVALUATOR_TOKEN: tokens.EVOLUTION_EVALUATOR_TOKEN,
    SYNTHIA_EVOLUTION_MODEL_KEY: env.SYNTHIA_EVOLUTION_MODEL_KEY || env.SYNTHIA_MODEL_KEY,
    SYNTHIA_EVOLUTION_MODEL_NAME: env.SYNTHIA_EVOLUTION_MODEL_NAME || env.SYNTHIA_MODEL_NAME,
  };
  const webPort = env.SYNTHIA_WORKSTATION_WEB_PORT || "5173";
  const ports = [base.PORT!, base.SYNTHIA_RUNTIME_PORT!, webPort, ...(externalMcp ? [] : [mcpPort])].map(Number);
  if (new Set(ports).size !== ports.length || ports.some(port => !Number.isInteger(port) || port < 1 || port > 65535)) {
    throw new Error("Local service ports must be distinct integers from 1 to 65535");
  }
  for (const port of ports) {
    const probe = Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } });
    probe.stop();
  }
  const children: Bun.Subprocess[] = [];
  function launch(command: string[], cwd = root, childEnv: Record<string, string | undefined> = serviceEnv): void {
    children.push(Bun.spawn(command, { cwd, env: childEnv, stdin: "ignore", stdout: "inherit", stderr: "inherit" }));
  }
  async function ready(url: string, token?: string): Promise<void> {
    for (let attempt = 0; attempt < 120; attempt++) {
      if (children.some(child => child.exitCode !== null)) throw new Error("A local service exited during startup");
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(1000), ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}) });
        if (response.ok) return;
      } catch { /* Wait for the process to listen. */ }
      await Bun.sleep(500);
    }
    throw new Error(`Service did not become ready: ${url}`);
  }
  let stopping = false;
  const stop = () => {
    stopping = true;
    for (const child of children) if (child.exitCode === null) child.kill();
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    if (!externalMcp) {
      launch([bun, "src/index.ts"], join(root, "vivado-mcp"), {
        ...serviceEnv, VIVADO_MCP_HOST: "127.0.0.1", VIVADO_MCP_PORT: mcpPort,
        VIVADO_MCP_TOKEN: mcpToken, VIVADO_MCP_WORKSPACE_ROOT: join(data, "mcp-workspaces"),
      });
      await ready(`http://127.0.0.1:${mcpPort}/health`);
    }
    launch([bun, "core/scripts/serve.ts"]);
    await ready(`${base.SYNTHIA_CORE_URL}/api/v1/projects`, tokens.ADMIN_TOKEN);
    launch([bun, "runtime/server.ts"]);
    await ready(`${base.SYNTHIA_RUNTIME_URL}/tasks`);
    if (env.SYNTHIA_WORKSTATION_EVOLUTION_WORKERS === "1") {
      required("SYNTHIA_EVOLUTION_MODEL_URL");
      launch([bun, "runtime/evolution-service.ts"]);
    }
    launch([bun, "node_modules/vite/bin/vite.js", "preview", "--host", "127.0.0.1", "--port", webPort, "--strictPort"], join(root, "web"));
    await ready(`http://127.0.0.1:${webPort}/`);
    console.log(`Synthia is ready at http://127.0.0.1:${webPort}/. Login token: ADMIN_TOKEN in ${join(data, "tokens.env")}`);
    const exit = await Promise.race(children.map(child => child.exited));
    if (!stopping) throw new Error(`A local service exited (${exit})`);
  } finally {
    stop();
    await Promise.all(children.map(child => child.exited));
  }
}

if (import.meta.main) {
  try {
    switch (process.argv[2]) {
      case "install": await install(); break;
      case "download": await downloadArchive(resolve(required("SYNTHIA_MIGRATION_ARCHIVE"))); break;
      case "restore": await restore(); break;
      case "configure": await configure(); break;
      case "setup": await install(); await restore(); await configure(); break;
      case "start": await start(); break;
      default: throw new Error("Usage: bun --env-file=.env.workstation deploy/workstation.ts setup|install|download|restore|configure|start");
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
