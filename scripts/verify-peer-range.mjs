#!/usr/bin/env node
/**
 * Asserts that the OpenFeature bridge's peer range on this SDK names the version
 * being released, not an older one.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const sdk = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const bridge = JSON.parse(readFileSync(join(root, 'openfeature', 'package.json'), 'utf8'));

const range = bridge.peerDependencies?.[sdk.name];
if (range === undefined) {
  console.error(`${bridge.name} declares no peer dependency on ${sdk.name}.`);
  process.exit(1);
}

const floor = /^>=\s*(\d+\.\d+\.\d+(?:-[\w.]+)?)$/.exec(range.trim())?.[1];
if (floor === undefined) {
  console.error(
    `${bridge.name} declares "${sdk.name}": "${range}", which this check cannot read.\n` +
      'Use a ">=X.Y.Z" range so the floor can be compared with the released version.',
  );
  process.exit(1);
}

if (floor !== sdk.version) {
  console.error(
    `${bridge.name} requires ${sdk.name} >=${floor}, but this repository releases ${sdk.version}.\n` +
      `Raise the peer range in openfeature/package.json to ">=${sdk.version}".`,
  );
  process.exit(1);
}

console.log(`${bridge.name} requires ${sdk.name} >=${floor}, matching the released ${sdk.version}`);
