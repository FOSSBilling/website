import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { formatDate } from '../src/lib/format.ts';
import {
  getGitHubLatestStableRelease,
  getLatestStableRelease,
} from '../src/lib/releases.ts';
import type { ReleasePayload } from '../src/lib/releases.ts';
import { redirectToStableDownload } from '../src/pages/downloads/stable.ts';

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});
const version = '0.8.8';
const github = `https://github.com/FOSSBilling/FOSSBilling/releases/download/${version}`;
const versionsApi = 'https://api.fossbilling.net/versions/v1';
const githubLatestApi =
  'https://api.github.com/repos/FOSSBilling/FOSSBilling/releases/latest';
const githubLatestPage =
  'https://github.com/FOSSBilling/FOSSBilling/releases/latest';
const fixture = (
  download_url: string,
  overrides: Partial<ReleasePayload> = {},
): ReleasePayload => ({
  version,
  released_on: '2026-01-01',
  minimum_php_version: '8.2',
  download_url,
  size_bytes: 1024,
  is_prerelease: false,
  ...overrides,
});
function githubRelease(tag: string, ...assetUrls: string[]) {
  return Response.json({
    tag_name: tag,
    draft: false,
    prerelease: false,
    assets: assetUrls.map((browser_download_url) => ({ browser_download_url })),
  });
}

function mockReleaseFetch(
  details: (url: string) => Response,
  latest = () => githubRelease(version, `${github}/FOSSBilling.zip`),
) {
  globalThis.fetch = async (url, options) => {
    if (url === githubLatestApi) {
      assert.equal(options?.redirect, 'manual');
      return latest();
    }
    return details(String(url));
  };
}

function releaseDetails(release: ReleasePayload) {
  return Response.json({ error_code: 0, result: release });
}

function mockReleaseDetails(release: ReleasePayload) {
  mockReleaseFetch(() => releaseDetails(release));
}

const maxMetadataBytes = 1024 * 1024;
const stableRelease = fixture(`${github}/FOSSBilling.zip`);
const expectedStableRelease = {
  ...stableRelease,
  released_on: new Date(stableRelease.released_on),
};

test('cancels an oversized declared body before reading it', async (t) => {
  const logError = t.mock.method(console, 'error', () => {});
  const pull = t.mock.fn((controller: ReadableByteStreamController) => {
    controller.error(new Error('unexpected read'));
  });
  const cancel = t.mock.fn();
  const body = new ReadableStream({
    type: 'bytes',
    pull,
    cancel,
  });
  mockReleaseFetch(
    () =>
      new Response(body, {
        headers: { 'Content-Length': String(maxMetadataBytes + 1) },
      }),
  );

  assert.equal(await getLatestStableRelease({}), null);
  assert.equal(pull.mock.callCount(), 0);
  assert.equal(cancel.mock.callCount(), 1);
  assert.match(String(logError.mock.calls[0].arguments[1]), /byte limit/);
});

function releaseBodyAtByteLimit(): string {
  const json = JSON.stringify({
    error_code: 0,
    result: stableRelease,
    note: 'café',
  });
  return json + ' '.repeat(maxMetadataBytes - Buffer.byteLength(json));
}

test('accepts a release response at the exact decoded-byte limit', async () => {
  mockReleaseFetch(() => new Response(releaseBodyAtByteLimit()));

  assert.deepEqual(await getLatestStableRelease({}), expectedStableRelease);
});

test('uses the decoded byte count when Content-Length describes an encoded body', async () => {
  mockReleaseFetch(
    () =>
      new Response(releaseBodyAtByteLimit(), {
        headers: {
          'Content-Encoding': 'gzip',
          'Content-Length': String(maxMetadataBytes + 1),
        },
      }),
  );

  assert.deepEqual(await getLatestStableRelease({}), expectedStableRelease);
});

for (const declaredLength of [undefined, '1']) {
  const lengthDescription = declaredLength ? 'an understated' : 'no';
  test(`cancels a chunked body one byte over the limit with ${lengthDescription} Content-Length`, async (t) => {
    const logError = t.mock.method(console, 'error', () => {});
    const chunks = [
      new TextEncoder().encode(releaseBodyAtByteLimit()),
      new Uint8Array([0x20]),
    ];
    const cancel = t.mock.fn();
    const body = new ReadableStream({
      type: 'bytes',
      pull(controller) {
        const chunk = chunks.shift();
        assert.ok(chunk, 'read past the byte limit');
        controller.enqueue(chunk);
      },
      cancel,
    });
    mockReleaseFetch(
      () =>
        new Response(body, {
          headers: declaredLength ? { 'Content-Length': declaredLength } : {},
        }),
    );

    assert.equal(await getLatestStableRelease({}), null);
    assert.equal(cancel.mock.callCount(), 1);
    assert.match(String(logError.mock.calls[0].arguments[1]), /byte limit/);
  });
}

const overlongFields = {
  released_on: { released_on: `2026-02-01T00:00:00.${'0'.repeat(44)}Z` },
  minimum_php_version: { minimum_php_version: '8'.repeat(33) },
};

for (const [field, overrides] of Object.entries(overlongFields)) {
  test(`rejects release details with an overlong ${field}`, async () => {
    mockReleaseDetails({ ...stableRelease, ...overrides });
    assert.equal(await getLatestStableRelease({}), null);
  });
}

for (const url of [
  `${github}/FOSSBilling.zip`,
  `${github}/FOSSBilling-${version}.zip`,
  `https://download.fossbilling.org/releases/${version}/FOSSBilling-${version}.zip`,
]) {
  test(`accepts official release asset: ${url}`, async () => {
    const release = fixture(url);
    mockReleaseDetails(release);
    assert.deepEqual(await getLatestStableRelease({}), {
      ...release,
      released_on: new Date(release.released_on),
    });
  });
}

for (const url of [
  `https://github.com/attacker/FOSSBilling/releases/download/${version}/FOSSBilling.zip`,
  `https://github.com/FOSSBilling/attacker/releases/download/${version}/FOSSBilling.zip`,
  `${github}/malware.zip`,
  `${github}/FOSSBilling-9.9.9.zip`,
  'https://github.com/FOSSBilling/FOSSBilling/releases/download/9.9.9/FOSSBilling.zip',
  `${github}/FOSSBilling.zip?download=attacker`,
  `${github}/FOSSBilling.zip#fragment`,
  `${github}/FOSSBilling.zip?`,
  `${github}/FOSSBilling.zip#`,
  `${github.replace('https://', 'https://attacker:password@')}/FOSSBilling.zip`,
  `${github.replace('github.com', 'github.com:8443')}/FOSSBilling.zip`,
  `${github.replace('github.com', 'github.com:443')}/FOSSBilling.zip`,
  `${github.replace('https:', 'http:')}/FOSSBilling.zip`,
  `${github.replace('github.com', 'github.com.attacker.example')}/FOSSBilling.zip`,
  `${github}/../../../../attacker/repo/releases/download/${version}/FOSSBilling.zip`,
  `${github}/%2e%2e/%2e%2e/FOSSBilling.zip`,
  `${github.replace('FOSSBilling/FOSSBilling', 'FOSSBilling%2fFOSSBilling')}/FOSSBilling.zip`,
  `${github.replaceAll('/', '\\')}/FOSSBilling.zip`,
  ` ${github}/FOSSBilling.zip`,
  `${github}/FOSSBilling.zip\n`,
  'https://download.fossbilling.org/FOSSBilling-preview.zip',
  `https://download.fossbilling.org/releases/${version}/evil.zip`,
  'https://download.fossbilling.org/releases/9.9.9/FOSSBilling-9.9.9.zip',
  'not a URL',
]) {
  test(`rejects untrusted release asset: ${JSON.stringify(url)}`, async () => {
    mockReleaseDetails(fixture(url));
    assert.equal(await getLatestStableRelease({}), null);
  });
}

test('rejects matching release details marked as a prerelease', async () => {
  mockReleaseDetails({ ...stableRelease, is_prerelease: true });
  assert.equal(await getLatestStableRelease({}), null);
});

for (const unsafeVersion of [
  '../attacker',
  '.',
  '..',
  '0.8.8/../../attacker',
  '0.8.8%2f..',
  '0.8.8?foo',
  '0.8.8#foo',
  '9'.repeat(65),
]) {
  test(`rejects unsafe GitHub tag: ${unsafeVersion}`, async (t) => {
    t.mock.method(console, 'error', () => {});
    const details = t.mock.fn(() => releaseDetails(stableRelease));
    mockReleaseFetch(details, () =>
      githubRelease(
        unsafeVersion,
        `https://github.com/FOSSBilling/FOSSBilling/releases/download/${unsafeVersion}/FOSSBilling.zip`,
      ),
    );
    assert.equal(await getLatestStableRelease({}), null);
    assert.equal(details.mock.callCount(), 0);
  });
}

test('logs API errors and returns no release', async (t) => {
  const logError = t.mock.method(console, 'error', () => {});
  mockReleaseFetch(() => Response.json({ error_code: 7, result: null }));

  assert.equal(await getLatestStableRelease({}), null);
  assert.equal(logError.mock.callCount(), 1);
  assert.match(
    String(logError.mock.calls[0].arguments[1]),
    /API returned error code: 7/,
  );
});

test('rejects impossible calendar dates and formats valid dates in UTC', async () => {
  mockReleaseDetails({
    ...stableRelease,
    released_on: '2024-02-29T23:30:00-01:00',
  });
  const release = await getLatestStableRelease({});
  assert.ok(release);
  assert.equal(formatDate(release.released_on), '1 March 2024');

  for (const released_on of ['2024-02-31', '2024-02-31T12:00:00Z']) {
    mockReleaseDetails({ ...stableRelease, released_on });
    assert.equal(await getLatestStableRelease({}), null);
  }
});

const current = fixture(
  'https://github.com/FOSSBilling/FOSSBilling/releases/download/0.8.9/FOSSBilling-0.8.9.zip',
  { version: '0.8.9', released_on: '2026-10-23' },
);
const historical = fixture(
  'https://download.fossbilling.org/releases/0.8.0/FOSSBilling-0.8.0.zip',
  { version: '0.8.0', released_on: '2099-01-01' },
);

test('keeps the latest redirect on GitHub and rejects future-dated details for a superseded tag', async (t) => {
  const details = t.mock.fn((_url: string) => releaseDetails(historical));
  mockReleaseFetch(details, () =>
    githubRelease(current.version, current.download_url),
  );
  const response = await redirectToStableDownload({});

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('Location'), current.download_url);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(details.mock.callCount(), 0);
  assert.equal(await getLatestStableRelease({}), null);
  assert.deepEqual(
    details.mock.calls.map((call) => call.arguments),
    [[`${versionsApi}/${current.version}`]],
  );
});

test('requests and returns details for the tag selected by GitHub', async () => {
  mockReleaseFetch(
    (url) => {
      assert.equal(url, `${versionsApi}/${current.version}`);
      return releaseDetails(current);
    },
    () => githubRelease(current.version, current.download_url),
  );
  assert.deepEqual(await getLatestStableRelease({}), {
    ...current,
    released_on: new Date(current.released_on),
  });
});

test('resolves the banner version and the unversioned asset independently of release details', async (t) => {
  t.mock.method(console, 'error', () => {});
  const details = t.mock.fn(() => new Response(null, { status: 503 }));
  mockReleaseFetch(details);

  assert.equal((await getGitHubLatestStableRelease({}))?.version, version);
  const response = await redirectToStableDownload({});

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('Location'), `${github}/FOSSBilling.zip`);
  assert.equal(details.mock.callCount(), 0);
  assert.equal(await getLatestStableRelease({}), null);
  assert.equal(details.mock.callCount(), 1);
});

test('redirects to the GitHub release page when the independent lookup fails', async (t) => {
  t.mock.method(console, 'error', () => {});
  mockReleaseFetch(
    () => releaseDetails(current),
    () => new Response(null, { status: 503 }),
  );
  const response = await redirectToStableDownload({});

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('Location'), githubLatestPage);
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
});

test('falls back when GitHub has no allowed asset bound to the latest tag', async () => {
  mockReleaseFetch(
    () => releaseDetails(current),
    () =>
      githubRelease(
        current.version,
        `${github}/FOSSBilling.zip`,
        current.download_url.replace(
          '/FOSSBilling/FOSSBilling/',
          '/other/FOSSBilling/',
        ),
      ),
  );
  const response = await redirectToStableDownload({});

  assert.equal(response.status, 302);
  assert.equal(response.headers.get('Location'), githubLatestPage);
});
