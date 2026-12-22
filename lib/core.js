import { createHash } from 'node:crypto'

export const ROUTER_TOOL_NAME = 'mcp_lazy'

const SERVER_NAME = /^[A-Za-z0-9_-]{1,32}$/

export function parseMcpToolName(name) {
  if (typeof name !== 'string' || !name.startsWith('mcp__')) return undefined
  const boundary = name.indexOf('__', 5)
  if (boundary < 0) return undefined
  const serverName = name.slice(5, boundary)
  const shortName = name.slice(boundary + 2)
  if (!SERVER_NAME.test(serverName) || shortName.length === 0) return undefined
  return { serverName, shortName }
}

function nativeOwnerOf(definition) {
  const guidance = definition.guidance
  if (guidance === null || typeof guidance !== 'object' || typeof guidance.section !== 'string') return undefined
  if (!guidance.section.startsWith('mcp:') || !guidance.section.endsWith(':tools')) return undefined
  const serverName = guidance.section.slice(4, -6)
  if (!SERVER_NAME.test(serverName)) return undefined
  return definition.name === `mcp__${serverName}__load_tools` ? serverName : undefined
}

export function buildCatalog(definitions, options = {}) {
  const routerName = options.routerName ?? ROUTER_TOOL_NAME
  const alwaysVisible = new Set(options.alwaysVisible ?? [])
  const candidates = [...(definitions ?? [])].filter((definition) => definition !== null && typeof definition === 'object' && definition.name !== routerName)
  const nativeServers = new Set()
  for (const definition of candidates) {
    const owner = nativeOwnerOf(definition)
    if (owner !== undefined) nativeServers.add(owner)
  }
  const nativeNames = [...nativeServers].sort((left, right) => right.length - left.length)
  const groups = new Map()

  for (const definition of candidates) {
    if (typeof definition.name !== 'string' || !definition.name.startsWith('mcp__')) continue
    // The native loader's guidance is the authoritative server identity. Its
    // name can contain "__" in a valid serverName, so first-delimiter parsing
    // would hide the loader of a native on-demand server and leave it usable
    // only through a policy that agent-scoped registrations bypass.
    const owner = nativeNames.find((serverName) => definition.name.startsWith(`mcp__${serverName}__`))
    const parsed = owner === undefined ? parseMcpToolName(definition.name) : { serverName: owner, shortName: definition.name.slice(owner.length + 7) }
    if (parsed === undefined) continue
    if (nativeServers.has(parsed.serverName)) continue
    let group = groups.get(parsed.serverName)
    if (group === undefined) {
      group = []
      groups.set(parsed.serverName, group)
    }
    const description = typeof definition.description === 'string' ? definition.description : ''
    const parameters = definition.parameters ?? {}
    const schema = { name: definition.name, description, parameters }
    group.push({
      name: definition.name,
      serverName: parsed.serverName,
      shortName: parsed.shortName,
      description,
      parameters,
      bytes: Buffer.byteLength(JSON.stringify(schema)),
    })
  }

  for (const tools of groups.values()) tools.sort((left, right) => left.name.localeCompare(right.name))

  const servers = new Map()
  const managed = new Map()
  const alwaysVisibleTools = new Set()

  for (const [serverName, tools] of [...groups].sort(([a], [b]) => a.localeCompare(b))) {
    if (alwaysVisible.has(serverName)) {
      for (const tool of tools) alwaysVisibleTools.add(tool.name)
      continue
    }
    const kept = []
    for (const tool of tools) {
      if (alwaysVisible.has(tool.name)) {
        alwaysVisibleTools.add(tool.name)
        continue
      }
      kept.push(tool)
      managed.set(tool.name, tool)
    }
    if (kept.length > 0) servers.set(serverName, { serverName, tools: kept })
  }

  const managedTools = [...managed.values()].sort((a, b) => a.name.localeCompare(b.name))
  const schemaBytes = managedTools.reduce((sum, tool) => sum + tool.bytes, 0)
  const signature = createHash('sha256').update(JSON.stringify({
    tools: managedTools.map((tool) => ({ name: tool.name, description: tool.description, parameters: tool.parameters })),
    nativeServers: [...nativeServers].sort(),
    alwaysVisible: [...alwaysVisibleTools].sort(),
  })).digest('hex')

  return {
    servers,
    managed,
    nativeServers,
    alwaysVisibleTools,
    toolCount: managedTools.length,
    schemaBytes,
    signature,
  }
}

function normalized(value) {
  return String(value ?? '').normalize('NFKC').toLowerCase()
}

function scoreTool(tool, query) {
  const q = normalized(query).trim()
  if (q === '') return 0
  const full = normalized(tool.name)
  const short = normalized(tool.shortName)
  const server = normalized(tool.serverName)
  const description = normalized(tool.description)
  const terms = q.split(/[^\p{L}\p{N}_-]+/u).filter(Boolean)
  let score = 0

  if (full === q) score += 1200
  if (short === q) score += 1000
  if (server === q) score += 250
  if (short.startsWith(q)) score += 300
  else if (short.includes(q)) score += 180
  if (full.includes(q)) score += 120
  if (server.includes(q)) score += 80
  if (description.includes(q)) score += 60

  for (const term of terms) {
    if (short === term) score += 160
    else if (short.includes(term)) score += 70
    if (full.includes(term)) score += 15
    if (server.includes(term)) score += 40
    if (description.includes(term)) score += 15
  }
  return score
}

function snippet(description, maxLength) {
  const line = description.replace(/\s+/g, ' ').trim()
  if (line === '') return '(no description)'
  if (line.length <= maxLength) return line
  return `${line.slice(0, Math.max(1, maxLength - 1)).trimEnd()}…`
}

export function searchCatalog(catalog, { query = '', server, limit = 8, descriptionMaxLength = 120 } = {}) {
  const hasQuery = normalized(query).trim() !== ''
  const pool = [...catalog.managed.values()].filter((tool) => server === undefined || tool.serverName === server)
  const items = []
  for (const tool of pool) {
    const score = hasQuery ? scoreTool(tool, query) : 0
    if (hasQuery && score <= 0) continue
    items.push({
      name: tool.name,
      serverName: tool.serverName,
      description: snippet(tool.description, descriptionMaxLength),
      score,
    })
  }
  items.sort((left, right) => right.score - left.score || left.name.localeCompare(right.name))
  return { items: items.slice(0, limit), total: items.length, listMode: !hasQuery }
}

export function resolveTargets(catalog, { server, tools } = {}) {
  const serverName = typeof server === 'string' ? server.trim() : ''
  if (serverName !== '') {
    if (catalog.nativeServers.has(serverName)) {
      return { ok: false, error: `server "${serverName}" already uses native on-demand loading; call mcp__${serverName}__load_tools instead` }
    }
    if (!catalog.servers.has(serverName)) {
      return { ok: false, error: `unknown managed MCP server "${serverName}"; managed servers: ${[...catalog.servers.keys()].join(', ') || '(none)'}` }
    }
  }

  if (tools !== undefined) {
    if (!Array.isArray(tools) || tools.some((tool) => typeof tool !== 'string')) {
      return { ok: false, error: 'tools must be an array of tool names' }
    }
    const tokens = [...new Set(tools.map((tool) => tool.trim()).filter(Boolean))]
    if (tokens.length === 0) return { ok: false, error: 'tools must contain at least one tool name' }
    const selected = []
    for (const token of tokens) {
      if (token.startsWith('mcp__')) {
        const tool = catalog.managed.get(token)
        if (tool === undefined) {
          return { ok: false, error: `"${token}" is not a managed MCP tool; use action "search" to find available names` }
        }
        if (serverName !== '' && tool.serverName !== serverName) {
          return { ok: false, error: `"${token}" belongs to server "${tool.serverName}", not "${serverName}"` }
        }
        selected.push(token)
        continue
      }
      const matches = [...catalog.managed.values()].filter((tool) => tool.shortName === token && (serverName === '' || tool.serverName === serverName))
      if (matches.length === 0) {
        return { ok: false, error: `no managed MCP tool named "${token}"${serverName === '' ? '' : ` on server "${serverName}"`}; use action "search" first` }
      }
      if (matches.length > 1) {
        return { ok: false, error: `tool name "${token}" is ambiguous; use a full name: ${matches.map((tool) => tool.name).join(', ')}` }
      }
      selected.push(matches[0].name)
    }
    return { ok: true, targets: [...new Set(selected)] }
  }

  if (serverName === '') {
    return { ok: false, error: 'provide tools, or server to expose every tool on one managed server' }
  }
  return { ok: true, targets: catalog.servers.get(serverName).tools.map((tool) => tool.name) }
}
