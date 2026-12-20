import type {
  PluginContext,
  ToolInvocationRequest,
  ToolResult,
  ToolRunRecord,
  ToolsScopeProvider,
} from "@windline/sdk";
import { ProtocolError, ProtocolErrorCode, SdkError, SdkErrorCode } from "@modelcontextprotocol/client";
import { convert, type Registry } from "./servers";

function failure(errorCode: NonNullable<ToolResult["errorCode"]>, text: string, cancelled = false): ToolResult {
  return { content: [{ type: "text", text }], isError: true, errorCode, ...(cancelled && { cancelled }) };
}

function sanitizeJsonValue(raw: unknown, key: string, seen: Set<object>): unknown {
  let value = raw;
  if (value !== null && typeof value === "object") {
    const toJSON = (value as { toJSON?: unknown }).toJSON;
    if (typeof toJSON === "function") value = toJSON.call(value, key);
  }
  if (value === null) return null;
  const kind = typeof value;
  if (kind === "string" || kind === "boolean") return value;
  if (kind === "number") return Number.isFinite(value as number) ? (Object.is(value, -0) ? 0 : value) : null;
  if (kind === "undefined" || kind === "function" || kind === "symbol") return undefined;
  if (kind === "bigint") throw new TypeError("Do not know how to serialize a BigInt");

  const obj = value as object;
  if (obj instanceof String) return obj.valueOf();
  if (obj instanceof Number) {
    const num = obj.valueOf();
    return Number.isFinite(num) ? (Object.is(num, -0) ? 0 : num) : null;
  }
  if (obj instanceof Boolean) return obj.valueOf();

  if (seen.has(obj)) throw new TypeError("Converting circular structure to JSON");
  seen.add(obj);
  try {
    if (Array.isArray(obj)) {
      const len = obj.length;
      const out = new Array<unknown>(len);
      for (let i = 0; i < len; i++) {
        const sanitized = sanitizeJsonValue(obj[i], String(i), seen);
        out[i] = sanitized === undefined ? null : sanitized;
      }
      return out;
    }
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(obj)) {
      const sanitized = sanitizeJsonValue((obj as Record<string, unknown>)[k], k, seen);
      if (sanitized !== undefined) {
        if (k === "__proto__") {
          Object.defineProperty(out, k, { value: sanitized, enumerable: true, writable: true, configurable: true });
        } else {
          out[k] = sanitized;
        }
      }
    }
    return out;
  } finally {
    seen.delete(obj);
  }
}

function cloneToolResult(result: ToolResult): ToolResult {
  return {
    ...result,
    content: result.content.map((part) => ({ ...part })),
    ...(result.attachments ? { attachments: result.attachments.map((att) => ({ ...att })) } : {}),
  };
}

type Active = { controller: AbortController; done: Promise<void> };

export function tools(context: PluginContext, registry: Registry) {
  const records = new Map<string, ToolRunRecord>();
  const active = new Map<string, Active>();
  const finished: string[] = [];
  let closed = false;

  function allowed(caller: string, record: ToolRunRecord, permission: string) {
    return caller === record.caller || context.permissions.check({ principal: caller, permission }).allowed;
  }

  async function invoke(caller: string, request: ToolInvocationRequest): Promise<ToolResult> {
    if (closed) return failure("TOOL_PROVIDER_UNLOADED", "Provider is stopping.");
    const invalid = (message: string) => failure("TOOL_INVALID_INPUT", message);
    if (!request || !request.callId || typeof request.callId !== "string") return invalid("Missing call ID.");
    const { name, callId, timeoutMs } = request;
    if (typeof name !== "string" || !name.startsWith("mcp__")) return failure("TOOL_NOT_FOUND", "Unknown MCP tool.");
    let ownerUserId = request.ownerUserId;
    if (request.delegation !== undefined) {
      try {
        const identity = context.tokens.verifyDelegation(request.delegation, { expectedPlugin: context.name });
        if (ownerUserId !== undefined && ownerUserId !== identity.userId) throw new Error();
        ownerUserId = identity.userId;
      } catch {
        return failure("TOOL_PERMISSION_DENIED", "Invalid delegation.");
      }
    }
    let input: Record<string, unknown>;
    try {
      const sanitized = sanitizeJsonValue(request.input, "", new Set());
      if (!sanitized || Array.isArray(sanitized) || typeof sanitized !== "object") throw new Error();
      input = sanitized as Record<string, unknown>;
    } catch {
      return invalid("Expected a JSON object.");
    }
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1))
      return invalid("Invalid timeout.");
    if (records.has(callId)) return invalid("Call ID already used.");
    const timeout = context.config.get().timeoutMs;
    const limit = typeof timeout === "number" && Number.isSafeInteger(timeout) && timeout >= 1000 ? timeout : 120000;
    const now = new Date().toISOString();
    const record: ToolRunRecord = {
      provider: context.name,
      toolName: name,
      callId,
      caller,
      ownerUserId,
      input,
      sessionId: request.sessionId,
      runId: request.runId,
      idempotencyKey: request.idempotencyKey,
      status: "running",
      startedAt: now,
      updatedAt: now,
    };
    const controller = new AbortController();
    const signal = request.signal ? AbortSignal.any([controller.signal, request.signal]) : controller.signal;
    const done = Promise.withResolvers<void>();
    records.set(callId, record);
    active.set(callId, { controller, done: done.promise });
    const timer = setTimeout(() => controller.abort("timeout"), Math.min(limit, timeoutMs ?? limit));
    const execute = async (): Promise<ToolResult> => {
      signal.throwIfAborted();
      const route = await registry.find(name);
      signal.throwIfAborted();
      if (!route) return failure("TOOL_NOT_FOUND", "Unknown or unavailable MCP tool.");
      if (!route.valid(input)) return invalid("Invalid arguments. Check the MCP tool schema.");
      return convert(
        await route.client.callTool(
          { name: route.tool.name, arguments: input },
          { signal, timeout: limit, toolDefinition: route.tool },
        ),
      );
    };
    try {
      const stopped = Promise.withResolvers<ToolResult>();
      const abort = () =>
        stopped.resolve(
          closed
            ? failure("TOOL_PROVIDER_UNLOADED", "Provider stopped.", true)
            : controller.signal.reason === "timeout"
              ? failure("TOOL_TIMEOUT", "Request timed out.", true)
              : failure("TOOL_ABORTED", "Request cancelled.", true),
        );
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
      const result = await Promise.race([stopped.promise, execute()]).catch((error) => {
        if (error instanceof ProtocolError && error.code === ProtocolErrorCode.InvalidParams)
          return invalid("Invalid arguments. Check the MCP tool schema.");
        if (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout)
          return failure("TOOL_TIMEOUT", "MCP request timed out.", true);
        return failure("TOOL_EXECUTION_ERROR", "MCP call failed. Check the server config details.");
      });
      signal.removeEventListener("abort", abort);
      record.status = result.cancelled ? "aborted" : result.isError ? "failed" : "completed";
      record.errorCode = result.errorCode;
      record.result = cloneToolResult(result);
      record.updatedAt = record.finishedAt = new Date().toISOString();
      return result;
    } finally {
      clearTimeout(timer);
      active.delete(callId);
      finished.push(callId);
      if (finished.length > 64) records.delete(finished.shift()!);
      done.resolve();
    }
  }

  const scope: ToolsScopeProvider = {
    listTools: async (_, filter) =>
      structuredClone(
        (await registry.list()).filter(
          (spec) =>
            (!filter?.prefix || spec.name.startsWith(filter.prefix)) &&
            (!filter?.names || filter.names.includes(spec.name)) &&
            (!filter?.tags || filter.tags.every((tag) => spec.tags?.includes(tag))),
        ),
      ),
    getTool: async (_, name) => structuredClone((await registry.find(name))?.spec ?? null),
    invokeTool: (call, request) => invoke(call.caller, request),
    cancelToolRun({ caller }, id) {
      const run = active.get(id);
      if (!run || !allowed(caller, records.get(id)!, "tools.runs.manage")) return false;
      run.controller.abort();
      return true;
    },
    getToolRun({ caller }, id) {
      const record = records.get(id);
      return record && allowed(caller, record, "tools.runs.read") ? structuredClone(record) : null;
    },
    listToolRuns({ caller }, f) {
      return structuredClone(
        [...records.values()]
          .reverse()
          .filter(
            (r) =>
              allowed(caller, r, "tools.runs.read") &&
              (!f?.runId || f.runId === r.runId) &&
              (!f?.sessionId || f.sessionId === r.sessionId) &&
              (!f?.toolName || f.toolName === r.toolName) &&
              (!f?.status || f.status === r.status),
          )
          .slice(0, Math.max(0, f?.limit ?? 100)),
      );
    },
  };
  return {
    scope,
    async close() {
      closed = true;
      const pending = [...active.values()];
      for (const call of pending) call.controller.abort();
      await Promise.all(pending.map((call) => call.done));
      records.clear();
      await registry.close();
    },
  };
}
