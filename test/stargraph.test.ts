import { mkdtempSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";
import { StargraphStore } from "../src/storage.js";
import { extractClaimsForRepo } from "../src/analyze.js";
import { runSearch, runSimilar, runExplain, runClusters } from "../src/query.js";
import { buildGraphProjection } from "../src/graph.js";
import type { DocRecord, ManifestRecord, RepoMetrics, RepoRecord } from "../src/types.js";
import { nowIso, sha256 } from "../src/util.js";
import { extractDependencies } from "../src/github.js";

test("SQLite ledger preserves GitHub identity across repo rename", () => {
  const dbPath = tempDb();
  const store = new StargraphStore(dbPath);
  const original = repoFixture({ githubId: 1, fullName: "old/name", name: "name" });
  const renamed = repoFixture({ githubId: 1, fullName: "new/name", name: "name" });

  store.upsertRepo(original);
  store.upsertStar({ repoId: original.githubId, starredAt: "2025-01-01T00:00:00Z" });
  store.upsertRepo(renamed);

  assert.equal(store.listRepos().length, 1);
  assert.equal(store.getRepoByFullName("new/name")?.githubId, 1);
  assert.equal(store.getRepoByFullName("old/name"), null);
  store.close();
});

test("search, similar, explain, and clusters return scored evidence envelopes", () => {
  const dbPath = seedAnalyticsDb();

  const search = runSearch(dbPath, "local-first agent memory mcp", 5);
  assert.ok(search.length >= 2);
  assert.ok(search.some((result) => field(result.data, "full_name") === "modelcontextprotocol/servers"));
  assert.equal(typeof search[0]?.score_breakdown.relevance, "number");
  assert.ok(search[0]?.evidence.length);
  assert.match(String(search[0]?.evidence[0]?.evidence_hash), /^[0-9a-f]{64}$/);
  assert.equal(typeof search[0]?.evidence[0]?.source_url, "string");
  assert.ok(search[0]?.source_urls.length);
  assert.equal(typeof search[0]?.last_analyzed_at, "string");

  const similar = runSimilar(dbPath, "modelcontextprotocol/servers", 5);
  assert.ok(similar.length >= 1);
  assert.equal(typeof similar[0]?.score_breakdown.functional, "number");
  assert.equal(typeof similar[0]?.score_breakdown.architecture, "number");
  assert.equal(typeof similar[0]?.score_breakdown.dependencies, "number");

  const explain = runExplain(dbPath, "modelcontextprotocol/servers");
  assert.equal(field(explain.data, "full_name"), "modelcontextprotocol/servers");
  assert.ok(Array.isArray(explain.evidence));
  assert.equal(typeof explain.score_breakdown.maintenance, "number");

  const clusters = runClusters(dbPath);
  assert.ok(clusters.some((cluster) => field(cluster.data, "cluster")));
});

test("dependency extraction covers common manifests", () => {
  assert.deepEqual(extractDependencies("package.json", JSON.stringify({ dependencies: { "@modelcontextprotocol/sdk": "^1.0.0" } })), [
    "@modelcontextprotocol/sdk"
  ]);
  assert.ok(extractDependencies("requirements.txt", "fastapi==0.1\nplaywright>=1").includes("playwright"));
  assert.ok(extractDependencies("Cargo.toml", "[dependencies]\nkuzu = \"0.1\"").includes("kuzu"));
  assert.ok(extractDependencies("go.mod", "module x\nrequire github.com/foo/bar v1.2.3").includes("github.com/foo/bar"));
});

test("graph projection writes Kuzu-compatible files", () => {
  const dbPath = seedAnalyticsDb();
  const outDir = mkdtempSync(join(tmpdir(), "stargraph-graph-"));
  const result = buildGraphProjection(dbPath, outDir);
  assert.equal(result.status, "ok");
  assert.ok(existsSync(join(outDir, "schema.cypher")));
  assert.ok(existsSync(join(outDir, "repos.csv")));
  assert.ok(existsSync(join(outDir, "similar.csv")));
});

test("MCP server exposes search parity", async () => {
  const dbPath = seedAnalyticsDb();
  const child = spawn(process.execPath, ["dist/src/cli.js", "serve", "--db", dbPath], {
    cwd: process.cwd(),
    stdio: ["pipe", "pipe", "pipe"]
  });

  const lines: string[] = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    lines.push(...chunk.split(/\r?\n/).filter(Boolean));
  });

  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n");
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }) + "\n");
  child.stdin.write(
    JSON.stringify({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "search_repos", arguments: { query: "local-first mcp agent memory", limit: 2 } }
    }) + "\n"
  );

  await new Promise((resolve) => setTimeout(resolve, 350));
  child.kill();

  const toolList = lines.map((line) => JSON.parse(line)).find((message) => message.id === 2);
  assert.ok(toolList.result.tools.some((tool: { name: string }) => tool.name === "search_repos"));
  const call = lines.map((line) => JSON.parse(line)).find((message) => message.id === 3);
  assert.match(call.result.content[0].text, /modelcontextprotocol\/servers/);
});

function seedAnalyticsDb(): string {
  const dbPath = tempDb();
  const store = new StargraphStore(dbPath);

  const repos = [
    {
      repo: repoFixture({
        githubId: 10,
        fullName: "modelcontextprotocol/servers",
        description: "Reference MCP servers for agent tools, local memory, and integrations.",
        starsCount: 20000,
        pushedAt: "2026-04-01T00:00:00Z",
        licenseKey: "mit"
      }),
      topics: ["mcp", "agents", "tools", "typescript"],
      docs: [
        docFixture(
          10,
          "README.md",
          "Model Context Protocol servers for agent tool calling. Includes local-first memory, filesystem, sqlite, and browser automation examples."
        )
      ],
      manifests: [
        manifestFixture(
          10,
          "package.json",
          JSON.stringify({ dependencies: { "@modelcontextprotocol/sdk": "^1.0.0", sqlite: "^5.0.0", playwright: "^1.0.0" } })
        )
      ],
      languages: { TypeScript: 1000 } as Record<string, number>,
      metrics: metricsFixture(10, { issueTurnover90d: 0.9, lastReleaseAt: "2026-03-10T00:00:00Z" })
    },
    {
      repo: repoFixture({
        githubId: 11,
        fullName: "local-agent/memorygraph",
        description: "Local-first agent memory graph with Kuzu and SQLite.",
        starsCount: 1200,
        pushedAt: "2026-03-15T00:00:00Z",
        licenseKey: "apache-2.0"
      }),
      topics: ["agents", "memory", "knowledge-graph", "kuzu"],
      docs: [
        docFixture(
          11,
          "README.md",
          "A self-hosted local first memory graph for AI agents. Supports MCP tools, Kuzu, SQLite, and OpenAI-compatible local models through Ollama."
        )
      ],
      manifests: [
        manifestFixture(11, "package.json", JSON.stringify({ dependencies: { kuzu: "^0.8.0", sqlite: "^5.0.0", ollama: "^0.1.0" } }))
      ],
      languages: { TypeScript: 700 } as Record<string, number>,
      metrics: metricsFixture(11, { issueTurnover90d: 0.7, lastReleaseAt: "2026-02-01T00:00:00Z" })
    },
    {
      repo: repoFixture({
        githubId: 12,
        fullName: "browser-use/browser-use",
        description: "Browser automation for AI agents.",
        starsCount: 30000,
        pushedAt: "2026-04-20T00:00:00Z",
        licenseKey: "mit"
      }),
      topics: ["browser", "agents", "automation", "python"],
      docs: [docFixture(12, "README.md", "Browser automation for agents with Playwright and tool calling.")],
      manifests: [manifestFixture(12, "requirements.txt", "playwright>=1\nfastapi>=0.1")],
      languages: { Python: 900 } as Record<string, number>,
      metrics: metricsFixture(12, { issueTurnover90d: 0.6, lastReleaseAt: "2026-04-01T00:00:00Z" })
    },
    {
      repo: repoFixture({
        githubId: 13,
        fullName: "stale/cloud-only",
        description: "Hosted cloud dashboard for prompts.",
        starsCount: 100,
        pushedAt: "2022-01-01T00:00:00Z",
        archived: true,
        licenseKey: ""
      }),
      topics: ["prompts"],
      docs: [docFixture(13, "README.md", "Requires a cloud account. SaaS only prompt dashboard.")],
      manifests: [],
      languages: { JavaScript: 100 } as Record<string, number>,
      metrics: metricsFixture(13, { issueTurnover90d: 0, staleOpenPrs: 20 })
    }
  ];

  for (const item of repos) {
    store.upsertRepo(item.repo);
    store.upsertStar({ repoId: item.repo.githubId, starredAt: "2026-01-01T00:00:00Z" });
    store.replaceTopics(item.repo.githubId, item.topics);
    store.replaceDocs(item.repo.githubId, item.docs);
    store.replaceManifests(item.repo.githubId, item.manifests);
    store.replaceLanguages(item.repo.githubId, item.languages);
    store.upsertMetrics(item.metrics);
    store.replaceClaims(item.repo.githubId, extractClaimsForRepo(item.repo, item.docs, item.manifests));
  }

  const listId = store.upsertList("agent memory", "Useful local-first agent memory projects");
  store.addRepoToList(listId, 10);
  store.addRepoToList(listId, 11);
  store.close();
  return dbPath;
}

function tempDb(): string {
  return join(mkdtempSync(join(tmpdir(), "stargraph-")), "stargraph.sqlite");
}

function repoFixture(overrides: Partial<RepoRecord>): RepoRecord {
  const fullName = overrides.fullName ?? "owner/repo";
  const [owner, name] = fullName.split("/");
  return {
    githubId: overrides.githubId ?? 1,
    nodeId: overrides.nodeId ?? `R_${overrides.githubId ?? 1}`,
    fullName,
    ownerLogin: overrides.ownerLogin ?? owner ?? "owner",
    name: overrides.name ?? name ?? "repo",
    htmlUrl: overrides.htmlUrl ?? `https://github.com/${fullName}`,
    description: overrides.description ?? "",
    homepage: overrides.homepage ?? "",
    archived: overrides.archived ?? false,
    disabled: overrides.disabled ?? false,
    fork: overrides.fork ?? false,
    private: overrides.private ?? false,
    defaultBranch: overrides.defaultBranch ?? "main",
    starsCount: overrides.starsCount ?? 0,
    forksCount: overrides.forksCount ?? 0,
    openIssuesCount: overrides.openIssuesCount ?? 0,
    watchersCount: overrides.watchersCount ?? 0,
    licenseKey: overrides.licenseKey ?? "mit",
    licenseName: overrides.licenseName ?? "MIT",
    createdAt: overrides.createdAt ?? "2024-01-01T00:00:00Z",
    updatedAt: overrides.updatedAt ?? "2026-01-01T00:00:00Z",
    pushedAt: overrides.pushedAt ?? "2026-01-01T00:00:00Z",
    fetchedAt: overrides.fetchedAt ?? nowIso()
  };
}

function docFixture(repoId: number, path: string, content: string): DocRecord {
  return { repoId, path, content, contentHash: sha256(content), fetchedAt: nowIso() };
}

function manifestFixture(repoId: number, path: string, content: string): ManifestRecord {
  return { repoId, path, content, ecosystem: path, dependencies: extractDependencies(path, content), fetchedAt: nowIso() };
}

function metricsFixture(repoId: number, overrides: Partial<RepoMetrics> = {}): RepoMetrics {
  return {
    repoId,
    recentOpenIssues: overrides.recentOpenIssues ?? 4,
    recentClosedIssues: overrides.recentClosedIssues ?? 8,
    issueTurnover90d: overrides.issueTurnover90d ?? 0.8,
    medianFirstResponseHours: overrides.medianFirstResponseHours ?? 48,
    medianCloseHours: overrides.medianCloseHours ?? 120,
    openIssueAgeP50Days: overrides.openIssueAgeP50Days ?? 14,
    openIssueAgeP90Days: overrides.openIssueAgeP90Days ?? 60,
    staleOpenPrs: overrides.staleOpenPrs ?? 1,
    medianStalePrAgeDays: overrides.medianStalePrAgeDays ?? 100,
    recentMaintainerComments: overrides.recentMaintainerComments ?? 10,
    lastReleaseAt: overrides.lastReleaseAt ?? "",
    releaseCount: overrides.releaseCount ?? 5,
    fetchedAt: overrides.fetchedAt ?? nowIso()
  };
}

function field(value: unknown, key: string): unknown {
  if (!value || typeof value !== "object") return undefined;
  return (value as Record<string, unknown>)[key];
}
