import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compareSemver,
  isSupportedCordisVersion,
  isSupportedDshVersion,
  parseSemver,
  unsupportedHostVersions,
} from '../src/host-version.js';

test('semver comparison orders cores, releases and prereleases', () => {
  assert.equal(compareSemver('0.2.1-rc.1', '0.2.1-rc.2'), -1);
  assert.equal(compareSemver('0.2.1-rc.2', '0.2.1'), -1);
  assert.equal(compareSemver('0.2.1', '0.2.1+build.5'), 0);
  assert.equal(compareSemver('0.2.2-alpha.1', '0.2.1'), 1);
  assert.equal(compareSemver('1.0.0-alpha', '1.0.0-alpha.1'), -1);
  assert.equal(compareSemver('1.0.0-alpha.1', '1.0.0-alpha.beta'), -1);
  assert.equal(parseSemver('0.2.1-rc..1'), null);
  assert.equal(parseSemver('not-a-version'), null);
  assert.equal(parseSemver(undefined), null);
});

test('DSH admission covers the 0.3.x line from the verified generation, not one exact build', () => {
  // The regression this guards: 0.2.1-rc.1 -> 0.2.1-rc.2 changed no code,
  // yet an exact pin made the host reject the plugin as incompatible. The
  // floor is the fully tested host build (0.3.0-rc.1), not the first prerelease
  // whose Basic implementation matches (0.2.3-alpha.4 / 0.3.0-alpha.1).
  for (const version of ['0.3.0-rc.1', '0.3.0-rc.2', '0.3.0-rc.10', '0.3.0', '0.3.9', '0.3.0-rc.1+desktop']) {
    assert.equal(isSupportedDshVersion(version), true, version);
  }
  // Earlier generations keep their own plugin build (v0.2.3 for 0.2.2 hosts):
  // there Basic summarized with the latest request header and checked model
  // switches from `agent/request`, so this build must not claim them.
  for (const version of ['0.2.2-rc.1', '0.2.2-rc.5', '0.2.2', '0.2.3-alpha.4', '0.2.9', '0.3.0-alpha.1', '0.3.0-beta.1',
    '0.1.7-rc.1', '0.4.0-rc.1', '0.4.0', '1.0.0', '', 'garbage', undefined]) {
    assert.equal(isSupportedDshVersion(version), false, String(version));
  }
});

test('Cordis admission covers the verified 4.2.x line', () => {
  for (const version of ['4.2.0', '4.2.1', '4.2.12']) assert.equal(isSupportedCordisVersion(version), true, version);
  for (const version of ['4.0.5', '4.1.0', '4.2.0-rc.1', '4.2.1-alpha.1', '4.3.0', '3.9.9', '5.0.0', undefined]) {
    assert.equal(isSupportedCordisVersion(version), false, String(version));
  }
});

test('unsupportedHostVersions names only the packages outside their ranges', () => {
  assert.deepEqual(unsupportedHostVersions({ basic: '0.3.0-rc.1', compaction: '0.3.0-rc.1', cordis: '4.2.0' }), []);
  assert.deepEqual(unsupportedHostVersions({ basic: '0.3.1', compaction: '0.3.0', cordis: '4.2.3' }), []);
  assert.deepEqual(
    unsupportedHostVersions({ basic: '0.4.0', compaction: '0.2.2-rc.1', cordis: '4.1.0' }),
    ['@deepseek-ai/dsh-compaction-basic@0.4.0', '@deepseek-ai/dsh-compaction@0.2.2-rc.1', '@deepseek-ai/cordis@4.1.0'],
  );
});
