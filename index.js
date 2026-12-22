import { ROUTER_TOOL_NAME, buildCatalog, resolveTargets, searchCatalog } from './lib/core.js'

export const name = 'mcp-lazy-plus'
export const inject = ['tools']

const DEFAULTS = Object.freeze({
  retention: 'turn',
  maxExposedTools: 64,
  searchLimit: 8,
  alwaysVisible: [],
})
const CONFIG_KEYS = new Set(Object.keys(DEFAULTS))

export function normalizeConfig(raw) {
  if (raw === undefined || raw === null) raw = {}
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error('mcp-lazy-plus: config must be an object')
  const unknown = Object.keys(raw).filter((key) => !CONFIG_KEYS.has(key))
  if (unknown.length > 0) throw new Error(`mcp-lazy-plus: unknown config field(s): ${unknown.join(', ')}`)
  const retention = raw.retention ?? DEFAULTS.retention
  if (retention !== 'turn' && retention !== 'sticky') throw new Error('mcp-lazy-plus: retention must be "turn" or "sticky"')
  const maxExposedTools = raw.maxExposedTools ?? DEFAULTS.maxExposedTools
  if (!Number.isInteger(maxExposedTools) || maxExposedTools < 1) throw new Error('mcp-lazy-plus: maxExposedTools must be a positive integer')
  const searchLimit = raw.searchLimit ?? DEFAULTS.searchLimit
  if (!Number.isInteger(searchLimit) || searchLimit < 1 || searchLimit > 50) throw new Error('mcp-lazy-plus: searchLimit must be an integer from 1 to 50')
  const alwaysVisible = raw.alwaysVisible ?? DEFAULTS.alwaysVisible
  if (!Array.isArray(alwaysVisible) || alwaysVisible.some((entry) => typeof entry !== 'string' || entry.trim() === '')) {
    throw new Error('mcp-lazy-plus: alwaysVisible must be an array of non-empty server or tool names')
  }
  return {
    retention,
    maxExposedTools,
    searchLimit,
    alwaysVisible: [...new Set(alwaysVisible.map((entry) => entry.trim()))],
  }
}

function textOutput() {
  return {
    schema: {
      type: 'object',
      properties: { content: { type: 'array', items: {} } },
      required: ['content'],
    },
    render(_args, value) {
      return [{ type: 'text', text: value.content.map((block) => block.text ?? '').join('\n') }]
    },
  }
}

function makeRouterTool(actions) {
  return {
    name: ROUTER_TOOL_NAME,
    description: 'Search and load MCP tools on demand. Start with action="search"; load only the tools needed. Loaded tools appear on your next step; unload them when finished. Tools are never visible before loading.',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['search', 'load', 'unload', 'status'], description: 'search: find tools without exposing schemas; load: expose selected tools (or a whole server); unload: hide tools again; status: inspect catalog and exposure.' },
        query: { type: 'string', description: 'search: keywords, a server name, or a full tool name. Omit to list managed servers.' },
        server: { type: 'string', description: 'MCP server namespace, e.g. github. Required for loading a whole server; optional filter for search/tools.' },
        tools: { type: 'array', items: { type: 'string' }, description: 'Full names (mcp__server__tool) or unqualified names when server is given; omit on load to expose the whole server.' },
        retention: { type: 'string', enum: ['turn', 'sticky'], description: 'load: "turn" hides tools when this turn ends; "sticky" keeps them until unload or this live agent is disposed (not persisted across host restart). Defaults to plugin config.' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'search: maximum results to show.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
    output: textOutput(),
    timeoutMs: 10000,
    async execute(args, exec) {
      const text = await actions.execute(args, exec)
      return { content: [{ type: 'text', text }] }
    },
  }
}

export function apply(ctx, rawConfig) {
  const config = normalizeConfig(rawConfig)
  ctx.effect(() => install(ctx, config), ROUTER_TOOL_NAME)
}

function install(ctx, config) {
  let disposed = false
  let scheduled = false
  let unavailableLogged = false
  let catalog = buildCatalog([], { alwaysVisible: config.alwaysVisible })
  const agents = new Map()
  const disposers = []

  const log = (level, message) => {
    const sink = ctx.logger?.[level] ?? ctx.logger?.info
    if (typeof sink === 'function') sink.call(ctx.logger, `mcp-lazy-plus: ${message}`)
  }

  function summarizeCatalog() {
    return [...catalog.servers.values()]
      .map((server) => `${server.serverName}: ${server.tools.length}`)
      .join(', ')
  }

  function safeDispose(dispose, label) {
    if (typeof dispose !== 'function') return
    try {
      dispose()
    } catch (error) {
      log('warn', `${label} failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  function failOpen(state, error) {
    if (state.bypassSignature !== catalog.signature) {
      log('warn', `visibility disabled for agent ${String(state.agent.id)}: ${error instanceof Error ? error.message : String(error)}`)
    }
    state.bypassSignature = catalog.signature
    state.appliedKey = undefined
    const previous = state.restriction
    state.restriction = undefined
    safeDispose(previous, 'restriction cleanup after failure')
  }

  function applyVisibility(state, { force = false } = {}) {
    if (disposed || state.removed) return
    if (!force && state.bypassSignature === catalog.signature && state.restriction === undefined) return
    const desired = []
    for (const toolName of catalog.managed.keys()) {
      if (!state.exposures.has(toolName)) desired.push(toolName)
    }
    desired.sort()
    const key = desired.join('\n')
    if (state.appliedKey === key) return

    if (desired.length === 0) {
      const previous = state.restriction
      state.restriction = undefined
      state.appliedKey = ''
      state.bypassSignature = undefined
      safeDispose(previous, 'restriction removal')
      return
    }

    let next
    try {
      next = state.agent.ctx.tools.restrict({ deny: desired })
      if (typeof next !== 'function') throw new Error('tools.restrict() did not return a disposer')
    } catch (error) {
      failOpen(state, error)
      return
    }

    // Add the replacement before dropping the old mask, so there is no
    // synchronous window in which a stricter policy is briefly unguarded.
    const previous = state.restriction
    state.restriction = next
    state.appliedKey = key
    state.bypassSignature = undefined
    safeDispose(previous, 'previous restriction removal')
  }

  function ensureAgent(agent) {
    if (agent === undefined || agent === null || typeof agent !== 'object') return undefined
    const existing = agents.get(agent)
    if (existing !== undefined) return existing
    const state = {
      agent,
      sessionId: agent.session?.id,
      exposures: new Map(),
      restriction: undefined,
      appliedKey: undefined,
      bypassSignature: undefined,
      removed: false,
    }
    agents.set(agent, state)
    applyVisibility(state)
    return state
  }

  function stateForAgent(agent) {
    if (agent === undefined || agent === null) throw new Error(`${ROUTER_TOOL_NAME} requires an agent for this action`)
    return agents.get(agent) ?? ensureAgent(agent)
  }

  function removeAgent(agent) {
    const state = agents.get(agent)
    if (state === undefined) return
    state.removed = true
    agents.delete(agent)
    const previous = state.restriction
    state.restriction = undefined
    safeDispose(previous, 'agent restriction cleanup')
  }

  function reconcile() {
    if (disposed) return
    let next
    try {
      next = buildCatalog(ctx.tools.getAll(), { alwaysVisible: config.alwaysVisible })
    } catch (error) {
      for (const state of agents.values()) failOpen(state, error)
      if (!unavailableLogged) {
        unavailableLogged = true
        log('warn', `catalog unavailable; leaving MCP tools visible: ${error instanceof Error ? error.message : String(error)}`)
      }
      return
    }
    unavailableLogged = false
    catalog = next
    for (const state of agents.values()) {
      for (const toolName of [...state.exposures.keys()]) {
        if (!catalog.managed.has(toolName)) state.exposures.delete(toolName)
      }
      // Recovery from a transient restrict failure can happen while the tool
      // catalog itself is unchanged, so always retry after a successful read.
      applyVisibility(state, { force: true })
    }
  }

  function scheduleReconcile() {
    if (disposed || scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      reconcile()
    })
  }

  function formatServerSummary() {
    if (catalog.toolCount === 0 && catalog.nativeServers.size === 0) {
      return 'No MCP tools are visible to mcp-lazy-plus yet. If the session is idle, check that its MCP servers are connected.'
    }
    const lines = [`Managed MCP servers (${catalog.servers.size} servers, ${catalog.toolCount} tools hidden):`]
    for (const server of catalog.servers.values()) {
      lines.push(`- ${server.serverName}: ${server.tools.length} tools`)
    }
    if (catalog.nativeServers.size > 0) {
      lines.push(`Left to native on-demand loading: ${[...catalog.nativeServers].sort().join(', ')}`)
    }
    if (catalog.alwaysVisibleTools.size > 0) {
      lines.push(`Configured alwaysVisible: ${[...catalog.alwaysVisibleTools].sort().join(', ')}`)
    }
    if (catalog.servers.size > 0) lines.push('Use action="search" with a query to find tools.')
    return lines.join('\n')
  }

  function executeSearch(args, state) {
    const limit = args.limit ?? config.searchLimit
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error('limit must be an integer from 1 to 50')
    if (args.server !== undefined && typeof args.server !== 'string') throw new Error('server must be a string')
    const server = typeof args.server === 'string' ? args.server.trim() : undefined
    if (server !== undefined && server !== '' && !catalog.servers.has(server)) {
      if (catalog.nativeServers.has(server)) return `MCP server "${server}" uses native on-demand loading; keep using its own mcp__${server}__load_tools tool.`
      return `No managed MCP server named "${server}". ${formatServerSummary()}`
    }
    const query = typeof args.query === 'string' ? args.query : ''
    if (query.trim() === '' && (server === undefined || server === '')) return formatServerSummary()
    const narrowedServer = server === undefined || server === '' ? undefined : server
    const result = searchCatalog(catalog, { query, server: narrowedServer, limit })
    if (result.items.length === 0) {
      return `No managed MCP tools matched "${query}". Managed servers: ${summarizeCatalog() || '(none)'}.`
    }
    const header = result.listMode
      ? `Tools on MCP server "${narrowedServer}" (${result.total} total, showing ${result.items.length}):`
      : `Found ${result.total} matching managed MCP tools (showing ${result.items.length}):`
    const lines = [header]
    for (const item of result.items) {
      const mode = state?.exposures.get(item.name)
      lines.push(`- ${item.name}${mode === undefined ? '' : ` [visible: ${mode}]`} — ${item.description}`)
    }
    lines.push('Use action="load" with the desired full names (or server + tools) to expose schemas; tools become callable on the next step.')
    return lines.join('\n')
  }

  function executeLoad(args, exec) {
    const state = stateForAgent(exec.agent)
    const retention = args.retention ?? config.retention
    if (retention !== 'turn' && retention !== 'sticky') throw new Error('retention must be "turn" or "sticky"')
    const resolved = resolveTargets(catalog, { server: args.server, tools: args.tools })
    if (!resolved.ok) throw new Error(resolved.error)
    const newNames = resolved.targets.filter((name) => !state.exposures.has(name))
    if (state.exposures.size + newNames.length > config.maxExposedTools) {
      throw new Error(`maxExposedTools=${config.maxExposedTools} would be exceeded (${state.exposures.size} already visible, ${newNames.length} new). Unload tools or load a smaller subset.`)
    }
    for (const toolName of resolved.targets) state.exposures.set(toolName, retention)
    applyVisibility(state, { force: true })
    const already = resolved.targets.length - newNames.length
    const lines = [`Loaded: ${resolved.targets.join(', ')}.`]
    lines.push(`${newNames.length} newly exposed; ${already} already visible; ${state.exposures.size}/${config.maxExposedTools} tools visible to this agent. Retention: ${retention}${retention === 'turn' ? ' (hidden automatically at turn end)' : ' (stays until unload or this live agent is disposed)'}.`)
    lines.push('Call these tools on your next step.')
    return lines.join('\n')
  }

  function executeUnload(args, exec) {
    const state = stateForAgent(exec.agent)
    let names
    if (args.tools !== undefined) {
      const resolved = resolveTargets(catalog, { server: args.server, tools: args.tools })
      if (!resolved.ok) throw new Error(resolved.error)
      names = resolved.targets
    } else if (args.server !== undefined) {
      const server = args.server.trim()
      if (server === '') throw new Error('server must not be empty; omit server entirely to unload every managed tool')
      if (catalog.nativeServers.has(server)) return `MCP server "${server}" is managed by native on-demand loading; mcp-lazy-plus has no exposure to unload.`
      if (!catalog.servers.has(server)) throw new Error(`unknown managed MCP server "${server}"`)
      names = [...state.exposures.keys()].filter((name) => catalog.managed.get(name)?.serverName === server)
    } else {
      names = [...state.exposures.keys()]
    }
    const removed = names.filter((name) => state.exposures.delete(name))
    applyVisibility(state, { force: true })
    return `Unloaded ${removed.length} tool(s)${removed.length > 0 ? `: ${removed.join(', ')}` : ''}. ${state.exposures.size} tool(s) remain visible to this agent.`
  }

  function executeStatus(_args, exec) {
    reconcile()
    const state = exec.agent === undefined ? undefined : stateForAgent(exec.agent)
    const exposed = state === undefined ? [] : [...state.exposures].sort(([a], [b]) => a.localeCompare(b))
    const lines = [
      `mcp-lazy-plus status: managedServers=${catalog.servers.size}, managedTools=${catalog.toolCount}, schemaBytes=${catalog.schemaBytes}, retention=${config.retention}, maxExposedTools=${config.maxExposedTools}`,
      `servers: ${summarizeCatalog() || '(none)'}`,
    ]
    if (catalog.nativeServers.size > 0) lines.push(`nativeOnDemand: ${[...catalog.nativeServers].sort().join(', ')}`)
    if (catalog.alwaysVisibleTools.size > 0) lines.push(`alwaysVisible: ${[...catalog.alwaysVisibleTools].sort().join(', ')}`)
    if (state !== undefined) {
      lines.push(`agentExposed (${exposed.length}): ${exposed.length === 0 ? '(none)' : exposed.map(([tool, mode]) => `${tool} [${mode}]`).join(', ')}`)
      lines.push(`agentHidden: ${state.bypassSignature === catalog.signature ? 0 : catalog.toolCount - exposed.length}`)
      if (state.bypassSignature === catalog.signature) lines.push('visibility: bypassed after a restriction error; MCP tools are left visible for this agent')
    }
    return lines.join('\n')
  }

  const actions = {
    execute(args, exec) {
      if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new Error('arguments must be an object')
      if (!['search', 'load', 'unload', 'status'].includes(args.action)) throw new Error('action must be one of: search, load, unload, status')
      if (args.query !== undefined && typeof args.query !== 'string') throw new Error('query must be a string')
      if (args.server !== undefined && typeof args.server !== 'string') throw new Error('server must be a string')
      if (args.retention !== undefined && typeof args.retention !== 'string') throw new Error('retention must be "turn" or "sticky"')
      if (args.tools !== undefined && (!Array.isArray(args.tools) || args.tools.some((tool) => typeof tool !== 'string'))) throw new Error('tools must be an array of strings')
      reconcile()
      if (args.action === 'search') return executeSearch(args, exec.agent === undefined ? undefined : agents.get(exec.agent))
      if (args.action === 'load') return executeLoad(args, exec)
      if (args.action === 'unload') return executeUnload(args, exec)
      return executeStatus(args, exec)
    },
  }

  function clearTurnExposures(state, { retry = false } = {}) {
    if (state.removed) return
    const force = retry || state.bypassSignature !== undefined
    state.bypassSignature = undefined
    for (const [toolName, mode] of [...state.exposures]) {
      if (mode === 'turn') state.exposures.delete(toolName)
    }
    // Also retries a restriction that failed earlier and was bypassed for this agent.
    applyVisibility(state, { force })
  }

  function onSessionEvent(session, event) {
    if (event?.type !== 'turn/end' && event?.type !== 'turn/start') return
    for (const state of agents.values()) {
      if (state.sessionId !== undefined && state.sessionId === session?.id) clearTurnExposures(state, { retry: true })
    }
  }

  const offChange = ctx.on('tools/change', scheduleReconcile)
  const offCreated = ctx.on('agent/created', ({ agent }) => {
    ensureAgent(agent)
  })
  const offTurnStopping = ctx.on('agent/turn-stopping', ({ agent }) => {
    const state = agents.get(agent)
    if (state !== undefined) clearTurnExposures(state)
  })
  const offSession = ctx.on('session/event', onSessionEvent)
  const offDisposed = ctx.on('agent/disposed', ({ agent }) => removeAgent(agent))
  disposers.push(offChange, offCreated, offTurnStopping, offSession, offDisposed)

  let unregisterTool
  try {
    unregisterTool = ctx.tools.register(makeRouterTool(actions))
  } catch (error) {
    for (const dispose of disposers.reverse()) safeDispose(dispose, 'listener cleanup')
    throw error
  }

  try {
    for (const agent of ctx.get('agents')?.list?.() ?? []) ensureAgent(agent)
  } catch (error) {
    log('warn', `could not enumerate existing agents: ${error instanceof Error ? error.message : String(error)}`)
  }
  reconcile()

  return () => {
    if (disposed) return
    disposed = true
    for (const state of [...agents.values()]) removeAgent(state.agent)
    for (const dispose of disposers.reverse()) safeDispose(dispose, 'listener cleanup')
    safeDispose(unregisterTool, 'router unregister')
  }
}
