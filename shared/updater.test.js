import test from 'node:test';
import assert from 'node:assert/strict';
import {
  UPDATE_CHANNELS,
  compareSemver,
  isPrereleaseVersion,
  mergeReleaseLists,
  selectBestRelease
} from './updater-core.js';

const MOCK_RELEASES = [
  {
    tag_name: 'v0.1.0-dev.14',
    prerelease: true,
    draft: false,
    html_url: 'https://example.com/dev14',
    assets: [{ name: 'tetris-v0.1.0-dev.14.apk', state: 'uploaded', browser_download_url: 'https://example.com/dev14.apk' }]
  },
  {
    tag_name: 'v0.1.0-dev.13',
    prerelease: true,
    draft: false,
    html_url: 'https://example.com/dev13',
    assets: [{ name: 'tetris-v0.1.0-dev.13.apk', state: 'uploaded', browser_download_url: 'https://example.com/dev13.apk' }]
  },
  {
    tag_name: 'v0.1.0',
    prerelease: false,
    draft: false,
    html_url: 'https://example.com/010',
    assets: [{ name: 'tetris-v0.1.0.apk', state: 'uploaded', browser_download_url: 'https://example.com/010.apk' }]
  },
  {
    tag_name: 'v0.2.0-dev.1',
    prerelease: true,
    draft: false,
    html_url: 'https://example.com/020dev1',
    assets: [{ name: 'tetris-v0.2.0-dev.1.apk', state: 'uploaded', browser_download_url: 'https://example.com/020dev1.apk' }]
  }
];

test('isPrereleaseVersion detects pre-release tags accurately', () => {
  assert.equal(isPrereleaseVersion('v0.1.0-dev.13'), true);
  assert.equal(isPrereleaseVersion('0.2.0-rc.1'), true);
  assert.equal(isPrereleaseVersion('v0.1.0'), false);
  assert.equal(isPrereleaseVersion('1.0.0'), false);
});

test('stable channel ignores pre-release patches and picks only stable releases', () => {
  // User on 0.1.0-dev.14 choosing stable should receive stable 0.1.0 (since 0.1.0 > 0.1.0-dev.14), NOT 0.2.0-dev.1
  const fromDev = selectBestRelease(MOCK_RELEASES, '0.1.0-dev.14', UPDATE_CHANNELS.STABLE);
  assert.equal(fromDev.hasUpdate, true);
  assert.equal(fromDev.version, '0.1.0');
  assert.equal(fromDev.isPrerelease, false);

  // User already on stable 0.1.0 choosing stable sees NO update even though 0.2.0-dev.1 exists
  const onStable = selectBestRelease(MOCK_RELEASES, '0.1.0', UPDATE_CHANNELS.STABLE);
  assert.equal(onStable.hasUpdate, false);
  assert.equal(onStable.latestInChannel, '0.1.0');
});

test('prerelease channel includes pre-release patches and picks highest SemVer', () => {
  const onStable = selectBestRelease(MOCK_RELEASES, '0.1.0', UPDATE_CHANNELS.PRERELEASE);
  assert.equal(onStable.hasUpdate, true);
  assert.equal(onStable.version, '0.2.0-dev.1');
  assert.equal(onStable.isPrerelease, true);

  const upToDate = selectBestRelease(MOCK_RELEASES, '0.2.0-dev.1', UPDATE_CHANNELS.PRERELEASE);
  assert.equal(upToDate.hasUpdate, false);
});

test('stable channel returns no update cleanly when repository only has pre-releases', () => {
  const onlyPre = MOCK_RELEASES.filter((r) => r.prerelease);
  const res = selectBestRelease(onlyPre, '0.1.0-dev.13', UPDATE_CHANNELS.STABLE);
  assert.equal(res.hasUpdate, false);
  assert.equal(res.latestInChannel, null);
  assert.equal(compareSemver('0.1.0', '0.1.0-dev.99'), 1);
});

test('jumps directly to the single latest SemVer across many unsorted intermediate releases and ignores uploading APKs', () => {
  const unsorted = mergeReleaseLists(
    [
      {
        tag_name: 'v0.2.3',
        prerelease: false,
        draft: false,
        html_url: 'https://example.com/023',
        assets: [{ name: 'tetris-v0.2.3.apk', state: 'uploaded', browser_download_url: 'https://example.com/023.apk' }]
      }
    ],
    [
      {
        tag_name: 'v0.3.0-dev.2',
        prerelease: true,
        draft: false,
        html_url: 'https://example.com/030dev2',
        assets: [{ name: 'tetris-v0.3.0-dev.2.apk', state: 'uploaded', browser_download_url: 'https://example.com/030dev2.apk' }]
      },
      {
        tag_name: 'v0.3.0-dev.5',
        prerelease: true,
        draft: false,
        html_url: 'https://example.com/030dev5',
        assets: [{ name: 'tetris-v0.3.0-dev.5.apk', state: 'uploaded', browser_download_url: 'https://example.com/030dev5.apk' }]
      },
      {
        // Half-uploaded asset must be ignored until state === 'uploaded'
        tag_name: 'v0.3.0-dev.6',
        prerelease: true,
        draft: false,
        html_url: 'https://example.com/030dev6',
        assets: [{ name: 'tetris-v0.3.0-dev.6.apk', state: 'starter', browser_download_url: 'https://example.com/030dev6.apk' }]
      },
      {
        tag_name: 'v0.3.0-dev.1',
        prerelease: true,
        draft: false,
        html_url: 'https://example.com/030dev1',
        assets: [{ name: 'tetris-v0.3.0-dev.1.apk', state: 'uploaded', browser_download_url: 'https://example.com/030dev1.apk' }]
      },
      {
        tag_name: 'v0.3.0-dev.4',
        prerelease: true,
        draft: false,
        html_url: 'https://example.com/030dev4',
        assets: [{ name: 'tetris-v0.3.0-dev.4.apk', state: 'uploaded', browser_download_url: 'https://example.com/030dev4.apk' }]
      }
    ]
  );

  // Phone on 0.2.3 in prerelease channel jumps straight to 0.3.0-dev.5 (skipping dev.1, dev.2, dev.4!)
  const jumpPre = selectBestRelease(unsorted, '0.2.3', UPDATE_CHANNELS.PRERELEASE);
  assert.equal(jumpPre.hasUpdate, true);
  assert.equal(jumpPre.version, '0.3.0-dev.5');
  assert.equal(jumpPre.newerCount, 4);
  assert.equal(jumpPre.skippedCount, 3);

  // Phone on 0.1.0 in stable channel jumps straight to 0.2.3
  const jumpStable = selectBestRelease(unsorted, '0.1.0', UPDATE_CHANNELS.STABLE);
  assert.equal(jumpStable.hasUpdate, true);
  assert.equal(jumpStable.version, '0.2.3');
});
