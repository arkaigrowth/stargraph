#!/usr/bin/env node
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { defaultDataDir, defaultDbPath } from "./util.js";

interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Map<string, string | boolean>;
}

async function main(argv: string[]): Promise<void> {
  const args = parseArgs(argv);

  switch (args.command) {
    case "help":
    case "--help":
    case "-h":
    case "": {
      process.stdout.write(helpText());
      break;
    }
    case "sync": {
      const { dataDir, dbPath } = resolvePaths(args);
      const { syncStargraph } = await import("./sync.js");
      const result = await syncStargraph({
        dbPath,
        dataDir,
        token: stringFlag(args, "token") ?? process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN,
        username: stringFlag(args, "user"),
        limit: numberFlag(args, "limit"),
        deepLimit: numberFlag(args, "deep-limit") ?? 25,
        listsFile: stringFlag(args, "lists-file")
      });
      writeResult(args, result);
      break;
    }
    case "search": {
      const { dbPath } = resolvePaths(args);
      const { runSearch } = await import("./query.js");
      const query = args.positionals.join(" ").trim();
      if (!query) throw new Error("Usage: stargraph search \"use case\" [--json]");
      writeResult(args, runSearch(dbPath, query, numberFlag(args, "limit") ?? 10));
      break;
    }
    case "similar": {
      const { dbPath } = resolvePaths(args);
      const { runSimilar } = await import("./query.js");
      const fullName = args.positionals[0];
      if (!fullName) throw new Error("Usage: stargraph similar owner/repo [--json]");
      writeResult(args, runSimilar(dbPath, fullName, numberFlag(args, "limit") ?? 10));
      break;
    }
    case "explain": {
      const { dbPath } = resolvePaths(args);
      const { runExplain } = await import("./query.js");
      const fullName = args.positionals[0];
      if (!fullName) throw new Error("Usage: stargraph explain owner/repo [--json]");
      writeResult(args, runExplain(dbPath, fullName));
      break;
    }
    case "clusters": {
      const { dbPath } = resolvePaths(args);
      const { runClusters } = await import("./query.js");
      writeResult(args, runClusters(dbPath));
      break;
    }
    case "query": {
      const { dbPath } = resolvePaths(args);
      const { runNaturalQuery } = await import("./query.js");
      const question = args.positionals.join(" ").trim();
      if (!question) throw new Error("Usage: stargraph query \"natural question\" [--json]");
      writeResult(args, runNaturalQuery(dbPath, question, numberFlag(args, "limit") ?? 10));
      break;
    }
    case "build-graph": {
      const { dataDir, dbPath } = resolvePaths(args);
      const { buildGraphProjection } = await import("./graph.js");
      const outDir = stringFlag(args, "out-dir") ?? join(dataDir, "graph");
      writeResult(args, buildGraphProjection(dbPath, outDir));
      break;
    }
    case "serve": {
      const { dataDir, dbPath } = resolvePaths(args);
      const { serveMcp } = await import("./mcp.js");
      serveMcp(dbPath, dataDir);
      break;
    }
    default:
      throw new Error(`Unknown command "${args.command}". Run stargraph help.`);
  }
}

function resolvePaths(args: ParsedArgs): { dataDir: string; dbPath: string } {
  const dataDir = stringFlag(args, "data-dir") ?? defaultDataDir();
  const dbPath = stringFlag(args, "db") ?? defaultDbPath(dataDir);
  mkdirSync(dirname(dbPath), { recursive: true });
  return { dataDir, dbPath };
}

function parseArgs(argv: string[]): ParsedArgs {
  const [command = "", ...rest] = argv;
  const flags = new Map<string, string | boolean>();
  const positionals: string[] = [];
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (arg.startsWith("--")) {
      const [rawKey, inlineValue] = arg.slice(2).split("=", 2);
      const key = rawKey ?? "";
      const next = rest[i + 1];
      if (inlineValue !== undefined) {
        flags.set(key, inlineValue);
      } else if (next && !next.startsWith("--")) {
        flags.set(key, next);
        i += 1;
      } else {
        flags.set(key, true);
      }
    } else {
      positionals.push(arg);
    }
  }
  return { command, positionals, flags };
}

function stringFlag(args: ParsedArgs, name: string): string | undefined {
  const value = args.flags.get(name);
  return typeof value === "string" ? value : undefined;
}

function numberFlag(args: ParsedArgs, name: string): number | undefined {
  const value = stringFlag(args, name);
  if (value === undefined) return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) throw new Error(`--${name} must be a number`);
  return parsed;
}

function writeResult(args: ParsedArgs, result: unknown): void {
  if (args.flags.has("json")) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(`${renderHuman(result)}\n`);
  }
}

function renderHuman(result: unknown): string {
  if (Array.isArray(result)) {
    return result
      .map((item, index) => {
        const value = item as { score?: number; data?: { full_name?: string; cluster?: string; description?: string } };
        const title = value.data?.full_name ?? value.data?.cluster ?? `result ${index + 1}`;
        const description = value.data?.description ? ` - ${value.data.description}` : "";
        return `${index + 1}. ${title} (${value.score ?? "n/a"})${description}`;
      })
      .join("\n");
  }
  return JSON.stringify(result, null, 2);
}

function helpText(): string {
  return `Stargraph V1

Usage:
  stargraph sync [--limit N] [--deep-limit N] [--user USER] [--lists-file lists.json] [--json]
  stargraph search "use case" [--limit N] [--json]
  stargraph similar owner/repo [--limit N] [--json]
  stargraph explain owner/repo [--json]
  stargraph clusters [--json]
  stargraph query "natural question" [--limit N] [--json]
  stargraph build-graph [--out-dir DIR] [--json]
  stargraph serve

Global flags:
  --data-dir DIR   Defaults to STARGRAPH_DATA_DIR or ~/.stargraph
  --db PATH        Defaults to STARGRAPH_DB or <data-dir>/stargraph.sqlite
`;
}

main(process.argv.slice(2)).catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
