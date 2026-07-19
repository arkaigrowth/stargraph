import type { AnalyzedRepo, Evidence, ResultEnvelope, ScoreBreakdown } from "./types.js";
import { evidenceFromClaims, similarityByLens, compositeSimilarity } from "./analyze.js";
import { clamp, jaccard, nowIso, tokenize, unique } from "./util.js";

export interface SearchResultData {
  full_name: string;
  description: string;
  topics: string[];
  languages: Record<string, number>;
  claims: Array<{ kind: string; value: string; confidence: number }>;
  dependencies: string[];
  lists: string[];
  maintenance: unknown;
}

export function searchRepos(repos: AnalyzedRepo[], query: string, limit = 10): ResultEnvelope[] {
  const queryTokens = expandQueryTokens(query);
  return repos
    .map((repo) => {
      const relevance = scoreRelevance(repo, query, queryTokens);
      const personal = scorePersonal(repo, queryTokens);
      const penalty = riskPenalty(repo);
      const score = clamp(
        0.45 * relevance +
          0.2 * repo.maintenanceScore +
          0.15 * repo.portabilityScore +
          0.1 * repo.robustnessScore +
          0.1 * personal -
          penalty
      );
      const scoreBreakdown: ScoreBreakdown = {
        relevance,
        maintenance: repo.maintenanceScore,
        portability: repo.portabilityScore,
        robustness: repo.robustnessScore,
        personal,
        risk: repo.riskScore,
        penalty
      };
      return envelope(repo, score, scoreBreakdown, searchData(repo), evidenceForQuery(repo, queryTokens));
    })
    .filter((result) => result.score > 0.05)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

export function similarRepos(repos: AnalyzedRepo[], targetFullName: string, limit = 10): ResultEnvelope[] {
  const target = repos.find((repo) => repo.repo.fullName.toLowerCase() === targetFullName.toLowerCase());
  if (!target) throw new Error(`Repository not found in local stargraph: ${targetFullName}`);
  return repos
    .filter((repo) => repo.repo.githubId !== target.repo.githubId)
    .map((repo) => {
      const lenses = similarityByLens(target, repo);
      const score = compositeSimilarity(lenses);
      return envelope(
        repo,
        score,
        lenses,
        {
          full_name: repo.repo.fullName,
          compared_to: target.repo.fullName,
          shared_topics: shared(repo.topics, target.topics),
          shared_dependencies: shared(repo.dependencies, target.dependencies).slice(0, 30),
          shared_claims: shared(
            repo.claims.map((claim) => claim.value),
            target.claims.map((claim) => claim.value)
          ),
          target_lenses: lenses
        },
        evidenceFromClaims(repo.claims, 4)
      );
    })
    .filter((result) => result.score > 0.05)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

export function explainRepo(repo: AnalyzedRepo): ResultEnvelope {
  const score = clamp(0.35 * repo.maintenanceScore + 0.25 * repo.portabilityScore + 0.25 * repo.robustnessScore + 0.15 * (1 - repo.riskScore));
  return envelope(
    repo,
    score,
    {
      maintenance: repo.maintenanceScore,
      portability: repo.portabilityScore,
      robustness: repo.robustnessScore,
      risk: repo.riskScore
    },
    {
      full_name: repo.repo.fullName,
      description: repo.repo.description,
      homepage: repo.repo.homepage,
      html_url: repo.repo.htmlUrl,
      topics: repo.topics,
      languages: repo.languages,
      doc_languages: repo.docLanguages,
      dependencies: repo.dependencies,
      claims: repo.claims.map((claim) => ({
        kind: claim.kind,
        value: claim.value,
        confidence: claim.confidence,
        status: claim.status,
        source_path: claim.sourcePath
      })),
      architecture_signals: repo.architectureSignals,
      portability_signals: repo.portabilitySignals,
      risk_signals: repo.riskSignals,
      maintenance: repo.metrics,
      lists: repo.listNames,
      starred_at: repo.star?.starredAt ?? null
    },
    evidenceFromClaims(repo.claims, 10)
  );
}

export function clusterRepos(repos: AnalyzedRepo[]): ResultEnvelope[] {
  const clusters = new Map<string, AnalyzedRepo[]>();
  for (const repo of repos) {
    const key = clusterKey(repo);
    const existing = clusters.get(key) ?? [];
    existing.push(repo);
    clusters.set(key, existing);
  }

  return [...clusters.entries()]
    .map(([key, members]) => {
      const avgMaintenance = average(members.map((repo) => repo.maintenanceScore));
      const avgPortability = average(members.map((repo) => repo.portabilityScore));
      const score = clamp(0.55 * avgMaintenance + 0.35 * avgPortability + 0.1 * Math.min(1, members.length / 10));
      return {
        score,
        score_breakdown: {
          maintenance: avgMaintenance,
          portability: avgPortability,
          robustness: average(members.map((repo) => repo.robustnessScore)),
          personal: Math.min(1, members.length / 10)
        },
        evidence: members.flatMap((repo) => evidenceFromClaims(repo.claims, 1)).slice(0, 8),
        source_urls: members.map((repo) => repo.repo.htmlUrl),
        last_analyzed_at: nowIso(),
        data: {
          cluster: key,
          repo_count: members.length,
          repos: members
            .sort((a, b) => b.maintenanceScore + b.portabilityScore - (a.maintenanceScore + a.portabilityScore))
            .slice(0, 25)
            .map((repo) => ({
              full_name: repo.repo.fullName,
              description: repo.repo.description,
              topics: repo.topics.slice(0, 8),
              score_hint: Number(((repo.maintenanceScore + repo.portabilityScore + repo.robustnessScore) / 3).toFixed(3))
            })),
          common_topics: topCommon(members.flatMap((repo) => repo.topics), 12),
          common_dependencies: topCommon(members.flatMap((repo) => repo.dependencies), 12)
        }
      } satisfies ResultEnvelope;
    })
    .sort((a, b) => b.score - a.score);
}

export function routeQuery(repos: AnalyzedRepo[], question: string, limit = 10): { route: string; results: ResultEnvelope[] } {
  const slug = question.match(/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+/)?.[0];
  if (slug && /\b(similar|alternative|related|like)\b/i.test(question)) {
    return { route: "similar", results: similarRepos(repos, slug, limit) };
  }
  if (slug && /\b(explain|inspect|analy[sz]e|health|risk)\b/i.test(question)) {
    const repo = repos.find((candidate) => candidate.repo.fullName.toLowerCase() === slug.toLowerCase());
    if (!repo) throw new Error(`Repository not found in local stargraph: ${slug}`);
    return { route: "explain", results: [explainRepo(repo)] };
  }
  if (/\b(cluster|clusters|groups|themes)\b/i.test(question)) {
    return { route: "clusters", results: clusterRepos(repos).slice(0, limit) };
  }
  return { route: "search", results: searchRepos(repos, question, limit) };
}

function scoreRelevance(repo: AnalyzedRepo, query: string, queryTokens: string[]): number {
  const tokenScore = jaccard(queryTokens, repo.featureTokens);
  const phraseBonus = repo.docs.some((doc) => doc.content.toLowerCase().includes(query.toLowerCase())) ? 0.18 : 0;
  const topicBonus = repo.topics.some((topic) => queryTokens.includes(topic)) ? 0.12 : 0;
  const claimBonus = repo.claims.some((claim) => queryTokens.includes(claim.value.replace(/_/g, "-")) || queryTokens.includes(claim.value)) ? 0.18 : 0;
  const dependencyBonus = repo.dependencies.some((dependency) => queryTokens.includes(dependency)) ? 0.16 : 0;
  return clamp(tokenScore * 2.8 + phraseBonus + topicBonus + claimBonus + dependencyBonus);
}

function scorePersonal(repo: AnalyzedRepo, queryTokens: string[]): number {
  const listScore = repo.listNames.length ? jaccard(queryTokens, tokenize(repo.listNames.join(" "))) : 0;
  const recency = repo.star?.starredAt ? clamp(1 - daysSince(repo.star.starredAt) / 730) : 0.15;
  return clamp(0.65 * listScore + 0.35 * recency);
}

function riskPenalty(repo: AnalyzedRepo): number {
  let penalty = repo.riskScore * 0.18;
  if (repo.repo.archived) penalty += 0.25;
  if (repo.riskSignals.includes("cloud_required")) penalty += 0.08;
  return clamp(penalty, 0, 0.45);
}

function evidenceForQuery(repo: AnalyzedRepo, queryTokens: string[]): Evidence[] {
  const matching = repo.claims.filter((claim) => {
    const text = `${claim.kind} ${claim.value} ${claim.evidenceText}`.toLowerCase();
    return queryTokens.some((token) => text.includes(token));
  });
  return evidenceFromClaims(matching.length ? matching : repo.claims, 5);
}

function searchData(repo: AnalyzedRepo): SearchResultData {
  return {
    full_name: repo.repo.fullName,
    description: repo.repo.description,
    topics: repo.topics,
    languages: repo.languages,
    claims: repo.claims.slice(0, 12).map((claim) => ({
      kind: claim.kind,
      value: claim.value,
      confidence: claim.confidence
    })),
    dependencies: repo.dependencies.slice(0, 40),
    lists: repo.listNames,
    maintenance: repo.metrics
  };
}

function envelope(repo: AnalyzedRepo, score: number, scoreBreakdown: ScoreBreakdown, data: unknown, evidence: Evidence[]): ResultEnvelope {
  return {
    score: Number(score.toFixed(4)),
    score_breakdown: Object.fromEntries(
      Object.entries(scoreBreakdown).map(([key, value]) => [key, value == null ? value : Number(value.toFixed(4))])
    ),
    evidence,
    source_urls: unique([repo.repo.htmlUrl, ...evidence.map((item) => item.source_url).filter(Boolean)]),
    last_analyzed_at: nowIso(),
    data
  };
}

function expandQueryTokens(query: string): string[] {
  const expansions = new Map<string, string[]>([
    ["mcp", ["model", "context", "protocol", "tool", "agent"]],
    ["agent", ["tool", "calling", "planning", "memory", "autonomous"]],
    ["agents", ["agent", "tool", "calling", "planning", "memory"]],
    ["local", ["offline", "self-hosted", "local-first"]],
    ["memory", ["scratchpad", "knowledge", "graph", "rag"]],
    ["graph", ["kuzu", "neo4j", "cypher", "relationship"]],
    ["browser", ["playwright", "puppeteer", "automation"]],
    ["evals", ["evaluation", "benchmark", "judge", "observability"]],
    ["robust", ["maintained", "tests", "ci", "releases"]]
  ]);
  const tokens = tokenize(query);
  return unique(tokens.flatMap((token) => [token, ...(expansions.get(token) ?? [])]));
}

function clusterKey(repo: AnalyzedRepo): string {
  const claim = repo.claims.find((item) => item.kind === "capability")?.value;
  if (claim) return claim;
  const topic = repo.topics[0];
  if (topic) return topic;
  const language = Object.entries(repo.languages).sort((a, b) => b[1] - a[1])[0]?.[0];
  return language ? `${language.toLowerCase()} projects` : "uncategorized";
}

function topCommon(values: string[], limit: number): string[] {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([value]) => value);
}

function shared(a: string[], b: string[]): string[] {
  const bSet = new Set(b);
  return unique(a.filter((value) => bSet.has(value)));
}

function average(values: number[]): number {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0;
}

function daysSince(value: string): number {
  const ms = Date.now() - Date.parse(value);
  if (!Number.isFinite(ms)) return 365;
  return Math.max(0, ms / (1000 * 60 * 60 * 24));
}
