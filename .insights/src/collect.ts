import { InsightsGitHubClient } from "./github-auth.ts";

interface OrgRepoApi {
  name: string;
  description: string | null;
  homepage: string | null;
  default_branch: string;
  stargazers_count: number;
  forks_count: number;
  watchers_count: number;
  open_issues_count: number;
  size: number;
  pushed_at: string | null;
  archived: boolean;
  topics?: string[];
}

interface TrafficSeriesResponse {
  count: number;
  uniques: number;
  views?: Array<{ timestamp: string; count: number; uniques: number }>;
  clones?: Array<{ timestamp: string; count: number; uniques: number }>;
}

interface PopularItem {
  referrer?: string;
  path?: string;
  title?: string;
  count: number;
  uniques: number;
}

interface DailyTrafficBucket {
  count: number;
  uniques: number;
}

interface RepoTrafficStore {
  last_synced_at: string;
  daily_views: Record<string, DailyTrafficBucket>;
  daily_clones: Record<string, DailyTrafficBucket>;
  top_referrers: Array<{ referrer: string; count: number; uniques: number }>;
  top_paths: Array<{ path: string; count: number; uniques: number }>;
}

interface TrafficStateFile {
  repos: Record<string, RepoTrafficStore>;
}

interface RepoInsightRecord {
  name: string;
  default_branch: string;
  stars: number;
  forks: number;
  open_issues: number;
  size_kb: number;
  pushed_at: string | null;
  has_description: boolean;
  has_homepage: boolean;
  views_14d: number;
  uniques_14d: number;
  views_total_recorded: number;
  clones_14d: number;
  clones_total_recorded: number;
  last_traffic_sync_at: string | null;
}

const EXCLUDED_REPOS = new Set(["mirror-orchestrator", ".github", ".insights"]);

function parseFlags(args: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("--")) continue;
    const key = arg.slice(2);
    const next = args[i + 1];
    if (!next || next.startsWith("--")) {
      out[key] = true;
    } else {
      out[key] = next;
      i++;
    }
  }
  return out;
}

async function readJson<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await Deno.readTextFile(path)) as T;
  } catch (err) {
    if (err instanceof Deno.errors.NotFound) return fallback;
    throw err;
  }
}

async function writeJson(path: string, data: unknown): Promise<void> {
  const slashIdx = path.lastIndexOf("/");
  if (slashIdx > 0) {
    await Deno.mkdir(path.slice(0, slashIdx), { recursive: true });
  }
  await Deno.writeTextFile(path, `${JSON.stringify(data, null, 2)}\n`);
}

function mergeDailySeries(
  existing: Record<string, DailyTrafficBucket>,
  incoming: Array<{ timestamp: string; count: number; uniques: number }>,
): Record<string, DailyTrafficBucket> {
  const merged = { ...existing };
  for (const item of incoming) {
    const day = item.timestamp.slice(0, 10);
    merged[day] = { count: item.count, uniques: item.uniques };
  }
  return merged;
}

function sumRecentDays(
  daily: Record<string, DailyTrafficBucket>,
  days: number,
): { count: number; uniques: number } {
  const cutoff = new Date(Date.now() - days * 86_400_000)
    .toISOString()
    .slice(0, 10);
  let count = 0;
  let uniques = 0;
  for (const [day, bucket] of Object.entries(daily)) {
    if (day >= cutoff) {
      count += bucket.count;
      uniques += bucket.uniques;
    }
  }
  return { count, uniques };
}

function sumAllDays(daily: Record<string, DailyTrafficBucket>): number {
  let total = 0;
  for (const bucket of Object.values(daily)) {
    total += bucket.count;
  }
  return total;
}

async function listAllOrgRepos(
  gh: InsightsGitHubClient,
): Promise<OrgRepoApi[]> {
  const repos: OrgRepoApi[] = [];
  for (let page = 1; page <= 500; page++) {
    const batch = await gh.get<OrgRepoApi[]>(
      `/orgs/${
        encodeURIComponent(gh.targetOrg)
      }/repos?type=all&per_page=100&page=${page}`,
    );
    if (!batch || batch.length === 0) break;
    repos.push(...batch);
    if (batch.length < 100) break;
  }
  return repos;
}

function buildMarkdownReport(summary: {
  generated_at: string;
  org: string;
  total_repos: number;
  main_branch_repos: number;
  master_branch_repos: number;
  total_stars: number;
  total_forks: number;
  views_14d_total: number;
  clones_14d_total: number;
  traffic_repos_covered: number;
  top_by_views_14d: Array<{ name: string; views_14d: number; stars: number }>;
  top_by_stars: Array<{ name: string; stars: number; forks: number }>;
}): string {
  const lines = [
    `# ${summary.org} Organization Insights`,
    "",
    `Updated: \`${summary.generated_at}\``,
    "",
    "| Metric | Value |",
    "| :--- | ---: |",
    `| Total mirrored repos | ${summary.total_repos} |`,
    `| Repos on \`main\` | ${summary.main_branch_repos} |`,
    `| Repos still on \`master\` | ${summary.master_branch_repos} |`,
    `| Total stars | ${summary.total_stars} |`,
    `| Total forks | ${summary.total_forks} |`,
    `| Recorded 14-day views | ${summary.views_14d_total} |`,
    `| Recorded 14-day clones | ${summary.clones_14d_total} |`,
    `| Repos with traffic snapshot | ${summary.traffic_repos_covered} |`,
    "",
    "## Top 15 by 14-Day Views",
    "",
    "| Plugin | 14d Views | Stars |",
    "| :--- | ---: | ---: |",
    ...summary.top_by_views_14d.map((r) =>
      `| [${r.name}](https://github.com/${summary.org}/${r.name}) | ${r.views_14d} | ${r.stars} |`
    ),
    "",
    "## Top 15 by Stars",
    "",
    "| Plugin | Stars | Forks |",
    "| :--- | ---: | ---: |",
    ...summary.top_by_stars.map((r) =>
      `| [${r.name}](https://github.com/${summary.org}/${r.name}) | ${r.stars} | ${r.forks} |`
    ),
    "",
  ];
  return lines.join("\n");
}

async function main(): Promise<void> {
  const flags = parseFlags(Deno.args);
  const dryRun = Boolean(flags["dry-run"]);
  const maxTrafficRepos = Math.max(
    0,
    Number.parseInt(String(flags["max-traffic-repos"] ?? "500"), 10) || 500,
  );
  const refreshDays = Math.max(
    1,
    Number.parseInt(String(flags["refresh-days"] ?? "7"), 10) || 7,
  );
  const minRateRemaining = Math.max(
    0,
    Number.parseInt(String(flags["min-rate-remaining"] ?? "1500"), 10) || 1500,
  );
  const pauseMs = Math.max(
    0,
    Number.parseInt(String(flags["pause-ms"] ?? "75"), 10) || 75,
  );

  const gh = InsightsGitHubClient.fromEnv();
  console.log(`[insights] Fetching repo catalog for ${gh.targetOrg}...`);
  const allRepos = await listAllOrgRepos(gh);
  const pluginRepos = allRepos.filter((r) =>
    !EXCLUDED_REPOS.has(r.name.toLowerCase()) && !r.archived
  );

  const trafficState = await readJson<TrafficStateFile>(
    "data/traffic-state.json",
    { repos: {} },
  );

  const refreshCutoffMs = Date.now() - refreshDays * 86_400_000;
  const trafficQueue = pluginRepos
    .map((repo) => {
      const existing = trafficState.repos[repo.name];
      const lastMs = existing ? Date.parse(existing.last_synced_at) : 0;
      return { repo, lastMs };
    })
    .filter((entry) => entry.lastMs < refreshCutoffMs)
    .sort((a, b) => a.lastMs - b.lastMs)
    .slice(0, maxTrafficRepos);

  console.log(
    `[insights] Catalog: ${pluginRepos.length} repos; queued ${trafficQueue.length} for rolling traffic snapshot (refreshDays=${refreshDays}, minRateRemaining=${minRateRemaining}).`,
  );

  let trafficSynced = 0;
  let stoppedForBudget = false;

  if (!dryRun) {
    for (const { repo } of trafficQueue) {
      const rate = gh.getRateLimit();
      if (rate.remaining !== null && rate.remaining < minRateRemaining) {
        stoppedForBudget = true;
        console.warn(
          `[insights] Stopping traffic loop early (remaining=${rate.remaining} < ${minRateRemaining}).`,
        );
        break;
      }

      const base = `/repos/${encodeURIComponent(gh.targetOrg)}/${
        encodeURIComponent(repo.name)
      }/traffic`;
      const [viewsResp, clonesResp] = await Promise.all([
        gh.get<TrafficSeriesResponse>(`${base}/views`, true),
        gh.get<TrafficSeriesResponse>(`${base}/clones`, true),
      ]);

      const prev: RepoTrafficStore = trafficState.repos[repo.name] ?? {
        last_synced_at: "",
        daily_views: {},
        daily_clones: {},
        top_referrers: [],
        top_paths: [],
      };

      const dailyViews = viewsResp?.views
        ? mergeDailySeries(prev.daily_views, viewsResp.views)
        : prev.daily_views;
      const dailyClones = clonesResp?.clones
        ? mergeDailySeries(prev.daily_clones, clonesResp.clones)
        : prev.daily_clones;

      let topReferrers = prev.top_referrers;
      let topPaths = prev.top_paths;

      // Only query referrers/paths when the repo actually received views to save 50%+ API calls.
      if ((viewsResp?.count ?? 0) > 0) {
        const [refs, paths] = await Promise.all([
          gh.get<PopularItem[]>(`${base}/popular/referrers`, true),
          gh.get<PopularItem[]>(`${base}/popular/paths`, true),
        ]);
        if (refs) {
          topReferrers = refs.map((r) => ({
            referrer: r.referrer ?? "unknown",
            count: r.count,
            uniques: r.uniques,
          }));
        }
        if (paths) {
          topPaths = paths.map((p) => ({
            path: p.path ?? "/",
            count: p.count,
            uniques: p.uniques,
          }));
        }
      }

      trafficState.repos[repo.name] = {
        last_synced_at: new Date().toISOString(),
        daily_views: dailyViews,
        daily_clones: dailyClones,
        top_referrers: topReferrers,
        top_paths: topPaths,
      };
      trafficSynced++;

      if (pauseMs > 0) {
        await new Promise((r) => setTimeout(r, pauseMs));
      }
    }
  }

  const records: RepoInsightRecord[] = pluginRepos.map((repo) => {
    const store = trafficState.repos[repo.name];
    const views14 = store
      ? sumRecentDays(store.daily_views, 14)
      : { count: 0, uniques: 0 };
    const clones14 = store
      ? sumRecentDays(store.daily_clones, 14)
      : { count: 0, uniques: 0 };

    return {
      name: repo.name,
      default_branch: repo.default_branch,
      stars: repo.stargazers_count,
      forks: repo.forks_count,
      open_issues: repo.open_issues_count,
      size_kb: repo.size,
      pushed_at: repo.pushed_at,
      has_description: Boolean(repo.description?.trim()),
      has_homepage: Boolean(repo.homepage?.trim()),
      views_14d: views14.count,
      uniques_14d: views14.uniques,
      views_total_recorded: store ? sumAllDays(store.daily_views) : 0,
      clones_14d: clones14.count,
      clones_total_recorded: store ? sumAllDays(store.daily_clones) : 0,
      last_traffic_sync_at: store?.last_synced_at ?? null,
    };
  });

  const summary = {
    generated_at: new Date().toISOString(),
    org: gh.targetOrg,
    total_repos: records.length,
    main_branch_repos:
      records.filter((r) => r.default_branch === "main").length,
    master_branch_repos:
      records.filter((r) => r.default_branch === "master").length,
    total_stars: records.reduce((s, r) => s + r.stars, 0),
    total_forks: records.reduce((s, r) => s + r.forks, 0),
    views_14d_total: records.reduce((s, r) => s + r.views_14d, 0),
    clones_14d_total: records.reduce((s, r) => s + r.clones_14d, 0),
    traffic_repos_covered:
      records.filter((r) => r.last_traffic_sync_at !== null).length,
    traffic_synced_this_run: trafficSynced,
    stopped_for_budget: stoppedForBudget,
    rate_limit_remaining: gh.getRateLimit().remaining,
    top_by_views_14d: [...records]
      .sort((a, b) => b.views_14d - a.views_14d)
      .slice(0, 15)
      .map((r) => ({ name: r.name, views_14d: r.views_14d, stars: r.stars })),
    top_by_stars: [...records]
      .sort((a, b) => b.stars - a.stars)
      .slice(0, 15)
      .map((r) => ({ name: r.name, stars: r.stars, forks: r.forks })),
  };

  if (dryRun) {
    console.log(JSON.stringify({ dry_run: true, summary }, null, 2));
    return;
  }

  await writeJson("data/traffic-state.json", trafficState);
  await writeJson("data/repos.json", records);
  await writeJson("data/summary.json", summary);
  await Deno.writeTextFile("REPORT.md", buildMarkdownReport(summary));
  console.log(
    `[insights] Complete: trafficSynced=${trafficSynced}, remaining=${summary.rate_limit_remaining}`,
  );
}

if (import.meta.main) {
  await main();
}
