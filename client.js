/**
 * dsh-llm-wiki — browser half.
 *
 * Registers a left-sidebar entry and one independent page: library switcher,
 * home/queue dashboard, inbox, page browser + reader/editor, change history
 * with diffs and undo, health check, and settings (processing mode + model
 * selection synced with DSH). All data comes from same-origin
 * /api/llm-wiki/* routes served by this package's Host half.
 */
window.__ModuleLoader__.load({
  id: 'dsh-llm-wiki',
  factory(require) {
    'use strict'
    var React = require('react')
    var h = React.createElement
    var useState = React.useState
    var useEffect = React.useEffect
    var useMemo = React.useMemo
    var useRef = React.useRef

    var API = '/api/llm-wiki'
    var ctxRef = null

    // ───────────────────────── i18n ─────────────────────────
    function isZh() {
      try {
        if (ctxRef && ctxRef.locale && typeof ctxRef.locale.getLocale === 'function') {
          var snapshot = ctxRef.locale.getLocale()
          if (snapshot && snapshot.active) return /^zh/i.test(snapshot.active)
        }
      } catch (error) {
        /* fall through to document language */
      }
      var lang = typeof document !== 'undefined' && document.documentElement ? document.documentElement.lang : ''
      return !lang || /^zh/i.test(lang)
    }
    function T(zh, en) {
      return isZh() ? zh : en
    }

    // ───────────────────────── API helpers ─────────────────────────
    function request(pathname, options) {
      return fetch(API + pathname, options).then(function (response) {
        return response
          .json()
          .catch(function () {
            return { ok: false, error: 'HTTP ' + response.status }
          })
          .then(function (data) {
            if (!response.ok || !data || data.ok === false) {
              var err = new Error((data && data.error) || 'HTTP ' + response.status)
              err.code = data && data.code ? data.code : 'ERROR'
              err.status = response.status
              throw err
            }
            return data
          })
      })
    }
    function api(pathname, body, method) {
      var options = { method: method || (body ? 'POST' : 'GET'), headers: {} }
      if (body) {
        options.headers['content-type'] = 'application/json'
        options.body = JSON.stringify(body)
      }
      return request(pathname, options)
    }
    function getApi(pathname, params) {
      var parts = []
      var source = params || {}
      for (var key in source) {
        if (!Object.prototype.hasOwnProperty.call(source, key)) continue
        var value = source[key]
        if (value === undefined || value === null || value === '') continue
        parts.push(encodeURIComponent(key) + '=' + encodeURIComponent(String(value)))
      }
      return request(pathname + (parts.length ? '?' + parts.join('&') : ''), { method: 'GET' })
    }
    function errText(error) {
      return String((error && error.message) || error || T('操作失败', 'Something went wrong'))
    }

    // ───────────────────────── formatting ─────────────────────────
    function fmtTime(iso) {
      if (!iso) return ''
      var d = new Date(iso)
      if (isNaN(d.getTime())) return String(iso)
      try {
        return d.toLocaleString(isZh() ? 'zh-CN' : 'en-US', {
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
        })
      } catch (error) {
        return String(iso).slice(0, 16).replace('T', ' ')
      }
    }
    function fmtClock(iso) {
      if (!iso) return ''
      var d = new Date(iso)
      if (isNaN(d.getTime())) return ''
      try {
        return d.toLocaleTimeString(isZh() ? 'zh-CN' : 'en-US', { hour: '2-digit', minute: '2-digit' })
      } catch (error) {
        return ''
      }
    }
    function humanCount(n) {
      var value = Number(n) || 0
      if (value >= 10000) return (value / 10000).toFixed(1) + 'w'
      if (value >= 1000) return (value / 1000).toFixed(1) + 'k'
      return String(value)
    }
    var TYPE_LABEL = {
      source: { zh: '来源', en: 'Source' },
      entity: { zh: '实体', en: 'Entity' },
      concept: { zh: '概念', en: 'Concept' },
      synthesis: { zh: '综合', en: 'Synthesis' },
      map: { zh: '地图', en: 'Map' },
    }
    function typeText(type) {
      var entry = TYPE_LABEL[type]
      return entry ? T(entry.zh, entry.en) : String(type || '')
    }
    var STATUS_LABEL = {
      draft: { zh: '草稿', en: 'Draft' },
      reviewed: { zh: '已审阅', en: 'Reviewed' },
      archived: { zh: '已归档', en: 'Archived' },
    }
    function statusText(status) {
      var entry = STATUS_LABEL[status]
      return entry ? T(entry.zh, entry.en) : String(status || '')
    }
    var SOURCE_STATUS = {
      pending: { zh: '待编译', en: 'Pending' },
      queued: { zh: '已排队', en: 'Queued' },
      compiling: { zh: '编译中', en: 'Compiling' },
      compiled: { zh: '已编译', en: 'Compiled' },
      error: { zh: '需处理', en: 'Needs attention' },
    }
    function sourceStatusText(status) {
      var entry = SOURCE_STATUS[status]
      return entry ? T(entry.zh, entry.en) : String(status || '')
    }
    var KIND_LABEL = {
      compile: { zh: '编译', en: 'Compile' },
      edit: { zh: '人工编辑', en: 'Edit' },
      review: { zh: '审阅', en: 'Review' },
      restore: { zh: '恢复版本', en: 'Restore' },
      revert: { zh: '撤销变更', en: 'Revert' },
      write: { zh: '写入页面', en: 'Write' },
    }
    function kindText(kind) {
      var entry = KIND_LABEL[kind]
      return entry ? T(entry.zh, entry.en) : String(kind || '')
    }
    function modeText(mode) {
      return mode === 'batch' ? T('批量闲时', 'Batch · idle') : T('即时处理', 'Immediate')
    }
    function kindTone(kind) {
      if (kind === 'compile') return 'brand'
      if (kind === 'revert' || kind === 'restore') return 'warn'
      if (kind === 'write') return 'muted'
      return 'muted'
    }
    function sourceTone(status) {
      if (status === 'compiled') return 'success'
      if (status === 'error') return 'warn'
      if (status === 'compiling') return 'warn'
      if (status === 'queued') return 'brand'
      return 'muted'
    }

    // ───────────────────────── small view primitives ─────────────────────────
    function Btn(props) {
      var variant = props.variant || 'default'
      var cls = 'lw-btn'
      if (variant === 'primary') cls += ' lw-btn-primary'
      else if (variant === 'danger') cls += ' lw-btn-danger'
      else if (variant === 'ghost') cls += ' lw-btn-ghost'
      if (props.small) cls += ' lw-btn-small'
      if (props.className) cls += ' ' + props.className
      return h(
        'button',
        {
          type: props.type || 'button',
          className: cls,
          disabled: Boolean(props.disabled),
          onClick: props.onClick,
          title: props.title,
          'aria-label': props['aria-label'],
        },
        props.children,
      )
    }
    function Pill(props) {
      return h('span', { className: 'lw-pill lw-pill-' + (props.tone || 'muted') }, props.children)
    }
    function Notice(props) {
      return h('div', { className: 'lw-notice lw-notice-' + (props.kind || 'info'), role: props.kind === 'error' ? 'alert' : 'status' }, props.children)
    }
    function Spinner(props) {
      return h('span', { className: 'lw-spinner' + (props.small ? ' lw-spinner-small' : ''), 'aria-hidden': true })
    }
    function LoadingBlock(props) {
      return h('div', { className: 'lw-loading' }, h(Spinner), h('span', null, props.text || T('加载中…', 'Loading…')))
    }
    function EmptyBlock(props) {
      return h(
        'div',
        { className: 'lw-empty' },
        props.icon ? h('div', { className: 'lw-empty-icon' }, props.icon) : null,
        h('div', { className: 'lw-empty-title' }, props.title),
        props.hint ? h('div', { className: 'lw-empty-hint' }, props.hint) : null,
        props.children ? h('div', { className: 'lw-empty-actions' }, props.children) : null,
      )
    }

    // ───────────────────────── icons ─────────────────────────
    function WikiGlyph(props) {
      var s = props && props.size ? props.size : 20
      return h(
        'svg',
        {
          width: s,
          height: s,
          viewBox: '0 0 24 24',
          fill: 'none',
          stroke: 'currentColor',
          strokeWidth: 1.7,
          strokeLinecap: 'round',
          strokeLinejoin: 'round',
          'aria-hidden': true,
        },
        h('rect', { key: 'a', x: 3.5, y: 3.5, width: 11, height: 15, rx: 2.2, opacity: 0.55 }),
        h('rect', { key: 'b', x: 7.5, y: 5.8, width: 12, height: 15, rx: 2.2, fill: 'var(--dsw-alias-bg-base, transparent)' }),
        h('path', { key: 'c', d: 'M10.8 10.5h6M10.8 13.6h4.2' }),
        h('circle', { key: 'd', cx: 17.8, cy: 18.4, r: 2.6, fill: 'var(--dsw-alias-brand-primary, currentColor)', stroke: 'none' }),
        h('path', { key: 'e', d: 'M16.8 18.4h2M17.8 17.4v2', stroke: '#fff', strokeWidth: 1.15 }),
      )
    }
    function SidebarIcon(props) {
      var size = props && typeof props.size === 'number' ? props.size : 20
      return h(
        'span',
        {
          className: 'lw-side-ico' + (props && props.active ? ' active' : ''),
          style: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center', color: 'currentColor' },
        },
        h(WikiGlyph, { size: size }),
      )
    }

    // ───────────────────────── Markdown rendering (safe, React text only) ─────────────────────────
    function renderInline(text, keyPrefix, resolveLink, onOpenWikiLink) {
      var s = String(text == null ? '' : text)
      var tokenRe = /(\[\[[^\[\]\n]+\]\]|`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\([^)\n]+\))/g
      var out = []
      var last = 0
      var m
      var k = 0
      while ((m = tokenRe.exec(s))) {
        if (m.index > last) out.push(s.slice(last, m.index))
        var tok = m[0]
        k += 1
        var key = keyPrefix + '-i' + k
        if (tok.indexOf('[[') === 0) {
          var inner = tok.slice(2, -2)
          var bar = inner.indexOf('|')
          var target = (bar >= 0 ? inner.slice(0, bar) : inner).split('#')[0].trim()
          var label = bar >= 0 ? inner.slice(bar + 1) : target.replace(/\.md$/i, '').split('/').pop()
          out.push(
            h(
              'button',
              {
                key: key,
                type: 'button',
                className: 'lw-wikilink',
                title: '[[' + target + ']]',
                onClick: (function (t) {
                  return function (event) {
                    event.preventDefault()
                    if (onOpenWikiLink) onOpenWikiLink(t)
                  }
                })(target),
              },
              label || target,
            ),
          )
        } else if (tok[0] === '`') {
          out.push(h('code', { key: key, className: 'lw-inline-code' }, tok.slice(1, -1)))
        } else if (tok.indexOf('**') === 0) {
          out.push(h('strong', { key: key }, tok.slice(2, -2)))
        } else {
          var md = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(tok)
          if (md) {
            var href = md[2].trim()
            if (/^https?:\/\//i.test(href)) {
              out.push(
                h('a', { key: key, className: 'lw-link', href: href, target: '_blank', rel: 'noreferrer noopener' }, md[1]),
              )
            } else {
              out.push(md[1])
            }
          } else {
            out.push(tok)
          }
        }
        last = tokenRe.lastIndex
      }
      if (last < s.length) out.push(s.slice(last))
      return out
    }

    function MarkdownView(props) {
      var text = String(props.text == null ? '' : props.text).replace(/\r\n/g, '\n')
      var lines = text.split('\n')
      var blocks = []
      var i = 0
      var key = 0
      function nextKey() {
        key += 1
        return 'md-' + key
      }
      while (i < lines.length) {
        var line = lines[i]
        if (/^\s*$/.test(line)) {
          i += 1
          continue
        }
        if (/^```/.test(line)) {
          var lang = line.slice(3).trim()
          i += 1
          var codeLines = []
          while (i < lines.length && !/^```/.test(lines[i])) {
            codeLines.push(lines[i])
            i += 1
          }
          i += 1
          blocks.push(h('pre', { key: nextKey(), className: 'lw-code' }, h('code', null, codeLines.join('\n'))))
          continue
        }
        var hm = /^(#{1,6})\s+(.*)$/.exec(line)
        if (hm) {
          var level = Math.min(hm[1].length, 4)
          blocks.push(
            h(
              'h' + level,
              { key: nextKey(), className: 'lw-md-h lw-md-h' + level },
              renderInline(hm[2], 'h' + level + '-' + key, props.resolveLink, props.onOpenWikiLink),
            ),
          )
          i += 1
          continue
        }
        if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
          blocks.push(h('hr', { key: nextKey(), className: 'lw-md-hr' }))
          i += 1
          continue
        }
        if (/^\s*>/.test(line)) {
          var quoteLines = []
          while (i < lines.length && /^\s*>/.test(lines[i])) {
            quoteLines.push(lines[i].replace(/^\s*>\s?/, ''))
            i += 1
          }
          blocks.push(
            h(
              'blockquote',
              { key: nextKey(), className: 'lw-md-quote' },
              renderInline(quoteLines.join('\n'), 'q-' + key, props.resolveLink, props.onOpenWikiLink),
            ),
          )
          continue
        }
        if (line.indexOf('|') >= 0 && i + 1 < lines.length && /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(lines[i + 1])) {
          var parseRow = function (row) {
            return row
              .trim()
              .replace(/^\|/, '')
              .replace(/\|$/, '')
              .split('|')
              .map(function (cell) { return cell.trim() })
          }
          var headers = parseRow(line)
          i += 2
          var tableRows = []
          while (i < lines.length && !/^\s*$/.test(lines[i]) && lines[i].indexOf('|') >= 0) {
            tableRows.push(parseRow(lines[i]))
            i += 1
          }
          var tableKey = nextKey()
          blocks.push(
            h(
              'div',
              { key: tableKey, className: 'lw-table-wrap' },
              h(
                'table',
                { className: 'lw-md-table' },
                h(
                  'thead',
                  null,
                  h(
                    'tr',
                    null,
                    headers.map(function (cell, ci) {
                      return h('th', { key: ci }, renderInline(cell, tableKey + '-th-' + ci, props.resolveLink, props.onOpenWikiLink))
                    }),
                  ),
                ),
                h(
                  'tbody',
                  null,
                  tableRows.map(function (row, ri) {
                    return h(
                      'tr',
                      { key: ri },
                      headers.map(function (_, ci) {
                        return h('td', { key: ci }, renderInline(row[ci] || '', tableKey + '-td-' + ri + '-' + ci, props.resolveLink, props.onOpenWikiLink))
                      }),
                    )
                  }),
                ),
              ),
            ),
          )
          continue
        }
        var listMatch = /^\s*([-*+]|\d+\.)\s+/.exec(line)
        if (listMatch) {
          var ordered = /\d/.test(listMatch[1])
          var items = []
          while (i < lines.length && /^\s*([-*+]|\d+\.)\s+/.test(lines[i])) {
            items.push(lines[i].replace(/^\s*([-*+]|\d+\.)\s+/, ''))
            i += 1
          }
          blocks.push(
            h(
              ordered ? 'ol' : 'ul',
              { key: nextKey(), className: 'lw-md-list' },
              items.map(function (item, j) {
                return h('li', { key: j }, renderInline(item, 'li-' + key + '-' + j, props.resolveLink, props.onOpenWikiLink))
              }),
            ),
          )
          continue
        }
        var para = []
        while (
          i < lines.length &&
          !/^\s*$/.test(lines[i]) &&
          !/^#{1,6}\s/.test(lines[i]) &&
          !/^```/.test(lines[i]) &&
          !/^\s*>/.test(lines[i]) &&
          !/^\s*([-*+]|\d+\.)\s+/.test(lines[i])
        ) {
          para.push(lines[i])
          i += 1
        }
        blocks.push(
          h(
            'p',
            { key: nextKey(), className: 'lw-md-p' },
            renderInline(para.join('\n'), 'p-' + key, props.resolveLink, props.onOpenWikiLink),
          ),
        )
      }
      return h('div', { className: 'lw-md' + (props.className ? ' ' + props.className : '') }, blocks)
    }

    // ───────────────────────── Modal ─────────────────────────
    function Modal(props) {
      useEffect(
        function () {
          function onKey(event) {
            if (event.key === 'Escape') {
              event.stopPropagation()
              props.onClose()
            }
          }
          document.addEventListener('keydown', onKey)
          return function () {
            document.removeEventListener('keydown', onKey)
          }
        },
        [props.onClose],
      )
      return h(
        'div',
        {
          className: 'lw-modal-backdrop',
          onMouseDown: function (event) {
            if (event.target === event.currentTarget) props.onClose()
          },
        },
        h(
          'div',
          {
            className: 'lw-modal' + (props.wide ? ' lw-modal-wide' : ''),
            role: 'dialog',
            'aria-modal': 'true',
            'aria-label': props.title,
          },
          h(
            'div',
            { className: 'lw-modal-head' },
            h('h2', null, props.title),
            h(
              'button',
              { type: 'button', className: 'lw-icon-btn', onClick: props.onClose, 'aria-label': T('关闭', 'Close'), title: T('关闭', 'Close') },
              '×',
            ),
          ),
          h('div', { className: 'lw-modal-body' }, props.children),
          props.footer ? h('div', { className: 'lw-modal-foot' }, props.footer) : null,
        ),
      )
    }

    // ───────────────────────── Empty setup (no available library) ─────────────────────────
    function EmptySetup(props) {
      var info = props.info || { libraries: [] }
      var [name, setName] = useState(T('我的知识库', 'My knowledge base'))
      var [dir, setDir] = useState('')
      var [mode, setMode] = useState('immediate')
      var [openDir, setOpenDir] = useState('')
      var [tab, setTab] = useState('create')
      var [busy, setBusy] = useState(false)
      var [error, setError] = useState('')

      async function create(event) {
        if (event) event.preventDefault()
        setBusy(true)
        setError('')
        try {
          var result = await api('/libraries', {
            name: name.trim() || T('我的知识库', 'My knowledge base'),
            dir: dir.trim() || undefined,
            processingMode: mode,
          })
          setBusy(false)
          if (props.onDone) props.onDone(result)
        } catch (err) {
          setBusy(false)
          setError(errText(err))
        }
      }
      async function openExisting(event) {
        if (event) event.preventDefault()
        setBusy(true)
        setError('')
        try {
          var result = await api('/libraries/open', { dir: openDir.trim() })
          setBusy(false)
          if (props.onDone) props.onDone(result)
        } catch (err) {
          setBusy(false)
          setError(errText(err))
        }
      }

      var broken = (info.libraries || []).filter(function (item) {
        return !item.available
      })

      return h(
        'div',
        { className: 'lw-setup-wrap' },
        h(
          'div',
          { className: 'lw-setup' },
          h(
            'div',
            { className: 'lw-setup-hero' },
            h('div', { className: 'lw-setup-mark' }, h(WikiGlyph, { size: 30 })),
            h('h1', null, T('把读过的东西，变成用得上的知识', 'Turn what you read into knowledge you can reuse')),
            h(
              'p',
              null,
              T(
                'DSH 本地知识库 · LLM Wiki 模式：资料只进不改，Agent 把来源编译成互相链接、带出处和版本历史的知识页；文件夹就是你的库，离开 DSH 也能用 Obsidian 或编辑器打开。',
                'A local LLM Wiki for DSH: sources stay immutable, an agent compiles them into linked, cited, versioned pages. The folder is the library and stays usable in Obsidian or any editor.',
              ),
            ),
          ),
          broken.length
            ? h(
                Notice,
                { kind: 'warn' },
                T('以下已登记的知识库目录当前不可用：', 'These registered library folders are unavailable: ') +
                  broken.map(function (b) { return b.path }).join('；'),
              )
            : null,
          props.canCancel
            ? h('div', { className: 'lw-setup-cancel' }, h(Btn, { variant: 'ghost', onClick: props.onCancel }, T('← 返回知识库', '← Back to knowledge base')))
            : null,
          h(
            'div',
            { className: 'lw-setup-tabs' },
            h('button', { type: 'button', className: tab === 'create' ? 'on' : '', onClick: function () { setTab('create'); setError('') } }, T('新建知识库', 'Create a library')),
            h('button', { type: 'button', className: tab === 'open' ? 'on' : '', onClick: function () { setTab('open'); setError('') } }, T('打开已有文件夹', 'Open an existing folder')),
          ),
          error ? h(Notice, { kind: 'error' }, error) : null,
          tab === 'create'
            ? h(
                'form',
                { className: 'lw-setup-card', onSubmit: create },
                h('label', { className: 'lw-field' }, h('span', null, T('名称', 'Name')), h('input', { className: 'lw-input', value: name, onChange: function (e) { setName(e.target.value) }, maxLength: 80, placeholder: T('例如：我的知识库', 'e.g. My knowledge base') })),
                h('label', { className: 'lw-field' }, h('span', null, T('保存位置（可选）', 'Location (optional)')), h('input', { className: 'lw-input', value: dir, onChange: function (e) { setDir(e.target.value) }, placeholder: T('留空 = 主目录下的 DSH-Wiki／库名；也可填绝对路径', 'Empty = ~/DSH-Wiki/<name>; or an absolute folder path') }), h('small', null, T('原件、知识页和版本历史都会写进这个文件夹。', 'Originals, pages and version history are stored in this folder.'))),
                h('div', { className: 'lw-field' }, h('span', null, T('新资料的处理时机', 'Processing timing for new material')),
                  h(
                    'div',
                    { className: 'lw-choice-grid' },
                    h(
                      'button',
                      { type: 'button', className: 'lw-choice' + (mode === 'immediate' ? ' on' : ''), onClick: function () { setMode('immediate') } },
                      h('b', null, T('即时处理', 'Immediate')),
                      h('span', null, T('读到一篇存一篇：上传后自动入队并编译。', 'Upload one, compile one: auto-queued after upload.')),
                    ),
                    h(
                      'button',
                      { type: 'button', className: 'lw-choice' + (mode === 'batch' ? ' on' : ''), onClick: function () { setMode('batch') } },
                      h('b', null, T('批量闲时', 'Batch · idle')),
                      h('span', null, T('一次攒一批：先入库，点「批量编译」后等 DSH 闲时自动处理。', 'Collect a batch, approve it, and let DSH compile it when idle.')),
                    ),
                  ),
                  h('small', null, T('之后可在「设置 → 处理时机」或「＋ 收资料」里随时切换；只影响之后上传的资料。', 'Change it later in Settings → Processing or from the add-material dialog. Existing items keep their flow.')),
                ),
                h('div', { className: 'lw-setup-actions' }, h(Btn, { variant: 'primary', type: 'submit', disabled: busy }, busy ? T('正在创建…', 'Creating…') : T('创建知识库', 'Create knowledge base'))),
                h('p', { className: 'lw-fineprint' }, T('本地保存 ≠ 全程离线：编译时会把相关资料发给 DSH 当前配置的模型提供方。库文件不会上传到别处。', 'Local storage is not the same as offline processing: relevant text is sent to the model provider configured in DSH. Library files are not uploaded anywhere else.')),
              )
            : h(
                'form',
                { className: 'lw-setup-card', onSubmit: openExisting },
                h('label', { className: 'lw-field' }, h('span', null, T('已有知识库文件夹的路径', 'Path of an existing library folder')), h('input', { className: 'lw-input', value: openDir, onChange: function (e) { setOpenDir(e.target.value) }, placeholder: T('例如：C:\\Users\\你\\DSH-Wiki\\我的知识库', 'e.g. C:\\Users\\you\\DSH-Wiki\\my-wiki') }), h('small', null, T('需要是知识库插件创建的文件夹（包含 .wiki/config.json）。打开只会登记这个文件夹，不会移动文件。', 'Must be a folder created by this plugin (it contains .wiki/config.json). Opening registers it in place; files are never moved.'))),
                h('div', { className: 'lw-setup-actions' }, h(Btn, { variant: 'primary', type: 'submit', disabled: busy || !openDir.trim() }, busy ? T('正在打开…', 'Opening…') : T('打开已有文件夹', 'Open existing folder'))),
              ),
        ),
      )
    }

    // ───────────────────────── Add source modal ─────────────────────────
    function AddSourceModal(props) {
      var library = props.library
      var versionOf = props.versionOf || null
      var [tab, setTab] = useState('file')
      var [title, setTitle] = useState('')
      var [text, setText] = useState('')
      var [fileName, setFileName] = useState('')
      var [dragOver, setDragOver] = useState(false)
      var [busy, setBusy] = useState(false)
      var [error, setError] = useState('')
      var fileRef = useRef(null)

      function readFile(file) {
        if (!file) return
        setError('')
        if (file.size > 2 * 1024 * 1024) {
          setError(T('这个文件超过 2 MB 的收资料上限，请拆分或裁剪后再试。', 'This file is over the 2 MB input limit; split or trim it first.'))
          return
        }
        var lower = String(file.name || '').toLowerCase()
        if (!/\.(md|markdown|txt)$/.test(lower)) {
          setError(T('v0.1 只支持 Markdown（.md/.markdown）和纯文本（.txt）文件。', 'This version accepts only Markdown (.md/.markdown) and plain text (.txt) files.'))
          return
        }
        file.text().then(function (value) {
          setText(value)
          setFileName(file.name)
          setTab('file')
          if (!versionOf && !title.trim()) setTitle(file.name.replace(/\.(md|markdown|txt)$/i, ''))
        }).catch(function (err) {
          setError(errText(err))
        })
      }

      async function submit(event) {
        if (event) event.preventDefault()
        if (!text.trim()) {
          setError(T('请先选择文件或粘贴文字。', 'Choose a file or paste some text first.'))
          return
        }
        setBusy(true)
        setError('')
        try {
          var result
          if (versionOf) {
            result = await api('/sources/add-version', {
              libraryId: library.id,
              sourceId: versionOf.id,
              text: text,
              fileName: fileName || undefined,
              title: title.trim() || undefined,
            })
          } else {
            result = await api('/sources/add', {
              libraryId: library.id,
              title: title.trim() || undefined,
              text: text,
              fileName: fileName || undefined,
            })
          }
          setBusy(false)
          if (props.onAdded) props.onAdded(result)
          props.onClose()
        } catch (err) {
          setBusy(false)
          setError(errText(err))
        }
      }

      return h(
        Modal,
        {
          title: versionOf ? T('上传新版本：', 'Upload a new version: ') + versionOf.title : T('收资料', 'Add material'),
          onClose: props.onClose,
          wide: true,
        },
        h(
          'form',
          { className: 'lw-form', onSubmit: submit },
          versionOf
            ? h(Notice, { kind: 'info' }, T('新版本会保存为 v', 'The new version is stored as v') + '…' + T('，旧版本与旧引用保持不变；编译后来源页会标注新依据。', '; old versions and citations stay intact. After compiling, the source page records the new citation version.'))
            : h(
                'div',
                { className: 'lw-tabs' },
                h('button', { type: 'button', className: tab === 'file' ? 'on' : '', onClick: function () { setTab('file') } }, T('文件', 'File')),
                h('button', { type: 'button', className: tab === 'text' ? 'on' : '', onClick: function () { setTab('text') } }, T('粘贴文字', 'Paste text')),
              ),
          versionOf
            ? h('div', { className: 'lw-tabs' },
                h('button', { type: 'button', className: tab === 'file' ? 'on' : '', onClick: function () { setTab('file') } }, T('文件', 'File')),
                h('button', { type: 'button', className: tab === 'text' ? 'on' : '', onClick: function () { setTab('text') } }, T('粘贴文字', 'Paste text')))
            : null,
          !versionOf
            ? h('label', { className: 'lw-field' }, h('span', null, T('标题（可选）', 'Title (optional)')), h('input', { className: 'lw-input', value: title, onChange: function (e) { setTitle(e.target.value) }, maxLength: 160, placeholder: T('留空则用文件名或第一行文字', 'Empty = filename or first line') }))
            : null,
          tab === 'file'
            ? h(
                'div',
                {
                  className: 'lw-drop' + (dragOver ? ' over' : ''),
                  onDragOver: function (event) { event.preventDefault(); setDragOver(true) },
                  onDragLeave: function () { setDragOver(false) },
                  onDrop: function (event) { event.preventDefault(); setDragOver(false); var f = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0]; if (f) readFile(f) },
                  onClick: function () { if (fileRef.current) fileRef.current.click() },
                  role: 'button',
                  tabIndex: 0,
                  onKeyDown: function (event) { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); if (fileRef.current) fileRef.current.click() } },
                },
                h('input', { ref: fileRef, type: 'file', accept: '.md,.markdown,.txt,text/markdown,text/plain', style: { display: 'none' }, onChange: function (event) { readFile(event.target.files && event.target.files[0]); event.target.value = '' } }),
                h('b', null, fileName ? fileName : T('把 Markdown / TXT 拖到这里，或点击选择文件', 'Drop a Markdown / TXT file here, or click to choose')),
                h('span', null, text ? T('已读取 ', 'Loaded ') + humanCount(text.length) + T(' 字符', ' characters') : T('也支持粘贴文字（切到「粘贴文字」）', 'You can also paste text in the next tab')),
              )
            : h('label', { className: 'lw-field' }, h('span', null, T('文字内容', 'Text content')), h('textarea', { className: 'lw-textarea lw-textarea-tall', value: text, onChange: function (e) { setText(e.target.value); setFileName('') }, placeholder: T('把文章、笔记或摘要粘贴到这里…', 'Paste an article, note or summary here…') })),
          !versionOf && versionOf == null && text && fileName
            ? h('p', { className: 'lw-fineprint' }, T('文件 ', 'File ') + fileName + ' · ' + humanTextSize(text.length) + T('。原文会原样保存在 raw/ 中。', '. The original is preserved under raw/.'))
            : null,
          error ? h(Notice, { kind: 'error' }, error) : null,
          h(
            'div',
            { className: 'lw-form-actions' },
            h(Btn, { variant: 'ghost', onClick: props.onClose }, T('取消', 'Cancel')),
            h(Btn, { variant: 'primary', type: 'submit', disabled: busy || !text.trim() }, busy ? T('正在存入…', 'Saving…') : versionOf ? T('保存新版本', 'Save new version') : T('收进知识库', 'Add to knowledge base')),
          ),
          h('p', { className: 'lw-fineprint' }, library.config.processingMode === 'immediate'
            ? T('即时处理模式：入库后自动排队编译。', 'Immediate mode: it will be queued for compiling right after it is stored.')
            : T('批量闲时模式：入库后只进入收件箱的「待编译」，不调用模型；请在收件箱点「批量编译」或在聊天里明确让我现在编译。', 'Batch-idle mode: it only becomes pending in the inbox and does not call a model. Approve a batch in the inbox, or explicitly ask the agent to compile now.')),
        ),
      )
    }
    function humanTextSize(chars) {
      return humanCount(chars) + T(' 字符', ' chars')
    }

    // ───────────────────────── Raw source modal ─────────────────────────
    function RawSourceModal(props) {
      var [data, setData] = useState(null)
      var [versionId, setVersionId] = useState(props.version || '')
      var [loading, setLoading] = useState(true)
      var [error, setError] = useState('')
      useEffect(
        function () {
          var cancelled = false
          setLoading(true)
          setError('')
          getApi('/source', { libraryId: props.libraryId, sourceId: props.sourceId, version: versionId || undefined })
            .then(function (res) {
              if (cancelled) return
              setData(res)
              setLoading(false)
            })
            .catch(function (err) {
              if (cancelled) return
              setError(errText(err))
              setLoading(false)
            })
          return function () {
            cancelled = true
          }
        },
        [props.libraryId, props.sourceId, versionId],
      )
      var header = null
      if (data) {
        var s = data.source
        header = h(
          'div',
          { className: 'lw-raw-meta' },
          h('div', { className: 'lw-raw-title' }, s.title),
          h('div', { className: 'lw-raw-sub' }, s.id + ' · ' + T('当前版本 ', 'version ') + data.version.id + ' · ' + humanCount(data.version.chars) + T(' 字符', ' chars') + (data.version.createdAt ? ' · ' + fmtTime(data.version.createdAt) : '')),
          s.versions.length > 1
            ? h(
                'div',
                { className: 'lw-chips' },
                s.versions.map(function (v) {
                  return h('button', { key: v, type: 'button', className: 'lw-chip' + (v === data.version.id ? ' on' : ''), onClick: function () { setVersionId(v) } }, v + (v === s.latestVersion ? T('（最新）', ' (latest)') : ''))
                }),
              )
            : null,
        )
      }
      return h(
        Modal,
        { title: T('查看原文（raw）', 'View raw source'), onClose: props.onClose, wide: true },
        loading
          ? h(LoadingBlock, null)
          : error
            ? h(Notice, { kind: 'error' }, error)
            : h(
                'div',
                { className: 'lw-raw' },
                header,
                h(Notice, { kind: 'info' }, T('raw/ 是只读原始资料；所有版本都会保留。', 'raw/ is immutable source material; every version is kept.')),
                h('pre', { className: 'lw-raw-text' }, data.text + (data.truncated ? '\n\n…' + T('（内容较长，仅展示前 20 万字符；完整原文在库文件夹中）', ' (truncated at 200k characters; the full original is in the library folder)') : '')),
              ),
      )
    }

    // ───────────────────────── Confirm modal ─────────────────────────
    function ConfirmModal(props) {
      var [busy, setBusy] = useState(false)
      function confirm() {
        setBusy(true)
        Promise.resolve()
          .then(function () { return props.onConfirm() })
          .then(function () {
            setBusy(false)
            props.onClose()
          })
          .catch(function (err) {
            setBusy(false)
            if (props.showToast) props.showToast(errText(err), 'error')
          })
      }
      return h(
        Modal,
        {
          title: props.title || T('确认', 'Confirm'),
          onClose: busy ? function () {} : props.onClose,
          footer: [
            h(Btn, { key: 'cancel', variant: 'ghost', onClick: props.onClose, disabled: busy }, T('取消', 'Cancel')),
            h(Btn, { key: 'ok', variant: props.danger ? 'danger' : 'primary', onClick: confirm, disabled: busy }, busy ? T('处理中…', 'Working…') : props.confirmLabel || T('确认', 'Confirm')),
          ],
        },
        h('p', { className: 'lw-confirm-text' }, props.message),
      )
    }

    // ───────────────────────── Queue card ─────────────────────────
    function QueueCard(props) {
      var overview = props.overview
      var q = overview.queue
      var c = overview.counts
      var cfg = overview.library.config
      var [busy, setBusy] = useState('')
      function act(kind) {
        setBusy(kind)
        api('/queue/' + kind, { libraryId: overview.library.id })
          .then(function () {
            setBusy('')
            if (props.onChanged) props.onChanged()
            if (props.showToast) props.showToast(
              kind === 'start' ? T('已开始处理队列。', 'Queue started.')
                : kind === 'pause' ? T('已请求暂停：当前这一份跑完后停止开始下一份。', 'Pause requested: the current source finishes, then the queue stops.')
                  : T('已恢复队列。', 'Queue resumed.'),
              'success',
            )
          })
          .catch(function (err) {
            setBusy('')
            if (props.showToast) props.showToast(errText(err), 'error')
          })
      }
      var active = Boolean(q.queued > 0 || q.running)
      var windowText = ''
      if (cfg.idleWindow && cfg.idleWindow.enabled) windowText = ' · ' + T('仅 ', 'only ') + cfg.idleWindow.start + '–' + cfg.idleWindow.end
      var detail = []
      if (q.running) {
        detail.push(T('正在编译《', 'Compiling “') + q.running.title + T('》…', '”…'))
      } else if (q.queued > 0) {
        detail.push(cfg.processingMode === 'batch' && !q.forced
          ? T('已排队 ', 'Queued ') + q.queued + T(' 篇，等待 DSH 闲时自动处理。', ' source(s), waiting for DSH to be idle.')
          : T('已排队 ', 'Queued ') + q.queued + T(' 篇。', ' source(s).'))
      } else if (c.pending > 0) {
        detail.push(T('收件箱有 ', 'Inbox has ') + c.pending + T(' 篇待编译，等你点击后再编译。', ' pending source(s), waiting for your approval.'))
      } else {
        detail.push(T('队列空闲。', 'Queue is idle.'))
      }
      if (q.paused) detail.push(T('已暂停；点「继续」恢复。', 'Paused; click Resume to continue.'))
      if (c.errors > 0) detail.push(T('有 ', '') + c.errors + T(' 篇处理失败，去收件箱重试或查看原因。', ' failed item(s) in the inbox need attention.'))
      if (cfg.processingMode === 'batch' && q.queued > 0 && !q.forced && !q.paused) {
        detail.push(T('闲时判定：没有会话正在运行，且连续 ', 'Idle when no session is running and there has been no new session input for ') + cfg.idleMinutes + T(' 分钟', ' minute(s)') + windowText + (q.idleEligible ? T(' · 现在满足，将自动开始。', ' · condition met now.') : T('。', '.')))
      }
      if (overview.lastBatch) {
        var lb = overview.lastBatch
        detail.push(T('最近一批：成功 ', 'Last batch: ') + lb.succeeded + T(' · 失败 ', ' succeeded · ') + lb.failed + T(' · 影响 ', ' failed · ') + lb.pages + T(' 页', ' pages') + '（' + fmtClock(lb.at) + '）')
      }
      return h(
        'section',
        { className: 'lw-card lw-queue' },
        h(
          'div',
          { className: 'lw-queue-main' },
          h(
            'div',
            { className: 'lw-queue-head' },
            h('span', { className: 'lw-queue-title' }, T('处理队列', 'Processing queue')),
            h(Pill, { tone: cfg.processingMode === 'batch' ? 'brand' : 'muted' }, modeText(cfg.processingMode)),
            q.running ? h(Spinner, { small: true }) : null,
            c.pending > 0 ? h(Pill, { tone: 'muted' }, T('待编译 ', 'Pending ') + c.pending) : null,
          ),
          detail.map(function (line, i) { return h('div', { key: i, className: 'lw-queue-line' }, line) }),
        ),
        h(
          'div',
          { className: 'lw-queue-actions' },
          c.pending > 0 && props.onNavigate
            ? h(Btn, { small: true, onClick: function () { props.onNavigate('inbox') } }, T('去收件箱', 'Open inbox'))
            : null,
          q.queued > 0 ? h(Btn, { small: true, variant: 'primary', disabled: Boolean(busy), onClick: function () { act('start') } }, busy === 'start' ? T('启动中…', 'Starting…') : T('现在开始', 'Start now')) : null,
          active && !q.paused ? h(Btn, { small: true, disabled: Boolean(busy), onClick: function () { act('pause') } }, T('暂停', 'Pause')) : null,
          active && q.paused ? h(Btn, { small: true, variant: 'primary', disabled: Boolean(busy), onClick: function () { act('resume') } }, T('继续', 'Resume')) : null,
        ),
      )
    }

    // ───────────────────────── Home ─────────────────────────
    function HomeView(props) {
      var overview = props.overview
      var c = overview.counts
      var pages = overview.recentPages || []
      var changes = overview.recentChanges || []
      var empty = c.pages === 0 && c.sources === 0
      return h(
        'div',
        { className: 'lw-stack' },
        h(QueueCard, { overview: overview, onChanged: props.onChanged, showToast: props.showToast, onNavigate: props.onNavigate }),
        empty
          ? h(
              'section',
              { className: 'lw-card lw-welcome' },
              h('h2', null, T('开始建立你的第二个大脑', 'Start building your second brain')),
              h('p', null, T('三步就能转起来：', 'Three steps to get going:')),
              h(
                'ol',
                { className: 'lw-steps' },
                h('li', null, h('b', null, T('收一份资料', 'Add one source')), h('span', null, T(' Markdown、纯文本都可以，也可以直接粘贴文字。', ' Markdown or plain text, or just paste text.'))),
                h('li', null, h('b', null, T('编译成知识页', 'Compile it')), h('span', null, T(' 即时模式自动开始；批量闲时模式在收件箱点「批量编译」。', ' Immediate mode starts automatically; batch-idle mode waits for your approval in the inbox.'))),
                h('li', null, h('b', null, T('在 DSH 聊天里用起来', 'Use it in chat')), h('span', null, T(' 直接提问，Agent 会先查库再回答并带出处；好的回答也能存成知识页。', ' Ask normally — the agent searches the library first and cites pages; good answers can be filed back as pages.'))),
              ),
              h('div', { className: 'lw-welcome-actions' }, h(Btn, { variant: 'primary', onClick: props.onAddSource }, T('＋ 收第一份资料', '＋ Add your first source'))),
            )
          : null,
        h(
          'div',
          { className: 'lw-grid-2' },
          h(
            'section',
            { className: 'lw-card' },
            h('div', { className: 'lw-card-head' }, h('h2', null, T('最近更新', 'Recently updated')), h(Btn, { small: true, variant: 'ghost', onClick: function () { props.onNavigate('pages') } }, T('全部页面 →', 'All pages →'))),
            pages.length
              ? h('div', { className: 'lw-list' }, pages.map(function (p) {
                  return h(
                    'button',
                    { key: p.path, type: 'button', className: 'lw-row lw-row-page', onClick: function () { props.onOpenPage(p.path) } },
                    h('div', { className: 'lw-row-head' }, h('span', { className: 'lw-row-title' }, p.title), h(Pill, { tone: p.status === 'reviewed' ? 'success' : p.status === 'archived' ? 'muted' : 'warn' }, statusText(p.status))),
                    p.summary ? h('div', { className: 'lw-row-summary' }, p.summary) : null,
                    h('div', { className: 'lw-row-meta' }, typeText(p.type) + ' · ' + (p.updated || '—')),
                  )
                }))
              : h(EmptyBlock, { title: T('还没有知识页', 'No pages yet'), hint: T('先收一份资料并编译。', 'Add a source and compile it first.') }),
          ),
          h(
            'section',
            { className: 'lw-card' },
            h('div', { className: 'lw-card-head' }, h('h2', null, T('最近变更', 'Recent changes')), h(Btn, { small: true, variant: 'ghost', onClick: function () { props.onNavigate('changes') } }, T('全部历史 →', 'All history →'))),
            changes.length
              ? h('div', { className: 'lw-list' }, changes.map(function (cs) {
                  return h(
                    'button',
                    { key: cs.id, type: 'button', className: 'lw-row lw-row-change', onClick: function () { props.onNavigate('changes') } },
                    h('div', { className: 'lw-row-head' }, h('span', { className: 'lw-row-title' }, cs.title || kindText(cs.kind)), h(Pill, { tone: kindTone(cs.kind) }, kindText(cs.kind)), h(Pill, { tone: cs.actor === 'human' ? 'muted' : 'brand' }, cs.actor === 'human' ? T('人', 'Human') : T('Agent', 'Agent'))),
                    cs.summary ? h('div', { className: 'lw-row-summary' }, cs.summary) : null,
                    h('div', { className: 'lw-row-meta' }, fmtTime(cs.at) + ' · ' + cs.pageCount + T(' 页', ' pages')),
                  )
                }))
              : h(EmptyBlock, { title: T('还没有变更记录', 'No history yet'), hint: T('每次编译、编辑和撤销都会留下可恢复的版本。', 'Every compile, edit and revert becomes a recoverable version.') }),
          ),
        ),
        h(
          'section',
          { className: 'lw-card lw-tip' },
          h('h2', null, T('怎么让它真正被用起来', 'Make it actually get used')),
          h('p', null, T('知识库是纯本地文件夹：', 'Your library is a plain local folder: ') + overview.library.path),
          h(
            'ul',
            null,
            h('li', null, T('在 DSH 聊天里直接问：「根据知识库，LLM Wiki 和 RAG 的区别是什么？」Agent 会通过工具先查页、再回答并保留 [[页面链接]]。', 'Ask in a DSH chat: the agent searches pages through its tools, then answers with [[page links]].')),
            h('li', null, T('回答里的好结论，可以用「存为知识页」或让 Agent 写成 synthesis 页面，之后再被检索到。', 'A good answer can be filed back as a synthesis page so later questions find it.')),
            h('li', null, T('版本历史与撤销不依赖 Git；每次编译或编辑都会自动留档。', 'Version history and undo do not require Git: every compile or edit is snapshotted.')),
          ),
        ),
      )
    }

    // ───────────────────────── Inbox ─────────────────────────
    function InboxView(props) {
      var overview = props.overview
      var libraryId = overview.library.id
      var cfg = overview.library.config
      var sources = overview.sources || []
      var [filter, setFilter] = useState('all')
      var [selected, setSelected] = useState({})
      var [busy, setBusy] = useState('')
      var [versionTarget, setVersionTarget] = useState(null)
      useEffect(
        function () {
          setSelected({})
          setFilter('all')
        },
        [libraryId],
      )
      var pendingIds = useMemo(
        function () {
          return sources.filter(function (s) { return s.status === 'pending' }).map(function (s) { return s.id })
        },
        [sources],
      )
      var selectedIds = useMemo(
        function () {
          return pendingIds.filter(function (id) { return Boolean(selected[id]) })
        },
        [pendingIds, selected],
      )
      var counts = useMemo(
        function () {
          var c = { all: sources.length, pending: 0, queued: 0, compiling: 0, error: 0, compiled: 0 }
          sources.forEach(function (s) { if (c[s.status] !== undefined) c[s.status] += 1 })
          return c
        },
        [sources],
      )
      var shown = sources.filter(function (s) { return filter === 'all' ? true : s.status === filter })
      var tabs = [
        { key: 'all', label: T('全部', 'All') },
        { key: 'pending', label: T('待编译', 'Pending') },
        { key: 'queued', label: T('已排队', 'Queued') },
        { key: 'compiling', label: T('编译中', 'Compiling') },
        { key: 'error', label: T('需处理', 'Needs attention') },
        { key: 'compiled', label: T('已编译', 'Compiled') },
      ]
      function toggle(id) {
        setSelected(function (prev) {
          var next = Object.assign({}, prev)
          if (next[id]) delete next[id]
          else next[id] = true
          return next
        })
      }
      function toggleAll() {
        if (selectedIds.length === pendingIds.length) setSelected({})
        else {
          var all = {}
          pendingIds.forEach(function (id) { all[id] = true })
          setSelected(all)
        }
      }
      function approve(all) {
        var body = { libraryId: libraryId, all: Boolean(all) }
        if (!all) body.ids = selectedIds
        if (!all && !selectedIds.length) return
        setBusy(all ? 'all' : 'selected')
        api('/sources/approve', body)
          .then(function (res) {
            setBusy('')
            setSelected({})
            if (props.onChanged) props.onChanged()
            if (!res.count) {
              if (props.showToast) props.showToast(T('没有可编译的「待编译」条目。', 'There are no pending sources to compile.'), 'info')
            } else if (res.queueKind === 'batch') {
              if (props.showToast) props.showToast(T('已批准 ', 'Approved ') + res.count + T(' 篇，进入闲时队列。DSH 闲下来后会自动逐篇编译；也可以点「现在开始」。', ' source(s) into the idle queue. They will compile one by one when DSH is idle; use Start now to run immediately.'), 'success')
            } else {
              if (props.showToast) props.showToast(T('已入队 ', 'Queued ') + res.count + T(' 篇，正在开始编译。', ' source(s); compiling starts now.'), 'success')
            }
          })
          .catch(function (err) {
            setBusy('')
            if (props.showToast) props.showToast(errText(err), 'error')
          })
      }
      function retry(source) {
        setBusy('retry:' + source.id)
        api('/sources/retry', { libraryId: libraryId, sourceId: source.id })
          .then(function () {
            setBusy('')
            if (props.onChanged) props.onChanged()
            if (props.showToast) props.showToast(T('已把《', 'Retrying “') + source.title + T('》重新排队。', '” in the queue.'), 'success')
          })
          .catch(function (err) {
            setBusy('')
            if (props.showToast) props.showToast(errText(err), 'error')
          })
      }
      var banner = cfg.processingMode === 'batch'
        ? h(
            Notice,
            { kind: 'info' },
            h('b', null, T('批量闲时已开启：', 'Batch-idle is on: ')),
            T('上传只入库，不调用模型。勾选后点「批量编译」，进入队列，等 DSH 闲时自动逐篇编译。关闭应用期间不会处理；已批准的队列会保留到下次打开。', 'Uploads only enter the inbox and call no model. Select items and click Batch compile to queue them; they compile while DSH is idle. Nothing compiles while the app is closed; approved items resume next time.'),
          )
        : h(
            Notice,
            { kind: 'info' },
            h('b', null, T('即时处理已开启：', 'Immediate mode is on: ')),
            T('上传后会立刻自动排队编译。想把一批资料留到闲时再编译，可在「设置 → 处理时机」切换到「批量闲时」。', 'Uploads are queued and compiled right away. To collect a batch first, switch to Batch · idle in Settings → Processing.'),
          )
      var listArea = null
      if (!sources.length) {
        listArea = h(EmptyBlock, {
          title: T('收件箱空着', 'The inbox is empty'),
          hint: T('Markdown、纯文本，或直接粘贴一段文字，都会成为可追溯的 raw 来源。', 'Markdown, plain text, or pasted text becomes a traceable raw source.'),
          children: h(Btn, { variant: 'primary', onClick: props.onAddSource }, T('＋ 收资料', '＋ Add material')),
        })
      } else if (!shown.length) {
        listArea = h(EmptyBlock, { title: T('这个分类里没有资料', 'Nothing in this filter'), hint: T('换个分类看看。', 'Try another filter.') })
      } else {
        listArea = h(
          'div',
          { className: 'lw-list' },
          shown.map(function (s) {
            var isBatchQueued = s.status === 'queued' && s.queueKind === 'batch'
            var statusLabel = s.status === 'queued' ? (isBatchQueued ? T('已排队 · 等闲时', 'Queued · idle') : T('已排队', 'Queued')) : sourceStatusText(s.status)
            var meta = [s.latestVersion, s.versionCount > 1 ? s.versionCount + T(' 个版本', ' versions') : null, humanCount(s.chars) + T(' 字符', ' chars')]
              .filter(Boolean)
              .join(' · ')
            return h(
              'div',
              { key: s.id, className: 'lw-source' + (s.status === 'error' ? ' is-error' : '') },
              h(
                'div',
                { className: 'lw-source-top' },
                s.status === 'pending'
                  ? h(
                      'label',
                      { className: 'lw-check', title: T('选择这篇，稍后批量编译', 'Select this for batch compiling') },
                      h('input', { type: 'checkbox', checked: Boolean(selected[s.id]), onChange: function () { toggle(s.id) } }),
                    )
                  : h('span', { className: 'lw-source-dot lw-dot-' + s.status }),
                h(
                  'div',
                  { className: 'lw-source-main' },
                  h(
                    'div',
                    { className: 'lw-source-title-row' },
                    h('span', { className: 'lw-source-title' }, s.title),
                    h(Pill, { tone: sourceTone(s.status) }, statusLabel),
                    s.needsRecompile ? h(Pill, { tone: 'warn' }, T('新版本待重编', 'New version pending')) : null,
                  ),
                  h('div', { className: 'lw-source-meta' }, meta),
                  s.error ? h('div', { className: 'lw-source-error' }, s.error) : null,
                ),
              ),
              h(
                'div',
                { className: 'lw-source-actions' },
                h(Btn, { small: true, variant: 'ghost', onClick: function () { props.onOpenSource(s.id) } }, T('查看原文', 'Raw')),
                s.compiledVersion
                  ? h(Btn, { small: true, variant: 'ghost', onClick: function () { props.onOpenPage('sources/' + s.id) } }, T('摘要页', 'Summary page'))
                  : null,
                h(Btn, { small: true, variant: 'ghost', onClick: function () { setVersionTarget({ id: s.id, title: s.title }) } }, T('上传新版本', 'New version')),
                s.status === 'error'
                  ? h(Btn, { small: true, variant: 'primary', disabled: busy === 'retry:' + s.id, onClick: function () { retry(s) } }, busy === 'retry:' + s.id ? T('重试中…', 'Retrying…') : T('重试', 'Retry'))
                  : null,
              ),
            )
          }),
        )
      }
      return h(
        'div',
        { className: 'lw-stack' },
        h(QueueCard, { overview: overview, onChanged: props.onChanged, showToast: props.showToast }),
        banner,
        h(
          'section',
          { className: 'lw-card' },
          h(
            'div',
            { className: 'lw-card-head' },
            h('h2', null, T('收件箱', 'Inbox')),
            h('div', { className: 'lw-head-actions' },
              h(Btn, { small: true, onClick: props.onAddSource }, T('＋ 收资料', '＋ Add material')),
            ),
          ),
          pendingIds.length
            ? h(
                'div',
                { className: 'lw-bulk' },
                h(
                  'label',
                  { className: 'lw-check lw-check-text' },
                  h('input', { type: 'checkbox', checked: pendingIds.length > 0 && selectedIds.length === pendingIds.length, onChange: toggleAll }),
                  T('全选待编译（', 'Select all pending (') + pendingIds.length + '）',
                ),
                h('span', { className: 'lw-grow' }),
                h(Btn, { small: true, disabled: !selectedIds.length || Boolean(busy), onClick: function () { approve(false) } }, busy === 'selected' ? T('正在批准…', 'Approving…') : T('编译所选（', 'Compile selected (') + selectedIds.length + '）'),
                h(Btn, { small: true, variant: 'primary', disabled: Boolean(busy), onClick: function () { approve(true) } }, busy === 'all' ? T('正在批准…', 'Approving…') : T('全部编译（', 'Compile all (') + pendingIds.length + '）'),
              )
            : null,
          h(
            'div',
            { className: 'lw-tabs lw-tabs-scroll' },
            tabs.map(function (tab) {
              return h(
                'button',
                { key: tab.key, type: 'button', className: filter === tab.key ? 'on' : '', onClick: function () { setFilter(tab.key) } },
                tab.label + ' ' + (counts[tab.key] || 0),
              )
            }),
          ),
          listArea,
        ),
        versionTarget
          ? h(AddSourceModal, {
              library: overview.library,
              versionOf: versionTarget,
              onClose: function () { setVersionTarget(null) },
              onAdded: props.onAdded,
            })
          : null,
      )
    }

    // ───────────────────────── Pages browser ─────────────────────────
    function PagesView(props) {
      var libraryId = props.libraryId
      var [query, setQuery] = useState('')
      var [typeFilter, setTypeFilter] = useState('')
      var [statusFilter, setStatusFilter] = useState(props.initialStatus || '')
      var [pages, setPages] = useState([])
      var [hits, setHits] = useState([])
      var [loading, setLoading] = useState(true)
      var [error, setError] = useState('')
      var [busyReview, setBusyReview] = useState('')
      useEffect(
        function () {
          var cancelled = false
          setLoading(true)
          setError('')
          var q = query.trim()
          var timer = setTimeout(function () {
            var request = q
              ? getApi('/search', { libraryId: libraryId, q: q, type: typeFilter || undefined, limit: 30 })
              : getApi('/pages', { libraryId: libraryId })
            request
              .then(function (res) {
                if (cancelled) return
                if (q) setHits(res.results || [])
                else setPages(res.pages || [])
                setLoading(false)
              })
              .catch(function (err) {
                if (cancelled) return
                setError(errText(err))
                setLoading(false)
              })
          }, q ? 160 : 0)
          return function () {
            cancelled = true
            clearTimeout(timer)
          }
        },
        [libraryId, props.refreshNonce, query, typeFilter],
      )
      var searching = Boolean(query.trim())
      var shown = searching
        ? hits.filter(function (hit) { return !statusFilter || hit.status === statusFilter })
        : pages.filter(function (page) {
            if (typeFilter && page.type !== typeFilter) return false
            if (statusFilter && page.status !== statusFilter) return false
            return true
          })
      var typeOptions = [
        { key: '', label: T('全部类型', 'All types') },
        { key: 'map', label: typeText('map') },
        { key: 'concept', label: typeText('concept') },
        { key: 'entity', label: typeText('entity') },
        { key: 'synthesis', label: typeText('synthesis') },
        { key: 'source', label: typeText('source') },
      ]
      var statusOptions = [
        { key: '', label: T('全部状态', 'Any status') },
        { key: 'draft', label: statusText('draft') },
        { key: 'reviewed', label: statusText('reviewed') },
        { key: 'archived', label: statusText('archived') },
      ]
      function review(item) {
        if (busyReview) return
        setBusyReview(item.path)
        api('/page/review', { libraryId: libraryId, path: item.path })
          .then(function () {
            setBusyReview('')
            if (props.showToast) props.showToast(T('已标记为已审阅：《', 'Marked as reviewed: “') + item.title + T('》', '”'), 'success')
            if (props.onChanged) props.onChanged()
          })
          .catch(function (err) {
            setBusyReview('')
            if (props.showToast) props.showToast(errText(err), 'error')
          })
      }
      return h(
        'div',
        { className: 'lw-stack' },
        h(
          'section',
          { className: 'lw-card' },
          h('div', { className: 'lw-card-head' }, h('h2', null, T('页面', 'Pages')), h('span', { className: 'lw-muted' }, shown.length + (searching ? T(' 个命中', ' hits') : T(' 张页面', ' pages')))),
          h(
            'div',
            { className: 'lw-toolbar' },
            h('input', {
              className: 'lw-input lw-search',
              value: query,
              onChange: function (e) { setQuery(e.target.value) },
              placeholder: T('搜索页面标题、摘要和正文…', 'Search titles, summaries and body…'),
              'aria-label': T('搜索页面', 'Search pages'),
            }),
            query ? h(Btn, { small: true, variant: 'ghost', onClick: function () { setQuery('') }, title: T('清除搜索', 'Clear search') }, '×') : null,
            h(
              'select',
              { className: 'lw-select', value: typeFilter, onChange: function (e) { setTypeFilter(e.target.value) }, 'aria-label': T('按类型筛选', 'Filter by type') },
              typeOptions.map(function (opt) { return h('option', { key: opt.key, value: opt.key }, opt.label) }),
            ),
            h(
              'select',
              { className: 'lw-select', value: statusFilter, onChange: function (e) { setStatusFilter(e.target.value) }, 'aria-label': T('按状态筛选', 'Filter by status') },
              statusOptions.map(function (opt) { return h('option', { key: opt.key, value: opt.key }, opt.label) }),
            ),
          ),
          error ? h(Notice, { kind: 'error' }, error) : null,
          loading && !shown.length
            ? h(LoadingBlock, null)
            : !shown.length
              ? h(EmptyBlock, {
                  title: searching ? T('没有找到匹配的页面', 'No pages matched') : T('没有页面', 'No pages'),
                  hint: searching ? T('换个关键词或放宽筛选条件；也可以直接问 Agent，它会用同一个搜索。', 'Try another keyword or loosen the filters; you can also ask the agent — it uses the same search.') : T('收一份资料并编译后，页面会出现在这里。', 'Add a source and compile it; pages will show up here.'),
                })
              : h(
                  'div',
                  { className: 'lw-list' },
                  shown.map(function (item) {
                    var row = h(
                      'button',
                      { key: item.path, type: 'button', className: 'lw-row lw-row-page', onClick: function () { props.onOpenPage(item.path) } },
                      h(
                        'div',
                        { className: 'lw-row-head' },
                        h('span', { className: 'lw-row-title' }, item.title),
                        h(Pill, { tone: 'muted' }, typeText(item.type)),
                        h(Pill, { tone: item.status === 'reviewed' ? 'success' : item.status === 'archived' ? 'muted' : 'warn' }, statusText(item.status)),
                      ),
                      h('div', { className: 'lw-row-summary' }, searching && item.snippet ? item.snippet : item.summary || T('（尚无摘要）', '(no summary yet)')),
                      h('div', { className: 'lw-row-meta' }, item.path + (item.updated ? ' · ' + item.updated : '')),
                    )
                    if (item.status !== 'draft') return row
                    return h(
                      'div',
                      { key: item.path, className: 'lw-row-wrap' },
                      row,
                      h(
                        'div',
                        { className: 'lw-row-aside' },
                        h(
                          Btn,
                          {
                            small: true,
                            disabled: Boolean(busyReview),
                            onClick: function () { review(item) },
                            title: T('不用打开页面，直接标记为已审阅；可通过历史撤销。', 'Mark reviewed without opening the page; it can be reverted from history.'),
                          },
                          busyReview === item.path ? T('标记中…', 'Marking…') : T('标为已审阅', 'Mark reviewed'),
                        ),
                      ),
                    )
                  }),
                ),
          loading && shown.length ? h('div', { className: 'lw-inline-loading' }, h(Spinner, { small: true }), T(' 正在刷新…', ' refreshing…')) : null,
        ),
      )
    }

    // ───────────────────────── Page detail ─────────────────────────
    function actorText(actor) {
      return actor === 'human' ? T('用户', 'User') : actor === 'agent' ? T('Agent', 'Agent') : T('系统', 'System')
    }
    function PageDetailView(props) {
      var libraryId = props.libraryId
      var path = props.path
      var [details, setDetails] = useState(null)
      var [loading, setLoading] = useState(true)
      var [error, setError] = useState('')
      var [editing, setEditing] = useState(false)
      var [form, setForm] = useState({ title: '', summary: '', body: '', aliases: '', tags: '' })
      var [saving, setSaving] = useState(false)
      var [busyAction, setBusyAction] = useState('')
      var [formError, setFormError] = useState('')
      var editingRef = useRef(false)
      editingRef.current = editing
      var reloadKey = props.refreshNonce || 0

      function notifyEditing(value) {
        if (!props.onEditingChange) return
        try {
          props.onEditingChange(Boolean(value))
        } catch (error) {
          /* guard is best-effort; never block the editor */
        }
      }
      function refresh() {
        setLoading(true)
        setError('')
        getApi('/page', { libraryId: libraryId, path: path })
          .then(function (res) {
            setDetails(res)
            setLoading(false)
            setEditing(false)
            setFormError('')
            notifyEditing(false)
          })
          .catch(function (err) {
            setError(errText(err))
            setLoading(false)
          })
      }
      useEffect(
        function () {
          if (editingRef.current) return undefined
          var cancelled = false
          setLoading(true)
          setError('')
          getApi('/page', { libraryId: libraryId, path: path })
            .then(function (res) {
              if (cancelled) return
              setDetails(res)
              setLoading(false)
            })
            .catch(function (err) {
              if (cancelled) return
              setError(errText(err))
              setLoading(false)
            })
          return function () {
            cancelled = true
          }
        },
        [libraryId, path, reloadKey],
      )
      useEffect(
        function () {
          return function () {
            notifyEditing(false)
          }
        },
        [],
      )

      function startEdit() {
        if (!details) return
        var p = details.page
        setForm({
          title: p.title || '',
          summary: p.summary || '',
          body: p.body || '',
          aliases: (p.aliases || []).join(', '),
          tags: (p.tags || []).join(', '),
        })
        setFormError('')
        setEditing(true)
        notifyEditing(true)
      }
      function splitList(value) {
        return String(value || '')
          .split(',')
          .map(function (s) { return s.trim() })
          .filter(Boolean)
      }
      function saveEdit() {
        if (!details) return
        setSaving(true)
        setFormError('')
        api('/page/save', {
          libraryId: libraryId,
          path: path,
          title: form.title,
          summary: form.summary,
          body: form.body,
          aliases: splitList(form.aliases),
          tags: splitList(form.tags),
          baseRev: details.page.rev,
        })
          .then(function (res) {
            setSaving(false)
            setEditing(false)
            notifyEditing(false)
            if (props.onChanged) props.onChanged()
            if (props.showToast) props.showToast(res.changed ? T('已保存，并留下一个可恢复的版本。', 'Saved as a new restorable version.') : T('页面没有变化。', 'No change.'), 'success')
            refresh()
          })
          .catch(function (err) {
            setSaving(false)
            if (err.code === 'CONFLICT') {
              setFormError(T('这个页面刚刚被其他操作修改过。请先复制你的改动，取消编辑后刷新，再重新编辑。', 'This page changed since you opened it. Copy your edits, cancel and refresh, then edit again.'))
            } else {
              setFormError(errText(err))
            }
          })
      }
      function review() {
        setBusyAction('review')
        api('/page/review', { libraryId: libraryId, path: path })
          .then(function () {
            setBusyAction('')
            if (props.onChanged) props.onChanged()
            if (props.showToast) props.showToast(T('已标记为已审阅。', 'Marked as reviewed.'), 'success')
            refresh()
          })
          .catch(function (err) {
            setBusyAction('')
            if (props.showToast) props.showToast(errText(err), 'error')
          })
      }
      function restore(entry) {
        setBusyAction('restore:' + entry.changesetId)
        api('/page/restore', { libraryId: libraryId, path: path, changesetId: entry.changesetId, baseRev: details.page.rev })
          .then(function () {
            setBusyAction('')
            if (props.onChanged) props.onChanged()
            if (props.showToast) props.showToast(T('已恢复该版本（作为一次新的变更记录，历史仍保留）。', 'Restored that version as a new change; history is still kept.'), 'success')
            refresh()
          })
          .catch(function (err) {
            setBusyAction('')
            if (props.showToast) props.showToast(errText(err), 'error')
          })
      }

      var linkMap = useMemo(
        function () {
          var map = {}
          var outgoing = (details && details.outgoing) || []
          outgoing.forEach(function (link) {
            if (!link.path) return
            map[String(link.target || '').toLowerCase()] = link.path
            map[String(link.path).toLowerCase()] = link.path
            if (link.title) map[String(link.title).toLowerCase()] = link.path
          })
          return map
        },
        [details],
      )
      function openWikiTarget(target) {
        var raw = String(target || '').trim().replace(/\.md$/i, '')
        var lower = raw.toLowerCase()
        var hit = linkMap[lower]
        if (!hit) {
          var base = lower.split('/').pop()
          hit = linkMap[base] || linkMap[raw.split('/').slice(-1)[0].toLowerCase()]
        }
        if (hit) {
          props.onOpenPage(hit)
        } else if (props.showToast) {
          props.showToast(T('找不到页面「', 'Page not found: “') + raw + T('」。它可能是还没有创建的概念，体检会提示这类缺页。', '”. Health check reports these missing pages.'), 'info')
        }
      }

      if (loading && !details) {
        return h('div', { className: 'lw-stack' }, h('div', { className: 'lw-detail-top' }, h(Btn, { variant: 'ghost', small: true, onClick: props.onBack }, T('← 全部页面', '← All pages'))), h(LoadingBlock, null))
      }
      if (error && !details) {
        return h('div', { className: 'lw-stack' }, h('div', { className: 'lw-detail-top' }, h(Btn, { variant: 'ghost', small: true, onClick: props.onBack }, T('← 全部页面', '← All pages'))), h(Notice, { kind: 'error' }, error), h(Btn, { onClick: refresh }, T('重试', 'Retry')))
      }
      if (!details) return null
      var p = details.page
      var backlinkList = details.backlinks || []
      var history = details.history || []
      var sourceIdForVersion = p.type === 'source' ? p.path.split('/').pop() : null
      function copyCitation() {
        var citation = '[[' + p.path + '|' + p.title + ']]'
        function finish(ok) {
          if (props.showToast) props.showToast(ok ? T('已复制引用：', 'Citation copied: ') + citation : citation, ok ? 'success' : 'info')
        }
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(citation).then(function () { finish(true) }, function () { finish(false) })
          } else {
            finish(false)
          }
        } catch (error) {
          finish(false)
        }
      }
      var article = h(
        'article',
        { className: 'lw-card lw-article' },
        h(
          'div',
          { className: 'lw-article-head' },
          h('div', { className: 'lw-article-title-wrap' }, h('div', { className: 'lw-article-title' }, p.title), h('div', { className: 'lw-pills-row' },
            h(Pill, { tone: 'muted' }, typeText(p.type)),
            h(Pill, { tone: p.status === 'reviewed' ? 'success' : p.status === 'archived' ? 'muted' : 'warn' }, statusText(p.status)),
            p.sourceVersion ? h(Pill, { tone: 'brand' }, T('依据 ', 'based on ') + p.sourceVersion) : null,
          ), h('div', { className: 'lw-path' }, p.path + '.md')),
          h(
            'div',
            { className: 'lw-article-actions' },
            h(Btn, { small: true, variant: 'ghost', onClick: copyCitation, title: T('复制 [[页面路径|标题]]，可直接粘贴到对话或笔记里引用。', 'Copy [[path|title]] for use in chat or notes.') }, T('复制引用', 'Copy citation')),
            h(Btn, { small: true, variant: 'ghost', onClick: refresh, disabled: loading || editing }, T('刷新', 'Refresh')),
            p.type === 'source' && sourceIdForVersion
              ? h(Btn, { small: true, variant: 'ghost', onClick: function () { props.onUploadVersion(sourceIdForVersion, p.title) } }, T('上传新版本', 'New version'))
              : null,
            p.status === 'draft' && !editing
              ? h(Btn, { small: true, variant: 'primary', disabled: busyAction === 'review', onClick: review }, busyAction === 'review' ? T('处理中…', 'Working…') : T('标记已审阅', 'Mark reviewed'))
              : null,
            p.status !== 'archived' && !editing ? h(Btn, { small: true, onClick: startEdit }, T('编辑', 'Edit')) : null,
          ),
        ),
        p.summary ? h('p', { className: 'lw-article-summary' }, p.summary) : null,
        formError ? h(Notice, { kind: 'error' }, formError) : null,
        editing
          ? h(
              'div',
              { className: 'lw-form lw-editor' },
              h('label', { className: 'lw-field' }, h('span', null, T('标题', 'Title')), h('input', { className: 'lw-input', value: form.title, onChange: function (e) { setForm(Object.assign({}, form, { title: e.target.value })) } })),
              h('label', { className: 'lw-field' }, h('span', null, T('一句话摘要', 'One-line summary')), h('input', { className: 'lw-input', value: form.summary, onChange: function (e) { setForm(Object.assign({}, form, { summary: e.target.value })) } })),
              h('div', { className: 'lw-form-row' },
                h('label', { className: 'lw-field lw-grow' }, h('span', null, T('别名（逗号分隔）', 'Aliases (comma separated)')), h('input', { className: 'lw-input', value: form.aliases, onChange: function (e) { setForm(Object.assign({}, form, { aliases: e.target.value })) } })),
                h('label', { className: 'lw-field lw-grow' }, h('span', null, T('标签（逗号分隔）', 'Tags (comma separated)')), h('input', { className: 'lw-input', value: form.tags, onChange: function (e) { setForm(Object.assign({}, form, { tags: e.target.value })) } })),
              ),
              h('label', { className: 'lw-field' }, h('span', null, T('正文（Markdown）', 'Body (Markdown)')), h('textarea', { className: 'lw-textarea lw-textarea-body', value: form.body, onChange: function (e) { setForm(Object.assign({}, form, { body: e.target.value })) } })),
              h('p', { className: 'lw-fineprint' }, T('保存会生成一个新的版本；旧版本仍在历史里。保存不会改变审阅状态。', 'Saving creates a new version; older versions stay in history. Review status is not changed by saving.')),
              h('div', { className: 'lw-form-actions' },
                h(Btn, { variant: 'ghost', onClick: function () { setEditing(false); setFormError(''); notifyEditing(false) }, disabled: saving }, T('取消', 'Cancel')),
                h(Btn, { variant: 'primary', onClick: saveEdit, disabled: saving }, saving ? T('保存中…', 'Saving…') : T('保存修改', 'Save changes')),
              ),
            )
          : h(MarkdownView, { key: p.rev, text: p.body, onOpenWikiLink: openWikiTarget }),
      )
      var side = h(
        'aside',
        { className: 'lw-detail-side' },
        h(
          'section',
          { className: 'lw-card lw-side-card' },
          h('h3', null, T('来源与版本', 'Sources & versions')),
          p.sources && p.sources.length
            ? h('div', { className: 'lw-chip-list' }, p.sources.map(function (sid) {
                return h('button', { key: sid, type: 'button', className: 'lw-chip lw-chip-btn', onClick: function () { props.onOpenSource(sid) }, title: T('查看原文', 'View raw source') }, sid)
              }))
            : h('p', { className: 'lw-muted' }, T('还没有标注来源。', 'No sources recorded.')),
          p.sourceVersion ? h('p', { className: 'lw-side-note' }, T('来源摘要依据的 raw 版本：', 'Source summary is based on raw version ') + p.sourceVersion) : null,
          h('p', { className: 'lw-side-note' }, T('正文 ', 'Body ') + humanCount(p.body.length) + T(' 字符 · 更新于 ', ' chars · updated ') + (p.updated || '—')),
        ),
        h(
          'section',
          { className: 'lw-card lw-side-card' },
          h('h3', null, T('反向链接', 'Backlinks')),
          backlinkList.length
            ? h('div', { className: 'lw-link-buttons' }, backlinkList.map(function (b) {
                return h('button', { key: b.path, type: 'button', className: 'lw-wikilink lw-backlink', onClick: function () { props.onOpenPage(b.path) } }, b.title || b.path)
              }))
            : h('p', { className: 'lw-muted' }, T('还没有其他页面链接到这里。', 'No other page links here yet.')),
        ),
        h(
          'section',
          { className: 'lw-card lw-side-card' },
          h('h3', null, T('历史版本', 'Version history')),
          history.length
            ? h('div', { className: 'lw-history' }, history.map(function (entry) {
                var isBusy = busyAction === 'restore:' + entry.changesetId
                return h(
                  'div',
                  { key: entry.changesetId + entry.at, className: 'lw-history-row' },
                  h('div', { className: 'lw-history-head' },
                    h(Pill, { tone: kindTone(entry.kind) }, kindText(entry.kind)),
                    entry.isCurrent ? h(Pill, { tone: 'success' }, T('当前', 'Current')) : null,
                    h('span', { className: 'lw-history-time' }, fmtTime(entry.at)),
                  ),
                  h('div', { className: 'lw-history-title' }, entry.title || kindText(entry.kind)),
                  h('div', { className: 'lw-history-meta' }, actorText(entry.actor) + (entry.summary ? ' · ' + entry.summary : '')),
                  !entry.isCurrent && entry.afterExists
                    ? h(Btn, { small: true, variant: 'ghost', disabled: Boolean(busyAction), onClick: function () { restore(entry) } }, isBusy ? T('恢复中…', 'Restoring…') : T('恢复此版本', 'Restore this version'))
                    : null,
                )
              }))
            : h('p', { className: 'lw-muted' }, T('还没有历史记录。', 'No history yet.')),
        ),
      )
      return h(
        'div',
        { className: 'lw-page-detail' },
        h(
          'div',
          { className: 'lw-detail-top' },
          h(Btn, { variant: 'ghost', small: true, onClick: props.onBack }, T('← 全部页面', '← All pages')),
          editing ? h(Pill, { tone: 'warn' }, T('编辑中', 'Editing')) : null,
        ),
        h('div', { className: 'lw-detail-layout' }, article, side),
      )
    }

    // ───────────────────────── Changes / history ─────────────────────────
    function diffLines(beforeText, afterText) {
      var a = beforeText == null ? [] : String(beforeText).replace(/\r\n/g, '\n').split('\n')
      var b = afterText == null ? [] : String(afterText).replace(/\r\n/g, '\n').split('\n')
      var ops = []
      if (a.length * b.length > 260000) {
        a.forEach(function (line) { ops.push({ t: 'del', text: line }) })
        b.forEach(function (line) { ops.push({ t: 'add', text: line }) })
        return ops
      }
      var n = a.length
      var m = b.length
      var dp = []
      for (var i = 0; i <= n; i += 1) dp.push(new Array(m + 1).fill(0))
      for (var i2 = n - 1; i2 >= 0; i2 -= 1) {
        for (var j = m - 1; j >= 0; j -= 1) {
          dp[i2][j] = a[i2] === b[j] ? dp[i2 + 1][j + 1] + 1 : Math.max(dp[i2 + 1][j], dp[i2][j + 1])
        }
      }
      var x = 0
      var y = 0
      while (x < n && y < m) {
        if (a[x] === b[y]) {
          ops.push({ t: 'same', text: a[x] })
          x += 1
          y += 1
        } else if (dp[x + 1][y] >= dp[x][y + 1]) {
          ops.push({ t: 'del', text: a[x] })
          x += 1
        } else {
          ops.push({ t: 'add', text: b[y] })
          y += 1
        }
      }
      while (x < n) {
        ops.push({ t: 'del', text: a[x] })
        x += 1
      }
      while (y < m) {
        ops.push({ t: 'add', text: b[y] })
        y += 1
      }
      return ops
    }

    function ChangesView(props) {
      var libraryId = props.libraryId
      var [list, setList] = useState([])
      var [loading, setLoading] = useState(true)
      var [error, setError] = useState('')
      var [openId, setOpenId] = useState('')
      var [detail, setDetail] = useState(null)
      var [detailLoading, setDetailLoading] = useState(false)
      var [detailError, setDetailError] = useState('')
      var [busy, setBusy] = useState('')
      function loadList() {
        setLoading(true)
        setError('')
        getApi('/changesets', { libraryId: libraryId, limit: 80 })
          .then(function (res) {
            setList(res.changesets || [])
            setLoading(false)
          })
          .catch(function (err) {
            setError(errText(err))
            setLoading(false)
          })
      }
      useEffect(
        function () {
          loadList()
        },
        [libraryId, props.refreshNonce],
      )
      function toggle(id) {
        if (openId === id) {
          setOpenId('')
          setDetail(null)
          return
        }
        setOpenId(id)
        setDetail(null)
        setDetailLoading(true)
        setDetailError('')
        getApi('/changeset', { libraryId: libraryId, id: id })
          .then(function (res) {
            setDetail(res.changeset)
            setDetailLoading(false)
          })
          .catch(function (err) {
            setDetailError(errText(err))
            setDetailLoading(false)
          })
      }
      function revert(id) {
        setBusy(id)
        api('/changeset/revert', { libraryId: libraryId, id: id })
          .then(function (res) {
            setBusy('')
            setOpenId('')
            setDetail(null)
            if (props.onChanged) props.onChanged()
            if (props.showToast) props.showToast(res.changed ? T('已撤销，并追加了一条回退记录。', 'Reverted as a new record; history is kept.') : T('没有可撤销的变化。', 'Nothing to revert.'), 'success')
            loadList()
          })
          .catch(function (err) {
            setBusy('')
            if (props.showToast) props.showToast(errText(err), 'error')
          })
      }
      var body = null
      if (error) body = h(Notice, { kind: 'error' }, error)
      else if (loading && !list.length) body = h(LoadingBlock, null)
      else if (!list.length) {
        body = h(EmptyBlock, {
          title: T('还没有变更记录', 'No changes yet'),
          hint: T('每次编译、人工编辑、审阅和恢复都会留下一个可回看的变更集。', 'Every compile, manual edit, review and restore leaves a reviewable changeset.'),
        })
      } else {
        body = h(
          'div',
          { className: 'lw-changes' },
          list.map(function (cs) {
            var isOpen = openId === cs.id
            var detailBlock = null
            if (isOpen) {
              if (detailLoading) detailBlock = h(LoadingBlock, { text: T('正在载入改动…', 'Loading changes…') })
              else if (detailError) detailBlock = h(Notice, { kind: 'error' }, detailError)
              else if (detail) {
                detailBlock = h(
                  'div',
                  { className: 'lw-change-detail' },
                  (detail.pages || []).map(function (page) {
                    var ops = diffLines(page.beforeText, page.afterText)
                    var shown = ops.slice(0, 500)
                    var added = 0
                    var removed = 0
                    ops.forEach(function (op) {
                      if (op.t === 'add') added += 1
                      if (op.t === 'del') removed += 1
                    })
                    return h(
                      'div',
                      { key: page.path, className: 'lw-diff-page' },
                      h(
                        'div',
                        { className: 'lw-diff-head' },
                        h('button', { type: 'button', className: 'lw-wikilink', onClick: function () { props.onOpenPage(page.path) } }, page.path),
                        h('span', { className: 'lw-diff-stat' }, '+' + added + ' / −' + removed),
                      ),
                      h(
                        'pre',
                        { className: 'lw-diff' },
                        shown.map(function (op, index) {
                          var prefix = op.t === 'add' ? '+ ' : op.t === 'del' ? '− ' : '  '
                          return h(
                            'span',
                            { key: index, className: 'lw-diff-line lw-diff-' + op.t },
                            prefix + op.text + '\n',
                          )
                        }),
                      ),
                      ops.length > shown.length ? h('div', { className: 'lw-muted' }, T('改动较多，仅展示前 500 行。', 'Large diff: showing the first 500 lines only.')) : null,
                    )
                  }),
                  detail.summary ? h('p', { className: 'lw-fineprint' }, T('编译说明：', 'Compile note: ') + detail.summary) : null,
                )
              }
            }
            return h(
              'div',
              { key: cs.id, className: 'lw-change' + (isOpen ? ' open' : '') },
              h(
                'div',
                { className: 'lw-change-head' },
                h(
                  'div',
                  { className: 'lw-change-main' },
                  h(
                    'div',
                    { className: 'lw-change-title-row' },
                    h('span', { className: 'lw-change-title' }, cs.title || kindText(cs.kind)),
                    h(Pill, { tone: kindTone(cs.kind) }, kindText(cs.kind)),
                    h(Pill, { tone: cs.actor === 'human' ? 'muted' : 'brand' }, actorText(cs.actor)),
                  ),
                  h('div', { className: 'lw-change-meta' }, fmtTime(cs.at) + ' · ' + cs.pageCount + T(' 页', ' pages') + (cs.sourceId ? ' · ' + cs.sourceId + ' / ' + (cs.sourceVersion || '—') : '') + (cs.provider ? ' · ' + cs.provider + ' / ' + cs.model : '')),
                  cs.summary ? h('div', { className: 'lw-change-summary' }, cs.summary) : null,
                  cs.warnings && cs.warnings.length ? h('div', { className: 'lw-change-warning' }, T('注意：', 'Note: ') + cs.warnings.join('；')) : null,
                ),
                h(
                  'div',
                  { className: 'lw-change-actions' },
                  h(Btn, { small: true, onClick: function () { toggle(cs.id) } }, isOpen ? T('收起改动', 'Hide diff') : T('查看改动', 'View diff')),
                  h(Btn, { small: true, variant: 'ghost', disabled: busy === cs.id, onClick: function () { revert(cs.id) } }, busy === cs.id ? T('撤销中…', 'Reverting…') : T('撤销此次变更', 'Revert')),
                ),
              ),
              isOpen ? detailBlock : null,
            )
          }),
        )
      }
      return h(
        'div',
        { className: 'lw-stack' },
        h(
          'section',
          { className: 'lw-card' },
          h('div', { className: 'lw-card-head' }, h('h2', null, T('变更历史', 'Change history')), h(Btn, { small: true, variant: 'ghost', onClick: loadList, disabled: loading }, T('刷新', 'Refresh'))),
          h(
            'p',
            { className: 'lw-fineprint' },
            T('每次编译、编辑、审阅、恢复和撤销都是一个变更集；raw 原文不被这些操作修改。撤销会追加一条回退记录，不会抹掉历史；如果页面在那之后又被改过，整批撤销会冲突，请在页面历史里逐页恢复。', 'Every compile, edit, review, restore and revert is a changeset; raw sources are never touched here. Reverting appends a rollback record instead of erasing history. If a page changed later, batch revert refuses and you can restore that page from its own history.'),
          ),
          loading && list.length ? h('div', { className: 'lw-inline-loading' }, h(Spinner, { small: true }), T(' 正在刷新…', ' refreshing…')) : null,
          body,
        ),
      )
    }

    // ───────────────────────── Health check ─────────────────────────
    function LintView(props) {
      var libraryId = props.libraryId
      var [data, setData] = useState(null)
      var [loading, setLoading] = useState(true)
      var [error, setError] = useState('')
      var [busy, setBusy] = useState('')
      function load() {
        setLoading(true)
        setError('')
        getApi('/lint', { libraryId: libraryId })
          .then(function (res) {
            setData(res)
            setLoading(false)
          })
          .catch(function (err) {
            setError(errText(err))
            setLoading(false)
          })
      }
      useEffect(
        function () {
          load()
        },
        [libraryId, props.refreshNonce],
      )
      function ignore(issue) {
        setBusy(issue.key)
        api('/lint/ignore', { libraryId: libraryId, key: issue.key })
          .then(function () {
            setBusy('')
            if (props.showToast) props.showToast(T('已忽略这一项，不再反复提醒。', 'Ignored; this item will not be shown again.'), 'success')
            if (props.onChanged) props.onChanged()
            load()
          })
          .catch(function (err) {
            setBusy('')
            if (props.showToast) props.showToast(errText(err), 'error')
          })
      }
      var issues = (data && data.issues) || []
      var body = null
      if (error) body = h(Notice, { kind: 'error' }, error)
      else if (loading && !data) body = h(LoadingBlock, null)
      else if (!issues.length) {
        body = h(EmptyBlock, {
          icon: '✓',
          title: T('体检通过', 'All clear'),
          hint: (data && data.ignoredCount ? T('已忽略 ', 'Ignored ') + data.ignoredCount + T(' 项。', ' item(s). ') : '') + T('没有断链、孤儿页、缺摘要或过期来源摘要。', 'No broken links, orphans, missing summaries or stale source pages.'),
        })
      } else {
        body = h(
          'div',
          { className: 'lw-issues' },
          issues.map(function (issue) {
            return h(
              'div',
              { key: issue.key, className: 'lw-issue' },
              h(
                'div',
                { className: 'lw-issue-main' },
                h(
                  'div',
                  { className: 'lw-issue-head' },
                  h(Pill, { tone: issue.severity === 'warn' ? 'warn' : 'muted' }, issue.severity === 'warn' ? T('建议处理', 'Suggested') : T('提示', 'Info')),
                  h('span', { className: 'lw-issue-msg' }, issue.message),
                ),
                issue.path
                  ? h('div', { className: 'lw-issue-path' }, h('button', { type: 'button', className: 'lw-wikilink', onClick: function () { props.onOpenPage(issue.path) } }, issue.path))
                  : null,
                issue.relatedPaths && issue.relatedPaths.length
                  ? h('div', { className: 'lw-issue-related' }, issue.relatedPaths.map(function (p) {
                      return h('button', { key: p, type: 'button', className: 'lw-chip lw-chip-btn', onClick: function () { props.onOpenPage(p) } }, p)
                    }))
                  : null,
              ),
              h(Btn, { small: true, variant: 'ghost', disabled: busy === issue.key, onClick: function () { ignore(issue) } }, busy === issue.key ? T('处理中…', 'Working…') : T('忽略', 'Ignore')),
            )
          }),
        )
      }
      return h(
        'div',
        { className: 'lw-stack' },
        h(
          'section',
          { className: 'lw-card' },
          h('div', { className: 'lw-card-head' },
            h('h2', null, T('体检', 'Health check')),
            h('span', { className: 'lw-muted' }, data ? (T('待整理 ', 'Issues ') + issues.length + (data.ignoredCount ? T(' · 已忽略 ', ' · ignored ') + data.ignoredCount : '')) : ''),
            h('span', { className: 'lw-grow' }),
            h(Btn, { small: true, variant: 'ghost', onClick: load, disabled: loading }, loading ? T('检查中…', 'Checking…') : T('重新体检', 'Run again')),
          ),
          h(
            'p',
            { className: 'lw-fineprint' },
            T('这里是零模型成本的机械体检：断链、孤儿页、缺摘要、重复标题/别名、缺失或过期来源、草稿积压、过长页面。矛盾与过期论断等语义体检计划在后续版本按需提供。忽略项会被记住，不再反复提醒。', 'This is the zero-LLM mechanical check: broken links, orphan pages, missing summaries, duplicate titles/aliases, missing or stale sources, aging drafts and overlong pages. Semantic checks such as contradictions arrive in a later version on demand. Ignored items are remembered.'),
          ),
          body,
        ),
      )
    }

    // ───────────────────────── Settings ─────────────────────────
    function SettingsView(props) {
      var libraryId = props.libraryId
      var cfg = props.library.config || {}
      var info = props.info || {}
      var [mode, setMode] = useState(cfg.processingMode || 'immediate')
      var [idleEnabled, setIdleEnabled] = useState(Boolean(cfg.idleWindow && cfg.idleWindow.enabled))
      var [idleStart, setIdleStart] = useState((cfg.idleWindow && cfg.idleWindow.start) || '22:00')
      var [idleEnd, setIdleEnd] = useState((cfg.idleWindow && cfg.idleWindow.end) || '08:00')
      var [idleMinutes, setIdleMinutes] = useState(String(cfg.idleMinutes != null ? cfg.idleMinutes : 3))
      var [maxPerRun, setMaxPerRun] = useState(String(cfg.maxPerRun != null ? cfg.maxPerRun : 0))
      var [configBusy, setConfigBusy] = useState('')
      var [configError, setConfigError] = useState('')
      var [meta, setMeta] = useState(null)
      var [metaLoading, setMetaLoading] = useState(true)
      var [metaError, setMetaError] = useState('')
      var [selMode, setSelMode] = useState('auto')
      var [selProvider, setSelProvider] = useState('')
      var [selModel, setSelModel] = useState('')
      var [modelBusy, setModelBusy] = useState(false)
      var [retrievalDefaultOn, setRetrievalDefaultOn] = useState(!props.overview.settings || props.overview.settings.retrievalDefault !== false)
      var [retrievalDefaultBusy, setRetrievalDefaultBusy] = useState(false)
      var [localError, setLocalError] = useState('')

      function applyConfig(patch, okMessage, tag) {
        setConfigBusy(tag || 'config')
        setConfigError('')
        api('/library-config', { libraryId: libraryId, patch: patch })
          .then(function (res) {
            var next = res.config || {}
            setConfigBusy('')
            setMode(next.processingMode || mode)
            if (next.idleWindow) {
              setIdleEnabled(Boolean(next.idleWindow.enabled))
              setIdleStart(next.idleWindow.start || '22:00')
              setIdleEnd(next.idleWindow.end || '08:00')
            }
            if (next.idleMinutes != null) setIdleMinutes(String(next.idleMinutes))
            if (next.maxPerRun != null) setMaxPerRun(String(next.maxPerRun))
            if (props.onChanged) props.onChanged()
            if (props.showToast) props.showToast(okMessage || T('已保存。', 'Saved.'), 'success')
          })
          .catch(function (err) {
            setConfigBusy('')
            setConfigError(errText(err))
          })
      }
      function changeMode(nextMode) {
        if (nextMode === mode) return
        setMode(nextMode)
        applyConfig({ processingMode: nextMode }, nextMode === 'batch'
          ? T('已切换为批量闲时：之后上传的资料先进入待编译。', 'Switched to Batch · idle: future uploads wait in the inbox for approval.')
          : T('已切换为即时处理：之后上传的资料会自动编译。已待编译的条目不会擅自开始。', 'Switched to Immediate: future uploads compile automatically. Existing pending items stay pending until you approve them.'), 'mode')
      }
      function saveIdle() {
        var minutes = Number(idleMinutes)
        var max = Number(maxPerRun)
        if (!Number.isInteger(minutes) || minutes < 0 || minutes > 1440) {
          setConfigError(T('闲时阈值应为 0–1440 的整数（分钟）。', 'Idle threshold must be an integer between 0 and 1440 minutes.'))
          return
        }
        if (!Number.isInteger(max) || max < 0 || max > 999) {
          setConfigError(T('每次闲时上限应为 0–999 的整数（0 表示不限）。', 'Per-run limit must be an integer from 0 to 999 (0 = unlimited).'))
          return
        }
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(idleStart) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(idleEnd)) {
          setConfigError(T('时间段格式应为 HH:MM，例如 22:00 和 08:00。', 'Time fields must look like HH:MM, e.g. 22:00 and 08:00.'))
          return
        }
        applyConfig({
          idleWindow: { enabled: idleEnabled, start: idleStart, end: idleEnd },
          idleMinutes: minutes,
          maxPerRun: max,
        }, T('已保存闲时设置。', 'Idle settings saved.'), 'idle')
      }

      function loadMeta() {
        setMetaLoading(true)
        setMetaError('')
        getApi('/meta')
          .then(function (res) {
            setMeta(res)
            setMetaLoading(false)
            var sel = res.selection || { modelMode: 'auto' }
            var providers = res.providers || []
            var nextMode = sel.modelMode === 'custom' ? 'custom' : 'auto'
            var prov = sel.provider || ''
            var mod = sel.model || ''
            if (nextMode === 'auto' || !prov) {
              prov = res.effective ? res.effective.provider : ''
              mod = res.effective ? res.effective.model : ''
            }
            if (!prov && providers.length) {
              prov = providers[0].id
              mod = providers[0].models[0] ? providers[0].models[0].id : ''
            }
            if (prov) {
              var found = null
              providers.forEach(function (p) { if (p.id === prov) found = p })
              if (found && found.models.length && !found.models.some(function (m) { return m.id === mod })) {
                mod = found.models[0].id
              }
            }
            setSelMode(nextMode)
            setSelProvider(prov)
            setSelModel(mod)
          })
          .catch(function (err) {
            setMetaError(errText(err))
            setMetaLoading(false)
          })
      }
      useEffect(
        function () {
          loadMeta()
        },
        [libraryId],
      )

      var providers = (meta && meta.providers) || []
      var selectedProviderEntry = null
      providers.forEach(function (p) { if (p.id === selProvider) selectedProviderEntry = p })
      var models = selectedProviderEntry ? selectedProviderEntry.models || [] : []
      function providerName(id) {
        var name = id
        providers.forEach(function (p) { if (p.id === id) name = p.name || p.id })
        return name || '—'
      }
      function modelName(provider, model) {
        var name = model
        providers.forEach(function (p) {
          if (p.id !== provider) return
          ;(p.models || []).forEach(function (m) { if (m.id === model) name = m.name || m.id })
        })
        return name || '—'
      }
      var sourceLabels = {
        custom: T('指定的提供方 / 模型', 'Custom provider / model'),
        'custom-first-model': T('指定提供方的首个模型', 'First model of the selected provider'),
        'dsh-default': T('跟随 DSH 当前默认模型', 'Following the current DSH default'),
        'dsh-default-first-model': T('DSH 默认模型（该提供方的首个模型）', 'DSH default provider, first model'),
        'first-available': T('第一个可用模型（回退）', 'First available model (fallback)'),
      }
      function chooseMode(next) {
        if (next !== 'custom') {
          setSelMode('auto')
          return
        }
        var prov = selProvider
        var found = null
        providers.forEach(function (p) { if (p.id === prov) found = p })
        if (!found) {
          prov = meta && meta.effective ? meta.effective.provider : (providers[0] ? providers[0].id : '')
          found = null
          providers.forEach(function (p) { if (p.id === prov) found = p })
        }
        var mod = selModel
        if (found && found.models.length && !found.models.some(function (m) { return m.id === mod })) mod = found.models[0].id
        if (found && !found.models.length) mod = ''
        setSelProvider(prov || '')
        setSelModel(mod || '')
        setSelMode('custom')
      }
      function changeProvider(id) {
        setSelProvider(id)
        var found = null
        providers.forEach(function (p) { if (p.id === id) found = p })
        setSelModel(found && found.models[0] ? found.models[0].id : '')
      }
      function saveModel() {
        var patch
        if (selMode === 'auto') {
          patch = { modelMode: 'auto' }
        } else {
          if (!selProvider || !selModel) {
            setMetaError(T('请选择一个提供方和模型。', 'Please choose a provider and a model.'))
            return
          }
          patch = { modelMode: 'custom', provider: selProvider, model: selModel }
        }
        setModelBusy(true)
        setMetaError('')
        api('/settings', { patch: patch })
          .then(function () {
            setModelBusy(false)
            if (props.onChanged) props.onChanged()
            if (props.showToast) props.showToast(T('模型设置已保存。编译与整理将使用它。', 'Model settings saved. Compiling will use this route.'), 'success')
            loadMeta()
          })
          .catch(function (err) {
            setModelBusy(false)
            setMetaError(errText(err))
          })
      }
      function toggleRetrievalDefault(next) {
        setRetrievalDefaultOn(next)
        setRetrievalDefaultBusy(true)
        api('/settings', { patch: { retrievalDefault: next } })
          .then(function () {
            setRetrievalDefaultBusy(false)
            try {
              window.dispatchEvent(new CustomEvent('llm-wiki:retrieval-changed'))
            } catch (error) {
              /* older runtimes without CustomEvent: the composer polls anyway */
            }
            if (props.onChanged) props.onChanged()
            if (props.showToast) props.showToast(next ? T('已开启：未单独切换过的会话默认会检索知识库。', 'Enabled: sessions that never touched their switch retrieve from the knowledge base by default.') : T('已关闭：未单独切换过的会话默认不检索知识库，也不会收到检索提示。', 'Disabled: sessions that never touched their switch do not retrieve or receive the search pointer by default.'), 'success')
          })
          .catch(function (err) {
            setRetrievalDefaultBusy(false)
            setRetrievalDefaultOn(!next)
            if (props.showToast) props.showToast(errText(err), 'error')
          })
      }
      function openFolder() {
        setLocalError('')
        api('/open-folder', { libraryId: libraryId }).catch(function (err) {
          setLocalError(errText(err))
        })
      }
      function copyPath() {
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(props.library.path)
            if (props.showToast) props.showToast(T('已复制库路径。', 'Library path copied.'), 'success')
          } else if (props.showToast) {
            props.showToast(props.library.path, 'info')
          }
        } catch (err) {
          if (props.showToast) props.showToast(props.library.path, 'info')
        }
      }
      var modelNotice = null
      if (meta && meta.effective) {
        if (meta.selection && meta.selection.modelMode === 'custom' && meta.effective.source !== 'custom' && meta.effective.source !== 'custom-first-model') {
          modelNotice = h(Notice, { kind: 'warn' }, T('已保存的提供方 / 模型当前不可用，实际会回退为：', 'The saved provider/model is unavailable; the effective fallback is: ') + providerName(meta.effective.provider) + ' / ' + meta.effective.model)
        }
      }
      var effectiveLine = null
      if (meta && meta.effective) {
        effectiveLine = h(
          'div',
          { className: 'lw-effective' },
          h('b', null, T('当前生效：', 'Effective now: ')),
          providerName(meta.effective.provider) + ' / ' + modelName(meta.effective.provider, meta.effective.model),
          h('span', { className: 'lw-muted' }, ' · ' + (sourceLabels[meta.effective.source] || meta.effective.source)),
        )
      }
      var modelSection = h(
        'section',
        { className: 'lw-card' },
        h('div', { className: 'lw-card-head' }, h('h2', null, T('模型（编译与整理用）', 'Model (for compiling)')), h(Btn, { small: true, variant: 'ghost', onClick: loadMeta, disabled: metaLoading }, metaLoading ? T('读取中…', 'Loading…') : T('刷新模型列表', 'Refresh catalog'))),
        h('p', { className: 'lw-fineprint' }, T('选项直接来自 DSH 的模型服务：这里列出的提供方与模型和 DSH 当前配置一致，不会另存 API Key。会话聊天仍使用 DSH 的模型选择；这里只决定后台编译 / 整理调用哪个模型。', 'Options come live from DSH\'s model service: the providers and models here are exactly those configured in DSH, and no API key is stored separately. Chat still uses DSH\'s own model selection; this only decides which route background compiling uses.')),
        metaError ? h(Notice, { kind: 'error' }, metaError) : null,
        metaLoading && !meta
          ? h(LoadingBlock, null)
          : meta && !meta.llmAvailable
            ? h(Notice, { kind: 'error' }, meta.reason || T('没有可用的模型提供方。', 'No model provider is available.'))
            : meta
              ? h(
                  'div',
                  { className: 'lw-form' },
                  effectiveLine,
                  modelNotice,
                  h(
                    'div',
                    { className: 'lw-choice-grid' },
                    h(
                      'button',
                      { type: 'button', className: 'lw-choice' + (selMode === 'auto' ? ' on' : ''), onClick: function () { chooseMode('auto') } },
                      h('b', null, T('跟随 DSH 默认', 'Follow DSH default')),
                      h('span', null, T('当前默认：', 'Current default: ') + ((meta.defaultSelection && (meta.defaultSelection.provider || meta.defaultSelection.model)) ? providerName(meta.defaultSelection.provider) + ' / ' + meta.defaultSelection.model : T('未选择', 'not set')) + T('。DSH 默认变化时自动跟随。', '. Follows changes to the DSH default automatically.')),
                    ),
                    h(
                      'button',
                      { type: 'button', className: 'lw-choice' + (selMode === 'custom' ? ' on' : ''), onClick: function () { chooseMode('custom') }, disabled: !providers.length },
                      h('b', null, T('指定提供方与模型', 'Choose provider and model')),
                      h('span', null, T('从 DSH 的提供方 / 模型列表里选一个，固定用于后台编译。', 'Pick one route from the live DSH catalog for background compiling.')),
                    ),
                  ),
                  selMode === 'custom'
                    ? h(
                        'div',
                        { className: 'lw-form-row' },
                        h(
                          'label',
                          { className: 'lw-field lw-grow' },
                          h('span', null, T('模型提供方', 'Provider')),
                          h(
                            'select',
                            { className: 'lw-select lw-grow', value: selProvider, onChange: function (e) { changeProvider(e.target.value) } },
                            providers.map(function (p) { return h('option', { key: p.id, value: p.id }, p.name + '（' + p.id + '）') }),
                          ),
                        ),
                        h(
                          'label',
                          { className: 'lw-field lw-grow' },
                          h('span', null, T('模型', 'Model')),
                          h(
                            'select',
                            { className: 'lw-select lw-grow', value: selModel, onChange: function (e) { setSelModel(e.target.value) }, disabled: !models.length },
                            models.map(function (m) { return h('option', { key: m.id, value: m.id }, m.name + (m.name !== m.id ? '（' + m.id + '）' : '')) }),
                          ),
                        ),
                      )
                    : null,
                  h('div', { className: 'lw-form-actions' }, h(Btn, { variant: 'primary', onClick: saveModel, disabled: modelBusy || !meta.llmAvailable }, modelBusy ? T('保存中…', 'Saving…') : T('保存模型设置', 'Save model settings'))),
                )
              : h(Notice, { kind: 'error' }, T('无法读取模型列表。', 'Could not load the model catalog.')),
      )
      var idleSection = h(
        'section',
        { className: 'lw-card' },
        h('div', { className: 'lw-card-head' }, h('h2', null, T('处理时机与闲时', 'Processing timing & idle')), h(Pill, { tone: mode === 'batch' ? 'brand' : 'muted' }, modeText(mode))),
        configError ? h(Notice, { kind: 'error' }, configError) : null,
        h(
          'div',
          { className: 'lw-choice-grid' },
          h(
            'button',
            { type: 'button', className: 'lw-choice' + (mode === 'immediate' ? ' on' : ''), disabled: Boolean(configBusy), onClick: function () { changeMode('immediate') } },
            h('b', null, T('即时处理', 'Immediate')),
            h('span', null, T('上传后自动入队并立刻编译；单篇阅读、随读随存时更顺手。', 'Uploads are queued and compiled right away; best when you add one thing at a time.')),
          ),
          h(
            'button',
            { type: 'button', className: 'lw-choice' + (mode === 'batch' ? ' on' : ''), disabled: Boolean(configBusy), onClick: function () { changeMode('batch') } },
            h('b', null, T('批量闲时', 'Batch · idle')),
            h('span', null, T('上传只入库；在收件箱勾选并点「批量编译」后，等 DSH 闲时自动逐篇编译。', 'Uploads only enter the inbox; approve a batch and it compiles one by one while DSH is idle.')),
          ),
        ),
        h('p', { className: 'lw-fineprint' }, T('切换只影响之后上传的资料；已经待编译、已排队或正在编译的条目不会自动改变。', 'Changing this affects future uploads only; pending, queued or compiling items keep their current flow.')),
        h(
          'div',
          { className: 'lw-settings-box' },
          h('h3', null, T('闲时的判定', 'When is DSH idle?')),
          h(
            'ul',
            { className: 'lw-help-list' },
            h('li', null, T('只看 DSH 应用内活动：没有会话在生成回答或执行工具（含自动化会话）。', 'We only look at activity inside DSH: no session is answering or running tools (including automated sessions).')),
            h('li', null, T('连续 ', 'No new session input for ') + idleMinutes + T(' 分钟没有新的会话输入；阅读、搜索、切换知识库不算「忙」。', ' minute(s); reading or searching the knowledge base does not count as busy.')),
            h('li', null, T('应用关闭期间不处理；已批准的队列会保留到下次打开并满足条件后继续。', 'Nothing runs while the app is closed; approved items resume after reopening and meeting the condition.')),
            h('li', null, T('编译中若用户开始新的会话，当前那一份会完整跑完并提交，然后暂停后续；再次闲下来后继续。', 'If a new session starts while compiling, the current source finishes and commits, then the rest pauses until idle again.')),
          ),
          h(
            'div',
            { className: 'lw-form-row lw-form-wrap' },
            h('label', { className: 'lw-field lw-grow' }, h('span', null, T('闲时阈值（分钟）', 'Idle threshold (minutes)')), h('input', { className: 'lw-input', type: 'number', min: 0, max: 1440, value: idleMinutes, onChange: function (e) { setIdleMinutes(e.target.value) } })),
            h('label', { className: 'lw-field lw-grow' }, h('span', null, T('每次闲时最多处理（0 = 不限）', 'Per idle run limit (0 = unlimited)')), h('input', { className: 'lw-input', type: 'number', min: 0, max: 999, value: maxPerRun, onChange: function (e) { setMaxPerRun(e.target.value) } })),
          ),
          h('label', { className: 'lw-check lw-check-text' },
            h('input', { type: 'checkbox', checked: idleEnabled, onChange: function (e) { setIdleEnabled(e.target.checked) } }),
            T('只在指定时段自动处理', 'Only auto-process inside a time window'),
          ),
          idleEnabled
            ? h(
                'div',
                { className: 'lw-form-row' },
                h('label', { className: 'lw-field lw-grow' }, h('span', null, T('开始', 'Start')), h('input', { className: 'lw-input', type: 'time', value: idleStart, onChange: function (e) { setIdleStart(e.target.value) } })),
                h('label', { className: 'lw-field lw-grow' }, h('span', null, T('结束', 'End')), h('input', { className: 'lw-input', type: 'time', value: idleEnd, onChange: function (e) { setIdleEnd(e.target.value) } })),
              )
            : null,
          h('div', { className: 'lw-form-actions' }, h(Btn, { variant: 'primary', onClick: saveIdle, disabled: Boolean(configBusy) }, configBusy === 'idle' ? T('保存中…', 'Saving…') : T('保存闲时设置', 'Save idle settings'))),
          h('p', { className: 'lw-fineprint' }, T('「每次闲时最多处理」达到上限后，会等下一个闲时阈值再继续；「现在开始」与「暂停 / 继续」始终在队列卡片上可用。', 'After hitting the per-run limit, the rest waits another idle threshold. Start now and Pause/Resume are always available on the queue card.')),
        ),
      )
      var localSection = h(
        'section',
        { className: 'lw-card' },
        h('div', { className: 'lw-card-head' }, h('h2', null, T('本地存储与备份', 'Local storage & backup')), h(Btn, { small: true, variant: 'ghost', onClick: openFolder }, T('打开文件夹', 'Open folder'))),
        localError ? h(Notice, { kind: 'error' }, localError) : null,
        h('div', { className: 'lw-kv' }, h('span', null, T('知识库文件夹', 'Library folder')), h('code', { className: 'lw-code-inline-wrap' }, props.library.path)),
        h(
          'p',
          { className: 'lw-fineprint' },
          T('一个知识库就是这个文件夹：raw/ 保存原件和抽取文本（每个版本各一份），wiki/ 是知识页，.wiki/history 是版本历史，.wiki/state.json 是收录台账。备份或换机 = 复制整个文件夹（包括 .wiki/state.json 与 .wiki/history）；只有 .wiki/cache 是可删除并重建的缓存。', 'A library is this folder: raw/ holds originals and extracted text per version, wiki/ holds pages, .wiki/history holds versions, .wiki/state.json is the ledger. Backup or move = copy the whole folder (including .wiki/state.json and .wiki/history); only .wiki/cache is disposable and rebuilt.'),
        ),
        h('div', { className: 'lw-form-actions lw-align-start' },
          h(Btn, { small: true, variant: 'ghost', onClick: copyPath }, T('复制路径', 'Copy path')),
          h(Btn, { small: true, variant: 'ghost', onClick: openFolder }, T('打开文件夹', 'Open folder')),
        ),
        h(
          'p',
          { className: 'lw-fineprint' },
          T('本地保存 ≠ 处理全程离线：编译和整理会把相关原文或页面经 DSH 发给当前选用的模型提供方；只有使用本地模型时才全程离线。插件没有服务端，不另存云端副本，也不做内容遥测。', 'Local storage is not the same as offline processing: compiling sends relevant raw text or pages through DSH to the selected model provider; only a local model makes it fully offline. The plugin has no server, no hidden cloud copy and no content telemetry.'),
        ),
        info.defaultRoot ? h('div', { className: 'lw-kv lw-kv-soft' }, h('span', null, T('新建库的默认父目录', 'Default parent for new libraries')), h('code', null, info.defaultRoot)) : null,
        info.stateFile ? h('div', { className: 'lw-kv lw-kv-soft' }, h('span', null, T('插件登记文件', 'Plugin registry file')), h('code', null, info.stateFile)) : null,
      )
      var pointerSection = h(
        'section',
        { className: 'lw-card' },
        h('div', { className: 'lw-card-head' }, h('h2', null, T('会话中的知识库', 'Knowledge base in chats'))),
        h(
          'label',
          { className: 'lw-switch-row' },
          h(
            'div',
            { className: 'lw-switch-text' },
            h('b', null, T('新会话默认开启知识库检索', 'New sessions retrieve from the knowledge base by default')),
            h(
              'span',
              null,
              T(
                '每个聊天输入框旁都有「知识库」开关，可单独开关本会话的检索；这里决定没有被单独切换过的会话的默认值（默认开）。开启时会话会多一小行提示（库名 + 先用 wiki_search 检索），并允许 Agent 调用 wiki_search / wiki_read；关闭时不注入提示，且这两个检索工具会在本会话被拒绝。不会把整库内容塞进提示词；收录、写入与编译不受影响。',
                'Every chat composer has a Knowledge base switch for that session; this sets the default for sessions whose switch has never been touched (on by default). When on, a tiny pointer asks the agent to search first and wiki_search / wiki_read are allowed; when off, no pointer is injected and those two retrieval tools are refused in that session. No page content is injected; capture, write and compile are unaffected.',
              ),
            ),
          ),
          h('input', { type: 'checkbox', className: 'lw-switch', checked: retrievalDefaultOn, disabled: retrievalDefaultBusy, onChange: function (e) { toggleRetrievalDefault(e.target.checked) }, 'aria-label': T('新会话默认开启知识库检索', 'New sessions retrieve from the knowledge base by default') }),
        ),
        h('p', { className: 'lw-fineprint' }, T('技能 llm-wiki 会按需加载，里面是收录、提问、体检与沉淀的工作流；库规 SCHEMA.md 决定页面写法。', 'The llm-wiki skill loads on demand and carries capture/query/lint workflows; SCHEMA.md defines page conventions.')),
      )
      var dangerSection = h(
        'section',
        { className: 'lw-card lw-danger-zone' },
        h('div', { className: 'lw-card-head' }, h('h2', null, T('库管理', 'Library management'))),
        h('p', { className: 'lw-fineprint' }, T('移出列表只会取消这个插件对文件夹的登记，不会删除任何文件；要彻底删除请自己在文件管理器里删除知识库文件夹。现在也可以新建或打开另一个知识库。', 'Removing from the list only unregisters this folder in the plugin; no files are deleted. Delete the folder yourself if you want it gone. You can also create or open another library now.')),
        h(
          'div',
          { className: 'lw-form-actions lw-align-start' },
          h(Btn, { small: true, onClick: props.onOpenSetup }, T('新建 / 打开其他知识库', 'Create / open another library')),
          h(Btn, { small: true, variant: 'danger', onClick: props.onRequestRemove }, T('移出列表（不删除文件）', 'Remove from list (keeps files)')),
        ),
      )
      return h(
        'div',
        { className: 'lw-stack' },
        h('div', { className: 'lw-settings-title' }, h('h1', null, T('设置', 'Settings')), h('p', null, T('处理时机与闲时、模型、本地存储和会话提示。写作约定放在库文件夹的 SCHEMA.md 里，不在这里。', 'Processing timing, model, local storage and chat pointer. Writing conventions live in SCHEMA.md inside the library folder, not here.'))),
        mode === 'immediate' || mode === 'batch' ? idleSection : null,
        modelSection,
        pointerSection,
        localSection,
        dangerSection,
      )
    }

    // ───────────────────────── Composer retrieval switch ─────────────────────────
    /**
     * Rendered inside `conversation.input.left` (next to the composer controls).
     * The session's on/off state comes from the Host; untouched sessions follow
     * the plugin-page default. Hidden while there is no active library.
     */
    function RetrievalToggle(props) {
      var sessionId = props && props.sessionId ? String(props.sessionId) : ''
      var [state, setState] = useState(null)
      var [busy, setBusy] = useState(false)
      useEffect(
        function () {
          if (!sessionId) return undefined
          var cancelled = false
          function load() {
            getApi('/session-retrieval', { sessionId: sessionId })
              .then(function (res) {
                if (!cancelled) setState(res)
              })
              .catch(function () {
                /* transient polling failure: keep the previous state */
              })
          }
          load()
          var timer = setInterval(load, 4000)
          function onChange() {
            load()
          }
          window.addEventListener('llm-wiki:retrieval-changed', onChange)
          return function () {
            cancelled = true
            clearInterval(timer)
            window.removeEventListener('llm-wiki:retrieval-changed', onChange)
          }
        },
        [sessionId],
      )
      if (!state || !state.library) return null
      var on = Boolean(state.enabled)
      var libName = state.library.name
      function toggle() {
        if (busy) return
        var next = !state.enabled
        setBusy(true)
        api('/session-retrieval', { sessionId: sessionId, enabled: next })
          .then(
            function (res) {
              setState(res)
              setBusy(false)
              try {
                window.dispatchEvent(new CustomEvent('llm-wiki:retrieval-changed'))
              } catch (error) {
                /* polling keeps other toggles in sync */
              }
            },
            function () {
              setBusy(false)
            },
          )
      }
      var label = T('知识库检索：', 'Knowledge base retrieval: ') + (on ? T('开', 'on') : T('关', 'off'))
      var title = on
        ? T('本会话的知识库检索：开（知识库「', 'Knowledge base retrieval for this session: on (“') + libName + T('」）。点击关闭；关闭后 Agent 不会检索或引用知识库。', '”). Click to turn off; the agent will not search or cite the knowledge base.')
        : T('本会话的知识库检索：关（知识库「', 'Knowledge base retrieval for this session: off (“') + libName + T('」）。点击开启；开启后 Agent 才能在回答前检索并引用知识库。', '”). Click to turn on; the agent may then search and cite the knowledge base.')
      return h(
        'button',
        {
          type: 'button',
          role: 'switch',
          'aria-checked': on,
          'aria-label': label,
          title: title,
          className: 'lw-chat-toggle' + (on ? ' on' : ''),
          disabled: busy,
          onClick: toggle,
        },
        h(WikiGlyph, { size: 14 }),
        h('span', { className: 'lw-chat-toggle-label' }, T('知识库', 'Knowledge')),
        h('span', { className: 'lw-chat-switch', 'aria-hidden': true }, h('span', { className: 'lw-chat-knob' })),
      )
    }

    // ───────────────────────── Page (application shell) ─────────────────────────
    function Page() {
      var [info, setInfo] = useState(null)
      var [overview, setOverview] = useState(null)
      var [dataTick, setDataTick] = useState(0)
      var [view, setView] = useState('home')
      var [pagePath, setPagePath] = useState(null)
      var [viewError, setViewError] = useState('')
      var [booted, setBooted] = useState(false)
      var [showSetup, setShowSetup] = useState(false)
      var [addModal, setAddModal] = useState(null)
      var [rawModal, setRawModal] = useState(null)
      var [confirm, setConfirm] = useState(null)
      var [toast, setToast] = useState(null)
      var [pagesSeed, setPagesSeed] = useState('')
      var lastHeadRef = useRef('')
      var activeIdRef = useRef('')
      var dirtyEditRef = useRef(false)
      var style = h('style', { dangerouslySetInnerHTML: { __html: CSS } })

      function showToast(message, kind) {
        setToast({ message: String(message), kind: kind || 'info', at: Date.now() })
      }
      useEffect(
        function () {
          if (!toast) return undefined
          var timer = setTimeout(function () { setToast(null) }, 4600)
          return function () { clearTimeout(timer) }
        },
        [toast],
      )
      function refresh() {
        setDataTick(function (t) { return t + 1 })
        try {
          window.dispatchEvent(new CustomEvent('llm-wiki:retrieval-changed'))
        } catch (error) {
          /* composer toggles also poll */
        }
      }
      useEffect(
        function () {
          var cancelled = false
          var busy = false
          async function poll() {
            if (cancelled || busy) return
            busy = true
            try {
              var reg = await getApi('/registry')
              if (cancelled) return
              setInfo(reg)
              var libs = reg.libraries || []
              var active = null
              for (var i = 0; i < libs.length; i += 1) {
                if (libs[i].id === reg.activeLibraryId) active = libs[i]
              }
              if (active && active.available) {
                var ov = await getApi('/overview', { libraryId: active.id })
                if (cancelled) return
                setOverview(ov)
                setViewError('')
              } else {
                setOverview(null)
                setViewError(active && !active.available ? active.error || T('知识库目录当前不可用', 'The library folder is unavailable') : '')
              }
            } catch (err) {
              if (!cancelled) {
                if (err && err.code === 'NO_LIBRARY') setOverview(null)
                else setViewError(errText(err))
              }
            } finally {
              busy = false
              if (!cancelled) setBooted(true)
            }
          }
          poll()
          var timer = setInterval(poll, 2000)
          return function () {
            cancelled = true
            clearInterval(timer)
          }
        },
        [dataTick],
      )
      useEffect(
        function () {
          if (!overview) return
          var head = overview.recentChanges && overview.recentChanges[0] ? overview.recentChanges[0].id : ''
          var key = overview.library.id + '|' + head
          if (!lastHeadRef.current) {
            lastHeadRef.current = key
            return
          }
          if (lastHeadRef.current !== key) {
            lastHeadRef.current = key
            setDataTick(function (t) { return t + 1 })
          }
        },
        [overview],
      )
      var activeId = overview ? overview.library.id : ''
      useEffect(
        function () {
          if (activeId === activeIdRef.current) return
          activeIdRef.current = activeId
          setView('home')
          setPagePath(null)
          setPagesSeed('')
          setShowSetup(false)
          dirtyEditRef.current = false
        },
        [activeId],
      )

      var setupDone = function () {
        setShowSetup(false)
        setView('home')
        setPagePath(null)
        setPagesSeed('')
        lastHeadRef.current = ''
        showToast(T('知识库已就绪。', 'Your library is ready.'), 'success')
        refresh()
      }
      function openSource(sourceId, version) {
        setRawModal({ sourceId: sourceId, version: version || '' })
      }
      // Any navigation away from a page that is being edited must not silently
      // drop the draft. Confirm once, then clear the guard before leaving.
      function withDiscardGuard(action) {
        if (!dirtyEditRef.current) {
          action()
          return
        }
        setConfirm({
          title: T('放弃未保存的修改？', 'Discard unsaved changes?'),
          message: T('当前页面还在编辑中。离开会丢失尚未保存的修改；可以先取消，保存后再离开。', 'This page is still being edited. Leaving discards unsaved changes; cancel to go back and save first.'),
          confirmLabel: T('放弃并离开', 'Discard and leave'),
          danger: true,
          onConfirm: function () {
            dirtyEditRef.current = false
            action()
          },
        })
      }
      function openPage(path) {
        withDiscardGuard(function () {
          setView('page')
          setPagePath(path)
        })
      }
      function navigate(next) {
        if (next === 'page') return
        withDiscardGuard(function () {
          setView(next)
          setPagePath(null)
          if (next === 'pages') setPagesSeed('')
        })
      }
      function openDraftPages() {
        withDiscardGuard(function () {
          setPagesSeed('draft')
          setView('pages')
          setPagePath(null)
        })
      }
      function onAdded(result) {
        if (result.duplicate) {
          showToast(T('这份资料已经在知识库中：', 'This material is already in the library: ') + result.sourceId + '（' + result.versionId + '），未重复收录。', 'info')
        } else {
          var s = result.source || {}
          var tail = ''
          if (result.queued) tail = T('，正在开始编译。', '; compiling starts now.')
          else if (s.status === 'pending') tail = T('，已进入「待编译」。批量闲时模式请在收件箱点「批量编译」。', '; it is pending. Approve a batch in the inbox when using batch-idle mode.')
          showToast((result.isNewVersion ? T('已保存新版本：', 'New version saved: ') : T('已收录：', 'Added: ')) + (s.title || '') + tail, 'success')
        }
        refresh()
      }
      function activateLibrary(event) {
        var id = event.target.value
        if (dirtyEditRef.current) {
          showToast(T('当前页面还在编辑，请先保存或取消编辑，再切换知识库。', 'This page is still being edited. Save or cancel the edit before switching libraries.'), 'info')
          refresh()
          return
        }
        api('/libraries/activate', { libraryId: id })
          .then(function () {
            setView('home')
            setPagePath(null)
            setPagesSeed('')
            lastHeadRef.current = ''
            refresh()
          })
          .catch(function (err) { showToast(errText(err), 'error') })
      }
      function requestRemove() {
        if (!overview) return
        var lib = overview.library
        setConfirm({
          title: T('移出知识库列表？', 'Remove from the library list?'),
          message: T('只会取消这个插件对「', 'This only unregisters “') + lib.name + T('」文件夹的登记，不会删除任何文件。之后还可以用「打开已有文件夹」找回来。', '” from this plugin; no files are deleted. You can open the same folder again later.'),
          confirmLabel: T('移出列表', 'Remove from list'),
          danger: true,
          onConfirm: function () {
            return api('/libraries/remove', { libraryId: lib.id }).then(function () {
              setView('home')
              setPagePath(null)
              setPagesSeed('')
              lastHeadRef.current = ''
              showToast(T('已移出列表，文件仍保留在原处。', 'Removed from the list; files remain in place.'), 'success')
              refresh()
            })
          },
        })
      }

      if (!booted || !info) {
        return h('div', { className: 'lw-page' }, style, h('div', { className: 'lw-boot' }, !booted ? [h(Spinner, { key: 's' }), h('span', { key: 't' }, T('正在打开知识库…', 'Opening knowledge base…'))] : [h(Notice, { key: 'e', kind: 'error' }, viewError || T('无法读取知识库登记信息。', 'Could not read the library registry.')), h(Btn, { key: 'r', onClick: refresh }, T('重试', 'Retry'))]))
      }
      var hasAvailable = (info.libraries || []).some(function (l) { return l.available })
      if (showSetup || (!hasAvailable && !overview)) {
        return h(
          'div',
          { className: 'lw-page lw-setup-page' },
          style,
          h(EmptySetup, {
            info: info,
            onDone: setupDone,
            showToast: showToast,
            canCancel: Boolean(overview) && showSetup,
            onCancel: function () { setShowSetup(false) },
          }),
          toast ? h('div', { className: 'lw-toast lw-toast-' + toast.kind, role: 'status' }, toast.message) : null,
        )
      }
      if (!overview) {
        if (viewError) {
          return h(
            'div',
            { className: 'lw-page' },
            style,
            h('div', { className: 'lw-boot lw-boot-col' }, h(Notice, { kind: 'error' }, viewError), h(Btn, { onClick: refresh }, T('重试', 'Retry'))),
          )
        }
        return h('div', { className: 'lw-page' }, style, h('div', { className: 'lw-boot' }, h(Spinner), h('span', null, T('正在打开知识库…', 'Opening knowledge base…'))))
      }

      var c = overview.counts
      var lib = overview.library
      var navItems = [
        { key: 'home', label: T('首页', 'Home') },
        { key: 'inbox', label: T('收件箱', 'Inbox'), count: c.pending + c.queued + c.compiling + c.errors },
        { key: 'pages', label: T('页面', 'Pages') },
        { key: 'changes', label: T('变更历史', 'History') },
        { key: 'lint', label: T('体检', 'Health'), count: c.issues },
        { key: 'settings', label: T('设置', 'Settings') },
      ]
      var activeNav = view === 'page' ? 'pages' : view
      var content = null
      if (view === 'home') {
        content = h(HomeView, {
          overview: overview,
          onChanged: refresh,
          showToast: showToast,
          onNavigate: navigate,
          onOpenPage: openPage,
          onAddSource: function () { setAddModal({}) },
        })
      } else if (view === 'inbox') {
        content = h(InboxView, {
          overview: overview,
          onChanged: refresh,
          showToast: showToast,
          onAddSource: function () { setAddModal({}) },
          onOpenSource: openSource,
          onOpenPage: openPage,
          onAdded: onAdded,
        })
      } else if (view === 'pages') {
        content = h(PagesView, {
          key: lib.id + '|pages|' + pagesSeed,
          libraryId: lib.id,
          initialStatus: pagesSeed,
          refreshNonce: dataTick,
          onOpenPage: openPage,
          onChanged: refresh,
          showToast: showToast,
        })
      } else if (view === 'page' && pagePath) {
        content = h(PageDetailView, {
          key: lib.id + '|' + pagePath,
          libraryId: lib.id,
          path: pagePath,
          refreshNonce: dataTick,
          onBack: function () {
            withDiscardGuard(function () {
              setView('pages')
              setPagePath(null)
            })
          },
          onOpenPage: openPage,
          onOpenSource: openSource,
          onUploadVersion: function (sourceId, title) { setAddModal({ versionOf: { id: sourceId, title: title } }) },
          onEditingChange: function (value) { dirtyEditRef.current = Boolean(value) },
          onChanged: refresh,
          showToast: showToast,
        })
      } else if (view === 'changes') {
        content = h(ChangesView, {
          libraryId: lib.id,
          refreshNonce: dataTick,
          onOpenPage: openPage,
          onChanged: refresh,
          showToast: showToast,
        })
      } else if (view === 'lint') {
        content = h(LintView, {
          libraryId: lib.id,
          refreshNonce: dataTick,
          onOpenPage: openPage,
          onChanged: refresh,
          showToast: showToast,
        })
      } else if (view === 'settings') {
        content = h(SettingsView, {
          key: lib.id,
          libraryId: lib.id,
          library: lib,
          overview: overview,
          info: info,
          onChanged: refresh,
          showToast: showToast,
          onOpenSetup: function () { setShowSetup(true) },
          onRequestRemove: requestRemove,
        })
      } else {
        content = h(HomeView, {
          overview: overview,
          onChanged: refresh,
          showToast: showToast,
          onNavigate: navigate,
          onOpenPage: openPage,
          onAddSource: function () { setAddModal({}) },
        })
      }

      return h(
        'div',
        { className: 'lw-page' },
        style,
        h(
          'header',
          { className: 'lw-head' },
          h(
            'div',
            { className: 'lw-brand' },
            h('span', { className: 'lw-brand-mark' }, h(WikiGlyph, { size: 21 })),
            h('div', { className: 'lw-brand-text' }, h('h1', null, T('知识库', 'Knowledge base')), h('p', null, T('本地 LLM Wiki · 文件即知识库', 'Local LLM Wiki · the files are the library'))),
          ),
          h(
            'div',
            { className: 'lw-head-right' },
            h(
              'select',
              {
                className: 'lw-select lw-lib-select',
                value: lib.id,
                onChange: activateLibrary,
                'aria-label': T('切换知识库', 'Switch library'),
                title: T('切换知识库', 'Switch library'),
              },
              (info.libraries || []).filter(function (l) { return l.available }).map(function (l) {
                return h('option', { key: l.id, value: l.id }, l.name)
              }),
            ),
            h(Btn, { variant: 'primary', onClick: function () { setAddModal({}) } }, T('＋ 收资料', '＋ Add material')),
          ),
        ),
        h(
          'div',
          { className: 'lw-statusbar' },
          h('button', { type: 'button', className: 'lw-status-chip', onClick: function () { navigate('inbox') } }, h('b', null, c.pending), T(' 待编译', ' pending')),
          h('button', { type: 'button', className: 'lw-status-chip', onClick: openDraftPages }, h('b', null, c.drafts), T(' 待确认', ' drafts')),
          h('button', { type: 'button', className: 'lw-status-chip', onClick: function () { navigate('lint') } }, h('b', null, c.issues), T(' 待整理', ' issues')),
          overview.queue.running || c.queued > 0
            ? h(
                'button',
                {
                  type: 'button',
                  className: 'lw-status-chip lw-status-chip-live',
                  onClick: function () { navigate('inbox') },
                  title: T('查看编译队列', 'Open the compile queue'),
                },
                overview.queue.running ? h(Spinner, { small: true }) : null,
                overview.queue.running
                  ? T('编译中 ', 'Compiling ') + c.compiling + (c.queued > 0 ? T(' · 已排队 ', ' · queued ') + c.queued : '')
                  : T('已排队 ', 'Queued ') + c.queued,
              )
            : null,
          h('span', { className: 'lw-status-mode' }, T('处理时机：', 'Processing: ') + modeText(lib.config.processingMode) + ' · ' + c.pages + T(' 页', ' pages') + (lib.config.paused ? T(' · 队列已暂停', ' · queue paused') : '')),
        ),
        h(
          'div',
          { className: 'lw-body' },
          h(
            'nav',
            { className: 'lw-nav', 'aria-label': T('知识库导航', 'Knowledge base navigation') },
            navItems.map(function (item) {
              return h(
                'button',
                {
                  key: item.key,
                  type: 'button',
                  className: 'lw-nav-btn' + (activeNav === item.key ? ' on' : ''),
                  onClick: function () { navigate(item.key) },
                },
                h('span', null, item.label),
                item.count ? h('span', { className: 'lw-nav-count' }, item.count) : null,
              )
            }),
            h('div', { className: 'lw-nav-spacer' }),
            h('div', { className: 'lw-nav-note' }, T('原件、页面和历史都在本机文件夹。\n本地保存不等于全程离线；编译会把相关资料发给所选模型。', 'Originals, pages and history stay in a local folder.\nLocal storage is not offline processing: compiling sends relevant text to the selected model.')),
          ),
          h(
            'main',
            { className: 'lw-main' },
            viewError ? h('div', { className: 'lw-main-error' }, h(Notice, { kind: 'error' }, viewError)) : null,
            content,
          ),
        ),
        addModal ? h(AddSourceModal, {
          library: lib,
          versionOf: addModal.versionOf || null,
          onClose: function () { setAddModal(null) },
          onAdded: onAdded,
        }) : null,
        rawModal ? h(RawSourceModal, {
          libraryId: lib.id,
          sourceId: rawModal.sourceId,
          version: rawModal.version,
          onClose: function () { setRawModal(null) },
        }) : null,
        confirm ? h(ConfirmModal, {
          title: confirm.title,
          message: confirm.message,
          confirmLabel: confirm.confirmLabel,
          danger: confirm.danger,
          onConfirm: confirm.onConfirm,
          onClose: function () { setConfirm(null) },
          showToast: showToast,
        }) : null,
        toast ? h('div', { className: 'lw-toast lw-toast-' + toast.kind, role: 'status' }, toast.message) : null,
      )
    }

    // ───────────────────────── styles ─────────────────────────
    var CSS = [
      '.lw-page{display:flex;flex-direction:column;height:100%;min-height:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-family:inherit;font-size:13px;line-height:1.5;overflow:hidden;position:relative}',
      '.lw-page *{box-sizing:border-box}',
      '.lw-boot{display:flex;align-items:center;justify-content:center;gap:10px;height:100%;color:var(--dsw-alias-label-secondary);font-size:12.5px;padding:24px}',
      '.lw-boot-col{flex-direction:column}',
      '.lw-head{display:flex;align-items:center;gap:14px;padding:12px 20px;border-bottom:1px solid var(--dsw-alias-border-l1);flex:0 0 auto;background:linear-gradient(180deg,color-mix(in srgb,var(--dsw-alias-brand-primary) 7%,transparent),transparent)}',
      '.lw-brand{display:flex;align-items:center;gap:10px;min-width:0}',
      '.lw-brand-mark{display:inline-flex;align-items:center;justify-content:center;width:34px;height:34px;border-radius:10px;color:#fff;background:linear-gradient(135deg,#3b6fd8,#2f9c93);flex:0 0 auto;box-shadow:0 4px 14px rgba(59,111,216,.22)}',
      '.lw-brand-text h1{margin:0;font-size:15px;font-weight:600;letter-spacing:.01em}',
      '.lw-brand-text p{margin:2px 0 0;font-size:11.5px;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:440px}',
      '.lw-head-right{margin-left:auto;display:flex;align-items:center;gap:8px;min-width:0}',
      '.lw-lib-select{max-width:230px;height:31px}',
      '.lw-statusbar{display:flex;align-items:center;gap:8px;padding:8px 20px;border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);flex:0 0 auto;flex-wrap:wrap}',
      '.lw-status-chip{display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 10px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-secondary);font:inherit;font-size:11.5px;cursor:pointer}',
      '.lw-status-chip b{color:var(--dsw-alias-label-primary);font-variant-numeric:tabular-nums}',
      '.lw-status-chip:hover{border-color:var(--dsw-alias-border-l2);color:var(--dsw-alias-label-primary)}',
      '.lw-status-chip-live{color:var(--dsw-alias-brand-primary);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 32%,var(--dsw-alias-border-l1));gap:5px}',
      '.lw-status-mode{margin-left:auto;font-size:11.5px;color:var(--dsw-alias-label-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.lw-body{flex:1;min-height:0;display:flex}',
      '.lw-nav{width:170px;flex:0 0 170px;border-right:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);padding:10px 8px;display:flex;flex-direction:column;gap:2px;overflow:auto}',
      '.lw-nav-btn{display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;border:1px solid transparent;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12.5px;padding:7px 10px;border-radius:8px;cursor:pointer;text-align:left;white-space:nowrap}',
      '.lw-nav-btn:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
      '.lw-nav-btn.on{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 12%,transparent);color:var(--dsw-alias-label-primary);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 28%,transparent);font-weight:600}',
      '.lw-nav-count{font-size:10.5px;background:var(--dsw-alias-bg-base);border-radius:999px;padding:1px 6px;color:var(--dsw-alias-label-secondary);min-width:18px;text-align:center;font-variant-numeric:tabular-nums}',
      '.lw-nav-spacer{flex:1;min-height:10px}',
      '.lw-nav-note{font-size:10.5px;color:var(--dsw-alias-label-secondary);line-height:1.55;padding:9px 8px 2px;border-top:1px solid var(--dsw-alias-border-l1);white-space:pre-line}',
      '.lw-main{flex:1;min-width:0;min-height:0;overflow:auto;padding:18px 22px 32px}',
      '.lw-main-error{max-width:1120px;margin:0 auto 12px}',
      '.lw-stack{display:flex;flex-direction:column;gap:14px;max-width:1120px;margin:0 auto;min-width:0}',
      '.lw-card{border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);border-radius:12px;padding:14px 16px;min-width:0}',
      '.lw-card h2{font-size:13.5px;font-weight:600;margin:0;line-height:1.4}',
      '.lw-card-head{display:flex;align-items:center;gap:10px;margin-bottom:10px;flex-wrap:wrap}',
      '.lw-card-head>.lw-btn:first-of-type{margin-left:auto}',
      '.lw-grow{flex:1;min-width:0}',
      '.lw-muted{color:var(--dsw-alias-label-secondary);font-size:11.5px}',
      '.lw-fineprint{font-size:11.5px;color:var(--dsw-alias-label-secondary);line-height:1.65;margin:8px 0 0}',
      '.lw-btn{display:inline-flex;align-items:center;justify-content:center;gap:6px;border:1px solid var(--dsw-alias-border-l1);border-radius:8px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);font:inherit;font-size:12.5px;font-weight:500;padding:6px 12px;cursor:pointer;white-space:nowrap;transition:filter .12s,background .12s,border-color .12s}',
      '.lw-btn:hover:not(:disabled){background:var(--dsw-alias-bg-overlay);border-color:var(--dsw-alias-border-l2)}',
      '.lw-btn:disabled{opacity:.45;cursor:default}',
      '.lw-btn-primary{background:var(--dsw-alias-brand-primary);border-color:transparent;color:#fff}',
      '.lw-btn-primary:hover:not(:disabled){background:var(--dsw-alias-brand-primary);border-color:transparent;filter:brightness(1.08)}',
      '.lw-btn-danger{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 38%,var(--dsw-alias-border-l1))}',
      '.lw-btn-danger:hover:not(:disabled){background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 9%,var(--dsw-alias-bg-overlay));border-color:var(--dsw-alias-state-error-primary)}',
      '.lw-btn-ghost{background:transparent;border-color:transparent;color:var(--dsw-alias-label-secondary)}',
      '.lw-btn-ghost:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border-color:transparent}',
      '.lw-btn-small{font-size:11.5px;padding:4px 9px;border-radius:7px}',
      '.lw-input,.lw-select,.lw-textarea{font:inherit;font-size:12.5px;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:7px 10px;outline:none;min-width:0;max-width:100%}',
      '.lw-input,.lw-textarea{width:100%}',
      '.lw-select{width:auto}',
      '.lw-input:focus,.lw-select:focus,.lw-textarea:focus{border-color:var(--dsw-alias-brand-primary);box-shadow:0 0 0 2px color-mix(in srgb,var(--dsw-alias-brand-primary) 18%,transparent)}',
      '.lw-input::placeholder,.lw-textarea::placeholder{color:var(--dsw-alias-label-secondary);opacity:.7}',
      '.lw-textarea{resize:vertical;min-height:100px;line-height:1.6}',
      '.lw-textarea-tall{min-height:220px}',
      '.lw-textarea-body{min-height:380px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px}',
      '.lw-field{display:flex;flex-direction:column;gap:5px;font-size:11.5px;color:var(--dsw-alias-label-secondary);min-width:0}',
      '.lw-field>span{font-weight:500}',
      '.lw-field small{font-size:11px;line-height:1.55;color:var(--dsw-alias-label-secondary)}',
      '.lw-field>.lw-select{width:100%}',
      '.lw-form{display:flex;flex-direction:column;gap:12px}',
      '.lw-form-row{display:flex;gap:12px;align-items:flex-end}',
      '.lw-form-wrap{flex-wrap:wrap}',
      '.lw-form-row>*{flex:1;min-width:0}',
      '.lw-form-actions{display:flex;justify-content:flex-end;gap:8px;flex-wrap:wrap}',
      '.lw-align-start{justify-content:flex-start}',
      '.lw-pill{display:inline-flex;align-items:center;gap:4px;border-radius:999px;padding:1px 7px;font-size:10.5px;line-height:1.55;white-space:nowrap;border:1px solid transparent;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary)}',
      '.lw-pill-brand{color:var(--dsw-alias-brand-primary);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 10%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 30%,transparent)}',
      '.lw-pill-success{color:var(--dsw-alias-state-success-primary);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 10%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 30%,transparent)}',
      '.lw-pill-warn{color:var(--dsw-alias-state-warn-primary);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 10%,transparent);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 32%,transparent)}',
      '.lw-notice{border-radius:9px;padding:8px 11px;font-size:12px;line-height:1.6;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);word-break:break-word}',
      '.lw-notice-info{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 6%,var(--dsw-alias-bg-layer-1));border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 22%,var(--dsw-alias-border-l1))}',
      '.lw-notice-error{color:var(--dsw-alias-state-error-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 38%,var(--dsw-alias-border-l1));background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 7%,transparent)}',
      '.lw-notice-warn{color:var(--dsw-alias-label-primary);border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 38%,var(--dsw-alias-border-l1));background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 8%,transparent)}',
      '.lw-list{display:flex;flex-direction:column}',
      '.lw-row{display:flex;flex-direction:column;gap:4px;text-align:left;width:100%;font:inherit;color:inherit;border:0;border-top:1px solid var(--dsw-alias-border-l1);background:transparent;padding:10px 4px;cursor:pointer}',
      '.lw-row:first-child{border-top:0}',
      '.lw-row:hover{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 5%,transparent)}',
      '.lw-row-wrap{display:flex;align-items:flex-start;gap:8px;border-top:1px solid var(--dsw-alias-border-l1)}',
      '.lw-row-wrap:first-child{border-top:0}',
      '.lw-row-wrap>.lw-row{border-top:0;flex:1;min-width:0}',
      '.lw-row-aside{flex:0 0 auto;padding:10px 2px 0 0}',
      '.lw-row-head{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.lw-row-title{font-size:12.5px;font-weight:600}',
      '.lw-row-summary{font-size:11.5px;color:var(--dsw-alias-label-secondary);line-height:1.55;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}',
      '.lw-row-meta{font-size:10.5px;color:var(--dsw-alias-label-secondary);opacity:.82;word-break:break-all}',
      '.lw-queue{display:flex;align-items:flex-start;gap:14px;justify-content:space-between;flex-wrap:wrap;border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 24%,var(--dsw-alias-border-l1));background:linear-gradient(135deg,color-mix(in srgb,var(--dsw-alias-brand-primary) 6%,var(--dsw-alias-bg-layer-1)),var(--dsw-alias-bg-layer-1) 60%)}',
      '.lw-queue-main{flex:1;min-width:240px}',
      '.lw-queue-head{display:flex;align-items:center;gap:7px;flex-wrap:wrap;margin-bottom:4px}',
      '.lw-queue-title{font-size:12.5px;font-weight:600}',
      '.lw-queue-line{font-size:11.5px;color:var(--dsw-alias-label-secondary);line-height:1.6}',
      '.lw-queue-actions{display:flex;gap:6px;flex-wrap:wrap;align-items:center}',
      '.lw-grid-2{display:grid;grid-template-columns:1fr 1fr;gap:14px;min-width:0}',
      '.lw-welcome{padding:18px 20px;background:linear-gradient(135deg,color-mix(in srgb,var(--dsw-alias-brand-primary) 9%,var(--dsw-alias-bg-layer-1)),var(--dsw-alias-bg-layer-1) 62%)}',
      '.lw-welcome h2{font-size:16px;margin-bottom:6px}',
      '.lw-welcome p{margin:0 0 8px;font-size:12.5px;color:var(--dsw-alias-label-secondary)}',
      '.lw-steps{margin:8px 0 14px;padding-left:20px;font-size:12.5px;line-height:1.8}',
      '.lw-steps b{font-weight:600}',
      '.lw-steps span{color:var(--dsw-alias-label-secondary)}',
      '.lw-tip ul{margin:8px 0 0;padding-left:20px;font-size:12px;color:var(--dsw-alias-label-secondary);line-height:1.8}',
      '.lw-tip p{margin:4px 0 0;font-size:12px;color:var(--dsw-alias-label-secondary);word-break:break-all}',
      '.lw-bulk{display:flex;align-items:center;gap:8px;margin:0 0 8px;flex-wrap:wrap}',
      '.lw-check{display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto}',
      '.lw-check input{accent-color:var(--dsw-alias-brand-primary);width:15px;height:15px;cursor:pointer}',
      '.lw-check-text{gap:6px;font-size:11.5px;color:var(--dsw-alias-label-secondary);cursor:pointer}',
      '.lw-source{border-top:1px solid var(--dsw-alias-border-l1);padding:11px 2px;display:flex;flex-direction:column;gap:8px}',
      '.lw-source:first-child{border-top:0}',
      '.lw-source-top{display:flex;align-items:flex-start;gap:9px}',
      '.lw-source-dot{width:8px;height:8px;border-radius:50%;margin:6px 4px 0;background:var(--dsw-alias-state-idle-primary);flex:0 0 auto}',
      '.lw-dot-compiling,.lw-dot-queued{background:var(--dsw-alias-state-warn-primary)}',
      '.lw-dot-compiled{background:var(--dsw-alias-state-success-primary)}',
      '.lw-dot-error{background:var(--dsw-alias-state-error-primary)}',
      '.lw-source-main{min-width:0;flex:1;display:flex;flex-direction:column;gap:3px}',
      '.lw-source-title-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.lw-source-title{font-size:12.5px;font-weight:600}',
      '.lw-source-meta{font-size:10.5px;color:var(--dsw-alias-label-secondary)}',
      '.lw-source-error{font-size:11.5px;color:var(--dsw-alias-state-error-primary);line-height:1.55;word-break:break-word}',
      '.lw-source-actions{display:flex;gap:5px;flex-wrap:wrap;margin-left:24px}',
      '.lw-tabs{display:flex;gap:2px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);border-radius:9px;padding:2px;align-self:flex-start;max-width:100%}',
      '.lw-tabs button{border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11.5px;padding:4px 10px;border-radius:7px;cursor:pointer;white-space:nowrap}',
      '.lw-tabs button:hover{color:var(--dsw-alias-label-primary)}',
      '.lw-tabs button.on{background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);box-shadow:0 1px 3px rgba(0,0,0,.14)}',
      '.lw-tabs-scroll{overflow:auto;align-self:auto}',
      '.lw-chips,.lw-chip-list{display:flex;flex-wrap:wrap;gap:5px}',
      '.lw-chip{display:inline-flex;align-items:center;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);border-radius:999px;padding:2px 9px;font:inherit;font-size:10.5px;white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis}',
      '.lw-chip.on{color:var(--dsw-alias-brand-primary);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 32%,transparent);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 10%,transparent)}',
      '.lw-chip-btn{cursor:pointer}',
      '.lw-chip-btn:hover{color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2)}',
      '.lw-toolbar{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-bottom:10px}',
      '.lw-toolbar .lw-input{flex:1;min-width:180px;width:auto}',
      '.lw-toolbar .lw-select{width:auto}',
      '.lw-empty{display:flex;flex-direction:column;align-items:center;text-align:center;gap:6px;padding:28px 12px;color:var(--dsw-alias-label-secondary)}',
      '.lw-empty-icon{width:36px;height:36px;border-radius:50%;display:flex;align-items:center;justify-content:center;background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 14%,transparent);color:var(--dsw-alias-state-success-primary);font-size:16px}',
      '.lw-empty-title{font-size:12.5px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.lw-empty-hint{font-size:11.5px;line-height:1.65;max-width:460px}',
      '.lw-empty-actions{margin-top:6px}',
      '.lw-loading{display:flex;align-items:center;gap:8px;color:var(--dsw-alias-label-secondary);font-size:12px;padding:16px 4px}',
      '.lw-inline-loading{display:flex;align-items:center;gap:5px;font-size:11px;color:var(--dsw-alias-label-secondary);margin-top:6px}',
      '.lw-spinner{width:15px;height:15px;border-radius:50%;border:2px solid color-mix(in srgb,var(--dsw-alias-label-secondary) 35%,transparent);border-top-color:var(--dsw-alias-brand-primary);animation:lw-spin .8s linear infinite;display:inline-block;flex:0 0 auto}',
      '.lw-spinner-small{width:11px;height:11px;border-width:1.5px}',
      '@keyframes lw-spin{to{transform:rotate(360deg)}}',
      '.lw-article{padding:18px 20px}',
      '.lw-article-head{display:flex;justify-content:space-between;gap:12px;align-items:flex-start;flex-wrap:wrap}',
      '.lw-article-title-wrap{min-width:0;flex:1}',
      '.lw-article-title{font-size:19px;font-weight:650;line-height:1.35;letter-spacing:.01em;overflow-wrap:anywhere}',
      '.lw-pills-row{display:flex;flex-wrap:wrap;gap:5px;margin-top:7px;align-items:center}',
      '.lw-path{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:10.5px;color:var(--dsw-alias-label-secondary);margin-top:5px;opacity:.78;word-break:break-all}',
      '.lw-article-actions{display:flex;gap:5px;flex-wrap:wrap;justify-content:flex-end}',
      '.lw-article-summary{margin:10px 0 0;padding:8px 11px;background:var(--dsw-alias-bg-layer-2);border-radius:8px;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:1.6}',
      '.lw-md{margin-top:14px;font-size:13px;line-height:1.78;overflow-wrap:anywhere}',
      '.lw-md-h{margin:18px 0 6px;font-weight:600;line-height:1.4}',
      '.lw-md-h1{font-size:17px}',
      '.lw-md-h2{font-size:15px}',
      '.lw-md-h3{font-size:13.5px}',
      '.lw-md-h4{font-size:13px}',
      '.lw-md-p{white-space:pre-wrap;margin:8px 0}',
      '.lw-md-list{margin:7px 0;padding-left:22px}',
      '.lw-md-list li{margin:3px 0}',
      '.lw-md-quote{margin:8px 0;padding:4px 12px;border-left:3px solid color-mix(in srgb,var(--dsw-alias-brand-primary) 45%,transparent);color:var(--dsw-alias-label-secondary);white-space:pre-wrap}',
      '.lw-md-hr{border:0;border-top:1px solid var(--dsw-alias-border-l1);margin:14px 0}',
      '.lw-code{margin:10px 0;padding:11px 12px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);overflow:auto;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;line-height:1.6;white-space:pre}',
      '.lw-inline-code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:.92em;background:var(--dsw-alias-bg-layer-2);padding:1px 4px;border-radius:4px}',
      '.lw-table-wrap{overflow:auto;margin:10px 0}',
      '.lw-md-table{border-collapse:collapse;width:100%;font-size:12px;line-height:1.55}',
      '.lw-md-table th,.lw-md-table td{border:1px solid var(--dsw-alias-border-l1);padding:6px 9px;text-align:left;vertical-align:top}',
      '.lw-md-table th{background:var(--dsw-alias-bg-layer-2);font-weight:600}',
      '.lw-wikilink{display:inline;border:0;background:none;padding:0;margin:0;font:inherit;color:var(--dsw-alias-brand-primary);cursor:pointer;text-decoration:none;border-bottom:1px dashed color-mix(in srgb,var(--dsw-alias-brand-primary) 45%,transparent);line-height:inherit;text-align:left}',
      '.lw-wikilink:hover{border-bottom-style:solid}',
      '.lw-link{color:var(--dsw-alias-brand-primary);text-decoration:none}',
      '.lw-link:hover{text-decoration:underline}',
      '.lw-page-detail{max-width:1180px;margin:0 auto;display:flex;flex-direction:column;gap:10px;min-width:0}',
      '.lw-detail-top{display:flex;align-items:center;gap:8px}',
      '.lw-detail-layout{display:grid;grid-template-columns:minmax(0,1fr) 280px;gap:14px;align-items:start;min-width:0}',
      '.lw-detail-side{display:flex;flex-direction:column;gap:10px;min-width:0}',
      '.lw-side-card{padding:12px 14px}',
      '.lw-side-card h3{margin:0 0 8px;font-size:12px;font-weight:600}',
      '.lw-side-note{font-size:11px;color:var(--dsw-alias-label-secondary);line-height:1.6;margin:6px 0 0;word-break:break-word}',
      '.lw-link-buttons{display:flex;flex-direction:column;gap:5px;align-items:flex-start}',
      '.lw-backlink{font-size:12px}',
      '.lw-history{display:flex;flex-direction:column;gap:9px}',
      '.lw-history-row{border-top:1px solid var(--dsw-alias-border-l1);padding-top:8px;display:flex;flex-direction:column;gap:3px;align-items:flex-start}',
      '.lw-history-row:first-child{border-top:0;padding-top:0}',
      '.lw-history-head{display:flex;align-items:center;gap:5px;flex-wrap:wrap;width:100%}',
      '.lw-history-time{font-size:10.5px;color:var(--dsw-alias-label-secondary);margin-left:auto}',
      '.lw-history-title{font-size:11.5px;font-weight:500;line-height:1.45;word-break:break-word}',
      '.lw-history-meta{font-size:10.5px;color:var(--dsw-alias-label-secondary);line-height:1.5;word-break:break-word}',
      '.lw-changes{display:flex;flex-direction:column;gap:8px}',
      '.lw-change{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:10px 12px;background:var(--dsw-alias-bg-base)}',
      '.lw-change.open{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 32%,var(--dsw-alias-border-l1))}',
      '.lw-change-head{display:flex;gap:10px;justify-content:space-between;align-items:flex-start;flex-wrap:wrap}',
      '.lw-change-main{min-width:0;flex:1}',
      '.lw-change-title-row{display:flex;align-items:center;gap:6px;flex-wrap:wrap}',
      '.lw-change-title{font-size:12.5px;font-weight:600}',
      '.lw-change-meta{font-size:10.5px;color:var(--dsw-alias-label-secondary);margin-top:3px;line-height:1.55;word-break:break-word}',
      '.lw-change-summary{font-size:11.5px;color:var(--dsw-alias-label-secondary);margin-top:3px;line-height:1.55}',
      '.lw-change-warning{font-size:11px;color:var(--dsw-alias-state-warn-primary);margin-top:4px;line-height:1.55}',
      '.lw-change-actions{display:flex;gap:5px;flex-wrap:wrap}',
      '.lw-change-detail{margin-top:10px;display:flex;flex-direction:column;gap:10px}',
      '.lw-diff-page{border-top:1px solid var(--dsw-alias-border-l1);padding-top:8px}',
      '.lw-diff-head{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:5px}',
      '.lw-diff-stat{font-size:10.5px;color:var(--dsw-alias-label-secondary);white-space:nowrap}',
      '.lw-diff{margin:0;padding:9px 10px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);overflow:auto;max-height:440px;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;line-height:1.55;white-space:pre}',
      '.lw-diff-line{display:block}',
      '.lw-diff-add{color:var(--dsw-alias-state-success-primary);background:color-mix(in srgb,var(--dsw-alias-state-success-primary) 9%,transparent)}',
      '.lw-diff-del{color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 9%,transparent)}',
      '.lw-diff-same{color:var(--dsw-alias-label-secondary)}',
      '.lw-issues{display:flex;flex-direction:column}',
      '.lw-issue{display:flex;gap:10px;justify-content:space-between;align-items:flex-start;border-top:1px solid var(--dsw-alias-border-l1);padding:10px 2px}',
      '.lw-issue:first-child{border-top:0}',
      '.lw-issue-main{min-width:0;flex:1}',
      '.lw-issue-head{display:flex;gap:6px;align-items:flex-start}',
      '.lw-issue-msg{font-size:12px;line-height:1.6;overflow-wrap:anywhere}',
      '.lw-issue-path{margin-top:4px}',
      '.lw-issue-related{display:flex;flex-wrap:wrap;gap:5px;margin-top:5px}',
      '.lw-settings-title h1{margin:0 0 4px;font-size:18px;font-weight:650}',
      '.lw-settings-title p{margin:0;font-size:12px;color:var(--dsw-alias-label-secondary);line-height:1.65}',
      '.lw-settings-box{margin-top:12px;padding-top:12px;border-top:1px solid var(--dsw-alias-border-l1)}',
      '.lw-settings-box h3{margin:0 0 6px;font-size:12px;font-weight:600}',
      '.lw-help-list{margin:0 0 10px;padding-left:18px;font-size:11.5px;line-height:1.7;color:var(--dsw-alias-label-secondary)}',
      '.lw-effective{font-size:12px;line-height:1.6;padding:8px 10px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1)}',
      '.lw-switch-row{display:flex;gap:16px;justify-content:space-between;align-items:center;margin-top:4px}',
      '.lw-switch-text{display:flex;flex-direction:column;gap:3px;min-width:0}',
      '.lw-switch-text b{font-size:12.5px;font-weight:600}',
      '.lw-switch-text span{font-size:11.5px;line-height:1.6;color:var(--dsw-alias-label-secondary)}',
      '.lw-switch{appearance:none;-webkit-appearance:none;width:34px;height:19px;border-radius:999px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l2);position:relative;cursor:pointer;flex:0 0 auto;transition:background .15s;margin:0}',
      '.lw-switch:after{content:"";position:absolute;top:2px;left:2px;width:13px;height:13px;border-radius:50%;background:var(--dsw-alias-label-secondary);transition:transform .15s,background .15s}',
      '.lw-switch:checked{background:var(--dsw-alias-brand-primary);border-color:transparent}',
      '.lw-switch:checked:after{transform:translateX(15px);background:#fff}',
      '.lw-switch:disabled{opacity:.5;cursor:default}',
      '.lw-kv{display:flex;gap:10px;align-items:flex-start;font-size:11.5px;margin:6px 0;color:var(--dsw-alias-label-secondary)}',
      '.lw-kv>span{flex:0 0 120px}',
      '.lw-kv code{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11px;word-break:break-all;color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2);padding:3px 6px;border-radius:5px;flex:1}',
      '.lw-kv-soft{opacity:.82}',
      '.lw-danger-zone{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 26%,var(--dsw-alias-border-l1))}',
      '.lw-choice-grid{display:grid;grid-template-columns:1fr 1fr;gap:9px;margin-top:4px}',
      '.lw-choice{display:flex;flex-direction:column;gap:4px;align-items:flex-start;text-align:left;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);border-radius:10px;padding:10px 12px;font:inherit;cursor:pointer;min-width:0}',
      '.lw-choice:hover:not(:disabled){border-color:var(--dsw-alias-border-l2)}',
      '.lw-choice.on{border-color:var(--dsw-alias-brand-primary);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 8%,var(--dsw-alias-bg-base));box-shadow:0 0 0 1px color-mix(in srgb,var(--dsw-alias-brand-primary) 32%,transparent)}',
      '.lw-choice:disabled{opacity:.6;cursor:default}',
      '.lw-choice b{font-size:12.5px;font-weight:600}',
      '.lw-choice span{font-size:11px;line-height:1.6;color:var(--dsw-alias-label-secondary)}',
      '.lw-setup-page{align-items:flex-start;justify-content:center;overflow:auto;padding:28px 20px}',
      '.lw-setup-wrap{width:100%;display:flex;justify-content:center}',
      '.lw-setup{width:100%;max-width:760px;display:flex;flex-direction:column;gap:12px}',
      '.lw-setup-hero{text-align:center;padding:12px 0 4px}',
      '.lw-setup-mark{display:inline-flex;align-items:center;justify-content:center;width:48px;height:48px;border-radius:15px;color:#fff;background:linear-gradient(135deg,#3b6fd8,#2f9c93);margin-bottom:8px;box-shadow:0 8px 24px rgba(59,111,216,.25)}',
      '.lw-setup-hero h1{font-size:20px;font-weight:650;margin:0 0 8px;letter-spacing:.01em}',
      '.lw-setup-hero p{margin:0 auto;max-width:620px;font-size:12.5px;line-height:1.7;color:var(--dsw-alias-label-secondary)}',
      '.lw-setup-tabs{display:flex;gap:2px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);border-radius:10px;padding:3px;align-self:center}',
      '.lw-setup-tabs button{border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;padding:6px 16px;border-radius:8px;cursor:pointer}',
      '.lw-setup-tabs button.on{background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);box-shadow:0 1px 3px rgba(0,0,0,.14)}',
      '.lw-setup-card{display:flex;flex-direction:column;gap:13px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);border-radius:14px;padding:18px 20px}',
      '.lw-setup-actions{display:flex;justify-content:flex-end;gap:8px}',
      '.lw-setup-cancel{display:flex;justify-content:center;align-self:center}',
      '.lw-modal-backdrop{position:fixed;inset:0;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;padding:24px;z-index:1000}',
      '.lw-modal{width:min(520px,100%);max-height:calc(100% - 48px);display:flex;flex-direction:column;border-radius:14px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-overlay);box-shadow:0 18px 60px rgba(0,0,0,.35);overflow:hidden}',
      '.lw-modal-wide{width:min(760px,100%)}',
      '.lw-modal-head{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:13px 16px;border-bottom:1px solid var(--dsw-alias-border-l1)}',
      '.lw-modal-head h2{margin:0;font-size:13.5px;font-weight:600}',
      '.lw-icon-btn{border:0;background:transparent;color:var(--dsw-alias-label-secondary);font-size:20px;line-height:1;width:28px;height:28px;border-radius:8px;cursor:pointer}',
      '.lw-icon-btn:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
      '.lw-modal-body{padding:14px 16px;overflow:auto;min-height:0}',
      '.lw-modal-foot{display:flex;justify-content:flex-end;gap:8px;padding:12px 16px;border-top:1px solid var(--dsw-alias-border-l1)}',
      '.lw-confirm-text{font-size:12.5px;line-height:1.7;margin:0}',
      '.lw-drop{display:flex;flex-direction:column;align-items:center;justify-content:center;gap:5px;text-align:center;border:1.5px dashed var(--dsw-alias-border-l2);border-radius:11px;background:var(--dsw-alias-bg-base);padding:30px 16px;cursor:pointer;color:var(--dsw-alias-label-secondary);font-size:11.5px;line-height:1.55;min-height:150px}',
      '.lw-drop:hover,.lw-drop.over{border-color:var(--dsw-alias-brand-primary);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 6%,var(--dsw-alias-bg-base))}',
      '.lw-drop b{font-size:12.5px;color:var(--dsw-alias-label-primary);font-weight:500}',
      '.lw-raw{display:flex;flex-direction:column;gap:9px}',
      '.lw-raw-title{font-size:14px;font-weight:600}',
      '.lw-raw-sub{font-size:11px;color:var(--dsw-alias-label-secondary);margin-top:3px;line-height:1.5;word-break:break-all}',
      '.lw-raw-meta{display:flex;flex-direction:column;gap:6px}',
      '.lw-raw-text{margin:0;padding:12px;border-radius:9px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);overflow:auto;max-height:55vh;white-space:pre-wrap;word-break:break-word;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;line-height:1.65}',
      '.lw-toast{position:absolute;left:50%;bottom:20px;transform:translateX(-50%);z-index:1100;max-width:min(660px,calc(100% - 40px));padding:9px 14px;border-radius:10px;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-overlay);color:var(--dsw-alias-label-primary);box-shadow:0 10px 34px rgba(0,0,0,.28);font-size:12px;line-height:1.55;text-align:center}',
      '.lw-toast-success{border-color:color-mix(in srgb,var(--dsw-alias-state-success-primary) 42%,var(--dsw-alias-border-l1))}',
      '.lw-toast-error{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 46%,var(--dsw-alias-border-l1));color:var(--dsw-alias-state-error-primary)}',
      '.lw-side-ico{width:24px;height:24px;display:inline-flex;align-items:center;justify-content:center;color:currentColor;opacity:.9}',
      '.lw-side-ico.active{opacity:1}',
      '.lw-chat-toggle{display:inline-flex;align-items:center;gap:5px;height:26px;padding:0 7px 0 6px;border-radius:999px;border:1px solid var(--dsw-alias-border-l1);background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11.5px;line-height:1;cursor:pointer;white-space:nowrap;transition:background .12s,border-color .12s,color .12s}',
      '.lw-chat-toggle:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}',
      '.lw-chat-toggle.on{color:var(--dsw-alias-brand-primary);border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 35%,var(--dsw-alias-border-l1));background:color-mix(in srgb,var(--dsw-alias-brand-primary) 8%,transparent)}',
      '.lw-chat-toggle:disabled{opacity:.6;cursor:default}',
      '.lw-chat-toggle svg{flex:0 0 auto}',
      '.lw-chat-toggle-label{font-weight:500}',
      '.lw-chat-switch{position:relative;width:22px;height:13px;border-radius:999px;background:color-mix(in srgb,var(--dsw-alias-label-secondary) 32%,transparent);transition:background .15s;flex:0 0 auto}',
      '.lw-chat-toggle.on .lw-chat-switch{background:var(--dsw-alias-brand-primary)}',
      '.lw-chat-knob{position:absolute;top:2px;left:2px;width:9px;height:9px;border-radius:50%;background:#fff;transition:transform .15s}',
      '.lw-chat-toggle.on .lw-chat-knob{transform:translateX(9px)}',
      '@media (max-width:1080px){.lw-detail-layout{grid-template-columns:1fr}.lw-detail-side{display:grid;grid-template-columns:1fr 1fr;align-items:start}.lw-detail-side>.lw-card:last-child{grid-column:1/-1}}',
      '@media (max-width:860px){.lw-grid-2{grid-template-columns:1fr}.lw-body{flex-direction:column}.lw-nav{width:auto;flex:0 0 auto;flex-direction:row;overflow-x:auto;border-right:0;border-bottom:1px solid var(--dsw-alias-border-l1);padding:6px 10px}.lw-nav-btn{width:auto}.lw-nav-spacer,.lw-nav-note{display:none}.lw-status-mode{display:none}.lw-detail-side{grid-template-columns:1fr}}',
      '@media (max-width:620px){.lw-choice-grid{grid-template-columns:1fr}.lw-form-row{flex-direction:column;align-items:stretch}.lw-kv{flex-direction:column;gap:3px}.lw-kv>span{flex-basis:auto}.lw-head{padding:10px 12px;gap:8px}.lw-brand-text p{display:none}.lw-main{padding:14px 12px 26px}.lw-statusbar{padding:7px 12px}.lw-article{padding:14px}}',
    ].join('\n')

    // ───────────────────────── registration ─────────────────────────
    function apply(ctx) {
      ctxRef = ctx
      // The composer switch lives outside the knowledge-base page (it renders
      // in every chat), so the stylesheet must be present even before the
      // page has ever been opened. Without this the switch would fall back to
      // unstyled host button styles and be easy to miss.
      try {
        if (typeof document !== 'undefined' && document.head) {
          ctx.effect(function () {
            var el = document.createElement('style')
            el.setAttribute('data-llm-wiki-style', '1')
            el.textContent = CSS
            document.head.appendChild(el)
            return function () {
              if (el.parentNode) el.parentNode.removeChild(el)
            }
          })
        }
      } catch (error) {
        console.error('[llm-wiki] global style injection failed', error)
      }
      try {
        ctx.slots.inject('sidebar.panellist', function () {
          return ctx.slots.register(
            {
              name: 'sidebar.panellist',
              id: 'llm-wiki',
              order: 22,
              label: function () {
                return T('知识库', 'Knowledge base')
              },
            },
            function (props) {
              return h(SidebarIcon, props)
            },
          )
        })
        ctx.slots.inject('main', function () {
          return ctx.slots.register({ name: 'main', key: 'llm-wiki' }, function () {
            return h(Page)
          })
        })
        ctx.slots.inject('conversation.input.left', function () {
          return ctx.slots.register(
            { name: 'conversation.input.left', id: 'llm-wiki-retrieval', order: 20 },
            function (props) {
              return h(RetrievalToggle, props)
            },
          )
        })
        console.log('[llm-wiki] client ready: sidebar panel + knowledge base page + composer retrieval switch')
      } catch (error) {
        console.error('[llm-wiki] slot registration failed', error)
      }
    }

    return { inject: ['slots'], apply: apply }
  },
})
