import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { WikiManager } from '../lib/manager.js'

export async function makeTempDir(prefix = 'dsh-llm-wiki-test-') {
  return mkdtemp(path.join(os.tmpdir(), prefix))
}

export async function cleanupDir(dir) {
  await rm(dir, { recursive: true, force: true }).catch(() => {})
}

export function waitFor(predicate, { timeout = 6000, interval = 20 } = {}) {
  const started = Date.now()
  return new Promise((resolve, reject) => {
    const tick = async () => {
      let result
      try {
        result = await predicate()
      } catch (error) {
        reject(error)
        return
      }
      if (result) {
        resolve(result)
        return
      }
      if (Date.now() - started > timeout) {
        reject(new Error('waitFor timed out'))
        return
      }
      setTimeout(tick, interval)
    }
    tick()
  })
}

export function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** Build a deterministic curator plan from prompt metadata. */
export function defaultPlan(req) {
  const sid = /- sourceId：([^\n]+)/.exec(req.prompt)?.[1]?.trim()
  const title = /- 标题：([^\n]+)/.exec(req.prompt)?.[1]?.trim() || '测试来源'
  if (!sid) throw new Error('test gateway could not parse sourceId from prompt')
  return {
    summary: `已整理《${title}》`,
    pages: [
      {
        path: `sources/${sid}`,
        title,
        type: 'source',
        summary: `来源《${title}》的摘要`,
        aliases: [],
        tags: ['test'],
        body: `# ${title}\n\n这是一份测试摘要，核心要点可以追溯回原文。 [[sources/${sid}]]\n`,
      },
    ],
  }
}

/**
 * Fake gateway. options.plan(req, callIndex) may return a plan object or a
 * string; options.gate(req, callIndex) may return a Promise to await first.
 */
export function makeFakeGateway(options = {}) {
  const requests = []
  const meta = {
    llmAvailable: true,
    providers: [{ id: 'test-provider', name: 'Test Provider', models: [{ id: 'test-model', name: 'Test Model' }] }],
    defaultSelection: { provider: 'test-provider', model: 'test-model' },
    selection: { modelMode: 'auto', provider: '', model: '' },
    effective: { provider: 'test-provider', model: 'test-model', source: 'dsh-default' },
    reason: '',
  }
  return {
    requests,
    getMeta: async (selection) => ({
      ...meta,
      selection: selection || meta.selection,
    }),
    async complete(req) {
      const index = requests.length
      requests.push(req)
      if (options.gate) await options.gate(req, index)
      if (options.failOn && options.failOn(req, index)) throw new Error(options.failOn(req, index))
      const plan = options.plan ? await options.plan(req, index) : defaultPlan(req)
      return {
        text: typeof plan === 'string' ? plan : JSON.stringify(plan),
        provider: 'test-provider',
        model: 'test-model',
        usage: { inputTokens: 100, outputTokens: 50 },
      }
    },
  }
}

export async function makeManager(gatewayOptions = {}) {
  const dir = await makeTempDir()
  const gateway = makeFakeGateway(gatewayOptions)
  const manager = new WikiManager({
    stateFile: path.join(dir, 'state', 'llm-wiki.json'),
    defaultRoot: path.join(dir, 'DSH-Wiki'),
    gateway,
  })
  await manager.init()
  return {
    dir,
    manager,
    gateway,
    async cleanup() {
      manager.dispose()
      await cleanupDir(dir)
    },
  }
}

export async function waitCompiled(manager, libraryId, count = 1) {
  return waitFor(async () => {
    const overview = await manager.overview(libraryId)
    const compiled = overview.sources.filter((s) => s.status === 'compiled').length
    const errors = overview.sources.filter((s) => s.status === 'error')
    if (errors.length && compiled < count) {
      throw new Error('compile failed: ' + errors.map((e) => e.error).join('; '))
    }
    return compiled >= count
  })
}
