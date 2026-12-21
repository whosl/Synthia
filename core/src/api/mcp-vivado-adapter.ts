import { createHash } from "node:crypto";
import { ConnectorError, type ConnectorDiscovery, type ConnectorJobSnapshot, type ConnectorPort, type EvidenceContent, type EvidenceContentOptions, type EvidenceManifest, type SubmitJobParams } from "./connector-port.ts";

type Renderer = (request: Record<string, unknown>, inputDir: string, outputDir: string) => string;

interface McpToolResponse {
  readonly result?: { readonly content?: readonly { readonly type?: string; readonly text?: string }[] };
  readonly error?: { readonly code?: number; readonly message?: string };
}

interface WorkspaceFile {
  readonly path: string;
  readonly sizeBytes: number;
  readonly sha256?: string;
}

interface WorkspaceFileContent extends WorkspaceFile {
  readonly content: string;
  readonly offset?: number;
  readonly limit?: number | null;
  readonly totalChars?: number;
  readonly nextOffset?: number | null;
}

interface McpRunResult {
  readonly status?: string;
  readonly errorCode?: string;
  readonly workspace?: string;
  readonly stdout?: string;
  readonly stderr?: string;
  readonly exitCode?: number | null;
}

const MCP_CAPABILITIES = [
  ["discover_toolchain", "node", "toolchain_snapshot"],
  ["query_parts", "part_query", "part_list"],
  ["validate_sources", "source_manifest", "source_validation"],
  ["simulate", "simulation_request", "simulation_result"],
  ["synthesize", "synthesis_request", "synthesis_result"],
  ["implement", "implementation_request", "bitstream_artifact"],
  ["report_drc", "design_request", "drc_report"],
  ["report_sta", "design_request", "sta_report"],
  ["report_resources", "design_request", "resource_report"],
] as const;

function tclQuote(value: string): string {
  return `{${value.replace(/[{}]/g, (character) => `\\${character}`)}}`;
}

function safeWorkspaceId(value: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value)) {
    throw new ConnectorError("CONFIG_INVALID", "MCP workspace id is invalid", false);
  }
}

function safeRelativePath(value: string): void {
  if (!value || value.startsWith("/") || value.includes("\\") || value.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new ConnectorError("CONFIG_INVALID", "MCP file path is invalid", false);
  }
}

function stageFile(path: string, content: string | Uint8Array): string {
  safeRelativePath(path);
  const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
  return [
    `file mkdir [file dirname ${tclQuote(`input/${path}`)}]`,
    `set synthiaFile [open ${tclQuote(`input/${path}`)} wb]`,
    `puts -nonewline $synthiaFile [binary decode base64 ${tclQuote(bytes.toString("base64"))}]`,
    "close $synthiaFile",
  ].join("\n");
}

function parseJsonRpcBody(body: string, contentType: string): McpToolResponse {
  if (contentType.toLowerCase().includes("text/event-stream")) {
    const data = body.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim()).filter(Boolean).at(-1);
    if (!data) throw new ConnectorError("MCP_PROTOCOL_ERROR", "MCP returned an empty event stream", true);
    return JSON.parse(data) as McpToolResponse;
  }
  return JSON.parse(body) as McpToolResponse;
}

export interface McpVivadoAdapterOptions {
  readonly endpoint: string;
  readonly token: string;
  readonly connectorId: string;
  readonly projectScope?: readonly string[];
  readonly fetchImpl?: typeof fetch;
  readonly renderVivadoScript: Renderer;
  readonly renderWaveformScript: (outputDir: string, limitBytes: number) => string;
  readonly vcdLimitBytes?: number;
}

/** Core ConnectorPort backed by the workstation's direct Vivado MCP endpoint.
 * MCP remains behind Core, so the agent still submits governed jobs and Core
 * continues to persist job state and evidence manifests. */
export class McpVivadoAdapter implements ConnectorPort {
  readonly connectorId: string;
  private readonly endpoint: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly projectScope?: readonly string[];
  private readonly renderVivadoScript: Renderer;
  private readonly renderWaveformScript: McpVivadoAdapterOptions["renderWaveformScript"];
  private readonly vcdLimitBytes: number;
  private readonly jobs = new Map<string, McpRunResult>();

  constructor(options: McpVivadoAdapterOptions) {
    this.endpoint = new URL(options.endpoint).toString();
    this.token = options.token;
    this.connectorId = options.connectorId;
    this.projectScope = options.projectScope;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.renderVivadoScript = options.renderVivadoScript;
    this.renderWaveformScript = options.renderWaveformScript;
    this.vcdLimitBytes = options.vcdLimitBytes ?? 16 * 1024 * 1024;
  }

  private assertProject(projectId: string): void {
    if (this.projectScope && !this.projectScope.includes(projectId)) {
      throw new ConnectorError("PROJECT_NOT_ALLOWED", "project not allowed by Vivado MCP scope", false);
    }
  }

  private async callTool(name: string, arguments_: Record<string, unknown>): Promise<unknown> {
    let response: Response;
    try {
      response = await this.fetchImpl(this.endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          authorization: `Bearer ${this.token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: `${name}-${Date.now()}-${Math.random()}`, method: "tools/call", params: { name, arguments: arguments_ } }),
      });
    } catch (error) {
      throw new ConnectorError("MCP_UNAVAILABLE", error instanceof Error ? error.message : "MCP request failed", true);
    }
    const body = await response.text();
    if (!response.ok) throw new ConnectorError(response.status === 401 ? "MCP_UNAUTHORIZED" : "MCP_UNAVAILABLE", body.slice(0, 512), response.status >= 500);
    let envelope: McpToolResponse;
    try { envelope = parseJsonRpcBody(body, response.headers.get("content-type") ?? ""); }
    catch { throw new ConnectorError("MCP_PROTOCOL_ERROR", "MCP response was not valid JSON", true); }
    if (envelope.error) throw new ConnectorError("MCP_TOOL_FAILED", envelope.error.message ?? "MCP tool failed", false);
    const text = envelope.result?.content?.find((item) => item.type === "text")?.text;
    if (text === undefined) return envelope.result;
    try { return JSON.parse(text); } catch { return text; }
  }

  async discover(projectId: string): Promise<ConnectorDiscovery> {
    this.assertProject(projectId);
    const version = await this.callTool("vivado_version", {});
    if (typeof version !== "object" || version === null) throw new ConnectorError("MCP_PROTOCOL_ERROR", "vivado_version response malformed", true);
    return {
      capabilities: MCP_CAPABILITIES.map(([operation, inputKind, outputKind]) => ({ operation, version: "vivado-mcp-1", runClasses: ["exploratory"], inputKind, outputKind, execution: "vivado_mcp" })),
      drift: false,
      toolchainProfileHash: createHash("sha256").update(JSON.stringify(version)).digest("hex"),
    };
  }

  async submitJob(params: SubmitJobParams): Promise<ConnectorJobSnapshot> {
    this.assertProject(params.projectId);
    if (params.runClass !== "exploratory") throw new ConnectorError("MCP_RUN_CLASS_UNSUPPORTED", "direct Vivado MCP supports exploratory runs only", false);
    const workspace = params.jobId;
    safeWorkspaceId(workspace);
    const p = params.parameters;
    const request: Record<string, unknown> = {
      jobId: params.jobId,
      projectId: params.projectId,
      runClass: params.runClass,
      inputHash: params.inputHash,
      operation: params.operation,
      ...(p.top === undefined ? {} : { top: p.top }),
      ...(p.testbench === undefined ? {} : { testbench: p.testbench }),
      ...(p.part === undefined ? {} : { part: p.part }),
      ...(p.stopBeforeBitstream === undefined ? {} : { stopBeforeBitstream: p.stopBeforeBitstream }),
      ...(p.sources.length === 0 ? {} : { sources: p.sources }),
      ...(p.constraints.length === 0 ? {} : { constraints: p.constraints }),
      ...(p.timeoutMs === undefined ? {} : { timeoutMs: p.timeoutMs }),
      toolchain: { vivadoBinary: "vivado", ...(p.part === undefined ? {} : { part: p.part }) },
    };
    const staged = [...p.sources, ...p.constraints].map((file) => stageFile(file.path, file.content));
    if (params.operation === "simulate") staged.push(stageFile("output/waveform.tcl", this.renderWaveformScript("output", this.vcdLimitBytes)));
    const script = [...staged, this.renderVivadoScript(request, "input", "output")].join("\n");
    const run = await this.callTool("run_tcl", { script, workspace, ...(p.timeoutMs === undefined ? {} : { timeout_ms: p.timeoutMs }) }) as McpRunResult;
    this.jobs.set(params.jobId, run);
    return this.snapshot(params.jobId, run);
  }

  async queryStatus(projectId: string, jobId: string): Promise<ConnectorJobSnapshot> {
    this.assertProject(projectId);
    const cached = this.jobs.get(jobId);
    if (cached) return this.snapshot(jobId, cached);
    const meta = await this.readFile(jobId, "output/run-meta.json");
    let run: McpRunResult;
    try { run = JSON.parse(meta.content) as McpRunResult; }
    catch { throw new ConnectorError("MCP_PROTOCOL_ERROR", "run-meta.json is malformed", true); }
    this.jobs.set(jobId, run);
    return this.snapshot(jobId, run);
  }

  async fetchEvidence(projectId: string, jobId: string): Promise<EvidenceManifest> {
    this.assertProject(projectId);
    const listed = await this.callTool("list_workspace_files", { workspace: jobId });
    if (!Array.isArray(listed)) throw new ConnectorError("MCP_PROTOCOL_ERROR", "workspace file listing malformed", true);
    const entries = (listed as WorkspaceFile[]).filter((file) => file.path.startsWith("output/") && file.path !== "output/").map((file) => ({
      name: file.path.slice("output/".length),
      uri: `mcp://${jobId}/${file.path}`,
      sha256: typeof file.sha256 === "string" && /^[0-9a-f]{64}$/i.test(file.sha256) ? file.sha256 : "0".repeat(64),
      sizeBytes: Number(file.sizeBytes),
      mediaType: file.path.endsWith(".json") ? "application/json" : file.path.endsWith(".vcd") || file.path.endsWith(".log") || file.path.endsWith(".rpt") || file.path.endsWith(".tcl") ? "text/plain" : "application/octet-stream",
    }));
    return { jobId, entries };
  }

  async fetchEvidenceContent(projectId: string, jobId: string, name: string, options?: EvidenceContentOptions): Promise<EvidenceContent> {
    this.assertProject(projectId);
    safeRelativePath(name);
    const range = options?.range;
    const file = await this.readFile(jobId, `output/${name}`, range);
    return {
      name,
      ...(range ? { range: { offset: file.offset ?? range.offset, limit: file.limit ?? range.limit, totalChars: file.totalChars ?? file.content.length, nextOffset: file.nextOffset ?? null } } : {}),
      sizeBytes: file.sizeBytes,
      content: file.content,
      sha256: file.sha256 ?? "0".repeat(64),
      truncated: file.nextOffset !== undefined && file.nextOffset !== null,
      mediaType: name.endsWith(".json") ? "application/json" : "text/plain",
    };
  }

  private async readFile(workspace: string, path: string, range?: { readonly offset: number; readonly limit: number }): Promise<WorkspaceFileContent> {
    return await this.callTool("read_workspace_file", {
      workspace,
      path,
      ...(range ? { offset: range.offset, limit: range.limit } : {}),
    }) as WorkspaceFileContent;
  }

  private snapshot(jobId: string, run: McpRunResult): ConnectorJobSnapshot {
    const state = run.status === "succeeded" ? "succeeded" : run.status === "timeout" ? "timeout" : run.status === "error" ? "lost" : "failed";
    return { jobId, state, ...(run.errorCode ? { errorCode: run.errorCode } : {}), outputSha256: createHash("sha256").update(JSON.stringify(run)).digest("hex") };
  }
}

export async function createMcpVivadoAdapterFromEnv(env: Record<string, string | undefined> = process.env): Promise<McpVivadoAdapter> {
  const endpoint = env.SYNTHIA_VIVADO_MCP_URL;
  const token = env.SYNTHIA_VIVADO_MCP_TOKEN;
  if (!endpoint || !token) throw new Error("SYNTHIA_VIVADO_MCP_URL and SYNTHIA_VIVADO_MCP_TOKEN are required");
  const modulePath = "../../../connector/vivado.ts";
  const module = await import(modulePath) as unknown as {
    renderVivadoScript: Renderer;
    renderWaveformScript: (outputDir: string, limitBytes: number) => string;
  };
  const scope = env.SYNTHIA_VIVADO_MCP_PROJECT_SCOPE?.split(",").map((value) => value.trim()).filter(Boolean);
  const configuredLimit = env.SYNTHIA_VCD_LIMIT_MB ? Number(env.SYNTHIA_VCD_LIMIT_MB) : 16;
  if (!Number.isInteger(configuredLimit) || configuredLimit < 1 || configuredLimit > 64) throw new Error("CONFIG_INVALID:SYNTHIA_VCD_LIMIT_MB (1..64)");
  return new McpVivadoAdapter({
    endpoint,
    token,
    connectorId: env.SYNTHIA_VIVADO_MCP_CONNECTOR_ID ?? "vivado-mcp-local",
    projectScope: scope,
    renderVivadoScript: module.renderVivadoScript,
    renderWaveformScript: module.renderWaveformScript,
    vcdLimitBytes: configuredLimit * 1024 * 1024,
  });
}
