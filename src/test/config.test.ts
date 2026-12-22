import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The token file has to be set before config.js is imported: tokenFilePath() is read lazily,
// but the module caches the token it resolves, so the whole file shares one refresh cycle.
const dir = await mkdtemp(join(tmpdir(), "linkedin-mcp-test-"));
const tokenFile = join(dir, "token.json");
process.env.LINKEDIN_TOKEN_FILE = tokenFile;
process.env.LINKEDIN_CLIENT_ID = "client-id";
process.env.LINKEDIN_CLIENT_SECRET = "client-secret";
delete process.env.LINKEDIN_ACCESS_TOKEN;
delete process.env.LINKEDIN_REFRESH_TOKEN;

await writeFile(
  tokenFile,
  JSON.stringify({
    access_token: "expired-token",
    expires_at: Date.now() - 1000,
    refresh_token: "original-refresh-token",
  }),
);

const { resolveAccessToken } = await import("../config.js");

const calls: Array<{ url: string; body: URLSearchParams }> = [];
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: any, init: any) => {
  calls.push({ url: String(input), body: new URLSearchParams(String(init?.body ?? "")) });
  return Response.json({
    access_token: "fresh-token",
    expires_in: 5184000,
    // LinkedIn rotates this on every refresh; the server is expected to ignore the new value.
    refresh_token: "rotated-refresh-token",
    scope: "w_organization_social",
  });
}) as typeof fetch;

test("an expired token is refreshed from the refresh token", async () => {
  assert.equal(await resolveAccessToken(), "fresh-token");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://www.linkedin.com/oauth/v2/accessToken");
  assert.equal(calls[0].body.get("grant_type"), "refresh_token");
  assert.equal(calls[0].body.get("refresh_token"), "original-refresh-token");
  assert.equal(calls[0].body.get("client_id"), "client-id");
});

test("the refreshed token is persisted, keeping the original refresh token", async () => {
  const stored = JSON.parse(await readFile(tokenFile, "utf8"));
  assert.equal(stored.access_token, "fresh-token");
  assert.equal(stored.refresh_token, "original-refresh-token");
  assert.ok(stored.expires_at > Date.now());
});

test("a live token is served from memory without another round trip", async () => {
  assert.equal(await resolveAccessToken(), "fresh-token");
  assert.equal(calls.length, 1);
  globalThis.fetch = realFetch;
});

test("LINKEDIN_ACCESS_TOKEN still wins over everything", async () => {
  process.env.LINKEDIN_ACCESS_TOKEN = "env-token";
  assert.equal(await resolveAccessToken(), "env-token");
  delete process.env.LINKEDIN_ACCESS_TOKEN;
});
