#!/usr/bin/env node
// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict'
// Checks the license of every package in package-lock.json, including development ones, against the
// list of allowed licenses in CONTRIBUTING.md (keep both in sync).
// Usage: node scripts/licenses-check.cjs [--list]
const path = require('path')

const lock = require(path.join(__dirname, '..', 'package-lock.json'))

const ALLOWED = new Set(['Apache-2.0', 'MIT', 'MIT-0', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', '0BSD', 'BlueOak-1.0.0',
  'UPL-1.0', 'Python-2.0', 'CC0-1.0', 'Unlicense'])

// Reviewed by hand. `declared` is what the lock says: if it changes, the package has to be reviewed again.
const REVIEWED = {
  // Beesion's own package, until it is replaced by @beesionllc/commons
  '@blazedpath/commons': { declared: 'UNLICENSED', license: 'own', reason: 'developed by Beesion', devOnly: true },
  duck: { declared: 'BSD', license: 'BSD-2-Clause', reason: 'the text of its LICENSE file' },
  pako: { declared: '(MIT AND Zlib)', license: '(MIT AND Zlib)', reason: 'Zlib is permissive, without copyleft' },
  h3lp: { declared: 'Apache-2.0 License', license: 'Apache-2.0', reason: 'non-standard name of the same license' },
  limiter: { declared: undefined, license: 'MIT', reason: 'declared in the old "licenses" field' },
  exit: { declared: undefined, license: 'MIT', reason: 'declared in the old "licenses" field; development only', devOnly: true },
  'caniuse-lite': { declared: 'CC-BY-4.0', license: 'CC-BY-4.0', reason: 'data, development only', devOnly: true }
}

// SPDX expression: OR needs one allowed option, AND needs all of them. AND binds tighter than OR.
const isAllowed = expression => {
  const tokens = String(expression).match(/\(|\)|[^\s()]+/g) || []
  let i = 0
  const atom = () => {
    if (tokens[i] !== '(') return ALLOWED.has(tokens[i++])
    i++
    const value = or()
    return tokens[i++] === ')' && value
  }
  const and = () => { let v = atom(); while (tokens[i] === 'AND') { i++; const r = atom(); v = v && r } return v }
  const or = () => { let v = and(); while (tokens[i] === 'OR') { i++; const r = and(); v = v || r } return v }
  const value = or()
  return value && i === tokens.length
}

const problems = []
const counts = {}
let total = 0
for (const [location, entry] of Object.entries(lock.packages)) {
  if (!location || entry.link) continue
  const name = entry.name || location.slice(location.lastIndexOf('node_modules/') + 'node_modules/'.length)
  const reviewed = REVIEWED[name]
  const ok = isAllowed(entry.license) ||
    (reviewed && reviewed.declared === entry.license && (!reviewed.devOnly || entry.dev))
  total++
  counts[entry.license] = (counts[entry.license] || 0) + 1
  if (!ok) problems.push(`${name}@${entry.version}: ${entry.license || 'no license declared'}${entry.dev ? ' (development)' : ''}`)
}

if (process.argv.includes('--list')) console.table(counts)
if (problems.length) {
  console.error(`licenses-check: ${problems.length} package(s) need review:\n  ${problems.join('\n  ')}`)
  process.exit(1)
}
console.log(`licenses-check: ok — ${total} packages`)
