export interface ReleasePayload {
  version: string;
  released_on: string;
  minimum_php_version: string;
  download_url: string;
  size_bytes: number;
  is_prerelease: boolean;
}

type Release = Omit<ReleasePayload, 'released_on'> & { released_on: Date };

export const releaseNotesUrl =
  'https://github.com/FOSSBilling/FOSSBilling/releases/latest';

// The feed includes changelogs as well as the metadata displayed on the site.
const MAX_RELEASE_METADATA_BYTES = 1024 * 1024;
const RELEASE_READ_CHUNK_BYTES = 16 * 1024;
const MAX_RELEASE_ENTRIES = 256;
const MAX_VERSION_LENGTH = 64;
const MAX_RELEASE_DATE_LENGTH = 64;
const MAX_PHP_VERSION_LENGTH = 32;
// The exact URL allowlist and version limit also bound valid URLs.
const MAX_DOWNLOAD_URL_LENGTH = 256;

function isValidDownloadUrl(url: string, version: string): boolean {
  // Bind the raw navigation target to this release's official artifact.
  // A URL-safe tag prevents separators and URL syntax from entering the path.
  if (!/^[A-Za-z0-9][A-Za-z0-9.+-]*$/.test(version)) {
    return false;
  }

  const githubRelease = `https://github.com/FOSSBilling/FOSSBilling/releases/download/${version}`;
  return (
    url === `${githubRelease}/FOSSBilling.zip` ||
    url === `${githubRelease}/FOSSBilling-${version}.zip` ||
    url ===
      `https://download.fossbilling.org/releases/${version}/FOSSBilling-${version}.zip`
  );
}

function isReleasePayload(value: unknown): value is ReleasePayload {
  if (!value || typeof value !== 'object') {
    return false;
  }

  const release = value as Partial<ReleasePayload>;
  return (
    typeof release.version === 'string' &&
    release.version.length <= MAX_VERSION_LENGTH &&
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
    isValidDownloadUrl(release.download_url, release.version)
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

export async function getLatestStableRelease(): Promise<Release | null> {
  try {
    const response = await fetch('https://api.fossbilling.net/versions/v1', {
      signal: AbortSignal.timeout(5000),
      cf: {
        cacheTtl: 300,
        cacheEverything: true,
        cacheTtlByStatus: {
          '200-299': 300,
          '500-599': 0,
        },
      },
    });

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
      !data.result ||
      typeof data.result !== 'object' ||
      Array.isArray(data.result)
    ) {
      throw new Error('API returned an invalid release list');
    }

    const entries = data.result as Record<string, unknown>;
    let entryCount = 0;
    let release: Release | null = null;

    for (const key in entries) {
      if (!Object.hasOwn(entries, key)) continue;
      entryCount += 1;
      if (entryCount > MAX_RELEASE_ENTRIES) {
        throw new Error('API release metadata exceeds the release entry limit');
      }

      const candidate = entries[key];
      if (!isReleasePayload(candidate) || candidate.is_prerelease) continue;

      const date = parseReleaseDate(candidate.released_on);
      if (date && (!release || date > release.released_on)) {
        release = { ...candidate, released_on: date };
      }
    }

    return release;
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
