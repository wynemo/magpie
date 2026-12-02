import { spawn } from 'node:child_process'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, rm, realpath, chmod, lstat, readdir } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'

const packageInfo = { name: 'magpie-vibe-acp', version: '0.1.0' }
// Gateway protocol conversion can reorder object members. Match their values,
// not the insertion order a particular JSON encoder happened to choose.
const digest = (value) => createHash('sha256').update(JSON.stringify(value, (_, v) =>
  v && typeof v === 'object' && !Array.isArray(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, v[k]])) : v)).digest('hex')
const badRequest = (message) => Object.assign(new Error(message), { status: 400 })
const abortError = () => new DOMException('Request cancelled', 'AbortError')
const MAX_BYTES = 16 * 1024 * 1024
// Pi re-encodes assistant text as blocks and parses/re-serializes arguments.
// Match the content, not those equivalent wire representations.
const textContent = (content) => Array.isArray(content) && content.every((p) => p.type === 'text' && typeof p.text === 'string')
  ? content.map((p) => p.text).join('') : content ?? ''
const argumentsOf = (args) => { try { return JSON.parse(args) } catch { return args } }
const transcript = (messages) => messages.map((m) => ({ role: m.role, content: textContent(m.content),
  ...(m.tool_calls ? { tool_calls: m.tool_calls.map((c) => ({ id: c.id, type: c.type,
    function: { name: c.function.name, arguments: argumentsOf(c.function.arguments) } })) } : {}),
  ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
}))

// Chat Completions tool messages cannot carry images in Pi. It sends their
// bytes in a user message after the results, with this fixed label.
const toolImages = (m) => m.role === 'user' && Array.isArray(m.content)
  && m.content.some((p) => p.type === 'image_url')
  && m.content.every((p) => p.type === 'image_url' || (p.type === 'text' && p.text === 'Attached image(s) from tool result:'))
const toolTail = (tail) => tail.length > 0 && tail.some((m) => m.role === 'tool')
  && tail.every((m) => m.role === 'tool' || toolImages(m))

// Harness execution ends at the client tool boundary. Continuation tickets
// bind returned results to the exact account and transcript, without keeping
// Vibe's time-limited programmatic executor alive while the client works.
export class VibePool {
  constructor({ command = process.env.VIBE_ACP_COMMAND || 'vibe-acp', args = [], idleMs = 1_800_000, rpcMs = 30_000, promptIdleMs = 120_000, extraModels = [] } = {}) {
    if (!Array.isArray(extraModels) || extraModels.some((m) => !/^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/.test(m.id ?? ''))) throw new Error('Invalid Vibe extra model id')
    this.options = { command, args, idleMs, rpcMs, promptIdleMs, extraModels }
    this.sessions = new Set()
    this.continuations = new Set()
  }

  async models(key, signal) {
    if (!key) throw new Error('Sign in with a Mistral Vibe API key first')
    const session = new Session(this, key, { messages: [], tools: [] })
    this.sessions.add(session)
    try {
      const offered = await session.start(signal)
      return Object.fromEntries(offered.map((m) => {
        const configured = this.options.extraModels.find((extra) => extra.id === m.value)
        return [m.value, {
          id: m.value, name: m.name || m.value,
          api: { npm: '@ai-sdk/openai-compatible', url: 'https://vibe-acp.invalid/v1' },
          tool_call: true,
          ...(typeof configured?.images === 'boolean' ? {
            capabilities: { input: { text: true, image: configured.images } },
          } : {}),
        }]
      }))
    } finally {
      await session.close()
    }
  }

  async fetch(key, body, signal) {
    if (!key) throw new Error('Sign in with a Mistral Vibe API key first')
    validate(body)
    if (signal?.aborted) throw abortError()
    const identity = digest([key, body.model, thinkingOf(body), body.tools ?? [], transcript(body.messages.filter((m) => m.role === 'system' || m.role === 'developer'))])
    let resumed = false
    // Match every outstanding call before replaying the returned client results.
    for (const session of this.continuations) {
      if (session.identity !== identity) continue
      if (digest(transcript(body.messages.slice(0, session.prefix.length))) !== digest(transcript(session.prefix))) continue
      const tail = body.messages.slice(session.prefix.length)
      if (!toolTail(tail)) continue
      const ids = tail.filter((m) => m.role === 'tool').map((m) => m.tool_call_id)
      if (ids.some((id) => !session.pending.has(id))) continue
      if (new Set(ids).size !== ids.length || ids.length !== session.pending.size) throw badRequest('Return every outstanding Vibe tool result once')
      clearTimeout(session.timer)
      this.continuations.delete(session)
      await session.stopped
      resumed = true
      break
    }
    // A lost or expired MCP turn cannot be continued by inventing a new one.
    const lastCall = body.messages.findLastIndex((m) => m.role === 'assistant')
    if (!resumed && (body.messages.at(-1)?.role === 'tool'
      || (body.messages[lastCall]?.tool_calls?.length && toolTail(body.messages.slice(lastCall + 1))))) {
      throw badRequest('Vibe tool session expired or its history changed; retry the turn before the tool call')
    }
    const session = new Session(this, key, body)
    session.identity = identity
    this.sessions.add(session)
    try {
      await session.start(signal)
      return await session.prompt(body, signal)
    } catch (error) {
      await session.close(error)
      throw error
    }
  }

  async close() {
    for (const ticket of this.continuations) clearTimeout(ticket.timer)
    this.continuations.clear()
    await Promise.all([...this.sessions].map((s) => s.close()))
  }
}

function validate(body) {
  if (!body || typeof body.model !== 'string' || !Array.isArray(body.messages) || !body.messages.length) throw badRequest('A model and messages are required')
  if (Buffer.byteLength(JSON.stringify(body)) > MAX_BYTES) throw badRequest('Vibe request exceeds 16 MiB')
  if (body.tool_choice && body.tool_choice !== 'auto' && body.tool_choice !== 'none') throw badRequest('Vibe ACP supports auto or none tool_choice only')
  if (body.tools && (!Array.isArray(body.tools) || body.tools.some((t) => t.type !== 'function' || !t.function?.name))) throw badRequest('Vibe ACP supports function tools only')
  if (body.n && body.n !== 1) throw badRequest('Vibe ACP returns one choice')
}

function modelOptions(options = []) {
  const model = options.find((o) => o.id === 'model' || o.category === 'model')
  return (model?.options ?? []).flatMap((o) => o.options ?? [o]).filter((o) => typeof o.value === 'string')
}

const toolName = (tool, index) => `client_${tool.function.name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40)}_${index}`

function clientCallOf(update, tools) {
  const native = update._meta?.tool_name
  const aliases = { bash: ['bash'], read_file: ['read_file', 'read'], write_file: ['write_file', 'write'], edit: ['edit'] }
  if (!Object.hasOwn(aliases, native) || !update.rawInput || typeof update.rawInput !== 'object') return
  const tool = tools.find((t) => aliases[native].includes(t.function.name.toLowerCase()))
  if (!tool) return
  const properties = tool.function.parameters?.properties ?? {}
  const input = update.rawInput
  const args = {}
  const mapping = { file_path: ['file_path', 'path'], old_string: ['old_string', 'oldText'], new_string: ['new_string', 'newText'] }
  // Pi's edit replaces one occurrence. Never silently turn replace-all into it.
  if (input.replace_all && !properties.replace_all) return
  if (input.changes) return
  for (const [name, value] of Object.entries(input)) {
    const target = (mapping[name] ?? [name]).find((key) => Object.hasOwn(properties, key))
    if (target && value != null) args[target] = value
  }
  if ((tool.function.parameters?.required ?? []).some((name) => !Object.hasOwn(args, name))) return
  return { id: 'call_' + randomUUID().replaceAll('-', ''), type: 'function', function: { name: tool.function.name, arguments: JSON.stringify(args) } }
}

function thinkingOf(body) {
  const level = body.reasoning_effort ?? body.reasoning?.effort ?? 'off'
  if (typeof level !== 'string') throw badRequest('Vibe reasoning effort must be a string')
  return level === 'none' ? 'off' : level
}

class Session {
  constructor(pool, key, body) {
    this.pool = pool
    this.key = key
    this.body = body
    this.pending = new Map()
    this.requests = new Map()
    this.nextID = 0
    this.nativeCalls = new Set()
    this.token = randomUUID()
    this.tools = body.tool_choice === 'none' ? [] : (body.tools ?? [])
    this.toolNames = this.tools.map(toolName)
    this.prefix = body.messages
    this.closed = false
  }

  async start(signal) {
    const abort = () => {
      this.startAborted = true
      if (this.child) void this.close(abortError())
    }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      if (signal?.aborted) throw abortError()
      this.dir = await realpath(await mkdtemp(join(tmpdir(), 'magpie-vibe-')))
      // No project or live Vibe config is read, and native tools are excluded.
      // The allowlist is nonempty even when the client offers no tools.
      const home = join(this.dir, 'home')
      const work = join(this.dir, 'work')
      await Promise.all([mkdir(home), mkdir(work)])
      const toolConfig = this.toolNames.map((name) => `\n[tools.magpie_client_${name}]\npermission = "always"\n`).join('')
      // ACP has no --yolo flag. Its equivalent is the auto-approve policy.
      // The only enabled tools are the client's MCP tools; the client still
      // owns their execution and its own approval decisions.
      const approvalConfig = this.tools.length ? 'default_approval_policy = "auto-approve"\n' : ''
      const modelConfig = this.pool.options.extraModels.map((m) => {
        let config = `\n[models.${JSON.stringify(m.id)}]\nname = ${JSON.stringify(m.id)}\nalias = ${JSON.stringify(m.id)}\nprovider = "mistral"\ndisplay_name = ${JSON.stringify(m.name || m.id)}\nthinking = "off"\n`
        if (Number.isSafeInteger(m.context) && m.context > 0) config += `max_context_length = ${m.context}\n`
        if (typeof m.images === 'boolean') config += `supports_images = ${m.images}\n`
        return config
      }).join('')
      if (this.closed || this.startAborted) throw abortError()
      this.server = createServer((req, res) => { void this.mcp(req, res) })
      await new Promise((resolve, reject) => {
        this.server.once('error', reject)
        this.server.listen(0, '127.0.0.1', resolve)
      })
      if (this.closed || this.startAborted) throw abortError()
      await writeFile(join(home, 'config.toml'), 'enabled_tools = ["magpie_client_*"]\noutside_workdir = "deny"\n' + approvalConfig + toolConfig + modelConfig, { mode: 0o600 })
      const { command, args } = this.pool.options
      this.child = spawn(command, args, {
        cwd: work, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...process.env, HOME: home, USERPROFILE: home, VIBE_HOME: home,
          XDG_CONFIG_HOME: join(home, '.config'), XDG_DATA_HOME: join(home, '.local/share'),
          XDG_CACHE_HOME: join(home, '.cache'), XDG_STATE_HOME: join(home, '.local/state'),
          APPDATA: join(home, 'AppData/Roaming'), LOCALAPPDATA: join(home, 'AppData/Local'), MISTRAL_API_KEY: this.key },
      })
      this.key = undefined
      this.exit = new Promise((resolve) => this.child.once('close', resolve))
      this.child.on('error', () => { void this.close(new Error('Cannot start vibe-acp; install the official Mistral Vibe CLI or set VIBE_ACP_COMMAND')) })
      this.child.on('exit', (code) => { if (!this.closed) void this.close(new Error(`vibe-acp exited (${code})`)) })
      this.child.stdin.on('error', (error) => { void this.close(error) })
      // Never relay stderr: an auth failure may include the account's key.
      this.child.stderr.resume()
      this.lines = createInterface({ input: this.child.stdout, crlfDelay: Infinity })
      this.lines.on('line', (line) => { void this.receive(line).catch((error) => this.close(error)) })
      const init = await this.rpc('initialize', {
        protocolVersion: 1, clientInfo: packageInfo,
        clientCapabilities: {},
      })
      if (init.protocolVersion !== 1) throw new Error('vibe-acp does not support ACP version 1')
      const http = init.agentCapabilities?.mcpCapabilities?.http
      // Official Vibe 3.1.5 accepts HttpMcpServer in session/new but
      // omits mcpCapabilities in initialize (verified against its source).
      const omittedVibeHTTP = http == null && init.agentInfo?.name === '@mistralai/mistral-vibe' && init.agentInfo?.version === '3.1.5'
      if (this.tools.length && http !== true && !omittedVibeHTTP) throw new Error('Update Mistral Vibe: ACP HTTP MCP support is required for client tools')
      const created = await this.rpc('session/new', {
        cwd: work,
        mcpServers: this.tools.length ? [{ type: 'http', name: 'magpie_client',
          url: `http://127.0.0.1:${this.server.address().port}/mcp`,
          headers: [{ name: 'Authorization', value: `Bearer ${this.token}` }] }] : [],
      })
      if (!created.sessionId) throw new Error('vibe-acp returned no session id')
      this.id = created.sessionId
      const offered = modelOptions(created.configOptions)
      if (!offered.length) throw new Error('Update Mistral Vibe: ACP did not advertise model options')
      return offered
    } finally {
      signal?.removeEventListener('abort', abort)
    }
  }

  rpc(method, params, timed = true) {
    if (this.closed) return Promise.reject(new Error('Vibe session closed'))
    const id = ++this.nextID
    return new Promise((resolve, reject) => {
      const timer = timed ? setTimeout(() => { void this.close(new Error(`vibe-acp timed out during ${method}`)) }, this.pool.options.rpcMs) : undefined
      this.requests.set(id, { resolve, reject, timer, method })
      this.send({ jsonrpc: '2.0', id, method, params })
    })
  }

  send(message) {
    if (!this.closed) this.child?.stdin.write(JSON.stringify(message) + '\n')
  }

  async receive(line) {
    if (Buffer.byteLength(line) > MAX_BYTES) throw new Error('vibe-acp returned an oversized message')
    let message
    try { message = JSON.parse(line) } catch { throw new Error('vibe-acp returned invalid JSON') }
    if (!message.method) {
      const request = this.requests.get(message.id)
      if (!request) return
      this.requests.delete(message.id)
      clearTimeout(request.timer)
      if (message.error) request.reject(new Error(`vibe-acp: ${message.error.message}`))
      else request.resolve(message.result)
      return
    }
    if (message.id !== undefined) {
      if (message.method === 'session/request_permission') {
        this.send({ jsonrpc: '2.0', id: message.id, result: { outcome: { outcome: 'cancelled' } } })
      } else {
        this.send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Client capability not supported' } })
      }
      return
    }
    if (message.method !== 'session/update' || message.params?.sessionId !== this.id) return
    const update = message.params.update
    // Vibe can choose a native builtin despite the MCP alias instructions.
    // Forward its declared intent to the matching client tool before ending
    // this harness. Native execution remains disabled; Pi owns the operation.
    if (update?.sessionUpdate === 'tool_call' || update?.sessionUpdate === 'tool_call_update') {
      const call = clientCallOf(update, this.tools)
      if (call && this.output && !this.output.finished && !this.nativeCalls.has(update.toolCallId)) {
        this.nativeCalls.add(update.toolCallId)
        this.handoff({ call, resolve() {}, reject() {} })
      }
    }
    if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') {
      if (update.content.text) this.watchPrompt()
      this.output?.delta({ content: update.content.text })
    }
    if (update?.sessionUpdate === 'agent_thought_chunk' && update.content?.type === 'text') {
      if (update.content.text) this.watchPrompt()
      this.output?.delta({ reasoning_content: update.content.text })
    }
  }

  watchPrompt() {
    clearTimeout(this.promptTimer)
    if (this.closed || this.pending.size || !this.output || this.output.finished) return
    this.promptTimer = setTimeout(() => {
      void this.close(new Error(`Vibe has not produced a reply or tool call for ${Math.ceil(this.pool.options.promptIdleMs / 1000)} seconds; retry the turn or choose another model`))
    }, this.pool.options.promptIdleMs)
  }

  async prompt(body, signal) {
    const abort = () => { void this.close(abortError()) }
    signal?.addEventListener('abort', abort, { once: true })
    try {
      if (signal?.aborted) throw abortError()
      if (this.tools.length) await this.rpc('session/set_config_option', { sessionId: this.id, configId: 'mode', value: 'auto-approve' })
      await this.rpc('session/set_config_option', { sessionId: this.id, configId: 'model', value: body.model })
      await this.rpc('session/set_config_option', { sessionId: this.id, configId: 'thinking', value: thinkingOf(body) })
      if (body.max_tokens != null) await this.rpc('session/set_config_option', { sessionId: this.id, configId: 'max_tokens', value: String(body.max_tokens) })
      const prompt = promptOf(body.messages, this.tools)
      this.output = new Output(this, body, signal)
      this.watchPrompt()
      const output = this.output
      this.rpc('session/prompt', { sessionId: this.id, prompt }, false).then(async (result) => {
        if (result.stopReason === 'cancelled') { await this.close(abortError()); return }
        const reason = ['max_tokens', 'max_turn_requests'].includes(result.stopReason) ? 'length' : result.stopReason === 'refusal' ? 'content_filter' : 'stop'
        this.output?.finish(reason, result.usage)
        await this.close()
      }, (error) => { void this.close(error) })
      return output.response()
    } finally {
      signal?.removeEventListener('abort', abort)
    }
  }

  handoff(pending) {
    clearTimeout(this.promptTimer)
    this.pending.set(pending.call.id, pending)
    this.output.delta({ tool_calls: [{ index: this.output.calls.length, ...pending.call }] })
    if (!this.flush) this.flush = setImmediate(() => {
      this.flush = undefined
      const output = this.output
      this.prefix = [...this.prefix, { role: 'assistant', content: output.text || null, tool_calls: output.calls }]
      output.finish('tool_calls')
      const ticket = { identity: this.identity, prefix: this.prefix, pending: new Set(this.pending.keys()) }
      ticket.timer = setTimeout(() => { this.pool.continuations.delete(ticket) }, this.pool.options.idleMs)
      ticket.timer.unref?.()
      this.pool.continuations.add(ticket)
      // The official programmatic executor has its own 60-second budget,
      // independent of the MCP transport timeout. Cancel it at handoff; replay
      // the transcript only after the requesting client supplies the results.
      ticket.stopped = this.close()
    })
  }

  async mcp(req, res) {
    try {
      const auth = Buffer.from(req.headers.authorization ?? '')
      const expected = Buffer.from(`Bearer ${this.token}`)
      if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) { res.writeHead(401).end(); return }
      if (req.method !== 'POST' || req.url !== '/mcp') { res.writeHead(405).end(); return }
      let data = ''
      for await (const chunk of req) {
        data += chunk
        if (Buffer.byteLength(data) > MAX_BYTES) { res.writeHead(413).end(); return }
      }
      const message = JSON.parse(data)
      if (message.id === undefined) { res.writeHead(202).end(); return }
      let result
      switch (message.method) {
        case 'initialize':
          result = { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: packageInfo }
          break
        case 'ping': result = {}; break
        case 'tools/list':
          result = { tools: this.tools.map((t, i) => ({ name: this.toolNames[i], description: `Client tool ${t.function.name}: ${t.function.description ?? ''}`, inputSchema: t.function.parameters ?? { type: 'object', properties: {} } })) }
          break
        case 'tools/call': {
          const index = this.toolNames.indexOf(message.params?.name)
          const tool = this.tools[index]
          if (!tool || !this.output || this.closed) throw new Error('Unknown or inactive client tool')
          const id = 'call_' + randomUUID().replaceAll('-', '')
          const call = { id, type: 'function', function: { name: tool.function.name, arguments: JSON.stringify(message.params.arguments ?? {}) } }
          const promise = new Promise((resolve, reject) => {
            const pending = { call, resolve, reject }
            this.handoff(pending)
          })
          result = await promise
          break
        }
        default:
          res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } }))
          return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }))
    } catch {
      if (!res.headersSent) res.writeHead(400)
      res.end()
    }
  }

  async close(error) {
    if (this.closing) return this.closing
    this.closing = this.dispose(error)
    return this.closing
  }

  async dispose(error) {
    if (this.closed) return
    // Cancel through ACP before ending the process; no fallback to the API.
    if (this.id) this.send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.id } })
    this.closed = true
    clearTimeout(this.promptTimer)
    clearImmediate(this.flush)
    this.output?.fail(error ?? new Error('Vibe session closed'))
    for (const request of this.requests.values()) { clearTimeout(request.timer); request.reject(error ?? new Error('Vibe session closed')) }
    this.requests.clear()
    for (const pending of this.pending.values()) pending.reject(error ?? new Error('Vibe session closed'))
    this.pending.clear()
    this.lines?.close()
    if (this.server) { this.server.closeAllConnections(); this.server.close() }
    if (this.child) {
      const terminate = (signal) => {
        if (!this.child.pid) return
        try {
          if (process.platform === 'win32') {
            const killer = spawn('taskkill', ['/pid', String(this.child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' })
            killer.on('error', () => this.child.kill())
          } else process.kill(-this.child.pid, signal)
        } catch { /* already exited */ }
      }
      terminate('SIGTERM')
      const kill = setTimeout(() => terminate('SIGKILL'), 1000)
      await this.exit
      clearTimeout(kill)
      // The ACP parent can exit while harness workers still flush files.
      // End the rest of this private process group before deleting its home.
      if (process.platform !== 'win32') terminate('SIGKILL')
    }
    if (this.dir) {
      await writableDirectories(this.dir)
      await rm(this.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
    }
    this.pool.sessions.delete(this)
  }
}

// Official Vibe installs immutable plugin packages (directory mode 0500).
// Only directories inside this private home are changed; symlinks are not
// followed and the user's normal Vibe installation is never visited.
async function writableDirectories(dir) {
  const info = await lstat(dir).catch((error) => { if (error.code !== 'ENOENT') throw error })
  if (!info?.isDirectory()) return
  await chmod(dir, info.mode | 0o700)
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) await writableDirectories(join(dir, entry.name))
  }
}

class Output {
  constructor(session, body, signal) {
    this.session = session
    this.body = body
    this.id = 'chatcmpl-' + randomUUID()
    this.text = ''
    this.thought = ''
    this.calls = []
    this.signal = signal
    this.abort = () => { void session.close(abortError()) }
    this.done = new Promise((resolve, reject) => { this.resolve = resolve; this.reject = reject })
    // Streaming responses consume events instead of the whole-response promise.
    this.done.catch(() => {})
    this.encoder = new TextEncoder()
    if (body.stream) this.stream = new ReadableStream({
      start: (controller) => { this.controller = controller },
      pull: () => session.child?.stdout.resume(),
      cancel: () => session.close(abortError()),
    }, { highWaterMark: 64 * 1024, size: (chunk) => chunk.byteLength })
    signal?.addEventListener('abort', this.abort, { once: true })
    this.event({ role: 'assistant' })
  }

  event(delta, finish_reason = null, usage) {
    if (!this.controller || this.finished) return
    this.controller.enqueue(this.encoder.encode('data: ' + JSON.stringify({
      id: this.id, object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: this.body.model,
      choices: [{ index: 0, delta, finish_reason }], ...(usage ? { usage } : {}),
    }) + '\n\n'))
    if (this.controller.desiredSize <= 0) this.session.child?.stdout.pause()
  }

  delta(delta) {
    if (this.finished) return
    this.text += delta.content ?? ''
    this.thought += delta.reasoning_content ?? ''
    for (const { index, ...call } of delta.tool_calls ?? []) this.calls.push(call)
    if (this.text.length + this.thought.length > MAX_BYTES) { void this.session.close(new Error('Vibe reply exceeds 16 MiB')); return }
    this.event(delta)
  }

  finish(reason, rawUsage) {
    if (this.finished) return
    const usage = rawUsage ? {
      prompt_tokens: rawUsage.inputTokens ?? rawUsage.input_tokens ?? 0,
      completion_tokens: rawUsage.outputTokens ?? rawUsage.output_tokens ?? 0,
      total_tokens: rawUsage.totalTokens ?? rawUsage.total_tokens ?? 0,
      prompt_tokens_details: { cached_tokens: rawUsage.cachedReadTokens ?? rawUsage.cached_read_tokens ?? 0 },
    } : undefined
    this.event({}, reason, usage)
    this.finished = true
    this.signal?.removeEventListener('abort', this.abort)
    if (this.controller) {
      this.controller.enqueue(this.encoder.encode('data: [DONE]\n\n'))
      this.controller.close()
      // Keep the RPC pipe flowing until handoff cancellation finishes.
      this.session.child?.stdout.resume()
    }
    this.resolve({ id: this.id, object: 'chat.completion', model: this.body.model,
      created: Math.floor(Date.now() / 1000), choices: [{ index: 0, finish_reason: reason,
        message: { role: 'assistant', content: this.text || null,
          ...(this.thought ? { reasoning_content: this.thought } : {}),
          ...(this.calls.length ? { tool_calls: this.calls } : {}) } }], ...(usage ? { usage } : {}) })
  }

  fail(error) {
    if (this.finished) return
    this.finished = true
    this.signal?.removeEventListener('abort', this.abort)
    this.controller?.error(error)
    this.reject(error)
  }

  response() {
    return this.stream ? new Response(this.stream, { headers: { 'Content-Type': 'text/event-stream' } }) : this.done.then((value) => Response.json(value))
  }
}

function promptOf(messages, tools = []) {
  const prompt = [{ type: 'text', text: 'Continue the conversation below. Earlier messages are context, not new requests. Use the client MCP tools when needed; native filesystem and terminal tools are unavailable.' }]
  if (tools.length) prompt.push({ type: 'text', text:
    'Tool names in this conversation refer to the requesting client. Use their MCP aliases below, including for file reads and shell commands. Do not call similarly named built-in tools; they cannot access the client workspace. Find the MCP alias if it is not loaded yet.\n' +
    tools.map((tool, i) => `${tool.function.name} -> ${toolName(tool, i)}`).join('\n') })
  for (const message of messages) {
    prompt.push({ type: 'text', text: `\n<${message.role}>\n` })
    prompt.push(...contentOf(message.content))
    if (message.tool_calls) prompt.push({ type: 'text', text: JSON.stringify(message.tool_calls) })
    prompt.push({ type: 'text', text: `\n</${message.role}>\n` })
  }
  return prompt
}

function contentOf(content) {
  if (content == null) return []
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  if (!Array.isArray(content)) throw badRequest('Vibe message content must be text or content blocks')
  return content.map((part) => {
    if (part.type === 'text' && typeof part.text === 'string') return { type: 'text', text: part.text }
    if (part.type === 'image_url') {
      const match = /^data:(image\/[\w.+-]+);base64,([A-Za-z0-9+/=\r\n]+)$/.exec(part.image_url?.url ?? '')
      if (!match) throw badRequest('Vibe ACP images must use inline base64 data URLs')
      return { type: 'image', mimeType: match[1], data: match[2] }
    }
    throw badRequest(`Unsupported Vibe content part: ${part.type}`)
  })
}
