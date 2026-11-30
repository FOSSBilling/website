import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { parseEnv } from 'node:util';
import { getGitHubStarCount } from '../src/lib/github.ts';
import { getGitHubLatestStableRelease } from '../src/lib/releases.ts';
import { redirectToStableDownload } from '../src/pages/downloads/stable.ts';

function githubAppEnv() {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { format: 'pem', type: 'pkcs1' },
    publicKeyEncoding: { format: 'pem', type: 'spki' },
  });
  return {
    GITHUB_APP_CLIENT_ID: 'test-client',
    GITHUB_APP_INSTALLATION_ID: '123',
    GITHUB_APP_PRIVATE_KEY: privateKey,
  };
}

test('the example environment uses public GitHub access', async (context) => {
  const env = parseEnv(
    readFileSync(new URL('../.dev.vars.example', import.meta.url), 'utf8'),
  );
  const warn = context.mock.method(console, 'warn', () => {});
  const fetch = context.mock.method(globalThis, 'fetch', async () =>
    Response.json({ stargazers_count: 12 }),
  );

  assert.equal(await getGitHubStarCount(env), 12);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(warn.mock.callCount(), 0);
});

test('token mint failures fall back to public access until the retry delay expires', async (context) => {
  const env = githubAppEnv();
  let now = Date.now();
  let tokenRequests = 0;
  const authorization: (string | null)[] = [];
  context.mock.method(Date, 'now', () => now);
  const warn = context.mock.method(console, 'warn', () => {});
  const fetchGitHub: typeof fetch = async (url, options) => {
    if (String(url).endsWith('/access_tokens')) {
      tokenRequests++;
      if (tokenRequests === 1) {
        return Response.json(
          { message: 'sensitive response' },
          { status: 403 },
        );
      }
      return Response.json({
        token: 'installation-token',
        expires_at: new Date(now + 3_600_000).toISOString(),
      });
    }
    authorization.push(new Headers(options?.headers).get('authorization'));
    return Response.json({ stargazers_count: 12 });
  };
  context.mock.method(globalThis, 'fetch', fetchGitHub);

  assert.equal(await getGitHubStarCount(env), 12);
  assert.equal(await getGitHubStarCount(env), 12);
  assert.equal(tokenRequests, 1);
  assert.equal(warn.mock.callCount(), 1);
  assert.deepEqual(warn.mock.calls[0].arguments, [
    'GitHub App authentication failed',
    'HTTP 403',
  ]);

  now += 30_000;
  assert.equal(await getGitHubStarCount(env), 12);
  assert.equal(tokenRequests, 2);
  assert.deepEqual(authorization, [null, null, 'Bearer installation-token']);
});

const latestReleaseApi =
  'https://api.github.com/repos/FOSSBilling/FOSSBilling/releases/latest';
const releaseZip =
  'https://github.com/FOSSBilling/FOSSBilling/releases/download/0.8.9/FOSSBilling-0.8.9.zip';

function latestRelease() {
  return Response.json({
    tag_name: '0.8.9',
    draft: false,
    prerelease: false,
    assets: [{ browser_download_url: releaseZip }],
  });
}

test('authenticates release requests with a repository-scoped Contents read token', async (context) => {
  const env = githubAppEnv();
  const fetchGitHub: typeof fetch = async (url, options) => {
    if (String(url).endsWith('/access_tokens')) {
      assert.deepEqual(JSON.parse(String(options?.body)), {
        repositories: ['FOSSBilling'],
        permissions: { contents: 'read' },
      });
      return Response.json({
        token: 'release-token',
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
    }

    assert.equal(url, latestReleaseApi);
    assert.equal(options?.redirect, 'manual');
    assert.equal(
      new Headers(options?.headers).get('authorization'),
      'Bearer release-token',
    );
    return latestRelease();
  };
  const fetchMock = context.mock.method(globalThis, 'fetch', fetchGitHub);

  assert.deepEqual(await getGitHubLatestStableRelease(env), {
    version: '0.8.9',
    downloadUrl: releaseZip,
  });
  const download = await redirectToStableDownload(env);
  assert.equal(download.status, 302);
  assert.equal(download.headers.get('Location'), releaseZip);
  assert.equal(fetchMock.mock.callCount(), 3);
});

test('a Contents token mint failure leaves public release and authenticated star lookups available', async (context) => {
  const env = githubAppEnv();
  const warn = context.mock.method(console, 'warn', () => {});
  const permissions: unknown[] = [];
  const fetchGitHub: typeof fetch = async (url, options) => {
    if (String(url).endsWith('/access_tokens')) {
      const { permissions: requested } = JSON.parse(String(options?.body));
      permissions.push(requested);
      if (requested.contents) return new Response(null, { status: 403 });
      return Response.json({
        token: 'metadata-token',
        expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      });
    }

    const authorization = new Headers(options?.headers).get('authorization');
    if (url === latestReleaseApi) {
      assert.equal(authorization, null);
      return latestRelease();
    }
    assert.equal(url, 'https://api.github.com/repos/FOSSBilling/FOSSBilling');
    assert.equal(authorization, 'Bearer metadata-token');
    return Response.json({ stargazers_count: 12 });
  };
  context.mock.method(globalThis, 'fetch', fetchGitHub);

  assert.equal(
    (await getGitHubLatestStableRelease(env))?.downloadUrl,
    releaseZip,
  );
  assert.equal(await getGitHubStarCount(env), 12);
  assert.equal(
    (await getGitHubLatestStableRelease(env))?.downloadUrl,
    releaseZip,
  );
  assert.deepEqual(permissions, [{ contents: 'read' }, { metadata: 'read' }]);
  assert.equal(warn.mock.callCount(), 1);
});
