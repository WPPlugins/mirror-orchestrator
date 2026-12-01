import { parseArgs } from "@std/cli";
import { GitHubAppClient, type GitHubRepo } from "./github-app.ts";
import { fetchPluginInfo, formatRepoDescription } from "./wp-api.ts";

const DEFAULT_EXCLUDED_REPOS = new Set([
  "mirror-orchestrator",
  ".github",
  ".insights",
]);

interface MigrationStats {
  inspected: number;
  renamedMaster: number;
  cleanedMasterOrDefault: number;
  emptyRepos: number;
  metadataUpdated: number;
  failed: number;
  stoppedForRateLimit: boolean;
}

/** Determine target description/homepage without erasing existing text for delisted plugins. */
async function resolveDesiredMetadata(
  repo: GitHubRepo,
): Promise<{ description: string; homepage: string }> {
  const slug = repo.name.toLowerCase();
  const info = await fetchPluginInfo(slug);
  const description = info
    ? formatRepoDescription(info, slug)
    : (repo.description?.trim() || formatRepoDescription(null, slug));
  const homepage = `https://wordpress.org/plugins/${slug}/`;
  return { description, homepage };
}

async function migrateSingleRepo(
  gh: GitHubAppClient,
  repo: GitHubRepo,
  dryRun: boolean,
  stats: MigrationStats,
): Promise<void> {
  if (dryRun) {
    const masterBranch = await gh.getBranch(repo.name, "master");
    const mainBranch = repo.default_branch === "main"
      ? { name: "main" }
      : await gh.getBranch(repo.name, "main");
    const desired = await resolveDesiredMetadata(repo);

    let branchPlan = "none";
    if (!mainBranch && masterBranch) {
      branchPlan = "rename master -> main";
      stats.renamedMaster++;
    } else if (mainBranch && (repo.default_branch !== "main" || masterBranch)) {
      branchPlan = "set default_branch=main & delete master";
      stats.cleanedMasterOrDefault++;
    } else if (!mainBranch && !masterBranch) {
      branchPlan = "empty (no branches)";
      stats.emptyRepos++;
    }

    const needsMeta = repo.description !== desired.description ||
      repo.homepage !== desired.homepage ||
      !repo.topics?.includes("wordpress-plugin");
    if (needsMeta) {
      stats.metadataUpdated++;
    }

    if (branchPlan !== "none" || needsMeta) {
      console.log(
        `[migrate][dry-run] ${repo.name}: branch=${branchPlan}, updateMeta=${needsMeta}`,
      );
    }
    return;
  }

  const branchRes = await gh.migrateMasterToMain(
    repo.name,
    repo.default_branch,
  );
  if (branchRes.action === "renamed") {
    stats.renamedMaster++;
  } else if (branchRes.action === "cleaned") {
    stats.cleanedMasterOrDefault++;
  } else if (branchRes.action === "empty") {
    stats.emptyRepos++;
  }

  const desired = await resolveDesiredMetadata(repo);
  const metaRes = await gh.syncExistingRepoMetadata(repo, desired);
  if (metaRes.updated) {
    stats.metadataUpdated++;
  }

  if (branchRes.action !== "none" || metaRes.updated) {
    console.log(
      `[migrate] ${repo.name}: branch=${branchRes.action}, metaUpdated=${metaRes.updated}`,
    );
  }
}

async function main(): Promise<void> {
  const args = parseArgs(Deno.args, {
    boolean: ["dry-run", "only-master-default"],
    string: [
      "limit",
      "offset",
      "concurrency",
      "min-rate-remaining",
      "slugs",
      "exclude",
    ],
    default: {
      "dry-run": false,
      "only-master-default": false,
      limit: "0",
      offset: "0",
      concurrency: "4",
      "min-rate-remaining": "500",
      slugs: "",
      exclude: "",
    },
  });

  const dryRun = Boolean(args["dry-run"]);
  const onlyMasterDefault = Boolean(args["only-master-default"]);
  const limit = Math.max(0, Number.parseInt(String(args.limit), 10) || 0);
  const offset = Math.max(0, Number.parseInt(String(args.offset), 10) || 0);
  const concurrency = Math.max(
    1,
    Math.min(10, Number.parseInt(String(args.concurrency), 10) || 4),
  );
  const minRateRemaining = Math.max(
    0,
    Number.parseInt(String(args["min-rate-remaining"]), 10) || 500,
  );

  const gh = GitHubAppClient.fromEnv(dryRun);
  if (!gh) {
    throw new Error(
      "APP_ID and APP_PRIVATE_KEY environment variables are required.",
    );
  }

  const excluded = new Set(DEFAULT_EXCLUDED_REPOS);
  for (const name of String(args.exclude).split(",")) {
    const trimmed = name.trim().toLowerCase();
    if (trimmed) excluded.add(trimmed);
  }

  const requestedSlugs = String(args.slugs)
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  let repos: GitHubRepo[];
  if (requestedSlugs.length > 0) {
    const fetched = await Promise.all(
      requestedSlugs.map((slug) => gh.getRepo(slug)),
    );
    repos = fetched.filter((r): r is GitHubRepo => r !== null);
  } else {
    console.log(`[migrate] Listing repositories in ${gh.targetOrg}...`);
    repos = await gh.listOrgRepos();
  }

  let candidates = repos
    .filter((r) => !excluded.has(r.name.toLowerCase()) && !r.archived)
    .sort((a, b) => a.name.localeCompare(b.name));

  if (onlyMasterDefault) {
    candidates = candidates.filter((r) => r.default_branch !== "main");
  }

  const totalCandidates = candidates.length;
  const sliced = limit > 0
    ? candidates.slice(offset, offset + limit)
    : candidates.slice(offset);

  console.log(
    `[migrate] Found ${totalCandidates} candidate repo(s); processing ${sliced.length} (offset=${offset}, concurrency=${concurrency}, dryRun=${dryRun}).`,
  );

  const stats: MigrationStats = {
    inspected: 0,
    renamedMaster: 0,
    cleanedMasterOrDefault: 0,
    emptyRepos: 0,
    metadataUpdated: 0,
    failed: 0,
    stoppedForRateLimit: false,
  };

  let cursor = 0;
  const workers = Array.from({ length: concurrency }, async () => {
    while (true) {
      const rate = gh.getRateLimitStatus();
      if (rate.remaining !== null && rate.remaining < minRateRemaining) {
        stats.stoppedForRateLimit = true;
        return;
      }

      const index = cursor++;
      if (index >= sliced.length) return;

      const repo = sliced[index];
      stats.inspected++;
      try {
        await migrateSingleRepo(gh, repo, dryRun, stats);
      } catch (err) {
        stats.failed++;
        const msg = err instanceof Error ? err.message : String(err);
        console.error(`[migrate] FAILED ${repo.name}: ${msg}`);
      }
    }
  });

  await Promise.all(workers);

  const rate = gh.getRateLimitStatus();
  console.log(
    `[migrate] Done: ${
      JSON.stringify({
        ...stats,
        rateLimitRemaining: rate.remaining,
        nextOffset: offset + stats.inspected,
      })
    }`,
  );

  if (stats.stoppedForRateLimit) {
    console.warn(
      `[migrate] Paused early to preserve API quota. Resume with --offset ${
        offset + stats.inspected
      }`,
    );
  }

  if (stats.failed > 0) {
    Deno.exit(1);
  }
}

if (import.meta.main) {
  await main();
}
