import { readFileSync } from "node:fs";
import { join } from "node:path";
import { GitHubClient } from "./github.js";
import { extractClaimsForRepo } from "./analyze.js";
import { StargraphStore } from "./storage.js";
import type { DocRecord, ManifestRecord, RepoRecord, SyncOptions } from "./types.js";
import { appendJsonl, nowIso, safeJsonParse, sha256 } from "./util.js";

interface LocalListImport {
  lists?: Array<{ name?: string; description?: string; repos?: string[] }>;
}

export async function syncStargraph(options: SyncOptions): Promise<Record<string, unknown>> {
  if (!options.token && !options.username) {
    throw new Error("Set GITHUB_TOKEN/GH_TOKEN for authenticated stars, or pass --user for public stars.");
  }

  const store = new StargraphStore(options.dbPath);
  const runId = store.createSyncRun(options.username ? `github:user:${options.username}` : "github:authenticated");
  const client = new GitHubClient({ token: options.token });
  let repoCount = 0;
  const errors: string[] = [];

  try {
    const stars = await client.listStars(options.username, options.limit);
    for (const star of stars) {
      const repo = star.repo;
      repoCount += 1;
      store.upsertRepo(repo);
      store.upsertStar({ repoId: repo.githubId, starredAt: star.starredAt || repo.fetchedAt });
      store.insertRawSnapshot(runId, "star", repo.htmlUrl, repo.fullName, star.raw);
      appendJsonl(join(options.dataDir, "raw", "stars.ndjson"), {
        run_id: runId,
        fetched_at: nowIso(),
        starred_at: star.starredAt,
        repo: star.raw
      });

      if (repoCount <= options.deepLimit) {
        await syncRepoDetails(store, client, repo, runId, errors);
      }
    }

    if (options.listsFile) importLocalLists(store, options.listsFile);
    store.finishSyncRun(runId, "ok", repoCount, errors.join("\n"));
    return {
      status: "ok",
      repo_count: repoCount,
      deep_analyzed: Math.min(repoCount, options.deepLimit),
      errors
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    store.finishSyncRun(runId, "error", repoCount, message);
    throw error;
  } finally {
    store.close();
  }
}

async function syncRepoDetails(
  store: StargraphStore,
  client: GitHubClient,
  repo: RepoRecord,
  runId: number,
  errors: string[]
): Promise<void> {
  try {
    const [topics, languages, readme, docsAndManifests, metrics] = await Promise.all([
      client.getTopics(repo.fullName).catch((error) => {
        errors.push(`${repo.fullName} topics: ${errorMessage(error)}`);
        return [];
      }),
      client.getLanguages(repo.fullName).catch((error) => {
        errors.push(`${repo.fullName} languages: ${errorMessage(error)}`);
        return {};
      }),
      client.getReadme(repo.fullName).catch((error) => {
        errors.push(`${repo.fullName} readme: ${errorMessage(error)}`);
        return null;
      }),
      client.getSelectedDocsAndManifests(repo.fullName).catch((error) => {
        errors.push(`${repo.fullName} docs/manifests: ${errorMessage(error)}`);
        return { docs: [], manifests: [] };
      }),
      client.getMetrics(repo.fullName, repo.githubId).catch((error) => {
        errors.push(`${repo.fullName} metrics: ${errorMessage(error)}`);
        return null;
      })
    ]);

    const docs: DocRecord[] = [...(readme ? [readme] : []), ...docsAndManifests.docs].map((doc) => ({
      ...doc,
      repoId: repo.githubId
    }));
    const manifests: ManifestRecord[] = docsAndManifests.manifests.map((manifest) => ({
      ...manifest,
      repoId: repo.githubId
    }));

    store.replaceTopics(repo.githubId, topics);
    store.replaceLanguages(repo.githubId, languages);
    store.replaceDocs(repo.githubId, docs);
    store.replaceManifests(repo.githubId, manifests);
    if (metrics) store.upsertMetrics(metrics);
    const claims = extractClaimsForRepo(repo, docs, manifests);
    store.replaceClaims(repo.githubId, claims);
    store.insertRawSnapshot(
      runId,
      "analysis-input",
      repo.htmlUrl,
      repo.fullName,
      {
        topics,
        languages,
        docs: docs.map((doc) => ({ path: doc.path, hash: doc.contentHash })),
        manifests: manifests.map((manifest) => ({
          path: manifest.path,
          ecosystem: manifest.ecosystem,
          hash: sha256(manifest.content),
          dependencies: manifest.dependencies
        })),
        metrics
      }
    );
  } catch (error) {
    errors.push(`${repo.fullName}: ${errorMessage(error)}`);
  }
}

function importLocalLists(store: StargraphStore, listsFile: string): void {
  const parsed = safeJsonParse<LocalListImport>(readFileSync(listsFile, "utf8"), {});
  for (const list of parsed.lists ?? []) {
    const name = list.name?.trim();
    if (!name) continue;
    const listId = store.upsertList(name, list.description ?? "", "local-json");
    store.clearListRepos(listId);
    for (const fullName of list.repos ?? []) {
      const repo = store.getRepoByFullName(fullName);
      if (repo) store.addRepoToList(listId, repo.githubId);
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

