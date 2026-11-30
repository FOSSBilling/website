import type { GitHubAppEnv } from '../../lib/github.ts';
import {
  getGitHubLatestStableRelease,
  releaseNotesUrl,
} from '../../lib/releases.ts';

export const prerender = false;

export async function GET() {
  const { env } = await import('cloudflare:workers');
  return redirectToStableDownload(env);
}

export async function redirectToStableDownload(env: GitHubAppEnv) {
  const release = await getGitHubLatestStableRelease(env);
  return new Response(null, {
    status: 302,
    headers: {
      Location: release?.downloadUrl ?? releaseNotesUrl,
      'Cache-Control': 'no-store',
    },
  });
}
