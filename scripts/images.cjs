#!/usr/bin/env node
// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
// Container images of images/ (see images/README.md):
//
//   npm run images:lock  [-- --check]      after changing the library's or a server's dependencies
//   npm run images:build [-- <image>...]   build (no names: the Node.js images)
//   npm run images:sources [-- <image>...] build "<image>-source": the source code of the system packages
//   npm run images:push  [-- <image>...]   push what was built; needs IMAGES_REGISTRY and a login
//
// Environment: CONTAINER_CLI (podman when installed, else docker), IMAGES_REGISTRY (localhost),
// IMAGES_PLATFORM (linux/amd64), IMAGES_TAG (the version of the image).
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const semver = require('semver');

const ROOT = path.join(__dirname, '..');
const NODE_IMAGES = ['ai-gateway', 'agent-server', 'mcp-restserver']; // tag: the version of the library
const PYTHON_IMAGES = ['ai-presidio', 'ai-moondream']; // tag: images/<image>/VERSION
const PORTS = { 'ai-gateway': '5011 5012 5013 5014 5015', 'agent-server': '4011 4012 4013', 'mcp-restserver': '3011 3012 3013' };
const PRESIDIO_LANGS = ['es', 'pt', 'en'];

const REGISTRY = process.env.IMAGES_REGISTRY || 'localhost';
const PLATFORM = process.env.IMAGES_PLATFORM || 'linux/amd64';
const cli = () => process.env.CONTAINER_CLI || (spawnSync('podman', ['--version'], { stdio: 'ignore' }).error ? 'docker' : 'podman');

const readJson = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const library = readJson(path.join(ROOT, 'package.json'));
function die(message) { console.error(`images: ${message}`); process.exit(1); }
function run(cmd, args) {
    const r = spawnSync(cmd, args, { cwd: ROOT, stdio: 'inherit' });
    if (r.error) die(`${cmd}: ${r.error.message}`);
    if (r.status !== 0) die(`${cmd} ${args[0]} failed (exit ${r.status})`);
}

const versionOf = name => process.env.IMAGES_TAG ||
    (NODE_IMAGES.includes(name) ? library.version : fs.readFileSync(path.join(ROOT, 'images', name, 'VERSION'), 'utf8').trim());
// Presidio is one image per language.
const refsOf = name => (name === 'ai-presidio' ? PRESIDIO_LANGS.map(lang => `-${lang}`) : [''])
    .map(suffix => `${REGISTRY}/bee-${name}:${versionOf(name)}${suffix}`);

// images/<node image>/package.json: `dependencies` = the library's + the server's own `serverDependencies`
// (which win on a clash), pinned by its package-lock.json.
function lock({ check }) {
    const stale = [];
    for (const name of NODE_IMAGES) {
        const dir = path.join(ROOT, 'images', name);
        const file = path.join(dir, 'package.json');
        const pkg = readJson(file);
        for (const [dep, range] of Object.entries(library.peerDependencies ?? {})) {
            const version = pkg.serverDependencies?.[dep];
            if (!semver.valid(version) || !semver.satisfies(version, range)) die(`images/${name}: serverDependencies.${dep} must be an exact version within ${range}, found ${version}`);
        }
        const wanted = Object.fromEntries(Object.entries({ ...library.dependencies, ...pkg.serverDependencies }).sort(([a], [b]) => a.localeCompare(b)));
        const lockFile = path.join(dir, 'package-lock.json');
        const locked = fs.existsSync(lockFile) ? readJson(lockFile).packages?.['']?.dependencies : null;
        if (JSON.stringify(pkg.dependencies) === JSON.stringify(wanted) && JSON.stringify(locked) === JSON.stringify(wanted)) continue;
        if (check) { stale.push(`images/${name}`); continue; }
        fs.writeFileSync(file, JSON.stringify({ ...pkg, dependencies: wanted }, null, 2) + '\n');
        execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: dir, stdio: 'inherit' });
        console.log(`images/${name}: updated`);
    }
    if (stale.length) die(`out of date with the dependencies of the library: ${stale.join(', ')}. Run: npm run images:lock`);
}

function build(names) {
    if (names.some(name => NODE_IMAGES.includes(name))) lock({ check: true });
    for (const name of names) {
        if (NODE_IMAGES.includes(name)) {
            run(cli(), ['build', '--platform', PLATFORM, '-f', 'images/node.Dockerfile', '--build-arg', `SERVER=${name}`, '--build-arg', `PORTS=${PORTS[name]}`, '-t', refsOf(name)[0], '.']);
        } else if (name === 'ai-presidio') {
            const presidio = fs.readFileSync(path.join(ROOT, 'images', name, 'VERSION'), 'utf8').trim();
            PRESIDIO_LANGS.forEach((lang, i) => run(cli(), ['build', '--platform', PLATFORM, '-f', `images/${name}/Dockerfile`, '--build-arg', `PRESIDIO_VERSION=${presidio}`,
                '--build-arg', `LANG_CODE=${lang}`, '-t', refsOf(name)[i], '.']));
        } else run(cli(), ['build', '--platform', PLATFORM, '-f', `images/${name}/Dockerfile`, '-t', refsOf(name)[0], '.']);
    }
}

// The source code of the packages of Alpine or Debian. It is the same for the languages of Presidio.
function sources(names) {
    for (const name of names) {
        const system = NODE_IMAGES.includes(name) ? 'alpine' : 'debian';
        run(cli(), ['build', '--platform', PLATFORM, '-f', `images/sources.${system}.Dockerfile`, '--build-arg', `IMAGE=${refsOf(name)[0]}`,
            '-t', `${REGISTRY}/bee-${name}:${versionOf(name)}-source`, 'images']);
    }
}

function push(names) {
    if (!process.env.IMAGES_REGISTRY) die('set IMAGES_REGISTRY to push');
    for (const ref of names.flatMap(refsOf)) run(cli(), ['push', ref]);
}

const [command, ...args] = process.argv.slice(2);
const names = args.length ? args : NODE_IMAGES;
if (command === 'lock') lock({ check: args.includes('--check') });
else if (['build', 'sources', 'push'].includes(command)) {
    const unknown = names.filter(name => ![...NODE_IMAGES, ...PYTHON_IMAGES].includes(name));
    if (unknown.length) die(`unknown image: ${unknown.join(', ')} (available: ${[...NODE_IMAGES, ...PYTHON_IMAGES].join(', ')})`);
    ({ build, sources, push })[command](names);
} else die('usage: images.cjs lock [--check] | build | sources | push [<image>...]');
