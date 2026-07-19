import { syncStargraph } from "./sync.js";
import { runClusters, runExplain, runNaturalQuery, runSearch, runSimilar } from "./query.js";
import { defaultDataDir, defaultDbPath } from "./util.js";

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const tools: ToolDefinition[] = [
  {
    name: "sync_stars",
    description: "Incrementally sync GitHub stars into the local Stargraph ledger.",
    inputSchema: {
      type: "object",
      properties: {
        username: { type: "string", description: "Public GitHub username to sync instead of authenticated stars." },
        limit: { type: "number" },
        deepLimit: { type: "number" },
        listsFile: { type: "string" }
      }
    }
  },
  {
    name: "search_repos",
    description: "Search starred repos for a use case and rank by useful + robust fit.",
    inputSchema: {
      type: "object",
      required: ["query"],
      properties: { query: { type: "string" }, limit: { type: "number" } }
    }
  },
  {
    name: "similar_repos",
    description: "Find repos similar to owner/repo across functional, architecture, dependency, maintenance, portability, risk, and docs-language lenses.",
    inputSchema: {
      type: "object",
      required: ["repo"],
      properties: { repo: { type: "string" }, limit: { type: "number" } }
    }
  },
  {
    name: "explain_repo",
    description: "Explain a repo's features, dependencies, health, portability, risks, and evidence.",
    inputSchema: {
      type: "object",
      required: ["repo"],
      properties: { repo: { type: "string" } }
    }
  },
  {
    name: "list_clusters",
    description: "List functional/tooling clusters across starred repos.",
    inputSchema: { type: "object", properties: {} }
  },
  {
    name: "query_stargraph",
    description: "Route a natural-language Stargraph question to search, similar, explain, or clusters.",
    inputSchema: {
      type: "object",
      required: ["question"],
      properties: { question: { type: "string" }, limit: { type: "number" } }
    }
  }
];

export function serveMcp(dbPath = defaultDbPath(), dataDir = defaultDataDir()): void {
  process.stdin.setEncoding("utf8");
  let buffer = "";
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split(/\r?\n/);
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      void handleLine(line, dbPath, dataDir);
    }
  });
}

async function handleLine(line: string, dbPath: string, dataDir: string): Promise<void> {
  let request: JsonRpcRequest;
  try {
    request = JSON.parse(line) as JsonRpcRequest;
  } catch (error) {
    sendError(null, -32700, `Parse error: ${error instanceof Error ? error.message : String(error)}`);
    return;
  }

  try {
    const result = await dispatch(request, dbPath, dataDir);
    if (request.id !== undefined) send({ jsonrpc: "2.0", id: request.id, result });
  } catch (error) {
    sendError(request.id ?? null, -32000, error instanceof Error ? error.message : String(error));
  }
}

async function dispatch(request: JsonRpcRequest, dbPath: string, dataDir: string): Promise<unknown> {
  if (request.method === "initialize") {
    return {
      protocolVersion: "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: { name: "stargraph", version: "0.1.0" }
    };
  }
  if (request.method === "notifications/initialized") return {};
  if (request.method === "tools/list") return { tools };
  if (request.method === "tools/call") {
    const name = String(request.params?.name ?? "");
    const args = (request.params?.arguments ?? {}) as Record<string, unknown>;
    const result = await callTool(name, args, dbPath, dataDir);
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(result, null, 2)
        }
      ]
    };
  }
  throw new Error(`Unsupported MCP method: ${request.method}`);
}

async function callTool(name: string, args: Record<string, unknown>, dbPath: string, dataDir: string): Promise<unknown> {
  if (name === "sync_stars") {
    return syncStargraph({
      dbPath,
      dataDir,
      token: process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN,
      username: optionalString(args.username),
      limit: optionalNumber(args.limit),
      deepLimit: optionalNumber(args.deepLimit) ?? 25,
      listsFile: optionalString(args.listsFile)
    });
  }
  if (name === "search_repos") return runSearch(dbPath, requiredString(args.query, "query"), optionalNumber(args.limit) ?? 10);
  if (name === "similar_repos") return runSimilar(dbPath, requiredString(args.repo, "repo"), optionalNumber(args.limit) ?? 10);
  if (name === "explain_repo") return runExplain(dbPath, requiredString(args.repo, "repo"));
  if (name === "list_clusters") return runClusters(dbPath);
  if (name === "query_stargraph") return runNaturalQuery(dbPath, requiredString(args.question, "question"), optionalNumber(args.limit) ?? 10);
  throw new Error(`Unknown Stargraph tool: ${name}`);
}

function send(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function sendError(id: string | number | null, code: number, message: string): void {
  send({ jsonrpc: "2.0", id, error: { code, message } });
}

function requiredString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.trim() === "") throw new Error(`Missing required string argument: ${name}`);
  return value;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

