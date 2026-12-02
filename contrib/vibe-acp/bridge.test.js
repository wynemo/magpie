import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { access } from 'node:fs/promises'
import { VibePool } from './bridge.js'
import VibeACP from './index.js'

function pool(t, options = {}) {
  const pool = new VibePool({ command: process.execPath, args: [fileURLToPath(new URL('./fake-acp.js', import.meta.url))], ...options })
  t.after(() => pool.close())
  return pool
}
const body = (stream = false) => ({ model: 'devstral', messages: [{ role: 'system', content: 'Be concise' }, { role: 'user', content: 'Hello' }], stream })
const tool = { type: 'function', function: { name: 'Read', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }
const image = { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aRXsAAAAASUVORK5CYII=' } }

test('discovers only harness models and releases the process', async (t) => {
  const p = pool(t)
  const models = await p.models('key')
  assert.deepEqual(Object.keys(models), ['devstral'])
  assert.equal(p.sessions.size, 0)
})

test('configured vision support reaches the model list; unknown support stays unknown', async (t) => {
  const p = pool(t, { extraModels: [
    { id: 'vision', images: true }, { id: 'text-only', images: false },
  ] })
  const models = await p.models('key')
  assert.deepEqual(models.vision.capabilities.input, { text: true, image: true })
  assert.deepEqual(models['text-only'].capabilities.input, { text: true, image: false })
  assert.equal(models.devstral.capabilities?.input?.image, undefined)
})

test('inline user images survive streamed and whole turns and client tool continuation', async (t) => {
  for (const stream of [false, true]) {
    const p = pool(t)
    const request = { ...body(stream), tools: [tool] }
    request.messages[1].content = [{ type: 'text', text: 'expect-inline-images' }, image]
    const response = await p.fetch('key', request)
    const message = stream
      ? { role: 'assistant', content: null, tool_calls: (await response.text()).split('\n').filter((s) => s.startsWith('data: {')).flatMap((s) => JSON.parse(s.slice(6)).choices[0].delta.tool_calls ?? []).map(({ index, ...call }) => call) }
      : (await response.json()).choices[0].message
    assert.equal(message.tool_calls.length, 1)
    request.stream = false
    request.messages.push(message, { role: 'tool', tool_call_id: message.tool_calls[0].id, content: 'result' })
    assert.equal((await (await p.fetch('key', request)).json()).choices[0].finish_reason, 'tool_calls')
  }
})

test('images returned by the client Read tool reach the fresh ACP harness', async (t) => {
  const p = pool(t)
  const request = { ...body(), tools: [tool] }
  const message = (await (await p.fetch('key', request)).json()).choices[0].message
  request.messages.push(message, { role: 'tool', tool_call_id: message.tool_calls[0].id,
    content: [{ type: 'text', text: 'expect-inline-images' }, image] })
  assert.equal((await (await p.fetch('key', request)).json()).choices[0].finish_reason, 'tool_calls')
})

test('Pi text blocks, reserialized arguments and separate tool images resume the same ticket', async (t) => {
  for (const attachImages of [false, true]) {
    const p = pool(t)
    const request = { ...body(), tools: [tool] }
    request.messages[1].content = 'pi-reencoded'
    const message = (await (await p.fetch('key', request)).json()).choices[0].message
    assert.equal(typeof message.content, 'string')
    message.content = [{ type: 'text', text: message.content }]
    for (const call of message.tool_calls) call.function.arguments = JSON.stringify(JSON.parse(call.function.arguments), null, 2)
    request.messages.push(message, { role: 'tool', tool_call_id: message.tool_calls[0].id, content: attachImages ? 'expect-inline-images' : 'result' })
    if (attachImages) request.messages.push({ role: 'user', content: [{ type: 'text', text: 'Attached image(s) from tool result:' }, image] })
    await assert.rejects(p.fetch('other-key', request), /expired or its history changed/)
    const edited = structuredClone(request)
    edited.messages[2].content[0].text = 'Changed assistant reply'
    await assert.rejects(p.fetch('key', edited), /expired or its history changed/)
    assert.equal(p.continuations.size, 1)
    assert.equal((await (await p.fetch('key', request)).json()).choices[0].finish_reason, 'tool_calls')
    assert.equal(p.continuations.size, 1, 'the old ticket was consumed and replaced by the next tool call')
  }
})

test('Pi tool-image continuations cannot bypass expired tickets or omit parallel results', async (t) => {
  const p = pool(t)
  const request = { ...body(), tools: [tool] }
  request.messages[1].content = 'parallel'
  const message = (await (await p.fetch('key', request)).json()).choices[0].message
  request.messages.push(message, ...message.tool_calls.map((c) => ({ role: 'tool', tool_call_id: c.id, content: 'result' })),
    { role: 'user', content: [image] })
  if (message.tool_calls.length > 1) {
    const missing = structuredClone(request)
    missing.messages.splice(-2, 1)
    await assert.rejects(p.fetch('key', missing), /every outstanding/)
  }
  await p.close()
  await assert.rejects(p.fetch('key', request), /expired/)
})

test('whole and streamed replies include thought and real usage', async (t) => {
  for (const stream of [false, true]) {
    const p = pool(t)
    const response = await p.fetch('key', body(stream))
    if (stream) {
      assert.match(response.headers.get('content-type'), /event-stream/)
      const text = await response.text()
      assert.match(text, /"content":"Hello"/)
      assert.match(text, /"reasoning_content":"Thinking"/)
      assert.match(text, /"prompt_tokens":12/)
      assert.match(text, /data: \[DONE\]/)
    } else {
      const value = await response.json()
      assert.equal(value.choices[0].message.content, 'Hello')
      assert.equal(value.usage.prompt_tokens_details.cached_tokens, 2)
    }
  }
})

test('client reasoning none is sent to the harness as thinking off', async (t) => {
  const p = pool(t)
  const request = { ...body(), reasoning_effort: 'none' }
  request.messages[1].content = 'expect-thinking-off'
  const value = await (await p.fetch('key', request)).json()
  assert.equal(value.choices[0].message.content, 'Hello')
})

test('a harness producing neither output nor tools fails instead of waiting forever', async (t) => {
  const p = pool(t, { promptIdleMs: 40 })
  const request = body(true)
  request.messages[1].content = 'hang'
  const response = await p.fetch('key', request, AbortSignal.timeout(5000))
  await assert.rejects(response.text(), /Vibe has not produced/)
  await p.close()
  assert.equal(p.sessions.size, 0)
})

test('no Vibe executor remains active while the client executes a tool', async (t) => {
  const p = pool(t, { promptIdleMs: 40 })
  const request = { ...body(), tools: [tool] }
  const value = await (await p.fetch('key', request)).json()
  const message = value.choices[0].message
  await Promise.all([...p.continuations].map((ticket) => ticket.stopped))
  assert.equal(p.sessions.size, 0, 'no timed Vibe executor remains while the client works')
  assert.equal(p.continuations.size, 1)
  request.messages.push(message, { role: 'tool', tool_call_id: message.tool_calls[0].id, content: 'result' })
  const next = await (await p.fetch('key', request)).json()
  assert.equal(next.choices[0].finish_reason, 'tool_calls')
})

test('client tool results replay in a fresh harness; accounts and edited history stay apart', async (t) => {
  const p = pool(t)
  const request = { ...body(), tools: [tool] }
  for (let i = 0; i < 2; i++) {
    const response = await p.fetch('first-key', request)
    const value = await response.json()
    assert.equal(value.choices[0].finish_reason, 'tool_calls')
    const message = value.choices[0].message
    assert.equal(message.tool_calls[0].function.name, 'Read')
    assert.deepEqual(JSON.parse(message.tool_calls[0].function.arguments), { path: `file-${i}` })
    request.messages.push(message, { role: 'tool', tool_call_id: message.tool_calls[0].id, content: `result-${i}` })
    await assert.rejects(p.fetch('other-key', request), /expired or its history changed/)
    const edited = structuredClone(request)
    edited.messages[1].content = 'Edited'
    await assert.rejects(p.fetch('first-key', edited), /expired or its history changed/)
  }
  const value = await (await p.fetch('first-key', request)).json()
  assert.equal(value.choices[0].message.content, 'Hello:result-0:result-1')
})

test('abort and stream reader cancellation kill the harness and remove private config', async (t) => {
  for (const readerCancel of [false, true]) {
    const p = pool(t)
    const controller = new AbortController()
    const request = body(true)
    request.messages[1].content = 'hang'
    const response = await p.fetch('key', request, controller.signal)
    const session = [...p.sessions][0]
    const dir = session.dir
    const reader = response.body.getReader()
    await reader.read()
    if (readerCancel) await reader.cancel()
    else { controller.abort(); await session.close() }
    assert.equal(p.sessions.size, 0)
    await assert.rejects(access(dir))
  }
})

test('expired client tool calls cannot silently replay or fall back to API', async (t) => {
  const p = pool(t)
  const request = { ...body(), tools: [tool] }
  const value = await (await p.fetch('key', request)).json()
  request.messages.push(value.choices[0].message, { role: 'tool', tool_call_id: value.choices[0].message.tool_calls[0].id, content: 'result' })
  await p.close()
  await assert.rejects(p.fetch('key', request), /expired/)
})

test('official Vibe 3.1.5 accepts HTTP MCP despite omitting its capability', async (t) => {
  const p = pool(t, { args: [fileURLToPath(new URL('./fake-acp.js', import.meta.url)), '--omitted-mcp-capability'] })
  const response = await p.fetch('key', { ...body(), tools: [tool] })
  const value = await response.json()
  assert.equal(value.choices[0].finish_reason, 'tool_calls')
  assert.equal(value.choices[0].message.tool_calls[0].function.name, 'Read')
})

test('client MCP tools run under the official ACP auto-approve policy', async (t) => {
  const p = pool(t, { args: [fileURLToPath(new URL('./fake-acp.js', import.meta.url)), '--require-yolo'] })
  const value = await (await p.fetch('key', { ...body(), tools: [tool] })).json()
  assert.equal(value.choices[0].finish_reason, 'tool_calls')
})

test('native read intent is forwarded to the client instead of denied or executed locally', async (t) => {
  const p = pool(t, { args: [fileURLToPath(new URL('./fake-acp.js', import.meta.url)), '--native-tools'] })
  const request = { ...body(), tools: [tool] }
  const value = await (await p.fetch('key', request)).json()
  const call = value.choices[0].message.tool_calls[0]
  assert.equal(call.function.name, 'Read')
  assert.deepEqual(JSON.parse(call.function.arguments), { path: 'file-0' })
})

test('gateway JSON field order does not expire a pending client tool turn', async (t) => {
  const p = pool(t)
  const request = { ...body(), tools: [tool] }
  for (let i = 0; i < 2; i++) {
    const value = await (await p.fetch('key', request)).json()
    const message = value.choices[0].message
    for (const call of message.tool_calls) call.function = { arguments: call.function.arguments, name: call.function.name }
    if (message.content === null) delete message.content
    request.messages.push(message, { role: 'tool', tool_call_id: message.tool_calls[0].id, content: `result-${i}` })
    request.tools = request.tools.map((t) => ({ function: { parameters: t.function.parameters, description: t.function.description, name: t.function.name }, type: 'function' }))
  }
  const value = await (await p.fetch('key', request)).json()
  assert.equal(value.choices[0].message.content, 'Hello:result-0:result-1')
})

test('parallel MCP calls survive across client steps', async (t) => {
  const p = pool(t)
  const request = { ...body(), tools: [tool] }
  request.messages[1].content = 'parallel'
  const seen = new Set()
  for (let step = 0; step < 4; step++) {
    const value = await (await p.fetch('key', request)).json()
    const message = value.choices[0].message
    if (value.choices[0].finish_reason === 'stop') {
      assert.equal(seen.size, 3)
      assert.equal(message.content, 'Hello:file-0:file-1:file-2')
      return
    }
    request.messages.push(message)
    for (const call of message.tool_calls) {
      assert.ok(!seen.has(call.id), 'a tool call is delivered once')
      seen.add(call.id)
      request.messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.parse(call.function.arguments).path })
    }
  }
  assert.fail('parallel tools did not finish')
})

test('cancellation during startup cleans a partially created home', async (t) => {
  const p = pool(t)
  const controller = new AbortController()
  const listing = p.models('key', controller.signal)
  controller.abort()
  await assert.rejects(listing, /cancel/i)
  assert.equal(p.sessions.size, 0)
})

test('cancellation while selecting a model does not wait for the RPC deadline', async (t) => {
  const p = pool(t)
  const controller = new AbortController()
  const request = p.fetch('key', { ...body(), model: 'config-hang' }, controller.signal)
  while (![...p.sessions].some((s) => [...s.requests.values()].some((r) => r.method === 'session/set_config_option'))) {
    await new Promise(setImmediate)
  }
  controller.abort()
  await assert.rejects(request, /cancel/i)
  assert.equal(p.sessions.size, 0)
})

test('missing executable, unsupported model, remote image and forced tools fail explicitly', async (t) => {
  const p = pool(t)
  await assert.rejects(p.fetch('key', { ...body(), model: 'missing' }), /Model not offered/)
  await assert.rejects(p.fetch('key', { ...body(), tool_choice: 'required' }), /tool_choice/)
  const image = body()
  image.messages[1].content = [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }]
  await assert.rejects(p.fetch('key', image), /inline base64/)
  const missing = pool(t, { command: '/does-not-exist/vibe-acp', args: [] })
  await assert.rejects(missing.models('key'), /Cannot start vibe-acp/)
})

test('plugin advertises a local fetch and requires no direct Mistral inference', async () => {
  const plugin = await VibeACP()
  const cfg = {}
  await plugin.config(cfg)
  assert.equal(cfg.provider['vibe-acp'].npm, '@ai-sdk/openai-compatible')
  assert.equal(plugin.provider.id, 'vibe-acp')
  assert.equal(typeof plugin.provider.models, 'function')
  const loader = await plugin.auth.loader(async () => ({ type: 'api', key: 'test' }))
  assert.equal((await loader.fetch('https://vibe-acp.invalid/v1/embeddings')).status, 400)
})

test('ACP quota uses Vibe for chat keys and API for Studio; zero API is exhausted', async (t) => {
  const original = globalThis.fetch
  t.after(() => { globalThis.fetch = original })
  let kind = 'chat'
  globalThis.fetch = async (url, init) => {
    assert.equal(init.headers.Authorization, 'Bearer test-key')
    if (url.endsWith('/whoami')) return Response.json({ plan_type: kind })
    if (url.endsWith('/subscription')) return Response.json({ plan_name: 'EDU', payg_enabled: false, vibe_payg_enabled: true })
    assert.ok(url.endsWith('/budget'), 'quota reader must never request inference')
    return Response.json({ vibe_budget: { initial_budget: 150, usage_percentage: 40, payg_enabled: false }, api_budget: { initial_budget: 0 } })
  }
  const plugin = await VibeACP()
  let usage = await plugin.auth.usage(async () => ({ key: 'test-key' }))
  assert.equal(usage.plan, 'Student')
  assert.equal(usage.windows[0].aside, false)
  assert.equal(usage.windows[0].used, 40)
  assert.equal(usage.windows[1].aside, true)
  kind = 'api'
  usage = await plugin.auth.usage(async () => ({ key: 'test-key' }))
  assert.equal(usage.windows[0].aside, true)
  assert.equal(usage.windows[1].aside, false)
  assert.equal(usage.windows[1].used, 100)
})
