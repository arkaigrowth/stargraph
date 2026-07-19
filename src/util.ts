import { createHash } from "node:crypto";
import { mkdirSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

export function nowIso(): string {
  return new Date().toISOString();
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function clamp(value: number, min = 0, max = 1): number {
  return Math.max(min, Math.min(max, value));
}

export function safeJsonParse<T>(value: string, fallback: T): T {
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

export function median(values: number[]): number | null {
  const clean = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (clean.length === 0) return null;
  const mid = Math.floor(clean.length / 2);
  if (clean.length % 2 === 1) return clean[mid] ?? null;
  return ((clean[mid - 1] ?? 0) + (clean[mid] ?? 0)) / 2;
}

export function percentile(values: number[], p: number): number | null {
  const clean = values.filter((value) => Number.isFinite(value)).sort((a, b) => a - b);
  if (clean.length === 0) return null;
  const index = Math.ceil((p / 100) * clean.length) - 1;
  return clean[Math.max(0, Math.min(clean.length - 1, index))] ?? null;
}

export function daysBetween(start: string, end = nowIso()): number {
  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return Number.POSITIVE_INFINITY;
  return Math.max(0, (endMs - startMs) / (1000 * 60 * 60 * 24));
}

export function hoursBetween(start: string, end: string): number {
  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return Number.POSITIVE_INFINITY;
  return Math.max(0, (endMs - startMs) / (1000 * 60 * 60));
}

export function defaultDataDir(): string {
  return process.env.STARGRAPH_DATA_DIR ?? join(homedir(), ".stargraph");
}

export function defaultDbPath(dataDir = defaultDataDir()): string {
  return process.env.STARGRAPH_DB ?? join(dataDir, "stargraph.sqlite");
}

export function ensureParent(path: string): void {
  mkdirSync(dirname(path), { recursive: true });
}

export function appendJsonl(path: string, value: unknown): void {
  ensureParent(path);
  appendFileSync(path, `${JSON.stringify(value)}\n`, "utf8");
}

export function normalizeFullName(value: string): string {
  return value.trim().replace(/^https:\/\/github\.com\//, "").replace(/\.git$/, "").toLowerCase();
}

export function splitFullName(fullName: string): { owner: string; repo: string } {
  const clean = normalizeFullName(fullName);
  const [owner, repo] = clean.split("/");
  if (!owner || !repo) {
    throw new Error(`Expected repository in owner/repo form, got "${fullName}"`);
  }
  return { owner, repo };
}

export function tokenize(value: string): string[] {
  return unique(
    value
      .toLowerCase()
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .replace(/[^a-z0-9+#._-]+/g, " ")
      .split(/\s+/)
      .map((token) => token.trim())
      .filter((token) => token.length >= 2)
  );
}

export function jaccard(a: Iterable<string>, b: Iterable<string>): number {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size === 0 && setB.size === 0) return 0;
  let intersection = 0;
  for (const item of setA) {
    if (setB.has(item)) intersection += 1;
  }
  return intersection / (setA.size + setB.size - intersection);
}

export function asNumber(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

export function asString(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

export function asBool(value: unknown): boolean {
  return Boolean(value);
}
