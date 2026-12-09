import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { readFileSync, readdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

export {
  evaluateUserMandateFixture,
  USER_MANDATE_FIXTURES,
  USER_MANDATE_FIXTURE_VERSION,
  type MandatedAction,
  type UserMandate,
  type UserMandateFailure,
  type UserMandateFixture,
} from "./user-mandate-fixtures.js";
export {
  AGENT_IDENTITY_BINDING_FIXTURES,
  AGENT_IDENTITY_BINDING_FIXTURE_VERSION,
  bindsByNamespace,
  evaluateAgentIdentityBinding,
  evaluateAgentIdentityBindingFixture,
  identityDocumentUrl,
  isWellFormedAgentId,
  namespaceOf,
  serializeOrigin,
  type AgentIdentityBindingFailure,
  type AgentIdentityBindingFixture,
  type AgentIdentityBindingMechanism,
  type AgentIdentityBindingResult,
  type AgentIdentityDocument,
} from "./agent-identity-binding.js";
export {
  ATTRIBUTION_FIXTURES,
  ATTRIBUTION_FIXTURE_VERSION,
  attributableIdentity,
  evaluateAttribution,
  evaluateAttributionFixture,
  evaluateSubmitAttribution,
  type AttributableIdentity,
  type AttributionFixture,
  type AttributionInput,
  type AttributionReference,
  type AttributionResult,
  type Caller,
  type Impression,
} from "./attribution.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const SCHEMAS_DIR = resolve(__dirname, "../schemas");

/** This package's version, read from the package.json shipped alongside `dist/` and `schemas/`. */
export const CONFORMANCE_VERSION: string = JSON.parse(
  readFileSync(resolve(__dirname, "../package.json"), "utf8"),
).version;

const FETCH_TIMEOUT_MS = 15_000;

function loadSchema(relativePath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(resolve(SCHEMAS_DIR, relativePath), "utf8"));
}

// Shared AJV instance with all schemas pre-loaded for $ref resolution
let _ajv: any = null;

function getValidator() {
  if (_ajv) return _ajv;
  const ajv = new (Ajv2020 as any)({ strict: false, allErrors: true });
  (addFormats as any)(ajv);

  // Register all top-level schemas
  for (const file of readdirSync(SCHEMAS_DIR)) {
    if (file.endsWith(".json")) ajv.addSchema(loadSchema(file));
  }
  // Register response schemas
  const responsesDir = resolve(SCHEMAS_DIR, "responses");
  for (const file of readdirSync(responsesDir)) {
    if (file.endsWith(".json")) ajv.addSchema(loadSchema(`responses/${file}`));
  }

  _ajv = ajv;
  return ajv;
}

// ── Types ──

export interface ValidationResult {
  valid: boolean;
  errors: ValidationError[] | null;
}

export interface ValidationError {
  instancePath: string;
  message: string;
  schemaPath?: string;
  keyword?: string;
  params?: Record<string, unknown>;
}

export interface TestResult {
  test: string;
  status: "passed" | "failed" | "skipped";
  message?: string;
  errors?: ValidationError[];
}

export interface ConformanceReport {
  target: string;
  passed: number;
  failed: number;
  skipped: number;
  results: TestResult[];
}

const VALID_TOOL_RESPONSE_TYPES = new Set([
  "search-jobs",
  "job-detail",
  "employer-context",
  "begin-application",
  "submit-application",
  "application-status",
  "error",
]);

export type ToolResponseType =
  | "search-jobs"
  | "job-detail"
  | "employer-context"
  | "begin-application"
  | "submit-application"
  | "application-status"
  | "error";

// ── Validators ──

function validate(schemaPath: string, data: unknown): ValidationResult {
  const ajv = getValidator();
  const schema = loadSchema(schemaPath);
  const schemaId = schema.$id as string | undefined;

  // If schema is already registered (by $id), validate by reference to avoid duplicate registration
  if (schemaId && ajv.getSchema(schemaId)) {
    const valid = ajv.validate(schemaId, data) as boolean;
    return { valid, errors: ajv.errors as ValidationError[] | null };
  }

  const valid = ajv.validate(schema, data) as boolean;
  return { valid, errors: ajv.errors as ValidationError[] | null };
}

export function validateManifest(manifest: unknown): ValidationResult {
  return validate("manifest.json", manifest);
}

export function validateJobPosting(jobPosting: unknown): ValidationResult {
  return validate("job-posting.json", jobPosting);
}

export function validateCandidateContext(context: unknown): ValidationResult {
  return validate("candidate-context.json", context);
}

export function validateAgentDeclaration(declaration: unknown): ValidationResult {
  return validate("agent-declaration.json", declaration);
}

export function validateVerificationProof(proof: unknown): ValidationResult {
  return validate("verification-proof.json", proof);
}

export function validateVerifierManifest(manifest: unknown): ValidationResult {
  return validate("verifier-manifest.json", manifest);
}

/** The `/.well-known/ojcp-agent.json` document an agent's named host serves (spec § Delegated Binding). */
export function validateAgentIdentityDocument(document: unknown): ValidationResult {
  return validate("agent-identity.json", document);
}

export function validateToolResponse(tool: ToolResponseType, response: unknown): ValidationResult {
  if (!VALID_TOOL_RESPONSE_TYPES.has(tool)) {
    throw new Error(`Invalid tool response type: ${tool}`);
  }
  return validate(`responses/${tool}.json`, response);
}

// ── MCP helpers ──

const MCP_HEADERS = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};

const MCP_PROTOCOL_VERSION = "2025-03-26";

function parseSSEOrJSON(text: string): Record<string, unknown> | null {
  // An SSE event may lead with `id:` or `event:` before its `data:` line, so detect the
  // data line anywhere rather than only at the start of the payload.
  const dataLines = text.split("\n").filter((l) => l.startsWith("data:"));
  if (dataLines.length > 0) {
    // Take the last data line — SSE streams may have multiple events
    const lastData = dataLines[dataLines.length - 1];
    return lastData ? JSON.parse(lastData.slice(5).trim()) : null;
  }
  return text.trim() ? JSON.parse(text) : null;
}

function fetchWithTimeout(url: string, init?: RequestInit): Promise<Response> {
  return fetch(url, {
    ...init,
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });
}

/**
 * A single MCP conversation. Streamable HTTP servers may be session-ful: the server
 * assigns `Mcp-Session-Id` on `initialize` and rejects later requests that omit it
 * (MCP spec, Streamable HTTP transport). Stateless servers return no header and the
 * session simply stays empty.
 */
class McpSession {
  private sessionId: string | null = null;
  private initialized = false;

  constructor(private readonly endpoint: string) {}

  private headers(): Record<string, string> {
    return this.sessionId ? { ...MCP_HEADERS, "Mcp-Session-Id": this.sessionId } : MCP_HEADERS;
  }

  private async post(payload: Record<string, unknown>): Promise<Response> {
    return fetchWithTimeout(this.endpoint, {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(payload),
    });
  }

  /** Runs the initialize handshake and returns its result body. */
  async initialize(id: number): Promise<Record<string, unknown> | null> {
    const res = await this.post({
      jsonrpc: "2.0",
      id,
      method: "initialize",
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "ojcp-conformance", version: CONFORMANCE_VERSION },
      },
    });
    this.sessionId = res.headers.get("mcp-session-id");
    const body = parseSSEOrJSON(await res.text());

    // Servers may refuse requests until the client confirms initialization.
    await this.post({ jsonrpc: "2.0", method: "notifications/initialized" }).catch(() => undefined);
    this.initialized = true;
    return body;
  }

  async call(id: number, method: string, params: unknown): Promise<Record<string, unknown> | null> {
    if (!this.initialized) await this.initialize(id * 1000);
    const res = await this.post({ jsonrpc: "2.0", id, method, params });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${method}${text ? `: ${text.slice(0, 200)}` : ""}`);
    }
    return parseSSEOrJSON(text);
  }
}

function extractToolResult(body: Record<string, unknown> | null): Record<string, unknown> | null {
  const result = body?.result as Record<string, unknown> | undefined;
  if (result?.structuredContent) return result.structuredContent as Record<string, unknown>;
  const content = (result?.content as Array<{ text: string }>)?.[0];
  return content?.text ? JSON.parse(content.text) : null;
}

/**
 * The provider's error for a failed `tools/call` — a JSON-RPC error (OJCP `error_code` when the
 * provider sends one) or an `isError` tool result — or null when the call succeeded.
 */
function toolError(body: Record<string, unknown> | null): string | null {
  const error = body?.error as
    | { code?: number; message?: string; data?: { error_code?: string } }
    | undefined;
  if (error) return `${error.data?.error_code ?? `JSON-RPC ${error.code}`}: ${error.message}`;
  const result = body?.result as
    | { isError?: boolean; content?: Array<{ text?: string }> }
    | undefined;
  if (result?.isError) return result.content?.[0]?.text ?? "tool returned an error";
  return null;
}

// ── Unknown job IDs ──

/**
 * Error codes a provider may legitimately return before it looks the job up — authentication,
 * signatures, mandates, rate limits. Such a response says nothing about `job_not_found`.
 */
const GATING_ERROR_CODES = new Set([
  "unauthorized",
  "forbidden",
  "rate_limited",
  "agent_signature_missing",
  "user_mandate_required",
]);

export type UnknownJobVerdict =
  | { status: "passed"; message: string }
  | { status: "failed"; message: string; errors?: ValidationError[] }
  | { status: "skipped"; message: string };

/**
 * A job ID no provider issues, in the RECOMMENDED `{provider_domain}:{internal_id}` form so a
 * provider that parses IDs reaches its lookup instead of rejecting the format.
 */
export function unknownJobId(baseUrl: string): string {
  return `${new URL(baseUrl).host}:ojcp-conformance-nonexistent-job`;
}

/** Parses the payload of a tool result: `structuredContent`, else the first text block as JSON. */
function toolResultPayload(result: Record<string, unknown>): Record<string, unknown> | null {
  if (result.structuredContent && typeof result.structuredContent === "object") {
    return result.structuredContent as Record<string, unknown>;
  }
  try {
    const text = (result.content as Array<{ text?: string }> | undefined)?.[0]?.text ?? "";
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Finds the OJCP error envelope in a `tools/call` response. Providers carry it three ways today:
 * in a JSON-RPC error's `data`, in an `isError` tool result, or in a plain tool result. Which one
 * the spec should require is open (ojcp-org/ojcp#66), so all three are accepted here.
 * Returns undefined when the response carries no error at all.
 */
function findErrorEnvelope(
  body: Record<string, unknown>,
): { envelope: Record<string, unknown> | null } | undefined {
  const error = body.error as { data?: unknown } | undefined;
  if (error) {
    const data = error.data && typeof error.data === "object" ? error.data : null;
    return { envelope: data as Record<string, unknown> | null };
  }
  const result = body.result as Record<string, unknown> | undefined;
  if (!result) return undefined;
  const payload = toolResultPayload(result);
  if (result.isError) return { envelope: payload };
  if (payload && typeof payload.error_code === "string") return { envelope: payload };
  return undefined;
}

/**
 * Judges a `get_job_detail` or `begin_application` response for a job ID that does not exist.
 * The spec requires `job_not_found` for a nonexistent or invisible job (§ Search Visibility,
 * § get_job_detail, § begin_application). It has no separate code for a job that has been taken
 * down (§ Data Freshness), so agents see this for a closed job too.
 */
export function evaluateUnknownJobResponse(
  body: Record<string, unknown> | null,
): UnknownJobVerdict {
  if (!body) return { status: "failed", message: "Empty response" };

  const found = findErrorEnvelope(body);
  if (!found) {
    return { status: "failed", message: "Returned a result for a job ID that does not exist" };
  }

  const code =
    typeof found.envelope?.error_code === "string" ? found.envelope.error_code : undefined;
  if (code && GATING_ERROR_CODES.has(code)) {
    return { status: "skipped", message: `Call was gated before job lookup (${code})` };
  }
  if (!found.envelope) {
    return { status: "failed", message: "Error carries no OJCP error envelope" };
  }
  if (code !== "job_not_found") {
    return { status: "failed", message: `Expected job_not_found, got ${code ?? "no error_code"}` };
  }
  const v = validateToolResponse("error", found.envelope);
  return v.valid
    ? { status: "passed", message: "job_not_found" }
    : {
        status: "failed",
        message: "Error envelope does not match the error schema",
        errors: v.errors ?? undefined,
      };
}

/** Reads `jobs[0].ojcp_id` out of an unvalidated search_jobs payload. */
function firstJobId(payload: Record<string, unknown> | null): string | null {
  const jobs = payload?.jobs;
  if (!Array.isArray(jobs) || jobs.length === 0) return null;
  const first: unknown = jobs[0];
  if (!first || typeof first !== "object" || !("ojcp_id" in first)) return null;
  const id = first.ojcp_id;
  return typeof id === "string" ? id : null;
}

/**
 * Synthetic candidate data for the candidate-context checks. It describes no real person.
 * Every field is permitted at the declared `fit_scoring` scope (spec § CandidateContext).
 */
const CANDIDATE_CONTEXT = {
  ojcp_candidate_context_version: "0.1",
  consent_scope: "fit_scoring",
  skills: ["Python", "SQL"],
  experience_years: 5,
  current_title: "Software Engineer",
};

/** `name` needs `application_prefill` or above, so it exceeds the scope declared above. */
const OVER_SCOPE_FIELD = "name";
const OVER_SCOPE_CANDIDATE_CONTEXT = {
  ...CANDIDATE_CONTEXT,
  [OVER_SCOPE_FIELD]: "OJCP Conformance Test",
};

type JobSummary = Record<string, unknown>;

function isScored(job: JobSummary): boolean {
  return "fit_score" in job || "fit_rationale" in job;
}

function isValidFitScore(value: unknown): boolean {
  return typeof value === "number" && value >= 0 && value <= 1;
}

/** Whether a response carries a `fields_ignored` warning that names `field`. */
function warnsFieldIgnored(payload: Record<string, unknown> | null, field: string): boolean {
  const warnings = payload?.warnings;
  if (!Array.isArray(warnings)) return false;
  return warnings.some(
    (w: { code?: unknown; fields?: unknown }) =>
      w?.code === "fields_ignored" && Array.isArray(w.fields) && w.fields.includes(field),
  );
}

// ── Conformance Suite ──

export async function runConformanceSuite(baseUrl: string): Promise<ConformanceReport> {
  if (!URL.canParse(baseUrl)) {
    throw new Error(`Invalid URL: ${baseUrl}`);
  }

  const results: TestResult[] = [];
  let passed = 0;
  let failed = 0;
  let skipped = 0;

  const pass = (test: string, message?: string) => {
    results.push({ test, status: "passed", message });
    passed++;
  };
  const fail = (test: string, message?: string, errors?: ValidationError[]) => {
    results.push({ test, status: "failed", message, errors });
    failed++;
  };
  const skip = (test: string, message?: string) => {
    results.push({ test, status: "skipped", message });
    skipped++;
  };

  // ── 1. Fetch and validate manifest ──
  const manifestUrl = `${baseUrl.replace(/\/$/, "")}/.well-known/ojcp.json`;
  let manifest: Record<string, unknown>;
  try {
    const res = await fetchWithTimeout(manifestUrl);
    if (!res.ok) {
      fail("manifest-fetch", `HTTP ${res.status} from ${manifestUrl}`);
      return { target: baseUrl, passed, failed, skipped, results };
    }
    manifest = (await res.json()) as Record<string, unknown>;
    const v = validateManifest(manifest);
    v.valid ? pass("manifest-valid") : fail("manifest-valid", undefined, v.errors ?? undefined);
  } catch (err) {
    fail("manifest-fetch", (err as Error).message);
    return { target: baseUrl, passed, failed, skipped, results };
  }

  // ── 2. Required fields ──
  manifest.ojcp_version
    ? pass("manifest-has-version")
    : fail("manifest-has-version", "Missing ojcp_version");

  const tools = manifest.tools as string[] | undefined;
  tools && Array.isArray(tools)
    ? pass("manifest-has-tools")
    : fail("manifest-has-tools", "Missing or invalid tools array");

  tools?.includes("search_jobs")
    ? pass("manifest-has-search-jobs")
    : fail("manifest-has-search-jobs", "search_jobs is REQUIRED but not listed in tools");

  // ── 3. MCP endpoint ──
  const mcpEndpoint = manifest.mcp_endpoint as string | undefined;
  mcpEndpoint
    ? pass("manifest-has-mcp-endpoint")
    : skip("manifest-has-mcp-endpoint", "No mcp_endpoint declared");

  // ── 4. Probe MCP endpoint ──
  const session = mcpEndpoint ? new McpSession(mcpEndpoint) : null;
  if (session) {
    try {
      const body = await session.initialize(1);
      const result = body?.result as Record<string, unknown> | undefined;
      const serverInfo = result?.serverInfo as Record<string, unknown> | undefined;
      serverInfo
        ? pass("mcp-endpoint-reachable", `Server: ${serverInfo.name}`)
        : fail("mcp-endpoint-reachable", "Unexpected response");
    } catch (err) {
      fail("mcp-endpoint-reachable", (err as Error).message);
    }
  }

  // Cache job ID to avoid redundant search calls
  let cachedJobId: string | null | undefined;
  async function getFirstJobId(): Promise<string | null> {
    if (cachedJobId !== undefined) return cachedJobId;
    if (!session) return (cachedJobId = null);
    const body = await session.call(10, "tools/call", {
      name: "search_jobs",
      arguments: { query: "engineer", pagination: { limit: 1 } },
    });
    const data = extractToolResult(body);
    cachedJobId = firstJobId(data);
    return cachedJobId!;
  }

  // ── 5. search_jobs ──
  let anonymousJobs: JobSummary[] | null = null;
  if (session && tools?.includes("search_jobs")) {
    try {
      const body = await session.call(2, "tools/call", {
        name: "search_jobs",
        arguments: { query: "engineer" },
      });
      const error = toolError(body);
      const data = error ? null : extractToolResult(body);
      const jobs = data?.jobs;
      if (Array.isArray(jobs)) {
        anonymousJobs = jobs as JobSummary[];
        pass("search-jobs-returns-jobs", `${jobs.length} jobs returned`);
        if (jobs.length > 0) {
          const v = validateJobPosting(jobs[0]);
          v.valid
            ? pass("search-jobs-valid-schema")
            : fail("search-jobs-valid-schema", undefined, v.errors ?? undefined);
        }
      } else {
        fail("search-jobs-returns-jobs", error ?? "Response missing jobs array");
      }
    } catch (err) {
      fail("search-jobs-returns-jobs", (err as Error).message);
    }
  }

  // ── 6. get_job_detail ──
  if (session && tools?.includes("get_job_detail")) {
    try {
      const jobId = await getFirstJobId();
      if (jobId) {
        const body = await session.call(4, "tools/call", {
          name: "get_job_detail",
          arguments: { job_id: jobId },
        });
        const error = toolError(body);
        const detail = error ? null : extractToolResult(body);
        detail?.job
          ? pass("get-job-detail-returns-job")
          : fail("get-job-detail-returns-job", error ?? "Response missing job object");
      } else {
        skip("get-job-detail-returns-job", "No jobs to test against");
      }
    } catch (err) {
      fail("get-job-detail-returns-job", (err as Error).message);
    }
  }

  // ── 7. begin_application ──
  if (session && tools?.includes("begin_application")) {
    try {
      const jobId = await getFirstJobId();
      if (jobId) {
        const body = await session.call(6, "tools/call", {
          name: "begin_application",
          arguments: { job_id: jobId },
        });
        const error = toolError(body);
        const app = error ? null : extractToolResult(body);
        app?.application_id && app?.session_token
          ? pass("begin-application-returns-session")
          : fail(
              "begin-application-returns-session",
              error ?? "Missing application_id or session_token",
            );
      } else {
        skip("begin-application-returns-session", "No jobs to test against");
      }
    } catch (err) {
      fail("begin-application-returns-session", (err as Error).message);
    }
  }

  // ── 8. search_jobs with candidate context ──
  // Two extra searches, both carrying the synthetic CANDIDATE_CONTEXT above.
  if (session && anonymousJobs) {
    const scoredAnonymously = anonymousJobs.filter(isScored).length;
    scoredAnonymously === 0
      ? pass("fit-score-absent-without-candidate-context")
      : fail(
          "fit-score-absent-without-candidate-context",
          `${scoredAnonymously} of ${anonymousJobs.length} jobs carry fit_score or fit_rationale, but no candidate_context was sent`,
        );

    let inScopeJobs: JobSummary[] | null = null;
    try {
      const body = await session.call(20, "tools/call", {
        name: "search_jobs",
        arguments: { query: "engineer", candidate_context: CANDIDATE_CONTEXT },
      });
      const error = toolError(body);
      const jobs = error ? null : extractToolResult(body)?.jobs;
      if (Array.isArray(jobs)) {
        inScopeJobs = jobs as JobSummary[];
        pass("candidate-context-accepted", `${jobs.length} jobs returned`);
      } else {
        // Not a failure: a provider may gate candidate context behind an auth scope.
        skip(
          "candidate-context-accepted",
          `Provider did not accept candidate_context: ${error ?? "response missing jobs array"}`,
        );
      }
    } catch (err) {
      skip(
        "candidate-context-accepted",
        `Provider did not accept candidate_context: ${(err as Error).message}`,
      );
    }

    if (inScopeJobs) {
      const scored = inScopeJobs.filter((job) => "fit_score" in job);
      const invalid = scored.filter((job) => !isValidFitScore(job.fit_score));
      const unexplained = scored.filter(
        (job) => typeof job.fit_rationale !== "string" || job.fit_rationale.length === 0,
      );
      if (scored.length === 0) {
        skip("fit-score-valid", "Provider returned no fit_score");
      } else if (invalid.length > 0) {
        fail(
          "fit-score-valid",
          `${invalid.length} of ${scored.length} fit_score values are not numbers between 0 and 1`,
        );
      } else {
        pass(
          "fit-score-valid",
          unexplained.length > 0
            ? `${scored.length} jobs scored, ${unexplained.length} without fit_rationale`
            : `${scored.length} jobs scored, each with fit_rationale`,
        );
      }

      try {
        const body = await session.call(21, "tools/call", {
          name: "search_jobs",
          arguments: { query: "engineer", candidate_context: OVER_SCOPE_CANDIDATE_CONTEXT },
        });
        const error = toolError(body);
        const data = error ? null : extractToolResult(body);
        if (Array.isArray(data?.jobs)) {
          pass(
            "candidate-context-over-scope-not-rejected",
            warnsFieldIgnored(data, OVER_SCOPE_FIELD)
              ? "fields_ignored warning returned"
              : "No fields_ignored warning (providers SHOULD return one)",
          );
        } else {
          fail(
            "candidate-context-over-scope-not-rejected",
            error ??
              "Response missing jobs array. Providers MUST drop a field that exceeds the declared consent_scope, not reject the request",
          );
        }
      } catch (err) {
        fail("candidate-context-over-scope-not-rejected", (err as Error).message);
      }
    }
  }

  // ── 9. Unknown job IDs answer job_not_found ──
  const missingJobId = unknownJobId(baseUrl);
  const unknownJobChecks = [
    [12, "get_job_detail", "get-job-detail-unknown-job"],
    [14, "begin_application", "begin-application-unknown-job"],
  ] as const;
  for (const [id, tool, test] of unknownJobChecks) {
    if (!session || !tools?.includes(tool)) continue;
    try {
      const body = await session.call(id, "tools/call", {
        name: tool,
        arguments: { job_id: missingJobId },
      });
      const verdict = evaluateUnknownJobResponse(body);
      if (verdict.status === "passed") pass(test, verdict.message);
      else if (verdict.status === "skipped") skip(test, verdict.message);
      else fail(test, verdict.message, verdict.errors);
    } catch (err) {
      fail(test, (err as Error).message);
    }
  }

  return { target: baseUrl, passed, failed, skipped, results };
}
