import { describe, expect, test } from "bun:test";
import { McpVivadoAdapter } from "../src/api/mcp-vivado-adapter.ts";
import type { SubmitJobParams } from "../src/api/connector-port.ts";

function response(payload: unknown): Response {
  return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: JSON.stringify(payload) }] } }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function params(): SubmitJobParams {
  return {
    jobId: "job-mcp-001",
    projectId: "project-1",
    operation: "validate_sources",
    runClass: "exploratory",
    idempotencyKey: "idem-1",
    correlationId: "corr-1",
    inputHash: "a".repeat(64),
    actor: { actorType: "service", actorId: "test" },
    parameters: {
      sources: [{ path: "rtl/counter.v", content: "module counter; endmodule\n", mediaType: "text/verilog" }],
      constraints: [],
      top: "counter",
    },
  };
}

describe("McpVivadoAdapter", () => {
  test("stages sources into the MCP workspace and returns a terminal job", async () => {
    let submittedScript = "";
    const adapter = new McpVivadoAdapter({
      endpoint: "http://127.0.0.1:8450/mcp",
      token: "token",
      connectorId: "vivado-mcp-local",
      renderVivadoScript: (_request, inputDir, outputDir) => `read_verilog ${inputDir}/rtl/counter.v\nputs ${outputDir}`,
      renderWaveformScript: () => "",
      fetchImpl: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { params: { name: string; arguments: { script?: string } } };
        if (request.params.name === "run_tcl") {
          submittedScript = request.params.arguments.script ?? "";
          return response({ status: "succeeded", workspace: "job-mcp-001" });
        }
        if (request.params.name === "vivado_version") return response({ status: "succeeded", stdout: "Vivado v2021.1" });
        throw new Error(`unexpected tool ${request.params.name}`);
      },
    });
    const result = await adapter.submitJob(params());
    expect(result.state).toBe("succeeded");
    expect(submittedScript).toContain("binary decode base64");
    expect(submittedScript).toContain("rtl/counter.v");
    expect((await adapter.discover("project-1")).capabilities.length).toBe(9);
  });

  test("uses MCP workspace pagination for evidence content", async () => {
    const adapter = new McpVivadoAdapter({
      endpoint: "http://127.0.0.1:8450/mcp",
      token: "token",
      connectorId: "vivado-mcp-local",
      renderVivadoScript: () => "",
      renderWaveformScript: () => "",
      fetchImpl: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { params: { name: string; arguments: Record<string, unknown> } };
        if (request.params.name === "list_workspace_files") return response([{ path: "output/stdout.log", sizeBytes: 3, sha256: "a".repeat(64) }]);
        if (request.params.name === "read_workspace_file") return response({ path: "output/stdout.log", sizeBytes: 3, sha256: "a".repeat(64), content: "abc", offset: request.params.arguments.offset ?? 0, limit: request.params.arguments.limit ?? null, totalChars: 3, nextOffset: null });
        throw new Error(`unexpected tool ${request.params.name}`);
      },
    });
    const manifest = await adapter.fetchEvidence("project-1", "job-mcp-001");
    expect(manifest.entries[0]?.sha256).toBe("a".repeat(64));
    const content = await adapter.fetchEvidenceContent("project-1", "job-mcp-001", "stdout.log", { range: { offset: 0, limit: 2 } });
    expect(content.content).toBe("abc");
    expect(content.range).toEqual({ offset: 0, limit: 2, totalChars: 3, nextOffset: null });
  });
});
