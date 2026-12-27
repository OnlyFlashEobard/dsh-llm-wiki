/**
 * Pure helpers for the DSH local knowledge base.
 *
 * A library is a folder of Markdown files. This module owns the file contract:
 * page paths, frontmatter, wiki links, search scoring and the generated index.
 * It never touches an LLM and never writes to disk, so the rules here can be
 * unit-tested in isolation.
 */
import path from 'node:path'

export const PAGE_TYPES = ['source', 'entity', 'concept', 'synthesis', 'map']
export const TYPE_DIRS = {
  source: 'sources',
  entity: 'entities',
  concept: 'concepts',
  synthesis: 'syntheses',
  map: 'maps',
}
export const DIR_TYPES = Object.fromEntries(
  Object.entries(TYPE_DIRS).map(([type, dir]) => [dir, type]),
)
export const PAGE_STATUSES = ['draft', 'reviewed', 'archived']

export function toPosix(value) {
  return String(value).replace(/\\/g, '/')
}

/** Make a readable, path-safe slug. CJK letters and digits are kept. */
export function slugify(input, fallback = 'untitled') {
  let slug = String(input ?? '')
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[\s\\/:*?"<>|#^[\]{}()]+/g, '-')
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
  if (slug.length > 56) slug = slug.slice(0, 56).replace(/[-_]+$/g, '')
  return slug || fallback
}

export function today(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now)
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

export function stamp(now = new Date()) {
  const d = now instanceof Date ? now : new Date(now)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** Normalize a page path as returned by a model or the UI. */
export function normalizePagePath(raw) {
  let p = toPosix(String(raw ?? '').trim())
  p = p.replace(/^\.\//, '').replace(/^\/+/, '').replace(/^wiki\//, '')
  p = p.replace(/\.md$/i, '').replace(/\/+$/g, '')
  p = p.replace(/\/{2,}/g, '/')
  return p
}

/** Only the five generated library folders may contain knowledge pages. */
export function isSafePagePath(pagePath) {
  const p = normalizePagePath(pagePath)
  if (!/^(sources|concepts|entities|syntheses|maps)\/[\p{L}\p{N}_-]+$/u.test(p)) return false
  return !p.includes('..')
}

export function dirForType(type) {
  return TYPE_DIRS[type] || null
}

export function typeForPath(pagePath) {
  const p = normalizePagePath(pagePath)
  const dir = p.split('/')[0]
  return DIR_TYPES[dir] || null
}

/** A new page path for a title, with a numeric suffix on collisions. */
export function makePagePath(type, title, taken = new Set()) {
  const dir = dirForType(type)
  if (!dir) throw new Error(`未知页面类型：${type}`)
  const base = slugify(title, 'page')
  let candidate = `${dir}/${base}`
  let n = 2
  while (taken.has(candidate)) {
    candidate = `${dir}/${base}-${n}`
    n += 1
  }
  return candidate
}

export function pageFile(wikiDir, pagePath) {
  return path.join(wikiDir, ...normalizePagePath(pagePath).split('/')) + '.md'
}

export function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

// ---------------------------------------------------------------------------
// Frontmatter
// ---------------------------------------------------------------------------

function splitFrontmatter(text) {
  const source = String(text ?? '').replace(/\r\n/g, '\n')
  const lines = source.split('\n')
  if (lines[0]?.trim() !== '---') return { metaLines: null, body: source }
  let end = -1
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') {
      end = i
      break
    }
  }
  if (end < 0) return { metaLines: null, body: source }
  return {
    metaLines: lines.slice(1, end),
    body: lines.slice(end + 1).join('\n').replace(/^\n/, ''),
  }
}

function parseScalar(raw) {
  const value = String(raw ?? '').trim()
  if (value === '') return ''
  if (value.startsWith('[') || value.startsWith('{')) {
    try {
      return JSON.parse(value)
    } catch {
      /* fall through to a tolerant split below */
    }
  }
  if (value.startsWith('"') || value.startsWith("'")) {
    try {
      return JSON.parse(value)
    } catch {
      /* tolerate hand-written single-quoted YAML */
    }
    return value.slice(1, -1).replace(/''/g, "'")
  }
  if (value === 'true') return true
  if (value === 'false') return false
  if (/^-?\d+(\.\d+)?$/.test(value)) return Number(value)
  return value
}

function parseMeta(metaLines) {
  const meta = {}
  if (!metaLines) return meta
  for (let i = 0; i < metaLines.length; i += 1) {
    const line = metaLines[i]
    if (!line.trim() || line.trim().startsWith('#')) continue
    const m = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line)
    if (!m) continue
    let raw = m[2]
    // Support a simple block list for hand-edited YAML:
    //   aliases:
    //     - RAG
    if (raw.trim() === '' && i + 1 < metaLines.length && /^\s+-\s+/.test(metaLines[i + 1])) {
      const list = []
      while (i + 1 < metaLines.length && /^\s+-\s+/.test(metaLines[i + 1])) {
        i += 1
        list.push(String(parseScalar(metaLines[i].replace(/^\s+-\s+/, ''))))
      }
      meta[m[1]] = list
      continue
    }
    meta[m[1]] = parseScalar(raw)
  }
  return meta
}

function asString(value, fallback = '') {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return fallback
}

function asStringArray(value) {
  if (Array.isArray(value)) {
    return [...new Set(value.map((v) => asString(v).trim()).filter(Boolean))]
  }
  if (typeof value === 'string' && value.trim()) {
    return [...new Set(value.split(',').map((v) => v.trim()).filter(Boolean))]
  }
  return []
}

function asSummary(value) {
  return asString(value).replace(/\s+/g, ' ').trim().slice(0, 320)
}

/**
 * Parse one stored page. Missing frontmatter is tolerated so an externally
 * edited / imported Markdown file still shows up, with fields inferred from
 * its folder and first heading. `extra` preserves unknown frontmatter keys.
 */
export function parsePageText(text, pagePath = '') {
  const normalized = String(text ?? '').replace(/\r\n/g, '\n')
  const { metaLines, body } = splitFrontmatter(normalized)
  const meta = parseMeta(metaLines)
  const inferredType = typeForPath(pagePath) || 'concept'
  const type = PAGE_TYPES.includes(meta.type) ? meta.type : inferredType
  const inferredTitle =
    /^#\s+(.+)$/m.exec(body)?.[1]?.trim() || path.basename(normalizePagePath(pagePath)) || '未命名页面'
  const known = new Set([
    'title', 'type', 'status', 'summary', 'aliases', 'tags', 'sources', 'sourceVersion', 'updated',
  ])
  const extra = {}
  for (const [key, value] of Object.entries(meta)) {
    if (!known.has(key)) extra[key] = value
  }
  return {
    path: normalizePagePath(pagePath),
    title: asString(meta.title, '').trim().slice(0, 180) || inferredTitle.slice(0, 180),
    type,
    status: PAGE_STATUSES.includes(meta.status) ? meta.status : 'draft',
    summary: asSummary(meta.summary),
    aliases: asStringArray(meta.aliases),
    tags: asStringArray(meta.tags),
    sources: asStringArray(meta.sources),
    sourceVersion: meta.sourceVersion ? asString(meta.sourceVersion) : '',
    updated: asString(meta.updated || meta.updatedAt || ''),
    body: body.replace(/^\n+/, '').replace(/\s+$/, '') ? body.replace(/^\n+/, '').replace(/\s+$/, '') + '\n' : '',
    extra,
  }
}

function formatMetaValue(value) {
  if (Array.isArray(value)) return JSON.stringify(value)
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return JSON.stringify(asString(value))
}

/** Serialize a page object to the exact Markdown text stored on disk. */
export function serializePage(page) {
  const known = ['title', 'type', 'status', 'summary', 'aliases', 'tags', 'sources', 'sourceVersion', 'updated']
  const lines = ['---']
  for (const key of known) {
    const value = page[key]
    if (key === 'sourceVersion' && !value) continue
    if (key === 'updated' && !value) continue
    if (key === 'aliases' || key === 'tags' || key === 'sources') {
      lines.push(`${key}: ${JSON.stringify(asStringArray(value))}`)
    } else {
      lines.push(`${key}: ${formatMetaValue(value ?? '')}`)
    }
  }
  for (const [key, value] of Object.entries(page.extra || {})) {
    if (known.includes(key)) continue
    if (value === undefined || value === null) continue
    lines.push(`${key}: ${formatMetaValue(value)}`)
  }
  lines.push('---', '')
  const body = String(page.body ?? '').replace(/\r\n/g, '\n').replace(/^\n+/, '').replace(/\s+$/, '')
  return lines.join('\n') + (body ? body + '\n' : '')
}

/** A new page with all schema defaults. */
export function makePage(input) {
  const type = PAGE_TYPES.includes(input.type) ? input.type : typeForPath(input.path) || 'concept'
  return {
    path: normalizePagePath(input.path),
    title: asString(input.title, '').trim().slice(0, 180) || '未命名页面',
    type,
    status: PAGE_STATUSES.includes(input.status) ? input.status : 'draft',
    summary: asSummary(input.summary),
    aliases: asStringArray(input.aliases),
    tags: asStringArray(input.tags),
    sources: asStringArray(input.sources),
    sourceVersion: asString(input.sourceVersion || ''),
    updated: asString(input.updated || today()),
    body: String(input.body ?? '').replace(/\r\n/g, '\n'),
    extra: input.extra && typeof input.extra === 'object' ? { ...input.extra } : {},
  }
}

// ---------------------------------------------------------------------------
// Wiki links
// ---------------------------------------------------------------------------

export function extractWikiLinks(text) {
  const links = []
  const re = /\[\[([^[\]\n]+?)\]\]/g
  for (const match of String(text ?? '').matchAll(re)) {
    const raw = match[1]
    const target = raw.split('|')[0].split('#')[0].trim()
    if (!target) continue
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(target)) continue
    links.push(target)
  }
  return links
}

export function normalizeLinkTarget(target) {
  let t = toPosix(String(target ?? '').trim()).replace(/^\.\//, '').replace(/^\/+/, '')
  t = t.replace(/^wiki\//, '').replace(/\.md$/i, '').replace(/\/+$/, '')
  return t
}

/**
 * Resolve [[links]] by exact path first, then basename, then title/alias.
 * Ambiguous names deliberately do not resolve; lint will report them.
 */
export function buildResolver(pages) {
  const byPath = new Map()
  const byBase = new Map()
  const byName = new Map()
  const put = (map, key, page) => {
    if (!key) return
    if (!map.has(key)) map.set(key, page)
    else if (map.get(key)?.path !== page.path) map.set(key, null)
  }
  for (const page of pages) {
    byPath.set(page.path, page)
    const base = page.path.split('/').pop()
    put(byBase, base, page)
    put(byName, page.title.trim().toLowerCase(), page)
    for (const alias of page.aliases) put(byName, alias.trim().toLowerCase(), page)
  }
  return (rawTarget) => {
    const target = normalizeLinkTarget(rawTarget)
    if (!target) return null
    if (byPath.has(target)) return byPath.get(target)
    const lower = target.toLowerCase()
    if (byName.has(lower)) {
      const hit = byName.get(lower)
      if (hit) return hit
    }
    const last = target.includes('/') ? target.split('/').pop() : target
    if (byBase.has(last) && byBase.get(last)) return byBase.get(last)
    return null
  }
}

export function pageLinks(page, resolve) {
  const out = []
  for (const target of extractWikiLinks(page.body)) {
    const hit = resolve(target)
    out.push({ target, path: hit ? hit.path : null, title: hit ? hit.title : null })
  }
  return out
}

export function buildGraph(pages) {
  const resolve = buildResolver(pages)
  const outgoing = new Map()
  const backlinks = new Map(pages.map((p) => [p.path, []]))
  for (const page of pages) {
    const links = pageLinks(page, resolve)
    outgoing.set(page.path, links)
    const seen = new Set()
    for (const link of links) {
      if (!link.path || link.path === page.path || seen.has(link.path)) continue
      seen.add(link.path)
      backlinks.get(link.path)?.push({ path: page.path, title: page.title })
    }
  }
  return { outgoing, backlinks, resolve }
}

// ---------------------------------------------------------------------------
// Search
// ---------------------------------------------------------------------------

export function tokenize(text) {
  const s = String(text ?? '').toLowerCase()
  const tokens = new Set()
  for (const m of s.matchAll(/[a-z0-9_][a-z0-9_.-]*[a-z0-9_]|[a-z0-9_]/g)) {
    if (m[0].length >= 2) tokens.add(m[0])
  }
  for (const run of s.match(/[\u3400-\u9fff]+/g) || []) {
    if (run.length <= 8) tokens.add(run)
    for (let i = 0; i < run.length - 1; i += 1) tokens.add(run.slice(i, i + 2))
    if (run.length === 1) tokens.add(run)
  }
  return [...tokens]
}

function countOccurrences(haystack, needle, cap = 6) {
  let count = 0
  let from = 0
  while (count < cap) {
    const at = haystack.indexOf(needle, from)
    if (at < 0) break
    count += 1
    from = at + needle.length
  }
  return count
}

export function scorePage(page, tokens) {
  if (!tokens.length) return 0
  const title = page.title.toLowerCase()
  const aliases = page.aliases.join(' ').toLowerCase()
  const summary = page.summary.toLowerCase()
  const tags = page.tags.join(' ').toLowerCase()
  const body = page.body.toLowerCase()
  let score = 0
  for (const token of tokens) {
    if (title.includes(token)) score += 9
    if (aliases.includes(token)) score += 6
    if (summary.includes(token)) score += 4
    if (tags.includes(token)) score += 3
    score += countOccurrences(body, token, 6)
  }
  return score
}

export function makeSnippet(page, tokens, length = 150) {
  const body = String(page.body ?? '').replace(/\s+/g, ' ').trim()
  const lower = body.toLowerCase()
  let at = -1
  for (const token of tokens) {
    const pos = lower.indexOf(token)
    if (pos >= 0 && (at < 0 || pos < at)) at = pos
  }
  if (at < 0) {
    const s = (page.summary || body).replace(/\s+/g, ' ').trim()
    return s.length > length ? s.slice(0, length - 1) + '…' : s
  }
  const start = Math.max(0, at - 45)
  const slice = body.slice(start, start + length)
  return (start > 0 ? '…' : '') + slice + (start + length < body.length ? '…' : '')
}

/** Search visible pages; returns the page too, because local calls need it. */
export function searchPages(pages, query, { type, status, limit = 12 } = {}) {
  const tokens = tokenize(query)
  let pool = pages
  if (type) pool = pool.filter((p) => p.type === type)
  if (status) pool = pool.filter((p) => p.status === status)
  if (!tokens.length) {
    return pool
      .slice()
      .sort((a, b) => String(b.updated).localeCompare(String(a.updated)) || a.title.localeCompare(b.title))
      .slice(0, limit)
      .map((page) => ({ page, score: 0, snippet: makeSnippet(page, []) }))
  }
  return pool
    .map((page) => ({ page, score: scorePage(page, tokens) }))
    .filter((hit) => hit.score > 0)
    .sort((a, b) => b.score - a.score || String(b.page.updated).localeCompare(String(a.page.updated)))
    .slice(0, limit)
    .map((hit) => ({ ...hit, snippet: makeSnippet(hit.page, tokens) }))
}

// ---------------------------------------------------------------------------
// Generated index
// ---------------------------------------------------------------------------

const INDEX_SECTIONS = [
  ['map', '地图'],
  ['concept', '概念'],
  ['entity', '实体'],
  ['synthesis', '综合'],
  ['source', '来源'],
]

/** index.md is derived. Never treat it as an authored wiki page. */
export function buildIndexMarkdown(pages, now = new Date()) {
  const lines = ['# 知识库索引', '', `> 由 DSH 知识库插件根据页面元数据自动生成，最后更新：${stamp(now)}。`]
  lines.push('> 本文件是派生目录，请不要手工编辑；页面的增删改会在下一次提交时刷新它。', '')
  for (const [type, label] of INDEX_SECTIONS) {
    const group = pages.filter((p) => p.type === type).sort((a, b) => a.title.localeCompare(b.title, 'zh-CN'))
    if (!group.length) continue
    lines.push(`## ${label}（${group.length}）`, '')
    for (const page of group) {
      const desc = (page.summary || '（尚无摘要）').replace(/\s+/g, ' ').replace(/\|/g, '／').trim()
      const archived = page.status === 'archived' ? '（已归档）' : ''
      lines.push(`- [[${page.path}|${page.title.replace(/[|\]]/g, ' ')}]]${archived} — ${desc}`)
    }
    lines.push('')
  }
  if (!pages.length) lines.push('（知识库还是空的。先收一份资料，然后编译它。）', '')
  return lines.join('\n')
}

export function stripMarkdown(text, max = 400) {
  const s = String(text ?? '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, ' ')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[#>*_`~-]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  return s.length > max ? s.slice(0, max - 1) + '…' : s
}

export function safeFileName(input, fallback = 'source') {
  const name = path.basename(String(input ?? '').replace(/[\\/]+/g, '/'))
  const cleaned = name.replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/^\.+/, '').trim()
  return (cleaned || fallback).slice(0, 140)
}

export function extensionFor(fileName) {
  const lower = String(fileName ?? '').toLowerCase()
  if (lower.endsWith('.markdown')) return '.markdown'
  if (lower.endsWith('.txt')) return '.txt'
  return '.md'
}
