#!/usr/bin/env node
// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict'
// Checks that the repository is ready to publish the version of a tag, and prints its release notes.
//  - the tag is v<version of package.json>, and package-lock.json has the same version;
//  - package.json is not private;
//  - THIRD_PARTY_NOTICES.txt names the version, and CHANGELOG.md has a section for it. A pre-release
//    (6.0.0-rc.1) uses those of its final version (6.0.0), which may still be marked "(unreleased)".
// Usage: node scripts/release-check.cjs <tag> [notes file]
const fs = require('fs')
const path = require('path')

const ROOT = path.join(__dirname, '..')
const read = file => fs.readFileSync(path.join(ROOT, file), 'utf8')
const [tag, notesFile] = process.argv.slice(2)
const pkg = JSON.parse(read('package.json'))
const lock = JSON.parse(read('package-lock.json'))
const problems = []

const match = /^v((\d+\.\d+\.\d+)(-[0-9A-Za-z.-]+)?)$/.exec(tag || '')
if (!match) {
  console.error(`release-check: "${tag || ''}" is not a version tag like v1.2.3 or v1.2.3-rc.1`)
  process.exit(1)
}
const [, version, finalVersion, prerelease] = match

if (pkg.version !== version) problems.push(`package.json has version ${pkg.version}, the tag says ${version}`)
if (lock.version !== version || lock.packages[''].version !== version) problems.push(`package-lock.json does not have version ${version}`)
if (pkg.private) problems.push('package.json is marked as private')

const noticed = /^Version:\s+(\S+)$/m.exec(read('THIRD_PARTY_NOTICES.txt'))?.[1]
if (noticed !== finalVersion) problems.push(`THIRD_PARTY_NOTICES.txt is for version ${noticed}, not ${finalVersion}`)

const section = read('CHANGELOG.md').split(/^## /m).slice(1).find(s => s.split(/\s/, 1)[0] === finalVersion)
const notes = section?.slice(section.indexOf('\n')).trim()
if (!notes) problems.push(`CHANGELOG.md has no section for ${finalVersion}`)
else if (!prerelease && /unreleased/i.test(section.split('\n', 1)[0])) problems.push(`CHANGELOG.md still marks ${finalVersion} as unreleased: put its date`)

if (problems.length) {
  console.error(`release-check: ${problems.length} problem(s):\n  ${problems.join('\n  ')}`)
  process.exit(1)
}
if (notesFile) fs.writeFileSync(notesFile, notes + '\n')
console.log(`release-check: ok — ${pkg.name}@${version}${prerelease ? ' (pre-release)' : ''}`)
