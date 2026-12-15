#!/usr/bin/env node
/* Fails when a declared third-party license has no text on disk or a license
 * file exists that nothing points at. Reads THIRD-PARTY.md and licenses/README.md,
 * which are the two places the project declares its bundled components. */

import { readdirSync, readFileSync, existsSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const sources = ["THIRD-PARTY.md", join("licenses", "README.md")];
const problems = [];
const referenced = new Set();

for (const source of sources) {
  const path = join(root, source);
  if (!existsSync(path)) {
    problems.push(`${source}: missing`);
    continue;
  }
  const text = readFileSync(path, "utf8");
  for (const match of text.matchAll(/licenses\/[A-Za-z0-9._-]+\.txt/g)) {
    const rel = match[0];
    referenced.add(rel);
    const file = join(root, rel);
    if (!existsSync(file)) {
      problems.push(`${source}: references ${rel}, which does not exist`);
      continue;
    }
    const body = readFileSync(file, "utf8");
    if (body.trim().length < 500) problems.push(`${rel}: license text looks empty (${body.trim().length} bytes)`);
  }
}

const declared = readFileSync(join(root, "THIRD-PARTY.md"), "utf8");
for (const component of ["Stockfish", "chess.js", "puzzle", "openings"]) {
  if (!declared.includes(component)) problems.push(`THIRD-PARTY.md no longer declares ${component}`);
}

const onDisk = readdirSync(join(root, "licenses")).filter((name) => name.endsWith(".txt"));
for (const name of onDisk) {
  if (!referenced.has(`licenses/${name}`)) problems.push(`licenses/${name} exists but nothing references it`);
}

if (problems.length) {
  console.error(`license check: ${problems.length} problem(s)`);
  for (const problem of problems) console.error(`  - ${problem}`);
  process.exit(1);
}

console.log(`license check: ${referenced.size} referenced license file(s) verified, ${onDisk.length} on disk, no broken references`);
