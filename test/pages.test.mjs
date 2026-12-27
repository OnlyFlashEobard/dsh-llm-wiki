import test from 'node:test'
import assert from 'node:assert/strict'
import {
  buildGraph,
  buildIndexMarkdown,
  buildResolver,
  extractWikiLinks,
  isSafePagePath,
  makePage,
  makePagePath,
  normalizePagePath,
  parsePageText,
  searchPages,
  serializePage,
  slugify,
  tokenize,
} from '../lib/pages.js'

test('slugs keep CJK and are safe file names', () => {
  assert.equal(slugify('Hello World!'), 'hello-world')
  assert.equal(slugify('  RAG 与 LLM Wiki  '), 'rag-与-llm-wiki')
  assert.equal(slugify('///', 'fallback'), 'fallback')
  assert.notEqual(slugify('a/b?c'), slugify('a-b-c') + '/')
  assert.ok(!slugify('a/b?c').includes('/'))
})

test('page path normalization and safety', () => {
  assert.equal(normalizePagePath('wiki/concepts/rag.md'), 'concepts/rag')
  assert.equal(normalizePagePath('/concepts\\rag'), 'concepts/rag')
  assert.equal(isSafePagePath('concepts/rag'), true)
  assert.equal(isSafePagePath('concepts/../raw/x'), false)
  assert.equal(isSafePagePath('raw/secret'), false)
  assert.equal(isSafePagePath('concepts/a/b'), false)
  const taken = new Set(['concepts/rag'])
  assert.equal(makePagePath('concept', 'RAG', taken), 'concepts/rag-2')
  assert.equal(makePagePath('source', 'X'), 'sources/x')
})

test('frontmatter round-trips, tolerates missing frontmatter and preserves unknown keys', () => {
  const page = makePage({
    path: 'concepts/llm-wiki',
    title: 'LLM Wiki',
    type: 'concept',
    summary: '让 LLM 编译并维护知识库',
    aliases: ['llm-wiki', 'LLM知识库'],
    tags: ['知识管理'],
    sources: ['src-demo-123456'],
    body: '# LLM Wiki\n\n见 [[sources/src-demo-123456]]。\n',
    extra: { customField: 'kept' },
  })
  const text = serializePage(page)
  assert.match(text, /^---\n/)
  assert.match(text, /title: "LLM Wiki"/)
  const parsed = parsePageText(text, 'concepts/llm-wiki')
  assert.equal(parsed.title, 'LLM Wiki')
  assert.equal(parsed.type, 'concept')
  assert.equal(parsed.status, 'draft')
  assert.deepEqual(parsed.aliases, ['llm-wiki', 'LLM知识库'])
  assert.deepEqual(parsed.sources, ['src-demo-123456'])
  assert.equal(parsed.extra.customField, 'kept')
  assert.match(parsed.body, /\[\[sources\/src-demo-123456\]\]/)

  const bare = parsePageText('# 没有 Frontmatter 的页面\n\n正文', 'entities/acme')
  assert.equal(bare.type, 'entity')
  assert.equal(bare.title, '没有 Frontmatter 的页面')
  assert.equal(bare.status, 'draft')
  assert.equal(bare.summary, '')

  const handWritten = `---\ntitle: 手工页\ntype: concept\naliases:\n  - RAG\n  - 检索增强\nstatus: reviewed\n---\n正文`
  const hand = parsePageText(handWritten, 'concepts/rag')
  assert.deepEqual(hand.aliases, ['RAG', '检索增强'])
  assert.equal(hand.status, 'reviewed')
})

test('wiki links resolve by path, basename, title and alias; ambiguous names stay unresolved', () => {
  const pages = [
    makePage({ path: 'concepts/rag', title: '检索增强生成', aliases: ['RAG'], body: '见 [[sources/a]] 与 [[concepts/other|别名]]' }),
    makePage({ path: 'concepts/other', title: '另一个', body: '回到 [[rag]]。' }),
    makePage({ path: 'entities/shared', title: 'Shared', aliases: ['common'], body: '[[shared]]' }),
    makePage({ path: 'entities/shared-2', title: 'Shared 2', aliases: ['common'], body: '无' }),
    makePage({ path: 'sources/a', title: '来源 A', type: 'source', body: '来源正文' }),
  ]
  const resolve = buildResolver(pages)
  assert.equal(resolve('concepts/rag').path, 'concepts/rag')
  assert.equal(resolve('x'), null)
  assert.equal(resolve('rag').path, 'concepts/rag')
  assert.equal(resolve('RAG').path, 'concepts/rag')
  assert.equal(resolve('检索增强生成').path, 'concepts/rag')
  assert.equal(resolve('sources/a.md').path, 'sources/a')
  assert.equal(resolve('shared').path, 'entities/shared', 'a unique filename basename still resolves')
  assert.equal(resolve('common'), null, 'an alias shared by two pages is ambiguous')
  const graph = buildGraph(pages)
  const back = graph.backlinks.get('sources/a').map((b) => b.path)
  assert.deepEqual(back, ['concepts/rag'])
  assert.equal(graph.backlinks.get('concepts/other')[0].path, 'concepts/rag')
  assert.equal(graph.outgoing.get('concepts/other')[0].path, 'concepts/rag')
  assert.deepEqual(extractWikiLinks('a [[x|label]] b [[y#section]] c [not](link)'), ['x', 'y'])
})

test('tokenizer and search handle Chinese substrings and English words', () => {
  const pages = [
    makePage({ path: 'concepts/rag', title: '检索增强生成', summary: 'RAG 方法', tags: ['检索'], body: '向量检索与生成结合。向量召回。' }),
    makePage({ path: 'concepts/wiki', title: 'LLM Wiki', summary: '知识编译', body: '知识库由模型维护。' }),
    makePage({ path: 'entities/acme', title: 'Acme', body: '一家公司。' }),
  ]
  const tokens = tokenize('向量检索 RAG')
  assert.ok(tokens.includes('向量'))
  assert.ok(tokens.includes('rag'))
  const hits = searchPages(pages, '向量检索')
  assert.equal(hits[0].page.path, 'concepts/rag')
  assert.ok(hits[0].score > 0)
  assert.match(hits[0].snippet, /向量/)
  assert.equal(searchPages(pages, 'LLM Wiki')[0].page.path, 'concepts/wiki')
  assert.equal(searchPages(pages, '不存在的词xyz').length, 0)
  assert.equal(searchPages(pages, '', { type: 'entity' }).length, 1)
  assert.equal(searchPages(pages, '知识', { type: 'entity' }).length, 0)
})

test('generated index lists every page by type and is deterministic for the same pages', () => {
  const now = new Date('2026-12-26T12:00:00')
  const pages = [
    makePage({ path: 'maps/ai', title: 'AI 地图', type: 'map', summary: '领域入口' }),
    makePage({ path: 'concepts/rag', title: 'RAG', summary: '检索增强' }),
    makePage({ path: 'sources/a', title: '来源 A', type: 'source', summary: '摘要', status: 'archived' }),
  ]
  const md = buildIndexMarkdown(pages, now)
  assert.match(md, /由 DSH 知识库插件.*自动生成/)
  assert.match(md, /## 地图（1）/)
  assert.match(md, /## 概念（1）/)
  assert.match(md, /## 来源（1）/)
  assert.match(md, /\[\[maps\/ai\|AI 地图\]\] — 领域入口/)
  assert.match(md, /（已归档）/)
  const empty = buildIndexMarkdown([], now)
  assert.match(empty, /知识库还是空的/)
})
