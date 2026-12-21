import { beforeEach, describe, expect, it } from 'bun:test';
import { auth } from '@repo/auth';
import { db, session } from '@repo/db';
import { eq } from 'drizzle-orm';
import { app } from '#tests/helpers/app';
import { signUpTestUser } from '#tests/helpers/auth';
import { resetDb } from '#tests/helpers/db';
import {
  connectMcpClientTokens,
  exchangeMcpCode,
  refreshMcpToken,
  registerMcpClient,
} from '#tests/helpers/mcp';

async function connect() {
  const ana = await signUpTestUser({ team: false });
  const clientId = await registerMcpClient();
  const tokens = await connectMcpClientTokens(ana.cookie, clientId, 'openid offline_access');
  return { ana, clientId, refreshToken: tokens.refresh_token! };
}

async function refresh(clientId: string, refreshToken: string) {
  const res = await refreshMcpToken(clientId, refreshToken);
  expect(res.status).toBe(200);
  return (await res.json()) as { access_token: string; refresh_token: string };
}

const expireSession = (userId: string) =>
  db
    .update(session)
    .set({ expiresAt: new Date(Date.now() - 1000) })
    .where(eq(session.userId, userId));

async function signInAgain(email: string) {
  const res = await auth.api.signInEmail({
    body: { email, password: 'test-password-123' },
    asResponse: true,
  });
  return res.headers
    .getSetCookie()
    .map((c) => c.split(';')[0])
    .join('; ');
}

// Authorizing without a resource gives an opaque token instead of a JWT.
async function opaqueToken(cookie: string, clientId: string) {
  const authorize = await app.handle(
    new Request(
      `http://localhost/api/auth/oauth2/authorize?${new URLSearchParams({
        response_type: 'code',
        client_id: clientId,
        redirect_uri: 'https://client.example.com/callback',
        // The S256 of the verifier exchangeMcpCode sends.
        code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
        code_challenge_method: 'S256',
        scope: 'openid offline_access',
        state: 'st',
      })}`,
      { headers: { cookie } },
    ),
  );
  const code = new URL(authorize.headers.get('location') ?? '').searchParams.get('code') ?? '';
  const res = await exchangeMcpCode(clientId, code);
  expect(res.status).toBe(200);
  return ((await res.json()) as { access_token: string }).access_token;
}

async function userinfoStatus(token: string) {
  const res = await app.handle(
    new Request('http://localhost/api/auth/oauth2/userinfo', {
      headers: { authorization: `Bearer ${token}` },
    }),
  );
  return res.status;
}

async function mcpStatus(token: string) {
  const res = await app.handle(
    new Request('http://localhost/mcp', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }),
  );
  return res.status;
}

describe('MCP OAuth refresh and revocation', () => {
  beforeEach(resetDb);

  it('ends a refreshed token when its session expires, until the next refresh', async () => {
    const { ana, clientId, refreshToken } = await connect();
    const first = await refresh(clientId, refreshToken);
    expect(await mcpStatus(first.access_token)).toBe(200);

    await expireSession(ana.userId);
    expect(await mcpStatus(first.access_token)).toBe(401);

    const second = await refresh(clientId, first.refresh_token);
    expect(await mcpStatus(second.access_token)).toBe(200);
    expect(await mcpStatus(first.access_token)).toBe(401);
  });

  it('ends a token refreshed after the session expired when the client is disconnected', async () => {
    const { ana, clientId, refreshToken } = await connect();
    await expireSession(ana.userId);
    const refreshed = await refresh(clientId, refreshToken);
    expect(await mcpStatus(refreshed.access_token)).toBe(200);

    const cookie = await signInAgain(ana.email);
    const res = await app.handle(
      new Request(`http://localhost/account/connected-apps/${clientId}`, {
        method: 'DELETE',
        headers: { cookie },
      }),
    );
    expect(res.status).toBe(204);

    expect(await mcpStatus(refreshed.access_token)).toBe(401);
    const again = await refreshMcpToken(clientId, refreshed.refresh_token);
    expect(again.status).toBe(400);
    expect(await again.json()).toMatchObject({ error: 'invalid_grant' });
  });
  it('leaves the other tokens of the expired session ended', async () => {
    const { ana, clientId, refreshToken } = await connect();
    const opaque = await opaqueToken(ana.cookie, clientId);
    expect(await userinfoStatus(opaque)).toBe(200);
    await expireSession(ana.userId);
    expect(await userinfoStatus(opaque)).toBe(401);

    await refresh(clientId, refreshToken);

    expect(await userinfoStatus(opaque)).toBe(401);
  });
});
