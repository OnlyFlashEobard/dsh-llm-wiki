/**
 * dsh-llm-wiki — Host half.
 *
 * Wires the local wiki manager to DSH:
 *   - same-origin /api/llm-wiki/* routes for the browser page;
 *   - six agent tools (search / read / write / add_source / compile / lint);
 *   - the on-demand `llm-wiki` skill and a tiny active-library pointer;
 *   - activity tracking so batch-idle compilation yields to live conversations.
 *
 * Only Node builtins are used. The browser half is client.js.
 * Build: v0.1.0.
 */
import { promises as fs } from 'node:fs'
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import path from 'node:path'
import { WikiManager } from './lib/manager.js'
import { createModelGateway } from './lib/model-gateway.js'
import { SKILL_TEXT, POINTER_TEXT } from './lib/content.js'

export const name = 'llm-wiki'
/** The page needs the web carrier. Services used via ctx.get() are optional. */
export const inject = ['webServer']

const API_PREFIX = '/api/llm-wiki'
const MAX_BODY_BYTES = 6 * 1024 * 1024
const MAX_SOURCE_CHARS = 1500000
const MAX_TOOL_SOURCE_BYTES = 2 * 1024 * 1024
const SOURCE_EXTENSIONS = new Set(['.md', '.markdown', '.txt'])

function isLoopbackRequest(req) {
  const address = req && req.socket && req.socket.remoteAddress ? req.socket.remoteAddress : ''
  if (address !== '127.0.0.1' && address !== '::1' && address !== '::ffff:127.0.0.1') return false
  const host = (req && req.headers && req.headers.host) || ''
  const hostname = host.split(':')[0].toLowerCase()
  return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]'
}

function sendJson(res, code, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(body)
}

async function readJsonBody(req, maxBytes = MAX_BODY_BYTES) {
  const chunks = []
  let total = 0
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    chunks.push(buffer)
    total += buffer.length
    if (total > maxBytes) return { __tooLarge: true }
  }
  const text = Buffer.concat(chunks).toString('utf8')
  if (text === '') return {}
  try {
    const value = JSON.parse(text)
    return value && typeof value === 'object' ? value : {}
  } catch {
    return null
  }
}

function statusForError(error) {
  switch (error?.code) {
    case 'VALIDATION':
    case 'NO_LIBRARY':
      return 400
    case 'NOT_FOUND':
      return 404
    case 'CONFLICT':
      return 409
    default:
      return 500
  }
}

function shortText(value, max = 400) {
  const s = String(value ?? '')
  return s.length > max ? s.slice(0, max - 1) + '…' : s
}

function retrievalBlockMessage(manager, exec) {
  const sessionId = String(exec?.agent?.session?.id || exec?.agent?.id || '')
  if (sessionId && !manager.isRetrievalEnabled(sessionId)) {
    return '本会话的知识库检索已在输入框旁的「知识库」开关中关闭。请不要检索知识库；如果用户想让你查知识库，请先请用户在输入框旁打开「知识库」开关。'
  }
  return ''
}

function openFolderNative(dir) {
  const command = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open'
  try {
    const child = spawn(command, [dir], { detached: true, stdio: 'ignore' })
    child.on('error', () => {})
    child.unref()
    return true
  } catch {
    return false
  }
}

// ---------------------------------------------------------------------------
// Agent tool definitions. Plain JSON schemas mirror agent-team-room's working
// raw registration path; no runtime import from DSH packages is required.
// ---------------------------------------------------------------------------

const TOOL_OUTPUT = {
  schema: {
    type: 'object',
    properties: { message: { type: 'string' } },
    required: ['message'],
    additionalProperties: true,
  },
  render(_args, value) {
    const text = value && typeof value.message === 'string' ? value.message : ''
    return [{ type: 'text', text: text || 'llm-wiki: done' }]
  },
}

function toolDefs(manager, ready) {
  const listResult = async (libraryId) => {
    await ready
    return manager.overview(libraryId)
  }

  return [
    {
      name: 'wiki_search',
      description:
        'Search the active local knowledge base by keyword. Returns compact page hits (path, title, type, status, summary snippet, rev). Use wiki_read on the best paths before answering; cite pages as [[path|title]].',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Keywords or a short question. Chinese and English both work.' },
          type: { type: 'string', enum: ['source', 'entity', 'concept', 'synthesis', 'map'], description: 'Optional page-type filter.' },
          limit: { type: 'number', description: 'Maximum hits, 1–15 (default 8).' },
          libraryId: { type: 'string', description: 'Optional library id; defaults to the active knowledge base.' },
        },
        additionalProperties: false,
      },
      output: TOOL_OUTPUT,
      async execute(args = {}, exec) {
        await ready
        const blocked = retrievalBlockMessage(manager, exec)
        if (blocked) return { message: blocked, results: [], retrievalDisabled: true }
        const limit = Math.min(15, Math.max(1, Math.round(Number(args.limit) || 8)))
        const hits = await manager.search(args.libraryId, args.query || '', { type: args.type, limit })
        if (!hits.length) {
          return { message: `知识库中没有匹配「${shortText(args.query, 80)}」的页面。可以换关键词再搜，或说明知识库未收录相关内容。`, results: [] }
        }
        const lines = hits.map((h, i) => `${i + 1}. [${h.type}${h.status === 'draft' ? ' · 草稿' : ''}] ${h.title} — [[${h.path}]]\n   ${shortText(h.snippet, 240)}`)
        return {
          message: `找到 ${hits.length} 个页面（引用时请保留 [[路径]]）：\n${lines.join('\n')}`,
          results: hits,
        }
      },
    },
    {
      name: 'wiki_read',
      description:
        'Read one knowledge-base page: its full body, metadata, sources, links/backlinks, rev and version history. Use the returned rev as baseRev for wiki_write when updating it.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Page path without .md, e.g. "concepts/rag"; returned by wiki_search.' },
          libraryId: { type: 'string', description: 'Optional library id; defaults to the active knowledge base.' },
        },
        required: ['path'],
        additionalProperties: false,
      },
      output: TOOL_OUTPUT,
      async execute(args = {}, exec) {
        await ready
        const blocked = retrievalBlockMessage(manager, exec)
        if (blocked) return { message: blocked, retrievalDisabled: true }
        if (!args.path) return { message: '缺少 path。先用 wiki_search 找页面。' }
        try {
          const details = await manager.readPage(args.libraryId, args.path)
          const p = details.page
          const backlinks = (details.backlinks || []).map((b) => `[[${b.path}|${b.title}]]`).join('、') || '（无）'
          const message = [
            `# ${p.title}`,
            `path: ${p.path} | type: ${p.type} | status: ${p.status} | updated: ${p.updated || '未记录'} | rev: ${p.rev}`,
            `summary: ${p.summary || '（无）'}`,
            `sources: ${p.sources.join(', ') || '（无）'}`,
            `aliases: ${p.aliases.join(', ') || '（无）'} | tags: ${p.tags.join(', ') || '（无）'}`,
            `backlinks: ${backlinks}`,
            '',
            p.body,
          ].join('\n')
          const pageOut = {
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
            body: p.body,
            rev: p.rev,
          }
          return { message, page: pageOut, backlinks: details.backlinks || [] }
        } catch (error) {
          return { message: `读取失败：${shortText(error?.message || error, 400)}` }
        }
      },
    },
    {
      name: 'wiki_write',
      description:
        'Create or update one knowledge-base page. New pages default to type concept; updates require the current baseRev from wiki_read. Writes are versioned as a changeset; raw/ can never be written here. Use for filing a synthesis answer or fixing a page; do not use it to replace ingestion.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Existing page path to update (then baseRev is required), or an optional new path like "syntheses/my-note".' },
          title: { type: 'string', description: 'Page title.' },
          type: { type: 'string', enum: ['entity', 'concept', 'synthesis', 'map'], description: 'Type for a new page; existing pages keep their folder type.' },
          summary: { type: 'string', description: 'One-line summary.' },
          body: { type: 'string', description: 'Full Markdown body (no YAML frontmatter). Required.' },
          aliases: { type: 'array', items: { type: 'string' } },
          tags: { type: 'array', items: { type: 'string' } },
          sources: { type: 'array', items: { type: 'string' }, description: 'Source ids supporting this page (merged with existing on update).' },
          baseRev: { type: 'string', description: 'rev from wiki_read; required when updating an existing page.' },
          changeSummary: { type: 'string', description: 'Optional short reason shown in history.' },
          libraryId: { type: 'string', description: 'Optional library id; defaults to the active knowledge base.' },
        },
        required: ['body'],
        additionalProperties: false,
      },
      output: TOOL_OUTPUT,
      async execute(args = {}) {
        await ready
        try {
          const result = await manager.writePage(args.libraryId, args)
          if (result.unchanged) return { message: `页面没有变化：${result.page.path}（rev ${result.page.rev}）`, result }
          return {
            message: `已写入页面 [[${result.page.path}|${result.page.title}]]，状态 ${result.page.status}，新 rev：${result.page.rev}。变更集：${result.changesetId || '—'}。`,
            result,
          }
        } catch (error) {
          return { message: `写入失败：${shortText(error?.message || error, 500)}` }
        }
      },
    },
    {
      name: 'wiki_add_source',
      description:
        'Add a local material as a raw source of the active knowledge base (from a local Markdown/TXT path or pasted text), or add a new version to an existing source with versionOf. Raw material is never rewritten. Immediate libraries auto-compile after upload; batch-idle libraries only become pending until the user approves a batch.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Local path to a .md/.markdown/.txt file. Provide this or text.' },
          text: { type: 'string', description: 'Pasted text content. Provide this or path.' },
          title: { type: 'string', description: 'Optional readable title (otherwise inferred from filename/first line).' },
          versionOf: { type: 'string', description: 'Existing source id to add this content as a new version of that source.' },
          libraryId: { type: 'string', description: 'Optional library id; defaults to the active knowledge base.' },
        },
        additionalProperties: false,
      },
      output: TOOL_OUTPUT,
      async execute(args = {}) {
        await ready
        try {
          let text = ''
          let fileName = ''
          if (args.path) {
            const abs = path.resolve(String(args.path))
            const stat = await fs.stat(abs).catch(() => null)
            if (!stat || !stat.isFile()) return { message: `找不到文件：${shortText(args.path, 300)}` }
            if (!SOURCE_EXTENSIONS.has(path.extname(abs).toLowerCase())) {
              return { message: 'v0.1 只支持 Markdown（.md/.markdown）和纯文本（.txt）文件；PDF 等格式计划在后续版本支持。' }
            }
            if (stat.size > MAX_TOOL_SOURCE_BYTES) return { message: '文件超过 2 MB 的收资料上限，请拆分或裁剪后再试。' }
            text = await fs.readFile(abs, 'utf8')
            fileName = path.basename(abs)
          } else if (typeof args.text === 'string') {
            text = args.text
          } else {
            return { message: '请提供本地文件路径 path 或粘贴文本 text。' }
          }
          if (text.length > MAX_SOURCE_CHARS) return { message: '资料超过约 150 万字符的收资料上限，请拆分后再试。' }
          const result = await manager.addSource(args.libraryId, { title: args.title, text, fileName, versionOf: args.versionOf })
          if (result.duplicate) {
            return {
              message: `这份资料已经在知识库中：来源 ${result.sourceId}（${result.versionId}），未重复收录。`,
              duplicate: true,
              sourceId: result.sourceId,
            }
          }
          const s = result.source
          let tail = ''
          if (result.queued) tail = '即时处理模式：已自动入队，后台正在编译。'
          else if (s.status === 'pending') tail = '批量闲时模式：已进入「待编译」。请在「知识库 → 收件箱」勾选后点「批量编译」（或明确让我现在编译），之后 DSH 闲时自动处理。'
          else if (s.status === 'queued') tail = '已排队，等待处理。'
          return {
            message: `已收录「${s.title}」：来源 ${s.id}，版本 ${s.latestVersion}（${result.isNewVersion ? '新版本' : '新来源'}）。${tail}`,
            sourceId: s.id,
            source: s,
            queued: Boolean(result.queued),
          }
        } catch (error) {
          return { message: `收录失败：${shortText(error?.message || error, 500)}` }
        }
      },
    },
    {
      name: 'wiki_compile',
      description:
        'Control compilation of raw sources in the active knowledge base. action approve moves pending sources to the queue (ids or all; only when the user clearly asked to compile in batch-idle mode), start forces the queue to run now, pause/resume controls the queue, status reports pending/queued/compiling results. Compilation runs in the background; poll status instead of assuming it finished.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['approve', 'start', 'pause', 'resume', 'status'], description: 'Queue control action.' },
          ids: { type: 'array', items: { type: 'string' }, description: 'Source ids to approve; omit with all=true to approve every pending source.' },
          all: { type: 'boolean', description: 'Approve all pending sources, or (with action status) no effect.' },
          libraryId: { type: 'string', description: 'Optional library id; defaults to the active knowledge base.' },
        },
        required: ['action'],
        additionalProperties: false,
      },
      output: TOOL_OUTPUT,
      async execute(args = {}) {
        await ready
        try {
          const libId = args.libraryId
          if (args.action === 'approve') {
            const all = args.all !== undefined ? Boolean(args.all) : !Array.isArray(args.ids) || args.ids.length === 0
            const res = await manager.approveSources(libId, { ids: args.ids, all })
            const lib = manager.requireLibrary(libId)
            const mode = lib.config.processingMode
            let note = ''
            if (res.count > 0) {
              note = mode === 'immediate'
                ? `已入队 ${res.count} 篇，开始编译。`
                : `已批准 ${res.count} 篇，进入闲时队列；DSH 空闲时会自动编译（也可在知识库页面点「现在开始」）。`
            } else note = '没有可批准的「待编译」条目。'
            return { message: note, ...res }
          }
          if (args.action === 'start') {
            await manager.startQueueNow(libId)
            return { message: '已开始处理队列（按批准顺序逐篇编译；运行中可暂停）。' }
          }
          if (args.action === 'pause') {
            await manager.pauseQueue(libId)
            return { message: '已请求暂停：当前正在编译的那一份会跑完并提交，之后不再开始下一份。' }
          }
          if (args.action === 'resume') {
            await manager.resumeQueue(libId)
            return { message: '已恢复队列；若是批量闲时任务，会在 DSH 闲时继续。' }
          }
          const overview = await listResult(libId)
          const q = overview.queue
          const c = overview.counts
          const lines = [
            `知识库：${overview.library.name}（处理时机：${overview.library.config.processingMode === 'immediate' ? '即时处理' : '批量闲时'}）`,
            `待编译 ${c.pending} · 已排队 ${c.queued} · 编译中 ${c.compiling} · 失败 ${c.errors}`,
            q.running ? `正在编译：《${q.running.title}》` : '当前没有正在编译的来源',
            overview.lastBatch ? `最近批次：成功 ${overview.lastBatch.succeeded}，失败 ${overview.lastBatch.failed}，影响 ${overview.lastBatch.pages} 页` : '还没有闲时批次记录',
          ]
          const draftCount = c.drafts
          if (draftCount) lines.push(`有 ${draftCount} 张草稿页等待用户审阅。`)
          if (c.errors) lines.push('失败的条目在「知识库 → 收件箱」中可重试。')
          return {
            message: lines.join('\n'),
            queue: q,
            counts: c,
            lastBatch: overview.lastBatch,
          }
        } catch (error) {
          return { message: `队列操作失败：${shortText(error?.message || error, 500)}` }
        }
      },
    },
    {
      name: 'wiki_lint',
      description:
        'Run the mechanical health check of the active knowledge base and return a concise list of issues: broken wiki links, orphan pages, missing summaries/sources, duplicate titles/aliases, stale source pages and aging drafts. Fixing pages is done with wiki_write.',
      parameters: {
        type: 'object',
        properties: {
          libraryId: { type: 'string', description: 'Optional library id; defaults to the active knowledge base.' },
        },
        additionalProperties: false,
      },
      output: TOOL_OUTPUT,
      async execute(args = {}) {
        await ready
        try {
          const result = await manager.lint(args.libraryId)
          if (!result.issues.length) {
            return { message: `体检通过：没有发现待整理项${result.ignoredCount ? `（另有 ${result.ignoredCount} 项已忽略）` : ''}。`, issues: [] }
          }
          const lines = result.issues.slice(0, 20).map((issue, i) => `${i + 1}. [${issue.severity}] ${issue.message}${issue.path ? ` → [[${issue.path}]]` : ''}`)
          const more = result.issues.length > 20 ? `\n……还有 ${result.issues.length - 20} 项，可在知识库「体检」页查看全部。` : ''
          return {
            message: `发现 ${result.issues.length} 项待整理${result.ignoredCount ? `（另有 ${result.ignoredCount} 项已忽略）` : ''}：\n${lines.join('\n')}${more}`,
            issues: result.issues,
          }
        } catch (error) {
          return { message: `体检失败：${shortText(error?.message || error, 500)}` }
        }
      },
    },
  ]
}

// ---------------------------------------------------------------------------
// Plugin entry
// ---------------------------------------------------------------------------

export function apply(ctx) {
  const home = homedir()
  const dshHome = process.env.DSH_HOME || path.join(home, '.dsh')
  const stateFile = path.join(dshHome, 'llm-wiki.json')
  const defaultRoot = path.join(home, 'DSH-Wiki')
  const logger = (message, error) => {
    try {
      console.error(message, error && error.stack ? error.stack : error || '')
    } catch {
      /* ignore */
    }
  }
  const gateway = createModelGateway({
    getLlm: () => ctx.get('llm'),
    getAgentDefaultModel: () => ctx.get('agentDefaultModel'),
  })
  const manager = new WikiManager({ stateFile, defaultRoot, gateway, logger })
  const ready = manager.init().catch((error) => {
    logger('[llm-wiki] init failed', error)
    throw error
  })
  ctx.effect(
    () => () => {
      manager.dispose()
    },
    'llm-wiki: manager dispose',
  )

  // Track DSH activity so batch-idle work only starts when no session is busy.
  try {
    ctx.on('agent/status', (payload) => {
      try {
        const id = payload?.agent?.id
        if (id) manager.setAgentRunning(String(id), payload.status === 'running')
      } catch {
        /* observation must never break the agent */
      }
    })
    ctx.on('session/event', () => {
      try {
        manager.noteActivity()
      } catch {
        /* ignore */
      }
    })
    ctx.on('agent/disposed', (payload) => {
      try {
        const id = payload?.agent?.id
        if (id) manager.setAgentRunning(String(id), false)
      } catch {
        /* ignore */
      }
    })
    const agents = ctx.get('agents')
    if (agents && typeof agents.list === 'function') {
      for (const agent of agents.list() || []) {
        if (agent?.status === 'running' && agent.id) manager.setAgentRunning(String(agent.id), true)
      }
    }
  } catch {
    /* optional activity observation */
  }

  const handler = async (req, res) => {
    if (!isLoopbackRequest(req)) {
      sendJson(res, 403, { ok: false, error: '仅允许本机访问' })
      return
    }
    const url = new URL(req.url || '/', 'http://localhost')
    const route = url.pathname.slice(API_PREFIX.length) || '/'
    const method = (req.method || 'GET').toUpperCase()
    try {
      await ready
      const q = url.searchParams
      const body = method === 'POST' ? await readJsonBody(req) : {}
      if (body && body.__tooLarge) {
        sendJson(res, 413, { ok: false, error: '请求体过大（上限 6 MB）' })
        return
      }
      if (body === null) {
        sendJson(res, 400, { ok: false, error: '请求体不是合法 JSON' })
        return
      }
      const libId = body.libraryId || q.get('libraryId') || undefined

      if (method === 'GET' && (route === '/' || route === '/registry')) {
        sendJson(res, 200, {
          ok: true,
          libraries: manager.registry(),
          activeLibraryId: manager.state.activeLibraryId,
          settings: manager.getSettings(),
          defaultRoot,
          stateFile,
        })
        return
      }
      if (method === 'GET' && route === '/overview') {
        sendJson(res, 200, { ok: true, ...(await manager.overview(libId)) })
        return
      }
      if (method === 'GET' && route === '/meta') {
        sendJson(res, 200, { ok: true, ...(await manager.getModelMeta()) })
        return
      }
      if (method === 'POST' && route === '/settings') {
        const settings = await manager.updateSettings(body.patch || body)
        sendJson(res, 200, { ok: true, settings })
        return
      }
      if (method === 'GET' && route === '/session-retrieval') {
        sendJson(res, 200, { ok: true, ...manager.getSessionRetrieval(q.get('sessionId') || '') })
        return
      }
      if (method === 'POST' && route === '/session-retrieval') {
        const state = await manager.setSessionRetrieval(body.sessionId, Boolean(body.enabled))
        sendJson(res, 200, { ok: true, ...state })
        return
      }
      if (method === 'POST' && route === '/libraries') {
        const result = await manager.createLibrary({
          name: body.name,
          dir: body.dir,
          processingMode: body.processingMode,
        })
        sendJson(res, 200, { ok: true, ...result })
        return
      }
      if (method === 'POST' && route === '/libraries/open') {
        const result = await manager.openLibrary({ dir: body.dir, name: body.name })
        sendJson(res, 200, { ok: true, ...result })
        return
      }
      if (method === 'POST' && route === '/libraries/activate') {
        const registry = await manager.setActiveLibrary(body.libraryId)
        sendJson(res, 200, { ok: true, libraries: registry, activeLibraryId: manager.state.activeLibraryId })
        return
      }
      if (method === 'POST' && route === '/libraries/remove') {
        const registry = await manager.removeLibrary(body.libraryId)
        sendJson(res, 200, { ok: true, libraries: registry, activeLibraryId: manager.state.activeLibraryId })
        return
      }
      if (method === 'POST' && route === '/library-config') {
        const config = await manager.updateLibraryConfig(libId, body.patch || body)
        sendJson(res, 200, { ok: true, config })
        return
      }
      if (method === 'GET' && route === '/pages') {
        sendJson(res, 200, { ok: true, pages: await manager.listPagesMeta(libId) })
        return
      }
      if (method === 'GET' && route === '/page') {
        sendJson(res, 200, { ok: true, ...(await manager.pageDetails(libId, q.get('path') || '')) })
        return
      }
      if (method === 'POST' && route === '/page/save') {
        const result = await manager.savePage(libId, body.path, {
          title: body.title,
          summary: body.summary,
          body: body.body,
          aliases: body.aliases,
          tags: body.tags,
          baseRev: body.baseRev,
        })
        sendJson(res, 200, { ok: true, ...result })
        return
      }
      if (method === 'POST' && route === '/page/review') {
        const result = await manager.reviewPage(libId, body.path)
        sendJson(res, 200, { ok: true, ...result })
        return
      }
      if (method === 'POST' && route === '/page/restore') {
        const result = await manager.restorePage(libId, body.path, body.changesetId, body.baseRev)
        sendJson(res, 200, { ok: true, ...result })
        return
      }
      if (method === 'GET' && route === '/search') {
        const limit = Math.min(30, Math.max(1, Number(q.get('limit')) || 15))
        const results = await manager.search(libId, q.get('q') || '', {
          type: q.get('type') || undefined,
          limit,
        })
        sendJson(res, 200, { ok: true, results })
        return
      }
      if (method === 'GET' && route === '/changesets') {
        sendJson(res, 200, { ok: true, changesets: await manager.listChangesets(libId, Math.min(200, Math.max(1, Number(q.get('limit')) || 60))) })
        return
      }
      if (method === 'GET' && route === '/changeset') {
        sendJson(res, 200, { ok: true, changeset: await manager.getChangeset(libId, q.get('id') || '') })
        return
      }
      if (method === 'POST' && route === '/changeset/revert') {
        const result = await manager.revertChangeset(libId, body.id)
        sendJson(res, 200, { ok: true, ...result })
        return
      }
      if (method === 'GET' && route === '/lint') {
        sendJson(res, 200, { ok: true, ...(await manager.lint(libId)) })
        return
      }
      if (method === 'POST' && route === '/lint/ignore') {
        const result = await manager.ignoreLintItem(libId, body.key)
        sendJson(res, 200, { ok: true, ...result })
        return
      }
      if (method === 'POST' && route === '/sources/add') {
        if (typeof body.text !== 'string') throw Object.assign(new Error('缺少文本内容'), { code: 'VALIDATION' })
        if (body.text.length > MAX_SOURCE_CHARS) throw Object.assign(new Error('资料超过收资料上限'), { code: 'VALIDATION' })
        const result = await manager.addSource(libId, {
          title: body.title,
          text: body.text,
          fileName: body.fileName,
        })
        sendJson(res, 200, { ok: true, ...result })
        return
      }
      if (method === 'POST' && route === '/sources/add-version') {
        if (!body.sourceId) throw Object.assign(new Error('缺少 sourceId'), { code: 'VALIDATION' })
        if (typeof body.text !== 'string' || !body.text.trim()) throw Object.assign(new Error('新版本内容为空'), { code: 'VALIDATION' })
        if (body.text.length > MAX_SOURCE_CHARS) throw Object.assign(new Error('资料超过收资料上限'), { code: 'VALIDATION' })
        const result = await manager.addSource(libId, {
          title: body.title,
          text: body.text,
          fileName: body.fileName,
          versionOf: body.sourceId,
        })
        sendJson(res, 200, { ok: true, ...result })
        return
      }
      if (method === 'GET' && route === '/source') {
        sendJson(res, 200, { ok: true, ...(await manager.sourceDetails(libId, q.get('sourceId') || '', q.get('version') || undefined)) })
        return
      }
      if (method === 'POST' && route === '/sources/approve') {
        const result = await manager.approveSources(libId, { ids: body.ids, all: body.all })
        sendJson(res, 200, { ok: true, ...result })
        return
      }
      if (method === 'POST' && route === '/sources/retry') {
        const result = await manager.retrySource(libId, body.sourceId)
        sendJson(res, 200, { ok: true, ...result })
        return
      }
      if (method === 'POST' && route === '/queue/start') {
        sendJson(res, 200, { ok: true, ...(await manager.startQueueNow(libId)) })
        return
      }
      if (method === 'POST' && route === '/queue/pause') {
        sendJson(res, 200, { ok: true, ...(await manager.pauseQueue(libId)) })
        return
      }
      if (method === 'POST' && route === '/queue/resume') {
        sendJson(res, 200, { ok: true, ...(await manager.resumeQueue(libId)) })
        return
      }
      if (method === 'POST' && route === '/open-folder') {
        const lib = manager.requireLibrary(libId)
        const opened = openFolderNative(lib.dir)
        sendJson(res, 200, { ok: true, opened, path: lib.dir })
        return
      }
      sendJson(res, 404, { ok: false, error: `未知接口：${method} ${route}` })
    } catch (error) {
      sendJson(res, statusForError(error), { ok: false, error: String(error?.message || error), code: error?.code || 'ERROR' })
    }
  }

  ctx.effect(
    () => ctx.webServer.register({ kind: 'prefix', path: API_PREFIX, handler }),
    'llm-wiki: HTTP routes',
  )

  // Tools.
  try {
    const tools = ctx.get('tools')
    if (tools && typeof tools.register === 'function') {
      for (const definition of toolDefs(manager, ready)) {
        ctx.effect(() => tools.register(definition), `llm-wiki: tool ${definition.name}`)
      }
    }
  } catch (error) {
    logger('[llm-wiki] tool registration failed', error)
  }

  // On-demand skill.
  try {
    const skills = ctx.get('skills')
    if (skills && typeof skills.register === 'function') {
      ctx.effect(
        () =>
          skills.register({
            name: 'llm-wiki',
            description:
              'Search, read, cite, capture, compile and lint the local LLM Wiki knowledge base through the wiki_* tools.',
            whenToUse:
              '用户提到本地知识库 / LLM Wiki / 收录资料 / 编译知识 / 整理知识库 / 把回答存进知识库，或问起以前收集过的资料与结论时使用。',
            content: SKILL_TEXT,
            source: 'plugin:dsh-llm-wiki',
            invocation: { modelInvocable: true, userInvocable: true },
          }),
        'llm-wiki: skill',
      )
    }
  } catch (error) {
    logger('[llm-wiki] skill registration failed', error)
  }

  // A one-line pointer only when an active library exists and this session's
  // retrieval switch is on. The switch lives per session; the default is set
  // on the plugin page.
  try {
    const systemPrompt = ctx.get('systemPrompt')
    if (systemPrompt && typeof systemPrompt.context === 'function') {
      ctx.effect(
        () =>
          systemPrompt.context({
            name: 'llm-wiki:pointer',
            order: 170,
            required: false,
            text: (assemblyContext) => {
              try {
                const agent = assemblyContext?.agent
                const sessionId = String(agent?.session?.id || agent?.id || '')
                if (!manager.isRetrievalEnabled(sessionId)) return ''
                const lib = manager.activeLibrary()
                if (!lib) return ''
                return POINTER_TEXT(lib.name)
              } catch {
                return ''
              }
            },
          }),
        'llm-wiki: context pointer',
      )
    }
  } catch (error) {
    logger('[llm-wiki] prompt pointer registration failed', error)
  }

  console.log('[llm-wiki] host ready:', stateFile)
}
