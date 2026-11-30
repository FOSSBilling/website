import { describeGitHubFailure, getGitHubHeaders } from './github.ts';
import type { GitHubAppEnv } from './github.ts';

export interface ReleasePayload {
  version: string;
  released_on: string;
  minimum_php_version: string;
  download_url: string;
  size_bytes: number;
  is_prerelease: boolean;
}

type Release = Omit<ReleasePayload, 'released_on'> & { released_on: Date };

const githubReleasesUrl = 'https://github.com/FOSSBilling/FOSSBilling/releases';
export const releaseNotesUrl = `${githubReleasesUrl}/latest`;

// Release responses include changelogs as well as display metadata.
const MAX_RELEASE_METADATA_BYTES = 1024 * 1024;
const RELEASE_READ_CHUNK_BYTES = 16 * 1024;
const MAX_VERSION_LENGTH = 64;
const MAX_RELEASE_DATE_LENGTH = 64;
const MAX_PHP_VERSION_LENGTH = 32;
// The exact URL allowlist and version limit also bound valid URLs.
const MAX_DOWNLOAD_URL_LENGTH = 256;

function isValidReleaseTag(tag: string): boolean {
  return (
    tag.length <= MAX_VERSION_LENGTH && /^[A-Za-z0-9][A-Za-z0-9.+-]*$/.test(tag)
  );
}

function githubReleaseAssetUrls(tag: string): string[] {
  const prefix = `${githubReleasesUrl}/download/${tag}`;
  return [`${prefix}/FOSSBilling-${tag}.zip`, `${prefix}/FOSSBilling.zip`];
}

function isReleasePayload(value: unknown): value is ReleasePayload {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const release = value as Partial<ReleasePayload>;
  return (
    typeof release.version === 'string' &&
    isValidReleaseTag(release.version) &&
    typeof release.released_on === 'string' &&
    release.released_on.length <= MAX_RELEASE_DATE_LENGTH &&
    typeof release.minimum_php_version === 'string' &&
    release.minimum_php_version.length <= MAX_PHP_VERSION_LENGTH &&
    typeof release.download_url === 'string' &&
    release.download_url.length <= MAX_DOWNLOAD_URL_LENGTH &&
    typeof release.size_bytes === 'number' &&
    Number.isFinite(release.size_bytes) &&
    release.size_bytes >= 0 &&
    typeof release.is_prerelease === 'boolean' &&
    (githubReleaseAssetUrls(release.version).includes(release.download_url) ||
      release.download_url ===
        `https://download.fossbilling.org/releases/${release.version}/FOSSBilling-${release.version}.zip`)
  );
}

function parseReleaseDate(value: string): Date | null {
  const day = /^\d{4}-\d{2}-\d{2}(?=T|$)/.exec(value)?.[0];
  if (!day) return null;

  // Check the calendar day separately so timezone offsets can cross midnight.
  const midnight = new Date(`${day}T00:00:00Z`);
  if (
    !Number.isFinite(midnight.getTime()) ||
    midnight.toISOString().slice(0, 10) !== day
  ) {
    return null;
  }

  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? date : null;
}

async function readReleaseMetadata(response: Response): Promise<unknown> {
  const body = response.body;
  const encoding = response.headers.get('Content-Encoding')?.toLowerCase();
  // Content-Length can describe the encoded body while Fetch exposes decoded bytes.
  if (
    (encoding === undefined || encoding === 'identity') &&
    Number(response.headers.get('Content-Length')) > MAX_RELEASE_METADATA_BYTES
  ) {
    void body?.cancel().catch(() => {});
    throw new Error('API release metadata exceeds the byte limit');
  }
  if (!body) throw new Error('API returned an empty response');

  let bytes = new Uint8Array(RELEASE_READ_CHUNK_BYTES);
  let bytesRead = 0;
  let readBuffer = new Uint8Array(RELEASE_READ_CHUNK_BYTES);
  const reader = body.getReader({ mode: 'byob' });

  try {
    while (true) {
      // Read at most one extra decoded byte to distinguish the limit from EOF.
      const remaining = MAX_RELEASE_METADATA_BYTES - bytesRead;
      const { done, value } = await reader.read(
        readBuffer.subarray(0, remaining + 1),
      );
      if (done) break;
      if (value.byteLength > remaining) {
        void reader.cancel().catch(() => {});
        throw new Error('API release metadata exceeds the byte limit');
      }

      const nextLength = bytesRead + value.byteLength;
      if (nextLength > bytes.byteLength) {
        const expanded = new Uint8Array(
          Math.min(
            MAX_RELEASE_METADATA_BYTES,
            Math.max(nextLength, bytes.byteLength * 2),
          ),
        );
        expanded.set(bytes.subarray(0, bytesRead));
        bytes = expanded;
      }
      bytes.set(value, bytesRead);
      bytesRead = nextLength;
      // BYOB reads transfer the backing buffer to the returned view.
      readBuffer = new Uint8Array(value.buffer);
    }
  } finally {
    reader.releaseLock();
  }

  return JSON.parse(new TextDecoder().decode(bytes.subarray(0, bytesRead)));
}

export async function getGitHubLatestStableRelease(env: GitHubAppEnv): Promise<{
  version: string;
  downloadUrl: string | null;
} | null> {
  try {
    // GitHub determines which tag and artifact the site can recommend.
    const response = await fetch(
      'https://api.github.com/repos/FOSSBilling/FOSSBilling/releases/latest',
      {
        headers: await getGitHubHeaders(env, 'contents'),
        redirect: 'manual',
        signal: AbortSignal.timeout(5000),
        cf: { cacheTtlByStatus: { '200': 60, '300-599': -1 } },
      },
    );
    if (!response.ok) {
      console.error(
        'Error fetching latest GitHub release:',
        `HTTP ${response.status}`,
      );
      return null;
    }

    const data = await readReleaseMetadata(response);
    if (
      !data ||
      typeof data !== 'object' ||
      !('tag_name' in data) ||
      typeof data.tag_name !== 'string' ||
      !isValidReleaseTag(data.tag_name) ||
      !('draft' in data) ||
      data.draft !== false ||
      !('prerelease' in data) ||
      data.prerelease !== false ||
      !('assets' in data) ||
      !Array.isArray(data.assets)
    ) {
      console.error('GitHub returned an invalid stable release');
      return null;
    }

    const assets: unknown[] = data.assets;
    const downloadUrl = githubReleaseAssetUrls(data.tag_name).find((url) =>
      assets.some(
        (asset) =>
          asset &&
          typeof asset === 'object' &&
          'browser_download_url' in asset &&
          asset.browser_download_url === url,
      ),
    );
    return { version: data.tag_name, downloadUrl: downloadUrl ?? null };
  } catch (error) {
    console.error(
      'Error fetching latest GitHub release:',
      describeGitHubFailure(error),
    );
    return null;
  }
}

export async function getLatestStableRelease(
  env: GitHubAppEnv,
): Promise<Release | null> {
  const latest = await getGitHubLatestStableRelease(env);
  if (!latest) return null;

  try {
    const response = await fetch(
      `https://api.fossbilling.net/versions/v1/${latest.version}`,
      {
        signal: AbortSignal.timeout(5000),
        cf: {
          cacheTtl: 300,
          cacheEverything: true,
          cacheTtlByStatus: {
            '200-299': 300,
            '400-599': 0,
          },
        },
      },
    );

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const data = await readReleaseMetadata(response);

    if (
      !data ||
      typeof data !== 'object' ||
      !('error_code' in data) ||
      typeof data.error_code !== 'number'
    ) {
      throw new Error('API returned an invalid response');
    }

    if (data.error_code !== 0) {
      throw new Error(`API returned error code: ${data.error_code}`);
    }

    if (
      !('result' in data) ||
      !isReleasePayload(data.result) ||
      data.result.is_prerelease ||
      data.result.version !== latest.version
    ) {
      return null;
    }

    const date = parseReleaseDate(data.result.released_on);
    return date ? { ...data.result, released_on: date } : null;
  } catch (error) {
    console.error('Error fetching releases:', error);
    return null;
  }
}

const compactNumberFormatter = new Intl.NumberFormat('en', {
  notation: 'compact',
});

export function formatCompactNumber(number: number): string {
  return compactNumberFormatter.format(number);
}
