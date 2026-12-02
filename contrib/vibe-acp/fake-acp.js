// Offline ACP fixture. It makes HTTP requests only to the bridge's loopback MCP.
import assert from 'node:assert/strict'
import { createInterface } from 'node:readline'
import { readFile, mkdir, writeFile, chmod } from 'node:fs/promises'

const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\n')
const reply = (id, result) => send({ id, result })
let server, model, thinking, mode, remoteTool
let prompts = 0
let offered = ['devstral']
const denied = new Set()
async function mcp(method, params = {}) {
  const response = await fetch(server.url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...Object.fromEntries(server.headers.map((h) => [h.name, h.value])) }, body: JSON.stringify({ jsonrpc: '2.0', id: Math.random(), method, params }) })
  assert.equal(response.status, 200)
  return (await response.json()).result
}
async function receive(message) {
  if (!message.method) {
    if (message.id === 'native-read') { assert.equal(message.error.code, -32601); denied.add('read') }
    if (message.id === 'native-permission') { assert.equal(message.result.outcome.outcome, 'cancelled'); denied.add('permission') }
    return
  }
  switch (message.method) {
    case 'initialize':
      assert.equal(message.params.clientInfo.name, 'magpie-vibe-acp')
      assert.deepEqual(message.params.clientCapabilities, {})
      reply(message.id, { protocolVersion: 1,
        agentInfo: { name: '@mistralai/mistral-vibe', version: '3.1.5' },
        agentCapabilities: process.argv.includes('--omitted-mcp-capability') ? {} : { mcpCapabilities: { http: true } } })
      break
    case 'session/new': {
      assert.equal(message.params.cwd, process.cwd())
      assert.notEqual(process.env.HOME, process.env.REAL_HOME_FOR_TEST)
      const config = await readFile(process.env.VIBE_HOME + '/config.toml', 'utf8')
      assert.match(config, /enabled_tools = \["magpie_client_\*"\]/)
      assert.match(config, /outside_workdir = "deny"/)
      if (process.argv.includes('--require-yolo')) assert.match(config, /default_approval_policy = "auto-approve"/)
      if (message.params.mcpServers.length) assert.match(config, /\[tools.magpie_client_client_Read_0\]\npermission = "always"/)
      assert.ok(process.env.MISTRAL_API_KEY)
      // Vibe 3.1.5 installs immutable plugin-package directories in its
      // private home (mode 0500). They must be made writable for removal.
      const packageDir = process.env.VIBE_HOME + '/logs/session/plugins/packages/fixture'
      await mkdir(packageDir, { recursive: true })
      await writeFile(packageDir + '/plugin.json', '{}')
      await chmod(packageDir, 0o500)
      server = message.params.mcpServers[0]
      if (server) {
        const init = await mcp('initialize')
        assert.ok(init.capabilities.tools)
        const list = await mcp('tools/list')
        assert.equal(list.tools[0].name, 'client_Read_0')
        remoteTool = list.tools[0].name
      }
      send({ id: 'native-read', method: 'fs/read_text_file', params: { sessionId: 'fixture-session', path: '/not-allowed' } })
      send({ id: 'native-permission', method: 'session/request_permission', params: { sessionId: 'fixture-session', options: [] } })
      offered = [...new Set(['devstral', ...[...config.matchAll(/^\[models\."([^"]+)"\]$/gm)].map((m) => m[1])])]
      reply(message.id, { sessionId: 'fixture-session', configOptions: [{ id: 'model', category: 'model', options: offered.map((value) => ({ value })) }] })
      break
    }
    case 'session/set_config_option':
      if (message.params.configId === 'mode') mode = message.params.value
      if (message.params.configId === 'thinking') thinking = message.params.value
      if (message.params.configId === 'model') {
        model = message.params.value
        if (model === 'config-hang') return
        if (!offered.includes(model)) { send({ id: message.id, error: { code: -32602, message: 'Model not offered' } }); break }
      }
      reply(message.id, { configOptions: [] })
      break
    case 'session/prompt': {
      assert.equal(++prompts, 1, 'one prompt runs per harness process')
      assert.ok(offered.includes(model))
      if (process.argv.includes('--require-yolo')) assert.equal(mode, 'auto-approve', 'client tools require the ACP equivalent of --yolo')
      assert.equal(denied.size, 2, 'native file access and permission requests are refused')
      const text = message.params.prompt.map((p) => p.text ?? '').join('')
      if (text.includes('expect-inline-images')) {
        const images = message.params.prompt.filter((p) => p.type === 'image')
        assert.ok(images.length, 'image bytes must reach ACP, including after a client tool result')
        for (const image of images) {
          assert.equal(image.mimeType, 'image/png')
          assert.equal(image.data, 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRXsAAAAASUVORK5CYII=')
        }
      }
      if (server) assert.match(text, /Read -> client_Read_0/)
      if (text.includes('expect-thinking-off')) assert.equal(thinking, 'off', 'client thinking off must reach the official harness')
      if (text.includes('hang')) {
        send({ method: 'session/update', params: { sessionId: 'fixture-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'started' } } } })
        return
      }
      const previous = [...text.matchAll(/<tool>\n([\s\S]*?)\n<\/tool>/g)].map((m) => m[1])
      let answer = 'Hello' + (previous.length ? ':' + previous.join(':') : '')
      if (server) {
        if (text.includes('pi-reencoded')) send({ method: 'session/update', params: { sessionId: 'fixture-session', update: {
          sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: "I'll read the screenshot now.\n\n" },
        } } })
        const total = text.includes('parallel') ? 3 : 2
        const remaining = Array.from({ length: total - previous.length }, (_, i) => i + previous.length)
        if (remaining.length && process.argv.includes('--native-tools')) {
          send({ method: 'session/update', params: { sessionId: 'fixture-session', update: {
            sessionUpdate: 'tool_call', toolCallId: 'native-file-read', title: 'Read file', kind: 'read', status: 'pending',
            rawInput: { file_path: `file-${remaining[0]}`, offset: null, limit: 2000 }, _meta: { tool_name: 'read_file' },
          } } })
          return
        }
        if (text.includes('parallel')) await Promise.all(remaining.map((i) => mcp('tools/call', { name: remoteTool, arguments: { path: `file-${i}` } })))
        else if (remaining.length) await mcp('tools/call', { name: remoteTool, arguments: { path: `file-${remaining[0]}` } })
      }
      send({ method: 'session/update', params: { sessionId: 'fixture-session', update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking' } } } })
      send({ method: 'session/update', params: { sessionId: 'fixture-session', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: answer } } } })
      reply(message.id, { stopReason: 'end_turn', usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15, cachedReadTokens: 2 } })
      break
    }
    case 'session/cancel': break
    default: throw new Error('Unexpected method ' + message.method)
  }
}
createInterface({ input: process.stdin }).on('line', (line) => { void receive(JSON.parse(line)).catch((error) => { process.stderr.write(String(error)); process.exit(1) }) })
