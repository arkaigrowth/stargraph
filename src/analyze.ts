import type {
  AnalyzedRepo,
  ClaimRecord,
  DocRecord,
  Evidence,
  ManifestRecord,
  RepoMetrics,
  RepoRecord
} from "./types.js";
import { StargraphStore } from "./storage.js";
import { clamp, daysBetween, jaccard, nowIso, sha256, tokenize, unique } from "./util.js";

const EXTRACTOR_VERSION = "stargraph-v1";

interface PatternClaim {
  kind: string;
  value: string;
  confidence: number;
  pattern: RegExp;
}

const CLAIM_PATTERNS: PatternClaim[] = [
  { kind: "capability", value: "mcp", confidence: 0.92, pattern: /\b(mcp|model context protocol)\b/i },
  { kind: "capability", value: "agent_framework", confidence: 0.78, pattern: /\b(agent framework|multi-agent|autonomous agent|tool calling|function calling|planner|planning)\b/i },
  { kind: "capability", value: "browser_automation", confidence: 0.86, pattern: /\b(browser automation|playwright|puppeteer|selenium|browser-use|computer use)\b/i },
  { kind: "capability", value: "code_execution", confidence: 0.82, pattern: /\b(code execution|sandbox|execute code|run code|isolated runtime)\b/i },
  { kind: "capability", value: "memory", confidence: 0.82, pattern: /\b(memory|long-term memory|scratchpad|knowledge graph|graph database|graph db|rag)\b/i },
  { kind: "capability", value: "crawler", confidence: 0.82, pattern: /\b(crawler|scraper|web extraction|crawl websites|html to markdown)\b/i },
  { kind: "capability", value: "evals", confidence: 0.8, pattern: /\b(evals?|evaluation harness|llm judge|benchmark)\b/i },
  { kind: "capability", value: "observability", confidence: 0.78, pattern: /\b(observability|tracing|telemetry|monitoring|open telemetry|opentelemetry)\b/i },
  { kind: "portability", value: "local_first", confidence: 0.86, pattern: /\b(local-first|local first|offline|runs locally|fully local)\b/i },
  { kind: "portability", value: "self_hosted", confidence: 0.82, pattern: /\b(self-hosted|self hosted|selfhosted|deploy yourself)\b/i },
  { kind: "portability", value: "docker", confidence: 0.72, pattern: /\b(docker|docker-compose|container image)\b/i },
  { kind: "provider", value: "openai_compatible", confidence: 0.84, pattern: /\b(openai-compatible|openai compatible|openai api compatible|base_url|base url)\b/i },
  { kind: "provider", value: "local_models", confidence: 0.84, pattern: /\b(ollama|llama\.cpp|vllm|lm studio|local model)\b/i },
  { kind: "risk", value: "cloud_required", confidence: 0.72, pattern: /\b(requires? .*cloud|cloud account required|hosted only|saas only)\b/i },
  { kind: "interface", value: "cli", confidence: 0.74, pattern: /\b(cli|command line|terminal)\b/i },
  { kind: "interface", value: "desktop", confidence: 0.7, pattern: /\b(desktop app|electron|tauri|macos app)\b/i },
  { kind: "interface", value: "api", confidence: 0.68, pattern: /\b(rest api|graphql api|sdk|http api)\b/i }
];

const FRAMEWORK_DEPENDENCIES = new Map<string, string[]>([
  ["react", ["react", "next"]],
  ["nextjs", ["next"]],
  ["vue", ["vue", "nuxt"]],
  ["svelte", ["svelte", "sveltekit"]],
  ["fastapi", ["fastapi"]],
  ["django", ["django"]],
  ["flask", ["flask"]],
  ["express", ["express"]],
  ["hono", ["hono"]],
  ["playwright", ["playwright"]],
  ["langchain", ["langchain", "@langchain/core"]],
  ["llamaindex", ["llama-index", "llamaindex"]],
  ["mcp_sdk", ["@modelcontextprotocol/sdk", "mcp"]]
]);

const STORAGE_DEPENDENCIES = new Map<string, string[]>([
  ["sqlite", ["sqlite", "better-sqlite3", "sqlite3"]],
  ["postgres", ["pg", "postgres", "psycopg", "sqlalchemy"]],
  ["duckdb", ["duckdb"]],
  ["kuzu", ["kuzu"]],
  ["lancedb", ["lancedb"]],
  ["chroma", ["chromadb", "chroma"]],
  ["qdrant", ["qdrant-client", "@qdrant/js-client-rest"]],
  ["pgvector", ["pgvector"]]
]);

export function analyzeAll(store: StargraphStore): AnalyzedRepo[] {
  return store.listRepos().map((repo) => analyzeRepo(store, repo));
}

export function analyzeRepo(store: StargraphStore, repo: RepoRecord): AnalyzedRepo {
  const star = store.getStar(repo.githubId);
  const topics = store.getTopics(repo.githubId);
  const languages = store.getLanguages(repo.githubId);
  const docs = store.getDocs(repo.githubId);
  const manifests = store.getManifests(repo.githubId);
  const claims = store.getClaims(repo.githubId);
  const metrics = store.getMetrics(repo.githubId);
  const listNames = store.getListNames(repo.githubId);
  const dependencies = unique(manifests.flatMap((manifest) => manifest.dependencies.map((dep) => dep.toLowerCase())));
  const docLanguages = detectHumanLanguages(docs);
  const architectureSignals = inferArchitectureSignals(repo, dependencies, manifests);
  const portabilitySignals = inferPortabilitySignals(claims, manifests, dependencies);
  const riskSignals = inferRiskSignals(repo, claims, metrics);
  const featureTokens = buildFeatureTokens(repo, topics, docs, manifests, claims, dependencies, listNames);
  const maintenanceScore = scoreMaintenance(repo, metrics);
  const portabilityScore = scorePortability(repo, claims, manifests, dependencies);
  const robustnessScore = scoreRobustness(repo, metrics, manifests, docs);
  const riskScore = scoreRisk(repo, claims, metrics);

  const analyzed: AnalyzedRepo = {
    repo,
    star,
    topics,
    languages,
    docs,
    manifests,
    dependencies,
    claims,
    metrics,
    listNames,
    docLanguages,
    featureTokens,
    architectureSignals,
    portabilitySignals,
    riskSignals,
    maintenanceScore,
    portabilityScore,
    robustnessScore,
    riskScore
  };

  store.saveAnalysis(repo.githubId, summarizeRepo(analyzed), {
    maintenanceScore,
    portabilityScore,
    robustnessScore,
    riskScore
  });

  return analyzed;
}

export function extractClaimsForRepo(repo: RepoRecord, docs: DocRecord[], manifests: ManifestRecord[]): ClaimRecord[] {
  const claims: ClaimRecord[] = [];
  const sources = [
    {
      path: "github:metadata",
      sourceUrl: repo.htmlUrl,
      content: [repo.fullName, repo.description, repo.homepage].filter(Boolean).join("\n")
    },
    ...docs.map((doc) => ({ path: doc.path, sourceUrl: `${repo.htmlUrl}/blob/${repo.defaultBranch}/${doc.path}`, content: doc.content })),
    ...manifests.map((manifest) => ({
      path: manifest.path,
      sourceUrl: `${repo.htmlUrl}/blob/${repo.defaultBranch}/${manifest.path}`,
      content: manifest.content
    }))
  ];

  for (const source of sources) {
    for (const claimPattern of CLAIM_PATTERNS) {
      const match = source.content.match(claimPattern.pattern);
      if (!match) continue;
      const evidenceText = snippetAround(source.content, match.index ?? 0, 240);
      claims.push({
        repoId: repo.githubId,
        kind: claimPattern.kind,
        value: claimPattern.value,
        confidence: claimPattern.confidence,
        sourcePath: source.path,
        sourceUrl: source.sourceUrl,
        evidenceText,
        evidenceHash: sha256(`${claimPattern.kind}:${claimPattern.value}:${evidenceText}`),
        extractorVersion: EXTRACTOR_VERSION,
        status: "proposed",
        createdAt: nowIso()
      });
    }
  }

  for (const dependency of unique(manifests.flatMap((manifest) => manifest.dependencies))) {
    const normalized = dependency.toLowerCase();
    for (const [framework, deps] of [...FRAMEWORK_DEPENDENCIES, ...STORAGE_DEPENDENCIES]) {
      if (!deps.includes(normalized)) continue;
      claims.push({
        repoId: repo.githubId,
        kind: "dependency_signal",
        value: framework,
        confidence: 0.95,
        sourcePath: "manifest",
        sourceUrl: repo.htmlUrl,
        evidenceText: normalized,
        evidenceHash: sha256(`dependency_signal:${framework}:${normalized}`),
        extractorVersion: EXTRACTOR_VERSION,
        status: "proposed",
        createdAt: nowIso()
      });
    }
  }

  return dedupeClaims(claims);
}

export function summarizeRepo(analyzed: AnalyzedRepo): Record<string, unknown> {
  return {
    full_name: analyzed.repo.fullName,
    description: analyzed.repo.description,
    topics: analyzed.topics,
    languages: analyzed.languages,
    dependencies: analyzed.dependencies.slice(0, 60),
    claims: analyzed.claims.map((claim) => ({
      kind: claim.kind,
      value: claim.value,
      confidence: claim.confidence,
      source_path: claim.sourcePath
    })),
    doc_languages: analyzed.docLanguages,
    architecture_signals: analyzed.architectureSignals,
    portability_signals: analyzed.portabilitySignals,
    risk_signals: analyzed.riskSignals
  };
}

export function evidenceFromClaims(claims: ClaimRecord[], limit = 5): Evidence[] {
  return claims.slice(0, limit).map((claim) => ({
    source_path: claim.sourcePath,
    source_url: claim.sourceUrl,
    evidence_text: claim.evidenceText,
    evidence_hash: claim.evidenceHash,
    confidence: claim.confidence
  }));
}

export function lensTokens(repo: AnalyzedRepo, lens: "functional" | "architecture" | "dependencies" | "portability" | "risk" | "docs"): string[] {
  if (lens === "functional") {
    return unique([
      ...repo.topics,
      ...repo.claims.filter((claim) => claim.kind === "capability" || claim.kind === "interface").map((claim) => claim.value),
      ...tokenize(`${repo.repo.name} ${repo.repo.description}`)
    ]);
  }
  if (lens === "architecture") {
    return unique([...Object.keys(repo.languages), ...repo.architectureSignals]);
  }
  if (lens === "dependencies") {
    return repo.dependencies;
  }
  if (lens === "portability") {
    return unique([...repo.portabilitySignals, ...repo.claims.filter((claim) => claim.kind === "portability").map((claim) => claim.value)]);
  }
  if (lens === "risk") {
    return repo.riskSignals;
  }
  return Object.entries(repo.docLanguages)
    .filter(([, percent]) => percent > 0.05)
    .map(([language]) => language);
}

export function similarityByLens(a: AnalyzedRepo, b: AnalyzedRepo): Record<string, number> {
  const functional = jaccard(lensTokens(a, "functional"), lensTokens(b, "functional"));
  const architecture = jaccard(lensTokens(a, "architecture"), lensTokens(b, "architecture"));
  const dependencies = jaccard(lensTokens(a, "dependencies"), lensTokens(b, "dependencies"));
  const maintenanceProfile = 1 - Math.abs(a.maintenanceScore - b.maintenanceScore);
  const portability = 1 - Math.abs(a.portabilityScore - b.portabilityScore);
  const risk = 1 - Math.abs(a.riskScore - b.riskScore);
  const docsLanguage = jaccard(lensTokens(a, "docs"), lensTokens(b, "docs"));
  return {
    functional: clamp(functional),
    architecture: clamp(architecture),
    dependencies: clamp(dependencies),
    maintenance_profile: clamp(maintenanceProfile),
    portability: clamp(portability),
    risk: clamp(risk),
    docs_language: clamp(docsLanguage)
  };
}

export function compositeSimilarity(lenses: Record<string, number>): number {
  return clamp(
    0.35 * (lenses.functional ?? 0) +
      0.2 * (lenses.architecture ?? 0) +
      0.15 * (lenses.dependencies ?? 0) +
      0.15 * (lenses.maintenance_profile ?? 0) +
      0.1 * (lenses.portability ?? 0) +
      0.05 * (lenses.docs_language ?? 0)
  );
}

function buildFeatureTokens(
  repo: RepoRecord,
  topics: string[],
  docs: DocRecord[],
  manifests: ManifestRecord[],
  claims: ClaimRecord[],
  dependencies: string[],
  listNames: string[]
): string[] {
  const text = [
    repo.fullName,
    repo.description,
    repo.homepage,
    ...topics,
    ...listNames,
    ...claims.map((claim) => `${claim.kind} ${claim.value}`),
    ...dependencies,
    ...manifests.map((manifest) => `${manifest.path} ${manifest.ecosystem}`),
    ...docs.map((doc) => doc.content.slice(0, 20_000))
  ].join("\n");
  return tokenize(expandVocabulary(text));
}

function inferArchitectureSignals(repo: RepoRecord, dependencies: string[], manifests: ManifestRecord[]): string[] {
  const signals: string[] = [];
  for (const [framework, deps] of FRAMEWORK_DEPENDENCIES) {
    if (deps.some((dep) => dependencies.includes(dep))) signals.push(framework);
  }
  for (const [storage, deps] of STORAGE_DEPENDENCIES) {
    if (deps.some((dep) => dependencies.includes(dep))) signals.push(storage);
  }
  if (manifests.some((manifest) => manifest.path === "Dockerfile")) signals.push("docker");
  if (manifests.some((manifest) => manifest.path === "go.mod" || manifest.path === "Cargo.toml")) signals.push("single_binary_candidate");
  return unique(signals);
}

function inferPortabilitySignals(claims: ClaimRecord[], manifests: ManifestRecord[], dependencies: string[]): string[] {
  const signals = claims.filter((claim) => claim.kind === "portability" || claim.kind === "provider").map((claim) => claim.value);
  if (manifests.some((manifest) => manifest.path.toLowerCase().includes("docker"))) signals.push("docker");
  if (dependencies.some((dep) => ["sqlite", "better-sqlite3", "duckdb", "kuzu", "lancedb"].includes(dep))) signals.push("local_storage");
  if (dependencies.some((dep) => ["ollama", "llama-cpp-python", "vllm"].includes(dep))) signals.push("local_models");
  return unique(signals);
}

function inferRiskSignals(repo: RepoRecord, claims: ClaimRecord[], metrics: RepoMetrics | null): string[] {
  const signals: string[] = [];
  if (repo.archived) signals.push("archived");
  if (repo.disabled) signals.push("disabled");
  if (!repo.licenseKey) signals.push("missing_license");
  if (daysBetween(repo.pushedAt) > 365) signals.push("stale_push");
  if (metrics?.staleOpenPrs && metrics.staleOpenPrs > 10) signals.push("many_stale_prs");
  if ((metrics?.openIssueAgeP90Days ?? 0) > 365) signals.push("old_open_issues");
  if (claims.some((claim) => claim.kind === "risk")) signals.push(...claims.filter((claim) => claim.kind === "risk").map((claim) => claim.value));
  return unique(signals);
}

function scoreMaintenance(repo: RepoRecord, metrics: RepoMetrics | null): number {
  if (repo.archived || repo.disabled) return 0.05;
  const pushDays = daysBetween(repo.pushedAt);
  const activity = pushDays <= 30 ? 1 : pushDays <= 90 ? 0.85 : pushDays <= 180 ? 0.65 : pushDays <= 365 ? 0.45 : 0.2;
  const releaseDays = metrics?.lastReleaseAt ? daysBetween(metrics.lastReleaseAt) : Number.POSITIVE_INFINITY;
  const release = releaseDays <= 90 ? 1 : releaseDays <= 180 ? 0.75 : releaseDays <= 365 ? 0.5 : metrics?.releaseCount ? 0.3 : 0.15;
  const turnover = clamp(metrics?.issueTurnover90d ?? 0.2, 0, 1);
  const response = metrics?.medianFirstResponseHours == null ? 0.45 : clamp(1 - metrics.medianFirstResponseHours / (24 * 30));
  const stalePenalty = clamp((metrics?.staleOpenPrs ?? 0) / 30);
  return clamp(0.42 * activity + 0.18 * release + 0.2 * turnover + 0.15 * response + 0.05 * (1 - stalePenalty));
}

function scorePortability(repo: RepoRecord, claims: ClaimRecord[], manifests: ManifestRecord[], dependencies: string[]): number {
  let score = 0.35;
  if (repo.licenseKey) score += 0.12;
  if (claims.some((claim) => claim.value === "local_first" || claim.value === "self_hosted")) score += 0.22;
  if (manifests.some((manifest) => manifest.path.toLowerCase().includes("docker"))) score += 0.12;
  if (dependencies.some((dep) => ["sqlite", "duckdb", "kuzu", "lancedb", "ollama"].includes(dep))) score += 0.14;
  if (claims.some((claim) => claim.value === "cloud_required")) score -= 0.22;
  if (repo.private) score -= 0.2;
  return clamp(score);
}

function scoreRobustness(repo: RepoRecord, metrics: RepoMetrics | null, manifests: ManifestRecord[], docs: DocRecord[]): number {
  let score = 0.3;
  if (repo.licenseKey) score += 0.08;
  if (metrics?.releaseCount) score += 0.12;
  if ((metrics?.issueTurnover90d ?? 0) >= 0.5) score += 0.12;
  if ((metrics?.medianFirstResponseHours ?? Number.POSITIVE_INFINITY) < 24 * 14) score += 0.12;
  if (manifests.length > 0) score += 0.1;
  if (docs.some((doc) => /!\[[^\]]*]\([^)]*actions\/workflows|github actions|ci\b/i.test(doc.content))) score += 0.1;
  if (docs.some((doc) => /\b(test|tests|coverage|typed|typescript|mypy|pytest|vitest)\b/i.test(doc.content))) score += 0.08;
  if (repo.archived || repo.disabled) score -= 0.4;
  return clamp(score);
}

function scoreRisk(repo: RepoRecord, claims: ClaimRecord[], metrics: RepoMetrics | null): number {
  let risk = 0;
  if (repo.archived) risk += 0.45;
  if (repo.disabled) risk += 0.45;
  if (!repo.licenseKey) risk += 0.12;
  if (daysBetween(repo.pushedAt) > 365) risk += 0.18;
  if ((metrics?.staleOpenPrs ?? 0) > 10) risk += 0.12;
  if ((metrics?.openIssueAgeP90Days ?? 0) > 365) risk += 0.1;
  if (claims.some((claim) => claim.value === "cloud_required")) risk += 0.12;
  return clamp(risk);
}

function detectHumanLanguages(docs: DocRecord[]): Record<string, number> {
  const totals = { english: 0, chinese: 0, japanese: 0, korean: 0, other: 0 };
  let chars = 0;
  for (const doc of docs) {
    const content = doc.content.slice(0, 200_000);
    chars += content.length;
    totals.chinese += countMatches(content, /[\u4e00-\u9fff]/g);
    totals.japanese += countMatches(content, /[\u3040-\u30ff]/g);
    totals.korean += countMatches(content, /[\uac00-\ud7af]/g);
    totals.english += countMatches(content, /[A-Za-z]/g);
  }
  if (chars === 0) return {};
  const claimed = totals.english + totals.chinese + totals.japanese + totals.korean;
  totals.other = Math.max(0, chars - claimed);
  return Object.fromEntries(
    Object.entries(totals)
      .map(([language, count]) => [language, Number((count / Math.max(1, claimed)).toFixed(4))])
      .filter(([, percent]) => Number(percent) > 0.005)
  );
}

function countMatches(content: string, pattern: RegExp): number {
  return [...content.matchAll(pattern)].length;
}

function snippetAround(content: string, index: number, radius: number): string {
  const start = Math.max(0, index - radius / 2);
  return content.slice(start, start + radius).replace(/\s+/g, " ").trim();
}

function dedupeClaims(claims: ClaimRecord[]): ClaimRecord[] {
  const seen = new Set<string>();
  const result: ClaimRecord[] = [];
  for (const claim of claims.sort((a, b) => b.confidence - a.confidence)) {
    const key = `${claim.kind}:${claim.value}:${claim.evidenceHash}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(claim);
  }
  return result;
}

function expandVocabulary(value: string): string {
  const expansions = [
    ["mcp", "model context protocol tools agent"],
    ["rag", "retrieval augmented generation search embeddings"],
    ["local-first", "offline self-hosted local"],
    ["agent", "tool calling planning memory autonomous"],
    ["graph", "kuzu neo4j relationships cypher knowledge graph"],
    ["browser", "playwright puppeteer automation computer use"],
    ["eval", "evaluation benchmark judge observability tracing"]
  ];
  let expanded = value;
  for (const [term, extra] of expansions) {
    if (new RegExp(`\\b${term}\\b`, "i").test(value)) expanded += ` ${extra}`;
  }
  return expanded;
}

