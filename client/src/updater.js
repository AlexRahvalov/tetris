import { resolveServerOrigin } from './network.js';
import {
  GITHUB_REPO,
  UPDATE_CHANNELS,
  compareSemver,
  fetchFreshGitHubReleases,
  isPrereleaseVersion,
  mergeReleaseLists,
  parseSemver,
  selectBestRelease
} from '@shared/updater-core.js';

export {
  GITHUB_REPO,
  UPDATE_CHANNELS,
  compareSemver,
  isPrereleaseVersion,
  mergeReleaseLists,
  parseSemver,
  selectBestRelease
};

/**
 * Checks for the single newest release in the selected channel ('stable' | 'prerelease').
 * 1. Queries our game server (/api/updates/check) with cache: 'no-store' to avoid mobile carrier
 *    GitHub API IP rate limits (60 req/hr) and WebView HTTP cache staleness.
 * 2. Automatically falls back to direct uncached GitHub API (/releases?per_page=100 + /releases/latest)
 *    if the game server is unreachable.
 */
export async function checkForAppUpdate(
  currentVersion,
  channel = UPDATE_CHANNELS.STABLE,
  { force = false } = {}
) {
  const normalizedChannel =
    channel === UPDATE_CHANNELS.PRERELEASE ? UPDATE_CHANNELS.PRERELEASE : UPDATE_CHANNELS.STABLE;
  const bust = Date.now();
  const origin = resolveServerOrigin();

  try {
    const params = new URLSearchParams({
      current: String(currentVersion || ''),
      channel: normalizedChannel,
      _t: String(bust)
    });
    if (force) params.set('force', '1');

    const srvResp = await fetch(`${origin}/api/updates/check?${params.toString()}`, {
      cache: 'no-store',
      headers: { Accept: 'application/json' }
    });
    if (srvResp.ok) {
      const data = await srvResp.json();
      if (data && typeof data.hasUpdate === 'boolean') {
        return data;
      }
    }
  } catch {
    // Fall back to direct uncached GitHub Releases API
  }

  const releases = await fetchFreshGitHubReleases();
  return selectBestRelease(releases, currentVersion, normalizedChannel);
}
