#!/usr/bin/env node
// Verify NetPractice exported configs (*.json at repo root) against the
// bundled offline simulator in test/ without a browser.
//
// Usage:
//   node .github/scripts/verify-configs.js --seed <N>          # check all levels with seed N
//   node .github/scripts/verify-configs.js --login <login>     # same, seed derived from login
//   node .github/scripts/verify-configs.js --search <max>      # find seeds 0..max that pass all levels
//
// The simulator randomises some addresses from hash_login(login), so an
// exported config is only valid for the login it was produced with.
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { isIPv4 } = require('node:net');
const { parseArgs } = require('node:util');

const ROOT = path.resolve(__dirname, '..', '..');
const SIM_DIR = path.join(ROOT, 'test', 'js');

function levelOfFile(name) {
  const m = /^level\s*(\d+)(?:\s+data)?\.json$/i.exec(name);
  return m ? parseInt(m[1], 10) : null;
}

function findConfigs(only) {
  const out = {};
  for (const f of fs.readdirSync(ROOT)) {
    const lvl = levelOfFile(f);
    if (only && lvl !== only) continue;
    if (lvl !== null) {
      if (lvl < 1 || lvl > 10) throw new Error(`${f}: expected level 1–10`);
      if (out[lvl]) throw new Error(`duplicate config for level ${lvl}: ${out[lvl]} and ${f}`);
      out[lvl] = f;
    }
  }
  return out;
}

// Minimal DOM: only what show.js/sim.js need to build the board headlessly.
function makeDocument() {
  const inputs = {};
  const goalsDiv = { innerHTML: '' };
  const logsDiv = { innerHTML: '' };
  const root = {
    appendChild(el) {
      const re = /<input[^>]*\bid=(\S+)\s+value="([^"]*)"/g;
      let m;
      while ((m = re.exec(el.innerHTML || '')) !== null) inputs[m[1]] = { value: m[2] };
    },
  };
  const body = { appendChild() {}, removeChild() {} };
  return {
    inputs,
    document: {
      body,
      createElement: () => ({ style: {}, innerHTML: '', setAttribute() {}, appendChild() {} }),
      createElementNS: () => ({ style: {}, setAttribute() {}, appendChild() {} }),
      getElementById(id) {
        if (id === 'root_id') return root;
        if (id === 'goals_id') return goalsDiv;
        if (id === 'logs_id') return logsDiv;
        if (id === 'sl') return { appendChild() {}, innerHTML: '' };
        return inputs[id] || null;
      },
    },
  };
}

const SOURCES = {};
function src(file) {
  if (!SOURCES[file]) SOURCES[file] = fs.readFileSync(path.join(SIM_DIR, file), 'utf8');
  return SOURCES[file];
}

const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const prefix = /^\/(?:[0-9]|[12][0-9]|3[0-2])$/;
function validMask(value) {
  if (prefix.test(value)) return true;
  if (!isIPv4(value)) return false;
  const bits = value.split('.').map(n => Number(n).toString(2).padStart(8, '0')).join('');
  return !bits.includes('01');
}

function fieldError(field, value) {
  if (typeof value !== 'string') return 'expected a string';
  if (field === 'mask') return validMask(value) ? null : 'use /0–/32 or a contiguous IPv4 mask';
  if (field === 'route') {
    // Level 9 deliberately leaves some routes unused.
    if (value === '' || value === 'default') return null;
    const slash = value.indexOf('/');
    if (slash > 0 && isIPv4(value.slice(0, slash)) && prefix.test(value.slice(slash))) return null;
    return 'use IPv4/prefix, default, or an empty string';
  }
  return isIPv4(value) ? null : 'use four decimal IPv4 octets (0–255)';
}

function validateShape(config) {
  if (!isObject(config)) return ['config: expected an object'];
  const problems = [];
  const sections = { ifs: ['ip', 'mask'], routes: ['route', 'gate'] };
  for (const key of Object.keys(config))
    if (!Object.hasOwn(sections, key)) problems.push(`${key}: unknown section`);
  for (const [key, fields] of Object.entries(sections)) {
    if (!isObject(config[key])) {
      problems.push(`${key}: expected an object`);
      continue;
    }
    for (const [id, row] of Object.entries(config[key])) {
      if (!isObject(row)) problems.push(`${key}.${id}: expected an object`);
      else for (const field of Object.keys(row))
        if (!fields.includes(field)) problems.push(`${key}.${id}.${field}: unknown field`);
    }
  }
  return problems;
}

// Returns {ok, problems[], results[]} for one level with a given seed.
function runLevel(level, config, seed) {
  const problems = validateShape(config);
  if (problems.length) return { ok: false, problems, results: [] };
  const { document, inputs } = makeDocument();
  const ctx = { document, console, Math, JSON, parseInt, isNaN };
  vm.createContext(ctx);
  vm.runInContext(src(`level${level}.js`), ctx);
  vm.runInContext(src('show.js'), ctx);
  vm.runInContext(src('sim.js'), ctx);
  ctx.__seed = seed;
  vm.runInContext(`
    g_my_login = 'ci';
    g_rand_prev = __seed;
    var __root = document.getElementById('root_id');
    hosts.forEach(h => show_host(__root, h));
    ifs.forEach(i => show_ifs(__root, i));
    links.forEach(l => draw_links(__root, l));
    goals.forEach(g => prep_goals(g));
  `, ctx);

  const apply = (section, key, field, prefix) => {
    const editable = vm.runInContext(
      `(${section}.find(e => e[${JSON.stringify(section === 'ifs' ? 'if' : 'rid')}] === ${JSON.stringify(key)}) || {})[${JSON.stringify(field + '_edit')}]`, ctx);
    const value = config[section]?.[key]?.[field];
    if (editable === 'true') {
      if (value === undefined) problems.push(`${section}.${key}.${field}: missing (editable field)`);
      else {
        const issue = fieldError(field, value);
        if (issue) problems.push(`${section}.${key}.${field}: ${issue}`);
        else inputs[`${prefix}_${key}`].value = value;
      }
    } else if (value !== undefined) {
      problems.push(`${section}.${key}.${field}: not editable in level ${level}`);
    }
  };
  const ifIds = vm.runInContext('ifs.map(i => i["if"])', ctx);
  const routeIds = vm.runInContext('routes.map(r => r.rid)', ctx);
  for (const k of Object.keys(config.ifs || {})) if (!ifIds.includes(k)) problems.push(`ifs.${k}: unknown interface`);
  for (const k of Object.keys(config.routes || {})) if (!routeIds.includes(k)) problems.push(`routes.${k}: unknown route`);
  for (const k of ifIds) { apply('ifs', k, 'ip', 'ip'); apply('ifs', k, 'mask', 'mask'); }
  for (const k of routeIds) { apply('routes', k, 'route', 'route'); apply('routes', k, 'gate', 'gate'); }

  if (problems.length) return { ok: false, problems, results: [] };
  const results = vm.runInContext(
    `goals.map(g => { g_sim_logs = ''; var r = sim_goal(g); return {id: g.id, status: r.status, text: r.text}; })`, ctx);
  const ok = problems.length === 0 && results.every(r => r.status === 1);
  return { ok, problems, results };
}

function hashLogin(login) {
  let seed = 0;
  for (let i = 0; i < login.length; i++) {
    if (i % 2 === 0) seed += 973 * (login.charCodeAt(i) + i);
    else seed += 5 * login.charCodeAt(i) * i;
  }
  return seed;
}

function natural(value) {
  if (!/^[0-9]+$/.test(value) || !Number.isSafeInteger(Number(value) + 10))
    throw new Error('expected a non-negative integer');
  return Number(value);
}

function main(args) {
  const { values } = parseArgs({ args, options: {
    seed: { type: 'string' }, login: { type: 'string' }, search: { type: 'string' },
    level: { type: 'string' }, file: { type: 'string' },
  } });
  const only = values.level === undefined ? null : natural(values.level);
  if (only !== null && (only < 1 || only > 10)) throw new Error('expected level 1–10');
  if (values.file !== undefined && (!only || !values.file)) throw new Error('--file requires --level and a path');
  const modes = ['seed', 'login', 'search'].filter(k => values[k] !== undefined);
  if (modes.length > 1 || values.login === '') throw new Error('choose one seed source');
  const max = values.search === undefined ? null : natural(values.search);
  const hash = max !== null ? null : values.login !== undefined ? hashLogin(values.login)
    : natural(values.seed ?? process.env.NETPRACTICE_SEED);

  const files = values.file ? { [only]: values.file } : findConfigs(only);
  const levels = only ? [only] : Array.from({length: 10}, (_, i) => i + 1);
  const configs = {};
  for (const level of levels) {
    const file = files[level];
    if (!file) throw new Error(`level ${level}: config file missing`);
    const filename = values.file ? file : path.join(ROOT, file);
    try {
      configs[level] = JSON.parse(fs.readFileSync(filename, 'utf8'));
    } catch (e) {
      throw new Error(`${file}: ${e.message}`);
    }
  }
  if (max !== null) {
    for (let h = 0; h <= max; h++) {
      if (levels.every(l => runLevel(l, configs[l], l + h).ok)) console.log(`seed ${h} passes all selected levels`);
    }
    return 0;
  }

  let failed = false;
  let passed = 0;
  let total = 0;
  for (const l of levels) {
    const { ok, problems, results } = runLevel(l, configs[l], l + hash);
    console.log(`${ok ? 'PASS' : 'FAIL'} level ${l} (${files[l]})`);
    for (const p of problems) console.log(`  - ${p}`);
    for (const r of results) if (r.status !== 1) console.log(`  - goal ${r.id}: ${r.text}`);
    passed += results.filter(r => r.status === 1).length;
    total += results.length;
    if (!ok) failed = true;
  }
  console.log(`${passed}/${total} goals simulated`);
  return failed ? 1 : 0;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    console.error('usage: verify-configs.js (--seed N | --login LOGIN | --search MAX) [--level N [--file PATH]]');
    process.exitCode = 2;
  }
}
module.exports = { runLevel, hashLogin, levelOfFile };
