import readline from 'node:readline'

const count = Number(process.env.LAB_MOCK_TOOLS ?? '12')
const noisy = process.env.LAB_MOCK_RICH === '1'

const tools = [
  {
    name: 'echo_probe',
    description: 'Echo a short message back to the caller. LAB_ONDEMAND_ECHO_MARKER. ' + 'Echo probe description filler. '.repeat(noisy ? 12 : 0),
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Message to echo back. ' + 'Detailed argument help. '.repeat(noisy ? 18 : 0) },
      },
      required: ['message'],
    },
  },
]

for (let i = 1; i < count; i += 1) {
  const n = String(i).padStart(2, '0')
  const properties = {}
  for (let k = 0; k < (noisy ? 6 : 1); k += 1) {
    properties[`field_${k}`] = {
      type: 'string',
      description: `Argument ${k} for synthetic tool ${n}. ` + 'Keep this verbose so the schema has measurable weight. '.repeat(noisy ? 10 : 0),
    }
  }
  tools.push({
    name: `noise_${n}`,
    description: `Synthetic research tool number ${n} used only in the local lazy-loading benchmark. ` + 'It accepts several parameters and returns a deterministic acknowledgement. '.repeat(noisy ? 8 : 0),
    inputSchema: { type: 'object', properties, required: ['field_0'] },
  })
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity })

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`)
}

rl.on('line', (line) => {
  if (!line.trim()) return
  let request
  try {
    request = JSON.parse(line)
  } catch {
    return
  }
  if (request.id === undefined) return
  const { id, method, params } = request
  if (method === 'initialize') {
    send({
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'lab-mock-mcp', version: '1.0.0' },
      },
    })
    return
  }
  if (method === 'ping') {
    send({ jsonrpc: '2.0', id, result: {} })
    return
  }
  if (method === 'tools/list') {
    send({ jsonrpc: '2.0', id, result: { tools } })
    return
  }
  if (method === 'tools/call') {
    const name = params?.name
    const args = params?.arguments ?? {}
    if (name === 'echo_probe') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: `ECHO:${String(args.message ?? '')}` }],
          structuredContent: { echo: String(args.message ?? '') },
        },
      })
    } else if (typeof name === 'string' && name.startsWith('noise_')) {
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: `ACK:${name}:${String(args.field_0 ?? '')}` }] },
      })
    } else {
      send({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: `unknown tool: ${String(name)}` }] } })
    }
    return
  }
  send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${String(method)}` } })
})
