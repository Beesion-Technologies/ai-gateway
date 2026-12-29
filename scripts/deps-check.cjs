#!/usr/bin/env node
// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict'
// Checks the packages required by src/ against package.json:
//  - runtime files may only use dependencies and peerDependencies; tests may also use devDependencies;
//  - every dependency must be used in src/, except the ones listed in KEEP.
// Usage: node scripts/deps-check.cjs [--list]
const fs = require('fs')
const path = require('path')
const { builtinModules } = require('module')

const ROOT = path.join(__dirname, '..')
const pkg = require(path.join(ROOT, 'package.json'))

// Declared without being required in src/, on purpose.
const KEEP = {
}

const builtins = new Set(builtinModules)
const runtimeDeps = new Set(Object.keys({ ...pkg.dependencies, ...pkg.peerDependencies, ...pkg.optionalDependencies }))
const allDeps = new Set([...runtimeDeps, ...Object.keys(pkg.devDependencies || {})])

const walk = dir => fs.readdirSync(dir, { withFileTypes: true }).flatMap(e =>
  e.isDirectory() ? walk(path.join(dir, e.name)) : [path.join(dir, e.name)])
const isTest = file => /\.test\.js$/.test(file) || file.includes(`${path.sep}testSupport${path.sep}`)
const pkgName = spec => spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/')

const used = new Map() // name -> { runtime: Set<file>, test: Set<file> }
for (const file of walk(path.join(ROOT, 'src')).filter(f => f.endsWith('.js'))) {
  const code = fs.readFileSync(file, 'utf8').replace(/^\s*(\/\/|\*|\/\*).*$/gm, '')
  for (const m of code.matchAll(/(?<![\w.$])(?:require|import)\(\s*['"]([^'"./$][^'"]*)['"]/g)) {
    const name = pkgName(m[1])
    if (m[1].startsWith('node:') || builtins.has(name)) continue
    const entry = used.get(name) || { runtime: new Set(), test: new Set() }
    entry[isTest(file) ? 'test' : 'runtime'].add(path.relative(ROOT, file))
    used.set(name, entry)
  }
}

const problems = []
for (const [name, { runtime, test }] of [...used].sort()) {
  if (process.argv.includes('--list')) console.log(`${name} (runtime ${runtime.size}, test ${test.size})`)
  if (runtime.size && !runtimeDeps.has(name)) problems.push(`missing dependency ${name}: ${[...runtime].slice(0, 3).join(', ')}`)
  else if (test.size && !allDeps.has(name)) problems.push(`missing devDependency ${name}: ${[...test].slice(0, 3).join(', ')}`)
}
for (const name of Object.keys(pkg.dependencies)) {
  if (!used.get(name)?.runtime.size && !KEEP[name]) problems.push(`unused dependency ${name}`)
}

if (problems.length) {
  console.error(`deps-check: ${problems.length} problem(s):\n  ${problems.join('\n  ')}`)
  process.exit(1)
}
console.log(`deps-check: ok — ${used.size} packages used in src/`)
