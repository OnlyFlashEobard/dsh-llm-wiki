#!/usr/bin/env node
/**
 * Lightweight contract check for the bundle: manifest fields, exported files,
 * locale/detail paths, icon sanity and JavaScript syntax. No external deps.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, existsSync, statSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const failures = []
const check = (cond, message) => {
  if (!cond) failures.push(message)
}

async function main() {
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
  check(pkg.name === 'dsh-llm-wiki', 'package name must be dsh-llm-wiki')
  check(pkg.type === 'module', 'package must be ESM')
  check(pkg.dsh && pkg.dsh.bundle && pkg.dsh.bundle.patch === './cordis.patch.yml', 'dsh.bundle.patch missing')
  check(pkg.dsh && pkg.dsh.client && pkg.dsh.client.platform === 'web', 'dsh.client.platform must be web')
  check(pkg.dsh && pkg.dsh.catalog && pkg.dsh.catalog.summary && pkg.dsh.catalog.summary.zh && pkg.dsh.catalog.summary.en, 'dsh.catalog summaries missing')
  check(pkg.engines && typeof pkg.engines.dsh === 'string', 'engines.dsh missing')

  const expectedFiles = [
    'index.js',
    'client.js',
    'cordis.patch.yml',
    'icon.svg',
    'locale/zh.json',
    'locale/en.json',
    'docs/DETAIL.md',
    'docs/product-design.md',
    'README.md',
    'LICENSE',
    'lib/pages.js',
    'lib/content.js',
    'lib/library.js',
    'lib/manager.js',
    'lib/model-gateway.js',
  ]
  for (const rel of expectedFiles) check(existsSync(path.join(root, rel)), `missing file: ${rel}`)

  const exportsMap = pkg.exports || {}
  for (const [key, rel] of Object.entries(exportsMap)) {
    if (rel.includes('*')) continue
    check(existsSync(path.join(root, rel)), `export ${key} points to missing ${rel}`)
  }

  const patch = readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8')
  check(patch.includes("id: llm-wiki") && patch.includes("name: 'dsh-llm-wiki'"), 'cordis.patch.yml must insert id llm-wiki / name dsh-llm-wiki')

  for (const locale of ['zh', 'en']) {
    const data = JSON.parse(readFileSync(path.join(root, 'locale', `${locale}.json`), 'utf8'))
    check(data.meta && typeof data.meta.title === 'string' && data.meta.title.length > 0, `locale/${locale}.json meta.title missing`)
    check(data.meta && typeof data.meta.description === 'string' && data.meta.description.length > 20, `locale/${locale}.json meta.description missing`)
    if (data.meta && data.meta.detail) check(existsSync(path.join(root, data.meta.detail)), `locale/${locale}.json detail path missing`)
  }

  const iconPath = path.join(root, 'icon.svg')
  if (existsSync(iconPath)) {
    const icon = readFileSync(iconPath, 'utf8')
    check(icon.startsWith('<svg'), 'icon.svg must start with <svg')
    check(icon.includes('viewBox="0 0 36 36"'), 'icon.svg should use a 36x36 viewBox')
    check(statSync(iconPath).size <= 256 * 1024, 'icon.svg exceeds 256 KiB')
    check(!/<script|<foreignObject|<image\b|onload=|onerror=/i.test(icon), 'icon.svg contains disallowed content')
  }

  const jsFiles = [
    'index.js',
    'client.js',
    ...readdirSync(path.join(root, 'lib')).filter((f) => f.endsWith('.js')).map((f) => `lib/${f}`),
  ]
  for (const rel of jsFiles) {
    try {
      execFileSync(process.execPath, ['--check', path.join(root, rel)], { stdio: 'pipe' })
    } catch (error) {
      failures.push(`syntax check failed for ${rel}: ${String(error.stderr || error.message).slice(0, 300)}`)
    }
  }

  // Rough guard against accidentally exposing private keys / token files in the package.
  check(!existsSync(path.join(root, '.env')), '.env must not be shipped')

  if (failures.length) {
    console.error('Contract check failed:')
    for (const failure of failures) console.error(' - ' + failure)
    process.exit(1)
  }
  console.log(`contract OK: ${pkg.name}@${pkg.version}, ${Object.keys(exportsMap).length} exports, ${jsFiles.length} JS files checked`)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
