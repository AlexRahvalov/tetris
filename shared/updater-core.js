export const GITHUB_REPO = 'AlexRahvalov/tetris';

export const UPDATE_CHANNELS = {
  STABLE: 'stable',
  PRERELEASE: 'prerelease'
};

export function parseSemver(versionStr) {
  const clean = String(versionStr || '')
    .trim()
    .replace(/^v/i, '')
    .split('+')[0]; // strip optional build metadata
  const dashIdx = clean.indexOf('-');
  const mainPart = dashIdx === -1 ? clean : clean.slice(0, dashIdx);
  const prePart = dashIdx === -1 ? '' : clean.slice(dashIdx + 1);
  const [major = 0, minor = 0, patch = 0] = (mainPart || '')
    .split('.')
    .map((n) => parseInt(n, 10) || 0);
  const pre = prePart
    ? prePart.split('.').map((p) => (/^\d+$/.test(p) ? parseInt(p, 10) : p))
    : [];
  return { major, minor, patch, pre };
}

export function isPrereleaseVersion(versionStr) {
  return parseSemver(versionStr).pre.length > 0;
}

export function compareSemver(aStr, bStr) {
  const a = parseSemver(aStr);
  const b = parseSemver(bStr);

  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] > b[key] ? 1 : -1;
  }

  // Stable (no prerelease) > Prerelease of the same major.minor.patch
  if (a.pre.length === 0 && b.pre.length > 0) return 1;
  if (a.pre.length > 0 && b.pre.length === 0) return -1;

  const len = Math.max(a.pre.length, b.pre.length);
  for (let i = 0; i < len; i++) {
    const av = a.pre[i];
    const bv = b.pre[i];
    if (av === undefined) return -1;
    if (bv === undefined) return 1;
    if (av === bv) continue;
    const aNum = typeof av === 'number';
    const bNum = typeof bv === 'number';
    if (aNum && bNum) return av > bv ? 1 : -1;
    if (aNum && !bNum) return -1;
    if (!aNum && bNum) return 1;
    return String(av).localeCompare(String(bv));
  }
  return 0;
}

/**
 * Deduplicates releases by tag_name (e.g. when merging /releases?per_page=100 and /releases/latest).
 */
export function mergeReleaseLists(...lists) {
  const byTag = new Map();
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const rel of list) {
      if (!rel || typeof rel !== 'object') continue;
      const tag = String(rel.tag_name || '').trim();
      if (!tag) continue;
      if (!byTag.has(tag)) {
        byTag.set(tag, rel);
      }
    }
  }
  return Array.from(byTag.values());
}

/**
 * Pure release selector filtered by channel ('stable' | 'prerelease').
 * Always scans EVERY release regardless of API order and picks the single highest SemVer
 * with an uploaded APK asset, skipping all intermediate releases in one jump.
 */
export function selectBestRelease(releases, currentVersion, channel = UPDATE_CHANNELS.STABLE) {
  const normalizedChannel =
    channel === UPDATE_CHANNELS.PRERELEASE ? UPDATE_CHANNELS.PRERELEASE : UPDATE_CHANNELS.STABLE;

  if (!Array.isArray(releases) || releases.length === 0) {
    return {
      hasUpdate: false,
      channel: normalizedChannel,
      currentVersion,
      latestInChannel: null,
      newerCount: 0,
      skippedCount: 0
    };
  }

  const seenVersions = new Set();
  let best = null;
  let newerCount = 0;

  for (const rel of releases) {
    if (!rel || rel.draft) continue;
    const tag = String(rel.tag_name || '').trim();
    if (!tag) continue;
    const version = tag.replace(/^v/i, '');
    if (!version || seenVersions.has(version)) continue;

    const isPre = Boolean(rel.prerelease) || isPrereleaseVersion(tag);
    if (normalizedChannel === UPDATE_CHANNELS.STABLE && isPre) {
      continue;
    }

    // Require an actual ready-to-download .apk asset (ignore releases whose APK is still uploading)
    const apk = (rel.assets || []).find((a) => {
      const name = String(a?.name || '').toLowerCase();
      if (!name.endsWith('.apk') || !a?.browser_download_url) return false;
      if (a.state && a.state !== 'uploaded') return false;
      return true;
    });
    if (!apk) continue;

    seenVersions.add(version);

    if (compareSemver(version, currentVersion) > 0) {
      newerCount++;
    }

    if (!best || compareSemver(version, best.version) > 0) {
      best = {
        tag,
        version,
        isPrerelease: isPre,
        name: rel.name || tag,
        notes: rel.body || '',
        releaseUrl: rel.html_url,
        apkUrl: apk.browser_download_url,
        apkName: apk.name
      };
    }
  }

  if (!best) {
    return {
      hasUpdate: false,
      channel: normalizedChannel,
      currentVersion,
      latestInChannel: null,
      newerCount: 0,
      skippedCount: 0
    };
  }

  const hasUpdate = compareSemver(best.version, currentVersion) > 0;
  const skippedCount = hasUpdate ? Math.max(0, newerCount - 1) : 0;

  return {
    hasUpdate,
    channel: normalizedChannel,
    currentVersion,
    latestInChannel: best.version,
    newerCount: hasUpdate ? newerCount : 0,
    skippedCount,
    ...best
  };
}

/**
 * Fetches fresh uncached GitHub releases (merging /releases?per_page=100 and /releases/latest
 * so the latest stable release is never pushed off page 1 by pre-releases, and bypassing CDN/WebView caches).
 */
export async function fetchFreshGitHubReleases(fetchImpl = fetch) {
  const bust = Date.now();
  const headers = {
    Accept: 'application/vnd.github+json'
  };

  const listPromise = fetchImpl(
    `https://api.github.com/repos/${GITHUB_REPO}/releases?per_page=100&_t=${bust}`,
    {
      cache: 'no-store',
      headers
    }
  );

  const latestStablePromise = fetchImpl(
    `https://api.github.com/repos/${GITHUB_REPO}/releases/latest?_t=${bust}`,
    {
      cache: 'no-store',
      headers
    }
  ).catch(() => null);

  const [listResp, latestResp] = await Promise.all([listPromise, latestStablePromise]);
  if (!listResp.ok) {
    throw new Error(`GitHub API ${listResp.status}`);
  }
  const listData = await listResp.json();
  let latestList = [];
  if (latestResp && latestResp.ok) {
    const latestObj = await latestResp.json().catch(() => null);
    if (latestObj && latestObj.tag_name) {
      latestList = [latestObj];
    }
  }

  return mergeReleaseLists(latestList, listData);
}
