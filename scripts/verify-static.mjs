#!/usr/bin/env node
/**
 * verify-static.mjs — Concurrent, input-hash-cached static verification gate for luka-mail.
 *
 * Runs cf:types:check, openapi:check, tsc -b (incremental), and eslint (--cache)
 * concurrently in one tool call instead of 4 sequential cold subprocesses.
 *
 * Flags:
 *   --no-cache   Bypass SHA-256 input caches for wrangler types & openapi check
 */
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cacheDir = join(root, "node_modules", ".cache", "lmail-verify");
const noCache = process.argv.includes("--no-cache");

mkdirSync(cacheDir, { recursive: true });

function hashPaths(relPaths) {
  const h = createHash("sha256");
  const visit = (abs, label) => {
    if (!existsSync(abs)) {
      h.update(`missing:${label}\0`);
      return;
    }
    const st = statSync(abs);
    if (st.isDirectory()) {
      for (const entry of readdirSync(abs).sort()) {
        visit(join(abs, entry), `${label}/${entry}`);
      }
    } else {
      h.update(`file:${label}\0`);
      h.update(readFileSync(abs));
      h.update("\0");
    }
  };
  for (const rel of relPaths) visit(join(root, rel), rel);
  return h.digest("hex");
}

function runCmd(label, cmd, args) {
  const t0 = performance.now();
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { out += d; });
    child.on("close", (code) => {
      resolve({ label, ok: code === 0, code: code ?? 1, ms: Math.round(performance.now() - t0), out });
    });
  });
}

async function cachedTask(label, cacheName, inputs, cmd, args) {
  const t0 = performance.now();
  const stampFile = join(cacheDir, `${cacheName}.sha256`);
  const digest = hashPaths(inputs);
  if (!noCache && existsSync(stampFile) && readFileSync(stampFile, "utf8").trim() === digest) {
    return { label, ok: true, cached: true, ms: Math.round(performance.now() - t0), out: "" };
  }
  const res = await runCmd(label, cmd, args);
  if (res.ok) writeFileSync(stampFile, `${digest}\n`, "utf8");
  return { ...res, cached: false };
}

const bin = (name) => join(root, "node_modules", ".bin", name);

const tStart = performance.now();
const tasks = await Promise.all([
  cachedTask(
    "cf:types:check",
    "cf-types",
    ["wrangler.jsonc", "package.json", "src/worker/worker-configuration.d.ts"],
    bin("wrangler"),
    ["types", "--include-runtime", "false", "--check", "src/worker/worker-configuration.d.ts"],
  ),
  cachedTask(
    "openapi:check",
    "openapi",
    ["scripts/generate-openapi.mjs", "scripts/check-openapi.mjs", "openapi", "src/worker"],
    process.execPath,
    ["scripts/check-openapi.mjs"],
  ),
  runCmd("tsc", bin("tsc"), ["-b", "--pretty", "false"]),
  runCmd("eslint", bin("eslint"), [".", "--cache", "--cache-location", "node_modules/.cache/eslint/"]),
]);

let failed = false;
for (const t of tasks) {
  const tag = t.cached ? "cached" : `${t.ms}ms`;
  if (t.ok) {
    console.log(`[ok]   ${t.label.padEnd(16)} (${tag})`);
  } else {
    failed = true;
    console.error(`[FAIL] ${t.label.padEnd(16)} (exit ${t.code}, ${tag})\n${t.out.trim()}`);
  }
}

console.log(`verify:static ${failed ? "FAILED" : "passed"} in ${Math.round(performance.now() - tStart)}ms`);
process.exit(failed ? 1 : 0);
