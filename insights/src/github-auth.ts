/**
 * Standalone GitHub auth & rate-limit-aware REST helper for WPPlugins/insights.
 * Supports either a dedicated PAT (`INSIGHTS_TOKEN`) or a GitHub App
 * (`INSIGHTS_APP_ID` / `INSIGHTS_APP_PRIVATE_KEY`, falling back to `APP_ID` / `APP_PRIVATE_KEY`).
 */

const GITHUB_API_BASE = "https://api.github.com";

export interface RateLimitInfo {
  limit: number | null;
  remaining: number | null;
  reset: number | null;
}

function base64UrlEncode(input: Uint8Array | string): string {
  const bytes = typeof input === "string"
    ? new TextEncoder().encode(input)
    : input;
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function derLength(len: number): Uint8Array {
  if (len < 0x80) return new Uint8Array([len]);
  const bytes: number[] = [];
  let temp = len;
  while (temp > 0) {
    bytes.unshift(temp & 0xff);
    temp >>= 8;
  }
  return new Uint8Array([0x80 | bytes.length, ...bytes]);
}

function derWrap(tag: number, payload: Uint8Array): Uint8Array {
  const lenBytes = derLength(payload.length);
  const out = new Uint8Array(1 + lenBytes.length + payload.length);
  out[0] = tag;
  out.set(lenBytes, 1);
  out.set(payload, 1 + lenBytes.length);
  return out;
}

function wrapPkcs1InPkcs8(pkcs1Der: Uint8Array): Uint8Array {
  const rsaOid = new Uint8Array([
    0x06,
    0x09,
    0x2a,
    0x86,
    0x48,
    0x86,
    0xf7,
    0x0d,
    0x01,
    0x01,
    0x01,
    0x05,
    0x00,
  ]);
  const algId = derWrap(0x30, rsaOid);
  const version = new Uint8Array([0x02, 0x01, 0x00]);
  const privateKeyOctet = derWrap(0x04, pkcs1Der);

  const seqBody = new Uint8Array(
    version.length + algId.length + privateKeyOctet.length,
  );
  seqBody.set(version, 0);
  seqBody.set(algId, version.length);
  seqBody.set(privateKeyOctet, version.length + algId.length);
  return derWrap(0x30, seqBody);
}

async function importPrivateKey(pem: string): Promise<CryptoKey> {
  const normalized = pem.replace(/\\n/g, "\n").trim();
  const isPkcs1 = normalized.includes("BEGIN RSA PRIVATE KEY");
  const base64Body = normalized
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");

  if (!base64Body) {
    throw new Error("GitHub App private key PEM is empty or malformed.");
  }

  const binaryStr = atob(base64Body);
  const derBytes = new Uint8Array(binaryStr.length);
  for (let i = 0; i < binaryStr.length; i++) {
    derBytes[i] = binaryStr.charCodeAt(i);
  }

  const pkcs8Bytes = isPkcs1 ? wrapPkcs1InPkcs8(derBytes) : derBytes;
  const keyBuffer = new ArrayBuffer(pkcs8Bytes.byteLength);
  new Uint8Array(keyBuffer).set(pkcs8Bytes);

  return await crypto.subtle.importKey(
    "pkcs8",
    keyBuffer,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
}

async function createAppJwt(
  appId: string,
  privateKeyPem: string,
): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64UrlEncode(
    JSON.stringify({ iat: now - 60, exp: now + 9 * 60, iss: appId }),
  );
  const signingInput = `${header}.${payload}`;
  const key = await importPrivateKey(privateKeyPem);
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    key,
    new TextEncoder().encode(signingInput),
  );
  return `${signingInput}.${base64UrlEncode(new Uint8Array(signature))}`;
}

export class InsightsGitHubClient {
  readonly targetOrg: string;
  private readonly staticToken: string | null;
  private readonly appId: string | null;
  private readonly privateKeyPem: string | null;

  private cachedToken: string | null = null;
  private tokenExpiresAtMs = 0;
  private rateLimit: RateLimitInfo = {
    limit: null,
    remaining: null,
    reset: null,
  };

  private constructor(options: {
    targetOrg: string;
    staticToken?: string;
    appId?: string;
    privateKeyPem?: string;
  }) {
    this.targetOrg = options.targetOrg;
    this.staticToken = options.staticToken ?? null;
    this.appId = options.appId ?? null;
    this.privateKeyPem = options.privateKeyPem ?? null;
  }

  static fromEnv(): InsightsGitHubClient {
    const targetOrg = Deno.env.get("TARGET_ORG")?.trim() || "WPPlugins";
    const insightsToken = Deno.env.get("INSIGHTS_TOKEN")?.trim();
    if (insightsToken) {
      return new InsightsGitHubClient({
        targetOrg,
        staticToken: insightsToken,
      });
    }

    const appId = (
      Deno.env.get("INSIGHTS_APP_ID") ?? Deno.env.get("APP_ID") ?? ""
    ).trim();
    const privateKeyPem = (
      Deno.env.get("INSIGHTS_APP_PRIVATE_KEY") ??
        Deno.env.get("APP_PRIVATE_KEY") ??
        ""
    ).trim();

    if (!appId || !privateKeyPem) {
      throw new Error(
        "Set INSIGHTS_TOKEN or INSIGHTS_APP_ID + INSIGHTS_APP_PRIVATE_KEY (or APP_ID + APP_PRIVATE_KEY).",
      );
    }

    return new InsightsGitHubClient({ targetOrg, appId, privateKeyPem });
  }

  getRateLimit(): RateLimitInfo {
    return { ...this.rateLimit };
  }

  private async getToken(): Promise<string> {
    if (this.staticToken) {
      return this.staticToken;
    }

    if (this.cachedToken && Date.now() < this.tokenExpiresAtMs - 60_000) {
      return this.cachedToken;
    }

    const jwt = await createAppJwt(this.appId!, this.privateKeyPem!);
    const inst = await this.rawGet<{ id: number }>(
      `/orgs/${encodeURIComponent(this.targetOrg)}/installation`,
      jwt,
    );
    if (!inst) {
      throw new Error(
        `GitHub App installation not found for org ${this.targetOrg}.`,
      );
    }
    const resp = await fetch(
      `${GITHUB_API_BASE}/app/installations/${inst.id}/access_tokens`,
      {
        method: "POST",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${jwt}`,
          "User-Agent": "WPPlugins-Insights/1.0",
          "X-GitHub-Api-Version": "2022-11-28",
        },
      },
    );
    if (!resp.ok) {
      throw new Error(
        `Failed to mint installation token (${resp.status}): ${await resp
          .text()}`,
      );
    }
    const tokenData = (await resp.json()) as {
      token: string;
      expires_at: string;
    };
    this.cachedToken = tokenData.token;
    this.tokenExpiresAtMs = Date.parse(tokenData.expires_at);
    return tokenData.token;
  }

  private async rawGet<T>(
    path: string,
    bearer: string,
    allowForbidden = false,
  ): Promise<T | null> {
    const url = path.startsWith("http") ? path : `${GITHUB_API_BASE}${path}`;
    for (let attempt = 0; attempt < 4; attempt++) {
      const resp = await fetch(url, {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${bearer}`,
          "User-Agent": "WPPlugins-Insights/1.0",
          "X-GitHub-Api-Version": "2022-11-28",
        },
      });

      const limitHeader = resp.headers.get("X-RateLimit-Limit");
      const remainingHeader = resp.headers.get("X-RateLimit-Remaining");
      const resetHeader = resp.headers.get("X-RateLimit-Reset");
      if (limitHeader || remainingHeader || resetHeader) {
        this.rateLimit = {
          limit: limitHeader ? Number(limitHeader) : this.rateLimit.limit,
          remaining: remainingHeader
            ? Number(remainingHeader)
            : this.rateLimit.remaining,
          reset: resetHeader ? Number(resetHeader) : this.rateLimit.reset,
        };
      }

      if (resp.status === 404 || (allowForbidden && resp.status === 403)) {
        await resp.body?.cancel();
        return null;
      }

      if (resp.status === 429 || resp.status >= 500) {
        await resp.body?.cancel();
        const retryAfter = Number(resp.headers.get("Retry-After") ?? "0");
        const waitMs = retryAfter > 0
          ? retryAfter * 1000
          : Math.min(30_000, 1000 * 2 ** attempt);
        await new Promise((r) => setTimeout(r, waitMs));
        continue;
      }

      if (!resp.ok) {
        throw new Error(
          `GitHub API GET ${path} failed (${resp.status}): ${await resp
            .text()}`,
        );
      }

      return (await resp.json()) as T;
    }

    throw new Error(`GitHub API GET ${path} exhausted retries.`);
  }

  async get<T>(path: string, allowForbidden = false): Promise<T | null> {
    const token = await this.getToken();
    return await this.rawGet<T>(path, token, allowForbidden);
  }
}
