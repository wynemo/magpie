import { VibePool } from './bridge.js'
import { readFile } from 'node:fs/promises'

// Only the official harness makes inference requests. This plugin identifies
// itself in ACP and never adds Mistral attribution metadata to an API request.
export default async function VibeACP() {
  const extraModels = JSON.parse(await readFile(new URL('./models.json', import.meta.url), 'utf8')).models
  const pool = new VibePool({ extraModels })
  return {
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider['vibe-acp'] = {
        name: 'Mistral Vibe (ACP)',
        npm: '@ai-sdk/openai-compatible',
        api: 'https://vibe-acp.invalid/v1',
        models: {},
      }
    },
    provider: {
      id: 'vibe-acp',
      models: async (_, { auth, signal }) => pool.models(auth?.key, signal),
    },
    auth: {
      provider: 'vibe-acp',
      methods: [{ type: 'api', label: 'Mistral Vibe API key' }],
      usage: async (getAuth, _, { signal } = {}) => {
        const key = (await getAuth())?.key
        const read = async (url) => {
          const response = await fetch(url, { headers: { Authorization: `Bearer ${key}` }, signal })
          if (!response.ok) throw new Error(`Mistral billing returned ${response.status}`)
          return response.json()
        }
        const who = await read('https://console.mistral.ai/api/vibe/whoami')
        const kind = who.plan_type?.toLowerCase()
        if (kind !== 'chat' && kind !== 'api') throw new Error('Mistral did not identify this key as Vibe or API')
        const budget = await read('https://api.mistral.ai/v1/billing/budget')
        const sub = await read('https://api.mistral.ai/v1/billing/subscription').catch((error) => {
          if (signal?.aborted) throw error
          return {}
        })
        const windows = []
        for (const [field, name, payg, aside] of [
          ['vibe_budget', 'Vibe · Month', sub.vibe_payg_enabled, kind !== 'chat'],
          ['api_budget', 'API · Month', sub.payg_enabled, kind === 'chat'],
        ]) {
          const b = budget[field]
          if (!b || typeof b.initial_budget !== 'number' || b.initial_budget < 0) continue
          windows.push({ name, used: b.initial_budget === 0 ? 100 : Math.min(100, Math.max(0, b.usage_percentage ?? 0)),
            amount: b.initial_budget * Math.max(0, b.usage_percentage ?? 0) / 100,
            limit: b.initial_budget, unit: b.currency ?? '', resetsAt: b.reset_at,
            aside: aside || (b.payg_enabled ?? payg) === true })
        }
        return { plan: ({ FREE: 'Free', INDIVIDUAL: 'Pro', EDU: 'Student', TEAM: 'Team' })[sub.plan_name] ?? sub.plan_name ?? '', windows }
      },
      loader: async (getAuth) => ({
        apiKey: 'local-vibe-acp',
        fetch: async (url, init = {}) => {
          if (!new URL(url).pathname.endsWith('/chat/completions')) {
            return Response.json({ error: { message: 'Vibe ACP serves chat completions only' } }, { status: 400 })
          }
          try {
            const key = (await getAuth())?.key
            return await pool.fetch(key, JSON.parse(init.body), init.signal)
          } catch (error) {
            return Response.json({ error: { message: error.message } }, { status: error.status ?? 502 })
          }
        },
      }),
    },
  }
}
