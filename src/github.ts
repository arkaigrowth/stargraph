import type { DocRecord, ManifestRecord, RepoMetrics, RepoRecord } from "./types.js";
import { asBool, asNumber, asString, hoursBetween, median, nowIso, percentile, sha256, splitFullName } from "./util.js";

type GitHubObject = Record<string, unknown>;

export interface GitHubStar {
  starredAt: string;
  repo: RepoRecord;
  raw: unknown;
}

export interface GitHubClientOptions {
  token?: string;
  baseUrl?: string;
}

export class GitHubClient {
  private baseUrl: string;

  constructor(private readonly options: GitHubClientOptions = {}) {
    this.baseUrl = options.baseUrl ?? "https://api.github.com";
  }

  async listStars(username?: string, limit?: number): Promise<GitHubStar[]> {
    const path = username ? `/users/${username}/starred` : "/user/starred";
    const rows = await this.paginate<unknown>(`${path}?sort=created&direction=desc&per_page=100`, limit, {
      accept: "application/vnd.github.star+json"
    });
    return rows.map((row) => normalizeStar(row));
  }

  async getTopics(fullName: string): Promise<string[]> {
    const { owner, repo } = splitFullName(fullName);
    const response = await this.request<GitHubObject>(`/repos/${owner}/${repo}/topics`, {
      accept: "application/vnd.github+json"
    });
    const names = Array.isArray(response.names) ? response.names : [];
    return names.filter((name): name is string => typeof name === "string");
  }

  async getLanguages(fullName: string): Promise<Record<string, number>> {
    const { owner, repo } = splitFullName(fullName);
    return this.request<Record<string, number>>(`/repos/${owner}/${repo}/languages`);
  }

  async getReadme(fullName: string): Promise<DocRecord | null> {
    const { owner, repo } = splitFullName(fullName);
    const response = await this.request<GitHubObject | null>(`/repos/${owner}/${repo}/readme`, { notFound: null });
    if (!response || typeof response.content !== "string") return null;
    const content = decodeGitHubContent(response.content);
    const path = asString(response.path, "README.md");
    const fetchedAt = nowIso();
    return {
      repoId: 0,
      path,
      content,
      contentHash: sha256(content),
      fetchedAt
    };
  }

  async getSelectedDocsAndManifests(fullName: string): Promise<{ docs: DocRecord[]; manifests: ManifestRecord[] }> {
    const docs: DocRecord[] = [];
    const manifests: ManifestRecord[] = [];
    const paths = [
      "docs/README.md",
      "docs/index.md",
      "docs/quickstart.md",
      "package.json",
      "pyproject.toml",
      "requirements.txt",
      "Cargo.toml",
      "go.mod",
      "Dockerfile",
      "docker-compose.yml",
      "compose.yml"
    ];

    for (const path of paths) {
      const content = await this.getContentFile(fullName, path);
      if (!content) continue;
      if (isManifestPath(path)) {
        manifests.push({
          repoId: 0,
          path,
          ecosystem: ecosystemForPath(path),
          content,
          dependencies: extractDependencies(path, content),
          fetchedAt: nowIso()
        });
      } else {
        docs.push({
          repoId: 0,
          path,
          content,
          contentHash: sha256(content),
          fetchedAt: nowIso()
        });
      }
    }

    return { docs, manifests };
  }

  async getMetrics(fullName: string, repoId: number, sampleIssues = 20): Promise<RepoMetrics> {
    const { owner, repo } = splitFullName(fullName);
    const since = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();
    const issues = await this.request<GitHubObject[]>(
      `/repos/${owner}/${repo}/issues?state=all&since=${encodeURIComponent(since)}&per_page=100`,
      { notFound: [] }
    );
    const realIssues = issues.filter((issue) => !issue.pull_request);
    const recentOpen = realIssues.filter((issue) => asString(issue.state) === "open").length;
    const recentClosed = realIssues.filter((issue) => asString(issue.state) === "closed").length;
    const closeHours = realIssues
      .filter((issue) => asString(issue.state) === "closed" && typeof issue.closed_at === "string")
      .map((issue) => hoursBetween(asString(issue.created_at), asString(issue.closed_at)));
    const openAges = realIssues
      .filter((issue) => asString(issue.state) === "open")
      .map((issue) => hoursBetween(asString(issue.created_at), nowIso()) / 24);

    const firstResponseHours: number[] = [];
    let maintainerComments = 0;
    for (const issue of realIssues.slice(0, sampleIssues)) {
      const commentsUrl = asString(issue.comments_url);
      if (!commentsUrl) continue;
      const comments = await this.requestAbsolute<GitHubObject[]>(commentsUrl, { notFound: [] });
      const maintainerComment = comments.find((comment) =>
        ["OWNER", "MEMBER", "COLLABORATOR"].includes(asString(comment.author_association))
      );
      maintainerComments += comments.filter((comment) =>
        ["OWNER", "MEMBER", "COLLABORATOR"].includes(asString(comment.author_association))
      ).length;
      if (maintainerComment) {
        firstResponseHours.push(hoursBetween(asString(issue.created_at), asString(maintainerComment.created_at)));
      }
    }

    const pulls = await this.request<GitHubObject[]>(`/repos/${owner}/${repo}/pulls?state=open&per_page=100`, {
      notFound: []
    });
    const stalePrAges = pulls
      .map((pull) => hoursBetween(asString(pull.created_at), nowIso()) / 24)
      .filter((age) => age >= 90);

    const releases = await this.request<GitHubObject[]>(`/repos/${owner}/${repo}/releases?per_page=20`, { notFound: [] });
    const lastReleaseAt = releases
      .map((release) => asString(release.published_at) || asString(release.created_at))
      .filter(Boolean)
      .sort()
      .at(-1);

    return {
      repoId,
      recentOpenIssues: recentOpen,
      recentClosedIssues: recentClosed,
      issueTurnover90d: recentClosed / Math.max(1, recentOpen),
      medianFirstResponseHours: median(firstResponseHours),
      medianCloseHours: median(closeHours),
      openIssueAgeP50Days: percentile(openAges, 50),
      openIssueAgeP90Days: percentile(openAges, 90),
      staleOpenPrs: stalePrAges.length,
      medianStalePrAgeDays: median(stalePrAges),
      recentMaintainerComments: maintainerComments,
      lastReleaseAt: lastReleaseAt ?? "",
      releaseCount: releases.length,
      fetchedAt: nowIso()
    };
  }

  async request<T>(path: string, init: { accept?: string; notFound?: T } = {}): Promise<T> {
    return this.requestAbsolute<T>(`${this.baseUrl}${path}`, init);
  }

  async requestAbsolute<T>(url: string, init: { accept?: string; notFound?: T } = {}): Promise<T> {
    const response = await fetch(url, {
      headers: {
        Accept: init.accept ?? "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "stargraph",
        ...(this.options.token ? { Authorization: `Bearer ${this.options.token}` } : {})
      }
    });
    if (response.status === 404 && init.notFound !== undefined) return init.notFound;
    if (!response.ok) {
      const body = await response.text();
      throw new Error(`GitHub request failed ${response.status} ${response.statusText}: ${body.slice(0, 500)}`);
    }
    return (await response.json()) as T;
  }

  private async paginate<T>(path: string, limit: number | undefined, init: { accept?: string } = {}): Promise<T[]> {
    const results: T[] = [];
    let next: string | null = `${this.baseUrl}${path}`;
    while (next) {
      const response = await fetch(next, {
        headers: {
          Accept: init.accept ?? "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "stargraph",
          ...(this.options.token ? { Authorization: `Bearer ${this.options.token}` } : {})
        }
      });
      if (!response.ok) {
        const body = await response.text();
        throw new Error(`GitHub request failed ${response.status} ${response.statusText}: ${body.slice(0, 500)}`);
      }
      const page = (await response.json()) as T[];
      for (const item of page) {
        results.push(item);
        if (limit && results.length >= limit) return results;
      }
      next = parseNextLink(response.headers.get("link"));
    }
    return results;
  }

  private async getContentFile(fullName: string, path: string): Promise<string | null> {
    const { owner, repo } = splitFullName(fullName);
    const response = await this.request<GitHubObject | null>(`/repos/${owner}/${repo}/contents/${encodeURIComponentPath(path)}`, {
      notFound: null
    });
    if (!response || asString(response.type) !== "file" || typeof response.content !== "string") return null;
    return decodeGitHubContent(response.content);
  }
}

export function normalizeRepo(raw: unknown): RepoRecord {
  const repo = raw as GitHubObject;
  const owner = (repo.owner ?? {}) as GitHubObject;
  const license = (repo.license ?? {}) as GitHubObject | null;
  return {
    githubId: asNumber(repo.id),
    nodeId: asString(repo.node_id),
    fullName: asString(repo.full_name).toLowerCase(),
    ownerLogin: asString(owner.login).toLowerCase(),
    name: asString(repo.name),
    htmlUrl: asString(repo.html_url),
    description: asString(repo.description),
    homepage: asString(repo.homepage),
    archived: asBool(repo.archived),
    disabled: asBool(repo.disabled),
    fork: asBool(repo.fork),
    private: asBool(repo.private),
    defaultBranch: asString(repo.default_branch),
    starsCount: asNumber(repo.stargazers_count),
    forksCount: asNumber(repo.forks_count),
    openIssuesCount: asNumber(repo.open_issues_count),
    watchersCount: asNumber(repo.watchers_count),
    licenseKey: license ? asString(license.key) : "",
    licenseName: license ? asString(license.name) : "",
    createdAt: asString(repo.created_at),
    updatedAt: asString(repo.updated_at),
    pushedAt: asString(repo.pushed_at),
    fetchedAt: nowIso()
  };
}

function normalizeStar(raw: unknown): GitHubStar {
  const value = raw as GitHubObject;
  const repoPayload = value.repo && typeof value.repo === "object" ? value.repo : value;
  const repo = normalizeRepo(repoPayload);
  return {
    starredAt: asString(value.starred_at, ""),
    repo,
    raw
  };
}

function parseNextLink(link: string | null): string | null {
  if (!link) return null;
  for (const part of link.split(",")) {
    const [urlPart, relPart] = part.split(";").map((value) => value.trim());
    if (relPart === 'rel="next"') return urlPart?.slice(1, -1) ?? null;
  }
  return null;
}

function decodeGitHubContent(content: string): string {
  return Buffer.from(content.replace(/\n/g, ""), "base64").toString("utf8");
}

function encodeURIComponentPath(path: string): string {
  return path.split("/").map(encodeURIComponent).join("/");
}

function isManifestPath(path: string): boolean {
  return [
    "package.json",
    "pyproject.toml",
    "requirements.txt",
    "Cargo.toml",
    "go.mod",
    "Dockerfile",
    "docker-compose.yml",
    "compose.yml"
  ].includes(path);
}

function ecosystemForPath(path: string): string {
  if (path === "package.json") return "npm";
  if (path === "pyproject.toml" || path === "requirements.txt") return "python";
  if (path === "Cargo.toml") return "rust";
  if (path === "go.mod") return "go";
  if (path.toLowerCase().includes("docker")) return "docker";
  return "unknown";
}

export function extractDependencies(path: string, content: string): string[] {
  if (path === "package.json") {
    try {
      const json = JSON.parse(content) as GitHubObject;
      return uniqueObjectKeys(json.dependencies, json.devDependencies, json.peerDependencies, json.optionalDependencies);
    } catch {
      return [];
    }
  }
  if (path === "requirements.txt") {
    return content
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith("#"))
      .map((line) => line.split(/[<>=~!;\[]/)[0]?.trim().toLowerCase() ?? "")
      .filter(Boolean);
  }
  if (path === "pyproject.toml") {
    const quoted = [...content.matchAll(/["']([A-Za-z0-9_.-]+)(?:[<>=~! ].*)?["']/g)].map((match) =>
      String(match[1]).toLowerCase()
    );
    const bare = [...content.matchAll(/^\s*([A-Za-z0-9_.-]+)\s*=/gm)].map((match) => String(match[1]).toLowerCase());
    return [...new Set([...quoted, ...bare].filter((name) => !["name", "version", "description"].includes(name)))];
  }
  if (path === "Cargo.toml") {
    return [...content.matchAll(/^\s*([A-Za-z0-9_-]+)\s*=/gm)]
      .map((match) => String(match[1]).toLowerCase())
      .filter((name) => !["package", "name", "version", "edition"].includes(name));
  }
  if (path === "go.mod") {
    return [...content.matchAll(/^\s*require\s+([^\s]+)|^\s*([a-zA-Z0-9_.-]+\/[^\s]+)\s+v/gm)]
      .map((match) => String(match[1] ?? match[2] ?? "").toLowerCase())
      .filter(Boolean);
  }
  if (path.toLowerCase().includes("docker")) {
    return [...content.matchAll(/^\s*FROM\s+([^\s:]+)/gim)].map((match) => `docker:${String(match[1]).toLowerCase()}`);
  }
  return [];
}

function uniqueObjectKeys(...values: unknown[]): string[] {
  const keys = values.flatMap((value) =>
    value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value) : []
  );
  return [...new Set(keys.map((key) => key.toLowerCase()))];
}
