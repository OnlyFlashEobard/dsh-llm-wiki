import test from 'node:test'
import assert from 'node:assert/strict'
import { createModelGateway, resolveEffectiveRoute } from '../lib/model-gateway.js'

const meta = {
  llmAvailable: true,
  providers: [
    { id: 'p1', name: 'P1', models: [{ id: 'm1', name: 'M1' }, { id: 'm2', name: 'M2' }] },
    { id: 'p2', name: 'P2', models: [{ id: 'n1', name: 'N1' }] },
  ],
  defaultSelection: { provider: 'p2', model: 'n1' },
}

test('resolveEffectiveRoute honours custom selection, DSH default, and falls back safely', () => {
  assert.deepEqual(resolveEffectiveRoute(meta, { modelMode: 'custom', provider: 'p1', model: 'm2' }), {
    provider: 'p1', model: 'm2', source: 'custom',
  })
  assert.deepEqual(resolveEffectiveRoute(meta, { modelMode: 'auto' }), {
    provider: 'p2', model: 'n1', source: 'dsh-default',
  })
  // The saved custom route disappeared: follow the live default instead of failing.
  assert.deepEqual(resolveEffectiveRoute(meta, { modelMode: 'custom', provider: 'gone', model: 'x' }), {
    provider: 'p2', model: 'n1', source: 'dsh-default',
  })
  // Saved model no longer advertised by an existing provider.
  assert.deepEqual(resolveEffectiveRoute(meta, { modelMode: 'custom', provider: 'p1', model: 'removed' }), {
    provider: 'p2', model: 'n1', source: 'dsh-default',
  })
  // Default selection points at a provider that is no longer present.
  assert.deepEqual(
    resolveEffectiveRoute({ ...meta, defaultSelection: { provider: 'gone', model: 'x' } }, { modelMode: 'auto' }),
    { provider: 'p1', model: 'm1', source: 'first-available' },
  )
  assert.equal(resolveEffectiveRoute({ providers: [], defaultSelection: { provider: '', model: '' } }, { modelMode: 'auto' }), null)
})

test('gateway reads the live DSH provider/model catalog and streams with the selected route', async () => {
  const providers = [{ id: 'p1', name: 'Provider One' }, { id: 'p2', name: 'Provider Two' }]
  const models = { p1: [{ id: 'm1', name: 'Model One' }, { id: 'm2', name: 'Model Two' }], p2: [{ id: 'n1', name: 'N One' }] }
  const calls = []
  const llm = {
    listProviders: () => providers,
    listModels: async (id) => models[id] || [],
    stream(options) {
      calls.push(options)
      return (async function* () {
        yield { type: 'text-delta', text: '{"pages":' }
        yield { type: 'text-delta', text: '[]}' }
        yield { type: 'usage', usage: { inputTokens: 12, outputTokens: 7 } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
  const gateway = createModelGateway({
    getLlm: () => llm,
    getAgentDefaultModel: () => ({ currentSelection: () => ({ provider: 'p2', model: 'n1' }) }),
  })
  const auto = await gateway.getMeta({ modelMode: 'auto' })
  assert.equal(auto.effective.provider, 'p2')
  assert.equal(auto.effective.model, 'n1')
  assert.equal(auto.effective.source, 'dsh-default')
  assert.deepEqual(auto.providers.map((p) => p.id), ['p1', 'p2'])
  assert.equal(auto.providers[0].models.length, 2)

  const custom = await gateway.getMeta({ modelMode: 'custom', provider: 'p1', model: 'm2' })
  assert.equal(custom.effective.provider, 'p1')
  assert.equal(custom.effective.source, 'custom')

  const result = await gateway.complete({
    system: 'sys',
    prompt: 'hello',
    selection: { modelMode: 'custom', provider: 'p1', model: 'm1' },
  })
  assert.equal(result.text, '{"pages":[]}')
  assert.equal(result.provider, 'p1')
  assert.equal(result.model, 'm1')
  assert.deepEqual(result.usage, { inputTokens: 12, outputTokens: 7 })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].provider, 'p1')
  assert.equal(calls[0].model, 'm1')
  assert.equal(calls[0].system, 'sys')
  assert.equal(calls[0].messages[0].content[0].text, 'hello')
})

test('gateway surfaces unavailable providers and model errors as readable errors', async () => {
  const dead = createModelGateway({ getLlm: () => undefined, getAgentDefaultModel: () => undefined })
  const meta = await dead.getMeta({ modelMode: 'auto' })
  assert.equal(meta.llmAvailable, false)
  assert.equal(meta.effective, null)
  assert.match(meta.reason, /模型/)
  await assert.rejects(() => dead.complete({ prompt: 'x' }), /模型服务|模型提供方/)

  const failing = createModelGateway({
    getLlm: () => ({
      listProviders: () => [{ id: 'p', name: 'P' }],
      listModels: async () => [{ id: 'm', name: 'M' }],
      stream: () =>
        (async function* () {
          yield { type: 'finish', reason: { kind: 'error', failure: { message: 'boom' } } }
        })(),
    }),
    getAgentDefaultModel: () => ({ currentSelection: () => ({ provider: 'p', model: 'm' }) }),
  })
  await assert.rejects(
    () => failing.complete({ prompt: 'x', selection: { modelMode: 'auto' } }),
    /boom/,
  )
})
