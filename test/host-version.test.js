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

test('DSH admission covers the 0.2.x line from the verified generation, not one exact build', () => {
  // The regression this guards: 0.2.1-rc.1 -> 0.2.1-rc.2 changed no code,
  // yet an exact pin made the host reject the plugin as incompatible. The
  // floor is the fully tested host build (0.2.2-rc.1), not the first alpha
  // containing compactPressure; those alphas ship unverified Cordis prereleases.
  for (const version of ['0.2.2-rc.1', '0.2.2-rc.2', '0.2.2-rc.10', '0.2.2', '0.2.9', '0.2.2-rc.1+desktop']) {
    assert.equal(isSupportedDshVersion(version), true, version);
  }
  // Earlier generations keep their own plugin build (v0.2.2): their pressure
  // logic lives inside compactIfNeeded, so this build must not claim them.
  for (const version of ['0.2.0-rc.2', '0.2.0', '0.2.1-alpha.3', '0.2.1-rc.1', '0.2.1-rc.5', '0.2.1', '0.2.2-alpha.3', '0.1.7-rc.1', '0.3.0-rc.1', '0.3.0', '1.0.0', '', 'garbage', undefined]) {
    assert.equal(isSupportedDshVersion(version), false, String(version));
  }
});

test('Cordis admission covers the verified 4.0.x and 4.1.x lines', () => {
  for (const version of ['4.0.4', '4.0.5', '4.0.12', '4.1.0', '4.1.3']) assert.equal(isSupportedCordisVersion(version), true, version);
  for (const version of ['4.0.3', '4.0.5-alpha.1', '4.1.0-rc.1', '4.2.0', '3.9.9', '5.0.0', undefined]) {
    assert.equal(isSupportedCordisVersion(version), false, String(version));
  }
});

test('unsupportedHostVersions names only the packages outside their ranges', () => {
  assert.deepEqual(unsupportedHostVersions({ basic: '0.2.2-rc.1', compaction: '0.2.2-rc.1', cordis: '4.1.0' }), []);
  assert.deepEqual(unsupportedHostVersions({ basic: '0.2.2-rc.1', compaction: '0.2.2-rc.1', cordis: '4.0.5' }), []);
  assert.deepEqual(
    unsupportedHostVersions({ basic: '0.3.0', compaction: '0.2.1-rc.5', cordis: '4.2.0' }),
    ['@deepseek-ai/dsh-compaction-basic@0.3.0', '@deepseek-ai/dsh-compaction@0.2.1-rc.5', '@deepseek-ai/cordis@4.2.0'],
  );
});
