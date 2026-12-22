#!/usr/bin/env node
// Read-only preflight for a new DSH Desktop installation. Run through `npm run compat:check`.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
const defaultInstall = path.join(localAppData, 'Programs', 'DeepSeek Harness', 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai', 'dsh')
const installDir = process.env.DSH_INSTALL_DIR || defaultInstall

if (!installDir) {
  console.error('compat-check: DSH_INSTALL_DIR is unavailable and the standard Windows Desktop install was not found.')
  process.exit(2)
}

if (installDir.includes('.asar') && process.versions.electron === undefined && process.env.DSH_COMPAT_REEXEC !== '1') {
  const marker = installDir.search(/[\\/]resources[\\/]app\.asar/i)
  const electron = process.env.DSH_NODE_EXECUTABLE || (marker >= 0 ? `${installDir.slice(0, marker)}${path.sep}DeepSeek Harness.exe` : undefined)
  if (!electron || !fs.existsSync(electron)) {
    console.error('compat-check: cannot read app.asar with plain Node and DSH_NODE_EXECUTABLE was not found.')
    process.exit(2)
  }
  const result = spawnSync(electron, [fileURLToPath(import.meta.url)], {
    stdio: 'inherit',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_COMPAT_REEXEC: '1' },
  })
  if (result.error) {
    console.error(`compat-check: could not launch DSH's Electron runtime: ${result.error.message}`)
    process.exit(2)
  }
  process.exit(result.status ?? 1)
}

if (!fs.existsSync(installDir)) {
  console.error(`compat-check: installed DSH package not found at ${installDir}`)
  process.exit(2)
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

function readSource(packageName, relative) {
  const file = path.join(path.dirname(installDir), packageName, relative)
  return fs.readFileSync(file, 'utf8')
}

function readLib(packageName) {
  const dir = path.join(path.dirname(installDir), packageName, 'lib')
  return fs.readdirSync(dir)
    .filter((name) => name.endsWith('.js'))
    .map((name) => fs.readFileSync(path.join(dir, name), 'utf8'))
    .join('\n')
}

function parseVersion(value) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/.exec(value)
  if (!match) throw new Error(`invalid semver: ${value}`)
  return {
    parts: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] ? match[4].split('.').map((part) => /^\d+$/.test(part) ? Number(part) : part) : [],
  }
}

function compareVersions(left, right) {
  for (let i = 0; i < 3; i += 1) {
    if (left.parts[i] !== right.parts[i]) return left.parts[i] < right.parts[i] ? -1 : 1
  }
  const a = left.prerelease
  const b = right.prerelease
  if (a.length === 0 && b.length === 0) return 0
  if (a.length === 0) return 1
  if (b.length === 0) return -1
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    if (a[i] === undefined) return -1
    if (b[i] === undefined) return 1
    if (a[i] === b[i]) continue
    if (typeof a[i] === 'number' && typeof b[i] === 'number') return a[i] < b[i] ? -1 : 1
    if (typeof a[i] === 'number') return -1
    if (typeof b[i] === 'number') return 1
    return a[i] < b[i] ? -1 : 1
  }
  return 0
}

function satisfiesEngine(version, range) {
  if (typeof range !== 'string' || range.startsWith('workspace:')) return false
  let match = /^\^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(range.trim())
  if (match) {
    const lower = parseVersion(match[1])
    const target = parseVersion(version)
    if (compareVersions(target, lower) < 0) return false
    const upperMinor = lower.parts[0] === 0 ? lower.parts[1] + 1 : undefined
    if (lower.parts[0] === 0) return target.parts[0] === 0 && target.parts[1] === lower.parts[1] && target.parts[1] < upperMinor
    return target.parts[0] === lower.parts[0]
  }
  match = /^(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(range.trim())
  if (match) return compareVersions(parseVersion(version), parseVersion(match[1])) === 0
  return false
}

let failed = 0
function report(ok, label, detail) {
  if (!ok) failed += 1
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`)
}

const dshManifest = readJson(path.join(installDir, 'package.json'))
if (dshManifest.name !== '@deepseek-ai/dsh') {
  console.error(`compat-check: DSH_INSTALL_DIR does not name @deepseek-ai/dsh (got ${dshManifest.name}).`)
  process.exit(2)
}
const version = dshManifest.version
const engineRange = manifest.engines?.dsh
console.log(`Plugin ${manifest.name}@${manifest.version} → installed @deepseek-ai/dsh@${version}`)
console.log(`Declared engines.dsh=${engineRange}; Node=${process.versions.node}; Electron-Node=${Boolean(process.versions.electron)}\n`)

report(satisfiesEngine(version, engineRange), 'plugin declares compatibility with this exact installed version', `engines.dsh=${engineRange}`)
if (!satisfiesEngine(version, engineRange)) console.log('      The range is deliberately conservative. Adapt and validate the plugin, then raise engines.dsh in the same change.')

const toolsSource = readLib('dsh-tools')
report(/export\s*\{[^}]*\bToolsService\b/.test(toolsSource), 'dsh-tools exports ToolsService')
report(/getAll\s*\(\s*scope\s*\)\s*\{/.test(toolsSource), 'ToolsService.getAll(scope) still exists')
report(/restrict\s*\(\s*filter\s*\)\s*\{/.test(toolsSource), 'ToolsService.restrict(filter) still exists')
report(/["']tools\/change["']/.test(toolsSource), 'tools/change notification still exists')
report(/function projectToolSchema\s*\(/.test(toolsSource), 'tool schema projection (name/description/parameters) still exists')
report(/class ToolStep\b/.test(toolsSource), 'ToolStep declaration snapshot still exists')

const mcpSource = readSource('dsh-mcp-client', 'lib/index.js')
report(/McpToolLoader/.test(mcpSource), 'native MCP on-demand loader implementation still exists')
report(/LOADER_RAW_NAME\s*=\s*["']load_tools["']/.test(mcpSource), 'native loader raw name is still load_tools')
report(mcpSource.includes('section: `mcp:${serverName}:tools`'), 'native loader still exposes its mcp:<server>:tools guidance identity')
report(/toolLoading\s*:\s*z\.union\(\[\s*["']eager["']\s*,\s*["']on-demand["']\s*\]\)/.test(mcpSource), 'native toolLoading enum still contains eager and on-demand')
report(/createScope\s*\(\s*this\.ctx\s*,\s*agent\s*\)/.test(mcpSource), 'native loaded tools still register in a per-agent scope')
report(/["']agent\/disposed["']/.test(mcpSource), 'native loader still listens for agent/disposed')

let managerRow = ''
try { managerRow = readSource('dsh-mcp-manager', 'lib/server-row.js') } catch {}
report(/toolLoading/.test(managerRow), 'dsh-mcp-manager server rows still expose toolLoading', managerRow ? undefined : 'package layout changed')

const loopSource = readSource('dsh-agent-loop', 'lib/index.js')
report(loopSource.includes('agent/turn-stopping'), 'agent-loop still emits agent/turn-stopping')
report(loopSource.includes('"session/event"') && loopSource.includes('"turn/end"'), 'durable session/event still carries turn/end for error/abort cleanup')
const agentSource = readLib('dsh-agent')
const eventsSource = `${loopSource}\n${agentSource}`
report(eventsSource.includes('agent/created'), 'agent lifecycle still includes agent/created')
report(eventsSource.includes('agent/disposed'), 'agent lifecycle still includes agent/disposed')

try {
  const piAi = readSource('dsh-llm-pi-ai', 'lib/index.js')
  report(/openai-completions/.test(piAi), 'pi-ai adapter still present for the isolated runtime smoke harness', 'not a runtime dependency of the plugin')
} catch (error) {
  console.log(`INFO  pi-ai adapter not checked: ${error.message}`)
}

console.log(`\n${failed === 0 ? 'CONTRACTS_OK' : `CONTRACTS_FAILED (${failed})`}`)
console.log('Static contract checks do not prove behavior; next run `npm test` and the isolated runtime smoke test on the same host version.')
process.exit(failed === 0 ? 0 : 1)
