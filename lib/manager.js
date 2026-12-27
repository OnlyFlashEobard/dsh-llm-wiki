/**
 * Plugin-level coordinator for dsh-llm-wiki.
 *
 * Owns the library registry and global settings, selects the DSH model route
 * for background compilation, runs a single serial worker, and implements the
 * two processing timings:
 *   immediate   upload -> auto queue -> compile right away
 *   batch-idle  upload -> pending; user approves a batch -> compile when DSH is idle
 *
 * The manager knows nothing about HTTP or Cordis; index.js wires it to DSH.
 */
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { WikiLibrary, DEFAULT_CONFIG as LIBRARY_DEFAULT_CONFIG, atomicWrite, readJson, makeError } from './library.js'
import { DEFAULT_SCHEMA, COMPILE_SYSTEM_PROMPT, buildCompilePrompt, parseCompilePlan } from './content.js'
import { PAGE_TYPES } from './pages.js'

const DEFAULT_GLOBAL_SETTINGS = {
  modelMode: 'auto',
  provider: '',
  model: '',
  retrievalDefault: true,
}

function emptyGlobalState(now) {
  return {
    version: 1,
    libraries: [],
    activeLibraryId: null,
    settings: { ...DEFAULT_GLOBAL_SETTINGS },
    sessionRetrieval: {},
    createdAt: now,
    updatedAt: now,
  }
}

function cleanName(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)
}

function inIdleWindow(windowConfig, nowDate) {
  if (!windowConfig || !windowConfig.enabled) return true
  const m = /^(\d{2}):(\d{2})$/.exec(String(windowConfig.start || ''))
  const n = /^(\d{2}):(\d{2})$/.exec(String(windowConfig.end || ''))
  if (!m || !n) return true
  const minutes = nowDate.getHours() * 60 + nowDate.getMinutes()
  const start = Number(m[1]) * 60 + Number(m[2])
  const end = Number(n[1]) * 60 + Number(n[2])
  if (start === end) return true
  if (start < end) return minutes >= start && minutes < end
  return minutes >= start || minutes < end
}

function briefError(error) {
  const message = String((error && error.message) || error || '未知错误')
  return message.length > 600 ? message.slice(0, 599) + '…' : message
}

export class WikiManager {
  /**
   * @param {object} options
   * @param {string} options.stateFile
   * @param {string} options.defaultRoot
   * @param {object} options.gateway - see model-gateway.js
   * @param {() => Date} [options.now]
   * @param {(message: string, error?: unknown) => void} [options.logger]
   */
  constructor({ stateFile, defaultRoot, gateway, now = () => new Date(), logger }) {
    this.stateFile = path.resolve(stateFile)
    this.defaultRoot = path.resolve(defaultRoot)
    this.gateway = gateway
    this.now = now
    this.logger = typeof logger === 'function' ? logger : () => {}
    this.state = emptyGlobalState(new Date().toISOString())
    this.libs = new Map()
    this.libraryErrors = new Map()
    this.runningAgents = new Set()
    this.lastActivityAt = Date.now()
    this.forceLibs = new Set()
    this.cooldownUntil = new Map()
    this.idleRunCounts = new Map()
    this.batchAcc = new Map()
    this.current = null
    this._abortController = null
    this._draining = false
    this._disposed = false
    this._timer = null
    this._kickPending = false
  }

  ts() {
    return this.now().toISOString()
  }

  async init() {
    const loaded = await readJson(this.stateFile, null)
    if (loaded && typeof loaded === 'object') {
      const loadedSettings = loaded.settings && typeof loaded.settings === 'object' ? loaded.settings : {}
      const migratedSettings = { ...DEFAULT_GLOBAL_SETTINGS, ...loadedSettings }
      // Older builds had a prompt-only `injectPointer` switch; it becomes the
      // default state of the per-session retrieval switch on upgrade.
      if (loadedSettings.retrievalDefault === undefined && loadedSettings.injectPointer !== undefined) {
        migratedSettings.retrievalDefault = loadedSettings.injectPointer !== false
      }
      delete migratedSettings.injectPointer
      const sessionRetrieval = {}
      if (loaded.sessionRetrieval && typeof loaded.sessionRetrieval === 'object') {
        for (const [key, value] of Object.entries(loaded.sessionRetrieval)) {
          if (typeof value === 'boolean' && key) sessionRetrieval[String(key)] = value
        }
      }
      this.state = {
        ...emptyGlobalState(new Date().toISOString()),
        ...loaded,
        libraries: Array.isArray(loaded.libraries) ? loaded.libraries : [],
        settings: migratedSettings,
        sessionRetrieval,
      }
    }
    for (const entry of this.state.libraries) {
      if (!entry || !entry.id || !entry.path) continue
      try {
        const lib = new WikiLibrary({ id: entry.id, name: entry.name || path.basename(entry.path), dir: entry.path, now: this.now })
        await lib.init()
        this.libs.set(lib.id, lib)
      } catch (error) {
        this.libraryErrors.set(entry.id, briefError(error))
      }
    }
    if (this.state.activeLibraryId && !this.libs.has(this.state.activeLibraryId)) {
      this.state.activeLibraryId = [...this.libs.keys()][0] || null
    }
    if (!this.state.activeLibraryId && this.libs.size) this.state.activeLibraryId = [...this.libs.keys()][0]
    await this._saveGlobal()
    this._timer = setInterval(() => {
      this.kick()
    }, 1000)
    if (typeof this._timer.unref === 'function') this._timer.unref()
    this.kick()
  }

  dispose() {
    this._disposed = true
    if (this._timer) clearInterval(this._timer)
    this._timer = null
    try {
      this._abortController?.abort()
    } catch {
      /* already settled */
    }
  }

  async _saveGlobal() {
    this.state.updatedAt = new Date().toISOString()
    await atomicWrite(this.stateFile, JSON.stringify(this.state, null, 2) + '\n')
  }

  // -------------------------------------------------------------------------
  // Registry and settings
  // -------------------------------------------------------------------------

  registry() {
    return this.state.libraries.map((entry) => ({
      id: entry.id,
      name: entry.name,
      path: entry.path,
      addedAt: entry.addedAt || '',
      active: entry.id === this.state.activeLibraryId,
      available: this.libs.has(entry.id),
      error: this.libraryErrors.get(entry.id) || '',
    }))
  }

  getSettings() {
    return { ...this.state.settings }
  }

  async updateSettings(patch = {}) {
    const next = { ...this.state.settings }
    if (patch.modelMode !== undefined) {
      if (patch.modelMode !== 'auto' && patch.modelMode !== 'custom') throw makeError('VALIDATION', '模型模式只能是 auto 或 custom')
      next.modelMode = patch.modelMode
      if (patch.modelMode === 'auto') {
        next.provider = ''
        next.model = ''
      }
    }
    if (patch.provider !== undefined) next.provider = String(patch.provider || '').trim().slice(0, 200)
    if (patch.model !== undefined) next.model = String(patch.model || '').trim().slice(0, 300)
    if (next.modelMode === 'custom' && (!next.provider || !next.model)) {
      throw makeError('VALIDATION', '自定义模型时需要同时选择提供方和模型')
    }
    if (patch.retrievalDefault !== undefined) next.retrievalDefault = Boolean(patch.retrievalDefault)
    this.state.settings = next
    await this._saveGlobal()
    return this.getSettings()
  }

  async getModelMeta() {
    return this.gateway.getMeta(this.state.settings)
  }

  /** Whether a session that has never touched its switch should retrieve. */
  defaultRetrievalEnabled() {
    return this.state.settings.retrievalDefault !== false
  }

  /**
   * Resolve the retrieval switch for one session. A per-session value wins;
   * otherwise the plugin-page default applies. Missing/empty session ids
   * (background work, old callers) fall back to the default.
   */
  isRetrievalEnabled(sessionId) {
    const id = String(sessionId || '')
    if (id && Object.prototype.hasOwnProperty.call(this.state.sessionRetrieval || {}, id)) {
      return Boolean(this.state.sessionRetrieval[id])
    }
    return this.defaultRetrievalEnabled()
  }

  /** Data for the composer switch and its first paint / polling. */
  getSessionRetrieval(sessionId) {
    const id = String(sessionId || '')
    const hasOverride = Boolean(id) && Object.prototype.hasOwnProperty.call(this.state.sessionRetrieval || {}, id)
    const active = this.activeLibrary()
    return {
      sessionId: id,
      enabled: hasOverride ? Boolean(this.state.sessionRetrieval[id]) : this.defaultRetrievalEnabled(),
      isOverride: hasOverride,
      defaultEnabled: this.defaultRetrievalEnabled(),
      library: active ? { id: active.id, name: active.name } : null,
    }
  }

  /** Set one session's retrieval switch to on/off; becomes an explicit override. */
  async setSessionRetrieval(sessionId, enabled) {
    const id = String(sessionId || '').trim()
    if (!id) throw makeError('VALIDATION', '缺少会话 id，无法切换知识库检索')
    this.state.sessionRetrieval[id] = Boolean(enabled)
    await this._saveGlobal()
    return this.getSessionRetrieval(id)
  }

  requireLibrary(libraryId) {
    let id = libraryId
    if (!id) id = this.state.activeLibraryId
    if (!id) throw makeError('NO_LIBRARY', '还没有知识库。请先在「知识库」页面创建或打开一个本地文件夹。')
    const lib = this.libs.get(id)
    if (!lib) {
      const reason = this.libraryErrors.get(id)
      throw makeError('NO_LIBRARY', reason ? `知识库目录当前不可用：${reason}` : '找不到这个知识库')
    }
    return lib
  }

  activeLibrary() {
    if (!this.state.activeLibraryId) return null
    return this.libs.get(this.state.activeLibraryId) || null
  }

  async setActiveLibrary(libraryId) {
    if (!this.libs.has(libraryId)) throw makeError('NOT_FOUND', '找不到这个知识库')
    this.state.activeLibraryId = libraryId
    await this._saveGlobal()
    return this.registry()
  }

  /** Resolve the requested folder for a new library. */
  _targetDirForNew(name, dir) {
    if (dir && String(dir).trim()) {
      let raw = String(dir).trim().replace(/^~(?=$|[\\/])/, process.env.USERPROFILE || process.env.HOME || '')
      return path.resolve(raw)
    }
    return path.join(this.defaultRoot, name)
  }

  async createLibrary({ name, dir, processingMode } = {}) {
    const clean = cleanName(name) || '我的知识库'
    const targetDir = this._targetDirForNew(clean, dir)
    // Refuse to turn an unrelated non-empty folder into a knowledge base.
    try {
      const entries = await import('node:fs/promises').then((fs) => fs.readdir(targetDir, { withFileTypes: true }))
      const isLibrary = entries.some((e) => e.name === '.wiki') || entries.some((e) => e.name === 'SCHEMA.md')
      if (!isLibrary && entries.some((e) => !e.name.startsWith('.'))) {
        throw makeError('VALIDATION', `目标文件夹非空且不是 DSH 知识库：${targetDir}。请选择一个空文件夹或新路径。`)
      }
      if (isLibrary) throw makeError('CONFLICT', `这个文件夹已经是一个知识库：${targetDir}。请使用「打开已有文件夹」。`)
    } catch (error) {
      if (error?.code && error.code !== 'ENOENT') throw error
    }
    const mode = processingMode === 'batch' || processingMode === 'immediate' ? processingMode : 'immediate'
    const id = `lib-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`
    const lib = new WikiLibrary({ id, name: clean, dir: targetDir, now: this.now })
    await lib.init()
    await lib.updateConfig({ processingMode: mode })
    this.libs.set(id, lib)
    this.libraryErrors.delete(id)
    this.state.libraries.push({ id, name: clean, path: targetDir, addedAt: this.ts() })
    this.state.activeLibraryId = id
    await this._saveGlobal()
    return { library: this._librarySummary(lib), registry: this.registry() }
  }

  async openLibrary({ dir, name } = {}) {
    if (!dir || !String(dir).trim()) throw makeError('VALIDATION', '请填写已有知识库文件夹的路径')
    let raw = String(dir).trim().replace(/^~(?=$|[\\/])/, process.env.USERPROFILE || process.env.HOME || '')
    const targetDir = path.resolve(raw)
    const existing = this.state.libraries.find((entry) => path.resolve(entry.path) === targetDir)
    if (existing) {
      if (!this.libs.has(existing.id)) {
        try {
          const lib = new WikiLibrary({ id: existing.id, name: existing.name, dir: existing.path, now: this.now })
          await lib.init()
          this.libs.set(lib.id, lib)
          this.libraryErrors.delete(lib.id)
        } catch (error) {
          throw makeError('NOT_FOUND', `无法打开这个知识库：${briefError(error)}`)
        }
      }
      this.state.activeLibraryId = existing.id
      await this._saveGlobal()
      return { library: this._librarySummary(this.libs.get(existing.id)), registry: this.registry() }
    }
    const probe = new WikiLibrary({ id: 'probe', name: 'probe', dir: targetDir, now: this.now })
    try {
      await import('node:fs/promises').then((fs) => fs.access(probe.configFile))
    } catch {
      throw makeError('VALIDATION', '这个文件夹不是由 DSH 知识库插件创建的知识库（缺少 .wiki/config.json）')
    }
    const id = `lib-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`
    const clean = cleanName(name) || path.basename(targetDir) || '我的知识库'
    const lib = new WikiLibrary({ id, name: clean, dir: targetDir, now: this.now })
    await lib.init()
    this.libs.set(id, lib)
    this.libraryErrors.delete(id)
    this.state.libraries.push({ id, name: clean, path: targetDir, addedAt: this.ts() })
    this.state.activeLibraryId = id
    await this._saveGlobal()
    return { library: this._librarySummary(lib), registry: this.registry() }
  }

  /** Remove from the registry only. The folder and its files are untouched. */
  async removeLibrary(libraryId) {
    if (!libraryId) throw makeError('VALIDATION', '缺少 libraryId')
    this.state.libraries = this.state.libraries.filter((entry) => entry.id !== libraryId)
    this.libs.delete(libraryId)
    this.libraryErrors.delete(libraryId)
    this.forceLibs.delete(libraryId)
    this.libraryErrors.delete(libraryId)
    if (this.state.activeLibraryId === libraryId) {
      this.state.activeLibraryId = this.state.libraries.find((e) => this.libs.has(e.id))?.id || null
    }
    await this._saveGlobal()
    return this.registry()
  }

  _librarySummary(lib) {
    return { id: lib.id, name: lib.name, path: lib.dir, config: lib.config }
  }

  async updateLibraryConfig(libraryId, patch) {
    const lib = this.requireLibrary(libraryId)
    const config = await lib.updateConfig(patch)
    if (patch && patch.paused === false) this.kick()
    return config
  }

  // -------------------------------------------------------------------------
  // Read operations used by the page
  // -------------------------------------------------------------------------

  async listPagesMeta(libraryId) {
    const lib = this.requireLibrary(libraryId)
    const pages = await lib.listPages()
    return pages
      .map((p) => ({
        path: p.path,
        title: p.title,
        type: p.type,
        status: p.status,
        summary: p.summary,
        aliases: p.aliases,
        tags: p.tags,
        sources: p.sources,
        sourceVersion: p.sourceVersion,
        updated: p.updated,
        rev: p.rev,
        chars: p.body.length,
      }))
      .sort((a, b) => String(b.updated).localeCompare(String(a.updated)) || a.title.localeCompare(b.title, 'zh-CN'))
  }

  async pageDetails(libraryId, pagePath) {
    const lib = this.requireLibrary(libraryId)
    const details = await lib.getPageDetails(pagePath)
    details.history = await lib.getPageHistory(details.page.path)
    details.schema = await this._schema(lib)
    return details
  }

  async _schema(lib) {
    const fs = await import('node:fs/promises')
    try {
      return await fs.readFile(lib.schemaFile, 'utf8')
    } catch {
      return DEFAULT_SCHEMA
    }
  }

  async listChangesets(libraryId, limit = 60) {
    return this.requireLibrary(libraryId).listChangesets(limit)
  }

  async getChangeset(libraryId, id) {
    return this.requireLibrary(libraryId).getChangeset(id)
  }

  async lint(libraryId) {
    return this.requireLibrary(libraryId).lint()
  }

  async ignoreLint(libraryId, key) {
    return this.requireLibrary(libraryId).ignoreLint(key)
  }

  async overview(libraryId) {
    const lib = this.requireLibrary(libraryId)
    const [pages, lint] = await Promise.all([lib.listPages(), lib.lint()])
    const sources = lib.listSources()
    const changesets = await lib.listChangesets(8)
    const countStatus = (status) => sources.filter((s) => s.status === status).length
    const queued = sources.filter((s) => s.status === 'queued')
    const pageSummaries = pages
      .slice()
      .sort((a, b) => String(b.updated).localeCompare(String(a.updated)) || a.title.localeCompare(b.title, 'zh-CN'))
      .slice(0, 8)
      .map((p) => ({ path: p.path, title: p.title, type: p.type, status: p.status, summary: p.summary, updated: p.updated }))
    const current = this.current && this.current.libraryId === lib.id ? this.current : null
    return {
      library: {
        id: lib.id,
        name: lib.name,
        path: lib.dir,
        config: lib.config,
      },
      counts: {
        pages: pages.length,
        drafts: pages.filter((p) => p.status === 'draft').length,
        reviewed: pages.filter((p) => p.status === 'reviewed').length,
        archived: pages.filter((p) => p.status === 'archived').length,
        sources: sources.length,
        pending: countStatus('pending'),
        queued: queued.length,
        compiling: countStatus('compiling'),
        errors: countStatus('error'),
        issues: lint.issues.length,
        ignoredIssues: lint.ignoredCount,
      },
      sources,
      recentPages: pageSummaries,
      recentChanges: changesets,
      queue: {
        paused: Boolean(lib.config.paused),
        forced: this.forceLibs.has(lib.id),
        idleEligible: this.isIdleNow(lib),
        idleMinutes: lib.config.idleMinutes,
        idleWindow: lib.config.idleWindow,
        pending: countStatus('pending'),
        queued: queued.length,
        immediateQueued: queued.filter((s) => s.queueKind === 'immediate').length,
        batchQueued: queued.filter((s) => s.queueKind === 'batch').length,
        running: current ? { sourceId: current.sourceId, title: current.title, startedAt: current.startedAt } : null,
      },
      processing: current
        ? { busy: true, libraryId: current.libraryId, sourceId: current.sourceId, title: current.title, startedAt: current.startedAt }
        : { busy: false },
      lastBatch: lib.state.lastBatch || null,
      lintSummary: { visible: lint.issues.length, ignored: lint.ignoredCount, generatedAt: lint.generatedAt },
      settings: this.getSettings(),
      registry: this.registry(),
      activeLibraryId: this.state.activeLibraryId,
    }
  }

  // -------------------------------------------------------------------------
  // Source actions and processing control
  // -------------------------------------------------------------------------

  async addSource(libraryId, payload) {
    const lib = this.requireLibrary(libraryId)
    const result = await lib.addSource(payload)
    if (result.duplicate) return result
    let queued = false
    if (lib.config.processingMode === 'immediate') {
      const ids = lib.queueSources([result.sourceId], 'immediate', false)
      queued = ids.includes(result.sourceId)
      await lib.saveState()
    }
    const summary = lib.listSources().find((s) => s.id === result.sourceId) || result.source
    result.source = summary
    result.queued = queued
    if (queued) this.kick()
    return result
  }

  async approveSources(libraryId, { ids, all } = {}) {
    const lib = this.requireLibrary(libraryId)
    const kind = lib.config.processingMode === 'immediate' ? 'immediate' : 'batch'
    const pending = lib.pendingIds()
    let targets = []
    if (all) targets = pending
    else if (Array.isArray(ids)) targets = ids.filter((id) => pending.includes(id))
    if (!targets.length) return { queued: [], count: 0, queueKind: kind }
    const queued = lib.queueSources(targets, kind, true)
    await lib.saveState()
    this.kick()
    return { queued, count: queued.length, queueKind: kind }
  }

  async retrySource(libraryId, sourceId) {
    const lib = this.requireLibrary(libraryId)
    const entry = lib.state.sources[sourceId]
    if (!entry || !lib.manifests.has(sourceId)) throw makeError('NOT_FOUND', '找不到这个来源')
    if (entry.status !== 'error') throw makeError('VALIDATION', '只有失败的来源可以重试')
    entry.status = 'queued'
    entry.queueKind = lib.config.processingMode === 'immediate' ? 'immediate' : 'batch'
    entry.queuedAt = Date.now()
    entry.approvedAt = Date.now()
    entry.error = ''
    await lib.saveState()
    this.kick()
    return { source: lib.sourceSummary(lib.manifests.get(sourceId)) }
  }

  async startQueueNow(libraryId) {
    const lib = this.requireLibrary(libraryId)
    if (lib.config.paused) await lib.updateConfig({ paused: false })
    this.forceLibs.add(lib.id)
    this.kick()
    return { ok: true }
  }

  async pauseQueue(libraryId) {
    const lib = this.requireLibrary(libraryId)
    await lib.updateConfig({ paused: true })
    return { paused: true }
  }

  async resumeQueue(libraryId) {
    const lib = this.requireLibrary(libraryId)
    await lib.updateConfig({ paused: false })
    this.kick()
    return { paused: false }
  }

  // -------------------------------------------------------------------------
  // Idle detection (fed by index.js events)
  // -------------------------------------------------------------------------

  noteActivity() {
    this.lastActivityAt = Date.now()
    this.cooldownUntil.clear()
  }

  setAgentRunning(agentId, running) {
    this.lastActivityAt = Date.now()
    if (running) {
      this.runningAgents.add(agentId)
      this.cooldownUntil.clear()
    } else {
      this.runningAgents.delete(agentId)
    }
  }

  isIdleNow(lib) {
    if (this.runningAgents.size > 0) return false
    const idleMinutes = Math.max(0, Number(lib.config.idleMinutes ?? 3))
    if (Date.now() - this.lastActivityAt < idleMinutes * 60000) return false
    return inIdleWindow(lib.config.idleWindow, this.now())
  }

  hasQueued(lib) {
    return Object.values(lib.state.sources).some((s) => s.status === 'queued' || s.status === 'compiling')
  }

  hasQueuedBatch(lib) {
    return Object.entries(lib.state.sources).some(
      ([id, s]) => lib.manifests.has(id) && (s.status === 'compiling' ? s.queueKind === 'batch' : s.status === 'queued' && s.queueKind === 'batch'),
    )
  }

  // -------------------------------------------------------------------------
  // Worker
  // -------------------------------------------------------------------------

  kick() {
    if (this._disposed) return
    if (this._draining) return
    this._draining = true
    this.idleRunCounts = new Map()
    this._drain()
      .catch((error) => this.logger('[llm-wiki] queue worker failed', error))
      .finally(() => {
        this._draining = false
      })
  }

  async _drain() {
    while (!this._disposed) {
      const pick = this._pickNext()
      if (!pick) break
      await this._compileOne(pick)
    }
  }

  _pickNext() {
    const now = Date.now()
    for (const id of [...this.forceLibs]) {
      const lib = this.libs.get(id)
      if (!lib || !this.hasQueued(lib) || lib.config.paused) this.forceLibs.delete(id)
    }
    const candidates = []
    for (const lib of this.libs.values()) {
      if (lib.config.paused) continue
      const forced = this.forceLibs.has(lib.id)
      for (const [sourceId, entry] of Object.entries(lib.state.sources)) {
        if (entry.status !== 'queued' || !lib.manifests.has(sourceId)) continue
        const kind = entry.queueKind === 'immediate' ? 'immediate' : 'batch'
        if (kind === 'immediate') {
          candidates.push({ lib, sourceId, kind, priority: 0, at: entry.queuedAt || 0 })
          continue
        }
        if (forced) {
          candidates.push({ lib, sourceId, kind, priority: 1, at: entry.queuedAt || 0 })
          continue
        }
        if (this.cooldownUntil.get(lib.id) && now < this.cooldownUntil.get(lib.id)) continue
        if (!this.isIdleNow(lib)) continue
        candidates.push({ lib, sourceId, kind, priority: 1, at: entry.queuedAt || 0 })
      }
    }
    if (!candidates.length) return null
    candidates.sort((a, b) => a.priority - b.priority || a.at - b.at || a.sourceId.localeCompare(b.sourceId))
    return candidates[0]
  }

  _trackBatch(lib, info) {
    if (!info.isBatch) return
    let acc = this.batchAcc.get(lib.id)
    if (!acc) {
      acc = { startedAt: this.ts(), total: 0, succeeded: 0, failed: 0, pages: 0, changesetIds: [], errors: [] }
      this.batchAcc.set(lib.id, acc)
    }
    acc.total += 1
    if (info.success) {
      acc.succeeded += 1
      acc.pages += info.pageCount || 0
      if (info.changesetId) acc.changesetIds.push(info.changesetId)
    } else {
      acc.failed += 1
      if (info.error) acc.errors.push(`${info.title}: ${info.error}`.slice(0, 300))
    }
    if (!this.hasQueuedBatch(lib)) {
      lib.state.lastBatch = {
        startedAt: acc.startedAt,
        at: this.ts(),
        total: acc.total,
        succeeded: acc.succeeded,
        failed: acc.failed,
        pages: acc.pages,
        changesetIds: acc.changesetIds,
        errors: acc.errors.slice(0, 5),
      }
      this.batchAcc.delete(lib.id)
    }
  }

  async _compileOne({ lib, sourceId, kind }) {
    const manifest = lib.manifests.get(sourceId)
    if (!manifest) return
    const entry = lib.state.sources[sourceId]
    if (!entry) return
    const controller = new AbortController()
    this._abortController = controller
    const isBatch = kind === 'batch'
    entry.status = 'compiling'
    entry.error = ''
    await lib.saveState().catch(() => {})
    this.current = { libraryId: lib.id, sourceId, title: manifest.title, startedAt: this.ts() }
    let succeeded = false
    let pageCount = 0
    let changesetId = null
    try {
      const context = await lib.prepareCompile(sourceId)
      const schema = await this._schema(lib)
      const prompt = buildCompilePrompt({ schema, context })
      const result = await this.gateway.complete({
        system: COMPILE_SYSTEM_PROMPT,
        prompt,
        selection: this.state.settings,
        signal: controller.signal,
        maxTokens: 7000,
        temperature: 0.2,
      })
      const plan = parseCompilePlan(result.text)
      const applied = await lib.applyCompilation(context, plan, {
        provider: result.provider,
        model: result.model,
        usage: result.usage,
      })
      entry.status = 'compiled'
      entry.queueKind = null
      entry.queuedAt = null
      entry.approvedAt = null
      entry.compiledAt = this.ts()
      entry.compiledVersion = context.versionId
      entry.error = ''
      entry.changesetId = applied.changeset?.id || entry.changesetId || null
      entry.lastResult = {
        at: this.ts(),
        pages: applied.pagePaths || [],
        warnings: applied.warnings || [],
        unchanged: Boolean(applied.unchanged),
        provider: result.provider,
        model: result.model,
      }
      entry.attempts = 0
      succeeded = true
      pageCount = applied.pagePaths.length
      changesetId = applied.changeset?.id || null
      await lib.saveState()
    } catch (error) {
      const aborted = controller.signal.aborted || error?.name === 'AbortError'
      if (this._disposed && aborted) {
        entry.status = 'queued'
        entry.error = ''
      } else {
        entry.status = 'error'
        entry.queueKind = null
        entry.queuedAt = null
        entry.approvedAt = null
        entry.error = briefError(error)
        entry.attempts = (entry.attempts || 0) + 1
      }
      if (!(this._disposed && aborted)) {
        await lib.saveState().catch(() => {})
      }
    } finally {
      this._abortController = null
      this.current = null
    }
    if (this._disposed && controller.signal.aborted) return
    this._trackBatch(lib, {
      isBatch,
      success: succeeded,
      pageCount,
      changesetId,
      title: manifest.title,
      error: succeeded ? '' : entry.error,
    })
    await lib.saveState().catch(() => {})
    if (succeeded && isBatch && !this.forceLibs.has(lib.id)) {
      const max = Number(lib.config.maxPerRun) || 0
      if (max > 0) {
        const count = (this.idleRunCounts.get(lib.id) || 0) + 1
        this.idleRunCounts.set(lib.id, count)
        if (count >= max) {
          this.cooldownUntil.set(lib.id, Date.now() + Math.max(0, Number(lib.config.idleMinutes) || 0) * 60000)
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Page operations
  // -------------------------------------------------------------------------

  async savePage(libraryId, pagePath, payload) {
    return this.requireLibrary(libraryId).savePageEdit(pagePath, payload)
  }

  async reviewPage(libraryId, pagePath) {
    return this.requireLibrary(libraryId).markReviewed(pagePath)
  }

  async restorePage(libraryId, pagePath, changesetId, baseRev) {
    return this.requireLibrary(libraryId).restorePageVersion(pagePath, changesetId, { baseRev })
  }

  async revertChangeset(libraryId, changesetId) {
    return this.requireLibrary(libraryId).revertChangeset(changesetId)
  }

  async search(libraryId, query, options = {}) {
    return this.requireLibrary(libraryId).search(query, options)
  }

  async readPage(libraryId, pagePath) {
    return this.requireLibrary(libraryId).getPageDetails(pagePath)
  }

  /** Agent-facing page write. New pages default to draft; updates need baseRev. */
  async writePage(libraryId, args = {}) {
    const lib = this.requireLibrary(libraryId)
    const requestedPath = args.path ? String(args.path) : ''
    if (requestedPath) {
      const existing = await lib.listPages().then((pages) => pages.find((p) => p.path === requestedPath))
      const oldText = existing?.text ?? null
      if (existing) {
        if (!args.baseRev) throw makeError('VALIDATION', '更新已有页面必须提供 baseRev（先用 wiki_read 读取）')
        if (oldText !== null && args.baseRev !== existing.rev) throw makeError('CONFLICT', 'baseRev 已过期，请重新 wiki_read 后再写')
        if (existing.status === 'archived') throw makeError('VALIDATION', '已归档页面不能直接用 wiki_write 修改')
        const next = {
          ...existing,
          title: args.title !== undefined ? String(args.title).trim().slice(0, 180) || existing.title : existing.title,
          summary: args.summary !== undefined ? String(args.summary).replace(/\s+/g, ' ').trim().slice(0, 320) : existing.summary,
          body: args.body !== undefined ? String(args.body) : existing.body,
          aliases: args.aliases !== undefined ? args.aliases : existing.aliases,
          tags: args.tags !== undefined ? args.tags : existing.tags,
          sources: args.sources !== undefined ? [...new Set([...(existing.sources || []), ...(Array.isArray(args.sources) ? args.sources : [])])] : existing.sources,
          status: 'draft',
          updated: new Date(this.now()).toISOString().slice(0, 10),
        }
        const nextText = (await import('./pages.js')).serializePage(next)
        if (nextText === existing.text) return { unchanged: true, page: { path: existing.path, title: existing.title, type: existing.type, status: existing.status, rev: existing.rev } }
        const { changeset } = await lib.commitChanges({
          kind: 'write',
          actor: 'agent',
          title: `写入「${next.title}」`,
          summary: args.changeSummary ? String(args.changeSummary).slice(0, 500) : 'Agent 通过 wiki_write 写入页面',
          changes: [{ path: existing.path, text: nextText }],
          expected: { [existing.path]: existing.rev },
          logKind: 'write',
          logLines: [`页面：${existing.path}`, '操作者：Agent'],
        })
        return { unchanged: false, page: { path: next.path, title: next.title, type: next.type, status: next.status, rev: (await lib.getPage(next.path)).rev }, changesetId: changeset?.id || null }
      }
    }
    // Create a new page.
    const type = PAGE_TYPES.includes(args.type) ? args.type : 'concept'
    const title = String(args.title || '').trim() || '未命名页面'
    if (typeof args.body !== 'string' || !args.body.trim()) throw makeError('VALIDATION', '新页面需要非空的 body')
    const pages = await lib.listPages()
    const taken = new Set(pages.map((p) => p.path))
    let pagePath = requestedPath ? String(requestedPath) : ''
    const { isSafePagePath, normalizePagePath, makePagePath, makePage, serializePage } = await import('./pages.js')
    if (pagePath && (!isSafePagePath(normalizePagePath(pagePath)) || (await lib.listPages()).some((p) => p.path === normalizePagePath(pagePath)))) {
      throw makeError('VALIDATION', '新页面路径不合法或已存在；更新已有页面请提供 baseRev')
    }
    if (!pagePath) pagePath = makePagePath(type, title, taken)
    else pagePath = normalizePagePath(pagePath)
    const next = makePage({
      path: pagePath,
      type,
      title,
      summary: args.summary || '',
      body: args.body,
      aliases: args.aliases,
      tags: args.tags,
      sources: args.sources,
      status: 'draft',
      updated: new Date(this.now()).toISOString().slice(0, 10),
    })
    const text = serializePage(next)
    const { changeset } = await lib.commitChanges({
      kind: 'write',
      actor: 'agent',
      title: `新建「${next.title}」`,
      summary: args.changeSummary ? String(args.changeSummary).slice(0, 500) : 'Agent 通过 wiki_write 新建页面',
      changes: [{ path: next.path, text }],
      expected: { [next.path]: null },
      logKind: 'write',
      logLines: [`页面：${next.path}`, '操作者：Agent'],
    })
    return { unchanged: false, page: { path: next.path, title: next.title, type: next.type, status: next.status, rev: (await lib.getPage(next.path)).rev }, changesetId: changeset?.id || null }
  }

  // -------------------------------------------------------------------------
  // Source details for the page
  // -------------------------------------------------------------------------

  async sourceDetails(libraryId, sourceId, versionId) {
    return this.requireLibrary(libraryId).getSource(sourceId, versionId)
  }

  async ignoreLintItem(libraryId, key) {
    return this.requireLibrary(libraryId).ignoreLint(key)
  }
}

export { inIdleWindow }
