import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'

// The upstream workflow still installs legacy DSH releases. This fork targets a
// newer host and intentionally refuses those versions through engines.dsh; keep
// that boundary executable without pretending the old API is still supported.
test('legacy compatibility matrix is rejected by this fork engine range', (t) => {
  const expected = process.env.DSH_COMPAT_VERSION
  if (!expected) return t.skip('DSH_COMPAT_VERSION is only set by the legacy matrix job')
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(typeof pkg.engines?.dsh, 'string')
  assert.notEqual(expected, pkg.engines.dsh)
  assert.equal(pkg.engines.dsh, '0.3.0-rc.2')
})
