import { analyzeAll } from "./analyze.js";
import { StargraphStore } from "./storage.js";
import { clusterRepos, explainRepo, routeQuery, searchRepos, similarRepos } from "./scoring.js";
import type { ResultEnvelope } from "./types.js";

export function runSearch(dbPath: string, query: string, limit: number): ResultEnvelope[] {
  return withRepos(dbPath, (repos) => searchRepos(repos, query, limit));
}

export function runSimilar(dbPath: string, fullName: string, limit: number): ResultEnvelope[] {
  return withRepos(dbPath, (repos) => similarRepos(repos, fullName, limit));
}

export function runExplain(dbPath: string, fullName: string): ResultEnvelope {
  return withRepos(dbPath, (repos) => {
    const repo = repos.find((candidate) => candidate.repo.fullName.toLowerCase() === fullName.toLowerCase());
    if (!repo) throw new Error(`Repository not found in local stargraph: ${fullName}`);
    return explainRepo(repo);
  });
}

export function runClusters(dbPath: string): ResultEnvelope[] {
  return withRepos(dbPath, (repos) => clusterRepos(repos));
}

export function runNaturalQuery(dbPath: string, question: string, limit: number): Record<string, unknown> {
  return withRepos(dbPath, (repos) => routeQuery(repos, question, limit));
}

function withRepos<T>(dbPath: string, fn: (repos: ReturnType<typeof analyzeAll>) => T): T {
  const store = new StargraphStore(dbPath);
  try {
    return fn(analyzeAll(store));
  } finally {
    store.close();
  }
}

