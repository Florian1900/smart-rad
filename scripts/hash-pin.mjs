#!/usr/bin/env node
// @ts-check
// PIN → scrypt-Hash für secrets/pin_hash. Liest die PIN von der Standardeingabe (nie als Argument, damit
// sie nicht in der Prozessliste oder Shell-Historie landet). Aufruf über install.sh.
// Exit-Code 2 heißt „PIN ungültig, bitte neu eingeben“ – jeder andere Fehler (Docker, Node) bricht
// install.sh ab.
import {hashPin} from '../src/auth.js';

const INVALID_PIN = 2;

let input = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) input += chunk;
const pin = input.trim();
try {
  process.stdout.write(hashPin(pin) + '\n');
} catch (e) {
  process.stderr.write(`${e.message}\n`);
  process.exit(INVALID_PIN);
}
