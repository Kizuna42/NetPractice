'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { runLevel } = require('./verify-configs');

const sample = { routes: {}, ifs: { A1: { ip: '104.99.23.1' }, D1: { ip: '211.191.57.1' } } };
function cli(...args) {
  return spawnSync(process.execPath, [require.resolve('./verify-configs'), ...args],
    { encoding: 'utf8', timeout: 5000, env: { NETPRACTICE_SEED: '442685' } });
}

test('valid synthetic level passes two goals', () => {
  const check = runLevel(1, sample, 442686);
  assert.ok(check.ok);
  assert.equal(check.results.length, 2);
});

for (const [name, input, field] of [
  ['null root', null, 'config'],
  ['array section', { ...sample, routes: [] }, 'routes'],
  ['unrecognised section', { ...sample, extra: {} }, 'extra'],
  ['unrecognised field', { ...sample, ifs: { A1: { typo: '1' } } }, 'ifs.A1.typo'],
  ['non-string IP', { ...sample, ifs: { A1: { ip: ['104.99.23.1'] } } }, 'ifs.A1.ip'],
  ['out of range octet', { ifs: { A1: { ip: '192.0.2.300' } }, routes: {} }, 'ifs.A1.ip'],
  ['fixed field', { ifs: { B1: { ip: '192.0.2.1' } }, routes: {} }, 'ifs.B1.ip'],
]) {
  test(name, () => {
    const check = runLevel(1, input, 442686);
    assert.ok(check.problems.some(p => p.startsWith(field + ':')));
    assert.equal(check.results.length, 0);
  });
}

test('invalid masks identify the specific field', () => {
  for (const mask of ['/33', '/24abc', '255.0.255.0']) {
    const check = runLevel(2, { ifs: { B1: { mask } }, routes: {} }, 442687);
    assert.ok(check.problems.some(p => p.startsWith('ifs.B1.mask:')));
  }
});

test('reject invalid route prefix and gateway', () => {
  const routes = { Ar1: { route: '192.0.2.0/34', gate: '1.2.3' } };
  const check = runLevel(5, { ifs: {}, routes }, 442690);
  for (const field of ['route', 'gate'])
    assert.ok(check.problems.some(p => p.startsWith('routes.Ar1.' + field + ':')));
});

test('strict arguments even with a seed set in the environment', () => {
  for (const args of [['--seed', '442685x'], ['--seed', '-1'], ['--level', '11'],
                      ['--unknown'], ['--login', ''], ['--search', '-1']])
    assert.equal(cli(...args).status, 2);
});

test('single level does not read other levels', () => {
  const result = cli('--level', '1');
  assert.equal(result.status, 0);
  assert.match(result.stdout, /2\/2 goals/);
  assert.doesNotMatch(result.stdout, /level 2/);
});

test('practice with a separate export without modifying it', t => {
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'netpractice-'));
  t.after(() => fs.rmSync(dir, { recursive: true }));
  const file = path.join(dir, 'my level.json');
  fs.writeFileSync(file, JSON.stringify(sample));
  assert.equal(cli('--level', '1', '--file', file).status, 0);
  const broken = JSON.stringify({ ...sample, ifs: { A1: { ip: '123' } } });
  fs.writeFileSync(file, broken);
  const result = cli('--level', '1', '--file', file);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /ifs.A1.ip: use four decimal IPv4 octets/);
  assert.equal(fs.readFileSync(file, 'utf8'), broken);
});
