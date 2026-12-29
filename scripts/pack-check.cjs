#!/usr/bin/env node
// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict'
// Checks what `npm publish` would upload. Run `npm run build` first.
//  - .npmignore decides the contents: "files" in package.json would override it;
//  - outside dist/, only package.json and the documents in ROOT_FILES, all of them required;
//  - inside dist/, only the file types used at runtime: no tests, fixtures, keys or npm/environment files;
//  - every non-JavaScript runtime file of src/ is in the package;
//  - main, types, every bin and every relative require() resolve to a packed file;
//  - the unpacked size stays under MAX_UNPACKED_MB.
// Usage: node scripts/pack-check.cjs [--list]
const { execSync } = require('child_process')
const fs = require('fs')
const path = require('path')

const ROOT = path.join(__dirname, '..')
const MAX_UNPACKED_MB = 12
const pkg = require(path.join(ROOT, 'package.json'))

const ROOT_FILES = ['package.json', 'README.md', 'CHANGELOG.md', 'LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.txt']
const DIST_FILE = /\.(js|d\.ts|json|ya?ml)$/
const RUNTIME_ASSET = /\.(json|ya?ml)$/
const TEST_FILE = /\.test\.(js|d\.ts)$|(^|\/)(testSupport|__(test|tests|fixtures|mocks)__)\//
const FORBIDDEN = [
  [TEST_FILE, 'a test file'],
  [/\.(key|pem|crt|cer|p12|pfx|jks|jwt)$/i, 'a key, certificate or licence'],
  [/(^|\/)\.(env|npmrc)(\.|$)/, 'an environment or npm configuration file'],
  [/(^|\/)(lab|labs|doc|docs)\//, 'a repository folder'],
  [/\.map$/, 'a source map']
]

if (!fs.existsSync(path.join(ROOT, pkg.main))) {
  console.error(`pack-check: ${pkg.main} not found, run "npm run build" first`)
  process.exit(1)
}

const out = execSync('npm pack --dry-run --json --ignore-scripts', { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
const [{ files, size, unpackedSize, entryCount }] = JSON.parse(out.slice(out.indexOf('[')))
const paths = files.map(f => f.path)
const packed = new Set(paths)
const problems = []

if (pkg.files) problems.push('package.json: remove "files", it makes npm ignore .npmignore')

for (const name of ROOT_FILES) if (!packed.has(name)) problems.push(`${name}: not in the package`)
for (const p of paths) {
  const bad = FORBIDDEN.find(([re]) => re.test(p))
  if (bad) problems.push(`${p}: ${bad[1]}`)
  else if (!p.startsWith('dist/')) { if (!ROOT_FILES.includes(p)) problems.push(`${p}: outside dist/`) } else if (!DIST_FILE.test(p)) problems.push(`${p}: unexpected file type`)
}

const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e =>
  e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)])
for (const file of walk(path.join(ROOT, 'src'))) {
  const relative = path.relative(path.join(ROOT, 'src'), file).split(path.sep).join('/')
  if (RUNTIME_ASSET.test(relative) && !TEST_FILE.test(relative) && !packed.has(`dist/${relative}`)) problems.push(`src/${relative}: missing from dist/`)
}

for (const [field, target] of [['main', pkg.main], ['types', pkg.types], ...Object.entries(pkg.bin).map(([k, v]) => [`bin.${k}`, v])]) {
  if (!packed.has(path.posix.normalize(target))) problems.push(`${field} (${target}): not in the package`)
}

const resolves = (from, spec) => {
  const base = path.posix.join(path.posix.dirname(from), spec).replace(/\/$/, '')
  return [base, `${base}.js`, `${base}.json`, `${base}/index.js`].some(c => packed.has(c))
}
for (const p of paths.filter(x => x.endsWith('.js'))) {
  const code = fs.readFileSync(path.join(ROOT, p), 'utf8').replace(/^\s*(\/\/|\*|\/\*).*$/gm, '')
  for (const m of code.matchAll(/(?<![\w.$])require\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g)) {
    if (!resolves(p, m[1])) problems.push(`${p}: require('${m[1]}') is not in the package`)
  }
}

if (unpackedSize > MAX_UNPACKED_MB * 1048576) problems.push(`unpacked size ${(unpackedSize / 1048576).toFixed(1)} MB > ${MAX_UNPACKED_MB} MB`)

if (process.argv.includes('--list')) console.log(paths.join('\n'))
if (problems.length) {
  console.error(`pack-check: ${problems.length} problem(s):\n  ${problems.slice(0, 50).join('\n  ')}`)
  process.exit(1)
}
console.log(`pack-check: ok — ${entryCount} files, ${(size / 1024).toFixed(0)} KB packed, ${(unpackedSize / 1048576).toFixed(1)} MB unpacked`)
