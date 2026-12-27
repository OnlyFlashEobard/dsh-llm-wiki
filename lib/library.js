/**
 * One local knowledge library: a plain folder of raw sources, wiki pages,
 * version history and derived caches. No network, no database, no LLM here.
 *
 * All mutations go through commitChanges(), which snapshots before/after page
 * text into a changeset and rebuilds index.md atomically-ish. That gives every
 * human edit, compile, review and revert a recoverable version.
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { createHash, randomBytes } from 'node:crypto'
import { DEFAULT_SCHEMA, fallbackSourcePage } from './content.js'
import {
  PAGE_TYPES,
  TYPE_DIRS,
  buildGraph,
  buildIndexMarkdown,
  extensionFor,
  isSafePagePath,
  makePage,
  makePagePath,
  normalizePagePath,
  pageFile,
  parsePageText,
  safeFileName,
  searchPages,
  serializePage,
  slugify,
  stamp,
  stripMarkdown,
  today,
  tokenize,
  typeForPath,
} from './pages.js'

export const DEFAULT_CONFIG = {
  version: 1,
  processingMode: 'immediate',
  idleWindow: { enabled: false, start: '22:00', end: '08:00' },
  maxPerRun: 0,
  idleMinutes: 3,
  paused: false,
}

const DEFAULT_LIBRARY_STATE = {
  version: 1,
  sources: {},
  ignoredLint: {},
  lastChangesetId: null,
  lastBatch: null,
}

const sha256 = (value) => createHash('sha256').update(String(value), 'utf8').digest('hex')
const nowIso = (d) => (d instanceof Date ? d : new Date(d)).toISOString()

async function pathExists(target) {
  try {
    await fs.access(target)
    return true
  } catch {
    return false
  }
}

async function readTextOrNull(file) {
  try {
    return await fs.readFile(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return null
    throw error
  }
}

async function readJson(file, fallback) {
  const text = await readTextOrNull(file)
  if (text === null) return fallback
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

async function atomicWrite(file, text) {
  await fs.mkdir(path.dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
  await fs.writeFile(temp, text, 'utf8')
  await fs.rename(temp, file)
}

function cleanTitle(value, fallback = '未命名来源') {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim()
  return (s || fallback).slice(0, 160)
}

function makeError(code, message) {
  const error = new Error(message)
  error.code = code
  return error
}

export class WikiLibrary {
  constructor({ id, name, dir, now = () => new Date() }) {
    this.id = id
    this.name = name
    this.dir = path.resolve(dir)
    this.now = typeof now === 'function' ? now : () => new Date()
    this.rawDir = path.join(this.dir, 'raw')
    this.wikiDir = path.join(this.dir, 'wiki')
    this.metaDir = path.join(this.dir, '.wiki')
    this.historyDir = path.join(this.metaDir, 'history')
    this.cacheDir = path.join(this.metaDir, 'cache')
    this.stateFile = path.join(this.metaDir, 'state.json')
    this.configFile = path.join(this.metaDir, 'config.json')
    this.indexFile = path.join(this.wikiDir, 'index.md')
    this.logFile = path.join(this.wikiDir, 'log.md')
    this.schemaFile = path.join(this.dir, 'SCHEMA.md')
    this.config = { ...DEFAULT_CONFIG, idleWindow: { ...DEFAULT_CONFIG.idleWindow } }
    this.state = structuredClone(DEFAULT_LIBRARY_STATE)
    this.manifests = new Map()
  }

  ts() {
    return nowIso(this.now())
  }

  /** Create/open the on-disk library and load its config, state and manifests. */
  async init() {
    await fs.mkdir(this.rawDir, { recursive: true })
    await fs.mkdir(this.wikiDir, { recursive: true })
    for (const dir of Object.values(TYPE_DIRS)) await fs.mkdir(path.join(this.wikiDir, dir), { recursive: true })
    await fs.mkdir(this.historyDir, { recursive: true })
    await fs.mkdir(this.cacheDir, { recursive: true })

    const loadedConfig = await readJson(this.configFile, null)
    if (loadedConfig && typeof loadedConfig === 'object') {
      this.config = {
        ...DEFAULT_CONFIG,
        ...loadedConfig,
        idleWindow: { ...DEFAULT_CONFIG.idleWindow, ...(loadedConfig.idleWindow || {}) },
      }
    }
    const loadedState = await readJson(this.stateFile, null)
    if (loadedState && typeof loadedState === 'object') {
      this.state = { ...structuredClone(DEFAULT_LIBRARY_STATE), ...loadedState }
      if (!this.state.sources || typeof this.state.sources !== 'object') this.state.sources = {}
      if (!this.state.ignoredLint || typeof this.state.ignoredLint !== 'object') this.state.ignoredLint = {}
    }
    if (!(await pathExists(this.configFile))) await this.saveConfig()
    else if (loadedConfig === null) await this.saveConfig()

    if (!(await pathExists(this.schemaFile))) await atomicWrite(this.schemaFile, DEFAULT_SCHEMA)
    if (!(await pathExists(this.indexFile))) await atomicWrite(this.indexFile, buildIndexMarkdown([], this.now()))
    if (!(await pathExists(this.logFile))) await atomicWrite(this.logFile, '# 操作日志\n')

    await this._loadManifests()
    let changed = false
    for (const [id, manifest] of this.manifests) {
      if (!this.state.sources[id]) {
        this.state.sources[id] = this._blankSourceState()
        changed = true
      }
      // A crashed "compiling" task is resumable: put it back in its queue.
      const entry = this.state.sources[id]
      if (entry.status === 'compiling') {
        entry.status = 'queued'
        entry.error = ''
        if (!entry.queueKind) entry.queueKind = this.config.processingMode === 'immediate' ? 'immediate' : 'batch'
        changed = true
      }
      if (!manifest.versions || !manifest.versions.length) continue
    }
    if (await readTextOrNull(this.stateFile) === null || changed) await this.saveState()
  }

  _blankSourceState() {
    return {
      status: 'pending',
      queueKind: null,
      queuedAt: null,
      approvedAt: null,
      compiledAt: null,
      compiledVersion: null,
      error: '',
      changesetId: null,
    }
  }

  async saveConfig() {
    await atomicWrite(this.configFile, JSON.stringify(this.config, null, 2) + '\n')
  }

  async saveState() {
    this.state.updatedAt = this.ts()
    await atomicWrite(this.stateFile, JSON.stringify(this.state, null, 2) + '\n')
  }

  async _loadManifests() {
    this.manifests = new Map()
    let dirs = []
    try {
      dirs = await fs.readdir(this.rawDir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of dirs) {
      if (!entry.isDirectory()) continue
      const manifest = await readJson(path.join(this.rawDir, entry.name, 'manifest.json'), null)
      if (!manifest || typeof manifest !== 'object' || !Array.isArray(manifest.versions)) continue
      if (manifest.id !== entry.name) manifest.id = entry.name
      this.manifests.set(manifest.id, manifest)
    }
  }

  async _saveManifest(manifest) {
    await atomicWrite(path.join(this.rawDir, manifest.id, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n')
  }

  async updateConfig(patch = {}) {
    const next = { ...this.config }
    if (patch.processingMode !== undefined) {
      if (patch.processingMode !== 'immediate' && patch.processingMode !== 'batch') {
        throw makeError('VALIDATION', '处理时机只能是 immediate 或 batch')
      }
      next.processingMode = patch.processingMode
    }
    if (patch.idleWindow !== undefined) {
      if (!patch.idleWindow || typeof patch.idleWindow !== 'object') {
        throw makeError('VALIDATION', 'idleWindow 必须是对象')
      }
      const current = { ...DEFAULT_CONFIG.idleWindow, ...next.idleWindow, ...patch.idleWindow }
      for (const field of ['start', 'end']) {
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(current[field]))) {
          throw makeError('VALIDATION', '闲时时间段格式应为 HH:MM')
        }
      }
      next.idleWindow = { enabled: Boolean(current.enabled), start: current.start, end: current.end }
    }
    if (patch.maxPerRun !== undefined) {
      const n = Number(patch.maxPerRun)
      if (!Number.isInteger(n) || n < 0 || n > 999) throw makeError('VALIDATION', '每次闲时上限应为 0–999 的整数')
      next.maxPerRun = n
    }
    if (patch.idleMinutes !== undefined) {
      const n = Number(patch.idleMinutes)
      if (!Number.isFinite(n) || n < 0 || n > 1440) throw makeError('VALIDATION', '闲时阈值应为 0–1440 分钟')
      next.idleMinutes = Math.round(n)
    }
    if (patch.paused !== undefined) next.paused = Boolean(patch.paused)
    this.config = next
    await this.saveConfig()
    return this.config
  }

  // -------------------------------------------------------------------------
  // Sources (raw/)
  // -------------------------------------------------------------------------

  sourceSummary(manifest) {
    const st = this.state.sources[manifest.id] || this._blankSourceState()
    const latest = manifest.versions[manifest.versions.length - 1]
    const versionCount = manifest.versions.length
    const versionIds = manifest.versions.map((v) => v.id)
    return {
      id: manifest.id,
      title: manifest.title,
      kind: manifest.kind || 'text',
      latestVersion: latest?.id || '',
      compiledVersion: st.compiledVersion || null,
      versionCount,
      versions: versionIds,
      chars: latest?.chars || 0,
      bytes: latest?.bytes || 0,
      createdAt: manifest.createdAt || '',
      updatedAt: manifest.updatedAt || '',
      status: st.status || 'pending',
      queueKind: st.queueKind || null,
      queuedAt: st.queuedAt || null,
      approvedAt: st.approvedAt || null,
      compiledAt: st.compiledAt || null,
      error: st.error || '',
      changesetId: st.changesetId || null,
      needsRecompile: Boolean(st.compiledVersion && latest && st.compiledVersion !== latest.id),
    }
  }

  listSources() {
    return [...this.manifests.values()]
      .map((m) => this.sourceSummary(m))
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
  }

  get sourcePathFor() {
    return (id) => `sources/${id}`
  }

  _deriveTitle(text, fileName) {
    const first = String(text)
      .split(/\r?\n/)
      .map((line) => line.replace(/^#+\s*/, '').trim())
      .find(Boolean)
    if (first && first.length <= 80) return cleanTitle(first)
    if (fileName) return cleanTitle(String(fileName).replace(/\.[^.]+$/, ''))
    return '未命名来源'
  }

  /**
   * Store a new source or a new version of an existing source. Raw text is
   * never rewritten; each version gets its own immutable folder.
   */
  async addSource({ title, text, fileName, versionOf, kind } = {}) {
    if (typeof text !== 'string' || !text.trim()) throw makeError('VALIDATION', '资料内容为空')
    const originalText = text
    const extracted = text.replace(/\r\n/g, '\n')
    const hash = sha256(extracted)
    const safeName = fileName ? safeFileName(fileName) : ''
    const idForHash = [...this.manifests.values()]
      .flatMap((m) => m.versions.map((v) => ({ sourceId: m.id, versionId: v.id, hash: v.hash })))
      .find((v) => v.hash === hash)
    if (!versionOf && idForHash) {
      const manifest = this.manifests.get(idForHash.sourceId)
      return {
        duplicate: true,
        existing: true,
        sourceId: idForHash.sourceId,
        versionId: idForHash.versionId,
        source: manifest ? this.sourceSummary(manifest) : null,
      }
    }
    let manifest
    if (versionOf) {
      manifest = this.manifests.get(versionOf)
      if (!manifest) throw makeError('NOT_FOUND', `找不到来源：${versionOf}`)
      if (manifest.versions.some((v) => v.hash === hash)) {
        const existing = manifest.versions.find((v) => v.hash === hash)
        return {
          duplicate: true,
          existing: true,
          sourceId: manifest.id,
          versionId: existing.id,
          source: this.sourceSummary(manifest),
        }
      }
    } else {
      const baseTitle = cleanTitle(title || this._deriveTitle(extracted, safeName))
      const baseSlug = slugify(baseTitle, 'source').slice(0, 32)
      let id = `src-${baseSlug}-${hash.slice(0, 6)}`
      let n = 2
      while (this.manifests.has(id)) {
        id = `src-${baseSlug}-${hash.slice(0, 6)}-${n}`
        n += 1
      }
      manifest = {
        id,
        title: baseTitle,
        kind: kind || 'text',
        createdAt: this.ts(),
        updatedAt: this.ts(),
        versions: [],
      }
    }

    const n = manifest.versions.length + 1
    const versionId = `v${String(n).padStart(4, '0')}`
    const versionDir = path.join(this.rawDir, manifest.id, versionId)
    const ext = extensionFor(safeName || '.md')
    const originalName = safeName || `source${ext}`
    const originalRel = path.posix.join('raw', manifest.id, versionId, `original${ext}`)
    const extractedRel = path.posix.join('raw', manifest.id, versionId, 'extracted.md')
    await fs.mkdir(versionDir, { recursive: true })
    await atomicWrite(path.join(this.dir, ...originalRel.split('/')), originalText)
    await atomicWrite(path.join(this.dir, ...extractedRel.split('/')), extracted)
    const version = {
      id: versionId,
      hash,
      chars: extracted.length,
      bytes: Buffer.byteLength(extracted, 'utf8'),
      createdAt: this.ts(),
      originalName,
      originalRel,
      extractedRel,
    }
    manifest.versions.push(version)
    manifest.updatedAt = this.ts()
    this.manifests.set(manifest.id, manifest)
    await this._saveManifest(manifest)

    const previous = this.state.sources[manifest.id] || this._blankSourceState()
    this.state.sources[manifest.id] = {
      ...previous,
      status: 'pending',
      queueKind: null,
      queuedAt: null,
      approvedAt: null,
      error: '',
    }
    await this.saveState()
    return {
      duplicate: false,
      existing: false,
      isNewVersion: Boolean(versionOf),
      addedVersion: versionId,
      sourceId: manifest.id,
      source: this.sourceSummary(manifest),
    }
  }

  ensureSourceState() {
    for (const id of this.manifests.keys()) {
      if (!this.state.sources[id]) this.state.sources[id] = this._blankSourceState()
    }
  }

  async getSource(sourceId, versionId) {
    const manifest = this.manifests.get(sourceId)
    if (!manifest) throw makeError('NOT_FOUND', `找不到来源：${sourceId}`)
    const version = versionId
      ? manifest.versions.find((v) => v.id === versionId)
      : manifest.versions[manifest.versions.length - 1]
    if (!version) throw makeError('NOT_FOUND', `找不到来源版本：${sourceId} / ${versionId}`)
    const text = (await readTextOrNull(path.join(this.dir, ...version.extractedRel.split('/')))) || ''
    const clipped = text.length > 200000 ? text.slice(0, 200000) : text
    return {
      source: this.sourceSummary(manifest),
      manifest,
      version,
      text: clipped,
      truncated: clipped.length < text.length,
    }
  }

  queueSources(ids, kind, onlyPending = true) {
    const now = Date.now()
    const queued = []
    for (const id of ids) {
      const entry = this.state.sources[id]
      const manifest = this.manifests.get(id)
      if (!entry || !manifest) continue
      if (onlyPending && entry.status !== 'pending') continue
      entry.status = 'queued'
      entry.queueKind = kind
      entry.queuedAt = now
      entry.approvedAt = now
      entry.error = ''
      queued.push(id)
    }
    return queued
  }

  pendingIds() {
    this.ensureSourceState()
    return Object.entries(this.state.sources)
      .filter(([id, entry]) => this.manifests.has(id) && entry.status === 'pending')
      .map(([id]) => id)
  }

  failedIds() {
    this.ensureSourceState()
    return Object.entries(this.state.sources)
      .filter(([id, entry]) => this.manifests.has(id) && entry.status === 'error')
      .map(([id]) => id)
  }

  // -------------------------------------------------------------------------
  // Pages (wiki/)
  // -------------------------------------------------------------------------

  async _readPageText(pagePath) {
    const normalized = normalizePagePath(pagePath)
    if (!isSafePagePath(normalized)) throw makeError('VALIDATION', `不合法的页面路径：${pagePath}`)
    return readTextOrNull(pageFile(this.wikiDir, normalized))
  }

  async listPages() {
    const pages = []
    for (const dir of Object.values(TYPE_DIRS)) {
      const abs = path.join(this.wikiDir, dir)
      let entries = []
      try {
        entries = await fs.readdir(abs, { withFileTypes: true })
      } catch {
        continue
      }
      for (const entry of entries) {
        if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue
        const rel = `${dir}/${entry.name.replace(/\.md$/i, '')}`
        if (!isSafePagePath(rel)) continue
        let text
        try {
          text = await fs.readFile(path.join(abs, entry.name), 'utf8')
        } catch {
          continue
        }
        const page = parsePageText(text, rel)
        page.text = text
        page.rev = sha256(text)
        pages.push(page)
      }
    }
    return pages.sort((a, b) => a.path.localeCompare(b.path))
  }

  async getPage(pagePath) {
    const normalized = normalizePagePath(pagePath)
    const pages = await this.listPages()
    const page = pages.find((p) => p.path === normalized)
    if (!page) throw makeError('NOT_FOUND', `页面不存在：${normalized}`)
    return page
  }

  async getPageDetails(pagePath) {
    const normalized = normalizePagePath(pagePath)
    const pages = await this.listPages()
    const page = pages.find((p) => p.path === normalized)
    if (!page) throw makeError('NOT_FOUND', `页面不存在：${normalized}`)
    const graph = buildGraph(pages)
    return {
      page,
      backlinks: graph.backlinks.get(normalized) || [],
      outgoing: graph.outgoing.get(normalized) || [],
    }
  }

  /**
   * Common commit path for every page mutation. `changes[].text === null`
   * removes a page (used by revert of a creation). No hard delete of source
   * material happens here; raw/ is never touched.
   */
  async commitChanges({
    kind,
    actor = 'system',
    title,
    summary = '',
    changes,
    expected = {},
    meta = {},
    logKind,
    logTitle,
    logLines,
  }) {
    if (!Array.isArray(changes) || !changes.length) return { changeset: null, unchanged: true }
    const normalized = new Map()
    for (const change of changes) {
      const p = normalizePagePath(change.path)
      if (!isSafePagePath(p)) throw makeError('VALIDATION', `不合法的页面路径：${change.path}`)
      normalized.set(p, change.text === null || change.text === undefined ? null : String(change.text))
    }
    const before = new Map()
    for (const p of normalized.keys()) before.set(p, await this._readPageText(p))

    // Optimistic concurrency, including "must not exist yet" (null).
    for (const [p, want] of Object.entries(expected || {})) {
      if (!isSafePagePath(normalizePagePath(p))) continue
      const current = await this._readPageText(p)
      if (want === null) {
        if (current !== null) throw makeError('CONFLICT', `页面在编译期间被创建：${p}，本次改动已放弃，请重试`)
      } else if (current === null || sha256(current) !== want) {
        throw makeError('CONFLICT', `页面在操作期间被修改：${p}，本次改动已放弃，请重试`)
      }
    }

    const effective = []
    for (const [p, after] of normalized) {
      const old = before.get(p)
      if (old === after) continue
      if (old === null && after === null) continue
      effective.push({ path: p, beforeText: old, afterText: after })
    }
    if (!effective.length) return { changeset: null, unchanged: true }

    const oldIndex = await readTextOrNull(this.indexFile)
    const oldLog = await readTextOrNull(this.logFile)
    const date = this.now()
    const at = nowIso(date)
    const compactDate = at.slice(0, 10).replace(/-/g, '')
    const compactTime = at.slice(11, 19).replace(/:/g, '')
    const id = `cs-${compactDate}-${compactTime}-${randomBytes(3).toString('hex')}`
    const historyFile = path.join(this.historyDir, `${id}.json`)
    let historyWritten = false

    try {
      for (const change of effective) {
        const file = pageFile(this.wikiDir, change.path)
        if (change.afterText === null) {
          await fs.rm(file, { force: true })
        } else {
          await fs.mkdir(path.dirname(file), { recursive: true })
          await atomicWrite(file, change.afterText)
        }
      }
      await this._rebuildIndex()
      const lines = Array.isArray(logLines) && logLines.length
        ? logLines
        : [`变更页面：${effective.map((c) => `${c.path}${c.afterText === null ? '（移除）' : ''}`).join('、')}`]
      await this._appendLog(logKind || kind, logTitle || title || kind, lines)
      const record = {
        version: 1,
        id,
        at,
        kind,
        actor,
        title: String(title || ''),
        summary: String(summary || '').slice(0, 1000),
        pages: effective,
        ...meta,
      }
      await atomicWrite(historyFile, JSON.stringify(record, null, 2) + '\n')
      historyWritten = true
      return { changeset: record, unchanged: false }
    } catch (error) {
      // Best-effort rollback so a failed transaction leaves no half-written wiki.
      for (const change of effective) {
        try {
          const file = pageFile(this.wikiDir, change.path)
          if (change.beforeText === null) await fs.rm(file, { force: true })
          else await atomicWrite(file, change.beforeText)
        } catch {
          /* keep the original error */
        }
      }
      try {
        if (oldIndex === null) await fs.rm(this.indexFile, { force: true })
        else await atomicWrite(this.indexFile, oldIndex)
      } catch {
        /* keep the original error */
      }
      try {
        if (oldLog === null) await fs.rm(this.logFile, { force: true })
        else await atomicWrite(this.logFile, oldLog)
      } catch {
        /* keep the original error */
      }
      if (historyWritten) {
        try {
          await fs.rm(historyFile, { force: true })
        } catch {
          /* keep the original error */
        }
      }
      throw error
    }
  }

  async _rebuildIndex() {
    const pages = await this.listPages()
    await atomicWrite(this.indexFile, buildIndexMarkdown(pages, this.now()))
  }

  async _appendLog(kind, title, lines) {
    const old = (await readTextOrNull(this.logFile)) || '# 操作日志\n'
    const cleanTitle = String(title || '').replace(/\s+/g, ' ').trim()
    const block = [
      '',
      `## [${stamp(this.now())}] ${kind} | ${cleanTitle}`,
      ...(Array.isArray(lines) ? lines : []).map((line) => `- ${String(line).replace(/\s+/g, ' ').trim()}`),
      '',
    ].join('\n')
    await atomicWrite(this.logFile, old.replace(/\s+$/, '') + '\n' + block)
  }

  async savePageEdit(pagePath, payload = {}) {
    const p = normalizePagePath(pagePath)
    const oldText = await this._readPageText(p)
    if (oldText === null) throw makeError('NOT_FOUND', `页面不存在：${p}`)
    const baseRev = payload.baseRev
    if (baseRev && sha256(oldText) !== baseRev) {
      throw makeError('CONFLICT', '页面已被其他操作修改，请刷新后再保存')
    }
    const old = parsePageText(oldText, p)
    if (old.status === 'archived') throw makeError('VALIDATION', '已归档页面不能直接编辑')
    const next = {
      ...old,
      title: payload.title !== undefined ? String(payload.title).trim().slice(0, 180) || old.title : old.title,
      summary: payload.summary !== undefined ? String(payload.summary).replace(/\s+/g, ' ').trim().slice(0, 320) : old.summary,
      body: payload.body !== undefined ? String(payload.body) : old.body,
      aliases: payload.aliases !== undefined ? payload.aliases : old.aliases,
      tags: payload.tags !== undefined ? payload.tags : old.tags,
      updated: today(this.now()),
    }
    const nextText = serializePage(next)
    if (nextText === oldText) return { changed: false, page: { ...old, rev: sha256(oldText), text: oldText } }
    const { changeset } = await this.commitChanges({
      kind: 'edit',
      actor: 'human',
      title: `编辑「${next.title}」`,
      summary: '用户手动编辑页面',
      changes: [{ path: p, text: nextText }],
      expected: { [p]: sha256(oldText) },
      logKind: 'edit',
      logLines: [`页面：${p}`, '操作者：用户'],
    })
    return { changed: true, page: { ...next, rev: sha256(nextText), text: nextText }, changeset: changesetMeta(changeset) }
  }

  async markReviewed(pagePath) {
    const p = normalizePagePath(pagePath)
    const oldText = await this._readPageText(p)
    if (oldText === null) throw makeError('NOT_FOUND', `页面不存在：${p}`)
    const old = parsePageText(oldText, p)
    if (old.status === 'reviewed') return { changed: false, page: { ...old, rev: sha256(oldText), text: oldText } }
    if (old.status === 'archived') throw makeError('VALIDATION', '已归档页面无需审阅')
    const next = { ...old, status: 'reviewed', updated: today(this.now()) }
    const nextText = serializePage(next)
    await this.commitChanges({
      kind: 'review',
      actor: 'human',
      title: `审阅通过「${next.title}」`,
      summary: '用户标记为已审阅',
      changes: [{ path: p, text: nextText }],
      expected: { [p]: sha256(oldText) },
      logKind: 'review',
      logLines: [`页面：${p}`, '状态：draft → reviewed'],
    })
    return { changed: true, page: { ...next, rev: sha256(nextText), text: nextText } }
  }

  async listChangesets(limit = 100) {
    let names = []
    try {
      names = await fs.readdir(this.historyDir)
    } catch {
      return []
    }
    const records = []
    for (const name of names) {
      if (!/^cs-[A-Za-z0-9-]+\.json$/.test(name)) continue
      const record = await readJson(path.join(this.historyDir, name), null)
      if (record && Array.isArray(record.pages)) records.push(changesetMeta(record))
    }
    records.sort((a, b) => String(b.at).localeCompare(String(a.at)))
    return records.slice(0, limit)
  }

  async getChangeset(id) {
    if (!/^cs-[A-Za-z0-9-]+$/.test(String(id || ''))) throw makeError('VALIDATION', '不合法的变更集 id')
    const record = await readJson(path.join(this.historyDir, `${id}.json`), null)
    if (!record) throw makeError('NOT_FOUND', `找不到变更集：${id}`)
    return record
  }

  async getPageHistory(pagePath) {
    const p = normalizePagePath(pagePath)
    let names = []
    try {
      names = await fs.readdir(this.historyDir)
    } catch {
      return []
    }
    const currentText = await this._readPageText(p)
    const currentRev = currentText === null ? null : sha256(currentText)
    const out = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const record = await readJson(path.join(this.historyDir, name), null)
      if (!record || !Array.isArray(record.pages)) continue
      const entry = record.pages.find((item) => item.path === p)
      if (!entry) continue
      const afterRev = entry.afterText === null ? null : sha256(entry.afterText)
      out.push({
        changesetId: record.id,
        at: record.at,
        kind: record.kind,
        actor: record.actor,
        title: record.title,
        summary: record.summary || '',
        afterExists: entry.afterText !== null,
        beforeExists: entry.beforeText !== null,
        afterRev,
        isCurrent: afterRev === currentRev,
        sourceId: record.sourceId || null,
        sourceVersion: record.sourceVersion || null,
      })
    }
    out.sort((a, b) => String(b.at).localeCompare(String(a.at)))
    return out
  }

  async restorePageVersion(pagePath, changesetId, { baseRev } = {}) {
    const p = normalizePagePath(pagePath)
    const record = await this.getChangeset(changesetId)
    const entry = record.pages.find((item) => item.path === p)
    if (!entry) throw makeError('NOT_FOUND', '该变更集没有涉及这个页面')
    if (entry.afterText === null) throw makeError('VALIDATION', '这个版本已不存在，无法恢复')
    const current = await this._readPageText(p)
    if (current === entry.afterText) {
      return { changed: false, page: await this.getPage(p) }
    }
    if (baseRev && current !== null && sha256(current) !== baseRev) {
      throw makeError('CONFLICT', '页面已被其他操作修改，请刷新后再恢复版本')
    }
    const previous = current === null ? null : parsePageText(current, p)
    const target = parsePageText(entry.afterText, p)
    const { changeset } = await this.commitChanges({
      kind: 'restore',
      actor: 'human',
      title: `恢复「${target.title}」到历史版本`,
      summary: `恢复到变更集 ${changesetId} 之后的版本`,
      changes: [{ path: p, text: entry.afterText }],
      expected: baseRev ? { [p]: baseRev } : current === null ? { [p]: null } : {},
      meta: { restoredFrom: changesetId, previousStatus: previous?.status || null },
      logKind: 'restore',
      logLines: [`页面：${p}`, `来源变更集：${changesetId}`],
    })
    return { changed: true, page: { ...target, rev: sha256(entry.afterText), text: entry.afterText }, changeset: changesetMeta(changeset) }
  }

  async revertChangeset(changesetId) {
    const record = await this.getChangeset(changesetId)
    const conflicts = []
    const changes = []
    const expected = {}
    for (const entry of record.pages) {
      const current = await this._readPageText(entry.path)
      const currentRev = current === null ? null : sha256(current)
      const wantedCurrentRev = entry.afterText === null ? null : sha256(entry.afterText)
      if (currentRev !== wantedCurrentRev) {
        conflicts.push(entry.path)
        continue
      }
      if (current === entry.beforeText) continue
      changes.push({ path: entry.path, text: entry.beforeText })
      expected[entry.path] = wantedCurrentRev
    }
    if (conflicts.length) {
      throw makeError('CONFLICT', `以下页面在该变更集之后又有改动，无法整批撤销：${conflicts.join('、')}`)
    }
    if (!changes.length) return { changed: false, changeset: null }
    const { changeset } = await this.commitChanges({
      kind: 'revert',
      actor: 'human',
      title: `撤销变更集 ${changesetId}`,
      summary: `撤销：${record.title || changesetId}`,
      changes,
      expected,
      meta: { reverts: changesetId },
      logKind: 'revert',
      logLines: [`撤销变更集：${changesetId}`, `涉及页面：${changes.map((c) => c.path).join('、')}`],
    })
    return { changed: true, changeset: changesetMeta(changeset) }
  }

  // -------------------------------------------------------------------------
  // Search and lint
  // -------------------------------------------------------------------------

  async search(query, options = {}) {
    const pages = await this.listPages()
    return searchPages(pages, query, options).map((hit) => ({
      path: hit.page.path,
      title: hit.page.title,
      type: hit.page.type,
      status: hit.page.status,
      summary: hit.page.summary,
      snippet: hit.snippet,
      score: hit.score,
      updated: hit.page.updated,
      rev: hit.page.rev,
    }))
  }

  async lint() {
    const pages = await this.listPages()
    const graph = buildGraph(pages)
    const nowDate = this.now()
    const issues = []
    const add = (issue) => issues.push(issue)
    const manifests = this.manifests

    for (const page of pages) {
      const outgoing = graph.outgoing.get(page.path) || []
      const seenBroken = new Set()
      for (const link of outgoing) {
        if (link.path || seenBroken.has(link.target)) continue
        seenBroken.add(link.target)
        add({
          key: `broken-link|${page.path}|${link.target.toLowerCase()}`,
          type: 'broken-link',
          severity: 'warn',
          path: page.path,
          message: `内链 [[${link.target}]] 指向不存在的页面`,
          detail: link.target,
        })
      }
      if (['concept', 'entity', 'synthesis'].includes(page.type)) {
        if (!(graph.backlinks.get(page.path) || []).length) {
          add({
            key: `orphan|${page.path}`,
            type: 'orphan',
            severity: 'info',
            path: page.path,
            message: '孤儿页：没有其他页面链接到它',
          })
        }
      }
      if (!page.summary) {
        add({
          key: `missing-summary|${page.path}`,
          type: 'missing-summary',
          severity: 'warn',
          path: page.path,
          message: '页面缺少一句话摘要（summary）',
        })
      }
      if (['concept', 'entity', 'synthesis'].includes(page.type) && !page.sources.length) {
        add({
          key: `missing-sources|${page.path}`,
          type: 'missing-sources',
          severity: 'info',
          path: page.path,
          message: '页面没有标注任何来源（sources）',
        })
      }
      for (const sourceId of page.sources) {
        if (!manifests.has(sourceId)) {
          add({
            key: `source-ref-missing|${page.path}|${sourceId}`,
            type: 'source-ref-missing',
            severity: 'warn',
            path: page.path,
            message: `页面引用的来源不存在：${sourceId}`,
            detail: sourceId,
          })
        }
      }
      if (page.type === 'source') {
        const sourceId = page.path.split('/').pop()
        const manifest = manifests.get(sourceId)
        const latest = manifest?.versions?.[manifest.versions.length - 1]
        if (manifest && latest && page.sourceVersion !== latest.id) {
          add({
            key: `source-stale|${page.path}|${latest.id}`,
            type: 'source-stale',
            severity: 'warn',
            path: page.path,
            message: `资料已有新版本 ${latest.id}，当前摘要依据 ${page.sourceVersion || '未标注版本'}，待重新编译`,
            detail: latest.id,
          })
        }
      }
      if (page.body.length > 20000) {
        add({
          key: `too-long|${page.path}`,
          type: 'too-long',
          severity: 'info',
          path: page.path,
          message: `页面正文较长（${page.body.length} 字符），可以考虑拆分`,
        })
      }
      const updatedMs = /^\d{4}-\d{2}-\d{2}/.test(page.updated) ? Date.parse(page.updated.slice(0, 10) + 'T00:00:00') : NaN
      if (page.status === 'draft' && Number.isFinite(updatedMs) && nowDate.getTime() - updatedMs > 7 * 86400000) {
        add({
          key: `draft-aging|${page.path}`,
          type: 'draft-aging',
          severity: 'info',
          path: page.path,
          message: '草稿超过 7 天仍未审阅',
        })
      }
    }

    // Duplicate canonical names and aliases.
    const titleGroups = new Map()
    for (const page of pages) {
      const key = page.title.trim().toLowerCase()
      if (!key) continue
      if (!titleGroups.has(key)) titleGroups.set(key, [])
      titleGroups.get(key).push(page)
    }
    for (const group of titleGroups.values()) {
      if (group.length < 2) continue
      add({
        key: `duplicate-title|${group[0].title.toLowerCase()}`,
        type: 'duplicate-title',
        severity: 'warn',
        path: group[0].path,
        message: `标题重复：「${group[0].title}」出现在 ${group.map((p) => p.path).join('、')}`,
        relatedPaths: group.map((p) => p.path),
      })
    }
    const aliasGroups = new Map()
    for (const page of pages) {
      for (const raw of page.aliases || []) {
        const key = raw.trim().toLowerCase()
        if (!key) continue
        if (!aliasGroups.has(key)) aliasGroups.set(key, [])
        aliasGroups.get(key).push(page)
      }
    }
    for (const [alias, group] of aliasGroups) {
      const unique = [...new Map(group.map((p) => [p.path, p])).values()]
      if (unique.length < 2) continue
      add({
        key: `duplicate-alias|${alias}`,
        type: 'duplicate-alias',
        severity: 'info',
        path: unique[0].path,
        message: `别名「${alias}」被多个页面共用：${unique.map((p) => p.path).join('、')}`,
        relatedPaths: unique.map((p) => p.path),
      })
    }

    // A source compiled without a page should not be silent.
    for (const [id, manifest] of manifests) {
      const st = this.state.sources[id]
      const pagePath = `sources/${id}`
      const hasPage = pages.some((p) => p.path === pagePath)
      if (st && st.status === 'compiled' && !hasPage) {
        add({
          key: `source-page-missing|${id}`,
          type: 'source-page-missing',
          severity: 'warn',
          path: null,
          message: `来源《${manifest.title}》显示已编译，但缺少来源摘要页`,
          detail: id,
        })
      }
    }

    const ignored = this.state.ignoredLint || {}
    const visible = issues.filter((issue) => !ignored[issue.key])
    const severityOrder = { warn: 0, info: 1 }
    visible.sort(
      (a, b) =>
        (severityOrder[a.severity] ?? 1) - (severityOrder[b.severity] ?? 1) ||
        String(a.type).localeCompare(String(b.type)) ||
        String(a.path || '').localeCompare(String(b.path || '')),
    )
    return {
      issues: visible,
      ignoredCount: issues.length - visible.length,
      totalCount: issues.length,
      generatedAt: this.ts(),
    }
  }

  async ignoreLint(key) {
    if (!key) throw makeError('VALIDATION', '缺少要忽略的体检项 key')
    this.state.ignoredLint[String(key)] = this.ts()
    await this.saveState()
    return { ignored: true }
  }

  // -------------------------------------------------------------------------
  // Compile preparation and application
  // -------------------------------------------------------------------------

  /** Gather bounded context for compiling a source. */
  async prepareCompile(sourceId) {
    const manifest = this.manifests.get(sourceId)
    if (!manifest) throw makeError('NOT_FOUND', `找不到来源：${sourceId}`)
    const latest = manifest.versions[manifest.versions.length - 1]
    if (!latest) throw makeError('VALIDATION', '来源没有可编译的版本')
    const sourceText = (await readTextOrNull(path.join(this.dir, ...latest.extractedRel.split('/')))) || ''
    const pages = await this.listPages()
    const sourcePagePath = `sources/${sourceId}`
    const existingSource = pages.find((p) => p.path === sourcePagePath) || null
    const related = searchPages(
      pages,
      `${manifest.title} ${stripMarkdown(sourceText.slice(0, 4000), 2000)}`,
      { limit: 10 },
    )
      .filter((hit) => hit.page.type !== 'source' && hit.page.status !== 'archived' && hit.page.path !== sourcePagePath)
      .filter((hit) => hit.score > 0)
      .slice(0, 4)
      .map((hit) => hit.page)
    const candidates = []
    if (existingSource) candidates.push(existingSource)
    candidates.push(...related)
    const base = new Map()
    for (const page of candidates) base.set(page.path, { rev: page.rev, text: page.text })
    return {
      source: { id: manifest.id, title: manifest.title },
      versionId: latest.id,
      sourceText,
      candidates: candidates.map((p) => ({
        path: p.path,
        title: p.title,
        type: p.type,
        status: p.status,
        summary: p.summary,
        body: p.body,
      })),
      candidatePaths: candidates.map((p) => p.path),
      baseRev: Object.fromEntries(candidates.map((p) => [p.path, p.rev])),
    }
  }

  /**
   * Merge a parsed compile plan into pages and commit it as one changeset.
   * `context` must be the result of prepareCompile().
   */
  async applyCompilation(context, plan, meta = {}) {
    const sourceId = context.source.id
    const manifest = this.manifests.get(sourceId)
    if (!manifest) throw makeError('NOT_FOUND', `找不到来源：${sourceId}`)
    const latest = manifest.versions[manifest.versions.length - 1]
    if (!latest || latest.id !== context.versionId) {
      throw makeError('CONFLICT', '来源在编译期间出现了新版本，已放弃本次编译结果，请重试')
    }
    const warnings = []
    const sourcePath = `sources/${sourceId}`
    const allPages = await this.listPages()
    const pageByPath = new Map(allPages.map((p) => [p.path, p]))
    const taken = new Set(allPages.map((p) => p.path))
    const allowedExisting = new Set(context.candidatePaths)
    const targets = new Map()
    let extraPages = 0
    const rawPages = Array.isArray(plan?.pages) ? plan.pages : []
    for (const item of rawPages.slice(0, 20)) {
      const rawTitle = String(item.title ?? '').trim()
      let requestedPath = normalizePagePath(item.path || '')
      let type = PAGE_TYPES.includes(item.type) ? item.type : typeForPath(requestedPath)
      const isSourcePath = requestedPath === sourcePath
      const existing = requestedPath ? pageByPath.get(requestedPath) : null
      if (requestedPath === sourcePath) type = 'source'
      if (type === 'source' && !isSourcePath) {
        warnings.push(`跳过额外的 source 页：${requestedPath || rawTitle || '（无路径）'}`)
        continue
      }
      if (requestedPath && existing) {
        if (!isSourcePath && !allowedExisting.has(requestedPath)) {
          warnings.push(`模型试图修改未提供的页面，已跳过：${requestedPath}`)
          continue
        }
        if (existing.status === 'archived') {
          warnings.push(`跳过已归档页面：${requestedPath}`)
          continue
        }
        type = existing.type
      } else if (requestedPath && !isSafePagePath(requestedPath)) {
        requestedPath = ''
      } else if (requestedPath && type && typeForPath(requestedPath) !== type) {
        requestedPath = ''
      }
      if (!PAGE_TYPES.includes(type)) {
        warnings.push(`跳过未知类型的页面：${item.title || item.path || '（未命名）'}`)
        continue
      }
      if (isSourcePath) {
        requestedPath = sourcePath
      } else if (!requestedPath) {
        requestedPath = makePagePath(type, rawTitle || 'page', taken)
      } else if (!existing && taken.has(requestedPath)) {
        requestedPath = makePagePath(type, rawTitle || requestedPath.split('/').pop(), taken)
      }
      const base = existing || makePage({ path: requestedPath, type, title: rawTitle || '未命名页面' })
      const body = typeof item.body === 'string' ? item.body.trim() : ''
      if (!body) {
        warnings.push(`跳过正文为空的页面：${requestedPath}`)
        continue
      }
      if (type !== 'source') {
        if (extraPages >= 3) {
          warnings.push(`超出每份来源最多更新 3 个知识页的限制，已跳过：${requestedPath}`)
          continue
        }
        extraPages += 1
      }
      const title = isSourcePath
        ? manifest.title
        : rawTitle ? rawTitle.slice(0, 180) : base.title
      const summary =
        typeof item.summary === 'string' && item.summary.trim()
          ? item.summary.replace(/\s+/g, ' ').trim().slice(0, 320)
          : base.summary
      const aliases = Array.isArray(item.aliases) ? item.aliases : base.aliases
      const tags = Array.isArray(item.tags) ? item.tags : base.tags
      let next = {
        ...base,
        path: requestedPath,
        title,
        type,
        status: 'draft',
        summary,
        aliases: Array.isArray(aliases) ? aliases.map(String).map((v) => v.trim()).filter(Boolean).slice(0, 30) : [],
        tags: Array.isArray(tags) ? tags.map(String).map((v) => v.trim()).filter(Boolean).slice(0, 30) : [],
        sources: isSourcePath ? [sourceId] : [...new Set([...(base.sources || []), sourceId])],
        sourceVersion: isSourcePath ? context.versionId : '',
        updated: today(this.now()),
        body: body + '\n',
        extra: { ...(base.extra || {}) },
      }
      targets.set(requestedPath, { page: next, existing: Boolean(existing) })
      taken.add(requestedPath)
    }

    if (!targets.has(sourcePath)) {
      // The model failed to produce the mandatory source page. Keep a usable
      // placeholder instead of dropping the source, and flag it for the user.
      warnings.push('模型没有返回有效的来源摘要页，已生成节选占位页，建议重新编译')
      const base = pageByPath.get(sourcePath)
      const fallback = fallbackSourcePage(context.source, context.sourceText, context.versionId)
      const next = {
        ...(base || makePage({ path: sourcePath, type: 'source', title: context.source.title, summary: fallback.summary })),
        path: sourcePath,
        title: context.source.title,
        type: 'source',
        status: 'draft',
        summary: base?.summary || fallback.summary,
        sources: [sourceId],
        sourceVersion: context.versionId,
        updated: today(this.now()),
        body: fallback.body,
      }
      targets.set(sourcePath, { page: next, existing: Boolean(base) })
      taken.add(sourcePath)
    }

    const changes = []
    const expected = {}
    for (const [p, entry] of targets) {
      const before = await this._readPageText(p)
      const text = serializePage(entry.page)
      if (entry.existing) {
        if (!base_has(context.baseRev, p)) {
          warnings.push(`跳过未在上下文中列出的已有页面：${p}`)
          continue
        }
        if (before === null) throw makeError('CONFLICT', `页面在编译期间被移除：${p}`)
        expected[p] = context.baseRev[p]
      } else {
        if (before !== null) throw makeError('CONFLICT', `页面在编译期间被创建：${p}，本次改动已放弃，请重试`)
        expected[p] = null
      }
      if (before === text) continue
      changes.push({ path: p, text })
    }

    if (!changes.length) {
      return { changeset: null, unchanged: true, warnings, pagePaths: [] }
    }
    const pagePaths = changes.map((c) => c.path)
    const { changeset } = await this.commitChanges({
      kind: 'compile',
      actor: 'agent',
      title: `编译《${manifest.title}》`,
      summary: (plan.summary || `编译来源《${manifest.title}》`).slice(0, 1000),
      changes,
      expected,
      meta: {
        sourceId,
        sourceVersion: context.versionId,
        provider: meta.provider || '',
        model: meta.model || '',
        usage: meta.usage || null,
        warnings,
      },
      logKind: 'compile',
      logTitle: `编译《${manifest.title}》`,
      logLines: [
        `来源：${sourceId}（${context.versionId}）`,
        `变更页面：${pagePaths.join('、')}`,
        ...(warnings.length ? [`注意：${warnings.length} 条`] : []),
      ],
    })
    return { changeset, unchanged: false, warnings, pagePaths }
  }
}

function base_has(baseRev, key) {
  return Object.prototype.hasOwnProperty.call(baseRev || {}, key)
}

/** Compact changeset summary returned to lists/UI (never includes snapshots). */
export function changesetMeta(record) {
  if (!record) return null
  return {
    id: record.id,
    at: record.at,
    kind: record.kind,
    actor: record.actor,
    title: record.title,
    summary: record.summary || '',
    pageCount: Array.isArray(record.pages) ? record.pages.length : 0,
    paths: Array.isArray(record.pages) ? record.pages.map((p) => p.path) : [],
    sourceId: record.sourceId || null,
    sourceVersion: record.sourceVersion || null,
    provider: record.provider || '',
    model: record.model || '',
    usage: record.usage || null,
    warnings: Array.isArray(record.warnings) ? record.warnings : [],
    reverts: record.reverts || null,
    restoredFrom: record.restoredFrom || null,
  }
}

/** Read a raw source manifest without constructing a library (used by tests/tools). */
export async function readManifest(dir, sourceId) {
  return readJson(path.join(dir, 'raw', sourceId, 'manifest.json'), null)
}

/** Utility exported for tests and the manager. */
export function hashText(text) {
  return sha256(text)
}

export { pathExists, readTextOrNull, readJson, atomicWrite, makeError }
