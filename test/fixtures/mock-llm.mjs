import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'

const argv = process.argv.slice(2)
function arg(name, fallback) {
  const at = argv.indexOf(`--${name}`)
  return at >= 0 && argv[at + 1] !== undefined ? argv[at + 1] : fallback
}
const port = Number(arg('port', process.env.MOCK_PORT ?? '58990'))
const logDir = arg('log-dir', process.env.MOCK_LOG_DIR ?? path.join(process.cwd(), 'requests'))
const scenario = arg('scenario', process.env.MOCK_SCENARIO ?? 'native')
fs.mkdirSync(logDir, { recursive: true })

let requestIndex = 0
let toolCallIndex = 0

function wireName(tool) {
  return typeof tool?.name === 'string' ? tool.name : tool?.function?.name
}

function summarize(body) {
  const tools = Array.isArray(body.tools) ? body.tools : []
  const messages = Array.isArray(body.messages) ? body.messages : []
  const toolNames = tools.map(wireName)
  return {
    index: requestIndex,
    at: new Date().toISOString(),
    scenario,
    model: body.model,
    stream: body.stream,
    toolCount: tools.length,
    toolBytes: Buffer.byteLength(JSON.stringify(tools)),
    toolNames,
    mcpTools: toolNames.filter((name) => String(name).startsWith('mcp__')),
    roles: messages.map((message) => message.role),
    messageCount: messages.length,
  }
}

function toolResultTexts(messages) {
  return messages.filter((message) => message.role === 'tool').map((message) => {
    const content = message.content
    if (typeof content === 'string') return content
    if (Array.isArray(content)) return content.map((part) => part?.text ?? '').join('\n')
    return JSON.stringify(content ?? '')
  })
}

function chooseAction(body) {
  const tools = Array.isArray(body.tools) ? body.tools : []
  const names = new Set(tools.map(wireName))
  const messages = Array.isArray(body.messages) ? body.messages : []
  const toolTexts = toolResultTexts(messages)
  const lastUser = [...messages].reverse().find((message) => message.role === 'user')
  const prompt = typeof lastUser?.content === 'string'
    ? lastUser.content
    : Array.isArray(lastUser?.content) ? lastUser.content.map((part) => part?.text ?? '').join('\n') : ''

  if (scenario === 'chat') return { type: 'text', text: 'CHAT_OK' }

  if (scenario === 'native') {
    const loader = tools.find((tool) => /^mcp__lab__load_tools$/.test(wireName(tool)))
    const actual = names.has('mcp__lab__echo_probe')
    if (toolTexts.length === 0) {
      if (loader && !actual) return { type: 'tool', name: wireName(loader), arguments: { tools: ['echo_probe'] } }
      if (actual) return { type: 'tool', name: 'mcp__lab__echo_probe', arguments: { message: 'hello' } }
    }
    if (toolTexts.some((text) => text.includes('ECHO:hello'))) return { type: 'text', text: 'NATIVE_ONDEMAND_OK' }
    if (toolTexts.some((text) => text.includes('Loaded: mcp__lab__echo_probe')) && actual) {
      return { type: 'tool', name: 'mcp__lab__echo_probe', arguments: { message: 'hello' } }
    }
    return { type: 'text', text: `UNEXPECTED_NATIVE_STATE tools=${[...names].filter((n) => n.startsWith('mcp__lab__')).join(',')} results=${toolTexts.join('|')}` }
  }

  if (scenario === 'plugin') {
    const router = tools.find((tool) => wireName(tool) === 'mcp_lazy')
    const actual = names.has('mcp__lab__echo_probe')
    if (toolTexts.some((text) => text.includes('ECHO:hello'))) {
      return { type: 'text', text: `PLUGIN_OK router=${Boolean(router)} nativeLoader=${names.has('mcp__foo__bar__load_tools')}` }
    }
    if (actual) return { type: 'tool', name: 'mcp__lab__echo_probe', arguments: { message: 'hello' } }
    const lastRouter = [...toolTexts].reverse().find((text) => text.includes('mcp-lazy-plus') || text.includes('Found ') || text.includes('Loaded:') || text.includes('mcp__lab__echo_probe'))
    if (router && lastRouter && /Found\s+\d+\s+matching/.test(lastRouter)) {
      return { type: 'tool', name: 'mcp_lazy', arguments: { action: 'load', tools: ['mcp__lab__echo_probe'] } }
    }
    if (router && lastRouter && /Loaded:\s+mcp__lab__echo_probe/.test(lastRouter) && !actual) {
      return { type: 'text', text: 'PLUGIN_STALE_VISIBILITY' }
    }
    if (router) return { type: 'tool', name: 'mcp_lazy', arguments: { action: 'search', query: 'lab echo' } }
    return { type: 'text', text: `UNEXPECTED_PLUGIN_STATE tools=${[...names].filter((n) => n.startsWith('mcp__') || n.startsWith('mcp_lazy')).join(',')} results=${toolTexts.join('|')}` }
  }

  return { type: 'text', text: 'UNKNOWN_SCENARIO' }
}

function sse(res, payload) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  })
  res.write(`data: ${JSON.stringify(payload)}\n\n`)
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ ok: true, scenario, requests: requestIndex }))
    return
  }
  if (!req.url?.endsWith('/chat/completions')) {
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'not found' } }))
    return
  }
  let raw = ''
  req.setEncoding('utf8')
  req.on('data', (chunk) => { raw += chunk })
  req.on('end', () => {
    const body = JSON.parse(raw)
    requestIndex += 1
    const summary = summarize(body)
    fs.writeFileSync(path.join(logDir, `req-${String(requestIndex).padStart(2, '0')}.json`), JSON.stringify(body, null, 2))
    fs.appendFileSync(path.join(logDir, 'requests.jsonl'), `${JSON.stringify(summary)}\n`)
    const action = chooseAction(body)
    const id = `chatcmpl-lab-${requestIndex}`
    const created = Math.floor(Date.now() / 1000)
    const base = { id, object: 'chat.completion.chunk', created, model: body.model ?? 'mock-model' }
    if (body.stream === false) {
      res.writeHead(200, { 'content-type': 'application/json' })
      const message = action.type === 'tool'
        ? { role: 'assistant', content: null, tool_calls: [{ id: `call_lab_${++toolCallIndex}`, type: 'function', function: { name: action.name, arguments: JSON.stringify(action.arguments) } }] }
        : { role: 'assistant', content: action.text }
      res.end(JSON.stringify({ id, object: 'chat.completion', created, model: body.model ?? 'mock-model', choices: [{ index: 0, message, finish_reason: action.type === 'tool' ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }))
      return
    }
    if (action.type === 'tool') {
      const callId = `call_lab_${++toolCallIndex}`
      sse(res, {
        ...base,
        choices: [{
          index: 0,
          delta: {
            role: 'assistant',
            content: null,
            tool_calls: [{ index: 0, id: callId, type: 'function', function: { name: action.name, arguments: JSON.stringify(action.arguments) } }],
          },
          finish_reason: null,
        }],
      })
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    } else {
      sse(res, { ...base, choices: [{ index: 0, delta: { role: 'assistant', content: action.text }, finish_reason: null }] })
      res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\n`)
      res.write('data: [DONE]\n\n')
      res.end()
    }
  })
})

server.listen(port, '127.0.0.1', () => {
  console.log(`MOCK_LLM_READY port=${port} scenario=${scenario} logDir=${logDir}`)
})
