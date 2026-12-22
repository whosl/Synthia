import type { RequestContext } from "./handlers.ts";
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { evidenceTextPage } from "../domain/evidence-range.ts";
import { sha256Hex } from "../hashing.ts";
import { ConnectorError, MAX_EVIDENCE_ENTRY_BYTES, type EvidenceContent, type EvidenceContentOptions, type EvidenceManifest } from "./connector-port.ts";

/** The owning Core row is the durable authority after the worker evicts a job. */
export async function readFrozenJobEvidence(ctx: Pick<RequestContext, "pool">, projectId: string, jobId: string): Promise<EvidenceManifest | null> {
  const result = await ctx.pool.query(
    `SELECT CASE WHEN m.id IS NOT NULL THEN COALESCE((
              SELECT jsonb_agg(jsonb_build_object('name',e.name,'sha256',e.sha256,
                'sizeBytes',e.size_bytes,'mediaType',e.media_type) ORDER BY e.name)
                FROM tool_run_evidence_entry e WHERE e.manifest_id=m.id
            ), '[]'::jsonb)
            WHEN jsonb_typeof(t.evidence)='array' THEN t.evidence
            ELSE t.evidence->'entries' END AS frozen_entries
       FROM tool_run t LEFT JOIN tool_run_evidence_manifest m
         ON m.tool_run_id=t.id AND m.project_id=t.project_id
      WHERE t.id=$1 AND t.project_id=$2
        AND t.state IN ('succeeded','failed','cancelled','timeout','lost','unknown_effect')`,
    [jobId, projectId],
  );
  const entries = result.rows[0]?.frozen_entries;
  return Array.isArray(entries) ? { jobId, entries } : null;
}

/** Never accept recovery metadata from the HTTP caller or mutate old job state. */
export async function fetchJobEvidenceContent(ctx: RequestContext, projectId: string, jobId: string, name: string, options?: EvidenceContentOptions): Promise<EvidenceContent> {
  const archive = process.env.SYNTHIA_HISTORICAL_EVIDENCE_DIR;
  if (archive) {
    const manifest = await readFrozenJobEvidence(ctx, projectId, jobId);
    const entry = manifest?.entries.find((candidate) => candidate.name === name);
    if (entry && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(jobId) && /^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/.test(name)) {
      const directory = join(archive, jobId);
      const path = join(directory, name);
      let bytes: Buffer | undefined;
      try {
        for (const dir of [archive, directory]) {
          if (!(await lstat(dir)).isDirectory()) throw new ConnectorError("EVIDENCE_CORRUPT", "invalid historical evidence directory");
        }
        const info = await lstat(path);
        if (!info.isFile() || info.size !== entry.sizeBytes || info.size > MAX_EVIDENCE_ENTRY_BYTES) {
          throw new ConnectorError("EVIDENCE_CORRUPT", "historical evidence size or type mismatch");
        }
        bytes = await readFile(path);
        if (bytes.length !== entry.sizeBytes || sha256Hex(bytes) !== entry.sha256) {
          throw new ConnectorError("EVIDENCE_CORRUPT", "historical evidence hash mismatch");
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      if (bytes) {
        const common = { name, sha256: entry.sha256, mediaType: entry.mediaType, sizeBytes: bytes.length };
        if (options?.range) {
          try {
            const page = evidenceTextPage(bytes.toString("utf8"), options.range);
            return { ...common, ...page, truncated: page.range.nextOffset !== null || options.range.offset > 0 };
          } catch (error) {
            throw new ConnectorError("EVIDENCE_RANGE_INVALID", (error as Error).message);
          }
        }
        const window = 128 * 1024;
        const truncated = !options?.requireFull && bytes.length > window * 2;
        const visible = truncated ? Buffer.concat([
          bytes.subarray(0, window), Buffer.from(`\n…[${bytes.length - window * 2} bytes omitted]…\n`), bytes.subarray(-window),
        ]) : bytes;
        return { ...common, content: visible.toString("utf8"), bytes: visible, truncated };
      }
    }
  }
  const connector = ctx.connector;
  if (!connector) throw new ConnectorError("CONNECTOR_UNAVAILABLE", "connector not configured");
  try {
    return await connector.fetchEvidenceContent(projectId, jobId, name, options);
  } catch (error) {
    if (!(error instanceof ConnectorError) || error.code !== "JOB_NOT_FOUND") throw error;
    const manifest = await readFrozenJobEvidence(ctx, projectId, jobId);
    const entry = manifest?.entries.find((candidate) => candidate.name === name);
    if (!entry) throw error;
    const archivedEntry = { name: entry.name, sha256: entry.sha256, sizeBytes: entry.sizeBytes, mediaType: entry.mediaType };
    const content = await connector.fetchEvidenceContent(projectId, jobId, name, { ...options, archivedEntry });
    if (content.name !== name || content.sha256 !== entry.sha256 || content.mediaType !== entry.mediaType
      || (content.sizeBytes !== undefined && content.sizeBytes !== entry.sizeBytes)) {
      throw new ConnectorError("EVIDENCE_CORRUPT", "archived evidence does not match the frozen manifest");
    }
    return content;
  }
}
