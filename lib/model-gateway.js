/**
 * Bridges the plugin to DSH's shared model runtime.
 *
 * The provider/model catalog is read live from the `llm` service, so the
 * settings page offers exactly the providers and models DSH currently has;
 * the fallback route follows `agentDefaultModel.currentSelection()` and moves
 * with the user's DSH default selection. The plugin stores no API key.
 */

function clean(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function looseSelection(selection) {
  return { provider: clean(selection?.provider), model: clean(selection?.model) }
}

/**
 * Resolve the route a compile should use.
 * selection = { modelMode: 'auto' | 'custom', provider, model }
 */
export function resolveEffectiveRoute(meta, selection) {
  const providers = meta.providers || []
  const findProvider = (id) => providers.find((p) => p.id === id)
  const listed = (provider, model) => {
    const p = findProvider(provider)
    return Boolean(p && p.models.some((m) => m.id === model))
  }
  const selectionMode = selection?.modelMode === 'custom' ? 'custom' : 'auto'
  if (selectionMode === 'custom') {
    const p = findProvider(clean(selection?.provider))
    const wanted = clean(selection?.model)
    if (p && wanted && listed(p.id, wanted)) return { provider: p.id, model: wanted, source: 'custom' }
    if (p && !wanted && p.models.length) return { provider: p.id, model: p.models[0].id, source: 'custom-first-model' }
    // A saved custom provider disappeared or its saved model is no longer
    // advertised: fall back to the live DSH default instead of failing silently.
  }
  const def = looseSelection(meta.defaultSelection)
  const defProvider = findProvider(def.provider)
  if (defProvider) {
    if (def.model && (listed(def.provider, def.model) || !defProvider.models.length)) {
      return { provider: def.provider, model: def.model, source: 'dsh-default' }
    }
    if (defProvider.models.length) {
      return { provider: def.provider, model: defProvider.models[0].id, source: 'dsh-default-first-model' }
    }
  }
  for (const p of providers) {
    if (p.models.length) return { provider: p.id, model: p.models[0].id, source: 'first-available' }
  }
  return null
}

/**
 * @param {object} deps
 * @param {() => object | undefined} deps.getLlm
 * @param {() => object | undefined} deps.getAgentDefaultModel
 * @param {number} [deps.timeoutMs]
 */
export function createModelGateway({ getLlm, getAgentDefaultModel, timeoutMs = 300000 }) {
  async function getMeta(selection = {}) {
    const llm = getLlm()
    let defaultSelection = { provider: '', model: '' }
    try {
      const selector = getAgentDefaultModel()
      if (selector && typeof selector.currentSelection === 'function') {
        defaultSelection = looseSelection(selector.currentSelection())
      }
    } catch {
      /* optional service */
    }
    const normalizedSelection = {
      modelMode: selection?.modelMode === 'custom' ? 'custom' : 'auto',
      provider: clean(selection?.provider),
      model: clean(selection?.model),
    }
    if (!llm || typeof llm.stream !== 'function') {
      return {
        llmAvailable: false,
        providers: [],
        defaultSelection,
        selection: normalizedSelection,
        effective: null,
        reason: 'DSH 的模型服务（llm）当前不可用',
      }
    }
    let list = []
    try {
      list = typeof llm.listProviders === 'function' ? llm.listProviders() || [] : []
    } catch {
      list = []
    }
    const providers = []
    for (const provider of list) {
      let models = []
      try {
        const fetched = typeof llm.listModels === 'function' ? await llm.listModels(provider.id) : []
        models = (fetched || []).map((m) => ({ id: String(m.id), name: String(m.name || m.id) }))
      } catch {
        models = []
      }
      providers.push({ id: String(provider.id), name: String(provider.name || provider.id), models })
    }
    const meta = {
      llmAvailable: providers.length > 0,
      providers,
      defaultSelection,
      selection: normalizedSelection,
    }
    meta.effective = resolveEffectiveRoute(meta, normalizedSelection)
    meta.reason = meta.effective
      ? ''
      : providers.length === 0
        ? 'DSH 还没有可用的模型提供方，请先在 DSH 设置 → 模型中添加或启用一个。'
        : '没有可用的模型可选，请检查 DSH 的模型提供方配置。'
    return meta
  }

  /**
   * One streaming completion. Returns the text, the actual route used and
   * token usage when the adapter reports it.
   */
  async function complete({ system, prompt, selection, signal, maxTokens = 6000, temperature = 0.2 } = {}) {
    const llm = getLlm()
    if (!llm || typeof llm.stream !== 'function') {
      throw new Error('DSH 的模型服务（llm）当前不可用')
    }
    const meta = await getMeta(selection)
    if (!meta.effective) throw new Error(meta.reason || '没有可用的模型')
    const { provider, model } = meta.effective
    let text = ''
    let usage = null
    let failure = ''
    const signals = []
    if (signal) signals.push(signal)
    if (timeoutMs > 0 && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      signals.push(AbortSignal.timeout(timeoutMs))
    }
    const combined = signals.length > 1 && typeof AbortSignal.any === 'function' ? AbortSignal.any(signals) : signals[0]
    try {
      const options = {
        provider,
        model,
        system: String(system || ''),
        messages: [{ role: 'user', content: [{ type: 'text', text: String(prompt || '') }] }],
        temperature,
        maxTokens,
      }
      if (combined) options.signal = combined
      for await (const chunk of llm.stream(options)) {
        if (!chunk) continue
        if (chunk.type === 'text-delta') {
          text += chunk.text
        } else if (chunk.type === 'usage') {
          usage = {
            inputTokens: Number(chunk.usage?.inputTokens) || 0,
            outputTokens: Number(chunk.usage?.outputTokens) || 0,
          }
        } else if (chunk.type === 'finish' && chunk.reason && chunk.reason.kind === 'error') {
          failure = chunk.reason.failure?.message || '模型调用失败'
        }
      }
    } catch (error) {
      const message = String((error && error.message) || error)
      if (error?.name === 'TimeoutError' || /timeout/i.test(message)) {
        throw new Error('模型调用超时（未在限定时间内完成）')
      }
      if (error?.name === 'AbortError') throw error
      throw new Error(`模型调用失败（${provider}/${model}）：${message}`)
    }
    if (failure) throw new Error(`模型调用失败（${provider}/${model}）：${failure}`)
    if (!text.trim()) throw new Error(`模型没有返回文本（${provider}/${model}）`)
    return { text, provider, model, usage, routeSource: meta.effective.source }
  }

  return { getMeta, complete, timeoutMs }
}
