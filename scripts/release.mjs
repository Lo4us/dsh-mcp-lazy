#!/usr/bin/env node
// Synchronize a verified release to the GitHub fork and npm.
// Preview local gates only: npm run release:check
// Publish both destinations: npm run release
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const dryRun = process.argv.includes('--dry-run')
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const { name, version } = pkg
const tag = `v${version}`
const prerelease = version.includes('-')
const distTag = prerelease ? 'next' : 'latest'
const repoMatch = /github\.com[/:]([^/]+)\/([^/.]+?)(?:\.git)?(?:[#/?].*)?$/.exec(pkg.repository?.url ?? '')
if (!repoMatch) throw new Error('package.json repository.url must point to the GitHub fork')
const githubRepo = `${repoMatch[1]}/${repoMatch[2]}`
const releaseDir = path.join(root, '.release')
const notesFile = path.join(root, 'docs', 'releases', `${tag}.md`)

function log(message) {
  console.log(`release: ${message}`)
}

function fail(message, result) {
  const stderr = result?.stderr ? `\n${String(result.stderr).trim()}` : ''
  const stdout = result?.stdout ? `\n${String(result.stdout).trim()}` : ''
  const error = result?.error ? `\n${result.error.message}` : ''
  throw new Error(`${message}${stdout}${stderr}${error}`)
}

function run(command, args, { inherit = false, allowFail = false, env = {} } = {}) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    stdio: inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, ...env },
    shell: process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(command),
    timeout: 180000,
  })
  if (!allowFail && result.status !== 0) fail(`command failed (${result.status}): ${command} ${args.join(' ')}`, result)
  return result
}

const npmCli = process.env.npm_execpath && fs.existsSync(process.env.npm_execpath) ? process.env.npm_execpath : undefined

function npm(args, options = {}) {
  if (npmCli) return run(process.execPath, [npmCli, ...args], options)
  return run('npm', args, options)
}

function git(args, options = {}) {
  return run('git', args, options)
}

function isTransientNetworkFailure(result) {
  return /Failed to connect|Could not connect|Connection timed out|Connection refused|Could not resolve host|Recv failure|ECONNRESET|ETIMEDOUT|Operation timed out|remote end hung up unexpectedly|early EOF|HTTP.*5\d\d/i.test(`${result?.stderr ?? ''}\n${result?.stdout ?? ''}`)
}

function gitWithRetry(args, { attempts = 3 } = {}) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const result = git(args, { allowFail: true })
    if (result.status === 0) return result
    if (attempt === attempts || !isTransientNetworkFailure(result)) fail(`git ${args.join(' ')} failed`, result)
    log(`git ${args[0]} hit a transient network failure; retry ${attempt}/${attempts - 1} in ${2 * attempt}s`)
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000 * attempt)
  }
}

function parseJson(text) {
  const value = JSON.parse(String(text).trim())
  const first = Array.isArray(value) ? value[0] : value
  return first
}

function npmField(value, key) {
  if (value === null || typeof value !== 'object') return undefined
  if (Object.hasOwn(value, key)) return value[key]
  let cursor = value
  for (const part of key.split('.')) {
    if (cursor === null || typeof cursor !== 'object' || !Object.hasOwn(cursor, part)) return undefined
    cursor = cursor[part]
  }
  return cursor
}

function sha256(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex')
}

function integrity(buffer) {
  return `sha512-${crypto.createHash('sha512').update(buffer).digest('base64')}`
}

function semverParts(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(value)
  if (!match) throw new Error(`invalid semver: ${value}`)
  return { nums: [Number(match[1]), Number(match[2]), Number(match[3])], pre: match[4] ?? '' }
}

function newerSemver(candidate, current) {
  const a = semverParts(candidate)
  const b = semverParts(current)
  for (let i = 0; i < 3; i += 1) if (a.nums[i] !== b.nums[i]) return a.nums[i] > b.nums[i]
  if (!a.pre && !b.pre) return false
  if (!a.pre) return true
  if (!b.pre) return false
  return a.pre > b.pre
}

function preflightGit() {
  const status = git(['status', '--porcelain', '--untracked-files=no']).stdout.trim()
  if (status !== '') fail(`working tree has uncommitted tracked changes; commit or stash them before releasing:\n${status}`)
  const branch = git(['symbolic-ref', '--short', 'HEAD']).stdout.trim()
  if (branch !== 'main') fail(`release must run from main, current branch is ${branch}`)
  gitWithRetry(['fetch', 'origin', 'main', '--tags'])
  if (git(['merge-base', '--is-ancestor', 'origin/main', 'HEAD'], { allowFail: true }).status !== 0) {
    fail('local main is not a fast-forward of origin/main; integrate remote commits first')
  }
  log(`git main is clean and can be pushed to ${githubRepo}`)
}

function checkExistingTag() {
  const local = git(['rev-parse', '-q', '--verify', `refs/tags/${tag}`], { allowFail: true })
  if (local.status === 0) {
    const localCommit = git(['rev-parse', `${tag}^{}`]).stdout.trim()
    const head = git(['rev-parse', 'HEAD']).stdout.trim()
    if (localCommit !== head) fail(`tag ${tag} already exists at ${localCommit}, not HEAD ${head}; choose a new version`)
  }
  const remote = git(['ls-remote', '--tags', 'origin', `refs/tags/${tag}`], { allowFail: true })
  if (remote.status === 0 && remote.stdout.trim() !== '') {
    const localCommit = git(['rev-parse', `${tag}^{}`], { allowFail: true })
    const head = git(['rev-parse', 'HEAD']).stdout.trim()
    if (localCommit.status !== 0 || localCommit.stdout.trim() !== head) fail(`remote tag ${tag} already exists at another commit`)
  }
}

function npmAuth() {
  const result = npm(['whoami'], { allowFail: true })
  return result.status === 0 ? result.stdout.trim() : undefined
}

function pack() {
  fs.rmSync(releaseDir, { recursive: true, force: true })
  fs.mkdirSync(releaseDir, { recursive: true })
  const packed = npm(['pack', '--json', '--pack-destination', releaseDir])
  const packOutput = JSON.parse(packed.stdout.trim())
  const report = Array.isArray(packOutput) ? packOutput[0] : (packOutput[name] ?? Object.values(packOutput)[0])
  if (!report?.filename || !Array.isArray(report.files)) fail(`unexpected npm pack report: ${packed.stdout}`)
  const file = path.join(releaseDir, report.filename)
  const bytes = fs.readFileSync(file)
  const paths = report.files.map((entry) => entry.path)
  if (paths.some((entry) => /(^|\/)node_modules\//.test(entry) || /\.env(?:\.|$)/.test(entry) || entry.startsWith('.release/'))) {
    fail(`packed artifact contains disallowed files: ${paths.join(', ')}`)
  }
  for (const required of ['package.json', 'index.js', 'lib/core.js', 'cordis.patch.yml', 'README.md', 'LICENSE']) {
    if (!paths.includes(required)) fail(`packed artifact is missing ${required}`)
  }
  return {
    file,
    relative: path.relative(root, file).replaceAll('\\', '/'),
    filename: report.filename,
    size: bytes.length,
    sha256: sha256(bytes),
    integrity: integrity(bytes),
    files: paths,
  }
}

function requireWindowsDesktopAccess() {
  if (process.platform !== 'win32') return
  const groups = spawnSync('whoami.exe', ['/groups'], { encoding: 'utf8', timeout: 10000 })
  if (groups.status === 0 && !/S-1-16-12288|S-1-16-16384/.test(groups.stdout)) {
    fail('Windows release gates must run from an Administrator PowerShell. DSH Desktop is running with an elevated token; a normal terminal receives EACCES when the smoke gate launches the same executable. compat:check alone still works in a normal terminal. No remote writes were performed.')
  }
}

function runGates() {
  requireWindowsDesktopAccess()
  log(`gate 1/3: npm test (${name}@${version}, DSH host must be the verified version)`)
  npm(['test'], { inherit: true })
  log('gate 2/3: npm run compat:check')
  npm(['run', 'compat:check'], { inherit: true })
  if (process.platform !== 'win32') fail('npm run smoke requires the Windows DSH Desktop target')
  log('gate 3/3: npm run smoke (packed tarball, isolated DSH_HOME, mock MCP/LLM)')
  npm(['run', 'smoke'], { inherit: true })
  const status = git(['status', '--porcelain', '--untracked-files=no']).stdout.trim()
  if (status !== '') fail(`release checks changed tracked files:\n${status}`)
}

function releaseNotes() {
  if (fs.existsSync(notesFile)) return notesFile
  const fallback = path.join(releaseDir, 'release-notes.md')
  fs.writeFileSync(fallback, `# ${name} ${tag}\n\nFork of leaforbook/dsh-mcp-lazy.\n\n- Verified against DSH Desktop ${pkg.engines.dsh}.\n- Tarball SHA256: see the release asset checksum in this release body.\n`, 'utf8')
  return fallback
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function needsOtp(result) {
  return /two-factor authentication|one-time password|EOTP|403.*2fa|bypass 2fa/i.test(`${result?.stdout ?? ''}\n${result?.stderr ?? ''}`)
}

async function promptOtp() {
  process.stdout.write('release: npm requires a 2FA one-time password. Enter OTP (input hidden): ')
  const stdin = process.stdin
  stdin.setRawMode(true)
  stdin.resume()
  stdin.setEncoding('utf8')
  return new Promise((resolve, reject) => {
    let value = ''
    const cleanup = () => {
      stdin.off('data', onData)
      stdin.setRawMode(false)
      stdin.pause()
    }
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\u0003') {
          cleanup()
          process.stdout.write('\n')
          reject(new Error('OTP entry cancelled; no npm publication occurred'))
          return
        }
        if (ch === '\r' || ch === '\n') {
          cleanup()
          process.stdout.write('\n')
          resolve(value.trim())
          return
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1)
            process.stdout.write('\b \b')
          }
          continue
        }
        if (ch >= ' ' && ch <= '~') {
          value += ch
          process.stdout.write('*')
        }
      }
    }
    stdin.on('data', onData)
  })
}

async function publishToNpm(artifact) {
  log(`publishing ${artifact.filename} to npm with dist-tag ${distTag}`)
  const args = ['publish', artifact.relative, '--access', 'public', '--tag', distTag, '--ignore-scripts', '--registry', 'https://registry.npmjs.org/']
  // Override an outer `npm run release --silent`: capture registry errors so
  // 2FA detection and diagnostics still work.
  let result = npm(args, { allowFail: true, env: { npm_config_loglevel: 'error' } })
  if (result.status !== 0 && needsOtp(result)) {
    let otp = process.env.NPM_OTP
    if (!otp && process.stdin.isTTY && process.stdout.isTTY) otp = await promptOtp()
    if (otp) {
      const clean = otp.trim()
      if (!/^\d{6,8}$/.test(clean)) fail('OTP must be the 6-digit authenticator code (or 8-digit backup code). No npm publication occurred.')
      log('retrying npm publish with the one-time password')
      result = npm(args, { allowFail: true, env: { npm_config_loglevel: 'error', npm_config_otp: clean } })
    }
  }
  const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`
  if (result.status !== 0 && /Cannot publish over previously staged version/i.test(output)) {
    log('npm already accepted this version into staged review; waiting for registry validation instead of republishing')
    return
  }
  if (result.stdout) process.stdout.write(result.stdout)
  if (result.stderr) process.stderr.write(result.stderr)
  if (result.status !== 0) {
    if (needsOtp(result)) {
      fail('npm requires a 2FA one-time password for publishing. npm login alone is not enough when the account requires 2FA for writes. No npm publication occurred; the GitHub release is already verified. Run `npm run release` in an interactive terminal to enter the OTP when prompted (or set NPM_OTP for that single command).')
    }
    fail(`npm publish failed (${result.status})`, result)
  }
}

let artifact
try {
  log(`${name}@${version} -> GitHub ${githubRepo} and npm (${distTag}${prerelease ? ', GitHub prerelease' : ''})`)
  if (!dryRun) preflightGit()
  const beforeAuth = npmAuth()
  if (!beforeAuth) {
    if (dryRun) log('WARN npm is not logged in; actual release will abort before pushing unless `npm login --auth-type=web` is completed')
    else fail('npm authentication is unavailable; run `npm login --auth-type=web` then rerun. No remote writes were performed.')
  } else {
    log(`npm authenticated as ${beforeAuth}`)
  }
  if (!dryRun) checkExistingTag()
  runGates()
  artifact = pack()
  log(`packed ${artifact.relative} (${artifact.size} bytes, sha256 ${artifact.sha256})`)
  if (dryRun) {
    log('DRY_RUN_OK local gates and artifact passed; no git/npm remote writes performed')
    process.exit(0)
  }

  let npmAlready = false
  let npmLatest
  const existingVersion = npm(['view', `${name}@${version}`, 'version', 'dist.integrity', '--json'], { allowFail: true })
  if (existingVersion.status === 0) {
    const info = parseJson(existingVersion.stdout)
    const existingIntegrity = npmField(info, 'dist.integrity')
    if (existingIntegrity !== artifact.integrity) {
      fail(`${name}@${version} already exists on npm with different bytes (${existingIntegrity}); publish a new version instead of overwriting`)
    }
    npmAlready = true
    log(`npm already has ${name}@${version} with matching integrity; skipping publish`)
  } else if (!/E404|404 Not Found/.test(`${existingVersion.stderr}${existingVersion.stdout}`)) {
    fail('could not query npm for the existing version', existingVersion)
  }
  if (!prerelease) {
    const latest = npm(['view', name, 'dist-tags.latest', '--json'], { allowFail: true })
    if (latest.status === 0 && latest.stdout.trim() !== '') {
      npmLatest = parseJson(latest.stdout)
      if (newerSemver(npmLatest, version)) fail(`npm latest is already ${npmLatest}, which is newer than ${version}; refusing to move latest backwards`)
    }
  }

  if (!fs.existsSync(path.join(root, '.git'))) fail('not a git repository')
  const head = git(['rev-parse', 'HEAD']).stdout.trim()
  let localTag = git(['rev-parse', '-q', '--verify', `refs/tags/${tag}`], { allowFail: true })
  if (localTag.status !== 0) {
    git(['tag', '-a', tag, '-m', `${name} ${version}`])
    log(`created annotated tag ${tag} at ${head}`)
  }
  log(`pushing main and ${tag} to ${githubRepo}`)
  gitWithRetry(['push', '--atomic', 'origin', 'HEAD:refs/heads/main', `refs/tags/${tag}`])

  let releaseInfo
  const existingRelease = run('gh', ['release', 'view', tag, '--repo', githubRepo, '--json', 'tagName,isDraft,isPrerelease,url,assets'], { allowFail: true })
  if (existingRelease.status === 0) {
    releaseInfo = JSON.parse(existingRelease.stdout)
    if (releaseInfo.isDraft || releaseInfo.isPrerelease !== prerelease) fail(`GitHub release ${tag} exists with unexpected draft/prerelease state`)
    const hasAsset = releaseInfo.assets?.some((asset) => asset.name === artifact.filename)
    if (!hasAsset) {
      log(`GitHub release ${tag} exists but asset is missing; uploading ${artifact.filename}`)
      run('gh', ['release', 'upload', tag, artifact.relative, '--repo', githubRepo], { inherit: true })
    } else {
      log(`GitHub release ${tag} already has ${artifact.filename}; skipping upload`)
    }
  } else {
    const args = ['release', 'create', tag, artifact.relative, '--repo', githubRepo, '--title', `${name} ${tag}`, '--target', head, '--notes-file', releaseNotes()]
    if (prerelease) args.push('--prerelease', '--latest=false')
    else args.push('--latest')
    log(`creating GitHub release ${tag} with ${artifact.filename}`)
    run('gh', args, { inherit: true })
  }
  releaseInfo = JSON.parse(run('gh', ['release', 'view', tag, '--repo', githubRepo, '--json', 'tagName,isDraft,isPrerelease,url,assets']).stdout)
  const asset = releaseInfo.assets?.find((entry) => entry.name === artifact.filename)
  if (!asset) fail(`GitHub release ${tag} is missing asset ${artifact.filename}`)
  if (asset.digest && asset.digest.toLowerCase() !== `sha256:${artifact.sha256}`.toLowerCase()) {
    fail(`GitHub asset digest mismatch: ${asset.digest}`)
  }

  if (!npmAlready) await publishToNpm(artifact)
  let npmVerified
  const configuredTimeout = Number(process.env.NPM_VERIFY_TIMEOUT_MS)
  const verifyTimeoutMs = Number.isFinite(configuredTimeout) && configuredTimeout > 0 ? configuredTimeout : 15 * 60 * 1000
  const deadline = Date.now() + verifyTimeoutMs
  let attempts = 0
  for (;;) {
    attempts += 1
    const view = npm(['view', `${name}@${version}`, 'version', 'dist.integrity', 'dist.tarball', 'dist-tags', '--json'], { allowFail: true })
    if (view.status === 0) {
      try {
        const candidate = parseJson(view.stdout)
        if (candidate.version === version && npmField(candidate, 'dist.integrity') === artifact.integrity) {
          npmVerified = { ...candidate, integrity: npmField(candidate, 'dist.integrity'), tarball: npmField(candidate, 'dist.tarball') }
          break
        }
      } catch {}
    }
    const remaining = deadline - Date.now()
    if (remaining <= 0) break
    if (attempts === 1 || attempts % 10 === 0) {
      log(`waiting for npm registry validation of ${name}@${version} (${Math.ceil(remaining / 1000)}s remaining; new-package review can take minutes)`)
    }
    await sleep(Math.min(3000, remaining))
  }
  if (!npmVerified) {
    fail(`npm registry verification timed out after ${Math.round(verifyTimeoutMs / 1000)}s for ${name}@${version}; expected integrity ${artifact.integrity}. Publishing may still be under review: rerun the same release later to resume verification without republishing. Do not bump the version until checking npm stage/packument state.`)
  }
  const npmTagsResult = npm(['view', name, 'dist-tags', '--json'])
  const npmTags = JSON.parse(npmTagsResult.stdout)
  if (npmTags[distTag] !== version) fail(`npm dist-tag ${distTag} is ${npmTags[distTag]}, expected ${version}`)
  const remoteMain = gitWithRetry(['ls-remote', 'origin', 'refs/heads/main']).stdout.trim().split(/\s+/)[0]
  if (remoteMain !== head) fail(`remote main is ${remoteMain}, expected ${head}`)

  const manifest = {
    name,
    version,
    tag,
    distTag,
    prerelease,
    gitCommit: head,
    githubRepo,
    githubReleaseUrl: releaseInfo.url,
    githubAsset: { name: artifact.filename, size: asset.size, digest: asset.digest, sha256: artifact.sha256 },
    npm: { version: npmVerified.version, integrity: artifact.integrity, tarball: npmVerified.tarball, distTags: npmTags },
    artifact: { filename: artifact.filename, bytes: artifact.size, sha256: artifact.sha256 },
    verifiedAt: new Date().toISOString(),
  }
  fs.writeFileSync(path.join(releaseDir, 'release-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8')
  log(`SYNC_OK GitHub=${releaseInfo.url} npm=${npmVerified.tarball} sha256=${artifact.sha256}`)
  log(`npm registry became visible after ${attempts} verification attempt(s); manifest=${path.join(releaseDir, 'release-manifest.json')}`)
} catch (error) {
  console.error(`release: FAILED: ${error instanceof Error ? error.message : String(error)}`)
  if (artifact) console.error(`release: verified artifact retained at ${artifact.file} (sha256 ${artifact.sha256})`)
  process.exitCode = 1
}
