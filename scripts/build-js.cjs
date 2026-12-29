// Copyright The Beesion AI Gateway Authors
// SPDX-License-Identifier: Apache-2.0

const fs = require("fs");
const path = require("path");
const terser = require("terser");
const glob = require("glob");

const SRC = path.join(__dirname, "..", "src");
const DIST = path.join(__dirname, "..", "dist");

function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
}

function copyFilePreserveDirs(srcFile) {
  const rel = path.relative(SRC, srcFile);
  const out = path.join(DIST, rel);
  ensureDir(path.dirname(out));
  fs.copyFileSync(srcFile, out);
}

async function minifyJsFile(srcFile) {
  const rel = path.relative(SRC, srcFile);
  const out = path.join(DIST, rel);
  ensureDir(path.dirname(out));

  let code = fs.readFileSync(srcFile, "utf8");

  const result = await terser.minify(code, {
    compress: true,
    mangle: true,
    format: { comments: /SPDX|copyright|@license/i } // keep license notices
  });

  if (!result.code) {
    console.error("Terser failed for:", srcFile);
    console.error(result.error);
    process.exit(1);
  }

  fs.writeFileSync(out, result.code, "utf8");
}

const GLOB_OPTS = { cwd: SRC, absolute: true, nodir: true, ignore: ["**/node_modules/**", "**/*.test.js", "**/testSupport/**"] };

async function main() {
  ensureDir(DIST);

  // 1) Copy JSON resources (and any other non-js assets you may have)
  const jsonFiles = glob.sync("**/*.json", GLOB_OPTS);
  for (const f of jsonFiles) copyFilePreserveDirs(f);

  // 2) Files read at runtime: LLM cards, OpenAPI and AsyncAPI documents
  const other = glob.sync("**/*.{yaml,yml}", GLOB_OPTS);
  for (const f of other) copyFilePreserveDirs(f);

  // 3) Minify all JS files preserving folder structure
  const jsFiles = glob.sync("**/*.js", GLOB_OPTS);
  for (const f of jsFiles) {
    if (process.env.BLAZEDPATH_BUILD_JS_MINIFY === "true") {
      await minifyJsFile(f);
    } else {
      copyFilePreserveDirs(f);
    }
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});