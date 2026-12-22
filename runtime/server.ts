import { errorDiagnostic } from "./error-diagnostic.ts";
import { contextUsageDto, newContextUsage } from "./context-usage.ts";
import { normalizeConstraints, type ProjectTurnConfiguration } from "../core/src/services/project-configuration.ts";
/**
 * Synthia Runtime — HTTP task service.
 *
 * Wraps LoopExecutor in a Bun.serve HTTP server with:
 *   POST /tasks                  → async-start a loop agent, 201 {agent_id}
 *   GET  /tasks                  → list all agents
 *   GET  /tasks/:agentId           → agent detail (status, docs, audit, evidence)
 *   POST /tasks/:agentId/resume    → idempotent resume, 200 {resumed:true}
 *
 * Approval auto-resume monitor: polls Core gate-submission state for every
 * awaiting_approval agent every `gatePollMs`; approved → auto-resume;
 * rejected/withdrawn → fail_closed terminal.
 *
 * Disk recovery: on startup, loads .runs/ from disk; agents whose persisted
 * status was "running" are marked "interrupted" (a server-level concept;
 * disk is updated to "failed" with reason).
 *
 * Env (production):
 *   SYNTHIA_RUNTIME_PORT       (default 8790)
 *   SYNTHIA_GATE_POLL_MS       (default 8000)
 *   SYNTHIA_RUNTIME_MODE       offline | core | fake-connector  (default core)
 *   SYNTHIA_NO_GOVERNANCE      1|true to skip gate flow
 *   SYNTHIA_PART               default FPGA part (default xc7k70tfbv676-1)
 *   SYNTHIA_TOOL_MODEL_POLICY_HASH (legacy default synthia-policy-v1; modern
 *                                   GJB_REF_V1 requires explicit lowercase SHA-256)
 *   SYNTHIA_RUNS_DIR           override .runs/ directory (tests)
 *   SYNTHIA_MODEL_URL / KEY / NAME  (real model, non-offline mode)
 *   SYNTHIA_MODEL_API               chat-completions | anthropic-messages (default chat-completions)
 *   SYNTHIA_MODEL_REASONING_EFFORT  (optional; sent as reasoning_effort. 当前保 xhigh，
 *                                    见 specs/agent-stream-benchmark.md §4.2)
 *   SYNTHIA_MODEL_CHAT_MAX_TOKENS   (free-agent 输出上限, default 16384；GLM Anthropic 思考与正文共享)
 *   SYNTHIA_MODEL_TOOL_MAX_TOKENS   (流水线工具阶段, default 4096)
 *   SYNTHIA_MODEL_STREAM_FALLBACK   0|false 关掉「流式失败降级为非流式」(default on)
 *   SYNTHIA_FEATURE_HISTORICAL_MATERIALS 1|true 显式开启历史资料上下文 (default off)
 *   SYNTHIA_FEATURE_SELF_EVOLUTION 1|true 显式开启 Learned Skill 闭环 (default off)
 *   SYNTHIA_CORE_TOKEN / URL        (ordinary Core governance/main connector)
 *   SYNTHIA_TASK_RUNTIME_TOKEN      (singleton-scope task callbacks/side capability)
 *
 * Usage:
 *   bun run runtime/server.ts                    # core mode, port 8790
 *   SYNTHIA_RUNTIME_MODE=offline bun run runtime/server.ts   # offline smoke
 */

import type { Server } from "bun";

// ── loop + persistence ──────────────────────────────────────────────────────
import { LoopExecutor, FakeVivadoConnector, successBehavior } from "./loop.ts";
import {
  newAgentId,
  createAgentState,
  loadAgentState,
  saveAgentState,
  listAgents,
  loadMessageIdempotencyRecords,
  saveMessageIdempotencyRecords,
  type RuntimeMessageIdempotencyRecord,
} from "./agent-state.ts";
import type {
  AuditEvent, EvidenceSummary, GateId, GovernanceClient, LoopModel,
  LoopConnector, LoopResult, RegisteredRevision, AgentState, StageId,
  ProjectInfo, TerminalCause,
} from "./types.ts";
// 值导入（上面那块是 import type，`new` 不到）：offline / fake-connector /
// SYNTHIA_NO_GOVERNANCE 三条路径都要实例化它。
import { NoGovernanceClient } from "./types.ts";

// ── shared deps ──────────────────────────────────────────────────────────────
import {
  CounterScriptedModel,
  buildCoreApiConnector,
  buildCoreGovernanceClient,
  buildCoreTaskClient,
  buildCoreTaskEvolutionClient,
  buildCoreTaskWorkspaceClient,
} from "./deps.ts";
import { createRuntimeModelFromEnv } from "./runtime-model.ts";
import { SkillLoader } from "./skill-loader.ts";
import type { SkillPrompts } from "./skill-loader.ts";

// ── free-agent mode (spec 001-agent-freedom) ────────────────────────────────
import {
  appendSystemNoteToConversation,
  createFreeAgentSession,
  loadFreeAgentConversation,
  SIDE_TASK_COMPLETION_TOOL,
  type ContextPolicy,
  type FreeAgentDeps,
} from "./free-agent.ts";
import { assembleSkillTools } from "./skill-tools.ts";
import { assembleGateTools } from "./gate-tools.ts";
import { assembleJobEvidenceTool } from "./job-evidence-tool.ts";
import { assembleVivadoTool } from "./vivado-tool.ts";
import { assembleSkillDocTool } from "./skill-doc-tool.ts";
import { assembleWorkspaceReadTool } from "./workspace-read-tool.ts";
import { assembleWordDocumentTool } from "./word-document-tool.ts";
import { assembleLearnedSkillTools } from "./learned-skill-tools.ts";
import type { TaskEvolutionClient } from "./evolution-client.ts";
import {
  buildContextSnapshotBundle,
  buildHistoricalMaterialReferenceContext,
} from "./context-snapshot.ts";
import { buildAgentDoc, composeSystemPrompt } from "./agent-doc.ts";
import type {
  AgentTool,
  FreeAgentSession,
  ConversationalModel,
  PromptStreamOptions,
} from "./agent-types.ts";
import { StreamHub, type StreamEvent } from "./stream-hub.ts";
import { sha256Hex } from "../core/src/hashing.ts";
import { FORMAL_G4_OPERATIONS } from "./formal-flow.ts";
import {
  normalizeWorkspacePath,
  type RuntimeTaskKind,
  type TaskAuthorizationScope,
  type TaskConversationClient,
  type TaskConversationEventResult,
  type TaskWorkspaceClient,
} from "./task-workspace-client.ts";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type ServerStatus =
  | "idle" | "running" | "awaiting_user" | "awaiting_approval"
  | "succeeded" | "failed" | "fail_closed"
  | "interrupted";

export interface AgentHandle {
  readonly agentId: string;
  readonly taskId?: string;
  readonly taskKind?: RuntimeTaskKind;
  /** Project agents are durable conversations; runs and sides are bounded. */
  readonly agentRole: "project" | "run" | "side";
  configEpoch?: number;
  readonly parentTaskId?: string;
  readonly workspaceId?: string;
  readonly authorization?: TaskAuthorizationScope;
  readonly inputHash?: string;
  readonly taskDescriptorHash?: string;
  /** Core-issued tasks start only after Core commits and binds their task row. */
  executionStarted: boolean;
  readonly projectId: string;
  readonly processInstanceId: string;
  readonly projectType?: string;
  readonly processVersionId?: string | null;
  readonly processProfileId?: string | null;
  readonly processProfileName?: string | null;
  readonly processProfileVersion?: string | null;
  readonly executionMode: "free" | "engineering";
  readonly task: string;
  part: string;
  readonly createdAt: string;
  status: ServerStatus;
  currentStage: StageId;
  awaitingGate?: GateId;
  busy: boolean;
  audit: AuditEvent[];
  evidence: EvidenceSummary[];
  docs: Partial<Record<StageId, RegisteredRevision>>;
  endedReason?: string;
  /** Structured terminal cause (governance_rejected = not resumable). */
  terminalCause?: TerminalCause;
  // deps retained for resume
  readonly model: LoopModel;
  readonly connector: LoopConnector;
  readonly governance: GovernanceClient;
  /** Append-only Core callback for every Core-owned main or side task. */
  readonly taskEvents?: TaskConversationClient;
  readonly taskWorkspace?: TaskWorkspaceClient;
  readonly evolution?: TaskEvolutionClient;
  readonly skillPrompts: SkillPrompts;
  readonly toolModelPolicyHash: string;
  // latest persisted state (mirrors disk; updated via onStateChange)
  currentState?: AgentState;
}

export interface AgentDeps {
  readonly model: LoopModel;
  readonly connector: LoopConnector;
  readonly governance: GovernanceClient;
  readonly taskEvents?: TaskConversationClient;
  readonly taskWorkspace?: TaskWorkspaceClient;
  readonly evolution?: TaskEvolutionClient;
}

export type DepsFactory = (opts: {
  projectId: string;
  processInstanceId: string;
  taskId?: string;
  taskKind?: RuntimeTaskKind;
  workspaceId?: string;
  authorization?: TaskAuthorizationScope;
  projectType?: string;
  processVersionId?: string;
  processProfileId?: string;
  processProfileName?: string;
  processProfileVersion?: string;
}) => Promise<AgentDeps>;

export interface ServerConfig {
  readonly skillPrompts: SkillPrompts;
  readonly toolModelPolicyHash: string;
  readonly defaultPart: string;
  readonly gatePollMs: number;
  readonly port: number;
  readonly hostname?: string;
  /** Default-off rollout gate. Only literal true enables historical context. */
  readonly historicalMaterialsEnabled?: boolean;
  /** Default-off Learned Skill rollout gate. */
  readonly selfEvolutionEnabled?: boolean;
}

export type ConversationalModelFactory = () => ConversationalModel;

export interface RuntimeMessageIdempotencyStore {
  load(
    agentId: string,
  ): Promise<Readonly<Record<string, RuntimeMessageIdempotencyRecord>>>;
  save(
    agentId: string,
    records: Readonly<Record<string, RuntimeMessageIdempotencyRecord>>,
  ): Promise<void>;
}

const diskMessageIdempotencyStore: RuntimeMessageIdempotencyStore = {
  load: loadMessageIdempotencyRecords,
  save: saveMessageIdempotencyRecords,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const STAGE_PHASE: Readonly<Record<string, string>> = {
  intake: "generate_intake",
  behavior_wave: "generate_behavior_wave",
  architecture: "generate_architecture",
  register_spec: "generate_register_spec",
};

/** Keep task list/detail formal progress byte-for-byte shape compatible. */
export function serializeTaskFormalInput(
  formalFlow: AgentState["formalFlow"],
): Record<string, unknown> | null {
  if (!formalFlow) return null;
  const jobs = Object.fromEntries(FORMAL_G4_OPERATIONS.flatMap((operation) => {
    const job = formalFlow.jobs[operation];
    return job ? [[operation, {
      job_id: job.jobId,
      state: job.state,
      ...(job.evidenceManifestId ? { evidence_manifest_id: job.evidenceManifestId } : {}),
      ...(job.evidenceManifestHash ? { evidence_manifest_hash: job.evidenceManifestHash } : {}),
    }]] : [];
  }));
  return {
    status: formalFlow.status,
    approval_id: formalFlow.approvalId,
    preview: {
      schema: formalFlow.preview.schema,
      work_version_id: formalFlow.preview.workVersionId,
      snapshot_id: formalFlow.preview.snapshotId,
      readiness_id: formalFlow.preview.readinessId,
      authorized_task_id: formalFlow.preview.authorizedTaskId,
      prerequisite_baseline_id: formalFlow.preview.prerequisiteBaselineId,
      target_part: formalFlow.preview.targetPart,
      toolchain_profile_hash: formalFlow.preview.toolchainProfileHash,
      constraints_complete: formalFlow.preview.constraintsComplete,
      purpose: formalFlow.preview.purpose,
      allowed_operations: formalFlow.preview.allowedOperations,
      files: formalFlow.preview.files.map((file) => ({
        revision_id: file.revisionId,
        path: file.path,
        role: file.role,
        sha256: file.sha256,
        size_bytes: file.sizeBytes,
        storage_uri: file.storageUri,
      })),
      input_hash: formalFlow.preview.inputHash,
      preview_hash: formalFlow.preview.previewHash,
    },
    jobs,
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function assembleSideTaskCompletionTool(): AgentTool {
  return {
    name: SIDE_TASK_COMPLETION_TOOL,
    description:
      "仅当本侧边探索已经完成、结果可以立即密封且不再需要用户补充信息时调用。" +
      "调用后给出最终结论；普通文本回复不会结束任务，而会进入 awaiting_user。",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    async execute() {
      return {
        content: JSON.stringify({ accepted: true, next: "seal_after_final_reply" }),
      };
    },
  };
}

function optionalBodyString(
  body: Record<string, unknown>,
  snakeKey: string,
  camelKey: string,
): string | undefined {
  const value = body[snakeKey] ?? body[camelKey];
  return typeof value === "string" && value.trim() ? value : undefined;
}

function inferExecutionMode(state: AgentState): "free" | "engineering" {
  if (state.executionMode) return state.executionMode;
  // Pre-P1 free sessions used this stable task label; old pipeline states use
  // the user's task text. Unknown states fail toward the governed path.
  return state.task === "free-agent session" ? "free" : "engineering";
}

class RuntimeProjectConfigError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "RuntimeProjectConfigError";
  }
}

interface CoreIssuedTaskDescriptor {
  readonly taskId: string;
  readonly kind: RuntimeTaskKind;
  readonly agentRole: "project" | "run" | "side";
  readonly parentTaskId?: string;
  readonly workspaceId?: string;
  readonly authorization: TaskAuthorizationScope;
  readonly inputHash: string;
  readonly descriptorHash: string;
}

function parseCoreIssuedTaskDescriptor(
  body: Record<string, unknown>,
  projectId: string,
  task: string,
): CoreIssuedTaskDescriptor | null {
  const rawTaskId = body.task_id;
  const rawKind = body.task_kind;
  if (rawTaskId === undefined && rawKind === undefined) return null;
  const taskId = requireTaskIdentifier("task_id", rawTaskId);
  if (rawKind !== "main" && rawKind !== "side") {
    throw new RuntimeProjectConfigError(400, "task_descriptor_invalid", "task_kind must be main or side");
  }
  const kind = rawKind;
  const executionIntent = body.execution_intent;
  if (
    executionIntent !== undefined
    && executionIntent !== "project_agent"
    && executionIntent !== "run"
    && executionIntent !== "side_agent"
  ) {
    throw new RuntimeProjectConfigError(
      400,
      "task_descriptor_invalid",
      "execution_intent must be project_agent, run, or side_agent",
    );
  }
  const agentRole: "project" | "run" | "side" = kind === "side"
    ? "side"
    : executionIntent === "project_agent"
      ? "project"
      : "run";
  if (kind === "side" && executionIntent !== undefined && executionIntent !== "side_agent") {
    throw new RuntimeProjectConfigError(
      400,
      "task_descriptor_invalid",
      "side task execution_intent must be side_agent",
    );
  }
  const parentTaskId = body.parent_task_id === undefined || body.parent_task_id === null
    ? undefined
    : requireTaskIdentifier("parent_task_id", body.parent_task_id);
  const workspaceId = body.workspace_id === undefined || body.workspace_id === null
    ? undefined
    : requireTaskIdentifier("workspace_id", body.workspace_id);
  if (kind === "side" && (!parentTaskId || !workspaceId)) {
    throw new RuntimeProjectConfigError(
      400,
      "task_descriptor_invalid",
      "side task descriptor requires parent_task_id and workspace_id",
    );
  }
  if (kind === "main" && parentTaskId) {
    throw new RuntimeProjectConfigError(400, "task_descriptor_invalid", "main task cannot have parent_task_id");
  }
  const authorization = parseTaskAuthorization(body.authorization_scope, kind);
  const suppliedInputHash = body.input_hash;
  if (
    suppliedInputHash !== undefined &&
    (typeof suppliedInputHash !== "string" || !/^[0-9a-f]{64}$/.test(suppliedInputHash))
  ) {
    throw new RuntimeProjectConfigError(400, "task_descriptor_invalid", "input_hash must be lowercase sha256");
  }
  const descriptorHash = sha256Hex(canonicalJson({
    schema: "runtime-task-dispatch.v1",
    taskId,
    projectId,
    kind,
    agentRole,
    executionIntent: executionIntent ?? null,
    parentTaskId: parentTaskId ?? null,
    workspaceId: workspaceId ?? null,
    task,
    authorization,
    projectType: body.project_type ?? null,
    processInstanceId: body.process_instance_id ?? null,
    processVersionId: body.process_version_id ?? null,
    processProfileId: body.process_profile_id ?? null,
    processProfileName: body.process_profile_name ?? null,
    processProfileVersion: body.process_profile_version ?? null,
    part: body.part ?? null,
    inputHash: suppliedInputHash ?? null,
    ...(body.permission_skip_all !== undefined ? { permissionSkipAll: body.permission_skip_all } : {}),
    ...(body.permission_policy_audit !== undefined ? { permissionPolicyAudit: body.permission_policy_audit } : {}),
  }));
  return {
    taskId,
    kind,
    agentRole,
    ...(parentTaskId ? { parentTaskId } : {}),
    ...(workspaceId ? { workspaceId } : {}),
    authorization,
    inputHash: typeof suppliedInputHash === "string" ? suppliedInputHash : descriptorHash,
    descriptorHash,
  };
}

function parseTaskAuthorization(value: unknown, kind: RuntimeTaskKind): TaskAuthorizationScope {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new RuntimeProjectConfigError(400, "task_descriptor_invalid", "authorization_scope is required");
  }
  const row = value as Record<string, unknown>;
  const schema = row.schema;
  const workspace = row.workspace;
  if (schema !== "task-scope.v1" || (workspace !== "project" && workspace !== "isolated")) {
    throw new RuntimeProjectConfigError(400, "task_descriptor_invalid", "authorization_scope schema/workspace is invalid");
  }
  const readPaths = taskPathArray(row.read_paths, "read_paths");
  const writePaths = taskPathArray(row.write_paths, "write_paths");
  const runClasses = stringList(row.run_classes, "run_classes");
  const allowedTools = row.allowed_tools === undefined
    ? undefined
    : stringList(row.allowed_tools, "allowed_tools");
  const canSubmitGates = requiredBoolean(row.can_submit_gates, "can_submit_gates");
  const canCreateMilestones = requiredBoolean(row.can_create_milestones, "can_create_milestones");
  const canStartFormalRuns = requiredBoolean(row.can_start_formal_runs, "can_start_formal_runs");
  const frozenSideReadPaths = ["rtl/**", "tb/**", "doc/**", "prj/constr/**"];
  const sideReadPathsValid =
    readPaths.length === frozenSideReadPaths.length &&
    frozenSideReadPaths.every((path) => readPaths.includes(path));
  const sideWritePathsValid = writePaths.every((path) =>
    !/[?*\[\]{}]/.test(path) &&
    ["rtl/", "tb/", "doc/", "prj/constr/"].some((prefix) => path.startsWith(prefix))
  );
  if (
    kind === "side" &&
    (
      workspace !== "isolated" ||
      !sideReadPathsValid ||
      !sideWritePathsValid ||
      runClasses.length !== 1 ||
      runClasses[0] !== "exploratory" ||
      canSubmitGates ||
      canCreateMilestones ||
      canStartFormalRuns
    )
  ) {
    throw new RuntimeProjectConfigError(
      409,
      "side_task_scope_invalid",
      "side tasks require the frozen read roots, exact write paths, isolated workspace, exploratory-only runs, and no formal governance capabilities",
    );
  }
  return {
    schema,
    workspace,
    read_paths: readPaths,
    write_paths: writePaths,
    run_classes: runClasses,
    ...(allowedTools ? { allowed_tools: allowedTools } : {}),
    can_submit_gates: canSubmitGates,
    can_create_milestones: canCreateMilestones,
    can_start_formal_runs: canStartFormalRuns,
  };
}

function requireTaskIdentifier(field: string, value: unknown): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 160 ||
    value === "." ||
    value === ".." ||
    !/^[A-Za-z0-9._:-]+$/.test(value)
  ) {
    throw new RuntimeProjectConfigError(400, "task_descriptor_invalid", `${field} is invalid`);
  }
  return value;
}

function taskPathArray(value: unknown, field: string): string[] {
  const paths = stringList(value, field);
  try {
    return paths.map(normalizeWorkspacePath);
  } catch (error) {
    throw new RuntimeProjectConfigError(
      400,
      "task_descriptor_invalid",
      `${field} contains an invalid path: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function stringList(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length === 0 || !value.every((item) => typeof item === "string" && item.length > 0)) {
    throw new RuntimeProjectConfigError(400, "task_descriptor_invalid", `${field} must be a non-empty string array`);
  }
  const list = value as string[];
  if (new Set(list).size !== list.length) {
    throw new RuntimeProjectConfigError(400, "task_descriptor_invalid", `${field} must not contain duplicates`);
  }
  return [...list];
}

function requiredBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    throw new RuntimeProjectConfigError(400, "task_descriptor_invalid", `${field} must be boolean`);
  }
  return value;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const row = value as Record<string, unknown>;
  return `{${Object.keys(row)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(row[key])}`)
    .join(",")}}`;
}

interface ProjectRuntimeFacts {
  readonly projectType?: "free" | "engineering";
  readonly processVersionId?: string | null;
  readonly processProfileId?: string | null;
  readonly processProfileName?: string | null;
  readonly processProfileVersion?: string | null;
}

interface ResolvedProjectRuntime extends ProjectRuntimeFacts {
  readonly executionMode: "free" | "engineering";
  readonly processInstanceId: string;
  readonly part: string;
}

function normalizeKnownProjectType(projectType: string | undefined): "free" | "engineering" | undefined {
  if (projectType === undefined) return undefined;
  if (projectType === "free" || projectType === "engineering") return projectType;
  throw new RuntimeProjectConfigError(409, "project_type_unsupported", `unsupported project_type: ${projectType}`);
}

function factsFromProjectInfo(info: ProjectInfo | null): ProjectRuntimeFacts {
  if (!info) return {};
  return {
    projectType: normalizeKnownProjectType(info.projectType),
    ...(info.processVersionId !== undefined ? { processVersionId: info.processVersionId } : {}),
    ...(info.processProfileId !== undefined ? { processProfileId: info.processProfileId } : {}),
    ...(info.processProfileName !== undefined ? { processProfileName: info.processProfileName } : {}),
    ...(info.processProfileVersion !== undefined ? { processProfileVersion: info.processProfileVersion } : {}),
  };
}

function coalesceNullableString(...values: readonly (string | null | undefined)[]): string | null | undefined {
  for (const value of values) {
    if (value !== undefined) return value;
  }
  return undefined;
}

function supportedProfileId(facts: ProjectRuntimeFacts): string | null {
  return facts.processProfileId ?? facts.processVersionId ?? null;
}

const PROCESS_RUNTIME_FACT_KEYS = [
  "processVersionId",
  "processProfileId",
  "processProfileVersion",
  "processProfileName",
] as const satisfies readonly (keyof ProjectRuntimeFacts)[];

function isNonEmptyString(value: string | null | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function assertSupportedProjectRuntime(facts: ProjectRuntimeFacts): void {
  const hasProcessFacts = PROCESS_RUNTIME_FACT_KEYS.some(
    (key) => facts[key] !== undefined && facts[key] !== null,
  );
  if (!facts.projectType) {
    if (hasProcessFacts) {
      throw new RuntimeProjectConfigError(
        409,
        "project_type_missing",
        "project_type is required when process profile facts are present",
      );
    }
    // Pre-P1/no-governance callers may have no project-model facts at all.
    // That compatibility path is deliberately distinct from a partial modern
    // binding, which is rejected above.
    return;
  }

  if (facts.projectType === "free") {
    const configured = PROCESS_RUNTIME_FACT_KEYS.filter(
      (key) => facts[key] !== undefined && facts[key] !== null,
    );
    if (configured.length > 0) {
      throw new RuntimeProjectConfigError(
        409,
        "project_process_profile_invalid",
        `free project process fields must all be null: ${configured.join(", ")}`,
      );
    }
    return;
  }

  const missing = PROCESS_RUNTIME_FACT_KEYS.filter((key) => !isNonEmptyString(facts[key]));
  if (missing.length > 0) {
    throw new RuntimeProjectConfigError(
      409,
      "project_process_profile_invalid",
      `engineering project is missing frozen process facts: ${missing.join(", ")}`,
    );
  }

  const processVersionId = facts.processVersionId!;
  const processProfileId = facts.processProfileId!;
  const processProfileVersion = facts.processProfileVersion!;
  if (processVersionId !== processProfileId || processProfileVersion !== processProfileId) {
    throw new RuntimeProjectConfigError(
      409,
      "project_process_profile_conflict",
      `frozen process aliases disagree: process_version_id=${processVersionId}, ` +
        `process_profile_id=${processProfileId}, process_profile_version=${processProfileVersion}`,
    );
  }
  const profile = processProfileId;
  if (profile && profile !== "GJB_REF_V1" && profile !== "LEGACY_COMPAT") {
    throw new RuntimeProjectConfigError(
      409,
      "project_process_profile_unsupported",
      `unsupported process profile: ${profile}`,
    );
  }
}

function assertCompleteCoreProjectRuntime(facts: ProjectRuntimeFacts): void {
  if (!facts.projectType) {
    throw new RuntimeProjectConfigError(
      409,
      "project_type_missing",
      "Core project facts are missing project_type",
    );
  }
  if (facts.projectType === "free") {
    const notNull = PROCESS_RUNTIME_FACT_KEYS.filter((key) => facts[key] !== null);
    if (notNull.length > 0) {
      throw new RuntimeProjectConfigError(
        409,
        "project_process_profile_invalid",
        `Core free-project process fields must be explicit null: ${notNull.join(", ")}`,
      );
    }
    return;
  }
  assertSupportedProjectRuntime(facts);
}

function assertMatchingFact(
  key: string,
  requestValue: string | null | undefined,
  coreValue: string | null | undefined,
): void {
  if (requestValue !== undefined && coreValue !== undefined && requestValue !== coreValue) {
    throw new RuntimeProjectConfigError(
      409,
      "project_process_profile_mismatch",
      `request ${key} ${requestValue} does not match Core ${key} ${coreValue}`,
    );
  }
}

function mergeProjectRuntimeFacts(
  request: ProjectRuntimeFacts,
  core: ProjectRuntimeFacts,
): ProjectRuntimeFacts {
  if (request.projectType && core.projectType && request.projectType !== core.projectType) {
    throw new RuntimeProjectConfigError(
      409,
      "project_type_mismatch",
      `request project_type ${request.projectType} does not match Core project_type ${core.projectType}`,
    );
  }
  assertMatchingFact("process_version_id", request.processVersionId, core.processVersionId);
  assertMatchingFact("process_profile_id", request.processProfileId, core.processProfileId);
  assertMatchingFact("process_profile_name", request.processProfileName, core.processProfileName);
  assertMatchingFact("process_profile_version", request.processProfileVersion, core.processProfileVersion);
  const projectType = core.projectType ?? request.projectType;
  const processVersionId = coalesceNullableString(core.processVersionId, request.processVersionId);
  const processProfileId = coalesceNullableString(core.processProfileId, request.processProfileId);
  const processProfileName = coalesceNullableString(core.processProfileName, request.processProfileName);
  const processProfileVersion = coalesceNullableString(core.processProfileVersion, request.processProfileVersion);
  const merged: ProjectRuntimeFacts = {
    ...(projectType ? { projectType } : {}),
    ...(processVersionId !== undefined ? { processVersionId } : {}),
    ...(processProfileId !== undefined ? { processProfileId } : {}),
    ...(processProfileName !== undefined ? { processProfileName } : {}),
    ...(processProfileVersion !== undefined ? { processProfileVersion } : {}),
  };
  assertSupportedProjectRuntime(merged);
  return merged.projectType === "free"
    ? {
        ...merged,
        processVersionId: null,
        processProfileId: null,
        processProfileName: null,
        processProfileVersion: null,
      }
    : merged;
}

function resolveProjectRuntime(input: {
  readonly requestFacts: ProjectRuntimeFacts;
  readonly coreInfo: ProjectInfo | null;
  readonly requestedMode: unknown;
  readonly rawProcessInstanceId: unknown;
  /**
   * Core-owned side tasks use a synthetic task-local execution context even
   * when their parent project is free.  This is not a process-instance
   * attachment: it is the isolation identity that keeps side-task state out of
   * the project's formal/free main session.
   */
  readonly sideTaskId?: string;
  readonly projectId: string;
  readonly requestedPart: unknown;
  readonly defaultPart: string;
}): ResolvedProjectRuntime {
  const coreFacts = factsFromProjectInfo(input.coreInfo);
  if (input.coreInfo !== null) assertCompleteCoreProjectRuntime(coreFacts);
  const facts = mergeProjectRuntimeFacts(input.requestFacts, coreFacts);
  const legacyMode: "free" | "engineering" = input.requestedMode === "agent" ? "free" : "engineering";
  const frozenProfile = supportedProfileId(facts);
  // LEGACY_COMPAT preserves access to old projects but must never be treated
  // as adoption of the new GJB reference loop. Core also sends mode="agent"
  // for this path; the frozen profile is authoritative if that hint is absent.
  const executionMode: "free" | "engineering" = frozenProfile === "LEGACY_COMPAT"
    ? "free"
    : facts.projectType === "engineering" && frozenProfile === "GJB_REF_V1"
      ? "engineering"
      : facts.projectType === "free"
        ? "free"
        : legacyMode;
  if (
    input.rawProcessInstanceId !== undefined &&
    (typeof input.rawProcessInstanceId !== "string" || input.rawProcessInstanceId.trim().length === 0)
  ) {
    throw new RuntimeProjectConfigError(
      400,
      "bad_request",
      "process_instance_id must be a non-empty string when supplied",
    );
  }
  if (
    facts.projectType === "free" &&
    typeof input.rawProcessInstanceId === "string" &&
    input.rawProcessInstanceId !== `free:${input.projectId}` &&
    input.rawProcessInstanceId !== (input.sideTaskId ? `task:${input.sideTaskId}` : null)
  ) {
    throw new RuntimeProjectConfigError(
      409,
      "project_process_instance_invalid",
      "free projects cannot be attached to a process instance",
    );
  }
  const processInstanceId = typeof input.rawProcessInstanceId === "string" && input.rawProcessInstanceId
    ? input.rawProcessInstanceId
    : executionMode === "free"
      ? `free:${input.projectId}`
      : "";
  if (!processInstanceId) {
    throw new RuntimeProjectConfigError(
      400,
      "bad_request",
      "process_instance_id is required for engineering projects",
    );
  }
  const requestedPart = typeof input.requestedPart === "string" ? input.requestedPart.trim() : "";
  // A modern Core project is allowed to have no target part at creation. Only
  // the legacy/no-governance path retains SYNTHIA_PART as a compatibility
  // default; authoritative project facts must never be overwritten by it.
  const hasAuthoritativeProjectFacts = input.coreInfo !== null || facts.projectType !== undefined;
  const part = requestedPart || (!hasAuthoritativeProjectFacts && executionMode === "engineering"
    ? input.defaultPart
    : "");
  return { ...facts, executionMode, processInstanceId, part };
}

async function readProjectInfo(
  governance: GovernanceClient,
  projectId: string,
): Promise<ProjectInfo | null> {
  if (governance instanceof NoGovernanceClient) return null;
  try {
    return await governance.getProjectInfo(projectId);
  } catch (e) {
    if (e instanceof RuntimeProjectConfigError) throw e;
    const msg = e instanceof Error ? e.message : String(e);
    throw new RuntimeProjectConfigError(503, "project_fact_unavailable", `failed to read project facts: ${msg}`);
  }
}

/**
 * 环境变量 → 会话上下文压缩策略。默认启用（200k 窗口兜底）——长会话不设
 * 防护撞窗口是既成事实的坑；SYNTHIA_MODEL_CONTEXT_WINDOW 用于按网关实际
 * 窗口校准分母。
 */
function contextPolicyFromEnv(
  env: Record<string, string | undefined>,
): { contextPolicy: ContextPolicy } {
  const windowTokens = Number(env.SYNTHIA_MODEL_CONTEXT_WINDOW);
  const ratio = Number(env.SYNTHIA_MODEL_COMPACT_RATIO);
  const keep = Number(env.SYNTHIA_MODEL_COMPACT_KEEP_RESULTS);
  const budget = Number(env.SYNTHIA_MODEL_COMPACT_TOOL_BUDGET);
  const keepTokens = Number(env.SYNTHIA_MODEL_COMPACT_SUMMARY_KEEP);
  const summaryOff = env.SYNTHIA_MODEL_COMPACT_SUMMARY === "0" || env.SYNTHIA_MODEL_COMPACT_SUMMARY === "false";
  return {
    contextPolicy: {
      contextWindow: Number.isFinite(windowTokens) && windowTokens > 0 ? windowTokens : 200_000,
      windowSource: Number.isFinite(windowTokens) && windowTokens > 0 ? "configured" : "default",
      enforceEstimatedBudget: true,
      outputReserveTokens: Number(env.SYNTHIA_MODEL_CHAT_MAX_TOKENS) > 0 && Number.isFinite(Number(env.SYNTHIA_MODEL_CHAT_MAX_TOKENS)) ? Number(env.SYNTHIA_MODEL_CHAT_MAX_TOKENS) : 16_384,
      ...(Number.isFinite(ratio) && ratio > 0 && ratio < 1 ? { compactTriggerRatio: ratio } : {}),
      ...(Number.isFinite(keep) && keep >= 0 ? { keepToolResults: keep } : {}),
      ...(Number.isFinite(budget) && budget > 0 ? { toolResultBudgetChars: budget } : {}),
      ...(summaryOff ? { summaryEnabled: false } : {}),
      ...(Number.isFinite(keepTokens) && keepTokens > 0 ? { summaryKeepTokens: keepTokens } : {}),
    },
  };
}

/**
 * 环境变量 → 权限交互配置。SYNTHIA_AGENT_PERMISSION_TOOLS 逗号分隔；
 * 未配置时默认只把 vivado_run 列为可请求（占用共享 Vivado 资源的操作）。
 * 挂起的权限请求无超时，一直挂到用户裁决；红线工具不在此机制内——
 * beforeToolCall 永远硬拦。
 */
function permissionDepsFromEnv(
  env: Record<string, string | undefined>,
): { permissionTools: readonly string[]; maxToolRounds: number } {
  const raw = env.SYNTHIA_AGENT_PERMISSION_TOOLS;
  const tools = raw === undefined
    ? ["vivado_run"]
    : raw.split(",").map((t) => t.trim()).filter(Boolean);
  const rounds = Number(env.SYNTHIA_AGENT_MAX_TOOL_ROUNDS);
  return {
    permissionTools: tools,
    maxToolRounds: Number.isFinite(rounds) && rounds >= 0 ? Math.floor(rounds) : 0,
  };
}

function depsFactoryInput(projectId: string, runtime: {
  readonly processInstanceId: string;
  readonly projectType?: string;
  readonly processVersionId?: string | null;
  readonly processProfileId?: string | null;
  readonly processProfileName?: string | null;
  readonly processProfileVersion?: string | null;
}): Parameters<DepsFactory>[0] {
  return {
    projectId,
    processInstanceId: runtime.processInstanceId,
    ...(runtime.projectType ? { projectType: runtime.projectType } : {}),
    ...(runtime.processVersionId ? { processVersionId: runtime.processVersionId } : {}),
    ...(runtime.processProfileId ? { processProfileId: runtime.processProfileId } : {}),
    ...(runtime.processProfileName ? { processProfileName: runtime.processProfileName } : {}),
    ...(runtime.processProfileVersion ? { processProfileVersion: runtime.processProfileVersion } : {}),
  };
}

function descriptorFactoryInput(
  descriptor: CoreIssuedTaskDescriptor,
): Pick<Parameters<DepsFactory>[0], "taskId" | "taskKind" | "workspaceId" | "authorization"> {
  return {
    taskId: descriptor.taskId,
    taskKind: descriptor.kind,
    ...(descriptor.workspaceId ? { workspaceId: descriptor.workspaceId } : {}),
    authorization: descriptor.authorization,
  };
}

function taskCreatedResponse(handle: AgentHandle): Response {
  return json({
    agent_id: handle.agentId,
    ...(handle.taskId ? { task_id: handle.taskId } : {}),
    ...(handle.taskKind ? { kind: handle.taskKind } : {}),
    parent_task_id: handle.parentTaskId ?? null,
    workspace_id: handle.workspaceId ?? null,
    input_hash: handle.inputHash ?? null,
    status: handle.status,
  }, 201);
}

function errorResponse(status: number, code: string, message: string): Response {
  return json({ error: { code, message } }, status);
}

const IDEMPOTENCY_IN_PROGRESS_MESSAGE =
  "Idempotent message dispatch has an indeterminate prior outcome and will not be repeated";

/**
 * audit 里的工具载荷比 SSE 那份再收一道。
 *
 * SSE 的 2000 字上限（free-agent.ts 的 STREAM_PAYLOAD_MAX）是「一次性推送」的预算；
 * audit 不一样——GET /tasks/:agentId 每 3 秒整量返回一次 slice，同样的字数会被
 * 反复传几百遍。回看一次工具调用只需要认出「调了什么、给了什么、大概返回什么」，
 * 不需要全文，所以这里按预览尺寸截。真正的全文在证据/产物里。
 */
const AUDIT_TOOL_ARGS_MAX = 400;
const AUDIT_TOOL_RESULT_MAX = 800;

/**
 * 思维链 audit 的截断上限。思维链是「过程可见」的记录，体量远大于工具预览，
 * 给到 32KB；超出部分标注总字数（完整流式内容只在实时会话里有）。
 */
const AUDIT_THINKING_MAX = 32_000;

/** 超长截断并标注，`…（共 N 字）` 让前端知道这是预览而非全部。 */
function clip(s: string, max: number): string {
  return s.length <= max ? s : `${s.slice(0, max)}…（共 ${s.length} 字）`;
}

/**
 * GET /tasks/:agentId 返回的 audit 条数上限。
 *
 * 原来是 50。工具调用落 audit 后，一轮多工具的对话能一口气吃掉十几条，50 会把
 * 更早的用户消息挤出去、对话流开头凭空消失。按上面的预览尺寸算，200 条的最坏
 * 情况约 250KB，3 秒一轮可以接受。
 */
const AUDIT_RESPONSE_LIMIT = 200;

// ---------------------------------------------------------------------------
// RuntimeServer
// ---------------------------------------------------------------------------

export class RuntimeServer {
  private readonly registry = new Map<string, AgentHandle>();
  private readonly sessions = new Map<string, FreeAgentSession>();
  private readonly pendingTaskCreates = new Map<
    string,
    { readonly descriptorHash: string; readonly response: Promise<Response> }
  >();
  private readonly pendingTaskStarts = new Map<string, Promise<Response>>();
  private readonly pendingTaskMessages = new Map<
    string,
    { readonly fingerprint: string; readonly response: Promise<Response> }
  >();
  private readonly pendingTaskAborts = new Map<
    string,
    { readonly fingerprint: string; readonly response: Promise<Response> }
  >();
  private readonly messageIdempotencyRecords = new Map<
    string,
    Map<string, RuntimeMessageIdempotencyRecord>
  >();
  private readonly messageIdempotencyLoads = new Map<
    string,
    Promise<Map<string, RuntimeMessageIdempotencyRecord>>
  >();
  private readonly messageIdempotencyWrites = new Map<string, Promise<void>>();
  /**
   * One message may classify an idle session and invoke prompt while another
   * key is waiting. Serialize that whole dispatch decision per agent so two
   * different idempotency keys cannot both choose the prompt path.
   */
  private readonly messageDispatchTurns = new Map<string, Promise<void>>();
  /**
   * prompt() resolves before its Runtime callback has flushed Core events and
   * (for a side task) sealed the result. Keep that finalization window
   * explicit so an idle session cannot be mistaken for a new-turn opening.
   */
  private readonly activeMessageTurns = new Map<string, string>();
  /** Core's public abort transaction owns the durable cancelled event. */
  private readonly coreOwnedAbortIntents = new Set<string>();
  /** Serialize Core event writes so their database sequence matches the turn. */
  private readonly taskEventChains = new Map<string, Promise<void>>();
  /** Any missing event makes the current Core-owned task ineligible to succeed. */
  private readonly taskEventFailures = new Map<string, unknown>();
  private server?: Server<undefined>;
  private monitorTimer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly config: ServerConfig,
    private readonly depsFactory: DepsFactory,
    private readonly conversationalModelFactory: ConversationalModelFactory = () =>
      createRuntimeModelFromEnv(process.env),
    private readonly messageIdempotencyStore: RuntimeMessageIdempotencyStore =
      diskMessageIdempotencyStore,
  ) {}

  get port(): number { return this.server?.port ?? this.config.port; }
  get url(): string { return `http://127.0.0.1:${this.port}`; }

  // ----- lifecycle -----

  async start(): Promise<void> {
    await this.recover();
    this.startMonitor();
    this.server = Bun.serve({
      port: this.config.port,
      ...(this.config.hostname ? { hostname: this.config.hostname } : {}),
      // Bun 默认 idleTimeout=10s，会在「无字节收发满 10 秒」时直接掐断连接。
      // SSE 长连接在模型推理阶段（实测 8–40 秒）完全静默，落在这个窗口里必被
      // 掐断——而心跳原本是 15s，永远赶不及。这里放到 Bun 上限 255s，真正的
      // 保活交给 HEARTBEAT_MS（见 handleStream）。
      idleTimeout: 255,
      fetch: (req) => this.handle(req),
    });
    process.stderr.write(`[runtime-server] listening on ${this.url}\n`);
  }

  async stop(): Promise<void> {
    this.stopMonitor();
    this.server?.stop(true);
    this.server = undefined;
  }

  /** Force-stop without recovery (tests). */
  async reset(): Promise<void> {
    this.stopMonitor();
    this.server?.stop(true);
    this.server = undefined;
    this.registry.clear();
    this.sessions.clear();
    this.pendingTaskMessages.clear();
    this.pendingTaskAborts.clear();
    this.messageIdempotencyRecords.clear();
    this.messageIdempotencyLoads.clear();
    this.messageIdempotencyWrites.clear();
    this.messageDispatchTurns.clear();
    this.activeMessageTurns.clear();
    this.coreOwnedAbortIntents.clear();
    this.taskEventChains.clear();
    this.taskEventFailures.clear();
  }

  // ----- HTTP routing -----

  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const method = req.method;
    const path = url.pathname;

    try {
      if (method === "POST" && path === "/tasks")
        return await this.handleCreateTask(req);
      if (method === "GET" && path === "/tasks")
        return this.handleListTasks();

      const startMatch = path.match(/^\/tasks\/([^/]+)\/start$/);
      if (method === "POST" && startMatch)
        return await this.handleStart(startMatch[1]!);

      const resumeMatch = path.match(/^\/tasks\/([^/]+)\/resume$/);
      if (method === "POST" && resumeMatch)
        return this.handleResume(resumeMatch[1]!);

      const messageMatch = path.match(/^\/tasks\/([^/]+)\/message$/);
      if (method === "POST" && messageMatch)
        return await this.handleSendMessage(messageMatch[1]!, req);

      const streamMatch = path.match(/^\/tasks\/([^/]+)\/stream$/);
      if (method === "GET" && streamMatch)
        return await this.handleStream(streamMatch[1]!, req);

      const abortMatch = path.match(/^\/tasks\/([^/]+)\/abort$/);
      if (method === "POST" && abortMatch)
        return await this.handleAbort(abortMatch[1]!, req);

      const permissionMatch = path.match(/^\/tasks\/([^/]+)\/permission$/);
      if (method === "POST" && permissionMatch)
        return await this.handlePermission(permissionMatch[1]!, req);

      const taskMatch = path.match(/^\/tasks\/([^/]+)$/);
      if (method === "GET" && taskMatch)
        return this.handleGetTask(taskMatch[1]!);

      return errorResponse(404, "not_found", `unknown endpoint: ${method} ${path}`);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      return errorResponse(500, "internal_error", message);
    }
  }

  /**
   * Start a durably registered Core-owned engineering main.
   *
   * Core invokes this only after committing agent_task + runtime_agent_id. The
   * in-memory flag is flipped before the first await, making concurrent and
   * replayed start calls idempotent.
   */
  private async handleStart(agentId: string): Promise<Response> {
    const pending = this.pendingTaskStarts.get(agentId);
    if (pending) return (await pending).clone();
    const response = this.performStart(agentId);
    this.pendingTaskStarts.set(agentId, response);
    try {
      return (await response).clone();
    } finally {
      this.pendingTaskStarts.delete(agentId);
    }
  }

  private async performStart(agentId: string): Promise<Response> {
    const handle = this.registry.get(agentId);
    if (!handle) return errorResponse(404, "not_found", `agent ${agentId} not found`);
    if (!handle.taskId) {
      return errorResponse(409, "start_not_supported", "only Core-owned tasks support explicit start");
    }
    if (handle.executionStarted) {
      return json({ started: false, status: handle.status, reason: "already_started" });
    }
    if (handle.status !== "idle") {
      return errorResponse(409, "task_not_startable", `agent ${agentId} is ${handle.status}`);
    }

    handle.executionStarted = true;

    if (handle.agentRole === "project" || handle.executionMode === "free") {
      const registeredState = handle.currentState;
      if (registeredState) {
        const startedState: AgentState = {
          ...registeredState,
          runtimeStarted: true,
          status: "running",
          updatedAt: new Date().toISOString(),
        };
        try {
          await saveAgentState(startedState);
          handle.currentState = startedState;
        } catch (error) {
          handle.executionStarted = false;
          throw error;
        }
      }
      const initial = await this.handleSendMessage(
        agentId,
        new Request(`http://runtime.local/tasks/${encodeURIComponent(agentId)}/message`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: handle.task }),
        }),
      );
      if (!initial.ok) {
        // A dependency/setup failure happens before prompt dispatch and remains
        // retryable. A Core callback failure already moved the task to
        // fail_closed, so it must stay started and terminal.
        if (handle.status === "idle") {
          handle.executionStarted = false;
          if (registeredState) {
            const reverted: AgentState = {
              ...registeredState,
              runtimeStarted: false,
              updatedAt: new Date().toISOString(),
            };
            await saveAgentState(reverted);
            handle.currentState = reverted;
          }
        }
        return initial;
      }
      return json({ started: true, status: "running" });
    }

    if (handle.taskKind !== "main") {
      handle.executionStarted = false;
      return errorResponse(409, "start_not_supported", "only a main task may run the engineering pipeline");
    }

    handle.status = "running";
    if (handle.currentState) {
      const started: AgentState = {
        ...handle.currentState,
        runtimeStarted: true,
        status: "running",
        updatedAt: new Date().toISOString(),
      };
      try {
        await saveAgentState(started);
        handle.currentState = started;
      } catch (error) {
        handle.executionStarted = false;
        handle.status = "idle";
        throw error;
      }
    }

    void this.executeAgent(agentId, "initial").catch((error) => {
      process.stderr.write(`[runtime-server] start executeAgent error for ${agentId}: ${error}\n`);
    });
    return json({ started: true, status: "running" });
  }

  // POST /tasks
  private async handleCreateTask(req: Request): Promise<Response> {
    let body: Record<string, unknown>;
    try {
      body = await req.json() as Record<string, unknown>;
    } catch {
      return errorResponse(400, "bad_request", "invalid JSON body");
    }

    const projectId = body.project_id;
    const task = body.task;
    if (typeof projectId !== "string" || !projectId)
      return errorResponse(400, "bad_request", "project_id is required");
    if (typeof task !== "string" || !task)
      return errorResponse(400, "bad_request", "task is required");

    if (body.permission_skip_all !== undefined && typeof body.permission_skip_all !== "boolean") return errorResponse(400, "bad_request", "permission_skip_all must be a boolean");
    if (body.permission_policy_audit !== undefined) {
      const audit = body.permission_policy_audit as Record<string, unknown> | null;
      if (!audit || typeof audit !== "object" || Array.isArray(audit)
        || (audit.actor_type !== "human" && audit.actor_type !== "service" && audit.actor_type !== "user")
        || typeof audit.actor_id !== "string" || !audit.actor_id.trim()
        || typeof audit.set_at !== "string" || !Number.isFinite(Date.parse(audit.set_at))) return errorResponse(400, "bad_request", "permission_policy_audit is invalid");
    }
    let descriptor: CoreIssuedTaskDescriptor | null;
    try {
      descriptor = parseCoreIssuedTaskDescriptor(body, projectId, task);
    } catch (error) {
      if (error instanceof RuntimeProjectConfigError) {
        return errorResponse(error.status, error.code, error.message);
      }
      throw error;
    }

    if (!descriptor) return this.createTaskFromBody(body, projectId, task, null);

    const existing = this.registry.get(descriptor.taskId);
    if (existing) {
      if (existing.taskDescriptorHash === descriptor.descriptorHash) {
        return taskCreatedResponse(existing);
      }
      return errorResponse(
        409,
        "task_descriptor_conflict",
        `task ${descriptor.taskId} already exists with a different descriptor`,
      );
    }

    const pending = this.pendingTaskCreates.get(descriptor.taskId);
    if (pending) {
      if (pending.descriptorHash !== descriptor.descriptorHash) {
        return errorResponse(
          409,
          "task_descriptor_conflict",
          `task ${descriptor.taskId} is being created with a different descriptor`,
        );
      }
      return (await pending.response).clone();
    }

    const response = this.createTaskFromBody(body, projectId, task, descriptor);
    this.pendingTaskCreates.set(descriptor.taskId, {
      descriptorHash: descriptor.descriptorHash,
      response,
    });
    try {
      return (await response).clone();
    } finally {
      this.pendingTaskCreates.delete(descriptor.taskId);
    }
  }

  private async createTaskFromBody(
    body: Record<string, unknown>,
    projectId: string,
    task: string,
    descriptor: CoreIssuedTaskDescriptor | null,
  ): Promise<Response> {
    const rawProcessInstanceId = body.process_instance_id;
    if (descriptor?.kind === "side" && rawProcessInstanceId !== undefined) {
      return errorResponse(
        400,
        "task_descriptor_invalid",
        "side tasks use a task-local execution context and cannot bind a process_instance_id",
      );
    }

    let requestFacts: ProjectRuntimeFacts;
    try {
      const projectType = normalizeKnownProjectType(optionalBodyString(body, "project_type", "projectType"));
      requestFacts = {
        ...(projectType ? { projectType } : {}),
        ...(optionalBodyString(body, "process_version_id", "processVersionId") ? {
          processVersionId: optionalBodyString(body, "process_version_id", "processVersionId"),
        } : {}),
        ...(optionalBodyString(body, "process_profile_id", "processProfileId") ? {
          processProfileId: optionalBodyString(body, "process_profile_id", "processProfileId"),
        } : {}),
        ...(optionalBodyString(body, "process_profile_name", "processProfileName") ? {
          processProfileName: optionalBodyString(body, "process_profile_name", "processProfileName"),
        } : {}),
        ...(optionalBodyString(body, "process_profile_version", "processProfileVersion") ? {
          processProfileVersion: optionalBodyString(body, "process_profile_version", "processProfileVersion"),
        } : {}),
      };
    } catch (e) {
      if (e instanceof RuntimeProjectConfigError) return errorResponse(e.status, e.code, e.message);
      throw e;
    }

    // Build lightweight deps first so Runtime can read Core's project facts
    // before deciding whether this is a free session or governed engineering run.
    const lookupProcessInstanceId =
      typeof rawProcessInstanceId === "string" && rawProcessInstanceId ? rawProcessInstanceId : `lookup:${projectId}`;
    let lookupDeps: AgentDeps;
    let runtime: ResolvedProjectRuntime;
    try {
      lookupDeps = await this.depsFactory({
        projectId,
        processInstanceId: lookupProcessInstanceId,
        ...(descriptor ? descriptorFactoryInput(descriptor) : {}),
      });
      const resolved = resolveProjectRuntime({
        requestFacts,
        coreInfo: await readProjectInfo(lookupDeps.governance, projectId),
        requestedMode: body.mode,
        rawProcessInstanceId: descriptor?.kind === "side"
          ? `task:${descriptor.taskId}`
          : rawProcessInstanceId,
        ...(descriptor?.kind === "side" ? { sideTaskId: descriptor.taskId } : {}),
        projectId,
        requestedPart: body.part,
        defaultPart: this.config.defaultPart,
      });
      // A side task is always an isolated free-agent conversation. Project
      // Agents keep the project's real execution mode and engineering tools;
      // their durable conversational lifecycle is selected by agentRole.
      runtime = descriptor?.agentRole === "side"
        ? { ...resolved, executionMode: "free" }
        : resolved;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (e instanceof RuntimeProjectConfigError) {
        return errorResponse(e.status, e.code, msg);
      }
      return errorResponse(503, "capability_unavailable", `failed to resolve project runtime config: ${msg}`);
    }

    // Build deps before creating state so a factory failure doesn't orphan files.
    let deps: AgentDeps;
    try {
      deps = await this.depsFactory({
        ...depsFactoryInput(projectId, runtime),
        ...(descriptor ? descriptorFactoryInput(descriptor) : {}),
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return errorResponse(503, "capability_unavailable", `failed to build runtime deps: ${msg}`);
    }

    if (descriptor?.kind === "side" && !deps.taskWorkspace) {
      return errorResponse(
        503,
        "capability_unavailable",
        "side task workspace capability is not configured",
      );
    }

    const agentId = descriptor?.taskId ?? newAgentId();
    // Every Core-owned task is registered durably before execution. Core calls
    // the idempotent /start barrier only after its task fact and Runtime binding
    // have committed, including free mains and isolated side tasks.
    const deferCoreTaskStart = descriptor !== null;
    const agentState: AgentState = {
      ...createAgentState({
      agentId,
      ...(descriptor ? {
        taskId: descriptor.taskId,
        taskKind: descriptor.kind,
        agentRole: descriptor.agentRole,
        ...(descriptor.parentTaskId ? { parentTaskId: descriptor.parentTaskId } : {}),
        ...(descriptor.workspaceId ? { workspaceId: descriptor.workspaceId } : {}),
        authorization: descriptor.authorization,
        inputHash: descriptor.inputHash,
        taskDescriptorHash: descriptor.descriptorHash,
      } : {}),
      task, part: runtime.part, projectId, processInstanceId: runtime.processInstanceId,
      ...(runtime.projectType ? { projectType: runtime.projectType } : {}),
      ...(runtime.processVersionId !== undefined ? { processVersionId: runtime.processVersionId } : {}),
      ...(runtime.processProfileId !== undefined ? { processProfileId: runtime.processProfileId } : {}),
      ...(runtime.processProfileName !== undefined ? { processProfileName: runtime.processProfileName } : {}),
      ...(runtime.processProfileVersion !== undefined ? { processProfileVersion: runtime.processProfileVersion } : {}),
      executionMode: runtime.executionMode,
      }),
      ...(deferCoreTaskStart ? { runtimeStarted: false } : {}),
      ...(body.permission_skip_all !== undefined ? { permissionSkipAll: body.permission_skip_all as boolean } : {}),
      ...(body.permission_policy_audit ? { permissionPolicyAudit: body.permission_policy_audit as NonNullable<AgentState["permissionPolicyAudit"]> } : {}),
    };
    await saveAgentState(agentState);

    const handle: AgentHandle = {
      agentId,
      ...(descriptor ? {
        taskId: descriptor.taskId,
        taskKind: descriptor.kind,
        ...(descriptor.parentTaskId ? { parentTaskId: descriptor.parentTaskId } : {}),
        ...(descriptor.workspaceId ? { workspaceId: descriptor.workspaceId } : {}),
        authorization: descriptor.authorization,
        inputHash: descriptor.inputHash,
        taskDescriptorHash: descriptor.descriptorHash,
      } : {}),
      agentRole: descriptor?.agentRole ?? "run",
      executionStarted: !deferCoreTaskStart,
      projectId, processInstanceId: runtime.processInstanceId, task, part: runtime.part,
      ...(runtime.projectType ? { projectType: runtime.projectType } : {}),
      ...(runtime.processVersionId !== undefined ? { processVersionId: runtime.processVersionId } : {}),
      ...(runtime.processProfileId !== undefined ? { processProfileId: runtime.processProfileId } : {}),
      ...(runtime.processProfileName !== undefined ? { processProfileName: runtime.processProfileName } : {}),
      ...(runtime.processProfileVersion !== undefined ? { processProfileVersion: runtime.processProfileVersion } : {}),
      executionMode: runtime.executionMode,
      status: "running",
      currentStage: "intake",
      busy: false,
      audit: [],
      evidence: [],
      docs: {},
      createdAt: agentState.createdAt,
      model: deps.model,
      connector: deps.connector,
      governance: deps.governance,
      ...(deps.taskEvents || deps.taskWorkspace ? {
        taskEvents: deps.taskEvents ?? deps.taskWorkspace,
      } : {}),
      ...(deps.taskWorkspace ? { taskWorkspace: deps.taskWorkspace } : {}),
      ...(deps.evolution ? { evolution: deps.evolution } : {}),
      skillPrompts: this.config.skillPrompts,
      toolModelPolicyHash: this.config.toolModelPolicyHash,
      currentState: agentState,
    };
    this.registry.set(agentId, handle);
    if (body.permission_skip_all !== undefined) this.recordConversationAudit(agentId, "free_agent_permission_initial", JSON.stringify({ skipAll: body.permission_skip_all, ...agentState.permissionPolicyAudit }));

    // mode="agent": free-agent conversation only — do NOT start the GJB
    // pipeline loop. The agent stays idle until /message drives it.
    if (runtime.executionMode === "free") {
      handle.status = "idle";
      return taskCreatedResponse(handle);
    }

    // Core-owned engineering mains are registered first. Core calls /start
    // only after its agent_task row and Runtime binding have committed, so the
    // first callback can never race an invisible database row.
    if (deferCoreTaskStart) {
      handle.status = "idle";
      return taskCreatedResponse(handle);
    }

    // Async start — don't await.
    this.executeAgent(agentId, "initial").catch((e) => {
      process.stderr.write(`[runtime-server] executeAgent error for ${agentId}: ${e}\n`);
    });

    return taskCreatedResponse(handle);
  }

  // GET /tasks
  private handleListTasks(): Response {
    const agents = [...this.registry.values()].map((h) => ({
      agent_id: h.agentId,
      task_id: h.taskId ?? h.agentId,
      project_id: h.projectId,
      kind: h.taskKind ?? "main",
      agent_role: h.agentRole,
      parent_task_id: h.parentTaskId ?? null,
      workspace_id: h.workspaceId ?? null,
      input_hash: h.inputHash ?? null,
      status: h.status,
      // A conversational turn may still expose its preceding durable status
      // (for example awaiting_user) while prompt/tool execution is in flight.
      // The evolution scheduler needs this live fact to prove continuous idle.
      busy: h.busy || this.activeMessageTurns.has(h.agentId),
      current_stage: h.currentStage,
      awaiting_gate: h.awaitingGate ?? null,
      formal_input: serializeTaskFormalInput(h.currentState?.formalFlow),
      created_at: h.createdAt,
      // Liveness for pollers (harness ledger H22): `busy` says a turn is in
      // flight, `updated_at` lets a watcher tell a long turn from a wedged
      // one without opening the SSE stream.
      updated_at: h.currentState?.updatedAt ?? null,
    }));
    return json({ agents });
  }

  // GET /tasks/:agentId
  private handleGetTask(agentId: string): Response {
    const h = this.registry.get(agentId);
    if (!h) return errorResponse(404, "not_found", `agent ${agentId} not found`);

    const docs = Object.entries(h.docs)
      .filter(([, rev]) => rev)
      .map(([stage, rev]) => ({
        phase: STAGE_PHASE[stage] ?? stage,
        path: rev!.contentLocation ?? "",
        artifact_id: rev!.artifactId,
        revision_id: rev!.revisionId,
      }));

    return json({
      agent_id: h.agentId,
      task_id: h.taskId ?? h.agentId,
      project_id: h.projectId,
      kind: h.taskKind ?? "main",
      agent_role: h.agentRole,
      parent_task_id: h.parentTaskId ?? null,
      workspace_id: h.workspaceId ?? null,
      authorization_scope: h.authorization ?? null,
      input_hash: h.inputHash ?? null,
      execution_mode: h.executionMode,
      project_type: h.projectType ?? null,
      process_version_id: h.processVersionId ?? null,
      process_profile_id: h.processProfileId ?? null,
      process_profile_name: h.processProfileName ?? null,
      process_profile_version: h.processProfileVersion ?? null,
      task: h.task,
      status: h.status,
      current_stage: h.currentStage,
      awaiting_gate: h.awaitingGate ?? null,
      formal_input: serializeTaskFormalInput(h.currentState?.formalFlow),
      docs,
      audit: h.audit.slice(-AUDIT_RESPONSE_LIMIT),
      evidence: h.evidence,
      ...(h.endedReason ? { reason: h.endedReason } : {}),
      ...(h.terminalCause ? { terminal_cause: h.terminalCause } : {}),
      // 权限交互快照 + 上下文水位（UI 卡片与环形指示）。
      permission: this.permissionSnapshot(agentId),
      context_usage: (() => {
        const session = this.sessions.get(agentId);
        if (session?.contextUsage) {
          const usage = session.contextUsage();
          return contextUsageDto(usage);
        }
        // 重启后、下一条消息前会话尚未重建：回退到持久化的水位（可能从未
        // 采样过 = null，UI 显示灰环），窗口用部署配置——环不因重启消失。
        const policy = contextPolicyFromEnv(process.env).contextPolicy;
        return contextUsageDto({
          ...newContextUsage(),
          requestState: "restored",
          measuredAt: h.currentState?.contextUsageSnapshot?.measuredAt ?? null,
          promptTokens: h.currentState?.contextPromptTokens ?? null,
          contextWindow: policy.contextWindow,
          windowSource: policy.windowSource ?? "default",
        });
      })(),
    });
  }

  private permissionSnapshot(agentId: string): { pending: unknown; skip_all: boolean } | null {
    const session = this.sessions.get(agentId);
    if (!session?.permissionState) {
      const handle = this.registry.get(agentId);
      return handle ? { pending: null, skip_all: handle.currentState?.permissionSkipAll ?? false } : null;
    }
    const state = session.permissionState();
    return { pending: state.pending, skip_all: state.skipAll };
  }

  /** POST /tasks/:agentId/permission — {callId, allow} 裁决，或 {skipAll} 开关。 */
  private async handlePermission(agentId: string, req: Request): Promise<Response> {
    const session = this.sessions.get(agentId);
    if (!session?.permissionState) return errorResponse(404, "not_found", `agent ${agentId} not found`);
    let body: Record<string, unknown>;
    try {
      body = await req.json() as Record<string, unknown>;
    } catch {
      return errorResponse(400, "invalid_json", "request body must be a JSON object");
    }
    if (typeof body.skipAll === "boolean") {
      session.setPermissionSkipAll(body.skipAll);
      this.recordConversationAudit(agentId, "free_agent_permission_skip", body.skipAll ? "on" : "off");
      const snap = session.permissionState();
      return json({ ok: true, permission: { pending: snap.pending, skip_all: snap.skipAll } });
    }
    const callId = typeof body.callId === "string" ? body.callId : null;
    const allow = body.allow === true;
    if (!callId) return errorResponse(400, "invalid_request", "callId (string) or skipAll (boolean) required");
    const resolved = session.resolvePermission(callId, allow);
    if (!resolved) return errorResponse(409, "permission_not_pending", `no pending permission request for ${callId}`);
    const snap = session.permissionState();
    return json({ ok: true, permission: { pending: snap.pending, skip_all: snap.skipAll } });
  }

  // POST /tasks/:agentId/resume
  private handleResume(agentId: string): Response {
    const h = this.registry.get(agentId);
    if (!h) return errorResponse(404, "not_found", `agent ${agentId} not found`);

    // Governance-rejected agents are permanently terminal — never resumable.
    if (h.terminalCause === "governance_rejected") {
      return errorResponse(
        409, "not_resumable",
        `agent ${agentId} terminated by governance rejection (${h.endedReason ?? "gate rejected"}) — not resumable`,
      );
    }

    // Idempotent: always return {resumed:true} if the agent exists and is not
    // governance-rejected. Only trigger actual execution when resumable and
    // not busy.
    const resumable =
      h.status === "awaiting_approval" ||
      h.status === "interrupted" ||
      h.status === "failed" ||
      h.status === "fail_closed";

    if (!h.busy && resumable && h.agentRole === "run") {
      this.executeAgent(agentId, "resume").catch((e) => {
        process.stderr.write(`[runtime-server] resume executeAgent error for ${agentId}: ${e}\n`);
      });
    }

    return json({ resumed: true });
  }

  // ----- free-agent conversation (spec 001-agent-freedom) -----

  /** agent 是否存在于 registry 或磁盘。 */
  private async agentExists(agentId: string): Promise<boolean> {
    if (this.registry.has(agentId)) return true;
    try {
      return !!(await loadAgentState(agentId));
    } catch {
      return false;
    }
  }

  /**
   * POST /tasks/:agentId/message — 给自由 Agent 发消息（立即 accepted）。
   *
   * 语义（SSE 切片）：不再阻塞等整轮完成。idle/终态 → 后台启动
   * session.prompt（流式回调 → StreamHub → SSE 推送），立即返回
   * `{accepted:true, status}`；running → session.steer（照旧同步语义）。
   * 轮次结果（reply/错误）经 stream 的 `done`/`status` 事件与 GET 详情
   * 的 audit（free_agent_reply/free_agent_reply_error）可查，旧行为的
   * `{reply}` 字段不再返回（前端已改为流式/轮询渲染，轮询路径不受影响）。
   */
  private async handleSendMessage(agentId: string, req: Request): Promise<Response> {
    let body: Record<string, unknown>;
    try {
      body = await req.json() as Record<string, unknown>;
    } catch {
      return errorResponse(400, "bad_request", "invalid JSON body");
    }
    const text = typeof body.text === "string" ? body.text.trim() : "";
    if (!text) return errorResponse(400, "bad_request", "text is required");
    const configuration = body.configuration as ProjectTurnConfiguration | undefined;
    if (configuration !== undefined && (!configuration || typeof configuration !== "object"
      || !Number.isSafeInteger(configuration.epoch) || configuration.epoch < 1
      || (configuration.part !== null && (typeof configuration.part !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(configuration.part) || configuration.part.toLowerCase() === "any")))) {
      return errorResponse(400, "bad_request", "invalid turn configuration");
    }
    if (configuration) {
      const frequency = configuration.target_frequency_mhz;
      if (frequency !== undefined && frequency !== null && (typeof frequency !== "number" || !Number.isFinite(frequency) || frequency <= 0 || frequency > 10000)) return errorResponse(400, "bad_request", "invalid turn frequency");
      if (configuration.constraints !== undefined) {
        try { configuration.constraints = normalizeConstraints(configuration.constraints); }
        catch { return errorResponse(400, "bad_request", "invalid turn constraints"); }
      }
    }

    const idempotencyKey = req.headers.get("idempotency-key");
    if (idempotencyKey !== null) {
      if (
        idempotencyKey.length === 0 ||
        idempotencyKey.length > 256 ||
        /[^\x21-\x7e]/.test(idempotencyKey)
      ) {
        return errorResponse(
          400,
          "idempotency_key_invalid",
          "Idempotency-Key must contain 1-256 visible ASCII characters",
        );
      }
      return this.handleIdempotentMessage(agentId, idempotencyKey, text, configuration);
    }

    return this.withMessageDispatchLock(
      agentId,
      () => this.performSendMessage(agentId, text, configuration),
    );
  }

  private async handleIdempotentMessage(
    agentId: string,
    idempotencyKey: string,
    text: string,
    configuration?: ProjectTurnConfiguration,
  ): Promise<Response> {
    const fingerprint = sha256Hex(JSON.stringify({ text, ...(configuration ? { configuration } : {}) }));
    const pendingKey = `${agentId}\0${idempotencyKey}`;
    const pending = this.pendingTaskMessages.get(pendingKey);
    if (pending) {
      if (pending.fingerprint !== fingerprint) {
        return errorResponse(
          409,
          "idempotency_conflict",
          "Idempotency-Key was already used with a different normalized message",
        );
      }
      return (await pending.response).clone();
    }

    const response = this.withMessageDispatchLock(
      agentId,
      () => this.performIdempotentMessage(
        agentId,
        idempotencyKey,
        fingerprint,
        text,
        configuration,
      ),
    );
    this.pendingTaskMessages.set(pendingKey, { fingerprint, response });
    try {
      return (await response).clone();
    } finally {
      if (this.pendingTaskMessages.get(pendingKey)?.response === response) {
        this.pendingTaskMessages.delete(pendingKey);
      }
    }
  }

  private async withMessageDispatchLock<T>(
    agentId: string,
    dispatch: () => Promise<T>,
  ): Promise<T> {
    const predecessor = this.messageDispatchTurns.get(agentId);
    let release!: () => void;
    const turn = new Promise<void>((resolve) => { release = resolve; });
    this.messageDispatchTurns.set(agentId, turn);
    const waitedAt = Date.now();
    if (predecessor) {
      // P2 observability: a slow predecessor (e.g. a recovery-path session
      // rebuild) silently queues every later message behind the per-agent
      // dispatch lock — the T1 AES run held it for ~30 minutes. Make the
      // queueing visible at 5s and the stall loud at 60s so the next
      // occurrence is diagnosable from the log alone.
      const warning = setTimeout(() => {
        process.stderr.write(`[runtime-server] message dispatch for ${agentId} queued ${Date.now() - waitedAt}ms behind a slow predecessor\n`);
      }, 5_000);
      predecessor.finally(() => clearTimeout(warning));
    }
    await predecessor;
    const dispatchStarted = Date.now();
    try {
      return await dispatch();
    } finally {
      const heldMs = Date.now() - dispatchStarted;
      if (heldMs > 10_000) {
        process.stderr.write(`[runtime-server] message dispatch for ${agentId} took ${heldMs}ms\n`);
      }
      release();
      if (this.messageDispatchTurns.get(agentId) === turn) {
        this.messageDispatchTurns.delete(agentId);
      }
    }
  }

  private async performIdempotentMessage(
    agentId: string,
    idempotencyKey: string,
    fingerprint: string,
    text: string,
    configuration?: ProjectTurnConfiguration,
  ): Promise<Response> {
    if (!(await this.agentExists(agentId))) {
      return errorResponse(404, "not_found", `agent ${agentId} not found`);
    }

    const terminalConflict = this.terminalCoreTaskMessageConflict(agentId);
    if (terminalConflict) return terminalConflict;

    const records = await this.messageRecordsFor(agentId);
    const existing = records.get(idempotencyKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return errorResponse(
          409,
          "idempotency_conflict",
          "Idempotency-Key was already used with a different normalized message",
        );
      }
      // An in-progress intent means Runtime may already have dispatched the
      // message but crashed before it could persist the accepted response.
      // Its durable 409 is therefore replayed instead of guessing and possibly
      // invoking prompt/steer a second time.
      if (existing.state === "in_progress") {
        return errorResponse(
          409,
          "idempotency_in_progress",
          IDEMPOTENCY_IN_PROGRESS_MESSAGE,
        );
      }
      return json(existing.body, existing.status);
    }

    const createdAt = new Date().toISOString();
    const intent: RuntimeMessageIdempotencyRecord = {
      fingerprint,
      state: "in_progress",
      status: 409,
      body: {
        error: {
          code: "idempotency_in_progress",
          message: IDEMPOTENCY_IN_PROGRESS_MESSAGE,
        },
      },
      createdAt,
    };
    records.set(idempotencyKey, intent);
    try {
      // This write is the dispatch barrier: no audit, Core event, steer, or
      // model prompt may happen until the intent is durable.
      await this.persistMessageRecords(agentId, records);
    } catch (error) {
      if (records.get(idempotencyKey) === intent) records.delete(idempotencyKey);
      throw error;
    }

    const response = await this.performSendMessage(agentId, text, configuration);
    if (!response.ok) {
      // performSendMessage only reports accepted/steered after dispatch. A
      // rejected request can safely release its intent, but failure to release
      // remains fail-closed as the durable in-progress response.
      records.delete(idempotencyKey);
      try {
        await this.persistMessageRecords(agentId, records);
      } catch (error) {
        records.set(idempotencyKey, intent);
        throw error;
      }
      return response;
    }

    const responseBody = await response.clone().json() as Record<string, unknown>;
    if (responseBody.accepted !== true && responseBody.steered !== true) {
      records.delete(idempotencyKey);
      try {
        await this.persistMessageRecords(agentId, records);
      } catch (error) {
        records.set(idempotencyKey, intent);
        throw error;
      }
      return response;
    }
    const record: RuntimeMessageIdempotencyRecord = {
      fingerprint,
      state: "completed",
      status: response.status,
      body: responseBody,
      createdAt,
    };
    records.set(idempotencyKey, record);
    await this.persistMessageRecords(agentId, records);
    return response;
  }

  private async messageRecordsFor(
    agentId: string,
  ): Promise<Map<string, RuntimeMessageIdempotencyRecord>> {
    const cached = this.messageIdempotencyRecords.get(agentId);
    if (cached) return cached;
    const pending = this.messageIdempotencyLoads.get(agentId);
    if (pending) return pending;
    const load = this.messageIdempotencyStore.load(agentId).then((records) => {
      const map = new Map(Object.entries(records));
      this.messageIdempotencyRecords.set(agentId, map);
      return map;
    });
    this.messageIdempotencyLoads.set(agentId, load);
    try {
      return await load;
    } finally {
      if (this.messageIdempotencyLoads.get(agentId) === load) {
        this.messageIdempotencyLoads.delete(agentId);
      }
    }
  }

  private async persistMessageRecords(
    agentId: string,
    records: Map<string, RuntimeMessageIdempotencyRecord>,
  ): Promise<void> {
    // Snapshot now rather than when the queued write eventually runs. Parallel
    // keys then produce an ordered sequence of complete ledger states instead
    // of observing later, unbarriered mutations through the shared Map.
    const snapshot = Object.fromEntries(records);
    const previous = this.messageIdempotencyWrites.get(agentId) ?? Promise.resolve();
    const write = previous
      .catch(() => {})
      .then(async () => {
        await this.messageIdempotencyStore.save(agentId, snapshot);
      });
    this.messageIdempotencyWrites.set(agentId, write);
    try {
      await write;
    } finally {
      if (this.messageIdempotencyWrites.get(agentId) === write) {
        this.messageIdempotencyWrites.delete(agentId);
      }
    }
  }

  private async performSendMessage(agentId: string, text: string, configuration?: ProjectTurnConfiguration): Promise<Response> {

    if (!(await this.agentExists(agentId))) {
      return errorResponse(404, "not_found", `agent ${agentId} not found`);
    }

    const terminalConflict = this.terminalCoreTaskMessageConflict(agentId);
    if (terminalConflict) return terminalConflict;

    const registeredHandle = this.registry.get(agentId);
    if (registeredHandle?.taskId && !registeredHandle.executionStarted) {
      return errorResponse(
        409,
        "task_not_started",
        "Core-owned task is registered but has not crossed the explicit start barrier",
      );
    }

    const owner = this.registry.get(agentId);
    if (configuration && owner?.projectType === "free" && owner.agentRole === "project") {
      if (owner.configEpoch !== undefined && configuration.epoch < owner.configEpoch) return errorResponse(409, "configuration_stale", "turn configuration is older than the current binding");
      const existingSession = this.sessions.get(agentId);
      if (existingSession?.status() !== "running" && !this.activeMessageTurns.has(agentId)) {
        const nextPart = configuration.part ?? "";
        if (owner.part !== nextPart || owner.configEpoch !== configuration.epoch) {
          owner.part = nextPart;
          owner.configEpoch = configuration.epoch;
          if (owner.currentState) {
            owner.currentState = { ...owner.currentState, part: nextPart, configEpoch: configuration.epoch, turnConfiguration: configuration };
            await saveAgentState(owner.currentState);
          }
          this.sessions.delete(agentId);
        }
      } else if (owner.part !== (configuration.part ?? "") || (owner.configEpoch !== undefined && owner.configEpoch !== configuration.epoch)) {
        return errorResponse(409, "configuration_busy", "cannot change configuration during an active turn");
      }
    }
    if (owner?.busy || (owner?.executionMode === "engineering" && owner.agentRole === "run")) {
      return errorResponse(409, "pipeline_message_not_supported", "Engineering pipelines cannot accept conversational messages; abort or resume the pipeline through its control endpoint");
    }
    const session = await this.getOrCreateSession(agentId);
    if (!session) {
      return errorResponse(503, "capability_unavailable", "failed to assemble free-agent session (model/governance/snapshot)");
    }

    if (session.status() === "running") {
      // 运行中：注入纠偏上下文（下一工具结束后生效），不开新 prompt。
      this.recordConversationAudit(agentId, "user_message", text);
      await session.steer(text);
      this.recordConversationAudit(agentId, "free_agent_steer");
      return json({ steered: true, status: session.status() });
    }

    if (this.activeMessageTurns.has(agentId)) {
      return errorResponse(
        409,
        "task_turn_finalizing",
        "The active task turn is finalizing and cannot accept another message yet",
      );
    }

    this.recordConversationAudit(agentId, "user_message", text);
    const turnId = crypto.randomUUID();

    // idle/终态：后台启动整轮，立即返回 accepted。同一 agent 同时只允许
    // 一个 prompt（session.prompt 自身对 running 抛错，这里是双保险）。
    const hub = StreamHub.for(agentId);
    hub.emit({ type: "status", status: "running", ts: new Date().toISOString() });
    const startingHandle = this.registry.get(agentId);
    if (startingHandle?.agentRole === "project") {
      // Project Agent turns are independent. A callback failure from an older
      // turn must not poison a later turn after its fresh running event can be
      // written successfully. Bounded Run/Side tasks retain sticky failure
      // tracking so result sealing remains fail-closed.
      this.taskEventFailures.delete(agentId);
    }
    try {
      await this.appendCoreTaskEvent(
        agentId,
        `te-${sha256Hex(`${agentId}\0${turnId}\0status-running`).slice(0, 40)}`,
        "status",
        { turn_id: turnId, status: "running" },
      );
    } catch (error) {
      const reason = `Core task event sync failed before model execution: ${error instanceof Error ? error.message : String(error)}`;
      await this.failClosedCoreTask(agentId, reason);
      hub.emit({ type: "status", status: "fail_closed", ts: new Date().toISOString() });
      return errorResponse(503, "task_event_sync_failed", reason);
    }
    const opts = this.streamOptions(agentId, turnId);
    this.activeMessageTurns.set(agentId, turnId);
    void session.prompt(text, opts)
      .then(async (reply) => {
        this.recordConversationAudit(agentId, "free_agent_reply", reply);
        opts.finalize();
        this.syncHandleFromSession(agentId, session);
        // 思维链先于回复正文入库，保持会话时序。best-effort：core 同步失败不吞
        // 回复（audit 里仍有完整副本，UI 兜底展示）。序号延续工具边界已同步的
        // 部分（nextThinkingSeq），event id 不与中途落库的冲突。
        for (let i = 0; i < opts.reasoningTexts().length; i++) {
          const index = opts.nextThinkingSeq();
          try {
            await this.appendCoreTaskEvent(
              agentId,
              `te-${sha256Hex(`${agentId}\0${turnId}\0thinking\0${index}`).slice(0, 40)}`,
              "assistant_thinking",
              { text: opts.reasoningTexts()[i]! },
            );
          } catch (error) {
            process.stderr.write(
              `[runtime-server] assistant_thinking sync failed for ${agentId}#${index}: ${error instanceof Error ? error.message : String(error)}\n`,
            );
          }
        }
        await this.appendCoreTaskEvent(
          agentId,
          `te-${sha256Hex(`${agentId}\0${turnId}\0assistant`).slice(0, 40)}`,
          "assistant_message",
          { turn_id: turnId, text: reply },
        );

        const handle = this.registry.get(agentId);
        let status: string = handle?.agentRole === "project"
          ? handle.status
          : session.status();
        let settlingEvent: TaskConversationEventResult | undefined;
        if (handle?.taskKind === "side" && handle.taskWorkspace) {
          try {
            // Tool callbacks and the assistant message are awaited individually;
            // this final barrier also catches any earlier queued callback failure.
            await this.flushCoreTaskEvents(agentId);
            if (opts.sideTaskCompletionRequested()) {
              await handle.taskWorkspace.finalizeResult({ summary: reply, tests: [] });
              handle.status = "succeeded";
              status = "succeeded";
              // Core finalizes the result and advances side → succeeded atomically;
              // a standalone succeeded status event is deliberately forbidden.
              if (handle.currentState) {
                const terminal: AgentState = {
                  ...handle.currentState,
                  status: "succeeded",
                  updatedAt: new Date().toISOString(),
                };
                await saveAgentState(terminal);
                handle.currentState = terminal;
              }
            } else {
              settlingEvent = await this.appendCoreTaskEvent(
                agentId,
                `te-${sha256Hex(`${agentId}\0${turnId}\0status-awaiting-user`).slice(0, 40)}`,
                "status",
                { turn_id: turnId, status: "awaiting_user" },
              );
              await this.flushCoreTaskEvents(agentId);
              handle.status = "awaiting_user";
              status = "awaiting_user";
              if (handle.currentState) {
                const awaiting: AgentState = {
                  ...handle.currentState,
                  status: "awaiting_user",
                  updatedAt: new Date().toISOString(),
                };
                await saveAgentState(awaiting);
                handle.currentState = awaiting;
              }
            }
          } catch (error) {
            status = "fail_closed";
            const reason = error instanceof Error ? error.message : String(error);
            await this.failClosedCoreTask(agentId, `result finalization failed: ${reason}`);
          }
        } else {
          settlingEvent = await this.appendCoreTaskEvent(
            agentId,
            `te-${sha256Hex(`${agentId}\0${turnId}\0status-${status}`).slice(0, 40)}`,
            "status",
            { turn_id: turnId, status },
          );
          await this.flushCoreTaskEvents(agentId);
        }
        if (handle?.agentRole === "project" && settlingEvent) {
          await this.sealProjectLearningEpisode(
            handle,
            turnId,
            text,
            reply,
            status,
            settlingEvent.sequence,
            opts.toolEventRange(),
          );
        }
        hub.emit({ type: "done", reply, status, ts: new Date().toISOString() });
        hub.emit({ type: "status", status, ts: new Date().toISOString() });
      })
      .catch(async (e: unknown) => {
        const reason = e instanceof Error ? e.message : String(e);
        process.stderr.write(`[runtime-server] turn failed for ${agentId}: ${errorDiagnostic(e)}\n`);
        this.recordConversationAudit(agentId, "free_agent_reply_error", reason);
        opts.finalize();
        this.syncHandleFromSession(agentId, session);
        const handle = this.registry.get(agentId);
        const cancelled = session.status() === "cancelled";
        const coreOwnsCancellation = cancelled && this.coreOwnedAbortIntents.delete(agentId);
        const recoverableProjectTurn = !cancelled && handle?.agentRole === "project";
        const mustFailClosed = !cancelled && !recoverableProjectTurn
          && !!(handle?.taskEvents ?? handle?.taskWorkspace);
        let status = cancelled ? "cancelled" : mustFailClosed ? "fail_closed" : "failed";
        let projectSettlingEvent: TaskConversationEventResult | undefined;
        if (recoverableProjectTurn) {
          // A Project Agent is a durable conversation, not a bounded Run. A
          // model/network failure ends only this turn: persist the visible error
          // and return the same agent to awaiting_user. If that recovery cannot
          // be written durably, fall back to fail-closed just like other Core
          // callback failures.
          try {
            await this.appendCoreTaskEvent(
              agentId,
              `te-${sha256Hex(`${agentId}\0${turnId}\0assistant-error`).slice(0, 40)}`,
              "assistant_message",
              { turn_id: turnId, text: `[error] ${reason}` },
            );
            projectSettlingEvent = await this.appendCoreTaskEvent(
              agentId,
              `te-${sha256Hex(`${agentId}\0${turnId}\0status-awaiting-user-error`).slice(0, 40)}`,
              "status",
              { turn_id: turnId, status: "awaiting_user", reason },
            );
            await this.flushCoreTaskEvents(agentId);
            if (handle) {
              handle.status = "awaiting_user";
              delete handle.endedReason;
              delete handle.terminalCause;
              if (handle.currentState) {
                // prompt() already persisted its failed request observations.
                // Recover the conversational status from that fresh state,
                // not the pre-turn handle (which would erase context_limit).
                const failedState = await loadAgentState(agentId);
                const {
                  endedReason: _endedReason,
                  terminalCause: _terminalCause,
                  ...recoverableState
                } = failedState;
                const awaiting: AgentState = {
                  ...recoverableState,
                  status: "awaiting_user",
                  updatedAt: new Date().toISOString(),
                };
                await saveAgentState(awaiting);
                handle.currentState = awaiting;
              }
            }
            status = "awaiting_user";
            if (handle && projectSettlingEvent) {
              await this.sealProjectLearningEpisode(
                handle,
                turnId,
                text,
                `[error] ${reason}`,
                status,
                projectSettlingEvent.sequence,
                opts.toolEventRange(),
              );
            }
          } catch (error) {
            status = "fail_closed";
            process.stderr.write(`[runtime-server] turn recovery failed for ${agentId}: ${errorDiagnostic(error)}\n`);
            await this.failClosedCoreTask(
              agentId,
              `project-agent turn recovery failed after ${reason}: ${errorDiagnostic(error)}`,
            );
          }
        } else if (mustFailClosed) {
          await this.failClosedCoreTask(agentId, `task execution failed: ${reason}`);
        } else if (!coreOwnsCancellation) {
          // P1b: a pure free agent (no Core task-event wiring) is a durable
          // conversation, exactly like the project-role branch above — a
          // transport/model failure after retries ends THIS turn, not the
          // agent. Recover to awaiting_user with an in-band system note (the
          // H7 helper) so one resend continues the task, instead of marking
          // the agent failed (the T1 AES run lost ~2.5h to exactly this).
          const handle = this.registry.get(agentId);
          if (handle) {
            handle.status = "awaiting_user";
            delete handle.endedReason;
            delete handle.terminalCause;
            if (handle.currentState) {
              const {
                endedReason: _endedReason,
                terminalCause: _terminalCause,
                ...recoverableState
              } = handle.currentState;
              const awaiting: AgentState = {
                ...recoverableState,
                status: "awaiting_user",
                updatedAt: new Date().toISOString(),
              };
              await saveAgentState(awaiting);
              handle.currentState = awaiting;
            }
          }
          status = "awaiting_user";
          await appendSystemNoteToConversation(
            agentId,
            `模型/传输层错误打断了上一轮（${reason.slice(0, 200)}）。已恢复为待命状态；已完成的工具调用与登记产物有效，请从中断处继续任务。`,
            `turn-error-${turnId}`,
          ).catch(() => undefined);
          await this.appendCoreTaskEvent(
            agentId,
            `te-${sha256Hex(`${agentId}\0${turnId}\0status-${status}`).slice(0, 40)}`,
            "status",
            { turn_id: turnId, status, reason },
          ).catch((error) => this.logTaskSyncFailure(agentId, `${status} status`, error));
        }
        hub.emit({ type: "done", reply: `[error] ${reason}`, status, ts: new Date().toISOString() });
        hub.emit({ type: "status", status, ts: new Date().toISOString() });
      })
      .finally(() => {
        if (this.activeMessageTurns.get(agentId) === turnId) {
          this.activeMessageTurns.delete(agentId);
        }
      });
    this.syncHandleFromSession(agentId, session);
    return json({ accepted: true, status: session.status() });
  }

  /**
   * Project Agents have no task terminal. The committed awaiting_user event is
   * their immutable LearningEpisode boundary. Learning is a recoverable side
   * effect: failure is logged for idempotent replay and never rewrites the
   * already-settled primary conversation outcome.
   */
  private async sealProjectLearningEpisode(
    handle: AgentHandle,
    turnId: string,
    userText: string,
    assistantText: string,
    status: string,
    endEventSequence: number,
    toolRange: { readonly start: number | null; readonly end: number | null },
  ): Promise<void> {
    if (!handle.evolution || !handle.taskId || status !== "awaiting_user") return;
    const observationKey = `turn:${turnId}`;
    const episodeKey = `${observationKey}:${endEventSequence}`;
    const contentHash = sha256Hex(JSON.stringify({
      schema: "project-turn-episode.v1",
      taskId: handle.taskId,
      turnId,
      endEventSequence,
      userText,
      assistantText,
      status,
      toolRange,
    }));
    try {
      await handle.evolution.createEpisode({
        observationKey,
        episodeKey,
        turnId,
        endEventSequence,
        contentHash,
        outcomeClaim: assistantText.slice(0, 2_000),
        toolEventStartSequence: toolRange.start,
        toolEventEndSequence: toolRange.end,
        evidenceRefs: [],
        idempotencyKey: `learning-episode-${sha256Hex(`${handle.taskId}\0${episodeKey}\0${contentHash}`).slice(0, 40)}`,
      });
    } catch (error) {
      this.logTaskSyncFailure(handle.agentId, "seal project LearningEpisode", error);
    }
  }

  /** Core-owned task terminals are immutable even if a free-agent session remains recoverable. */
  private terminalCoreTaskMessageConflict(agentId: string): Response | null {
    const handle = this.registry.get(agentId);
    if (
      !handle?.taskId ||
      handle.agentRole === "project" ||
      (handle.status !== "succeeded" &&
        handle.status !== "failed" &&
        handle.status !== "fail_closed")
    ) {
      return null;
    }
    return errorResponse(
      409,
      "task_terminal",
      `Core-owned task is terminal (${handle.status}) and cannot accept messages`,
    );
  }

  /**
   * GET /tasks/:agentId/stream — SSE 事件流（part/delta/status/done + 心跳）。
   *
   * - 事件按 hub 的单调 seq 有序推送，id=seq（EventSource 重连带回
   *   Last-Event-ID 即续传）；
   * - 心跳为 SSE 注释行（`: hb\n\n`），15s 一次防中间层超时；
   * - 会话 idle 时连接保持（等待下一轮），客户端断开即清理订阅；
   * - agent 不存在 → 404（同步 JSON 错误，不进入流）。
   */
  private async handleStream(agentId: string, req: Request): Promise<Response> {
    if (!(await this.agentExists(agentId))) {
      return errorResponse(404, "not_found", `agent ${agentId} not found`);
    }
    const hub = StreamHub.for(agentId);
    const lastEventId = Number(req.headers.get("last-event-id") ?? "");
    const after = Number.isFinite(lastEventId) && lastEventId > 0 ? lastEventId : undefined;
    // `?from=turn`（前端首连用）只回放当前轮次；断线重连带 Last-Event-ID 精确续传。
    const cursor = after !== undefined
      ? hub.subscribe(after)
      : new URL(req.url).searchParams.get("from") === "turn"
        ? hub.subscribeCurrentTurn()
        : hub.subscribe();
    const encoder = new TextEncoder();
    // 5s：必须显著小于任何中间层的 idle 超时（Bun 默认 10s，Cloudflare 100s），
    // 否则静默期（模型推理 8–40 秒无任何 token）连接会被掐断，前端陷入重连
    // 回放循环、流式输出永远渲染不出来。
    const HEARTBEAT_MS = 5_000;

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        let closed = false;
        const close = (): void => {
          if (closed) return;
          closed = true;
          cursor.stop();
          try { controller.close(); } catch { /* already closed */ }
        };
        req.signal.addEventListener("abort", close);
        const writeEvent = (e: StreamEvent): void => {
          if (closed) return;
          const payload = e.type === "part"
            ? { part: e.part }
            : e.type === "delta"
              ? { partId: e.partId, text: e.text }
              : e.type === "done"
                ? { reply: e.reply, status: e.status, ts: e.ts }
                : e.type === "reset"
                  ? { reason: e.reason }
                  : { status: e.status, ts: e.ts };
          controller.enqueue(encoder.encode(`event: ${e.type}\nid: ${e.seq}\ndata: ${JSON.stringify(payload)}\n\n`));
        };
        // Initial comment so proxies see a body immediately.
        controller.enqueue(encoder.encode(": stream open\n\n"));
        const heartbeat = setInterval(() => {
          if (closed) return;
          try { controller.enqueue(encoder.encode(": hb\n\n")); } catch { close(); }
        }, HEARTBEAT_MS);
        try {
          while (!closed) {
            const batch = await cursor.next();
            if (cursor.stopped) break;
            for (const e of batch) writeEvent(e);
          }
        } catch {
          // stream write failure — fall through to close
        } finally {
          clearInterval(heartbeat);
          close();
        }
      },
      cancel() {
        cursor.stop();
      },
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      },
    });
  }

  /** 流式 prompt 回调 → hub 事件（part 定位用 Map 累计文本）。 */
  private streamOptions(
    agentId: string,
    turnId: string,
  ): PromptStreamOptions & {
    finalize: () => void;
    sideTaskCompletionRequested: () => boolean;
    reasoningTexts: () => readonly string[];
    nextThinkingSeq: () => number;
    toolEventRange: () => { readonly start: number | null; readonly end: number | null };
  } {
    const hub = StreamHub.for(agentId);
    /** partId → {kind, 累计文本}；轮次结束统一补 done 定稿事件。 */
    const parts = new Map<string, { kind: "text" | "reasoning"; text: string }>();
    /** 本轮思维链全文（finalize 时收集未同步的尾部，供同步 core assistant_thinking 事件）。 */
    const reasoningTexts: string[] = [];
    /**
     * 已同步到 Core 的流 cell part id（思维链与叙述）。这两类事件在工具调用
     * 边界增量落库（见 flushPendingCells），finalize 只补未同步的尾部，避免
     * 整轮集中写在所有工具事件之后——那会让 Core 日志的 sequence 丢失轮内
     * 时序，刷新回放变成「先工具后思考/丢中间叙述」。
     */
    const flushedCells = new Set<string>();
    /** 思维链/叙述事件的轮内序号（event id 后缀）。调用边界一致则重放确定。 */
    let thinkingSeq = 0;
    let narrationSeq = 0;
    /**
     * 把已完结、未同步的流 cell（思维链 + 叙述）按流内顺序同步到 Core。模型
     * 发起工具调用时，本轮思考和叙述都已完结（块序保证 reasoning/text 先于
     * tool_use），此时落库 sequence 恰好等于发生序。叙述作为 assistant_message
     * 落库（最终回复仍由收尾的 assistant 事件单独落，id 不冲突）。best-effort：
     * 单条失败记日志继续，不吞掉调用方的工具事件。
     */
    const flushPendingCells = (): Promise<void> => {
      let chain = Promise.resolve();
      for (const [id, cell] of parts) {
        if (!cell.text.trim() || flushedCells.has(id)) continue;
        flushedCells.add(id);
        const text = cell.text;
        if (cell.kind === "reasoning") {
          this.recordConversationAudit(agentId, "free_agent_thinking", clip(text, AUDIT_THINKING_MAX));
          const index = thinkingSeq;
          thinkingSeq += 1;
          chain = chain
            .then(async () => {
              await this.appendCoreTaskEvent(
                agentId,
                `te-${sha256Hex(`${agentId}\0${turnId}\0thinking\0${index}`).slice(0, 40)}`,
                "assistant_thinking",
                { text },
              );
            })
            .catch((error: unknown) => {
              process.stderr.write(
                `[runtime-server] assistant_thinking sync failed for ${agentId}#${index}: ${error instanceof Error ? error.message : String(error)}\n`,
              );
            });
        } else {
          // 轮内叙述：audit 与 Core 双落（legacy 自由 agent 的回放只有 audit 一路；
          // 与最终回复一致，audit 不截断）。
          this.recordConversationAudit(agentId, "free_agent_reply", text);
          const index = narrationSeq;
          narrationSeq += 1;
          chain = chain
            .then(async () => {
              await this.appendCoreTaskEvent(
                agentId,
                `te-${sha256Hex(`${agentId}\0${turnId}\0narration\0${index}`).slice(0, 40)}`,
                "assistant_message",
                { text },
              );
            })
            .catch((error: unknown) => {
              process.stderr.write(
                `[runtime-server] assistant narration sync failed for ${agentId}#${index}: ${error instanceof Error ? error.message : String(error)}\n`,
              );
            });
        }
      }
      return chain;
    };
    /**
     * callId → 工具名/入参。onToolEnd 只带 callId（定稿事件整体替换前一条，
     * 前端沿用已有 part 的 name/args），但落 audit 要写一条自足的记录，
     * 所以在这里把 onToolStart 的 name/args 存着，结束时合并成一条。
     */
    const toolCalls = new Map<string, { name: string; args: string }>();
    let sideTaskCompletionRequested = false;
    /**
     * 当前仍在接收 delta 的流 cell。模型响应的块序是严格的（reasoning/text
     * 结束才会有下一块或 tool_use）：新块开启或工具启动即证明上一块已完结。
     * 在那个时刻就发 done 定稿事件，而不是等整轮 finalize——否则 UI 里每个
     * 中间叙述都保持 streaming 态，全部挂着闪烁光标、思考卡永远显示「思考中」。
     */
    let openPartId: string | null = null;
    const closeOpenPart = (): void => {
      if (!openPartId) return;
      const cell = parts.get(openPartId);
      if (cell) {
        hub.emit({
          type: "part",
          part: { kind: cell.kind, id: openPartId, state: "done", text: cell.text, ts: new Date().toISOString() },
        });
      }
      openPartId = null;
      // 块边界即落库：刚定稿的思维链/叙述立刻同步 Core（原来只等工具边界或
      // finalize）。轮询兜底（刷新重放 stale → reset 的场景）对 thinking 的
      // 盲区因此从「整轮」缩到「块间」。幂等：flushedCells 防重，工具边界的
      // 显式 flush 与这里互不冲突。
      flushPendingCells().catch((error: unknown) => {
        process.stderr.write(
          `[runtime-server] boundary cell sync failed for ${agentId}: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      });
    };
    let firstToolEventSequence: number | null = null;
    let lastToolEventSequence: number | null = null;
    const openText = (partId: string, kind: "text" | "reasoning"): void => {
      closeOpenPart();
      parts.set(partId, { kind, text: "" });
      openPartId = partId;
      hub.emit({
        type: "part",
        part: { kind, id: partId, state: "streaming", text: "", ts: new Date().toISOString() },
      });
    };
    const appendText = (partId: string, text: string): void => {
      const cell = parts.get(partId);
      if (cell) cell.text += text;
      hub.emit({ type: "delta", partId, text });
    };
    return {
      turnId,
      onTextStart: (partId) => openText(partId, "text"),
      onDelta: appendText,
      onReasoningStart: (partId) => openText(partId, "reasoning"),
      onReasoningDelta: appendText,
      onToolStart: async (callId, name, args, fullArgs) => {
        toolCalls.set(callId, { name, args });
        // 工具启动 = 上一块（叙述或思考）已完结：立即定稿，光标/标题就地收口。
        closeOpenPart();
        hub.emit({
          type: "part",
          part: { kind: "tool", id: callId, state: "running", name, args, result: null, ts: new Date().toISOString() },
        });
        // 先落本轮已完结的思维链与叙述，再落 tool_call：三者共用 appendCoreTaskEvent
        // 的串行链，sequence 即发生序（think/narration → tool，而不是 tool 全部先落）。
        await flushPendingCells();
        const event = await this.appendCoreTaskEvent(
          agentId,
          `te-${sha256Hex(`${agentId}\0${turnId}\0tool-call\0${callId}`).slice(0, 40)}`,
          "tool_call",
          { turn_id: turnId, tool_call_id: callId, name, args: fullArgs ?? args },
        );
        if (event) {
          firstToolEventSequence ??= event.sequence;
          lastToolEventSequence = event.sequence;
        }
        return event?.sequence;
      },
      onToolEnd: async (callId, ok, result, fullResult) => {
        hub.emit({
          type: "part",
          part: {
            kind: "tool",
            id: callId,
            state: ok ? "done" : "error",
            // 工具 part 定稿事件整体替换前一条，name/args 由前端沿用已有 part。
            name: "",
            args: "",
            result,
            ts: new Date().toISOString(),
          },
        });
        // 只在结束时落一条 audit（不是 start/end 两条）：轮次进行中刷新页面走的是
        // StreamHub.subscribeCurrentTurn()，它从上一个 done 事件之后重放，running
        // 态的卡片本来就会被 SSE 补回来；audit 只需要负责「本轮结束后还能回看」。
        const started = toolCalls.get(callId);
        toolCalls.delete(callId);
        if (ok && started?.name === SIDE_TASK_COMPLETION_TOOL) {
          sideTaskCompletionRequested = true;
        }
        this.recordConversationAudit(
          agentId,
          "free_agent_tool",
          JSON.stringify({
            id: callId,
            name: started?.name ?? "",
            args: clip(started?.args ?? "", AUDIT_TOOL_ARGS_MAX),
            result: clip(result, AUDIT_TOOL_RESULT_MAX),
          }),
          ok ? "ok" : "failed",
        );
        const event = await this.appendCoreTaskEvent(
          agentId,
          `te-${sha256Hex(`${agentId}\0${turnId}\0tool-result\0${callId}`).slice(0, 40)}`,
          "tool_result",
          { turn_id: turnId, tool_call_id: callId, name: started?.name ?? "", ok, result: fullResult ?? result },
        );
        if (event) {
          firstToolEventSequence ??= event.sequence;
          lastToolEventSequence = event.sequence;
        }
      },
      finalize: () => {
        const ts = new Date().toISOString();
        for (const [id, cell] of parts) {
          hub.emit({ type: "part", part: { kind: cell.kind, id, state: "done", text: cell.text, ts } });
          // 思维链落 audit（free_agent_thinking），刷新页面后由 auditToParts 重放。
          // 已在工具边界同步过的只剩 hub 定稿；未同步的尾部（回复前的最后一段
          // 思考）进 reasoningTexts，由收尾循环按延续序号落库。叙述文本不在此处
          // 处理：中间叙述已在工具边界落库，最终回复由收尾的 assistant 事件落。
          if (cell.kind === "reasoning" && cell.text.trim() && !flushedCells.has(id)) {
            reasoningTexts.push(cell.text);
            this.recordConversationAudit(agentId, "free_agent_thinking", clip(cell.text, AUDIT_THINKING_MAX));
          }
        }
        parts.clear();
        toolCalls.clear();
        openPartId = null;
      },
      sideTaskCompletionRequested: () => sideTaskCompletionRequested,
      reasoningTexts: () => reasoningTexts,
      /** 收尾循环用的下一个思维链事件序号（延续工具边界已消耗的部分）。 */
      nextThinkingSeq: () => {
        const next = thinkingSeq;
        thinkingSeq += 1;
        return next;
      },
      toolEventRange: () => ({ start: firstToolEventSequence, end: lastToolEventSequence }),
    };
  }

  private async appendCoreTaskEvent(
    agentId: string,
    eventId: string,
    type: "assistant_message" | "assistant_thinking" | "tool_call" | "tool_result" | "status" | "permission_request" | "permission_decision",
    payload: Readonly<Record<string, unknown>>,
  ): Promise<TaskConversationEventResult | undefined> {
    const handle = this.registry.get(agentId);
    const client = handle?.taskEvents ?? handle?.taskWorkspace;
    if (!client) return undefined;
    const previous = this.taskEventChains.get(agentId) ?? Promise.resolve();
    let result: TaskConversationEventResult | undefined;
    const next = previous
      .catch(() => {})
      .then(async () => { result = await client.appendEvent({ eventId, type, payload }); })
      .catch((error) => {
        if (!this.taskEventFailures.has(agentId)) this.taskEventFailures.set(agentId, error);
        throw error;
      });
    this.taskEventChains.set(agentId, next);
    void next.finally(() => {
      if (this.taskEventChains.get(agentId) === next) this.taskEventChains.delete(agentId);
    }).catch(() => {});
    await next;
    return result;
  }

  /** Wait until every event queued before result sealing is durably in Core. */
  private async flushCoreTaskEvents(agentId: string): Promise<void> {
    await this.taskEventChains.get(agentId)?.catch(() => {});
    const failure = this.taskEventFailures.get(agentId);
    if (failure !== undefined) throw failure;
  }

  /**
   * A Core callback failure must never degrade into a locally successful task.
   * We still make one ordered attempt to persist the fail-closed status; if Core
   * itself is unavailable, the local terminal state prevents result sealing.
   */
  private async failClosedCoreTask(
    agentId: string,
    reason: string,
    cause: TerminalCause = "execution_error",
  ): Promise<void> {
    const handle = this.registry.get(agentId);
    if (!handle) return;
    handle.status = "fail_closed";
    handle.endedReason = reason;
    handle.terminalCause = cause;
    await this.persistTerminal(handle, "fail_closed", reason, cause).catch((error) => {
      this.logTaskSyncFailure(agentId, "persist local fail-closed state", error);
    });
    const settlingEvent = await this.appendCoreTaskEvent(
      agentId,
      `te-${sha256Hex(`${agentId}\0status-fail-closed\0${reason}`).slice(0, 40)}`,
      "status",
      { status: "fail_closed", reason },
    ).catch((error) => {
      this.logTaskSyncFailure(agentId, "fail-closed status", error);
      return undefined;
    });
    if (settlingEvent && handle.agentRole !== "project") {
      await this.sealBoundedLearningEpisode(handle, settlingEvent.sequence);
    }
  }

  private logTaskSyncFailure(agentId: string, action: string, error: unknown): void {
    process.stderr.write(
      `[runtime-server] Core task sync failed for ${agentId} (${action}): ${error instanceof Error ? error.message : String(error)}\n`,
    );
  }

  /** POST /tasks/:agentId/abort — 终止自由 Agent 会话。 */
  private async handleAbort(agentId: string, req: Request): Promise<Response> {
    const idempotencyKey = req.headers.get("idempotency-key");
    if (idempotencyKey === null) return this.performAbort(agentId);
    if (
      idempotencyKey.length === 0 ||
      idempotencyKey.length > 256 ||
      /[^\x21-\x7e]/.test(idempotencyKey)
    ) {
      return errorResponse(
        400,
        "idempotency_key_invalid",
        "Idempotency-Key must contain 1-256 visible ASCII characters",
      );
    }

    const fingerprint = sha256Hex(JSON.stringify({ operation: "abort" }));
    const pendingKey = `${agentId}\0${idempotencyKey}`;
    const pending = this.pendingTaskAborts.get(pendingKey);
    if (pending) {
      if (pending.fingerprint !== fingerprint) {
        return errorResponse(
          409,
          "idempotency_conflict",
          "Idempotency-Key was already used for a different operation",
        );
      }
      return (await pending.response).clone();
    }

    const response = this.performIdempotentAbort(
      agentId,
      idempotencyKey,
      fingerprint,
    );
    this.pendingTaskAborts.set(pendingKey, { fingerprint, response });
    try {
      return (await response).clone();
    } finally {
      if (this.pendingTaskAborts.get(pendingKey)?.response === response) {
        this.pendingTaskAborts.delete(pendingKey);
      }
    }
  }

  private async performIdempotentAbort(
    agentId: string,
    idempotencyKey: string,
    fingerprint: string,
  ): Promise<Response> {
    if (!(await this.agentExists(agentId))) {
      return errorResponse(404, "not_found", `agent ${agentId} not found`);
    }

    const records = await this.messageRecordsFor(agentId);
    const existing = records.get(idempotencyKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        return errorResponse(
          409,
          "idempotency_conflict",
          "Idempotency-Key was already used for a different operation",
        );
      }
      if (existing.state === "completed") {
        return json(existing.body, existing.status);
      }
      // Abort is safely repeatable: an intent left behind by a crash is driven
      // to completion again. session.abort only sets the same flag, and audit
      // recording below is de-duplicated, so this closes the response-loss
      // window without dispatching a second cancellation fact.
    } else {
      const intent: RuntimeMessageIdempotencyRecord = {
        fingerprint,
        state: "in_progress",
        status: 409,
        body: {
          error: {
            code: "idempotency_in_progress",
            message: "Abort intent is durable but has not completed",
          },
        },
        createdAt: new Date().toISOString(),
      };
      records.set(idempotencyKey, intent);
      try {
        await this.persistMessageRecords(agentId, records);
      } catch (error) {
        if (records.get(idempotencyKey) === intent) records.delete(idempotencyKey);
        throw error;
      }
    }

    const response = await this.performAbort(agentId, true);
    if (!response.ok) {
      records.delete(idempotencyKey);
      await this.persistMessageRecords(agentId, records);
      return response;
    }
    const body = await response.clone().json() as Readonly<Record<string, unknown>>;
    records.set(idempotencyKey, {
      fingerprint,
      state: "completed",
      status: response.status,
      body,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    });
    await this.persistMessageRecords(agentId, records);
    return response;
  }

  private async performAbort(
    agentId: string,
    coreOwnsCancellation = false,
  ): Promise<Response> {
    const pipeline = this.pipelineControllers.get(agentId);
    if (pipeline) {
      if (coreOwnsCancellation && this.registry.get(agentId)?.taskId) this.coreOwnedAbortIntents.add(agentId);
      pipeline.abort(new Error("Pipeline aborted via web; in-flight remote job effects must be checked in Core"));
      this.recordConversationAudit(agentId, "pipeline_abort");
      return json({ aborted: true, status: "running" });
    }
    if (this.registry.get(agentId)?.busy) {
      return errorResponse(409, "task_turn_finalizing", "Pipeline result persistence is in progress");
    }
    const session = this.sessions.get(agentId);
    if (!session) {
      if (!(await this.agentExists(agentId))) {
        return errorResponse(404, "not_found", `agent ${agentId} not found`);
      }
      return json({ aborted: false, status: null, reason: "no active free-agent session" });
    }
    const handle = this.registry.get(agentId);
    if (coreOwnsCancellation && handle?.taskId) {
      this.coreOwnedAbortIntents.add(agentId);
    }
    session.abort("aborted via web");
    if (!handle?.audit.some((event) => event.action === "free_agent_abort")) {
      this.recordConversationAudit(agentId, "free_agent_abort");
    }
    this.syncHandleFromSession(agentId, session);
    // Core-owned cancellation is persisted atomically by Core's public abort
    // handler. Runtime must not race it with a second status event. Legacy
    // agents have no Core task-event sink, so no callback is needed there.
    return json({ aborted: true, status: session.status() });
  }

  /**
   * 取或懒装配 FreeAgentSession。agent 已确认存在（调用方先 agentExists）；
   * 装配失败（deps/model/snapshot）→ 返回 null（调用方返 503）。
   */
  private readonly sessionAssemblies = new Map<string, Promise<FreeAgentSession | null>>();

  private async getOrCreateSession(agentId: string): Promise<FreeAgentSession | null> {
    const existing = this.sessions.get(agentId);
    if (existing) return existing;
    const assembling = this.sessionAssemblies.get(agentId);
    if (assembling) return assembling;
    const pending = this.assembleSession(agentId);
    this.sessionAssemblies.set(agentId, pending);
    try {
      return await pending;
    } finally {
      this.sessionAssemblies.delete(agentId);
    }
  }

  private async assembleSession(agentId: string): Promise<FreeAgentSession | null> {
    const existing = this.sessions.get(agentId);
    if (existing) return existing;
    let projectId: string | undefined;
    let part: string | undefined;
    let governance: GovernanceClient | undefined;
    let connector: LoopConnector | null = null;
    let processInstanceId = "pi-default";
    let executionMode: "free" | "engineering" = "engineering";
    let projectType: string | undefined;
    let processVersionId: string | null | undefined;
    let processProfileId: string | null | undefined;
    let processProfileName: string | null | undefined;
    let processProfileVersion: string | null | undefined;
    let taskId: string | undefined;
    let taskKind: RuntimeTaskKind | undefined;
    let agentRole: "project" | "run" | "side" = "run";
    let parentTaskId: string | undefined;
    let workspaceId: string | undefined;
    let authorization: TaskAuthorizationScope | undefined;
    let inputHash: string | undefined;
    let taskDescriptorHash: string | undefined;
    let taskWorkspace: TaskWorkspaceClient | undefined;
    let initialState: AgentState | undefined;
    let snapshotProjectInfo: ProjectInfo | undefined;
    let initialGateLock: { gate: GateId; submissionId: string } | undefined;

    const handle = this.registry.get(agentId);
    if (handle) {
      projectId = handle.projectId;
      part = handle.part;
      governance = handle.governance;
      connector = handle.connector;
      processInstanceId = handle.processInstanceId ?? "pi-default";
      executionMode = handle.executionMode;
      projectType = handle.projectType;
      processVersionId = handle.processVersionId;
      processProfileId = handle.processProfileId;
      processProfileName = handle.processProfileName;
      processProfileVersion = handle.processProfileVersion;
      taskId = handle.taskId;
      taskKind = handle.taskKind;
      agentRole = handle.agentRole;
      parentTaskId = handle.parentTaskId;
      workspaceId = handle.workspaceId;
      authorization = handle.authorization;
      inputHash = handle.inputHash;
      taskDescriptorHash = handle.taskDescriptorHash;
      taskWorkspace = handle.taskWorkspace;
      initialState = handle.currentState;
      initialGateLock = executionMode === "engineering" ? handle.currentState?.freeAgentLock : undefined;
    } else {
      let state: AgentState | undefined;
      try {
        state = await loadAgentState(agentId);
      } catch {
        state = undefined;
      }
      if (!state) return null;
      processInstanceId = state.processInstanceId ?? "pi-default";
      executionMode = inferExecutionMode(state);
      projectType = state.projectType;
      processVersionId = state.processVersionId;
      processProfileId = state.processProfileId;
      processProfileName = state.processProfileName;
      processProfileVersion = state.processProfileVersion;
      taskId = state.taskId;
      taskKind = state.taskKind;
      agentRole = state.agentRole ?? (state.taskKind === "side" ? "side" : "run");
      parentTaskId = state.parentTaskId;
      workspaceId = state.workspaceId;
      authorization = state.authorization;
      inputHash = state.inputHash;
      taskDescriptorHash = state.taskDescriptorHash;
      initialState = state;
      initialGateLock = executionMode === "engineering" ? state.freeAgentLock : undefined;
      try {
        const deps = await this.depsFactory({
          projectId: state.projectId,
          processInstanceId,
          ...(state.taskId ? { taskId: state.taskId } : {}),
          ...(state.taskKind ? { taskKind: state.taskKind } : {}),
          ...(state.workspaceId ? { workspaceId: state.workspaceId } : {}),
          ...(state.authorization ? { authorization: state.authorization } : {}),
          ...(state.projectType ? { projectType: state.projectType } : {}),
          ...(state.processVersionId ? { processVersionId: state.processVersionId } : {}),
          ...(state.processProfileId ? { processProfileId: state.processProfileId } : {}),
          ...(state.processProfileName ? { processProfileName: state.processProfileName } : {}),
          ...(state.processProfileVersion ? { processProfileVersion: state.processProfileVersion } : {}),
        });
        projectId = state.projectId;
        part = state.part;
        governance = deps.governance;
        connector = deps.connector;
        taskWorkspace = deps.taskWorkspace;
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        process.stderr.write(
          `[runtime-server] free-agent deps build failed for ${agentId}: ${msg}\n`,
        );
        return null;
      }
    }

    if (!projectId || !governance) return null;
    if (taskKind === "side" && !taskWorkspace) {
      process.stderr.write(
        `[runtime-server] side task ${agentId} has no task-scoped workspace capability\n`,
      );
      return null;
    }

    try {
      const coreInfo = await readProjectInfo(governance, projectId);
      const resolved = resolveProjectRuntime({
        requestFacts: {
          ...(projectType ? { projectType: normalizeKnownProjectType(projectType) } : {}),
          ...(processVersionId !== undefined ? { processVersionId } : {}),
          ...(processProfileId !== undefined ? { processProfileId } : {}),
          ...(processProfileName !== undefined ? { processProfileName } : {}),
          ...(processProfileVersion !== undefined ? { processProfileVersion } : {}),
        },
        coreInfo,
        requestedMode: executionMode === "free" ? "agent" : undefined,
        rawProcessInstanceId: processInstanceId,
        ...(taskKind === "side" && taskId ? { sideTaskId: taskId } : {}),
        projectId,
        requestedPart: part,
        defaultPart: this.config.defaultPart,
      });
      const runtime = agentRole === "side"
        ? { ...resolved, executionMode: "free" as const }
        : resolved;
      executionMode = runtime.executionMode;
      processInstanceId = runtime.processInstanceId;
      part = runtime.part;
      projectType = runtime.projectType;
      processVersionId = runtime.processVersionId;
      processProfileId = runtime.processProfileId;
      processProfileName = runtime.processProfileName;
      processProfileVersion = runtime.processProfileVersion;
      snapshotProjectInfo = coreInfo && projectType === "free" && agentRole === "project"
        ? { ...coreInfo, targetPart: part ?? null } : coreInfo ?? undefined;
      initialGateLock = executionMode === "engineering" ? initialGateLock : undefined;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      process.stderr.write(
        `[runtime-server] project runtime config invalid for ${agentId}: ${msg}\n`,
      );
      return null;
    }

    // model：生产默认用 SYNTHIA_MODEL_* 构造；测试可注入无网络的会话模型。
    let model: ConversationalModel;
    try {
      model = this.conversationalModelFactory();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      process.stderr.write(
        `[runtime-server] free-agent model unavailable for ${agentId}: ${msg}\n`,
      );
      return null;
    }

    // System prompt = static operating manual + rules, then the live project
    // status snapshot. The manual half never throws (it degrades to whatever it
    // could read); only the snapshot half can fail hard enough to abort session
    // creation, because a session with no project state is not worth starting.
    let systemPrompt: string;
    try {
      const doc = await buildAgentDoc({ mode: executionMode });
      if (doc.problems.length > 0) {
        process.stderr.write(
          `[runtime-server] agent doc partially unavailable for ${agentId}: ${doc.problems.join("; ")}\n`,
        );
      }
      const context = await buildContextSnapshotBundle(
        governance,
        projectId,
        {
          ...(snapshotProjectInfo ? { projectInfo: snapshotProjectInfo } : {}),
          includeHistoricalReference: false,
        },
      );
      systemPrompt = composeSystemPrompt(doc.text, context.systemContext);
      if (handle?.configEpoch !== undefined) systemPrompt += `\n本回合验证配置版本：${handle.configEpoch}。验证 job 必须使用本回合绑定的器件与项目约束；历史报告不代表当前版本通过。`;
      const turnConfiguration = handle?.currentState?.turnConfiguration;
      if (turnConfiguration?.target_frequency_mhz !== undefined && turnConfiguration.target_frequency_mhz !== null) systemPrompt += `\n本回合目标频率：${turnConfiguration.target_frequency_mhz} MHz；应使用项目配置中对应的时钟约束。`;
      if (turnConfiguration?.constraints?.length) systemPrompt += `\n本回合固定约束内容（由 Core 绑定）：${JSON.stringify(turnConfiguration.constraints)}`;
      if (this.config.selfEvolutionEnabled === true && handle?.evolution) {
        systemPrompt += [
          "",
          "【自进化技能库】",
          "系统维护着从真实任务沉淀的 Learned Skill（learned_skill_search / view / apply / close 工具）。",
          "在着手解决任何局部问题之前，先用 learned_skill_search 按当前问题的症状与目标检索一次；",
          "命中且适用就 view 阅读后显式 apply（只有 apply 才计入真实使用记录），不适用则照常自行解决。",
          "搜索结果只是候选，适用与否由你判断；不要为了用而用。",
        ].join("\n");
      }
      if (taskKind === "side") {
        systemPrompt += [
          "",
          "【侧边探索任务硬边界】",
          `taskId=${taskId ?? "unknown"} workspaceId=${workspaceId ?? "unknown"}`,
          "只能在 Core-issued 隔离工作区内读写；结果尚未采纳，不属于正式制品链。",
          "禁止创建 snapshot、提交 gate、创建 milestone、formal run、adopt 或 publish。",
          `只有当探索、必要写入和验证均已完成时，才调用 ${SIDE_TASK_COMPLETION_TOOL}，随后给出最终结论。`,
          "如果需要用户澄清、补充输入或选择方案，直接回复问题且不要调用完成工具；任务会进入 awaiting_user。",
        ].join("\n");
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      process.stderr.write(
        `[runtime-server] context snapshot failed for ${agentId}: ${msg}\n`,
      );
      return null;
    }

    const agentsDir = process.env.SYNTHIA_RUNS_DIR;
    const initialConversation = await loadFreeAgentConversation(agentId, agentsDir);
    const deps: FreeAgentDeps = {
      model,
      tools: [
        assembleWorkspaceReadTool(),
        assembleJobEvidenceTool(),
        assembleWordDocumentTool(),
        ...await assembleSkillTools(),
        ...(executionMode === "engineering" ? await assembleGateTools() : []),
        assembleVivadoTool(),
        assembleSkillDocTool(),
        ...(this.config.selfEvolutionEnabled === true && handle?.evolution
          ? assembleLearnedSkillTools()
          : []),
        ...(taskKind === "side" ? [assembleSideTaskCompletionTool()] : []),
      ],
      systemPrompt,
      ...(initialConversation ? { initialConversation } : {}),
      ...(executionMode === "engineering" && this.config.historicalMaterialsEnabled === true ? {
        loadReferenceContext: () => buildHistoricalMaterialReferenceContext(
          governance,
          projectId,
          snapshotProjectInfo ? { projectInfo: snapshotProjectInfo } : {},
        ),
      } : {}),
      projectId,
      ...(taskId ? { taskId } : {}),
      ...(taskKind ? { taskKind } : {}),
      ...(parentTaskId ? { parentTaskId } : {}),
      ...(workspaceId ? { workspaceId } : {}),
      ...(authorization ? { authorization } : {}),
      ...(taskWorkspace ? { workspace: taskWorkspace } : {}),
      ...(handle?.evolution ? { evolution: handle.evolution } : {}),
      ...(inputHash ? { inputHash } : {}),
      ...(taskDescriptorHash ? { taskDescriptorHash } : {}),
      ...(initialState ? { initialState } : {}),
      part: part ?? "",
      classification: process.env.SYNTHIA_CLASSIFICATION ?? "internal",
      governance,
      connector,
      processInstanceId,
      ...(initialGateLock ? { initialGateLock } : {}),
      ...(agentsDir ? { agentsDir } : {}),
      ...permissionDepsFromEnv(process.env),
      ...contextPolicyFromEnv(process.env),
    };

    const session = createFreeAgentSession(agentId, deps);
    // 权限事件 → Core 会话事件（UI 轮询渲染卡片/裁决留痕）。
    session.setPermissionListener?.((event) => {
      const id = `te-${sha256Hex(`${agentId}\0permission\0${event.kind}\0${event.callId}`).slice(0, 40)}`;
      void this.appendCoreTaskEvent(
        agentId,
        id,
        event.kind === "request" ? "permission_request" : "permission_decision",
        {
          tool_call_id: event.callId,
          tool: event.tool,
          args_preview: event.argsPreview,
          ...(event.allow === undefined ? {} : { allow: event.allow }),
          ...(event.reason ? { reason: event.reason } : {}),
        },
      ).catch((error: unknown) => {
        // 权限事件落库失败不阻塞裁决本身；挂起状态仍可通过 getTask 轮询。
        process.stderr.write(
          `[runtime-server] permission event sync failed for ${agentId}: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      });
    });
    this.sessions.set(agentId, session);
    return session;
  }

  /**
   * 把自由会话的状态回写进 registry handle。
   *
   * 自由 agent 走的是 `POST /message` → `session.prompt()`，全程**不经过**
   * `executeAgent`，而 `h.status` / `h.awaitingGate` 只有 `executeAgent` 和
   * `recover()` 写。结果是自由 agent 在门上停住时，handle 还停在创建时的
   * `idle`、`awaitingGate` 恒 undefined —— GET /tasks 据此序列化，前端就永远
   * 看不到待批的门。会话才是自由 agent 的真相，所以在每个轮次边界把它同步过来。
   *
   * `currentStage` 不动：自由 agent 没有流水线的阶段推进，前端
   * `deriveStageChain` 对 `awaiting_approval + awaiting_gate` 有优先分支，
   * 拿到门就能把阶段条画对，不需要 stage。
   */
  private syncHandleFromSession(agentId: string, session: FreeAgentSession): void {
    const h = this.registry.get(agentId);
    if (!h) return;

    const locked = session.lockedGate;
    if (locked) {
      h.status = "awaiting_approval";
      h.awaitingGate = locked.gate;
      return;
    }

    const s = session.status();
    h.status = s === "completed"
      ? "succeeded"
      : s === "cancelled"
        ? "failed"
        : s === "idle" && h.taskId
          ? "awaiting_user"
          : s;
    h.awaitingGate = undefined;
  }

  /**
   * 记录对话/接管/终止审计事件，进入 handle.audit（带单调 seq），
   * 供 GET /tasks/:agentId 的 audit 序列返回（web 信息流据此渲染）。
   * agent 无 in-memory handle 时静默跳过（磁盘恢复竞态，罕见）。
   */
  private recordConversationAudit(
    agentId: string,
    action: string,
    detail?: string,
    result?: AuditEvent["result"],
  ): void {
    const handle = this.registry.get(agentId);
    if (!handle) return;
    const seq = handle.audit.reduce((max, e) => (e.seq > max ? e.seq : max), -1) + 1;
    const event: AuditEvent = {
      ts: new Date().toISOString(),
      seq,
      category: "model",
      phase: "loop",
      action,
      ...(detail !== undefined ? { detail } : {}),
      ...(result !== undefined ? { result } : {}),
    };
    handle.audit.push(event);
  }

  // ----- core execution -----

  private readonly pipelineControllers = new Map<string, AbortController>();

  private async executeAgent(
    agentId: string,
    trigger: "initial" | "resume",
  ): Promise<void> {
    const h = this.registry.get(agentId);
    if (!h) return;
    // The governed loop is a bounded Run lifecycle. Project Agents always use
    // the conversational session, even when the project itself is engineering.
    if (h.agentRole !== "run") return;
    if (h.busy) return; // concurrent guard

    h.busy = true;
    const controller = new AbortController();
    this.pipelineControllers.set(agentId, controller);

    try {
      const agentState = await loadAgentState(agentId);
      controller.signal.throwIfAborted();

      const loop = new LoopExecutor({
        signal: controller.signal,
        model: h.model,
        connector: h.connector,
        governance: h.governance,
        skillPrompts: h.skillPrompts,
        part: h.part,
        projectId: h.projectId,
        processInstanceId: h.processInstanceId,
        toolModelPolicyHash: h.toolModelPolicyHash,
        actorId: "synthia-runtime-server",
        onEvent: (e) => { h.audit.push(e); },
        onStateChange: async (state) => {
          controller.signal.throwIfAborted();
          await saveAgentState(state);
          h.currentState = state;
          h.currentStage = state.currentStage;
          h.docs = { ...(state.docs ?? {}) };
          if (state.awaitingGate) h.awaitingGate = state.awaitingGate;
          controller.signal.throwIfAborted();
          await this.appendAgentStateEvent(h, state);
        },
        onAwaitingApproval: (gate, submissionId, rid) => {
          process.stderr.write(
            `[runtime-server] agent ${rid} awaiting ${gate} (submission: ${submissionId})\n`,
          );
        },
      });

      h.status = "running";
      h.awaitingGate = undefined;
      h.terminalCause = undefined;
      await this.appendCoreTaskEvent(
        agentId,
        `te-${sha256Hex(`${agentId}\0${trigger}\0status-running\0${agentState.updatedAt}`).slice(0, 40)}`,
        "status",
        { status: "running", current_stage: agentState.currentStage },
      );

      const isResume =
        trigger === "resume" ||
        (agentState.status === "awaiting_approval" && agentState.awaitingGate);

      const result: LoopResult = isResume
        ? await loop.resume(agentState)
        : await loop.run(h.task, { agentId, agentState });

      controller.signal.throwIfAborted();
      // The execution is complete. Final persistence owns the state until busy clears.
      this.pipelineControllers.delete(agentId);
      await this.applyResult(h, result);
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      if (controller.signal.aborted) {
        h.status = "failed";
        h.endedReason = reason;
        h.awaitingGate = undefined;
        await this.persistTerminal(h, "failed", reason);
        if (!this.coreOwnedAbortIntents.has(agentId)) {
          await this.appendCoreTaskEvent(
            agentId,
            `te-${sha256Hex(`${agentId}\0pipeline-cancelled\0${h.currentState?.updatedAt}`).slice(0, 40)}`,
            "status",
            { status: "cancelled", reason },
          );
        }
        StreamHub.for(agentId).emit({ type: "status", status: "cancelled", ts: new Date().toISOString() });
        return;
      }
      process.stderr.write(`[runtime-server] executeAgent failed for ${agentId}: ${reason}\n`);
      if (h.taskEvents ?? h.taskWorkspace) {
        await this.failClosedCoreTask(agentId, `task execution failed: ${reason}`);
      } else {
        h.status = "failed";
        h.endedReason = reason;
        h.terminalCause = "execution_error";
        await this.persistTerminal(h, "failed", reason, "execution_error").catch(() => {});
      }
    } finally {
      h.busy = false;
      this.pipelineControllers.delete(agentId);
    }
  }

  private async applyResult(h: AgentHandle, result: LoopResult): Promise<void> {
    let settlingEvent: TaskConversationEventResult | undefined;
    if (result.awaitingGate) {
      h.status = "awaiting_approval";
      h.awaitingGate = result.awaitingGate;
    } else {
      h.status = result.status; // succeeded | failed | fail_closed
      h.endedReason = result.endedReason;
      h.terminalCause = result.terminalCause;
      h.awaitingGate = undefined;
      // Persist terminal state — the loop's finish() doesn't call onStateChange.
      await this.persistTerminal(h, result.status, result.endedReason, result.terminalCause);
      if (h.currentState) settlingEvent = await this.appendAgentStateEvent(h, h.currentState);
    }

    // Merge evidence (deduped by jobId) — evidence is per-executor-instance.
    for (const ev of result.evidence) {
      if (!h.evidence.some((e) => e.jobId === ev.jobId)) {
        h.evidence.push(ev);
      }
    }
    if (settlingEvent && h.agentRole === "run") {
      await this.sealBoundedLearningEpisode(h, settlingEvent.sequence);
    }
  }

  private async appendAgentStateEvent(
    h: AgentHandle,
    state: AgentState,
  ): Promise<TaskConversationEventResult | undefined> {
    const payload = {
      status: state.status,
      current_stage: state.currentStage,
      ...(state.awaitingGate ? { awaiting_gate: state.awaitingGate } : {}),
      ...(state.endedReason ? { reason: state.endedReason } : {}),
    };
    return await this.appendCoreTaskEvent(
      h.agentId,
      `te-${sha256Hex(`${h.agentId}\0agent-state\0${state.updatedAt}\0${JSON.stringify(payload)}`).slice(0, 40)}`,
      "status",
      payload,
    );
  }

  private async sealBoundedLearningEpisode(
    handle: AgentHandle,
    endEventSequence: number,
  ): Promise<void> {
    if (!handle.evolution || !handle.taskId) return;
    const terminalStatus = handle.status;
    if (terminalStatus !== "succeeded" && terminalStatus !== "failed" && terminalStatus !== "fail_closed") return;
    const observationKey = `task:${handle.taskId}`;
    const episodeKey = `terminal:${endEventSequence}`;
    const evidenceRefs = handle.evidence.map(item => item.jobId);
    const contentHash = sha256Hex(JSON.stringify({
      schema: "bounded-task-episode.v1",
      taskId: handle.taskId,
      endEventSequence,
      status: terminalStatus,
      reason: handle.endedReason ?? null,
      evidenceRefs,
    }));
    try {
      await handle.evolution.createEpisode({
        observationKey,
        episodeKey,
        turnId: null,
        endEventSequence,
        contentHash,
        outcomeClaim: handle.endedReason ?? terminalStatus,
        toolEventStartSequence: null,
        toolEventEndSequence: null,
        evidenceRefs,
        idempotencyKey: `learning-episode-${sha256Hex(`${handle.taskId}\0${episodeKey}\0${contentHash}`).slice(0, 40)}`,
      });
    } catch (error) {
      this.logTaskSyncFailure(handle.agentId, "seal bounded LearningEpisode", error);
    }
  }

  private async persistTerminal(
    h: AgentHandle,
    status: "succeeded" | "failed" | "fail_closed",
    reason?: string,
    cause?: TerminalCause,
  ): Promise<void> {
    if (!h.currentState) return;
    const terminal: AgentState = {
      ...h.currentState,
      status,
      updatedAt: new Date().toISOString(),
      endedReason: reason,
      ...(cause ? { terminalCause: cause } : {}),
      awaitingGate: undefined,
    };
    await saveAgentState(terminal);
    h.currentState = terminal;
  }

  // ----- approval auto-resume monitor -----

  private startMonitor(): void {
    const ms = this.config.gatePollMs;
    if (ms <= 0) return; // disabled
    this.monitorTimer = setInterval(() => {
      this.monitorTick().catch((e) => {
        process.stderr.write(`[runtime-server] monitor tick error: ${e}\n`);
      });
    }, ms);
  }

  private stopMonitor(): void {
    if (this.monitorTimer) {
      clearInterval(this.monitorTimer);
      this.monitorTimer = undefined;
    }
  }

  private async monitorTick(): Promise<void> {
    const awaiting = [...this.registry.values()].filter(
      (h) => h.agentRole === "run" && h.status === "awaiting_approval" && !h.busy,
    );
    await Promise.allSettled(awaiting.map((h) => this.pollGate(h)));
  }

  private async pollGate(h: AgentHandle): Promise<void> {
    const gate = h.awaitingGate;
    if (!gate) return;
    const submissionId = h.currentState?.gateSubmissions?.[gate];
    if (!submissionId) return;

    if (gate === "G4" && h.currentState?.formalFlow?.status !== "awaiting_gate_approval") {
      this.executeAgent(h.agentId, "resume").catch(() => {});
      return;
    }
    if (
      (gate === "G1" || gate === "G2" || gate === "G3") &&
      h.currentState?.evaluatedGateFlows?.[gate] &&
      !h.currentState.evaluatedGateFlows[gate]?.submitted
    ) {
      this.executeAgent(h.agentId, "resume").catch(() => {});
      return;
    }

    const { state } = await h.governance.getGateSubmissionState(submissionId);

    if (state === "approved") {
      process.stderr.write(
        `[runtime-server] gate ${gate} approved for agent ${h.agentId} — auto-resuming\n`,
      );
      this.executeAgent(h.agentId, "resume").catch(() => {});
    } else if (state === "rejected" || state === "withdrawn") {
      process.stderr.write(
        `[runtime-server] gate ${gate} ${state} for agent ${h.agentId} — fail-closed\n`,
      );
      h.status = "fail_closed";
      h.endedReason = `gate ${gate} was ${state} — stopping (fail-closed)`;
      h.terminalCause = "governance_rejected";
      h.awaitingGate = undefined;
      await this.failClosedCoreTask(h.agentId, h.endedReason, "governance_rejected");
    }
    // else: still preparing/submitted/checking/in_review — keep waiting.
  }

  // ----- disk recovery -----

  private async recover(): Promise<void> {
    const agentIds = await listAgents();
    for (const agentId of agentIds) {
      try {
        const state = await loadAgentState(agentId);
        const registeredNotStarted =
          state.taskId !== undefined &&
          state.runtimeStarted === false &&
          state.status === "running";
        const wasRunning = !registeredNotStarted && state.status === "running";
        const processInstanceId = state.processInstanceId ?? "pi-default";
        const executionMode = inferExecutionMode(state);
        const agentRole = state.agentRole ?? (state.taskKind === "side" ? "side" : "run");

        const lookupDeps = await this.depsFactory({
          projectId: state.projectId,
          processInstanceId,
          ...(state.taskId ? { taskId: state.taskId } : {}),
          ...(state.taskKind ? { taskKind: state.taskKind } : {}),
          ...(state.workspaceId ? { workspaceId: state.workspaceId } : {}),
          ...(state.authorization ? { authorization: state.authorization } : {}),
        });
        const resolvedRuntime = resolveProjectRuntime({
          requestFacts: {
            ...(state.projectType ? { projectType: normalizeKnownProjectType(state.projectType) } : {}),
            ...(state.processVersionId !== undefined ? { processVersionId: state.processVersionId } : {}),
            ...(state.processProfileId !== undefined ? { processProfileId: state.processProfileId } : {}),
            ...(state.processProfileName !== undefined ? { processProfileName: state.processProfileName } : {}),
            ...(state.processProfileVersion !== undefined ? { processProfileVersion: state.processProfileVersion } : {}),
          },
          coreInfo: await readProjectInfo(lookupDeps.governance, state.projectId),
          requestedMode: executionMode === "free" ? "agent" : undefined,
          rawProcessInstanceId: processInstanceId,
          ...(state.taskKind === "side" && state.taskId ? { sideTaskId: state.taskId } : {}),
          projectId: state.projectId,
          requestedPart: state.part,
          defaultPart: this.config.defaultPart,
        });

        const runtime = agentRole === "side"
          ? { ...resolvedRuntime, executionMode: "free" as const }
          : resolvedRuntime;

        const deps = await this.depsFactory({
          projectId: state.projectId,
          processInstanceId: runtime.processInstanceId,
          ...(state.taskId ? { taskId: state.taskId } : {}),
          ...(state.taskKind ? { taskKind: state.taskKind } : {}),
          ...(state.workspaceId ? { workspaceId: state.workspaceId } : {}),
          ...(state.authorization ? { authorization: state.authorization } : {}),
          ...(runtime.projectType ? { projectType: runtime.projectType } : {}),
          ...(runtime.processVersionId ? { processVersionId: runtime.processVersionId } : {}),
          ...(runtime.processProfileId ? { processProfileId: runtime.processProfileId } : {}),
          ...(runtime.processProfileName ? { processProfileName: runtime.processProfileName } : {}),
          ...(runtime.processProfileVersion ? { processProfileVersion: runtime.processProfileVersion } : {}),
        });

        const handle: AgentHandle = {
          agentId,
          agentRole,
          ...(state.configEpoch !== undefined ? { configEpoch: state.configEpoch } : {}),
          ...(state.taskId ? { taskId: state.taskId } : {}),
          ...(state.taskKind ? { taskKind: state.taskKind } : {}),
          ...(state.parentTaskId ? { parentTaskId: state.parentTaskId } : {}),
          ...(state.workspaceId ? { workspaceId: state.workspaceId } : {}),
          ...(state.authorization ? { authorization: state.authorization } : {}),
          ...(state.inputHash ? { inputHash: state.inputHash } : {}),
          ...(state.taskDescriptorHash ? { taskDescriptorHash: state.taskDescriptorHash } : {}),
          executionStarted: state.runtimeStarted !== false,
          projectId: state.projectId,
          processInstanceId: runtime.processInstanceId,
          task: state.task,
          part: runtime.part,
          createdAt: state.createdAt,
          ...(runtime.projectType ? { projectType: runtime.projectType } : {}),
          ...(runtime.processVersionId !== undefined ? { processVersionId: runtime.processVersionId } : {}),
          ...(runtime.processProfileId !== undefined ? { processProfileId: runtime.processProfileId } : {}),
          ...(runtime.processProfileName !== undefined ? { processProfileName: runtime.processProfileName } : {}),
          ...(runtime.processProfileVersion !== undefined ? { processProfileVersion: runtime.processProfileVersion } : {}),
          executionMode: runtime.executionMode,
          status: registeredNotStarted
            ? "idle"
            : wasRunning && agentRole === "project"
              ? "awaiting_user"
              : wasRunning
                ? "interrupted"
                : state.status,
          currentStage: state.currentStage,
          // `?? freeAgentLock.gate` 是为**本次修复之前**落盘的自由 agent 状态兜底：
          // 那些文件只写了 freeAgentLock，没有 awaitingGate，直接读会恢复成
          // 「等待批准但不知道等哪个门」。两个字段本就同源，取任一非空即可。
          awaitingGate: state.awaitingGate ?? state.freeAgentLock?.gate,
          busy: false,
          audit: [],
          evidence: [],
          docs: { ...(state.docs ?? {}) },
          endedReason: wasRunning && agentRole !== "project"
            ? "interrupted by server restart"
            : state.endedReason,
          ...(state.terminalCause ? { terminalCause: state.terminalCause } : {}),
          model: deps.model,
          connector: deps.connector,
          governance: deps.governance,
          ...(deps.taskEvents || deps.taskWorkspace ? {
            taskEvents: deps.taskEvents ?? deps.taskWorkspace,
          } : {}),
          ...(deps.taskWorkspace ? { taskWorkspace: deps.taskWorkspace } : {}),
          ...(deps.evolution ? { evolution: deps.evolution } : {}),
          skillPrompts: this.config.skillPrompts,
          toolModelPolicyHash: this.config.toolModelPolicyHash,
          currentState: state,
        };
        this.registry.set(agentId, handle);

        // A Core-owned task interrupted while executing must advance Core's
        // authoritative fact to fail_closed. Leaving Core at running creates a
        // permanent zombie after Runtime restart. Legacy Runtime-only agents
        // retain the older local interrupted/failed recovery behavior.
        if (wasRunning) {
          if (agentRole === "project") {
            const {
              endedReason: _endedReason,
              terminalCause: _terminalCause,
              ...recoverableState
            } = state;
            const awaiting: AgentState = {
              ...recoverableState,
              status: "awaiting_user",
              updatedAt: new Date().toISOString(),
            };
            try {
              await saveAgentState(awaiting);
              handle.currentState = awaiting;
              delete handle.endedReason;
              delete handle.terminalCause;
              if (state.taskId && (handle.taskEvents ?? handle.taskWorkspace)) {
                const interruption = "Project Agent turn was interrupted by Runtime restart";
                const recoveryKey = `${agentId}\0restart-recovery\0${state.updatedAt}`;
                await this.appendCoreTaskEvent(
                  agentId,
                  `te-${sha256Hex(`${recoveryKey}\0assistant`).slice(0, 40)}`,
                  "assistant_message",
                  { text: `[error] ${interruption}` },
                );
                await this.appendCoreTaskEvent(
                  agentId,
                  `te-${sha256Hex(`${recoveryKey}\0status`).slice(0, 40)}`,
                  "status",
                  { status: "awaiting_user", reason: interruption },
                );
                await this.flushCoreTaskEvents(agentId);
              }
            } catch (error) {
              await this.failClosedCoreTask(
                agentId,
                `project-agent restart recovery failed: ${errorDiagnostic(error)}`,
              );
            }
          } else if (state.taskId && (handle.taskEvents ?? handle.taskWorkspace)) {
            await this.failClosedCoreTask(
              agentId,
              "task execution interrupted by Runtime restart",
              "execution_error",
            );
          } else if (executionMode === "free") {
            // H7: a free agent's full conversation persists (sidecar), so an
            // interrupted turn is continuable, not terminal. Recover as idle
            // and leave an in-band system note so the next model call knows a
            // restart cut the previous turn short (previously this branch
            // marked the agent failed, which misreported state and made
            // operators treat continuable sessions as dead).
            const updated: AgentState = {
              ...state,
              status: "awaiting_user",
              endedReason: undefined,
              terminalCause: undefined,
              updatedAt: new Date().toISOString(),
            };
            await saveAgentState(updated);
            handle.currentState = updated;
            delete handle.endedReason;
            delete handle.terminalCause;
            await appendSystemNoteToConversation(
              agentId,
              "运行时进程重启打断了上一轮执行；已恢复为待命状态。已完成的工具调用与产物有效，请从中断处继续任务。",
              `restart-${state.updatedAt}`,
            ).catch(() => undefined);
          } else {
            const updated: AgentState = {
              ...state,
              status: "failed",
              endedReason: "interrupted by server restart",
              terminalCause: "execution_error",
            };
            await saveAgentState(updated);
            handle.currentState = updated;
          }
        }

        process.stderr.write(
          `[runtime-server] recovered agent ${agentId} (status=${handle.status})\n`,
        );
      } catch (e) {
        process.stderr.write(
          `[runtime-server] recovery: failed to load ${agentId}: ${errorDiagnostic(e)}\n`,
        );
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Env-based factory (production)
// ---------------------------------------------------------------------------

function parseHistoricalMaterialsFeatureFlag(value: string | undefined): boolean {
  if (value === undefined || value === "0" || value === "false") return false;
  if (value === "1" || value === "true") return true;
  throw new Error(
    "SYNTHIA_FEATURE_HISTORICAL_MATERIALS must be exactly one of: 0, 1, false, true",
  );
}

function parseSelfEvolutionFeatureFlag(value: string | undefined): boolean {
  if (value === undefined || value === "0" || value === "false") return false;
  if (value === "1" || value === "true") return true;
  throw new Error(
    "SYNTHIA_FEATURE_SELF_EVOLUTION must be exactly one of: 0, 1, false, true",
  );
}

export async function createServerConfig(
  env: Record<string, string | undefined> = process.env,
): Promise<ServerConfig> {
  const historicalMaterialsEnabled = parseHistoricalMaterialsFeatureFlag(
    env.SYNTHIA_FEATURE_HISTORICAL_MATERIALS,
  );
  const selfEvolutionEnabled = parseSelfEvolutionFeatureFlag(
    env.SYNTHIA_FEATURE_SELF_EVOLUTION,
  );
  const loader = new SkillLoader();
  const skillPrompts = await loader.buildPrompts();
  return {
    skillPrompts,
    toolModelPolicyHash:
      env.SYNTHIA_TOOL_MODEL_POLICY_HASH ?? "synthia-policy-v1",
    defaultPart: env.SYNTHIA_PART ?? "xc7k70tfbv676-1",
    gatePollMs: Number(env.SYNTHIA_GATE_POLL_MS ?? 8000),
    port: Number(env.SYNTHIA_RUNTIME_PORT ?? 8790),
    ...(env.SYNTHIA_RUNTIME_HOST ? { hostname: env.SYNTHIA_RUNTIME_HOST } : {}),
    historicalMaterialsEnabled,
    selfEvolutionEnabled,
  };
}

export function createEnvDepsFactory(
  env: Record<string, string | undefined> = process.env,
): DepsFactory {
  const mode = (env.SYNTHIA_RUNTIME_MODE ?? "core") as
    | "offline" | "core" | "fake-connector";
  const noGovernance =
    env.SYNTHIA_NO_GOVERNANCE === "1" || env.SYNTHIA_NO_GOVERNANCE === "true";

  return async ({
    projectId,
    processInstanceId,
    taskId,
    taskKind,
    workspaceId,
    authorization,
    projectType,
    processVersionId,
    processProfileId,
  }) => {
    if (projectType !== undefined) normalizeKnownProjectType(projectType);
    const frozenProfile = processProfileId ?? processVersionId;
    if (projectType === "free" && frozenProfile) {
      throw new Error("free project cannot carry a process profile");
    }
    if (projectType === "engineering" && !frozenProfile) {
      throw new Error("engineering project is missing its frozen process profile");
    }
    if (frozenProfile && frozenProfile !== "GJB_REF_V1" && frozenProfile !== "LEGACY_COMPAT") {
      throw new Error(`unsupported process profile: ${frozenProfile}`);
    }
    if (taskKind === "side") {
      if (mode !== "core" || noGovernance) {
        throw new Error("production side tasks require Runtime core mode with governance enabled");
      }
      if (!taskId || !workspaceId || !authorization) {
        throw new Error("side task is missing its Core-issued workspace descriptor");
      }
    }
    // Model
    const model: LoopModel =
      mode === "offline"
        ? new CounterScriptedModel()
        : createRuntimeModelFromEnv(env);

    // Connector
    let connector: LoopConnector;
    if (mode === "offline" || mode === "fake-connector") {
      connector = new FakeVivadoConnector({ behavior: successBehavior() });
    } else {
      connector = buildCoreApiConnector(
        projectId,
        taskKind === "side" && taskId && workspaceId ? { taskId, workspaceId } : undefined,
        env,
        taskKind === "side" ? undefined : taskId,
      );
    }

    // Governance
    let governance: GovernanceClient;
    if (taskKind === "side") {
      // A side task receives only task-bound Core clients.  No project-wide
      // governance transport is constructed, including during recovery.
      governance = new NoGovernanceClient();
    } else if (noGovernance) {
      governance = new NoGovernanceClient();
    } else if (mode === "core") {
      governance = buildCoreGovernanceClient(projectId, processInstanceId, taskId, env);
    } else {
      // offline / fake-connector without Core → no governance.
      governance = new NoGovernanceClient();
    }

    const taskWorkspace = taskKind === "side" && taskId && workspaceId && authorization
      ? buildCoreTaskWorkspaceClient(projectId, taskId, workspaceId, authorization, env)
      : undefined;
    const taskEvents = taskId
      ? taskWorkspace ?? buildCoreTaskClient(projectId, taskId, env)
      : undefined;
    const evolution = taskId
      ? buildCoreTaskEvolutionClient(projectId, taskId, env)
      : undefined;

    return {
      model,
      connector,
      governance,
      ...(taskEvents ? { taskEvents } : {}),
      ...(taskWorkspace ? { taskWorkspace } : {}),
      ...(evolution ? { evolution } : {}),
    };
  };
}

// ---------------------------------------------------------------------------
// Main entry (bun run runtime/server.ts)
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  // Clear proxy env so the internal model endpoint and Core are reached directly.
  for (const k of [
    "HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy",
    "ALL_PROXY", "all_proxy",
  ])
    delete process.env[k];

  const config = await createServerConfig();
  const factory = createEnvDepsFactory();
  const server = new RuntimeServer(config, factory);
  await server.start();

  // H1: journal whatever escapes the loop instead of dying silently (Core and
  // Runtime both vanished without a log line during the C-series runs).
  process.on("uncaughtException", (err) => {
    process.stderr.write(`[runtime-server] uncaught exception: ${err}\n`);
    process.exit(1);
  });
  process.on("unhandledRejection", (reason) => {
    process.stderr.write(`[runtime-server] unhandled rejection: ${reason}\n`);
  });

  // Graceful shutdown.
  process.on("SIGINT", async () => { await server.stop(); process.exit(0); });
  process.on("SIGTERM", async () => { await server.stop(); process.exit(0); });
}

// Run only when executed directly, not when imported by tests.
if (import.meta.path === Bun.main) {
  main().catch((e) => {
    process.stderr.write(
      `[runtime-server] fatal: ${e instanceof Error ? e.message : String(e)}\n`,
    );
    process.exit(1);
  });
}
