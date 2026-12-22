#!/usr/bin/env node
// End-to-end credential-free smoke on the installed DSH Desktop runtime.
// Creates a disposable DSH_HOME, packs this plugin, installs the tarball into
// that isolated profile, and records requests sent to a local mock LLM.
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const keep = process.argv.includes('--keep')
const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local')
const programs = path.join(localAppData, 'Programs', 'DeepSeek Harness')
const electron = process.env.DSH_NODE_EXECUTABLE || path.join(programs, 'DeepSeek Harness.exe')
const scopeDir = process.env.DSH_INSTALL_DIR
  ? path.dirname(process.env.DSH_INSTALL_DIR)
  : path.join(programs, 'resources', 'app.asar', 'dsh', 'node_modules', '@deepseek-ai')
const cliJs = path.join(scopeDir, 'dsh-desktop-host', 'lib', 'cli.js')
const mockMcp = path.join(root, 'test', 'fixtures', 'mock-mcp.mjs')
const mockLlm = path.join(root, 'test', 'fixtures', 'mock-llm.mjs')

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

async function freePort() {
  const server = net.createServer()
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const { port } = server.address()
  await new Promise((resolve) => server.close(resolve))
  return port
}

function startMock(scenario, logDir, port) {
  fs.mkdirSync(logDir, { recursive: true })
  const child = spawn(process.execPath, [mockLlm, '--port', String(port), '--scenario', scenario, '--log-dir', logDir], { stdio: ['ignore', 'pipe', 'pipe'] })
  return new Promise((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill()
      reject(new Error(`mock LLM did not become ready:\n${stdout}\n${stderr}`))
    }, 10000)
    child.stdout.on('data', (chunk) => {
      stdout += chunk
      if (stdout.includes('MOCK_LLM_READY')) {
        clearTimeout(timer)
        resolve(child)
      }
    })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.once('exit', (code) => {
      clearTimeout(timer)
      reject(new Error(`mock LLM exited early (${code}):\n${stdout}\n${stderr}`))
    })
  })
}

function stopMock(child) {
  if (!child || child.exitCode !== null) return
  child.kill()
}

function writeProfile(tempRoot, profile, port, { includeNative = false } = {}) {
  const dir = path.join(tempRoot, 'profiles', profile)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
    name: `dsh-profile-${profile}`,
    private: true,
    dependencies: {},
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-headless'] } },
  }, null, 2))
  fs.writeFileSync(path.join(dir, 'cordis.yml'), '[]\n')
  fs.writeFileSync(path.join(dir, 'pnpm-workspace.yaml'), 'packages: []\n')
  fs.writeFileSync(path.join(dir, 'cordis.patch.yml'), [
    '- id: llm-pi-ai',
    '  name: "@deepseek-ai/dsh-llm-pi-ai"',
    '  config:',
    '    providers:',
    '      lab-mock:',
    '        apiKeyEnv: LAB_FAKE_KEY',
    '        api: openai-completions',
    `        baseURL: http://127.0.0.1:${port}/v1`,
    '        models:',
    '          - id: mock-model',
    '            name: Lab mock model',
    '            contextWindow: 128000',
    '            maxTokens: 4096',
    '            input: [text]',
    '            reasoningEfforts: false',
    '        compat:',
    '          supportsDeveloperRole: false',
    '          supportsStore: false',
    '          supportsReasoningEffort: false',
    '          supportsUsageInStreaming: false',
    '          supportsFinishReason: true',
    '',
    '- id: agent-default-model',
    '  name: "@deepseek-ai/dsh-agent-default-model"',
    '  config:',
    '    provider: lab-mock',
    '    model: mock-model',
    '',
    '- insert:',
    '    - id: mcp-lab-smoke',
    "      name: '@deepseek-ai/dsh-mcp-client'",
    '      config:',
    '        serverName: lab',
    '        transport: stdio',
    `        command: '${process.execPath}'`,
    '        args:',
    `          - '${mockMcp}'`,
    '        env:',
    "          LAB_MOCK_TOOLS: '12'",
    "          LAB_MOCK_RICH: '1'",
    '        toolCallTimeoutMs: 10000',
    '        startupTimeoutMs: 10000',
    '        toolLoading: eager',
    ...(includeNative ? [
      '    - id: mcp-native-smoke',
      "      name: '@deepseek-ai/dsh-mcp-client'",
      '      config:',
      '        serverName: foo__bar',
      '        transport: stdio',
      `        command: '${process.execPath}'`,
      '        args:',
      `          - '${mockMcp}'`,
      '        env:',
      "          LAB_MOCK_TOOLS: '4'",
      '        toolCallTimeoutMs: 10000',
      '        startupTimeoutMs: 10000',
      '        toolLoading: on-demand',
    ] : []),
    '',
  ].join('\n'))
  return dir
}

function dshEnv(tempRoot, profile, extra = {}) {
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_HOME: tempRoot, DSH_PROFILE: profile, DSH_PROFILE_DIR: path.join(tempRoot, 'profiles', profile), LAB_FAKE_KEY: 'lab-key', ...extra }
  delete env.DSH_SESSION_ID
  delete env.DSH_WEB_URL
  return env
}

function launchDsh(args, options) {
  let last
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    last = spawnSync(electron, ['--expose-internals', cliJs, ...args], options)
    const code = last.error?.code
    if (!last.error && last.status !== null) return last
    if (!['EACCES', 'EBUSY', 'EPERM', 'ETIMEDOUT'].includes(code) || attempt === 4) return last
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1500 * attempt)
  }
  return last
}

function runDsh(tempRoot, profile, args) {
  return launchDsh(['--profile', profile, ...args], {
    cwd: path.join(tempRoot, 'workspace'),
    env: dshEnv(tempRoot, profile),
    encoding: 'utf8',
    timeout: 60000,
  })
}

function readRequests(logDir) {
  const file = path.join(logDir, 'requests.jsonl')
  if (!fs.existsSync(file)) return []
  return fs.readFileSync(file, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
}

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mcp-lazy-plus-smoke-'))
fs.mkdirSync(path.join(tempRoot, 'workspace'), { recursive: true })
let mock
let passed = false
try {
  console.log(`runtime-smoke: root=${tempRoot}`)
  assert(fs.existsSync(electron), `DSH Electron executable not found: ${electron}`)
  const versionResult = launchDsh(['--version'], { cwd: path.join(tempRoot, 'workspace'), env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 15000 })
  assert(versionResult.status === 0, `cannot launch DSH Desktop CLI at ${cliJs} (${versionResult.error?.code ?? versionResult.status}). If this is EACCES, the terminal cannot start the Desktop executable; run smoke/release from an Administrator PowerShell on Windows (this smoke must execute the real DSH runtime). Details: ${versionResult.stderr || versionResult.stdout || versionResult.error}`)
  const runtimeVersion = `${versionResult.stdout}`.trim().split(/\r?\n/).pop().trim()
  const port = await freePort()
  writeProfile(tempRoot, 'smoke-base', port)
  writeProfile(tempRoot, 'smoke-plugin', port)

  const packed = spawnSync(`npm pack --json --pack-destination "${tempRoot}"`, { cwd: root, encoding: 'utf8', shell: true })
  assert(packed.status === 0, `npm pack failed: ${packed.stderr}`)
  const packedReport = JSON.parse(packed.stdout)
  const packedEntry = Array.isArray(packedReport) ? packedReport[0] : Object.values(packedReport)[0]
  const tarballName = packedEntry.filename
  assert(tarballName === `dsh-mcp-lazy-plus-${JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version}.tgz` || tarballName.startsWith('dsh-mcp-lazy-plus-'), `unexpected pack result: ${tarballName}`)
  const tarball = path.join(tempRoot, tarballName)

  const logBase = path.join(tempRoot, 'runs', 'smoke-base')
  mock = await startMock('native', logBase, port)
  const base = runDsh(tempRoot, 'smoke-base', ['Please use the lab echo tool and report the result.'])
  stopMock(mock)
  mock = undefined
  assert(base.status === 0 && `${base.stdout}`.includes('NATIVE_ONDEMAND_OK'), `eager baseline failed: status=${base.status}\nstdout=${base.stdout}\nstderr=${base.stderr}`)
  const baseRequests = readRequests(logBase)
  const baseInitial = baseRequests.find((request) => request.toolCount > 0)
  assert(baseInitial?.mcpTools.includes('mcp__lab__echo_probe'), 'eager baseline did not expose the real MCP tool initially')

  const installed = spawnSync(electron, ['--expose-internals', cliJs, 'plugin', '--profile', 'smoke-plugin', 'add', `file:${tarball.replaceAll('\\', '/')}`], {
    cwd: tempRoot,
    env: dshEnv(tempRoot, 'smoke-plugin'),
    encoding: 'utf8',
    timeout: 120000,
  })
  assert(installed.status === 0, `isolated artifact install failed: status=${installed.status}\nstdout=${installed.stdout}\nstderr=${installed.stderr}`)

  const logPlugin = path.join(tempRoot, 'runs', 'smoke-plugin')
  mock = await startMock('plugin', logPlugin, port)
  const plug = runDsh(tempRoot, 'smoke-plugin', ['Please use the lab echo tool and report the result.'])
  stopMock(mock)
  mock = undefined
  assert(plug.status === 0 && `${plug.stdout}`.includes('PLUGIN_OK router=true'), `plugin run failed: status=${plug.status}\nstdout=${plug.stdout}\nstderr=${plug.stderr}`)
  const plugRequests = readRequests(logPlugin)
  const main = plugRequests.filter((request) => request.toolCount > 0)
  assert(main.length >= 3, `expected at least three main model requests, got ${main.length}`)
  const [initial, afterSearch, afterLoad] = main
  assert(initial.toolNames.includes('mcp_lazy'), 'router tool mcp_lazy missing from the initial request')
  assert(!initial.mcpTools.includes('mcp__lab__echo_probe'), 'hidden MCP tool leaked into the initial request')
  assert(!afterSearch.mcpTools.includes('mcp__lab__echo_probe') && afterSearch.toolBytes === initial.toolBytes, 'search changed tool visibility')
  assert(afterLoad.mcpTools.includes('mcp__lab__echo_probe'), 'load did not expose the requested tool on the following request')
  assert(afterLoad.toolCount === initial.toolCount + 1, 'exactly one tool should have been added after loading one tool')
  assert(afterLoad.toolBytes > afterSearch.toolBytes, 'load did not change the tool payload')

  function findSessionDirs(dir) {
    const found = []
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const full = path.join(dir, entry.name)
      if (/^session-[0-9a-f-]+$/.test(entry.name)) found.push(full)
      else found.push(...findSessionDirs(full))
    }
    return found
  }
  const sessionDir = findSessionDirs(path.join(tempRoot, 'sessions')).sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)[0]
  assert(sessionDir !== undefined, 'could not locate the headless session created by the plugin run')
  const sessionId = path.basename(sessionDir)
  const logTurn2 = path.join(tempRoot, 'runs', 'smoke-plugin-turn2')
  mock = await startMock('plugin', logTurn2, port)
  const turn2 = runDsh(tempRoot, 'smoke-plugin', ['--session-id', sessionId, 'This is a follow-up turn. The previous answer already covers it.'])
  stopMock(mock)
  mock = undefined
  assert(turn2.status === 0 && `${turn2.stdout}`.includes('PLUGIN_OK'), `turn-two resume failed: status=${turn2.status}\nstdout=${turn2.stdout}\nstderr=${turn2.stderr}`)
  const turn2Initial = readRequests(logTurn2).find((request) => request.toolCount > 0)
  assert(turn2Initial && turn2Initial.mcpTools.length === 0 && turn2Initial.toolNames.includes('mcp_lazy'), 'turn retention did not hide the loaded MCP tool on the next turn/process')

  // Coexistence: a native on-demand server whose legal serverName contains "__".
  // Its loader is identified by native guidance metadata, not first-delimiter parsing.
  writeProfile(tempRoot, 'smoke-coexist', port, { includeNative: true })
  const installedCoexist = spawnSync(electron, ['--expose-internals', cliJs, 'plugin', '--profile', 'smoke-coexist', 'add', `file:${tarball.replaceAll('\\', '/')}`], {
    cwd: tempRoot,
    env: dshEnv(tempRoot, 'smoke-coexist'),
    encoding: 'utf8',
    timeout: 120000,
  })
  assert(installedCoexist.status === 0, `coexistence profile install failed: ${installedCoexist.stdout}\n${installedCoexist.stderr}`)
  const logCoexist = path.join(tempRoot, 'runs', 'smoke-coexist')
  mock = await startMock('plugin', logCoexist, port)
  const coexistRun = runDsh(tempRoot, 'smoke-coexist', ['Please use the lab echo tool and report the result.'])
  stopMock(mock)
  mock = undefined
  assert(coexistRun.status === 0 && `${coexistRun.stdout}`.includes('PLUGIN_OK router=true nativeLoader=true'), `native coexistence failed: status=${coexistRun.status}\nstdout=${coexistRun.stdout}\nstderr=${coexistRun.stderr}`)
  const coexistMain = readRequests(logCoexist).filter((request) => request.toolCount > 0)
  assert(coexistMain.length >= 3, 'expected at least three main requests in coexistence run')
  const nativeLoaderName = 'mcp__foo__bar__load_tools'
  assert(coexistMain[0].mcpTools.length === 1 && coexistMain[0].mcpTools[0] === nativeLoaderName, `native loader visibility changed: ${coexistMain[0].mcpTools.join(', ')}`)
  assert(coexistMain[1].mcpTools.length === 1 && coexistMain[1].mcpTools[0] === nativeLoaderName, 'search disturbed native on-demand loader')
  assert(coexistMain[2].mcpTools.includes(nativeLoaderName) && coexistMain[2].mcpTools.includes('mcp__lab__echo_probe'), 'load did not coexist with native on-demand loader')

  console.log(JSON.stringify({
    ok: true,
    runtime: runtimeVersion,
    artifact: tarballName,
    eagerBaseline: { tools: baseInitial.toolCount, toolBytes: baseInitial.toolBytes, mcpTools: baseInitial.mcpTools.length },
    plugin: {
      initial: { tools: initial.toolCount, toolBytes: initial.toolBytes, mcpTools: initial.mcpTools },
      afterSearch: { tools: afterSearch.toolCount, toolBytes: afterSearch.toolBytes, mcpTools: afterSearch.mcpTools },
      afterLoad: { tools: afterLoad.toolCount, toolBytes: afterLoad.toolBytes, mcpTools: afterLoad.mcpTools },
      turnTwoInitial: { tools: turn2Initial.toolCount, toolBytes: turn2Initial.toolBytes, mcpTools: turn2Initial.mcpTools },
    },
    nativeCoexistence: {
      initial: { tools: coexistMain[0].toolCount, mcpTools: coexistMain[0].mcpTools },
      afterLoad: { tools: coexistMain[2].toolCount, mcpTools: coexistMain[2].mcpTools },
    },
  }, null, 2))
  passed = true
} catch (error) {
  console.error(`runtime-smoke FAILED: ${error instanceof Error ? error.stack || error.message : String(error)}`)
  process.exitCode = 1
} finally {
  stopMock(mock)
  if (passed && !keep) {
    try { fs.rmSync(tempRoot, { recursive: true, force: true }) } catch {}
  } else {
    console.log(`runtime-smoke artifacts kept at ${tempRoot}`)
  }
}
