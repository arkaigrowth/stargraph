import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  ClaimRecord,
  DocRecord,
  ManifestRecord,
  RepoMetrics,
  RepoRecord,
  StarRecord
} from "./types.js";
import { nowIso, safeJsonParse } from "./util.js";

type Row = Record<string, unknown>;

export class StargraphStore {
  private db: DatabaseSync;

  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS migrations (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sync_runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        started_at TEXT NOT NULL,
        completed_at TEXT,
        source TEXT NOT NULL,
        status TEXT NOT NULL,
        repo_count INTEGER NOT NULL DEFAULT 0,
        notes TEXT NOT NULL DEFAULT ''
      );

      CREATE TABLE IF NOT EXISTS raw_snapshots (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id INTEGER,
        kind TEXT NOT NULL,
        source_url TEXT NOT NULL,
        entity_key TEXT NOT NULL,
        response_json TEXT NOT NULL,
        fetched_at TEXT NOT NULL,
        etag TEXT,
        FOREIGN KEY(run_id) REFERENCES sync_runs(id)
      );

      CREATE TABLE IF NOT EXISTS repos (
        github_id INTEGER PRIMARY KEY,
        node_id TEXT NOT NULL,
        full_name TEXT NOT NULL UNIQUE,
        owner_login TEXT NOT NULL,
        name TEXT NOT NULL,
        html_url TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        homepage TEXT NOT NULL DEFAULT '',
        archived INTEGER NOT NULL DEFAULT 0,
        disabled INTEGER NOT NULL DEFAULT 0,
        fork INTEGER NOT NULL DEFAULT 0,
        private INTEGER NOT NULL DEFAULT 0,
        default_branch TEXT NOT NULL DEFAULT '',
        stars_count INTEGER NOT NULL DEFAULT 0,
        forks_count INTEGER NOT NULL DEFAULT 0,
        open_issues_count INTEGER NOT NULL DEFAULT 0,
        watchers_count INTEGER NOT NULL DEFAULT 0,
        license_key TEXT NOT NULL DEFAULT '',
        license_name TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT '',
        pushed_at TEXT NOT NULL DEFAULT '',
        fetched_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS stars (
        repo_id INTEGER PRIMARY KEY,
        starred_at TEXT NOT NULL,
        FOREIGN KEY(repo_id) REFERENCES repos(github_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS lists (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL UNIQUE,
        description TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'local',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS list_repos (
        list_id INTEGER NOT NULL,
        repo_id INTEGER NOT NULL,
        PRIMARY KEY(list_id, repo_id),
        FOREIGN KEY(list_id) REFERENCES lists(id) ON DELETE CASCADE,
        FOREIGN KEY(repo_id) REFERENCES repos(github_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS topics (
        repo_id INTEGER NOT NULL,
        topic TEXT NOT NULL,
        PRIMARY KEY(repo_id, topic),
        FOREIGN KEY(repo_id) REFERENCES repos(github_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS languages (
        repo_id INTEGER NOT NULL,
        language TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        PRIMARY KEY(repo_id, language),
        FOREIGN KEY(repo_id) REFERENCES repos(github_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS docs (
        repo_id INTEGER NOT NULL,
        path TEXT NOT NULL,
        content TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        fetched_at TEXT NOT NULL,
        PRIMARY KEY(repo_id, path),
        FOREIGN KEY(repo_id) REFERENCES repos(github_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS manifests (
        repo_id INTEGER NOT NULL,
        path TEXT NOT NULL,
        ecosystem TEXT NOT NULL,
        content TEXT NOT NULL,
        dependencies_json TEXT NOT NULL,
        fetched_at TEXT NOT NULL,
        PRIMARY KEY(repo_id, path),
        FOREIGN KEY(repo_id) REFERENCES repos(github_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS claims (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        repo_id INTEGER NOT NULL,
        kind TEXT NOT NULL,
        value TEXT NOT NULL,
        confidence REAL NOT NULL,
        source_path TEXT NOT NULL,
        source_url TEXT NOT NULL,
        evidence_text TEXT NOT NULL,
        evidence_hash TEXT NOT NULL,
        extractor_version TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(repo_id, kind, value, evidence_hash),
        FOREIGN KEY(repo_id) REFERENCES repos(github_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS repo_metrics (
        repo_id INTEGER PRIMARY KEY,
        recent_open_issues INTEGER NOT NULL,
        recent_closed_issues INTEGER NOT NULL,
        issue_turnover_90d REAL NOT NULL,
        median_first_response_hours REAL,
        median_close_hours REAL,
        open_issue_age_p50_days REAL,
        open_issue_age_p90_days REAL,
        stale_open_prs INTEGER NOT NULL,
        median_stale_pr_age_days REAL,
        recent_maintainer_comments INTEGER NOT NULL,
        last_release_at TEXT NOT NULL,
        release_count INTEGER NOT NULL,
        fetched_at TEXT NOT NULL,
        FOREIGN KEY(repo_id) REFERENCES repos(github_id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS analysis (
        repo_id INTEGER PRIMARY KEY,
        summary_json TEXT NOT NULL,
        score_json TEXT NOT NULL,
        last_analyzed_at TEXT NOT NULL,
        FOREIGN KEY(repo_id) REFERENCES repos(github_id) ON DELETE CASCADE
      );
    `);
  }

  createSyncRun(source: string): number {
    const result = this.db
      .prepare("INSERT INTO sync_runs (started_at, source, status) VALUES (?, ?, ?)")
      .run(nowIso(), source, "running");
    return Number(result.lastInsertRowid);
  }

  finishSyncRun(id: number, status: "ok" | "error", repoCount: number, notes = ""): void {
    this.db
      .prepare("UPDATE sync_runs SET completed_at = ?, status = ?, repo_count = ?, notes = ? WHERE id = ?")
      .run(nowIso(), status, repoCount, notes, id);
  }

  insertRawSnapshot(runId: number, kind: string, sourceUrl: string, entityKey: string, response: unknown, etag = ""): void {
    this.db
      .prepare(
        `INSERT INTO raw_snapshots (run_id, kind, source_url, entity_key, response_json, fetched_at, etag)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(runId, kind, sourceUrl, entityKey, JSON.stringify(response), nowIso(), etag);
  }

  upsertRepo(repo: RepoRecord): void {
    this.db
      .prepare(
        `INSERT INTO repos (
          github_id, node_id, full_name, owner_login, name, html_url, description, homepage,
          archived, disabled, fork, private, default_branch, stars_count, forks_count,
          open_issues_count, watchers_count, license_key, license_name, created_at,
          updated_at, pushed_at, fetched_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(github_id) DO UPDATE SET
          node_id = excluded.node_id,
          full_name = excluded.full_name,
          owner_login = excluded.owner_login,
          name = excluded.name,
          html_url = excluded.html_url,
          description = excluded.description,
          homepage = excluded.homepage,
          archived = excluded.archived,
          disabled = excluded.disabled,
          fork = excluded.fork,
          private = excluded.private,
          default_branch = excluded.default_branch,
          stars_count = excluded.stars_count,
          forks_count = excluded.forks_count,
          open_issues_count = excluded.open_issues_count,
          watchers_count = excluded.watchers_count,
          license_key = excluded.license_key,
          license_name = excluded.license_name,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at,
          pushed_at = excluded.pushed_at,
          fetched_at = excluded.fetched_at`
      )
      .run(
        repo.githubId,
        repo.nodeId,
        repo.fullName,
        repo.ownerLogin,
        repo.name,
        repo.htmlUrl,
        repo.description,
        repo.homepage,
        repo.archived ? 1 : 0,
        repo.disabled ? 1 : 0,
        repo.fork ? 1 : 0,
        repo.private ? 1 : 0,
        repo.defaultBranch,
        repo.starsCount,
        repo.forksCount,
        repo.openIssuesCount,
        repo.watchersCount,
        repo.licenseKey,
        repo.licenseName,
        repo.createdAt,
        repo.updatedAt,
        repo.pushedAt,
        repo.fetchedAt
      );
  }

  upsertStar(star: StarRecord): void {
    this.db
      .prepare(
        `INSERT INTO stars (repo_id, starred_at) VALUES (?, ?)
         ON CONFLICT(repo_id) DO UPDATE SET starred_at = excluded.starred_at`
      )
      .run(star.repoId, star.starredAt);
  }

  replaceTopics(repoId: number, topics: string[]): void {
    this.db.prepare("DELETE FROM topics WHERE repo_id = ?").run(repoId);
    const insert = this.db.prepare("INSERT OR IGNORE INTO topics (repo_id, topic) VALUES (?, ?)");
    for (const topic of topics) insert.run(repoId, topic.toLowerCase());
  }

  replaceLanguages(repoId: number, languages: Record<string, number>): void {
    this.db.prepare("DELETE FROM languages WHERE repo_id = ?").run(repoId);
    const insert = this.db.prepare("INSERT OR REPLACE INTO languages (repo_id, language, bytes) VALUES (?, ?, ?)");
    for (const [language, bytes] of Object.entries(languages)) insert.run(repoId, language, bytes);
  }

  replaceDocs(repoId: number, docs: DocRecord[]): void {
    this.db.prepare("DELETE FROM docs WHERE repo_id = ?").run(repoId);
    const insert = this.db.prepare(
      "INSERT OR REPLACE INTO docs (repo_id, path, content, content_hash, fetched_at) VALUES (?, ?, ?, ?, ?)"
    );
    for (const doc of docs) insert.run(repoId, doc.path, doc.content, doc.contentHash, doc.fetchedAt);
  }

  replaceManifests(repoId: number, manifests: ManifestRecord[]): void {
    this.db.prepare("DELETE FROM manifests WHERE repo_id = ?").run(repoId);
    const insert = this.db.prepare(
      `INSERT OR REPLACE INTO manifests
       (repo_id, path, ecosystem, content, dependencies_json, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?)`
    );
    for (const manifest of manifests) {
      insert.run(
        repoId,
        manifest.path,
        manifest.ecosystem,
        manifest.content,
        JSON.stringify(manifest.dependencies),
        manifest.fetchedAt
      );
    }
  }

  replaceClaims(repoId: number, claims: ClaimRecord[]): void {
    this.db.prepare("DELETE FROM claims WHERE repo_id = ? AND extractor_version = ?").run(repoId, "stargraph-v1");
    const insert = this.db.prepare(
      `INSERT OR IGNORE INTO claims
       (repo_id, kind, value, confidence, source_path, source_url, evidence_text,
        evidence_hash, extractor_version, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const claim of claims) {
      insert.run(
        repoId,
        claim.kind,
        claim.value,
        claim.confidence,
        claim.sourcePath,
        claim.sourceUrl,
        claim.evidenceText,
        claim.evidenceHash,
        claim.extractorVersion,
        claim.status,
        claim.createdAt
      );
    }
  }

  upsertMetrics(metrics: RepoMetrics): void {
    this.db
      .prepare(
        `INSERT INTO repo_metrics (
          repo_id, recent_open_issues, recent_closed_issues, issue_turnover_90d,
          median_first_response_hours, median_close_hours, open_issue_age_p50_days,
          open_issue_age_p90_days, stale_open_prs, median_stale_pr_age_days,
          recent_maintainer_comments, last_release_at, release_count, fetched_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(repo_id) DO UPDATE SET
          recent_open_issues = excluded.recent_open_issues,
          recent_closed_issues = excluded.recent_closed_issues,
          issue_turnover_90d = excluded.issue_turnover_90d,
          median_first_response_hours = excluded.median_first_response_hours,
          median_close_hours = excluded.median_close_hours,
          open_issue_age_p50_days = excluded.open_issue_age_p50_days,
          open_issue_age_p90_days = excluded.open_issue_age_p90_days,
          stale_open_prs = excluded.stale_open_prs,
          median_stale_pr_age_days = excluded.median_stale_pr_age_days,
          recent_maintainer_comments = excluded.recent_maintainer_comments,
          last_release_at = excluded.last_release_at,
          release_count = excluded.release_count,
          fetched_at = excluded.fetched_at`
      )
      .run(
        metrics.repoId,
        metrics.recentOpenIssues,
        metrics.recentClosedIssues,
        metrics.issueTurnover90d,
        metrics.medianFirstResponseHours,
        metrics.medianCloseHours,
        metrics.openIssueAgeP50Days,
        metrics.openIssueAgeP90Days,
        metrics.staleOpenPrs,
        metrics.medianStalePrAgeDays,
        metrics.recentMaintainerComments,
        metrics.lastReleaseAt,
        metrics.releaseCount,
        metrics.fetchedAt
      );
  }

  upsertList(name: string, description: string, source = "local"): number {
    const updatedAt = nowIso();
    this.db
      .prepare(
        `INSERT INTO lists (name, description, source, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(name) DO UPDATE SET
          description = excluded.description,
          source = excluded.source,
          updated_at = excluded.updated_at`
      )
      .run(name, description, source, updatedAt);
    const row = this.db.prepare("SELECT id FROM lists WHERE name = ?").get(name) as Row | undefined;
    return Number(row?.id ?? 0);
  }

  clearListRepos(listId: number): void {
    this.db.prepare("DELETE FROM list_repos WHERE list_id = ?").run(listId);
  }

  addRepoToList(listId: number, repoId: number): void {
    this.db.prepare("INSERT OR IGNORE INTO list_repos (list_id, repo_id) VALUES (?, ?)").run(listId, repoId);
  }

  getRepoByFullName(fullName: string): RepoRecord | null {
    const row = this.db.prepare("SELECT * FROM repos WHERE lower(full_name) = lower(?)").get(fullName) as Row | undefined;
    return row ? rowToRepo(row) : null;
  }

  listRepos(): RepoRecord[] {
    return (this.db.prepare("SELECT * FROM repos ORDER BY lower(full_name)").all() as Row[]).map(rowToRepo);
  }

  getStar(repoId: number): StarRecord | null {
    const row = this.db.prepare("SELECT * FROM stars WHERE repo_id = ?").get(repoId) as Row | undefined;
    return row ? { repoId: Number(row.repo_id), starredAt: String(row.starred_at) } : null;
  }

  getTopics(repoId: number): string[] {
    return (this.db.prepare("SELECT topic FROM topics WHERE repo_id = ? ORDER BY topic").all(repoId) as Row[]).map((row) =>
      String(row.topic)
    );
  }

  getLanguages(repoId: number): Record<string, number> {
    const rows = this.db.prepare("SELECT language, bytes FROM languages WHERE repo_id = ?").all(repoId) as Row[];
    return Object.fromEntries(rows.map((row) => [String(row.language), Number(row.bytes)]));
  }

  getDocs(repoId: number): DocRecord[] {
    return (this.db.prepare("SELECT * FROM docs WHERE repo_id = ? ORDER BY path").all(repoId) as Row[]).map((row) => ({
      repoId,
      path: String(row.path),
      content: String(row.content),
      contentHash: String(row.content_hash),
      fetchedAt: String(row.fetched_at)
    }));
  }

  getManifests(repoId: number): ManifestRecord[] {
    return (this.db.prepare("SELECT * FROM manifests WHERE repo_id = ? ORDER BY path").all(repoId) as Row[]).map((row) => ({
      repoId,
      path: String(row.path),
      ecosystem: String(row.ecosystem),
      content: String(row.content),
      dependencies: safeJsonParse<string[]>(String(row.dependencies_json), []),
      fetchedAt: String(row.fetched_at)
    }));
  }

  getClaims(repoId: number): ClaimRecord[] {
    return (this.db.prepare("SELECT * FROM claims WHERE repo_id = ? ORDER BY confidence DESC, kind").all(repoId) as Row[]).map(
      (row) => ({
        id: Number(row.id),
        repoId,
        kind: String(row.kind),
        value: String(row.value),
        confidence: Number(row.confidence),
        sourcePath: String(row.source_path),
        sourceUrl: String(row.source_url),
        evidenceText: String(row.evidence_text),
        evidenceHash: String(row.evidence_hash),
        extractorVersion: String(row.extractor_version),
        status: String(row.status) as ClaimRecord["status"],
        createdAt: String(row.created_at)
      })
    );
  }

  getMetrics(repoId: number): RepoMetrics | null {
    const row = this.db.prepare("SELECT * FROM repo_metrics WHERE repo_id = ?").get(repoId) as Row | undefined;
    if (!row) return null;
    return {
      repoId,
      recentOpenIssues: Number(row.recent_open_issues),
      recentClosedIssues: Number(row.recent_closed_issues),
      issueTurnover90d: Number(row.issue_turnover_90d),
      medianFirstResponseHours: nullableNumber(row.median_first_response_hours),
      medianCloseHours: nullableNumber(row.median_close_hours),
      openIssueAgeP50Days: nullableNumber(row.open_issue_age_p50_days),
      openIssueAgeP90Days: nullableNumber(row.open_issue_age_p90_days),
      staleOpenPrs: Number(row.stale_open_prs),
      medianStalePrAgeDays: nullableNumber(row.median_stale_pr_age_days),
      recentMaintainerComments: Number(row.recent_maintainer_comments),
      lastReleaseAt: String(row.last_release_at),
      releaseCount: Number(row.release_count),
      fetchedAt: String(row.fetched_at)
    };
  }

  getListNames(repoId: number): string[] {
    const rows = this.db
      .prepare(
        `SELECT lists.name
         FROM lists
         INNER JOIN list_repos ON list_repos.list_id = lists.id
         WHERE list_repos.repo_id = ?
         ORDER BY lower(lists.name)`
      )
      .all(repoId) as Row[];
    return rows.map((row) => String(row.name));
  }

  saveAnalysis(repoId: number, summary: unknown, score: unknown): void {
    this.db
      .prepare(
        `INSERT INTO analysis (repo_id, summary_json, score_json, last_analyzed_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(repo_id) DO UPDATE SET
          summary_json = excluded.summary_json,
          score_json = excluded.score_json,
          last_analyzed_at = excluded.last_analyzed_at`
      )
      .run(repoId, JSON.stringify(summary), JSON.stringify(score), nowIso());
  }

  getLastAnalyzedAt(repoId: number): string {
    const row = this.db.prepare("SELECT last_analyzed_at FROM analysis WHERE repo_id = ?").get(repoId) as Row | undefined;
    return String(row?.last_analyzed_at ?? nowIso());
  }
}

function nullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function rowToRepo(row: Row): RepoRecord {
  return {
    githubId: Number(row.github_id),
    nodeId: String(row.node_id),
    fullName: String(row.full_name),
    ownerLogin: String(row.owner_login),
    name: String(row.name),
    htmlUrl: String(row.html_url),
    description: String(row.description ?? ""),
    homepage: String(row.homepage ?? ""),
    archived: Number(row.archived) === 1,
    disabled: Number(row.disabled) === 1,
    fork: Number(row.fork) === 1,
    private: Number(row.private) === 1,
    defaultBranch: String(row.default_branch ?? ""),
    starsCount: Number(row.stars_count ?? 0),
    forksCount: Number(row.forks_count ?? 0),
    openIssuesCount: Number(row.open_issues_count ?? 0),
    watchersCount: Number(row.watchers_count ?? 0),
    licenseKey: String(row.license_key ?? ""),
    licenseName: String(row.license_name ?? ""),
    createdAt: String(row.created_at ?? ""),
    updatedAt: String(row.updated_at ?? ""),
    pushedAt: String(row.pushed_at ?? ""),
    fetchedAt: String(row.fetched_at ?? "")
  };
}
