import { readFile, writeFile, mkdir, chmod } from "node:fs/promises";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";

export const DEFAULT_API_VERSION = "202608";

const TOKEN_URL = "https://www.linkedin.com/oauth/v2/accessToken";
/** Mint a new access token this long before the stored one expires. */
const REFRESH_MARGIN_MS = 5 * 60 * 1000;

let cachedToken: StoredToken | undefined;
let refreshInFlight: Promise<StoredToken> | undefined;

export interface StoredToken {
  access_token: string;
  expires_at?: number;
  refresh_token?: string;
  refresh_token_expires_at?: number;
  scope?: string;
}

export function tokenFilePath(): string {
  return (
    process.env.LINKEDIN_TOKEN_FILE ||
    join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "linkedin-mcp", "token.json")
  );
}

export async function loadStoredToken(): Promise<StoredToken | undefined> {
  try {
    return JSON.parse(await readFile(tokenFilePath(), "utf8")) as StoredToken;
  } catch {
    return undefined;
  }
}

export async function saveStoredToken(token: StoredToken): Promise<string> {
  const file = tokenFilePath();
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, JSON.stringify(token, null, 2), { mode: 0o600 });
  await chmod(file, 0o600);
  return file;
}

export function httpTokenFilePath(): string {
  return join(dirname(tokenFilePath()), "http-token");
}

/**
 * Secret protecting the HTTP endpoint: MCP_AUTH_TOKEN, else a random token persisted next to
 * the LinkedIn token so the connector URL stays stable across restarts.
 */
export async function loadOrCreateHttpToken({ rotate = false } = {}): Promise<string> {
  const fromEnv = process.env.MCP_AUTH_TOKEN?.trim();
  if (fromEnv) return fromEnv;

  const file = httpTokenFilePath();
  if (!rotate) {
    try {
      const existing = (await readFile(file, "utf8")).trim();
      if (existing) return existing;
    } catch {
      // create below
    }
  }
  const token = randomBytes(24).toString("base64url");
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, token, { mode: 0o600 });
  await chmod(file, 0o600);
  return token;
}

/**
 * Mints a fresh access token from a refresh token.
 *
 * LinkedIn rotates the refresh token on every call, but the rotated value does not reset the
 * 365-day clock and the original keeps working — measured against /oauth/v2/accessToken on
 * 2026-12-13. So the refresh token we were given is kept as-is and the rotated one discarded;
 * there is nothing to gain by persisting it and one more moving part if we do.
 */
async function mintFromRefreshToken(refreshToken: string): Promise<StoredToken> {
  const clientId = process.env.LINKEDIN_CLIENT_ID?.trim();
  const clientSecret = process.env.LINKEDIN_CLIENT_SECRET?.trim();
  if (!clientId || !clientSecret) {
    throw new Error(
      "A refresh token is available but LINKEDIN_CLIENT_ID / LINKEDIN_CLIENT_SECRET are not set, so no access token can be minted.",
    );
  }

  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: clientId,
      client_secret: clientSecret,
    }),
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok || !data.access_token) {
    throw new Error(
      `Refreshing the LinkedIn access token failed (${res.status}): ${JSON.stringify(data)}. ` +
        "If the refresh token has expired (365 days), a browser re-authorization is the only recovery.",
    );
  }

  const now = Date.now();
  return {
    access_token: data.access_token,
    expires_at: data.expires_in ? now + data.expires_in * 1000 : undefined,
    refresh_token: refreshToken,
    scope: data.scope,
  };
}

function expiringSoon(token: StoredToken): boolean {
  return token.expires_at !== undefined && token.expires_at - REFRESH_MARGIN_MS < Date.now();
}

/**
 * Resolves the access token: env var first, then the token file written by `linkedin-mcp auth`,
 * minting a new one from the refresh token when the stored one is missing or about to expire.
 *
 * The refresh path is what makes an unattended deployment possible: `auth` needs a browser, which
 * a headless host does not have, so without it the server stops working after 60 days.
 */
export async function resolveAccessToken(): Promise<string> {
  const fromEnv = process.env.LINKEDIN_ACCESS_TOKEN?.trim();
  if (fromEnv) return fromEnv;

  if (!cachedToken) cachedToken = await loadStoredToken();
  if (cachedToken?.access_token && !expiringSoon(cachedToken)) return cachedToken.access_token;

  const refreshToken = process.env.LINKEDIN_REFRESH_TOKEN?.trim() || cachedToken?.refresh_token;
  if (!refreshToken) {
    if (!cachedToken?.access_token) {
      throw new Error(
        "No LinkedIn access token found. Set LINKEDIN_ACCESS_TOKEN or LINKEDIN_REFRESH_TOKEN, or run `npx linkedin-mcp auth` once.",
      );
    }
    throw new Error(
      `The stored LinkedIn access token expired on ${new Date(cachedToken.expires_at!).toISOString()} and no refresh token is available. Run \`npx linkedin-mcp auth\` again.`,
    );
  }

  // One mint at a time: concurrent tool calls share the in-flight request rather than racing.
  refreshInFlight ??= mintFromRefreshToken(refreshToken)
    .then(async (token) => {
      cachedToken = token;
      try {
        await saveStoredToken(token);
      } catch (err) {
        // A read-only token file is survivable - the token lives in memory until the next restart.
        console.error(`linkedin-mcp: could not persist the refreshed token: ${err instanceof Error ? err.message : err}`);
      }
      return token;
    })
    .finally(() => {
      refreshInFlight = undefined;
    });

  return (await refreshInFlight).access_token;
}
