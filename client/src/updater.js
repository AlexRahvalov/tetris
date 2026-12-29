const GITHUB_REPO = 'AlexRahvalov/tetris';

export const UPDATE_CHANNELS = {
  STABLE: 'stable',
  PRERELEASE: 'prerelease'
};

export function parseSemver(versionStr) {
  const clean = String(versionStr || '').trim().replace(/^v/i, '');
  const [mainPart, prePart] = clean.split('-');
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
 * Pure release selector filtered by channel ('stable' | 'prerelease').
 */
export function selectBestRelease(releases, currentVersion, channel = UPDATE_CHANNELS.STABLE) {
  const normalizedChannel =
    channel === UPDATE_CHANNELS.PRERELEASE ? UPDATE_CHANNELS.PRERELEASE : UPDATE_CHANNELS.STABLE;

  if (!Array.isArray(releases) || releases.length === 0) {
    return { hasUpdate: false, channel: normalizedChannel, currentVersion, latestInChannel: null };
  }

  let best = null;
  for (const rel of releases) {
    if (!rel || rel.draft) continue;
    const tag = String(rel.tag_name || '').trim();
    if (!tag) continue;

    const isPre = Boolean(rel.prerelease) || isPrereleaseVersion(tag);
    if (normalizedChannel === UPDATE_CHANNELS.STABLE && isPre) {
      continue;
    }

    const apk = (rel.assets || []).find((a) =>
      String(a.name || '').toLowerCase().endsWith('.apk')
    );
    if (!apk) continue;

    if (!best || compareSemver(tag, best.tag) > 0) {
      best = {
        tag,
        version: tag.replace(/^v/i, ''),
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
    return { hasUpdate: false, channel: normalizedChannel, currentVersion, latestInChannel: null };
  }

  const hasUpdate = compareSemver(best.version, currentVersion) > 0;
  return {
    hasUpdate,
    channel: normalizedChannel,
    currentVersion,
    latestInChannel: best.version,
    ...best
  };
}

export async function checkForAppUpdate(currentVersion, channel = UPDATE_CHANNELS.STABLE) {
  const resp = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases?per_page=30`, {
    headers: { Accept: 'application/vnd.github+json' }
  });
  if (!resp.ok) throw new Error(`GitHub API ${resp.status}`);
  const releases = await resp.json();
  return selectBestRelease(releases, currentVersion, channel);
}
