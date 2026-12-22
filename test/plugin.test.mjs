import assert from 'node:assert/strict'
import test from 'node:test'
import { apply, normalizeConfig, inject, name } from '../index.js'
import { ROUTER_TOOL_NAME, buildCatalog, parseMcpToolName, resolveTargets, searchCatalog } from '../lib/core.js'

function mcp(name, description = '', parameters = { type: 'object', properties: {} }) {
  return { name, description, parameters }
}

function definition(name, description = '', parameters = { type: 'object', properties: {} }) {
  return { name, description, parameters, execute: async () => ({ content: [] }) }
}

class FakeContext {
  constructor({ existingAgents = [], failRestrict = false } = {}) {
    this.listeners = new Map()
    this.cleanups = []
    this.warnings = []
    this.definitions = new Map()
    this.restrictions = new WeakMap()
    this.agentList = [...existingAgents]
    this.failRestrict = failRestrict
    this.tools = {
      register: (tool) => {
        if (this.definitions.has(tool.name)) throw new Error(`duplicate tool ${tool.name}`)
        this.definitions.set(tool.name, tool)
        this.emit('tools/change')
        return () => {
          if (this.definitions.get(tool.name) === tool) {
            this.definitions.delete(tool.name)
            this.emit('tools/change')
          }
        }
      },
      getAll: (scope) => scope === undefined ? [...this.definitions.values()] : this.visible(scope).map((n) => this.definitions.get(n)),
      get: (name) => this.definitions.get(name),
    }
    this.logger = {
      info: () => {},
      warn: (message) => this.warnings.push(String(message)),
      error: (message) => this.warnings.push(String(message)),
    }
  }

  get(key) {
    return key === 'agents' ? { list: () => [...this.agentList] } : undefined
  }

  on(event, handler) {
    let set = this.listeners.get(event)
    if (!set) this.listeners.set(event, set = new Set())
    set.add(handler)
    return () => set.delete(handler)
  }

  emit(event, ...args) {
    for (const handler of [...(this.listeners.get(event) ?? [])]) handler(...args)
  }

  effect(factory) {
    const cleanup = factory()
    this.cleanups.push(cleanup)
    return cleanup
  }

  dispose() {
    for (const cleanup of this.cleanups.splice(0).reverse()) cleanup?.()
  }

  visible(agent) {
    const denied = new Set()
    for (const mask of this.restrictions.get(agent) ?? []) for (const name of mask) denied.add(name)
    return [...this.definitions.keys()].filter((name) => !denied.has(name)).sort()
  }

  restrict(agent, filter) {
    if (this.failRestrict) throw new Error('restrict unavailable')
    const mask = new Set(filter.deny)
    let set = this.restrictions.get(agent)
    if (!set) this.restrictions.set(agent, set = new Set())
    set.add(mask)
    this.emit('tools/change')
    return () => {
      if (set.delete(mask)) this.emit('tools/change')
    }
  }

  makeAgent(id = 'agent-1') {
    const agent = { id, session: { id: `session-${id}` } }
    agent.ctx = { tools: { restrict: (filter) => this.restrict(agent, filter) } }
    return agent
  }

  addAgent(agent) {
    this.agentList.push(agent)
    this.emit('agent/created', { agent, source: 'startup' })
    return agent
  }

  disposeAgent(agent) {
    this.agentList = this.agentList.filter((item) => item !== agent)
    this.emit('agent/disposed', { agent })
  }

  async call(agent, args) {
    const router = this.definitions.get(ROUTER_TOOL_NAME)
    assert.ok(router, 'router tool is registered')
    const value = await router.execute(args, { agent })
    return value.content.map((block) => block.text).join('\n')
  }
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve))
}

function seed(t, { config = {}, existingAgents = [], failRestrict = false } = {}) {
  const ctx = new FakeContext({ existingAgents, failRestrict })
  const rich = { type: 'object', properties: { payload: { type: 'string', description: 'Synthetic verbose schema field. '.repeat(12) } }, required: ['payload'] }
  ctx.tools.register(definition('read_file', 'Read a local file'))
  ctx.tools.register(definition('mcp__lab__echo_probe', 'Echo a short message. LAB_ECHO', rich))
  ctx.tools.register(definition('mcp__lab__noise_01', 'Synthetic research helper', rich))
  ctx.tools.register(definition('mcp__other__fetch_page', 'Fetch a web page from the internet', rich))
  ctx.tools.register(definition('mcp__other__echo_probe', 'Echo from another server', rich))
  apply(ctx, config)
  t.after(() => ctx.dispose())
  return ctx
}

test('package exports are the named function plugin contract', () => {
  assert.equal(name, 'mcp-lazy-plus')
  assert.deepEqual(inject, ['tools'])
  assert.equal(typeof apply, 'function')
})

test('normalizeConfig applies defaults and rejects invalid values', () => {
  assert.deepEqual(normalizeConfig(undefined), { retention: 'turn', maxExposedTools: 64, searchLimit: 8, alwaysVisible: [] })
  assert.deepEqual(normalizeConfig({ retention: 'sticky', maxExposedTools: 5, searchLimit: 3, alwaysVisible: [' lab ', 'lab', 'mcp__x__y'] }), {
    retention: 'sticky', maxExposedTools: 5, searchLimit: 3, alwaysVisible: ['lab', 'mcp__x__y'],
  })
  assert.throws(() => normalizeConfig({ retention: 'forever' }), /retention/)
  assert.throws(() => normalizeConfig({ maxExposedTools: 0 }), /maxExposedTools/)
  assert.throws(() => normalizeConfig({ searchLimit: 51 }), /searchLimit/)
  assert.throws(() => normalizeConfig({ alwaysVisible: [''] }), /alwaysVisible/)
  assert.throws(() => normalizeConfig({ unknown: true }), /unknown config/)
  assert.throws(() => normalizeConfig([]), /config must be an object/)
})

test('parseMcpToolName accepts MCP public names and rejects malformed ones', () => {
  assert.deepEqual(parseMcpToolName('mcp__lab__echo_probe'), { serverName: 'lab', shortName: 'echo_probe' })
  assert.equal(parseMcpToolName('mcp_lazy'), undefined)
  assert.equal(parseMcpToolName('mcp__lab__'), undefined)
  assert.equal(parseMcpToolName('mcp____x'), undefined)
  assert.equal(parseMcpToolName('mcp__bad name__x'), undefined)
})

test('catalog keeps native on-demand namespaces and alwaysVisible tools untouched', () => {
  const nativeLoader = mcp('mcp__native__load_tools', 'Native loader')
  nativeLoader.guidance = { section: 'mcp:native:tools', order: 'MCP_SERVERS' }
  const catalog = buildCatalog([
    mcp('mcp__lab__echo_probe', 'Echo'),
    mcp('mcp__lab__noise_01', 'Noise'),
    nativeLoader,
    mcp('mcp__native__echo_probe', 'Native loaded tool'),
    mcp('mcp__other__fetch_page', 'Fetch'),
    mcp('read_file', 'Builtin'),
    mcp('mcp_lazy', 'Router'),
  ], { alwaysVisible: ['mcp__other__fetch_page'] })
  assert.deepEqual([...catalog.servers.keys()], ['lab'])
  assert.equal(catalog.toolCount, 2)
  assert.deepEqual([...catalog.nativeServers], ['native'])
  assert.deepEqual([...catalog.alwaysVisibleTools], ['mcp__other__fetch_page'])
  assert.equal(catalog.managed.has('mcp__native__echo_probe'), false)
  assert.ok(catalog.schemaBytes > 0)
})

test('native admission uses loader guidance, not a raw load_tools name heuristic', () => {
  const eagerWithReservedName = buildCatalog([
    mcp('mcp__eager__load_tools', 'An ordinary MCP tool that happens to use the reserved raw name'),
    mcp('mcp__eager__other', 'Other eager tool'),
  ])
  assert.equal(eagerWithReservedName.nativeServers.size, 0)
  assert.equal(eagerWithReservedName.managed.has('mcp__eager__load_tools'), true)
  assert.equal(eagerWithReservedName.managed.has('mcp__eager__other'), true)

  const doubleUnderscoreLoader = mcp('mcp__foo__bar__load_tools', 'Native loader for a legal serverName containing __')
  doubleUnderscoreLoader.guidance = { section: 'mcp:foo__bar:tools', order: 'MCP_SERVERS' }
  const doubleUnderscore = buildCatalog([
    doubleUnderscoreLoader,
    mcp('mcp__foo__bar__helper', 'Loaded by native on-demand'),
    mcp('mcp__normal__echo', 'Normal eager server'),
  ])
  assert.deepEqual([...doubleUnderscore.nativeServers], ['foo__bar'])
  assert.deepEqual([...doubleUnderscore.managed.keys()], ['mcp__normal__echo'])
  assert.deepEqual([...doubleUnderscore.servers.keys()], ['normal'])

  const mismatchedGuidance = mcp('mcp__x__load_tools', 'Not a native loader')
  mismatchedGuidance.guidance = { section: 'mcp:other:tools', order: 'MCP_SERVERS' }
  const notNative = buildCatalog([mismatchedGuidance])
  assert.equal(notNative.nativeServers.size, 0)
  assert.equal(notNative.managed.has('mcp__x__load_tools'), true)
})

test('search ranks the requested tool first and reports total matches', () => {
  const catalog = buildCatalog([
    mcp('mcp__lab__echo_probe', 'Echo a short message'),
    mcp('mcp__other__echo_probe', 'Echo from another server'),
    mcp('mcp__other__fetch_page', 'Fetch a web page from the internet'),
  ])
  const echo = searchCatalog(catalog, { query: 'lab echo', limit: 1 })
  assert.equal(echo.total, 2)
  assert.equal(echo.items.length, 1)
  assert.equal(echo.items[0].name, 'mcp__lab__echo_probe')
  const fetched = searchCatalog(catalog, { query: 'web page' })
  assert.equal(fetched.items[0].name, 'mcp__other__fetch_page')
  const listed = searchCatalog(catalog, { server: 'lab' })
  assert.equal(listed.listMode, true)
  assert.equal(listed.items[0].name, 'mcp__lab__echo_probe')
  assert.equal(searchCatalog(catalog, { query: 'nonexistent-xyz' }).total, 0)
})

test('target resolution accepts full names, unique short names, and whole servers atomically', () => {
  const nativeLoader = mcp('mcp__native__load_tools')
  nativeLoader.guidance = { section: 'mcp:native:tools', order: 'MCP_SERVERS' }
  const catalog = buildCatalog([
    mcp('mcp__lab__echo_probe'),
    mcp('mcp__lab__noise_01'),
    mcp('mcp__other__fetch_page'),
    mcp('mcp__other__echo_probe'),
    nativeLoader,
  ])
  assert.deepEqual(resolveTargets(catalog, { tools: ['mcp__lab__echo_probe'] }), { ok: true, targets: ['mcp__lab__echo_probe'] })
  assert.deepEqual(resolveTargets(catalog, { server: 'lab', tools: ['echo_probe'] }), { ok: true, targets: ['mcp__lab__echo_probe'] })
  assert.deepEqual(resolveTargets(catalog, { server: 'lab' }).targets, ['mcp__lab__echo_probe', 'mcp__lab__noise_01'])
  assert.match(resolveTargets(catalog, { tools: ['echo_probe'] }).error, /ambiguous/)
  assert.match(resolveTargets(catalog, { server: 'native' }).error, /native on-demand/)
  assert.match(resolveTargets(catalog, { server: 'missing' }).error, /unknown managed/)
  assert.match(resolveTargets(catalog, { tools: ['mcp__lab__missing'] }).error, /not a managed/)
  assert.match(resolveTargets(catalog, {}).error, /provide tools/)
})

test('router starts with one tiny tool, hides all managed schemas, and leaves non-MCP tools visible', async (t) => {
  const ctx = seed(t)
  const agent = ctx.addAgent(ctx.makeAgent())
  assert.deepEqual(ctx.visible(agent), ['mcp_lazy', 'read_file'])
  const routerSize = Buffer.byteLength(JSON.stringify(ctx.definitions.get('mcp_lazy').parameters))
  const hiddenSize = [...ctx.definitions.values()].filter((tool) => tool.name.startsWith('mcp__')).reduce((sum, tool) => sum + Buffer.byteLength(JSON.stringify(tool.parameters)), 0)
  assert.ok(routerSize < hiddenSize)
  const output = await ctx.call(agent, { action: 'search', query: 'echo' })
  assert.match(output, /mcp__lab__echo_probe/)
  assert.match(output, /mcp__other__echo_probe/)
  assert.deepEqual(ctx.visible(agent), ['mcp_lazy', 'read_file'], 'search never exposes tools')
})

test('load exposes tools to the requesting agent only; unload hides them again', async (t) => {
  const ctx = seed(t)
  const agentA = ctx.addAgent(ctx.makeAgent('a'))
  const agentB = ctx.addAgent(ctx.makeAgent('b'))
  const loaded = await ctx.call(agentA, { action: 'load', server: 'lab', tools: ['echo_probe'] })
  assert.match(loaded, /Loaded: mcp__lab__echo_probe/)
  assert.match(loaded, /next step/)
  assert.deepEqual(ctx.visible(agentA), ['mcp__lab__echo_probe', 'mcp_lazy', 'read_file'])
  assert.deepEqual(ctx.visible(agentB), ['mcp_lazy', 'read_file'])
  const status = await ctx.call(agentA, { action: 'status' })
  assert.match(status, /agentExposed \(1\): mcp__lab__echo_probe \[turn\]/)
  const unloaded = await ctx.call(agentA, { action: 'unload', tools: ['mcp__lab__echo_probe'] })
  assert.match(unloaded, /Unloaded 1 tool/)
  assert.deepEqual(ctx.visible(agentA), ['mcp_lazy', 'read_file'])
  assert.deepEqual(ctx.visible(agentB), ['mcp_lazy', 'read_file'])
})

test('turn retention hides at turn end while sticky retention survives across turns of one live agent', async (t) => {
  const ctx = seed(t)
  const agent = ctx.addAgent(ctx.makeAgent())
  await ctx.call(agent, { action: 'load', server: 'lab', tools: ['echo_probe'] })
  await ctx.call(agent, { action: 'load', server: 'lab', tools: ['noise_01'], retention: 'sticky' })
  assert.deepEqual(ctx.visible(agent), ['mcp__lab__echo_probe', 'mcp__lab__noise_01', 'mcp_lazy', 'read_file'])
  ctx.emit('agent/turn-stopping', { agent })
  assert.deepEqual(ctx.visible(agent), ['mcp__lab__noise_01', 'mcp_lazy', 'read_file'])
  const status = await ctx.call(agent, { action: 'status' })
  assert.match(status, /agentExposed \(1\): mcp__lab__noise_01 \[sticky\]/)
})

test('maxExposedTools rejects an oversized load atomically without partial exposure', async (t) => {
  const ctx = seed(t, { config: { maxExposedTools: 2 } })
  const agent = ctx.addAgent(ctx.makeAgent())
  await ctx.call(agent, { action: 'load', tools: ['mcp__lab__echo_probe'] })
  await assert.rejects(() => ctx.call(agent, { action: 'load', server: 'other' }), /maxExposedTools=2/)
  assert.deepEqual(ctx.visible(agent), ['mcp__lab__echo_probe', 'mcp_lazy', 'read_file'])
  await ctx.call(agent, { action: 'load', tools: ['mcp__lab__echo_probe', 'mcp__lab__noise_01'] })
  assert.deepEqual(ctx.visible(agent), ['mcp__lab__echo_probe', 'mcp__lab__noise_01', 'mcp_lazy', 'read_file'])
  await assert.rejects(() => ctx.call(agent, { action: 'load', tools: ['mcp__other__fetch_page'] }), /maxExposedTools=2/)
})

test('tool catalog changes refresh deny lists, prune stale exposures, and keep custom namespaces visible', async (t) => {
  const ctx = seed(t)
  const agent = ctx.addAgent(ctx.makeAgent())
  await ctx.call(agent, { action: 'load', tools: ['mcp__lab__echo_probe'] })
  const disposeOld = ctx.tools.register(definition('mcp__lab__noise_02', 'New lab tool'))
  await flush()
  assert.deepEqual(ctx.visible(agent), ['mcp__lab__echo_probe', 'mcp_lazy', 'read_file'])
  const nativeLoader = definition('mcp__native__load_tools', 'Native loader')
  nativeLoader.guidance = { section: 'mcp:native:tools', order: 'MCP_SERVERS' }
  ctx.tools.register(nativeLoader)
  ctx.tools.register(definition('mcp__native__echo_probe', 'Native loaded tool'))
  await flush()
  assert.deepEqual(ctx.visible(agent), ['mcp__lab__echo_probe', 'mcp__native__echo_probe', 'mcp__native__load_tools', 'mcp_lazy', 'read_file'])
  const status = await ctx.call(agent, { action: 'status' })
  assert.match(status, /nativeOnDemand: native/)
  for (const tool of [...ctx.definitions.values()]) if (tool.name === 'mcp__lab__echo_probe') ctx.definitions.delete(tool.name)
  // Rebuild through a public registration change so the catalog drops the removed tool.
  disposeOld()
  ctx.tools.register(definition('mcp__lab__noise_03', 'Another lab tool'))
  await flush()
  assert.equal(ctx.visible(agent).includes('mcp__lab__echo_probe'), false)
  const after = await ctx.call(agent, { action: 'status' })
  assert.match(after, /agentExposed \(0\)/)
})

test('alwaysVisible servers and full tool names are excluded from management', async (t) => {
  const ctx = seed(t, { config: { alwaysVisible: ['other', 'mcp__lab__echo_probe'] } })
  const agent = ctx.addAgent(ctx.makeAgent())
  assert.deepEqual(ctx.visible(agent), ['mcp__lab__echo_probe', 'mcp__other__echo_probe', 'mcp__other__fetch_page', 'mcp_lazy', 'read_file'])
  const status = await ctx.call(agent, { action: 'status' })
  assert.match(status, /managedTools=1/)
  assert.match(status, /alwaysVisible: mcp__lab__echo_probe, mcp__other__echo_probe, mcp__other__fetch_page/)
})

test('existing agents are adopted at install, and disposal restores visibility and unregisters the router', async () => {
  const ctx = new FakeContext()
  const before = ctx.makeAgent('before')
  ctx.agentList.push(before)
  ctx.tools.register(definition('mcp__lab__echo_probe', 'Echo'))
  ctx.tools.register(definition('read_file', 'Read'))
  apply(ctx, {})
  assert.deepEqual(ctx.visible(before), ['mcp_lazy', 'read_file'])
  const added = ctx.makeAgent('after')
  ctx.addAgent(added)
  assert.deepEqual(ctx.visible(added), ['mcp_lazy', 'read_file'])
  ctx.dispose()
  assert.equal(ctx.definitions.has('mcp_lazy'), false)
  assert.deepEqual(ctx.visible(before), ['mcp__lab__echo_probe', 'read_file'])
  assert.deepEqual(ctx.visible(added), ['mcp__lab__echo_probe', 'read_file'])
  ctx.emit('agent/created', { agent: ctx.makeAgent('post'), source: 'startup' })
  assert.equal(ctx.definitions.has('mcp_lazy'), false)
})

test('agent disposal is idempotent and does not disturb other agents', async (t) => {
  const ctx = seed(t)
  const a = ctx.addAgent(ctx.makeAgent('a'))
  const b = ctx.addAgent(ctx.makeAgent('b'))
  await ctx.call(a, { action: 'load', tools: ['mcp__lab__echo_probe'] })
  ctx.disposeAgent(a)
  assert.deepEqual(ctx.visible(b), ['mcp_lazy', 'read_file'])
  assert.equal(ctx.definitions.has('mcp_lazy'), true)
})

test('a failing restriction boundary fails open, logs once, and retries when the catalog changes', async (t) => {
  const ctx = seed(t, { failRestrict: true })
  const agent = ctx.addAgent(ctx.makeAgent())
  assert.deepEqual(ctx.visible(agent), ['mcp__lab__echo_probe', 'mcp__lab__noise_01', 'mcp__other__echo_probe', 'mcp__other__fetch_page', 'mcp_lazy', 'read_file'])
  assert.equal(ctx.warnings.filter((line) => line.includes('visibility disabled')).length, 1)
  const status = await ctx.call(agent, { action: 'status' })
  assert.match(status, /visibility: bypassed/)
  ctx.failRestrict = false
  ctx.tools.register(definition('mcp__lab__noise_02', 'New tool triggers retry'))
  await flush()
  assert.deepEqual(ctx.visible(agent), ['mcp_lazy', 'read_file'])
  assert.equal((await ctx.call(agent, { action: 'status' })).includes('visibility: bypassed'), false)
})

test('a bypassed restriction is retried at the next turn boundary', async (t) => {
  const ctx = seed(t, { failRestrict: true })
  const agent = ctx.addAgent(ctx.makeAgent())
  assert.ok(ctx.visible(agent).includes('mcp__lab__echo_probe'))
  ctx.failRestrict = false
  ctx.emit('agent/turn-stopping', { agent })
  assert.deepEqual(ctx.visible(agent), ['mcp_lazy', 'read_file'])
})

test('transient restrict failure recovers on status/load without requiring a catalog change', async (t) => {
  const ctx = seed(t, { failRestrict: true })
  const agent = ctx.addAgent(ctx.makeAgent())
  assert.ok(ctx.visible(agent).includes('mcp__lab__echo_probe'))
  ctx.failRestrict = false
  const status = await ctx.call(agent, { action: 'status' })
  assert.deepEqual(ctx.visible(agent), ['mcp_lazy', 'read_file'])
  assert.equal(status.includes('visibility: bypassed'), false)
  const loaded = await ctx.call(agent, { action: 'load', tools: ['mcp__lab__echo_probe'] })
  assert.match(loaded, /Loaded: mcp__lab__echo_probe/)
  assert.deepEqual(ctx.visible(agent), ['mcp__lab__echo_probe', 'mcp_lazy', 'read_file'])
})

test('turn/end and next turn/start clean turn exposures even when turn-stopping never fired', async (t) => {
  const ctx = seed(t)
  const agent = ctx.addAgent(ctx.makeAgent())
  await ctx.call(agent, { action: 'load', server: 'lab', tools: ['echo_probe'] })
  ctx.emit('session/event', { id: 'another-session' }, { type: 'turn/end' })
  assert.ok(ctx.visible(agent).includes('mcp__lab__echo_probe'), 'unrelated session events must not clear this agent')
  ctx.emit('session/event', agent.session, { type: 'turn/end' })
  assert.deepEqual(ctx.visible(agent), ['mcp_lazy', 'read_file'])
  await ctx.call(agent, { action: 'load', server: 'lab', tools: ['echo_probe'] })
  await ctx.call(agent, { action: 'load', server: 'lab', tools: ['noise_01'], retention: 'sticky' })
  ctx.emit('session/event', agent.session, { type: 'turn/start' })
  assert.deepEqual(ctx.visible(agent), ['mcp__lab__noise_01', 'mcp_lazy', 'read_file'])
})

test('unload validates server type and does not treat bad input as unload-all', async (t) => {
  const ctx = seed(t)
  const agent = ctx.addAgent(ctx.makeAgent())
  await ctx.call(agent, { action: 'load', server: 'lab' })
  await assert.rejects(() => ctx.call(agent, { action: 'unload', server: 123 }), /server must be a string/)
  await assert.rejects(() => ctx.call(agent, { action: 'unload', server: '   ' }), /server must not be empty/)
  assert.deepEqual(ctx.visible(agent), ['mcp__lab__echo_probe', 'mcp__lab__noise_01', 'mcp_lazy', 'read_file'])
  await assert.rejects(() => ctx.call(agent, { action: 'unload', tools: 'mcp__lab__echo_probe' }), /tools must be an array of strings/)
  await assert.rejects(() => ctx.call(agent, { action: 'search', query: 42 }), /query must be a string/)
  assert.deepEqual(ctx.visible(agent), ['mcp__lab__echo_probe', 'mcp__lab__noise_01', 'mcp_lazy', 'read_file'])
  const out = await ctx.call(agent, { action: 'unload' })
  assert.match(out, /Unloaded 2 tool/)
  assert.deepEqual(ctx.visible(agent), ['mcp_lazy', 'read_file'])
})

test('search handles empty catalogs and status remains usable without an agent', async (t) => {
  const ctx = seed(t)
  const output = await ctx.call(undefined, { action: 'status' })
  assert.match(output, /managedServers=2, managedTools=4/)
  const listed = await ctx.call(undefined, { action: 'search' })
  assert.match(listed, /Managed MCP servers \(2 servers, 4 tools hidden\)/)
  await assert.rejects(() => ctx.call(undefined, { action: 'load', server: 'lab' }), /requires an agent/)
  const empty = new FakeContext()
  apply(empty, {})
  t.after(() => empty.dispose())
  assert.match(await empty.call(undefined, { action: 'search' }), /No MCP tools are visible/)
})
