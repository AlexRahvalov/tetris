const GITHUB_REPO = 'AlexRahvalov/tetris';

function parseSemver(versionStr) {
  const clean = String(versionStr || '').trim().replace(/^v/i, '');
  const [mainPart, prePart] = clean.split('-');
  const [major = 0, minor = 0, patch = 0] = (mainPart || '').split('.').map((n) => parseInt(n, 10) || 0);
  const pre = prePart ? prePart.split('.').map((p) => (/^\d+$/.test(p) ? parseInt(p, 10) : p)) : [];
  return { major, minor, patch, pre };
}

export function compareSemver(aStr, bStr) {
  const a = parseSemver(aStr);
  const b = parseSemver(bStr);

  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] > b[key] ? 1 : -1;
  }

  // No prerelease > has prerelease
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

export async function checkForAppUpdate(currentVersion) {
  const resp = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases?per_page=10`, {
    headers: { Accept: 'application/vnd.github+json' }
  });
  if (!resp.ok) throw new Error(`GitHub API ${resp.status}`);
  const releases = await resp.json();
  if (!Array.isArray(releases) || releases.length === 0) {
    return { hasUpdate: false, currentVersion };
  }

  // Find the highest SemVer release that includes an APK asset
  let best = null;
  for (const rel of releases) {
    if (rel.draft) continue;
    const apk = (rel.assets || []).find((a) => String(a.name || '').toLowerCase().endsWith('.apk'));
    if (!apk) continue;
    const tag = String(rel.tag_name || '');
    if (!best || compareSemver(tag, best.tag) > 0) {
      best = {
        tag,
        version: tag.replace(/^v/i, ''),
        name: rel.name || tag,
        notes: rel.body || '',
        releaseUrl: rel.html_url,
        apkUrl: apk.browser_download_url,
        apkName: apk.name
      };
    }
  }

  if (!best) return { hasUpdate: false, currentVersion };
  const hasUpdate = compareSemver(best.version, currentVersion) > 0;
  return {
    hasUpdate,
    currentVersion,
    ...best
  };
}
