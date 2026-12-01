import { assertEquals, assertGreater } from "@std/assert";
import { ensureDir } from "@std/fs";
import { join } from "@std/path";
import { GitHubAppClient, type GitHubRepo } from "../src/github-app.ts";
import {
  deduplicateSlugs,
  diffMissingTags,
  filterOversizedFiles,
  partitionIntoShards,
} from "../src/utils.ts";
import { parseTracChangelog } from "../src/wp-api.ts";

Deno.test("parseTracChangelog extracts slugs and revision bounds", () => {
  const sample = `
2026-11-26  author1

\t* [3200105] akismet/trunk/akismet.php: Fix edge case
\t* [3200104] woocommerce/tags/9.4.1/readme.txt: Tag 9.4.1
\t* [3200103] akismet/trunk/readme.txt: Bump tested up to
\t* [3200100] old-plugin/trunk/index.php: Should be ignored below minExclusiveRev
`;

  const parsed = parseTracChangelog(sample, 3200100);
  assertEquals(parsed.latestRev, 3200105);
  assertEquals(parsed.oldestRev, 3200100);
  assertEquals(parsed.slugs, ["akismet", "woocommerce"]);
});

Deno.test("deduplicateSlugs normalizes, validates, and deduplicates", () => {
  const result = deduplicateSlugs([
    ["akismet", "Akismet", "invalid slug!", ""],
    ["woocommerce", "jetpack", "akismet"],
  ]);
  assertEquals(result, ["akismet", "jetpack", "woocommerce"]);
});

Deno.test("diffMissingTags filters existing tags and sorts semver ascending", () => {
  const svnTags = ["1.10.0/", "1.2.0/", "1.0.0", "2.0.0-beta.1", "2.0.0"];
  const gitTags = ["1.0.0"];
  const missing = diffMissingTags(svnTags, gitTags);
  assertEquals(missing, ["1.2.0", "1.10.0", "2.0.0-beta.1", "2.0.0"]);
});

Deno.test("filterOversizedFiles removes files exceeding threshold and keeps smaller files", async () => {
  const tempDir = await Deno.makeTempDir({ prefix: "wp-filter-test-" });
  try {
    const subDir = join(tempDir, "assets");
    await ensureDir(subDir);

    const smallFile = join(tempDir, "readme.txt");
    const largeFile = join(subDir, "bundle.bin");

    await Deno.writeFile(smallFile, new Uint8Array(128));
    await Deno.writeFile(largeFile, new Uint8Array(2048));

    const removed = await filterOversizedFiles(tempDir, "tags/1.0.0", 1024);
    assertEquals(removed.length, 1);
    assertEquals(removed[0].path, "assets/bundle.bin");
    assertGreater(removed[0].sizeBytes, 1024);

    // Small file must remain; large file must be deleted
    const smallStat = await Deno.stat(smallFile);
    assertEquals(smallStat.size, 128);

    let largeExists = true;
    try {
      await Deno.stat(largeFile);
    } catch (err) {
      if (err instanceof Deno.errors.NotFound) {
        largeExists = false;
      } else {
        throw err;
      }
    }
    assertEquals(largeExists, false);
  } finally {
    await Deno.remove(tempDir, { recursive: true });
  }
});

Deno.test("partitionIntoShards distributes items across up to maxShards non-empty shards", () => {
  assertEquals(partitionIntoShards([], 6), []);
  assertEquals(partitionIntoShards(["a", "b"], 6), [["a"], ["b"]]);
  assertEquals(partitionIntoShards(["a", "b", "c", "d", "e"], 2), [
    ["a", "c", "e"],
    ["b", "d"],
  ]);
});

Deno.test("deduplicateSlugs preserves priority order when preserveOrder is true", () => {
  const result = deduplicateSlugs(
    [
      ["zebra", "alpha"],
      ["alpha", "beta"],
      ["gamma", "zebra"],
    ],
    { preserveOrder: true },
  );
  assertEquals(result, ["zebra", "alpha", "beta", "gamma"]);
});

async function createTestAppClient(): Promise<GitHubAppClient> {
  const keyPair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const pkcs8 = new Uint8Array(
    await crypto.subtle.exportKey("pkcs8", keyPair.privateKey),
  );
  let binary = "";
  for (const byte of pkcs8) {
    binary += String.fromCharCode(byte);
  }
  const pem = `-----BEGIN PRIVATE KEY-----\n${
    btoa(binary)
  }\n-----END PRIVATE KEY-----`;
  return new GitHubAppClient({
    appId: "12345",
    privateKeyPem: pem,
    targetOrg: "WPPlugins",
  });
}

Deno.test("GitHubAppClient.migrateMasterToMain renames master-only repo to main", async () => {
  const client = await createTestAppClient();
  const calls: string[] = [];
  const origFetch = globalThis.fetch;

  globalThis.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url}`);

    if (url.endsWith("/orgs/WPPlugins/installation")) {
      return Promise.resolve(
        new Response(JSON.stringify({ id: 99 }), { status: 200 }),
      );
    }
    if (url.endsWith("/app/installations/99/access_tokens")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            token: "test-token",
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          }),
          { status: 201 },
        ),
      );
    }
    if (url.endsWith("/repos/WPPlugins/akismet/branches/main")) {
      return Promise.resolve(new Response("Not Found", { status: 404 }));
    }
    if (url.endsWith("/repos/WPPlugins/akismet/branches/master")) {
      return Promise.resolve(
        new Response(JSON.stringify({ name: "master" }), { status: 200 }),
      );
    }
    if (url.endsWith("/repos/WPPlugins/akismet/branches/master/rename")) {
      return Promise.resolve(
        new Response(JSON.stringify({ name: "main" }), { status: 201 }),
      );
    }
    return Promise.resolve(new Response("Unexpected", { status: 500 }));
  };

  try {
    const res = await client.migrateMasterToMain("akismet", "master");
    assertEquals(res, {
      action: "renamed",
      defaultBranch: "main",
      deletedMaster: true,
    });
    assertEquals(
      calls.some((c) =>
        c ===
          "POST https://api.github.com/repos/WPPlugins/akismet/branches/master/rename"
      ),
      true,
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

Deno.test("GitHubAppClient.migrateMasterToMain cleans leftover master and updates default_branch", async () => {
  const client = await createTestAppClient();
  const calls: string[] = [];
  const origFetch = globalThis.fetch;

  globalThis.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url}`);

    if (url.endsWith("/orgs/WPPlugins/installation")) {
      return Promise.resolve(
        new Response(JSON.stringify({ id: 99 }), { status: 200 }),
      );
    }
    if (url.endsWith("/app/installations/99/access_tokens")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            token: "test-token",
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          }),
          { status: 201 },
        ),
      );
    }
    if (
      url.endsWith("/repos/WPPlugins/jetpack/branches/main") ||
      url.endsWith("/repos/WPPlugins/jetpack/branches/master")
    ) {
      return Promise.resolve(
        new Response(JSON.stringify({ name: "ok" }), { status: 200 }),
      );
    }
    if (method === "PATCH" && url.endsWith("/repos/WPPlugins/jetpack")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({ id: 1, name: "jetpack", default_branch: "main" }),
          { status: 200 },
        ),
      );
    }
    if (
      method === "DELETE" &&
      url.endsWith("/repos/WPPlugins/jetpack/git/refs/heads/master")
    ) {
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    return Promise.resolve(new Response("Unexpected", { status: 500 }));
  };

  try {
    const res = await client.migrateMasterToMain("jetpack", "master");
    assertEquals(res, {
      action: "cleaned",
      defaultBranch: "main",
      deletedMaster: true,
    });
    assertEquals(
      calls.includes(
        "PATCH https://api.github.com/repos/WPPlugins/jetpack",
      ),
      true,
    );
    assertEquals(
      calls.includes(
        "DELETE https://api.github.com/repos/WPPlugins/jetpack/git/refs/heads/master",
      ),
      true,
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

Deno.test("GitHubAppClient.syncExistingRepoMetadata updates stale metadata and topics", async () => {
  const client = await createTestAppClient();
  const calls: string[] = [];
  const origFetch = globalThis.fetch;

  const repo: GitHubRepo = {
    id: 1,
    name: "akismet",
    full_name: "WPPlugins/akismet",
    description: "Old desc",
    homepage: "",
    default_branch: "main",
    clone_url: "https://github.com/WPPlugins/akismet.git",
    topics: [],
  };

  globalThis.fetch = (input, init) => {
    const url = typeof input === "string" ? input : input.toString();
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url}`);

    if (url.endsWith("/orgs/WPPlugins/installation")) {
      return Promise.resolve(
        new Response(JSON.stringify({ id: 99 }), { status: 200 }),
      );
    }
    if (url.endsWith("/app/installations/99/access_tokens")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            token: "test-token",
            expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          }),
          { status: 201 },
        ),
      );
    }
    if (method === "PATCH" && url.endsWith("/repos/WPPlugins/akismet")) {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            ...repo,
            description: "New desc",
            homepage: "https://wordpress.org/plugins/akismet/",
          }),
          { status: 200 },
        ),
      );
    }
    if (method === "PUT" && url.endsWith("/repos/WPPlugins/akismet/topics")) {
      return Promise.resolve(
        new Response(JSON.stringify({ names: ["wordpress-plugin"] }), {
          status: 200,
        }),
      );
    }
    return Promise.resolve(new Response("Unexpected", { status: 500 }));
  };

  try {
    const res = await client.syncExistingRepoMetadata(repo, {
      description: "New desc",
      homepage: "https://wordpress.org/plugins/akismet/",
    });
    assertEquals(res.updated, true);
    assertEquals(res.repo.description, "New desc");
    assertEquals(
      calls.includes(
        "PUT https://api.github.com/repos/WPPlugins/akismet/topics",
      ),
      true,
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});
