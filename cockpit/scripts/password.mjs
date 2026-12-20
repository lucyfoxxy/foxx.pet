// Password via stdin; never pass it as a command-line argument.
import { randomBytes, scryptSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
const password = readFileSync(0, 'utf8').replace(/\r?\n$/, '');
if (password.length < 16 || password.length > 256) {
  console.error('Choose a unique password of 16–256 characters.');
  process.exit(1);
}
const salt = randomBytes(16);
console.log('COCKPIT_PASSWORD_HASH=' + salt.toString('hex') + ':' + scryptSync(password, salt, 64, {N:32768,r:8,p:3,maxmem:64*1024*1024}).toString('hex'));
