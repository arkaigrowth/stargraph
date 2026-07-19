import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { analyzeAll } from "./analyze.js";
import { StargraphStore } from "./storage.js";
import { similarityByLens, compositeSimilarity } from "./analyze.js";
import { defaultDataDir } from "./util.js";

export function buildGraphProjection(dbPath: string, outDir = join(defaultDataDir(), "graph")): Record<string, unknown> {
  mkdirSync(outDir, { recursive: true });
  const store = new StargraphStore(dbPath);
  try {
    const repos = analyzeAll(store);
    const repoRows = ["github_id,full_name,stars_count,maintenance_score,portability_score,robustness_score,risk_score"];
    const topicRows = ["name"];
    const repoTopicRows = ["from,to"];
    const languageRows = ["name"];
    const repoLanguageRows = ["from,to,bytes"];
    const claimRows = ["id,kind,value,confidence,repo_id"];
    const similarRows = ["from,to,score,functional,architecture,dependencies,maintenance_profile,portability,risk,docs_language"];
    const topics = new Set<string>();
    const languages = new Set<string>();

    for (const repo of repos) {
      repoRows.push(
        csv([
          repo.repo.githubId,
          repo.repo.fullName,
          repo.repo.starsCount,
          repo.maintenanceScore,
          repo.portabilityScore,
          repo.robustnessScore,
          repo.riskScore
        ])
      );
      for (const topic of repo.topics) {
        topics.add(topic);
        repoTopicRows.push(csv([repo.repo.githubId, topic]));
      }
      for (const [language, bytes] of Object.entries(repo.languages)) {
        languages.add(language);
        repoLanguageRows.push(csv([repo.repo.githubId, language, bytes]));
      }
      for (const claim of repo.claims) {
        claimRows.push(csv([claim.id ?? 0, claim.kind, claim.value, claim.confidence, repo.repo.githubId]));
      }
    }

    for (const topic of topics) topicRows.push(csv([topic]));
    for (const language of languages) languageRows.push(csv([language]));

    for (let i = 0; i < repos.length; i += 1) {
      for (let j = i + 1; j < repos.length; j += 1) {
        const lenses = similarityByLens(repos[i]!, repos[j]!);
        const score = compositeSimilarity(lenses);
        if (score < 0.25) continue;
        similarRows.push(
          csv([
            repos[i]!.repo.githubId,
            repos[j]!.repo.githubId,
            score,
            lenses.functional,
            lenses.architecture,
            lenses.dependencies,
            lenses.maintenance_profile,
            lenses.portability,
            lenses.risk,
            lenses.docs_language
          ])
        );
      }
    }

    const files = {
      repos: join(outDir, "repos.csv"),
      topics: join(outDir, "topics.csv"),
      repo_topics: join(outDir, "repo_topics.csv"),
      languages: join(outDir, "languages.csv"),
      repo_languages: join(outDir, "repo_languages.csv"),
      claims: join(outDir, "claims.csv"),
      similar: join(outDir, "similar.csv"),
      schema: join(outDir, "schema.cypher"),
      load: join(outDir, "load.cypher")
    };

    writeFileSync(files.repos, `${repoRows.join("\n")}\n`);
    writeFileSync(files.topics, `${topicRows.join("\n")}\n`);
    writeFileSync(files.repo_topics, `${repoTopicRows.join("\n")}\n`);
    writeFileSync(files.languages, `${languageRows.join("\n")}\n`);
    writeFileSync(files.repo_languages, `${repoLanguageRows.join("\n")}\n`);
    writeFileSync(files.claims, `${claimRows.join("\n")}\n`);
    writeFileSync(files.similar, `${similarRows.join("\n")}\n`);
    writeFileSync(files.schema, schemaCypher());
    writeFileSync(files.load, loadCypher(outDir));

    return {
      status: "ok",
      out_dir: outDir,
      repo_count: repos.length,
      similar_edges: Math.max(0, similarRows.length - 1),
      files
    };
  } finally {
    store.close();
  }
}

function schemaCypher(): string {
  return `CREATE NODE TABLE IF NOT EXISTS Repo(github_id INT64, full_name STRING, stars_count INT64, maintenance_score DOUBLE, portability_score DOUBLE, robustness_score DOUBLE, risk_score DOUBLE, PRIMARY KEY(github_id));
CREATE NODE TABLE IF NOT EXISTS Topic(name STRING, PRIMARY KEY(name));
CREATE NODE TABLE IF NOT EXISTS Language(name STRING, PRIMARY KEY(name));
CREATE NODE TABLE IF NOT EXISTS Claim(id INT64, kind STRING, value STRING, confidence DOUBLE, repo_id INT64, PRIMARY KEY(id));
CREATE REL TABLE IF NOT EXISTS HAS_TOPIC(FROM Repo TO Topic);
CREATE REL TABLE IF NOT EXISTS WRITTEN_IN(FROM Repo TO Language, bytes INT64);
CREATE REL TABLE IF NOT EXISTS HAS_CLAIM(FROM Repo TO Claim);
CREATE REL TABLE IF NOT EXISTS SIMILAR_TO(FROM Repo TO Repo, score DOUBLE, functional DOUBLE, architecture DOUBLE, dependencies DOUBLE, maintenance_profile DOUBLE, portability DOUBLE, risk DOUBLE, docs_language DOUBLE);
`;
}

function loadCypher(outDir: string): string {
  return `COPY Repo FROM "${join(outDir, "repos.csv")}" (HEADER=true);
COPY Topic FROM "${join(outDir, "topics.csv")}" (HEADER=true);
COPY Language FROM "${join(outDir, "languages.csv")}" (HEADER=true);
COPY Claim FROM "${join(outDir, "claims.csv")}" (HEADER=true);
COPY HAS_TOPIC FROM "${join(outDir, "repo_topics.csv")}" (HEADER=true);
COPY WRITTEN_IN FROM "${join(outDir, "repo_languages.csv")}" (HEADER=true);
COPY SIMILAR_TO FROM "${join(outDir, "similar.csv")}" (HEADER=true);
`;
}

function csv(values: unknown[]): string {
  return values
    .map((value) => {
      const text = String(value ?? "");
      if (/[",\n]/.test(text)) return `"${text.replace(/"/g, '""')}"`;
      return text;
    })
    .join(",");
}

