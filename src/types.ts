export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export type JsonObject = { [key: string]: JsonValue };

export interface RepoRecord {
  githubId: number;
  nodeId: string;
  fullName: string;
  ownerLogin: string;
  name: string;
  htmlUrl: string;
  description: string;
  homepage: string;
  archived: boolean;
  disabled: boolean;
  fork: boolean;
  private: boolean;
  defaultBranch: string;
  starsCount: number;
  forksCount: number;
  openIssuesCount: number;
  watchersCount: number;
  licenseKey: string;
  licenseName: string;
  createdAt: string;
  updatedAt: string;
  pushedAt: string;
  fetchedAt: string;
}

export interface StarRecord {
  repoId: number;
  starredAt: string;
}

export interface RepoMetrics {
  repoId: number;
  recentOpenIssues: number;
  recentClosedIssues: number;
  issueTurnover90d: number;
  medianFirstResponseHours: number | null;
  medianCloseHours: number | null;
  openIssueAgeP50Days: number | null;
  openIssueAgeP90Days: number | null;
  staleOpenPrs: number;
  medianStalePrAgeDays: number | null;
  recentMaintainerComments: number;
  lastReleaseAt: string;
  releaseCount: number;
  fetchedAt: string;
}

export interface Evidence {
  source_path: string;
  source_url: string;
  evidence_text: string;
  evidence_hash: string;
  confidence: number;
}

export interface ClaimRecord {
  id?: number;
  repoId: number;
  kind: string;
  value: string;
  confidence: number;
  sourcePath: string;
  sourceUrl: string;
  evidenceText: string;
  evidenceHash: string;
  extractorVersion: string;
  status: "proposed" | "accepted" | "rejected";
  createdAt: string;
}

export interface ManifestRecord {
  repoId: number;
  path: string;
  ecosystem: string;
  content: string;
  dependencies: string[];
  fetchedAt: string;
}

export interface DocRecord {
  repoId: number;
  path: string;
  content: string;
  contentHash: string;
  fetchedAt: string;
}

export interface AnalyzedRepo {
  repo: RepoRecord;
  star: StarRecord | null;
  topics: string[];
  languages: Record<string, number>;
  docs: DocRecord[];
  manifests: ManifestRecord[];
  dependencies: string[];
  claims: ClaimRecord[];
  metrics: RepoMetrics | null;
  listNames: string[];
  docLanguages: Record<string, number>;
  featureTokens: string[];
  architectureSignals: string[];
  portabilitySignals: string[];
  riskSignals: string[];
  maintenanceScore: number;
  portabilityScore: number;
  robustnessScore: number;
  riskScore: number;
}

export interface ScoreBreakdown {
  relevance?: number;
  maintenance?: number;
  portability?: number;
  robustness?: number;
  personal?: number;
  functional?: number;
  architecture?: number;
  dependencies?: number;
  maintenance_profile?: number;
  risk?: number;
  docs_language?: number;
  penalty?: number;
  [key: string]: number | undefined;
}

export interface ResultEnvelope<T = unknown> {
  score: number;
  score_breakdown: ScoreBreakdown;
  evidence: Evidence[];
  source_urls: string[];
  last_analyzed_at: string;
  data: T;
}

export interface SyncOptions {
  dbPath: string;
  dataDir: string;
  token?: string;
  username?: string;
  limit?: number;
  deepLimit: number;
  listsFile?: string;
}

export interface SearchOptions {
  dbPath: string;
  query: string;
  limit: number;
}

export interface SimilarOptions {
  dbPath: string;
  fullName: string;
  limit: number;
}

export interface ExplainOptions {
  dbPath: string;
  fullName: string;
}
