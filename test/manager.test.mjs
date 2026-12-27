import test from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { makeManager, waitFor, waitCompiled, deferred } from './helpers.mjs'

const SOURCE_1 = `# 测试文章\n\nLLM Wiki 把资料编译为可链接的 Markdown 页面。\n第二个要点：原文不可变。\n`
const SOURCE_2 = `# 第二篇\n\n知识库还应该有来源和版本。\n`

test('batch-idle: upload stays pending until approved, then compiles into a draft changeset on disk', async () => {
  const env = await makeManager()
  const { manager, gateway } = env
  try {
    const { library } = await manager.createLibrary({ name: '测试库', processingMode: 'batch' })
    await manager.updateLibraryConfig(library.id, { idleMinutes: 0 })
    assert.equal(library.config.processingMode, 'batch')

    const first = await manager.addSource(library.id, { title: '测试文章', text: SOURCE_1, fileName: 'article.md' })
    assert.equal(first.duplicate, false)
    assert.equal(first.source.status, 'pending')
    assert.equal(first.queued, false)
    await manager.addSource(library.id, { title: '第二篇', text: SOURCE_2 })
    assert.equal(gateway.requests.length, 0, 'batch upload must not call the model')

    const approval = await manager.approveSources(library.id, { all: true })
    assert.equal(approval.count, 2)
    assert.equal(approval.queueKind, 'batch')
    await waitCompiled(manager, library.id, 2)

    let overview = await manager.overview(library.id)
    assert.equal(overview.counts.pending, 0)
    assert.equal(overview.counts.queued, 0)
    assert.equal(overview.counts.errors, 0)
    assert.equal(overview.counts.sources, 2)
    assert.ok(overview.counts.pages >= 2)
    assert.ok(overview.counts.drafts >= 2)
    assert.equal(gateway.requests.length, 2)
    assert.ok(overview.lastBatch, 'a finished idle batch should be recorded')
    assert.equal(overview.lastBatch.succeeded, 2)
    assert.equal(overview.lastBatch.failed, 0)

    // Everything lives in the plain library folder.
    const src = first.sourceId
    const manifest = JSON.parse(await fs.readFile(path.join(library.path, 'raw', src, 'manifest.json'), 'utf8'))
    assert.equal(manifest.versions.length, 1)
    assert.equal(manifest.versions[0].id, 'v0001')
    assert.ok((await fs.stat(path.join(library.path, ...manifest.versions[0].originalRel.split('/')))).isFile())
    assert.ok((await fs.stat(path.join(library.path, ...manifest.versions[0].extractedRel.split('/')))).isFile())
    const pageText = await fs.readFile(path.join(library.path, 'wiki', 'sources', `${src}.md`), 'utf8')
    assert.match(pageText, /^---\n/)
    assert.match(pageText, /type: "source"/)
    assert.match(pageText, /sourceVersion: "v0001"/)
    assert.match(pageText, /status: "draft"/)
    assert.match(pageText, /\[\[sources\//)
    const index = await fs.readFile(path.join(library.path, 'wiki', 'index.md'), 'utf8')
    assert.match(index, new RegExp(`sources/${src}`))
    const log = await fs.readFile(path.join(library.path, 'wiki', 'log.md'), 'utf8')
    assert.match(log, /compile \| 编译《测试文章》/)

    const details = await manager.pageDetails(library.id, `sources/${src}`)
    assert.equal(details.page.title, '测试文章')
    assert.equal(details.page.sourceVersion, 'v0001')
    assert.ok(details.page.rev)
    assert.ok(details.history.length >= 1)
    assert.equal(details.history[0].afterExists, true)
    assert.equal(details.history[0].isCurrent, true)

    const changesets = await manager.listChangesets(library.id)
    assert.equal(changesets.length, 2)
    const ownChangeset = changesets.find((c) => c.paths.includes(`sources/${src}`))
    assert.ok(ownChangeset)
    const detail = await manager.getChangeset(library.id, ownChangeset.id)
    assert.equal(detail.kind, 'compile')
    assert.equal(detail.actor, 'agent')
    assert.equal(detail.provider, 'test-provider')
    assert.equal(detail.model, 'test-model')
    assert.equal(detail.usage.inputTokens, 100)
    assert.ok(detail.pages[0].beforeText === null)
    assert.match(detail.pages[0].afterText, /测试摘要|测试文章/)

    // Duplicate raw content is detected and does not create a new record.
    const dup = await manager.addSource(library.id, { title: '重复', text: SOURCE_1 })
    assert.equal(dup.duplicate, true)
    assert.equal(dup.sourceId, src)
    assert.equal(gateway.requests.length, 2)

    // State survives a process/plugin reload.
    manager.dispose()
    const { WikiManager } = await import('../lib/manager.js')
    const manager2 = new WikiManager({
      stateFile: path.join(env.dir, 'state', 'llm-wiki.json'),
      defaultRoot: path.join(env.dir, 'DSH-Wiki'),
      gateway,
    })
    await manager2.init()
    try {
      const overview2 = await manager2.overview(library.id)
      assert.equal(overview2.counts.sources, 2)
      assert.ok(overview2.counts.pages >= 2)
      assert.equal(overview2.library.config.processingMode, 'batch')
    } finally {
      manager2.dispose()
    }
  } finally {
    await env.cleanup()
  }
})

test('immediate mode compiles an upload automatically and supports safe revert / un-revert', async () => {
  const env = await makeManager()
  const { manager, gateway } = env
  try {
    const { library } = await manager.createLibrary({ name: '即时库', processingMode: 'immediate' })
    await manager.updateLibraryConfig(library.id, { idleMinutes: 0 })
    const added = await manager.addSource(library.id, { title: '即时文章', text: SOURCE_1 })
    assert.equal(added.queued, true)
    await waitCompiled(manager, library.id, 1)
    assert.equal(gateway.requests.length, 1)
    const sourceId = added.sourceId
    const pagePath = `sources/${sourceId}`

    const before = await manager.listChangesets(library.id)
    assert.equal(before.length, 1)
    const firstChangeset = before[0]

    // Revert of the compile removes the page from wiki/ but never touches raw/.
    const reverted = await manager.revertChangeset(library.id, firstChangeset.id)
    assert.equal(reverted.changed, true)
    assert.equal(reverted.changeset.kind, 'revert')
    const pagesAfter = await manager.listPagesMeta(library.id)
    assert.equal(pagesAfter.length, 0)
    assert.ok((await fs.stat(path.join(library.path, 'raw', sourceId, 'v0001', 'extracted.md'))).isFile())
    const rawStill = await fs.readFile(path.join(library.path, 'raw', sourceId, 'v0001', 'extracted.md'), 'utf8')
    assert.equal(rawStill, SOURCE_1)

    // Reverting the revert restores the page and keeps history append-only.
    const again = await manager.revertChangeset(library.id, reverted.changeset.id)
    assert.equal(again.changed, true)
    const restoredDetails = await manager.pageDetails(library.id, pagePath)
    assert.equal(restoredDetails.page.title, '即时文章')
    const finalChanges = await manager.listChangesets(library.id)
    assert.equal(finalChanges.length, 3)
    assert.ok(finalChanges.some((c) => c.reverts === reverted.changeset.id))

    // A compile changeset cannot be reverted wholesale after later edits to its pages.
    const cs0 = await manager.getChangeset(library.id, firstChangeset.id)
    const saved = await manager.savePage(library.id, pagePath, {
      baseRev: restoredDetails.page.rev,
      body: restoredDetails.page.body + '\n人工补充一段内容。\n',
    })
    assert.equal(saved.changed, true)
    await assert.rejects(
      () => manager.revertChangeset(library.id, cs0.id),
      (error) => error.code === 'CONFLICT',
    )
  } finally {
    await env.cleanup()
  }
})

test('versioning: raw versions are immutable, citations stay addressable and old page versions can be restored', async () => {
  const env = await makeManager()
  const { manager, gateway } = env
  try {
    const { library } = await manager.createLibrary({ name: '版本库', processingMode: 'batch' })
    await manager.updateLibraryConfig(library.id, { idleMinutes: 0 })
    const added = await manager.addSource(library.id, { title: '会更新的资料', text: SOURCE_1, fileName: 'note.md' })
    await manager.approveSources(library.id, { all: true })
    await waitCompiled(manager, library.id, 1)
    const sourceId = added.sourceId
    const pagePath = `sources/${sourceId}`
    const firstPage = await manager.pageDetails(library.id, pagePath)
    assert.equal(firstPage.page.sourceVersion, 'v0001')
    const v1Raw = await fs.readFile(path.join(library.path, 'raw', sourceId, 'v0001', 'extracted.md'), 'utf8')

    const second = await manager.addSource(library.id, { versionOf: sourceId, text: SOURCE_2, fileName: 'note-v2.md' })
    assert.equal(second.isNewVersion, true)
    assert.equal(second.addedVersion, 'v0002')
    const pendingOverview = await manager.overview(library.id)
    assert.equal(pendingOverview.sources.find((s) => s.id === sourceId).status, 'pending')
    const lintPending = await manager.lint(library.id)
    assert.ok(lintPending.issues.some((issue) => issue.type === 'source-stale' && issue.path === pagePath))

    await manager.approveSources(library.id, { all: true })
    await waitFor(async () => {
      const overview = await manager.overview(library.id)
      const s = overview.sources.find((item) => item.id === sourceId)
      return s && s.status === 'compiled' && s.compiledVersion === 'v0002'
    })
    assert.equal(gateway.requests.length, 2)
    const manifest = JSON.parse(await fs.readFile(path.join(library.path, 'raw', sourceId, 'manifest.json'), 'utf8'))
    assert.deepEqual(manifest.versions.map((v) => v.id), ['v0001', 'v0002'])
    assert.equal(await fs.readFile(path.join(library.path, 'raw', sourceId, 'v0001', 'extracted.md'), 'utf8'), v1Raw)

    const secondPage = await manager.pageDetails(library.id, pagePath)
    assert.equal(secondPage.page.sourceVersion, 'v0002')
    assert.ok(secondPage.history.length >= 2)
    const older = secondPage.history.find((item) => !item.isCurrent && item.afterExists)
    assert.ok(older, 'an older version should be restorable')

    const restored = await manager.restorePage(library.id, pagePath, older.changesetId, secondPage.page.rev)
    assert.equal(restored.changed, true)
    assert.equal(restored.page.sourceVersion, 'v0001')
    const lintAfterRestore = await manager.lint(library.id)
    assert.ok(lintAfterRestore.issues.some((issue) => issue.type === 'source-stale' && issue.path === pagePath))

    // The latest change can still be undone as a new append-only changeset.
    const historyAfterRestore = await manager.pageDetails(library.id, pagePath)
    assert.ok(historyAfterRestore.history.length >= 3)
  } finally {
    await env.cleanup()
  }
})

test('human edits and reviews are versioned, consume base revs, and mark reviewed status', async () => {
  const env = await makeManager()
  const { manager } = env
  try {
    const { library } = await manager.createLibrary({ name: '人工库', processingMode: 'batch' })
    const { library: lib2 } = await manager.createLibrary({ name: '写页库', processingMode: 'batch' })
    // Use manager.writePage + savePage against a real page created by compile.
    await manager.updateLibraryConfig(library.id, { idleMinutes: 0 })
    const added = await manager.addSource(library.id, { title: '基础来源', text: SOURCE_1 })
    await manager.approveSources(library.id, { all: true })
    await waitCompiled(manager, library.id, 1)
    const pagePath = `sources/${added.sourceId}`
    const details = await manager.pageDetails(library.id, pagePath)

    await assert.rejects(
      () => manager.savePage(library.id, pagePath, { baseRev: 'stale-rev', body: 'x', title: 'x', summary: 'x' }),
      (error) => error.code === 'CONFLICT',
    )
    const edited = await manager.savePage(library.id, pagePath, {
      baseRev: details.page.rev,
      title: '人工改过的标题',
      summary: '人工摘要',
      body: details.page.body + '\n人工补充的一段。\n',
    })
    assert.equal(edited.changed, true)
    assert.equal(edited.page.title, '人工改过的标题')
    assert.equal(edited.page.summary, '人工摘要')
    assert.equal(edited.page.status, 'draft')
    assert.equal(edited.changeset.kind, 'edit')
    assert.equal(edited.changeset.actor, 'human')

    const reviewed = await manager.reviewPage(library.id, pagePath)
    assert.equal(reviewed.changed, true)
    assert.equal(reviewed.page.status, 'reviewed')
    const reviewedDetails = await manager.pageDetails(library.id, pagePath)
    assert.equal(reviewedDetails.page.status, 'reviewed')
    assert.ok(reviewedDetails.history.some((entry) => entry.kind === 'edit' && entry.actor === 'human'))
    assert.ok(reviewedDetails.history.some((entry) => entry.kind === 'review'))

    // Agent wiki_write: new synthesis page, then update only with fresh baseRev.
    const created = await manager.writePage(library.id, {
      title: '综合笔记',
      type: 'synthesis',
      summary: '一条综合结论',
      body: '# 综合笔记\n\n综合结论见 [[sources/' + added.sourceId + ']]。\n',
      sources: [added.sourceId],
    })
    assert.equal(created.page.type, 'synthesis')
    assert.equal(created.page.status, 'draft')
    const synthesis = await manager.readPage(library.id, created.page.path)
    assert.match(synthesis.page.body, /综合结论/)
    await assert.rejects(
      () => manager.writePage(library.id, { path: created.page.path, body: '没有 baseRev 的覆盖' }),
      (error) => error.code === 'VALIDATION',
    )
    const updated = await manager.writePage(library.id, {
      path: created.page.path,
      title: '综合笔记（二版）',
      summary: '修订后的综合结论',
      body: synthesis.page.body + '\n补充：已人工核对。\n',
      baseRev: synthesis.page.rev,
    })
    assert.equal(updated.unchanged, false)
    const synthesis2 = await manager.readPage(library.id, created.page.path)
    assert.equal(synthesis2.page.title, '综合笔记（二版）')
    assert.ok(synthesis2.page.sources.includes(added.sourceId))

    // Persistence: switching libraries does not lose the second library.
    const reg = manager.registry()
    assert.ok(reg.some((entry) => entry.id === lib2.id))
  } finally {
    await env.cleanup()
  }
})

test('mechanical lint reports broken links, orphans, duplicates and lets the user ignore one item', async () => {
  const env = await makeManager()
  const { manager } = env
  try {
    const { library } = await manager.createLibrary({ name: '体检库', processingMode: 'batch' })
    const a = await manager.writePage(library.id, {
      title: '孤立概念',
      type: 'concept',
      summary: '没有入链的页面',
      body: '# 孤立概念\n\n链接到 [[concepts/does-not-exist|不存在的页面]]。\n',
      tags: ['test'],
    })
    const b = await manager.writePage(library.id, {
      title: '孤立概念',
      type: 'concept',
      summary: '',
      body: '# 第二个同名页\n\n没有摘要且也是孤儿。\n',
      aliases: ['AliasDemo'],
    })
    await manager.writePage(library.id, {
      title: '另一个别名页',
      type: 'entity',
      summary: '共享别名',
      body: '# 另一个\n\n正文。\n',
      aliases: ['AliasDemo'],
    })
    const result = await manager.lint(library.id)
    const types = new Set(result.issues.map((i) => i.type))
    assert.ok(types.has('broken-link'))
    assert.ok(types.has('orphan'))
    assert.ok(types.has('missing-summary'))
    assert.ok(types.has('duplicate-title'))
    assert.ok(types.has('duplicate-alias'))
    const broken = result.issues.find((i) => i.type === 'broken-link')
    assert.ok(broken.key)
    assert.ok(broken.path === a.page.path)
    assert.ok(b.page.path)
    await manager.ignoreLint(library.id, broken.key)
    const after = await manager.lint(library.id)
    assert.ok(!after.issues.some((i) => i.key === broken.key))
    assert.ok(after.ignoredCount >= 1)
  } finally {
    await env.cleanup()
  }
})

test('batch-idle waits for no busy session, yields after the current source, and resumes when idle again', async () => {
  const gates = [deferred(), deferred()]
  const env = await makeManager({ gate: (_req, index) => gates[index]?.promise })
  const { manager, gateway } = env
  try {
    const { library } = await manager.createLibrary({ name: '闲时库', processingMode: 'batch' })
    await manager.updateLibraryConfig(library.id, { idleMinutes: 0 })
    await manager.addSource(library.id, { title: '闲时一', text: SOURCE_1 })
    await manager.addSource(library.id, { title: '闲时二', text: SOURCE_2 })
    await manager.approveSources(library.id, { all: true })

    await waitFor(() => gateway.requests.length === 1)
    // The first source is now mid-compile; a live conversation starts.
    manager.setAgentRunning('busy-agent', true)
    gates[0].resolve()
    await waitFor(async () => {
      const overview = await manager.overview(library.id)
      return overview.sources.filter((s) => s.status === 'compiled').length === 1
    })
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(gateway.requests.length, 1, 'the next idle source must wait while a session is running')

    // The running session ends and DSH becomes idle again.
    manager.setAgentRunning('busy-agent', false)
    manager.kick()
    await waitFor(() => gateway.requests.length === 2)
    gates[1].resolve()
    await waitFor(async () => {
      const overview = await manager.overview(library.id)
      return overview.sources.filter((s) => s.status === 'compiled').length === 2
    })
    const overview = await manager.overview(library.id)
    assert.equal(overview.counts.errors, 0)
    assert.ok(overview.lastBatch)
    assert.equal(overview.lastBatch.succeeded, 2)
  } finally {
    await env.cleanup()
  }
})

test('start-now bypasses the idle gate; batch approval with default threshold waits', async () => {
  const env = await makeManager()
  const { manager, gateway } = env
  try {
    const { library } = await manager.createLibrary({ name: '立即开始库', processingMode: 'batch' })
    // Keep the default 3-minute idle threshold.
    await manager.addSource(library.id, { title: '等待后台', text: SOURCE_1 })
    await manager.approveSources(library.id, { all: true })
    await new Promise((resolve) => setTimeout(resolve, 250))
    assert.equal(gateway.requests.length, 0, 'approved batch should wait for DSH idle')

    await manager.startQueueNow(library.id)
    await waitCompiled(manager, library.id, 1)
    assert.equal(gateway.requests.length, 1)
    const overview = await manager.overview(library.id)
    assert.equal(overview.sources[0].status, 'compiled')
  } finally {
    await env.cleanup()
  }
})

test('a failed compile becomes an error item, retry works, and records stay consistent', async () => {
  let shouldFail = true
  const env = await makeManager({
    failOn: () => (shouldFail ? '模拟模型错误' : ''),
  })
  const { manager, gateway } = env
  try {
    const { library } = await manager.createLibrary({ name: '失败库', processingMode: 'immediate' })
    await manager.updateLibraryConfig(library.id, { idleMinutes: 0 })
    const added = await manager.addSource(library.id, { title: '会失败的文章', text: SOURCE_1 })
    await waitFor(async () => {
      const overview = await manager.overview(library.id)
      const s = overview.sources.find((item) => item.id === added.sourceId)
      return s && s.status === 'error'
    })
    let overview = await manager.overview(library.id)
    assert.match(overview.sources[0].error, /模拟模型错误/)
    assert.equal(overview.counts.errors, 1)
    assert.equal(overview.counts.drafts, 0)

    shouldFail = false
    await manager.retrySource(library.id, added.sourceId)
    await waitCompiled(manager, library.id, 1)
    overview = await manager.overview(library.id)
    assert.equal(overview.counts.errors, 0)
    assert.equal(overview.counts.pages, 1)
    assert.equal(gateway.requests.length, 2)
  } finally {
    await env.cleanup()
  }
})

test('compile updates an existing related page, unions sources, and keeps both versions in history', async () => {
  let firstSourceId = ''
  const env = await makeManager({
    plan: (req, index) => {
      const sid = /- sourceId：([^\n]+)/.exec(req.prompt)?.[1]?.trim()
      const title = /- 标题：([^\n]+)/.exec(req.prompt)?.[1]?.trim()
      if (index === 0) firstSourceId = sid
      const pageBody =
        index === 0
          ? `# LLM Wiki\n\n第一版：概念说明。依据 [[sources/${sid}]]。\n`
          : `# LLM Wiki\n\n第一版：概念说明。依据 [[sources/${firstSourceId}]]。\n\n第二版：补充来自第二份资料 [[sources/${sid}]]，旧说法保留。\n`
      return {
        summary: `编译《${title}》并更新概念页`,
        pages: [
          {
            path: `sources/${sid}`,
            title,
            type: 'source',
            summary: `来源《${title}》`,
            body: `# ${title}\n\n来源摘要。[[sources/${sid}]]\n`,
          },
          {
            path: 'concepts/llm-wiki',
            title: 'LLM Wiki',
            type: 'concept',
            summary: '把资料编译为可链接知识页的模式',
            aliases: ['LLM 维基'],
            tags: ['方法'],
            body: pageBody,
          },
        ],
      }
    },
  })
  const { manager, gateway } = env
  try {
    const { library } = await manager.createLibrary({ name: '更新已有页', processingMode: 'immediate' })
    await manager.updateLibraryConfig(library.id, { idleMinutes: 0 })
    const first = await manager.addSource(library.id, {
      title: '第一份 LLM Wiki 资料',
      text: '# 第一份\n\nLLM Wiki 把资料编译成链接页面。\n',
    })
    await waitCompiled(manager, library.id, 1)
    const concept1 = await manager.readPage(library.id, 'concepts/llm-wiki')
    assert.equal(concept1.page.title, 'LLM Wiki')
    assert.match(concept1.page.body, /第一版/)
    assert.deepEqual(concept1.page.sources, [first.sourceId])

    const second = await manager.addSource(library.id, {
      title: '第二份 LLM Wiki 资料',
      text: '# 第二份\n\nLLM Wiki 还要保留旧说法，补上来源与版本。\n',
    })
    await waitCompiled(manager, library.id, 2)
    assert.equal(gateway.requests.length, 2)
    const concept2 = await manager.pageDetails(library.id, 'concepts/llm-wiki')
    assert.match(concept2.page.body, /第一版/)
    assert.match(concept2.page.body, /第二版/)
    assert.match(concept2.page.body, new RegExp(second.sourceId))
    assert.deepEqual([...concept2.page.sources].sort(), [first.sourceId, second.sourceId].sort())
    assert.equal(concept2.page.status, 'draft')
    assert.ok(concept2.history.length >= 2)
    assert.deepEqual(concept2.page.aliases, ['LLM 维基'])
    assert.deepEqual(concept2.page.tags, ['方法'])

    const changes = await manager.listChangesets(library.id)
    const latest = await manager.getChangeset(library.id, changes[0].id)
    assert.ok(latest.pages.some((p) => p.path === 'concepts/llm-wiki'))
    assert.ok(latest.pages.some((p) => p.path === `sources/${second.sourceId}`))
    assert.equal((latest.warnings || []).length, 0)
  } finally {
    await env.cleanup()
  }
})

test('remove from registry keeps files, and open-existing re-registers the same folder', async () => {
  const env = await makeManager()
  const { manager } = env
  try {
    const { library } = await manager.createLibrary({ name: '可重新打开的库', processingMode: 'batch' })
    await manager.addSource(library.id, { title: '保留的资料', text: SOURCE_1 })
    await manager.removeLibrary(library.id)
    assert.equal(manager.registry().length, 0)
    assert.equal(manager.state.activeLibraryId, null)
    assert.ok((await fs.stat(path.join(library.path, 'raw'))).isDirectory(), 'removing from registry must not delete files')
    assert.ok((await fs.stat(path.join(library.path, 'SCHEMA.md'))).isFile())

    // A different registry can open the folder in place and sees its contents.
    const { WikiManager } = await import('../lib/manager.js')
    const other = new WikiManager({
      stateFile: path.join(env.dir, 'state2', 'llm-wiki.json'),
      defaultRoot: path.join(env.dir, 'DSH-Wiki-2'),
      gateway: env.gateway,
    })
    await other.init()
    try {
      const opened = await other.openLibrary({ dir: library.path, name: '重新打开' })
      assert.equal(opened.library.name, '重新打开')
      const overview = await other.overview(opened.library.id)
      assert.equal(overview.counts.sources, 1)
      assert.equal(overview.sources[0].status, 'pending')
      await assert.rejects(() => other.openLibrary({ dir: path.join(env.dir, 'not-a-library') }))
    } finally {
      other.dispose()
    }
  } finally {
    await env.cleanup()
  }
})

test('per-session retrieval switch: default on, override wins, plugin default applies to untouched sessions, persists', async () => {
  const env = await makeManager()
  const { manager } = env
  try {
    const { library } = await manager.createLibrary({ name: '检索开关库', processingMode: 'batch' })
    assert.equal(manager.getSettings().retrievalDefault, true)
    assert.equal(manager.isRetrievalEnabled('session-a'), true)
    assert.equal(manager.isRetrievalEnabled('session-b'), true)

    let a = await manager.setSessionRetrieval('session-a', false)
    assert.deepEqual(
      { enabled: a.enabled, isOverride: a.isOverride, defaultEnabled: a.defaultEnabled, libraryId: a.library.id },
      { enabled: false, isOverride: true, defaultEnabled: true, libraryId: library.id },
    )
    assert.equal(manager.isRetrievalEnabled('session-a'), false)
    assert.equal(manager.isRetrievalEnabled('session-b'), true)

    // Changing the plugin-page default affects sessions without a manual switch.
    const settings = await manager.updateSettings({ retrievalDefault: false })
    assert.equal(settings.retrievalDefault, false)
    assert.equal(manager.isRetrievalEnabled('session-b'), false)
    assert.equal(manager.isRetrievalEnabled('session-c'), false)
    // A previously set explicit on keeps its override.
    await manager.setSessionRetrieval('session-a', true)
    assert.equal(manager.isRetrievalEnabled('session-a'), true)
    assert.equal(manager.isRetrievalEnabled('session-b'), false)
    const b = manager.getSessionRetrieval('session-b')
    assert.equal(b.isOverride, false)
    assert.equal(b.enabled, false)
    await assert.rejects(() => manager.setSessionRetrieval('', true), (error) => error.code === 'VALIDATION')

    manager.dispose()
    const { WikiManager } = await import('../lib/manager.js')
    const manager2 = new WikiManager({
      stateFile: path.join(env.dir, 'state', 'llm-wiki.json'),
      defaultRoot: path.join(env.dir, 'DSH-Wiki'),
      gateway: env.gateway,
    })
    await manager2.init()
    try {
      assert.equal(manager2.getSettings().retrievalDefault, false)
      assert.equal(manager2.isRetrievalEnabled('session-a'), true)
      assert.equal(manager2.isRetrievalEnabled('session-b'), false)
      assert.equal(manager2.isRetrievalEnabled('brand-new-session'), false)
    } finally {
      manager2.dispose()
    }
  } finally {
    await env.cleanup()
  }
})

test('old injectPointer setting migrates to the new retrieval default without losing value', async () => {
  const env = await makeManager()
  try {
    const stateFile = path.join(env.dir, 'legacy-state.json')
    await fs.writeFile(
      stateFile,
      JSON.stringify({
        version: 1,
        libraries: [],
        activeLibraryId: null,
        settings: { modelMode: 'auto', provider: '', model: '', injectPointer: false },
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
      'utf8',
    )
    const { WikiManager } = await import('../lib/manager.js')
    const manager = new WikiManager({
      stateFile,
      defaultRoot: path.join(env.dir, 'DSH-Wiki'),
      gateway: env.gateway,
    })
    await manager.init()
    try {
      assert.equal(manager.getSettings().retrievalDefault, false)
      assert.equal('injectPointer' in manager.getSettings(), false)
      const saved = JSON.parse(await fs.readFile(stateFile, 'utf8'))
      assert.equal(saved.settings.retrievalDefault, false)
      assert.equal('injectPointer' in saved.settings, false)
    } finally {
      manager.dispose()
    }
  } finally {
    await env.cleanup()
  }
})
