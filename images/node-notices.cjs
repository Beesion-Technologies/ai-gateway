// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0
'use strict';
// Prints the third-party notices of a Node.js image: every package in ./node_modules, with its license
// files, and the packages of Alpine. Run while building the image, so they always match what it contains.
const fs = require('fs');
const path = require('path');

const LINE = '='.repeat(80);
const TERMS = /Permission is hereby granted|Permission to use, copy|Redistribution and use/i;
const packages = new Map();

function read(dir) {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    if (!pkg.name || !pkg.version) return;
    const files = fs.readdirSync(dir).sort();
    const text = names => names.map(name => fs.readFileSync(path.join(dir, name), 'utf8').trim()).join('\n\n');
    let license = pkg.license ?? pkg.licenses ?? 'not declared';
    if (typeof license !== 'string') license = [license].flat().map(l => l.type).join(' OR ');
    let terms = text(files.filter(name => /^(licen[cs]e|copying|notice|third_party_licenses)/i.test(name) && fs.statSync(path.join(dir, name)).isFile()));
    if (!terms) {
        const readme = text(files.filter(name => /^readme/i.test(name)));
        const start = readme.search(/^.*\blicen[cs]e\b.*$/im);
        terms = TERMS.test(readme) ? readme.slice(Math.max(start, 0)) : '';
    }
    if (!terms) {
        const author = typeof pkg.author === 'object' ? pkg.author.name : pkg.author;
        terms = `The package does not include the text of its license. Its author is ${author || 'in the page of the project'}.\n` +
            'The standard text is in https://spdx.org/licenses/' + (/^[\w.-]+$/.test(license) ? `${license}.html` : '');
        if (license === 'MIT' || license === 'ISC') terms += `\n\n${STANDARD[license]}`;
        console.error(`node-notices: ${pkg.name} has no license text`);
    }
    const url = pkg.homepage || (typeof pkg.repository === 'object' ? pkg.repository.url : pkg.repository);
    packages.set(`${pkg.name}@${pkg.version}`, `${LINE}\n${pkg.name} ${pkg.version}\nLicense: ${license}\n${url ? `Project: ${url}\n` : ''}${LINE}\n\n${terms}\n`);
}

function walk(modules) {
    if (!fs.existsSync(modules)) return;
    for (const entry of fs.readdirSync(modules, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
        const dir = path.join(modules, entry.name);
        if (entry.name.startsWith('@')) { walk(dir); continue; }
        if (fs.existsSync(path.join(dir, 'package.json'))) read(dir);
        walk(path.join(dir, 'node_modules'));
    }
}

const WARRANTY = {
    MIT: 'THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING BUT NOT\nLIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO\nEVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN\nAN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE\nOR OTHER DEALINGS IN THE SOFTWARE.',
    ISC: 'THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE\nINCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR\nANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE,\nDATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN\nCONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.'
};
const STANDARD = {
    MIT: 'Permission is hereby granted, free of charge, to any person obtaining a copy of this software and associated\ndocumentation files (the "Software"), to deal in the Software without restriction, including without limitation\nthe rights to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of the Software,\nand to permit persons to whom the Software is furnished to do so, subject to the following conditions:\n\nThe above copyright notice and this permission notice shall be included in all copies or substantial portions\nof the Software.\n\n' + WARRANTY.MIT,
    ISC: 'Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby\ngranted, provided that the above copyright notice and this permission notice appear in all copies.\n\n' + WARRANTY.ISC
};

walk(path.resolve('node_modules'));

// The database of apk: one block per package, one letter per field.
const alpine = fs.readFileSync('/lib/apk/db/installed', 'utf8').split('\n\n').filter(Boolean).map(block => {
    const field = letter => block.split('\n').find(line => line.startsWith(`${letter}:`))?.slice(2);
    return `  ${field('P')} ${field('V')}: ${field('L')}`;
});

console.log(`${LINE}
THIRD-PARTY SOFTWARE NOTICES
${LINE}

This image includes the software listed below, each one with its own license. It is provided "AS IS",
without warranty of any kind, as stated in those licenses.

Node.js, and what it includes: see /usr/local/LICENSE.

Packages of Alpine Linux, not modified. The texts of the GPL, LGPL and MPL, and the GCC Runtime Library
Exception (libgcc, libstdc++ and libatomic), are in /app/licenses. musl is Copyright (c) 2005-2020 Rich
Felker, et al., under the MIT License.

${alpine.join('\n')}

Their source code is in the image with the same name and version, and the suffix "-source":
docker.io/beesionllc/<image>:<version>-source

Packages of npm: ${packages.size}, listed below.
`);
for (const key of [...packages.keys()].sort()) console.log(packages.get(key));
