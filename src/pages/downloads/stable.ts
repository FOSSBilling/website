import {
  getGitHubLatestStableRelease,
  releaseNotesUrl,
} from '../../lib/releases.ts';

export const prerender = false;

export async function GET() {
  const release = await getGitHubLatestStableRelease();
  return new Response(null, {
    status: 302,
    headers: {
      Location: release?.downloadUrl ?? releaseNotesUrl,
      'Cache-Control': 'no-store',
    },
  });
}
