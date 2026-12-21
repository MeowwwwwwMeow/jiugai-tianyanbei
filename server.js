'use strict';
/* 《九垓·天演碑》 —— 服务端（Node 24 + node:sqlite，零第三方依赖） */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');

const { WORLD, REALMS, ROOTS, ELEMENTS, FATES, PATHS, ROUTES, PATH_REALM, ARTS, ART_STYLE, ART_AFFINITY, OLD_PATH_TO_ROUTE, ziRealmName, ZI_WORDS, ziCapOf, ziGainOf, ENDINGS, PATH_ENDING, ART_ENDING } = require('./content/world.js');
const AR = require('./content/archive.js');
const { EV_LOW } = require('./content/events_low.js');
const { EV_HIGH, EV_PATH, GATES } = require('./content/events_high.js');
const { GATE_ZI, EV_ZI, HIDDEN_ZI, ziDuelEvent } = require('./content/events_zi.js');
const { makeNpc, ziNpcEvent, ziClashEvent, captureEvent, offerEvent, foeEvent, pickReunion, reunionEvent } = require('./content/zi_npc.js');
const { duInit, duEvent, duBigEvent, duInitEvent, duRelicEvent, duLabel, ROUND_N } = require('./content/du.js');
const { ziEndEvent } = require('./content/zi_end.js');
const { ziEchoChoices } = require('./content/zi_echo.js');
const { EXTRA_PATH, EXTRA_ZI, HIDDEN_ZI_MORE, GATE_MORE } = require('./content/events_more.js');
const { POOL_KINDS, POOL_SEED, ART_POOL_KIND } = require('./content/pools.js');

// 境界索引常量（十四阶）：任何地方都不再写死 9/10
const MAX_REALM = REALMS.length - 1;                                   // 13 飞升
const TRIB_REALM = REALMS.findIndex((r) => r.name === '渡劫');          // 11
const ZHENXIAN_REALM = REALMS.findIndex((r) => r.name === '真仙');       // 12
const ZHUJI_REALM = REALMS.findIndex((r) => r.name === '筑基');          // 3
// 旧十一境 → 新十四境（按境界名迁移，老存档不会错位）
const MIGRATE_OLD_REALM = [0, 1, 3, 4, 6, 7, 8, 9, 10, 11, 13];
const ALL_GATES = GATES.concat([GATE_ZI], (GATE_MORE || []));

const ROOT = __dirname;
const DATA = path.join(ROOT, 'data');
if (!fs.existsSync(DATA)) fs.mkdirSync(DATA, { recursive: true });

const CFG_PATH = path.join(ROOT, 'config.json');
const CFG = Object.assign({
  port: 8080,
  ai: {
    enabled: true,
    baseUrl: 'https://internlm.intern-ai.org.cn/api/v1',
    apiKey: '',
    model: 'internlm3-latest',
    timeoutMs: 25000
  }
}, fs.existsSync(CFG_PATH) ? JSON.parse(fs.readFileSync(CFG_PATH, 'utf8')) : {});
if (CFG.ai) CFG.ai = Object.assign({ enabled: true, baseUrl: 'https://internlm.intern-ai.org.cn/api/v1', model: 'internlm3-latest', timeoutMs: 25000 }, CFG.ai);

/* ---------------- 随机 ---------------- */
const rnd = () => crypto.randomInt(0, 1e9) / 1e9;
const ri = (a, b) => crypto.randomInt(a, b + 1);
const chance = (p) => rnd() < p;
const pick = (arr) => arr[crypto.randomInt(0, arr.length)];
function pickW(arr, wf) {
  let total = 0;
  for (const x of arr) total += wf(x);
  let r = rnd() * total;
  for (const x of arr) { r -= wf(x); if (r <= 0) return x; }
  return arr[arr.length - 1];
}

/* ---------------- 数据库 ---------------- */
const db = new DatabaseSync(path.join(DATA, 'jiugai.db'));
db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT UNIQUE NOT NULL,
  salt TEXT NOT NULL,
  hash TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_login INTEGER,
  ai_calls INTEGER DEFAULT 0
);
CREATE TABLE IF NOT EXISTS sessions(
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  seen_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS saves(
  user_id INTEGER PRIMARY KEY,
  rev INTEGER NOT NULL DEFAULT 1,
  json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS ai_events(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS ai_cache(
  hash TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS ladder(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL,
  name TEXT, dao TEXT, gen INTEGER, realm TEXT, ending TEXT, score INTEGER, created_at INTEGER
);
CREATE TABLE IF NOT EXISTS pools(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT NOT NULL,
  name TEXT NOT NULL,
  line TEXT,
  eff TEXT,
  src TEXT,
  src_user TEXT,
  gen INTEGER,
  power INTEGER DEFAULT 0,
  created_at INTEGER
);
`);
try { db.exec('ALTER TABLE users ADD COLUMN stele TEXT'); } catch (e) { /* 已有该列 */ }


/* ---------------- 万世池藏 ---------------- */
function poolCount(kind) {
  return db.prepare('SELECT COUNT(*) AS n FROM pools WHERE kind=?').get(kind).n;
}
function seedPools() {
  const empty = db.prepare('SELECT COUNT(*) AS n FROM pools').get().n === 0;
  if (!empty) return 0;
  const ins = db.prepare('INSERT INTO pools(kind,name,line,eff,src,src_user,gen,power,created_at) VALUES(?,?,?,?,?,?,?,?,?)');
  let n = 0;
  for (const p of POOL_SEED) { ins.run(p.kind, p.name, p.line || '', JSON.stringify(p.eff || {}), '天演旧藏', '', 0, 2, Date.now()); n++; }
  return n;
}
const SEEDED = seedPools();

function poolOf(kind, limit) {
  const rows = db.prepare('SELECT id,kind,name,line,eff,src,power FROM pools WHERE kind=? ORDER BY power DESC, id ASC LIMIT ?').all(kind, limit || 200);
  return rows.map((r) => { let e = {}; try { e = JSON.parse(r.eff || '{}'); } catch (_) {} return Object.assign({}, r, { eff: e }); });
}
function poolAdd(entry) {
  const dup = db.prepare('SELECT id FROM pools WHERE kind=? AND name=?').get(entry.kind, entry.name);
  if (dup) return dup.id;
  const r = db.prepare('INSERT INTO pools(kind,name,line,eff,src,src_user,gen,power,created_at) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(entry.kind, entry.name, entry.line || '', JSON.stringify(entry.eff || {}), entry.src || '后世所遗', entry.srcUser || '', entry.gen || 0, entry.power || 3, Date.now());
  return Number(r.lastInsertRowid);
}

const NOW = () => Date.now();
const hashPass = (pass, salt) => crypto.scryptSync(pass, salt, 64).toString('hex');

/* ---------------- 存档结构 ---------------- */
function newWorld(seed) {
  return {
    seed: seed || crypto.randomBytes(6).toString('hex'),
    gen: 1,
    qi: 55,          // 九垓灵气 0-100
    fortune: 0,      // 天运 -100..100
    calamity: 0,     // 魔劫 0..100
    inscriptions: [],// 碑铭（遗泽）
    flags: {},
    chaos: 0         // 世界线重置次数
  };
}

function rollRoots() { return pickW(ROOTS, (r) => r.w); }

function rollFates(n) {
  const pool = FATES.slice();
  const out = [];
  for (let i = 0; i < n && pool.length; i++) {
    const f = pickW(pool, (x) => x.w);
    out.push(f.id);
    pool.splice(pool.indexOf(f), 1);
  }
  return out;
}

const fateOf = (id) => FATES.find((f) => f.id === id) || { name: '?', eff: {}, line: '' };
const rootOf = (id) => ROOTS.find((r) => r.id === id) || ROOTS[3];
const pathOf = (id) => PATHS.find((p) => p.id === id) || null;
const ziOf = (id) => ZI_WORDS.find((z) => z.id === id) || null;
const artOf = (id) => ARTS.find((a) => a.id === id) || null;

// ---- 六门辅修 ----
function blankArts() {
  const o = {};
  for (const a of ARTS) o[a.id] = { lv: 0, exp: 0 };
  return o;
}
function artOf2(me, id) {
  if (!me.arts) me.arts = blankArts();
  if (!me.arts[id]) me.arts[id] = { lv: 0, exp: 0 };
  return me.arts[id];
}
function artLv(me, id) { return me.arts && me.arts[id] ? me.arts[id].lv || 0 : 0; }
function artName(me, id) {
  const a = artOf(id); if (!a) return '';
  const lv = Math.max(0, Math.min(a.lv.length - 1, artLv(me, id)));
  return a.lv[lv];
}
// 辅修段位上限：不得越过主道（以主为尊），最高九段
function artCap(me) { return Math.max(1, Math.min(9, (me.realm || 0) + 1)); }
// 辅修加成：按段位线性生效（九段满值）
function artBonus(me, key) {
  let v = 0;
  for (const a of ARTS) {
    const lv = artLv(me, a.id);
    if (!lv) continue;
    const e = (a.eff || {})[key];
    if (typeof e === 'number') v += e * (lv / 9);
  }
  return v;
}
function artAffinity(me, id) {
  const r = me.path || me.flags && me.flags.route || 'zheng';
  return ((ART_AFFINITY[r] || {})[id]) || 0.8;
}
// 习艺：event 或 practice 都走这里，返回提示行
function learnArt(me, id, amount, say) {
  const a = artOf(id); if (!a) return null;
  const out = typeof say === 'function' ? say : (s) => { if (Array.isArray(say)) say.push(s); };
  const st = artOf2(me, id);
  const cap = artCap(me);
  if (st.lv >= cap) {
    out(`${a.name}受主道所限，卡在「${a.lv[st.lv]}」不能再进。`);
    return null;
  }
  st.exp = (st.exp || 0) + amount;
  let up = 0;
  while (st.exp >= 100 && st.lv < cap) {
    st.exp -= 100; st.lv += 1; up += 1;
  }
  if (st.lv >= cap) st.exp = Math.min(st.exp, 99);
  out(`${a.name} ${Math.round(amount)}（${a.lv[st.lv]}${st.lv < 9 && st.lv < cap ? ' · ' + Math.floor(st.exp) + '%' : ''}）`);
  if (up) out(`${a.name}进了一段，如今是「${a.lv[st.lv]}」。`);
  return { lv: st.lv, up };
}

// 字修加成：按字成比例放大（四成起步，满成为 1.4 倍）
function ziScale(me) {
  if (!me || !me.ziWord) return 0;
  return 0.4 + Math.max(0, Math.min(ziCapOf(me.ziWord), me.ziCheng || 0)) / 100;
}
function ziBonus(me, key) {
  const w = me && me.ziWord ? ziOf(me.ziWord) : null;
  if (!w) return 0;
  const v = (w.eff || {})[key];
  return typeof v === 'number' ? v * ziScale(me) : 0;
}

// 道行加成：道行（pathVal）越深，本道途的固有加成越强（六成为底，满百将近全效 ×2）
function pathScale(me) {
  return 0.6 + Math.max(0, Math.min(100, me.pathVal || 0)) * 0.014;
}

function attrOf(me, k) { return (me.attrs[k] || 0) + fateSum(me, k); }

function fateSum(me, key) {
  let v = 0;
  for (const id of me.fates) { const e = fateOf(id).eff || {}; if (typeof e[key] === 'number') v += e[key]; }
  if (me.path) {
    const p = pathOf(me.path);
    if (p && typeof p.eff[key] === 'number') v += p.eff[key] * pathScale(me);
  }
  for (const ins of (me.inherit || [])) {
    if (ins && ins.eff && typeof ins.eff[key] === 'number') v += ins.eff[key];
  }
  v += ziBonus(me, key);
  v += artBonus(me, key);
  return v;
}

function newLife(st, opts = {}) {
  const root = rollRoots();
  const pool = rollFates(8);
  const attrs = { 根骨: 4, 悟性: 4, 心境: 4, 机缘: 4, 家世: 4 };
  const me = {
    name: opts.name || `${pick(['云', '凌', '苏', '顾', '沈', '陆', '萧', '白', '谢', '叶'])}${pick(['渡', '舟', '尘', '山', '野', '川', '照', '归', '生', '言'])}`,
    dao: opts.dao || '',
    realm: 0, layer: 1, exp: 0,
    age: 6,
    lifespan: REALMS[0].lifespan + attrs.根骨 * 3,
    attrs,
    root: root.id, element: pick(ELEMENTS),
    fatePool: pool, fates: [],
    path: null, pathVal: 0,
    arts: blankArts(),   // 六门辅修：剑、丹、阵、符、体、器
    route: null,         // 主道 id（zheng/mo/xin/dao/zi），择道后与 path 同步
    ziWord: null, ziCheng: 0, ziFixed: false, ziKills: 0, ziDuels: 0, ziSince: null,
    ziNpcs: [],      // 因缘册：路遇过的字修（owed 欠你一命 / dead / spent 已还）
    du: null,        // 赌字专属：千日百赌（streak/round/nextAt/dead/peek/big）
    formerPath: null, // 夺字转修后，原来那条道（降为辅修）
    wound: 0, stone: 20, demon: 0,
    fame: 0, daoXin: 0, luckEv: 0,
    items: { pill: 0, artifact: 0, talisman: 0, pet: 0 },
    flags: {},
    seen: [], gateDone: [],
    tribStep: -1,
    inherit: opts.inherit || [],
    log: [],
    chronicle: [],   // 本世代全部抉择（供 AI 写结局）
    asks: [],        // 问道记录
    vow: '',         // 开局立愿（玩家自述这一世想成为什么）
    poolGift: null,  // 出生时枕下的那件遗物（来自万世池藏）
    askLeft: 5 + ri(0, 1), // 每个境界能问碑的次数（5~6，不对外报明数）
    realmTrail: [],  // 境界轨迹
    alive: true, ending: null, settled: false,
    lastTick: NOW()
  };
  // 前世遗泽
  for (const ins of me.inherit) {
    if (ins.kind === 'fortune') { me.stone += 20; me.luckEv += 1; }
    if (ins.kind === 'dao') { me.attrs.悟性 = Math.min(10, me.attrs.悟性 + 2); me.daoXin += 2; }
    if (ins.kind === 'lineage') { me.fame += 3; me.items.talisman += 1; }
    if (ins.kind === 'blood') { me.attrs.根骨 = Math.min(10, me.attrs.根骨 + 2); me.wound = 0; }
  }
  // 世界状态影响
  if (st.world.fortune > 0) { me.luckEv += Math.round(st.world.fortune / 25); }
  if (st.world.qi > 70) { me.attrs.悟性 = Math.min(20, me.attrs.悟性 + 1); }
  if (st.world.calamity > 50) { me.demon += 1; }
  return me;
}

function initSave(name) {
  const st = {
    archive: AR.newArchive(),   // 前尘档案放在最前：后世 AI 一读就是世界旧事
    v: 4,
    world: newWorld(),
    me: null,
    history: [],
    ach: [],
    pending: null,
    phase: 'vow',   // vow(立愿) -> play -> settle -> era(沧海桑田)
    t: NOW()
  };
  st.me = newLife(st, { name });
  st.phase = 'vow';
  return st;
}

/* ---------------- 数值 ---------------- */
function realmOf(me) { return REALMS[Math.min(me.realm, MAX_REALM)]; }
function needOf(me) { return realmOf(me).need || 1; }
function realmNameOf(me) {
  if (me.path === 'zi' && me.ziWord) {
    const z = ZI_WORDS.find((x) => x.id === me.ziWord);
    if (z) return ziRealmName(z.char, me.realm);
  }
  const list = me.path && PATH_REALM[me.path];
  return (list && list[me.realm]) || realmOf(me).name;
}

function layerOf(me) {
  if (me.realm >= MAX_REALM) return 9;
  const n = needOf(me);
  if (me.exp >= n) return 9;
  return Math.max(1, Math.min(9, 1 + Math.floor((me.exp / n) * 9)));
}

function expMult(me) {
  const root = rootOf(me.root);
  let m = root.mult;
  m *= 1 + me.attrs.悟性 / 12;
  m *= 1 + fateSum(me, 'expMul');
  m *= 1 - Math.min(0.6, me.wound * 0.12);
  if (me.flags.宗门出身) m *= 1.04;
  if (me.flags.散修) m *= 1.06;
  return m;
}

function idleAccrue(st) {
  const me = st.me;
  if (!me || !me.alive || me.realm >= MAX_REALM) return;
  const now = NOW();
  let sec = Math.max(0, (now - (me.lastTick || now)) / 1000);
  sec = Math.min(sec, 8 * 3600);
  me.lastTick = now;
  if (sec < 5) return;
  const gain = needOf(me) * 0.00011 * (1 + me.attrs.悟性 / 15) * expMult(me) * sec;
  me.exp = Math.min(needOf(me), me.exp + gain);
}

function breakRate(me) {
  const base = realmOf(me).breakBase;
  let r = base + attrOf(me, '悟性') * 2 + attrOf(me, '心境') * 1.5 + fateSum(me, 'breakAdd') + (me.flags.突破加成 || 0) - (me.flags.突破惩罚 || 0) * 8;
  return Math.max(5, Math.min(95, Math.round(r)));
}

/* ---------------- 事件池 ---------------- */
let AI_EVENTS_CACHE = new Map();
const GROW_AT = new Map();

function allEvents(st) {
  const me = st.me;
  const arr = [];
  for (const e of EV_LOW) arr.push(e);
  for (const e of EV_HIGH) arr.push(e);
  // 主道事件池（正道另有五门共用的「正道」池）
  if (me.path && EV_PATH[me.path]) for (const e of EV_PATH[me.path]) arr.push(e);
  if (me.path && EXTRA_PATH[me.path]) for (const e of EXTRA_PATH[me.path]) arr.push(e);
  // 辅修技艺事件池：练过哪门，就会撞见哪门的麻烦
  for (const a of ARTS) {
    if (artLv(me, a.id) >= 1) {
      if (EV_PATH[a.id]) for (const e of EV_PATH[a.id]) arr.push(e);
      if (EXTRA_PATH[a.id]) for (const e of EXTRA_PATH[a.id]) arr.push(e);
    }
  }
  if (me.ziWord && EV_ZI[me.ziWord]) for (const e of EV_ZI[me.ziWord]) arr.push(e);
  if (me.ziWord && EXTRA_ZI[me.ziWord]) for (const e of EXTRA_ZI[me.ziWord]) arr.push(e);
  // 隐藏字种：其余各字的特殊奇遇，只在尚未持该字时可能撞见
  // 字只刻一次：已持字者不再撞见别的字（改字的路本来就不该有）
  if (!me.ziWord) for (const e of HIDDEN_ZI.concat(HIDDEN_ZI_MORE || [])) arr.push(e);
  const mine = AI_EVENTS_CACHE.get(st.userId) || [];
  for (const e of mine) arr.push(e);
  return arr;
}

function gateMatch(g, me) {
  if (g.req && g.req !== me.path && g.req !== me.flags.route) return false;
  if (g.reqAny && !g.reqAny.includes(me.path)) return false;
  if (g.reqArt && artLv(me, g.reqArt) < 1) return false;
  if (g.reqNoArt) return artLv(me, g.reqNoArt) >= 1 ? false : true;
  return true;
}

function drawEventRaw(st) {
  const me = st.me;
  // 上一回合留下的事（千日百赌 / 字尽）：先把它了结，别的事都得等
  const pp = st.pending;
  if (pp && pp.kind === 'event') {
    if (/^DU_I/.test(String(pp.id))) return { kind: 'event', data: duInitEvent(me) };
    if (/^ZE_/.test(String(pp.id))) return { kind: 'event', data: ziEndEvent(me, (st.archive && st.archive.ziSeals) || []) };
  }
  // 字修择道之后，先过「融字」这一关（不占关口额度）
  if (me.path === 'zi' && !me.ziWord && !me.gateDone.includes(GATE_ZI.id)) {
    return { kind: 'gate', data: GATE_ZI };
  }
  // 关口优先
  const gate = ALL_GATES.find((g) => g.at === me.realm && !me.gateDone.includes(g.id) && gateMatch(g, me));
  if (gate) return { kind: 'gate', data: gate };
  // 前世的赌输者还在原处报点数：偶尔会撞见
  if (st.world && st.world.flags && st.world.flags['赌输旧物'] && chance(0.05)) {
    return { kind: 'event', data: duRelicEvent(me, st.world.flags['赌输旧物']) };
  }
  // 赌字：一局未开，别的路都得等——赌局到了年份就必开
  if (me.ziWord === 'du' && me.du && !me.du.dead && me.age >= (me.du.nextAt || 0)) {
    const du = me.du;
    return { kind: 'event', data: (du.big || (du.streak || 0) >= ROUND_N) ? duBigEvent(me, du) : duEvent(me, du) };
  }
  // 字劫：同字者相遇。字成愈高、结下的账愈多，撞见的机会愈大
  if (me.ziWord && me.realm >= 1) {
    const hate = me.flags['字劫追杀'] || 0;
    const cap = 1 + Math.floor((me.ziCheng || 0) / 40) + hate;
    const pDuel = 0.10 + Math.min(0.16, (me.ziCheng || 0) / 500) + hate * 0.04;
    if ((me.ziDuels || 0) < cap && chance(pDuel)) {
      const z = ziOf(me.ziWord) || {};
      const dv = ziDuelEvent({ char: z.char, line: z.line, cheng: me.ziCheng || 0, n: me.ziDuels || 0, age: me.age });
      me.ziDuels = (me.ziDuels || 0) + 1;
      return { kind: 'event', data: dv };
    }
  }
  // 字修故人：放过的人还欠着一笔，他的仇家也会找上门来——余波不问人
  if (me.realm >= 2) {
    const owed = (me.ziNpcs || []).filter((n) => n.tag === 'owed');
    if (owed.length && chance(0.03 + Math.min(0.03, owed.length * 0.01))) {
      return { kind: 'event', data: foeEvent(me, owed[ri(0, owed.length - 1)]) };
    }
    // 老相识：因缘册里记过名字的人，会按名字找上来
    const old = pickReunion(me);
    if (old && chance(0.18)) {
      return { kind: 'event', data: reunionEvent(me, old) };
    }
    // 路遇字修：他修别的字。字修之间论字，寻常人只能论交情或论刀
    if (chance(me.ziWord ? 0.09 : 0.075)) {
      const npc = makeNpc(me);
      return { kind: 'event', data: me.ziWord ? ziClashEvent(me, npc) : ziNpcEvent(me, npc) };
    }
  }
  const pool = allEvents(st).filter((e) =>
    e.min <= me.realm && e.max >= me.realm && !me.seen.includes(e.id)
  );
  if (!pool.length) {
    const fb = EV_LOW.filter((e) => !me.seen.includes(e.id) && e.min <= me.realm + 2);
    if (!fb.length) return null;
    return { kind: 'event', data: pickW(fb, (e) => e.w) };
  }
  let tune = 1;
  if (st.world.fortune > 30) tune = 1.15;
  if (st.world.calamity > 60) tune = 1.25;
  return { kind: 'event', data: pickW(pool, (e) => e.w * (e.tag === '奇遇' ? tune : 1)) };
}

/* ---------------- 效果 ---------------- */
function applyEffects(st, eff, lines) {
  const me = st.me;
  if (!eff) return;
  const push = (s) => lines.push(s);
  // 字劫等事可直接判死
  if (eff.death) {
    const dt = eff.deathText || '你掌心的字被抽走，人跟着空了。';
    lines.push(dt);
    endLife(st, eff.death, dt);
    return;
  }
  // 赌字入门：碑前千日百赌
  if (eff.duTry) {
    st.pending = { kind: 'event', id: 'DU_I' + Math.round(Number(me.age) || 0), at: NOW() };
    return;
  }
  // 赌成了：字刻在碑上，从这一刻起才是赌字修
  if (eff.duBecome) {
    me.ziWord = 'du'; me.ziFixed = true; me.route = me.route || 'zi'; me.path = me.path || 'zi';
    me.ziCheng = Math.max(13, me.ziCheng || 0);
    me.du = { on: true, streak: 0, round: 0, nextAt: Math.round(me.age) + 1, dead: false, peek: 0, big: false, lostOnce: false };
    me.ziSince = { gen: st.world.gen, age: Math.round(me.age), realm: me.realm };
    push('【刻碑】「赌」字刻上碑了。从今往后，你是赌字修——一成赌徒。');
    push('赌字每赢一局只进一局，输一局就没了。三年来一次大赌，赌你自己的命。');
    return;
  }
  // 没赌成：与赌字无缘，人还活着
  if (eff.duFail) {
    me.flags['无缘赌字'] = 1;
    push('【无缘】碑上那个「赌」字暗下去了。你这辈子跟它没关系了——只能去撞别的字。');
    return;
  }
  // 字到尽头：开一重天
  if (eff.ziCreate) {
    if (!st.archive) st.archive = AR.newArchive();
    if (!Array.isArray(st.archive.ziSeals)) st.archive.ziSeals = [];
    const wid = me.ziWord || 'du';
    if (!st.archive.ziSeals.includes(wid)) st.archive.ziSeals.push(wid);
    const n = st.archive.ziSeals.length;
    const zc = (ziOf(wid) || {}).char || '字';
    st.archive.world.push({ gen: st.world.gen, at: realmNameOf(me), t: `${me.name}以「${zc}」字开天，此后世上多了一道「${zc}」字的烙印`, kind: 'zi' });
    if (n >= 12) {
      st.archive.shier = 1;
      lines.push('十二个字在你身上合成了一个字。那个字没有写法，也没有读音。');
      endLife(st, 'shier', `十二字于一身。你成了万事万物的源头，也成了它们的终结——一个永世存在的传说。
这一刻，你可以把这十二个字合起来造一个世界：它和最初那个世界一模一样，只是又一世轮回。不出十二字合一，世界终会毁灭、再孕育；合了，它同样会毁灭——但你可以为它带来新生。
你也可以带任何人一起走。只是你若超脱离开，他们会连你一起忘掉，连同这十二条字修之路。`);
    } else {
      lines.push(`【开天】「${zc}」字的烙印落在了下一个世代的地上。这是第 ${n}/12 道。`);
      endLife(st, 'zichuang', `你把「${zc}」字推到了尽头，推过了墙。墙那边只有一张空白的纸，你在上面写下了这个字。
纸成了天，字成了地。下一个世代的地上，会多一道「${zc}」的烙印——它不给任何人好处，只是在那里，等着被凑齐。`);
    }
    return;
  }
  // 超脱：不留印记，不被记起
  if (eff.chaoTuo) {
    if (!st.archive) st.archive = AR.newArchive();
    st.archive.chaotuo = 1;
    const nm = String(me.name || '');
    const wipe = (t) => String(t || '').split(nm).join('一个无名之人');
    if (Array.isArray(st.archive.world)) st.archive.world.forEach((w) => { w.t = wipe(w.t); });
    if (Array.isArray(st.archive.deeds)) st.archive.deeds.forEach((d) => { if (d.t) d.t = wipe(d.t); if (d.who) d.who = '无名'; });
    if (Array.isArray(st.archive.legend)) st.archive.legend.forEach((l) => { if (l.t) l.t = wipe(l.t); });
    me.name = '无名';
    lines.push('【超脱】这一页纸上，从此没有你。');
    endLife(st, 'chaotuo', `你没有创世，也没有留下。你从那一页纸上走了出去。\n纸上再没有你，也再没有人记得你来过。你带走了十二个字，连同那十二条字修之路——后来的人再也修不成它们，因为源头已经不在这一页上了。\n你可以带走任何人，但他们也会忘记你。这就是超脱的价钱：你自由了，而自由就是不被人记得。`);
    return;
  }
  if (eff.ziHold) { me.flags['字尽未嵌'] = 1; push('你把字收了回来。墙还在那里，凹处慢慢平了。'); return; }

  if (eff.exp) {
    const d = needOf(me) * eff.exp;
    me.exp = Math.max(0, Math.min(needOf(me), me.exp + d));
    push(`修为 ${d > 0 ? '+' : ''}${Math.round(d)}`);
  }
  if (eff.attr) for (const k of Object.keys(eff.attr)) {
    me.attrs[k] = Math.max(0, Math.min(20, (me.attrs[k] || 0) + eff.attr[k]));
    push(`${k} ${eff.attr[k] > 0 ? '+' : ''}${eff.attr[k]}`);
  }
  if (eff.stone) {
    let s = eff.stone;
    // 钱字：进项按字成放大（花出去不打折）
    if (s > 0 && me.ziWord === 'qian') s = Math.round(s * (1 + (me.ziCheng || 0) / 100));
    me.stone = Math.max(0, me.stone + s);
    push(`灵石 ${s > 0 ? '+' : ''}${s}`);
  }
  if (eff.fame) { me.fame = Math.max(0, me.fame + eff.fame); push(`声望 ${eff.fame > 0 ? '+' : ''}${eff.fame}`); }
  if (eff.dao) { me.daoXin += eff.dao; push(`道心 +${eff.dao}`); }
  if (eff.luckEv) { me.luckEv += eff.luckEv; push(`奇遇 +${eff.luckEv}`); }
  if (eff.karma) { me.flags.karma = (me.flags.karma || 0) + eff.karma; push(`因果 ${eff.karma > 0 ? '+' : ''}${eff.karma}`); }
  if (eff.demon) { me.demon = Math.max(0, me.demon + eff.demon); push(`心魔 ${eff.demon > 0 ? '+' : ''}${eff.demon}`); }
  if (eff.wound) { me.wound = Math.max(0, Math.min(4, me.wound + eff.wound)); if (eff.wound > 0) push(`伤势 +${eff.wound}`); }
  if (eff['寿命']) {
    me.lifespan = Math.round(me.lifespan * (1 + eff['寿命']));
    push(`寿元 ${eff['寿命'] > 0 ? '+' : ''}${(eff['寿命'] * 100).toFixed(0)}%`);
  }
  if (eff['渡劫']) { me.flags.渡劫 = (me.flags.渡劫 || 0) + eff['渡劫']; push(`渡劫佑护 +${eff['渡劫']}`); }
  if (eff['突破加成']) { me.flags.突破加成 = (me.flags.突破加成 || 0) + eff['突破加成']; push(`破境把握 +${eff['突破加成']}`); }
  if (eff['突破惩罚']) { me.flags.突破惩罚 = (me.flags.突破惩罚 || 0) + eff['突破惩罚']; push(`道基受损`); }
  if (eff.item) {
    const map = { pill: '丹药', artifact: '法宝', talisman: '符箓', pet: '灵宠' };
    me.items[eff.item] = (me.items[eff.item] || 0) + 1;
    push(`得${map[eff.item] || '物'} ×1`);
  }
  // 字种先落地：吞字即改道，换字则旧字自去
  let ziSwitched = false;
  if (eff.flag && String(eff.flag).startsWith('zi:')) {
    const nw = String(eff.flag).split(':')[1];
    if (ziOf(nw)) {
      if (me.ziWord && me.ziFixed && me.ziWord !== nw) {
        // 字既刻碑，终身不改
        push('碑上已经刻了你的字。字刻上去就改不了了——另一个字在你掌心转了一圈，凉下去，你握不住。');
        ziSwitched = true;
      } else if (me.ziWord && me.ziWord !== nw) {
        // 旧档/未定字的极端情况：仍按旧规矩折损
        me.ziCheng = Math.round((me.ziCheng || 0) * 0.6);
        push(`旧字自去，字成折作 ${me.ziCheng} 成。`);
        me.ziWord = nw;
        ziSwitched = true;
      } else {
        me.ziWord = nw;
        ziSwitched = true;
        if (!me.ziFixed) {
          me.ziFixed = true;
          me.ziSince = { gen: st.world.gen, age: Math.round(me.age), realm: me.realm };
        }
        if (me.path !== 'zi') { me.path = 'zi'; me.route = 'zi'; me.flags.route = 'zi'; push('改道：字修'); }
        const w = ziOf(nw);
        if (nw === 'du' && !me.du) { me.du = duInit(); me.du.nextAt = Math.round(me.age); push('你成了赌字修里的「一成赌徒」——赌字是十二字里唯一没有门槛的，是个人都能进；但要走完一局，是另一回事。'); }
        push(`融字：${(w || {}).name || nw}（${(w || {}).line || ''}）`);
        push(`笔落碑上，字入掌心。从今往后这个字跟你一辈子——改不了了。`);
      }
    }
  }
  if (eff.pv && me.path) {
    const before = me.pathVal || 0;
    const after = Math.max(0, Math.min(100, before + eff.pv));
    me.pathVal = after;
    const valName = (pathOf(me.path) || {}).valName || '道行';
    push(`${valName} ${eff.pv > 0 ? '+' : ''}${Math.round(after - before)}（${Math.round(after)}）`);
    if (after >= 100 && before < 100) push(`${valName}满了。这条路走到了尽头，只剩下怎么用。`);
  }
  if (eff.flag === '字劫·胜') {
    me.ziKills = (me.ziKills || 0) + 1;
    push(`同字相杀 ${me.ziKills} 人。碑上你的名字又厚了一分。`);
  }
  if (eff.turnZi) {
    const oldPath = me.path;
    me.formerPath = oldPath && oldPath !== 'zi' ? oldPath : me.formerPath;
    me.path = 'zi'; me.route = 'zi'; me.flags.route = 'zi';
    me.ziWord = eff.turnZi;
    me.ziFixed = true;
    me.ziSince = { gen: st.world.gen, age: Math.round(me.age), realm: me.realm };
    me.ziCheng = Math.max(me.ziCheng || 0, 30);
    if (oldPath && oldPath !== 'zi') {
      const op = pathOf(oldPath) || {};
      me.pathVal = Math.round((me.pathVal || 0) * 0.4);
      push(`旧道不便全废：${op.name || oldPath}折作字修四成底子，往后只走在一旁。`);
    }
    push(`改道：字修。笔落碑上，字入掌心，从此改不了了。`);
  }
  if (eff.zi && me.ziWord) {
    const before = me.ziCheng || 0;
    const capZ = ziCapOf(me.ziWord);
    const g = eff.zi > 0 ? ziGainOf(me.ziWord) : 1;   // 每字进境快慢不同：杀字最快，赌字最慢
    const after = Math.max(0, Math.min(capZ, before + eff.zi * g));
    me.ziCheng = after;
    const wordName = (ziOf(me.ziWord) || {}).name || '字';
    push(`${wordName} ${eff.zi > 0 ? '+' : ''}${Math.round(after - before)}成（${Math.round(after)}/${capZ}）`);
    if (after >= capZ && before < capZ) {
      push(`字成满。这个字在你识海里睁了眼——${wordName}的路，走到了头。`);
      if (!me.flags['字尽未嵌']) st.pending = { kind: 'event', id: 'ZE_' + me.ziWord + '_' + Math.round(me.age), at: NOW(), ziEnd: 1 };
    }
  }
  // —— 赌字：千日百赌 ——
  if (eff.duWin || eff.duLose || eff.duRound || eff.duDelay || eff.duWait || eff.duPeek) {
    if (!me.du) me.du = duInit();
    const du = me.du;
    if (eff.duWin) {
      du.streak = Math.min(ROUND_N, (du.streak || 0) + eff.duWin);
      du.nextAt = Math.round(me.age) + 1;
      push(`赌途：第 ${(du.round || 0) + 1} 轮，${du.streak}/${ROUND_N} 局。`);
      if (du.streak >= ROUND_N) { du.big = true; push('十二局全胜。下一局不叫赌，叫押命。'); }
    }
    if (eff.duLose) {
      du.dead = true; du.lostOnce = true; du.big = false; du.streak = 0;
      push('命种离体。赌字一输，之前赢的全不作数。');
    }
    if (eff.duRound) {
      du.round = Math.min(9, (du.round || 0) + 1);
      du.streak = 0; du.big = false;
      du.peek = (du.peek || 0) + 3;
      du.nextAt = Math.round(me.age) + 3 + du.round;
      const target = Math.min(ziCapOf('du'), du.round * 13);
      if (target > (me.ziCheng || 0)) me.ziCheng = target;
      me.luckEv = (me.luckEv || 0) + 1;
      push(`抬一成：${duLabel(du)}。字成 ${Math.round(me.ziCheng || 0)}，运势 +1。`);
      push(`赌字的馈赠：往后三局，你可以先看见结果。下一轮要等 ${3 + du.round} 年。`);
    }
    if (eff.duDelay) {
      du.nextAt = Math.round(me.age) + 1;
      me.ziCheng = Math.max(0, (me.ziCheng || 0) - 4);
      push('拖延：字成 -4。赌字这一道里，犹豫也要付钱。');
    }
    if (eff.duWait) { du.nextAt = Math.round(me.age) + 1; }
    if (eff.duPeek) { du.peek = Math.max(0, (du.peek || 0) + eff.duPeek); }
  }
  if (eff.flag) {
    if (String(eff.flag).startsWith('path:')) {
      const v = String(eff.flag).split(':')[1];
      if (artOf(v)) {
        // 剑/丹/阵/符/体/器：不是改道，是习艺
        learnArt(me, v, 60, push);
      } else {
        me.path = v;
        me.route = v;
        me.flags.route = v;
        push(`择道：${(pathOf(me.path) || {}).name || me.path}`);
      }
    } else if (String(eff.flag).startsWith('art:')) {
      learnArt(me, String(eff.flag).split(':')[1], 45, push);
    } else if (String(eff.flag).startsWith('zi:')) {
      if (!ziSwitched) {
        me.ziWord = String(eff.flag).split(':')[1];
        const w = ziOf(me.ziWord);
        push(`融字：${(w || {}).name || me.ziWord}（${(w || {}).line || ''}）`);
      }
    } else if (String(eff.flag).startsWith('route:')) {
      me.flags.route = String(eff.flag).split(':')[1];
      me.path = me.flags.route;
      me.route = me.flags.route;
      const r = ROUTES.find((x) => x.id === me.flags.route);
      push(`择路：${(r || {}).name || me.flags.route}`);
    } else if (String(eff.flag).startsWith('拜入')) {
      me.flags.宗门出身 = true;
      push(eff.flag);
    } else {
      me.flags[eff.flag] = true;
    }
  }
  if (eff.death) { me.alive = false; me.ending = eff.death; }
}

/* ---------------- 结束与结算 ---------------- */
function dominantArt(me) {
  let best = null;
  for (const a of ARTS) {
    const lv = artLv(me, a.id);
    if (lv > 0 && (!best || lv > best.lv)) best = { id: a.id, lv, name: a.name };
  }
  return best;
}

/* 字修的因缘：夺字、放生、结仇，都记在因缘册上 */
function npcOutcome(st, npc, kind, ok, lines, out) {
  const me = st.me;
  if (!Array.isArray(me.ziNpcs)) me.ziNpcs = [];
  let n = me.ziNpcs.find((x) => x.id === npc.id);
  if (!n) {
    n = Object.assign({}, npc);
    n.since = Math.round(me.age);
    n.at = realmNameOf(me);
    me.ziNpcs.push(n);
  }
  if (kind === 'spare') {
    n.tag = 'owed';
    lines.push(`【因缘】${n.name}记下这一笔。字修之间少有活人，他日他会来还。`);
  } else if (kind === 'take') {
    n.tag = 'empty';   // 字被取走，人还活着——字修失了字，也就失了那半条命
    lines.push(`【因缘】${n.name}的字没了。人还在，只是从此写不出一笔。`);
  } else if (kind === 'kill') {
    n.tag = 'dead';
    lines.push(`【因缘】${n.name}死在你的字下。碑上不记死人的名字。`);
  } else if (kind === 'capture') {
    st.pending = { kind: 'event', id: 'ZN_CAP', at: NOW(), npc: n };
    out.event = publicEvent({ kind: 'event', data: captureEvent(me, n) });
    lines.push('他跪了下来，字还在掌心里发烫。怎么处置，由你。');
  } else if (kind === 'offer') {
    st.pending = { kind: 'event', id: 'ZN_OFFER', at: NOW(), npc: n };
    out.event = publicEvent({ kind: 'event', data: offerEvent(me, n) });
    lines.push('他把掌心摊开，等你自己决定。');
  }
}

function endLife(st, endingId, text) {
  const me = st.me;
  if (!me.alive) return;
  // 字修故人还情：放过的人，会在你最该断气的那一刻出现一次
  if (endingId !== 'fei' && endingId !== 'duhua' && endingId !== 'chaotuo' && endingId !== 'shier' && Array.isArray(me.ziNpcs)) {
    const owed = me.ziNpcs.filter((n) => n.tag === 'owed');
    if (owed.length && chance(0.45)) {
      const n = owed[0];
      n.tag = 'spent';
      me.wound = Math.min(4, me.wound + 1);
      me.lifespan = Math.max(me.lifespan, Math.ceil(me.age) + 3);
      me.log.push({ t: `【因缘】${n.name}赶到，替你挡下了那一笔。血溅在他袖子上，他说：「上次的账，清了。」`, k: 'ok' });
      me.chronicle.push({ at: realmNameOf(me), age: Math.round(me.age), tag: '因缘', q: `${n.name}替你还了一死`, c: '还情', ok: true, id: 'ZN_SAVE' });
      return;
    }
  }
  // 寿尽/归隐时：辅艺练到高处按技艺死法，否则走主道自己的结局
  if (endingId === 'shou' || endingId === 'gui') {
    const dom = dominantArt(me);
    if (dom && dom.lv >= 5 && ART_ENDING[dom.id]) endingId = ART_ENDING[dom.id];
    else if (me.path && PATH_ENDING[me.path]) endingId = PATH_ENDING[me.path];
  }
  me.alive = false;
  me.ending = endingId;
  // 赌输的人不会消失，他会留在原处，成为后世的一处旧物
  if (endingId === 'duhua') {
    try {
      if (!st.archive) st.archive = AR.newArchive();
      const tail = String(text || '').split('你成了').pop() || '';
      const what = (tail.split('。')[0] || '').slice(0, 18) || '一件旧物';
      st.archive.world.push({
        gen: st.world.gen, at: realmNameOf(me),
        t: `${me.name}在赌局里输掉了自己，成了${what}——至今还在那个位置上替过路人报点数，报得极准`, kind: 'zi'
      });
      st.world.flags = st.world.flags || {};
      st.world.flags['赌输旧物'] = what;
    } catch (_) {}
  }
  const e = ENDINGS.find((x) => x.id === endingId) || ENDINGS[0];
  me.log.push({ t: `【终】${e.name} —— ${text || e.line}`, k: 'end' });
  st.phase = 'settle';
  // 走到巅峰的人，会往万世池藏里留一件东西
  try { const added = contributeToPool(st); if (added) me.log.push({ t: `【遗泽】${added.kindName}里多了一件：${added.name}。`, k: 'ok' }); } catch (_) {}
  // 碑灵在后台为这一世写终章（不阻塞）
  if (CFG.ai && CFG.ai.enabled) { AI_ENDING.delete(st.userId); growEnding(st).catch(() => {}); }
}

/* 巅峰所创之法 / 所造之物 → 抄进万世池藏，留给下一世与后来人 */
function contributeToPool(st) {
  const me = st.me;
  const gen = st.world.gen;
  const who = `${me.name}·第${gen}世`;
  const out = [];
  const kindName = (k) => (POOL_KINDS.find((x) => x.id === k) || {}).name || k;
  // 主道大成：道行与境界都够高，留下功法
  if (me.path && me.realm >= 9) {
    const p = pathOf(me.path) || {};
    const name = me.dao ? `《${me.dao}手记》` : `《${me.name}所遗${p.name || ''}残篇》`;
    out.push({ kind: 'doctrine', name, line: `${who}行${p.name || ''}至此，留下一卷；字里还有他的口气。`, eff: { breakAdd: 2 + Math.round(me.realm / 4), expMul: 0.02 }, src: who, gen, power: 4 });
  }
  // 六艺到高处：按门类留下物件
  for (const a of ARTS) {
    const lv = artLv(me, a.id);
    if (lv < 8) continue;
    const kind = ART_POOL_KIND[a.id] || 'manual';
    const seg = artName(me, a.id);
    const name = a.id === 'dan' ? `${seg}丹` : a.id === 'fu' ? `${seg}符` : a.id === 'zhen' ? `${seg}图` : a.id === 'qi' ? `${seg}器` : `${seg}帖`;
    out.push({ kind, name, line: `${who}练${a.name}至${seg}，这一件是他自己攒的，别人用着总差半口气。`, eff: { battle: 2, healBonus: 0.3, breakAdd: 1 }, src: who, gen, power: 5 });
  }
  // 字修：字成过半，留一枚字印
  if (me.ziWord && (me.ziCheng || 0) >= 60) {
    const z = ziOf(me.ziWord) || {};
    out.push({ kind: 'talisman', name: `${z.char || ''}字真印`, line: `${who}把「${z.char || ''}」字刻进石头。摸上去是凉的，像摸到别人的命。`, eff: { 心魔Resist: 0.1, luck: 1 }, src: who, gen, power: 6 });
  }
  if (!out.length) return null;
  for (const o of out) poolAdd(Object.assign({ srcUser: String(st.userId || '') }, o));
  const first = out[0];
  return { kindName: kindName(first.kind), name: first.name, all: out };
}

function scoreOf(me) {
  const prog = me.realm >= MAX_REALM ? 1 : Math.min(1, me.exp / needOf(me));
  const realmS = Math.min(100, (me.realm / MAX_REALM) * 100 + prog * 4);
  const ageS = Math.min(100, (Math.log(Math.max(7, me.age)) / Math.log(60000)) * 100);
  const x = me.fame + (me.flags.wins || 0) * 3;
  const fameS = (x / (x + 25)) * 100;
  const y = me.luckEv * 3 + me.items.artifact * 4;
  const luckS = (y / (y + 20)) * 100;
  const z = me.daoXin;
  const daoKS = Math.max(0, Math.min(100, me.attrs.心境 * 3 + (z / (z + 10)) * 40 - me.demon * 8));
  const total = Math.round(realmS * 0.35 + ageS * 0.15 + fameS * 0.15 + luckS * 0.15 + daoKS * 0.2);
  return { realm: Math.round(realmS), age: Math.round(ageS), fame: Math.round(fameS), luck: Math.round(luckS), dao: Math.round(daoKS), total };
}

const INHERITS = [
  { kind: 'fortune', name: '气运遗泽', line: '你留下的那点福分，下一世开局便有了。', eff: { luck: 2 } },
  { kind: 'dao', name: '道痕遗泽', line: '碑上那一行字，让后来者少走两步。', eff: { 悟性: 1 } },
  { kind: 'lineage', name: '人脉遗泽', line: '你救过的人，还记得你的姓。', eff: { luck: 1 } },
  { kind: 'blood', name: '血脉遗泽', line: '骨头里的东西，比记忆更牢。', eff: { 根骨: 1 } }
];

/* ---------------- 立愿入世（开局不再挑选项，由碑灵听你自己说） ---------------- */
const ATTR_KEYS = ['根骨', '悟性', '心境', '机缘', '家世'];

/* 把任意五项数字压回「和正好 20、每项 2~8」，按比例缩放，保住他的高低次序 */
function seatAttrs(raw) {
  const base = ATTR_KEYS.map((k) => {
    const n = Math.round(Number(raw && raw[k]));
    return isFinite(n) && n > 0 ? Math.min(16, n) : 4;
  });
  const s0 = base.reduce((a, b) => a + b, 0) || 1;
  const ex = base.map((x) => (x * 20) / s0);
  const v = ex.map((x) => Math.floor(x));
  let left = 20 - v.reduce((a, b) => a + b, 0);
  const order = ex.map((x, i) => ({ i, f: x - Math.floor(x) })).sort((a, b) => b.f - a.f);
  for (let p = 0; left > 0; p++, left--) v[order[p % 5].i]++;
  for (let g = 0; g < 60; g++) {
    const sum = v.reduce((a, b) => a + b, 0);
    if (sum === 20) break;
    if (sum > 20) {
      const cs = v.map((x, i) => i).filter((i) => v[i] > 2).sort((a, b) => v[b] - v[a]);
      if (!cs.length) break;
      v[cs[0]]--;
    } else {
      const cs = v.map((x, i) => i).filter((i) => v[i] < 8).sort((a, b) => v[a] - v[b]);
      if (!cs.length) break;
      v[cs[0]]++;
    }
  }
  const o = {};
  ATTR_KEYS.forEach((k, i) => { o[k] = v[i]; });
  return o;
}

/* 模型不可用时的本地解法：按愿文里的字眼分配根骨，不许退回「选选项」 */
const VOW_HINTS = [
  { k: '根骨', re: /杀|战|斗|刀|剑|拳|体|力|狠|硬|耐|扛|血|骨|痛|忍/ },
  { k: '悟性', re: /悟|道|读|书|算|谋|研|术|法|阵|符|丹|器|学|想|问|究|智/ },
  { k: '心境', re: /静|守|心|忘|空|孤|清|淡|定|稳|不问|放下|慈悲/ },
  { k: '机缘', re: /运|缘|遇|奇|赌|闯|走|游|江湖|财|钱|机/ },
  { k: '家世', re: /家|门|宗|族|世|富|贵|爹|娘|师门|传承|少爷|公主/ }
];
function vowAttrsLocal(text) {
  const score = { 根骨: 2, 悟性: 2, 心境: 2, 机缘: 2, 家世: 2 };
  for (const h of VOW_HINTS) {
    const m = String(text).match(new RegExp(h.re.source, 'g'));
    score[h.k] += Math.min(6, (m ? m.length : 0) * 2);
  }
  return seatAttrs(score);
}

const VOW_SYS = `你在扮演九垓中央那块「天演碑」的碑灵。凡人入碑前会写下一段自述，说自己这一世想成为什么样的人、想走什么路。
你要按这段自述，替他定下这一世的底子：五行根骨五项（根骨、悟性、心境、机缘、家世），一份灵根，两张命格，以及一件从万世池藏里流到他手里的旧物。
世界观：九垓是断裂的九重道脉天域，正道讲规矩、魔道讲吞、心修讲守、道修讲理、字修讲字；六艺（剑丹阵符体器）只是枝，主道才是干。这里没有道德评判，写恶写狠都可以照写，不要劝善，不要说教。
只输出一个 JSON 对象，不要 markdown，不要解释，不要任何 JSON 之外的字。`;

async function aiVow(text, me, cand) {
  if (!CFG.ai || !CFG.ai.enabled) return null;
  const fateList = FATES.map((f) => `${f.id}｜${f.name}｜${f.tier || ''}｜${f.line || ''}`).join('\n');
  const rootList = ROOTS.map((r) => `${r.id}｜${r.name}｜${r.line || ''}`).join('\n');
  const candList = cand.map((x) => `${x.kind}｜${x.name}｜${x.line || ''}`).join('\n');
  const prompt = `自述（他亲手写的）：
「${text}」

【命格可选（只能从中挑两个 id）】
${fateList}

【灵根可选（只能挑一个 id）】
${rootList}

【万世池藏里可流到他手上的旧物（只能挑一件，用它的名字）】
${candList}

请输出（键名必须用下面这几个英文键，不要改）：
{"gen":n,"wu":n,"xin":n,"ji":n,"jia":n,"root":"灵根id","element":"五行之一","fates":["命格id","命格id"],"relic":"旧物名","vow":"碑灵听完这段自述后的一句话，25字以内，冷、准、不说教","gift":"这件旧物如何到他手里的，一句，30字以内"}
gen=根骨 wu=悟性 xin=心境 ji=机缘 jia=家世。
硬要求：五项之和正好 20，每项 2 到 8 的整数；与他自述相合的项给高，相冲的给低；五行取 金木水火土 之一。`;
  const r = await aiChat([{ role: 'system', content: VOW_SYS }, { role: 'user', content: prompt }], 700, { raw: true });
  if (!r.ok) return null;
  const s = String(r.text || '');
  const i = s.indexOf('{'), j = s.lastIndexOf('}');
  if (i < 0 || j <= i) return null;
  let o = null;
  try { o = JSON.parse(s.slice(i, j + 1)); } catch (_) { return null; }
  if (!o || typeof o !== 'object') return null;
  const num = (a, b, c) => {
    for (const x of [a, b, c]) if (typeof x === 'number' && isFinite(x)) return x;
    for (const x of [a, b, c]) { const n = Number(x); if (isFinite(n) && n > 0) return n; }
    return 4;
  };
  o.attrs = seatAttrs({
    根骨: num(o.gen, o['根骨'], o.gu),
    悟性: num(o.wu, o['悟性']),
    心境: num(o.xin, o['心境']),
    机缘: num(o.ji, o['机缘']),
    家世: num(o.jia, o['家世'])
  });
  const vals = Object.values(o);
  const strs = vals.filter((x) => typeof x === 'string');
  const arrs = vals.filter(Array.isArray);
  // 命格：优先 o.fates，否则从任意数组里找能在命格表对上号的
  const fateOk = (x) => FATES.some((f) => f.id === x || f.name === x);
  let fs = (Array.isArray(o.fates) ? o.fates : []).filter(fateOk);
  if (fs.length < 2) for (const a of arrs) { const t = a.filter(fateOk); if (t.length > fs.length) fs = t; }
  o.fates = fs.map((x) => (FATES.find((f) => f.id === x) || FATES.find((f) => f.name === x)).id)
    .filter((id, k, a) => a.indexOf(id) === k).slice(0, 2);
  // 灵根 / 五行
  o.root = (typeof o.root === 'string' && ROOTS.some((x) => x.id === o.root || x.name === o.root))
    ? (ROOTS.find((x) => x.id === o.root) || ROOTS.find((x) => x.name === o.root)).id
    : (strs.find((x) => ROOTS.some((r) => r.id === x || r.name === x)) || null);
  if (o.root && !ROOTS.some((x) => x.id === o.root)) o.root = null;
  o.element = (typeof o.element === 'string' && ELEMENTS.includes(o.element)) ? o.element : (strs.find((x) => ELEMENTS.includes(x)) || null);
  // 旧物：名字能对上池中候选
  const relic = (typeof o.relic === 'string' ? o.relic : '') || strs.find((x) => cand.some((c) => c.name === x)) || '';
  o.relicId = (cand.find((c) => c.name === relic) || {}).id || null;
  o.vowLine = String(o.vow || o.vowLine || '').slice(0, 40);
  o.giftLine = String(o.gift || o.giftLine || '').slice(0, 60);
  if (!o.root || !o.element || o.fates.length < 2) console.log('[vow-ai raw]', s.slice(0, 600).replace(/\s+/g, ' '));
  return o;
}

/* 立愿 → 定底子 → 池中遗物到手 → 入世 */
async function applyVow(st, text) {
  const me = st.me;
  // 池中候选：每类取前 4 件，交给碑灵按愿文挑
  const cand = [];
  for (const k of POOL_KINDS) for (const x of poolOf(k.id, 4)) cand.push(x);
  const ai = await aiVow(text, me, cand);
  const attrs = (ai && ai.attrs) || vowAttrsLocal(text);
  me.attrs = Object.assign({}, me.attrs, attrs);
  if (ai && ai.root) me.root = ai.root;
  if (ai && ai.element) me.element = ai.element;
  if (ai && ai.fates && ai.fates.length === 2) me.fates = ai.fates.slice();
  else me.fates = (me.fatePool || []).slice(0, 2);
  me.vow = text;
  me.lifespan = REALMS[0].lifespan + me.attrs.根骨 * 3;

  // 池中遗物：碑灵挑的那件，或随机一件
  let gift = null;
  const byName = ai && ai.relic ? cand.find((x) => x.name === String(ai.relic).trim()) : (ai && ai.relicId ? cand.find((x) => x.id === ai.relicId) : null);
  gift = byName || pick(cand);
  me.poolGift = { kind: gift.kind, kindName: (POOL_KINDS.find((k) => k.id === gift.kind) || {}).name || gift.kind, name: gift.name, line: gift.line || '', eff: gift.eff || {} };
  me.inherit.push({ kind: 'pool', name: gift.name, line: gift.line || '', eff: gift.eff || {} });
  const kk = me.poolGift.kind;
  if (kk === 'pill') me.items.pill += 1;
  if (kk === 'artifact') me.items.artifact += 1;
  if (kk === 'talisman') me.items.talisman += 1;

  const lines = [];
  lines.push(`【立愿】${text}`);
  if (ai && ai.vowLine) lines.push(`碑灵：${String(ai.vowLine).slice(0, 60)}`);
  lines.push(`【入世】${me.name}，${rootOf(me.root).name}，${me.element}行，根骨${attrs.根骨}、悟性${attrs.悟性}、心境${attrs.心境}、机缘${attrs.机缘}、家世${attrs.家世}。`);
  lines.push(`命格：${me.fates.map((f) => fateOf(f).name).join('、')}。`);
  lines.push(`【遗物】${gift.name}（${me.poolGift.kindName}）${ai && ai.giftLine ? '——' + String(ai.giftLine).slice(0, 60) : ''}`);
  me.log.push({ t: lines.join(' '), k: 'sys' });
  st.phase = 'play';
  return { lines, result: { ok: true, text: lines.slice(1).join('\n'), lines: [] } };
}

/* 立愿页要显示的东西（未入世时也下发，供前端预览灵根） */
function vowPreview(st) {
  const me = st.me;
  return {
    root: me.root, rootName: rootOf(me.root).name, rootLine: rootOf(me.root).line || '',
    element: me.element, phase: st.phase,
    vow: me.vow || ''
  };
}

/* ---------------- 行动 ---------------- */
async function act(st, body) {
  const me = st.me;
  const type = body.type;
  const out = { lines: [], event: null, state: st };

  if (type === 'vow') {
    if (st.phase === 'play' || st.phase === 'settle') return { error: '此愿已落笔' };
    const text = cnOnly(String(body.text || '')).replace(/\s+/g, '').slice(0, 140);
    if (text.length < 4) return { error: '碑前立愿，总要写满一句' };
    return await applyVow(st, text);
  }

  if (type === 'alloc') {
    if (st.phase !== 'vow' && st.phase !== 'roll') return { error: '已入世，不必再分点' };
    // 分配 20 点：{根骨,悟性,心境,机缘,家世}
    const a = body.attrs || {};
    const keys = ['根骨', '悟性', '心境', '机缘', '家世'];
    let sum = 0; const v = {};
    for (const k of keys) { const n = Math.max(0, Math.min(10, Math.round(Number(a[k]) || 0))); v[k] = n; sum += n; }
    if (sum !== 20) return { error: '须正好分完 20 点' };
    me.attrs = Object.assign(me.attrs, v);
    me.fates = (body.fates || []).slice(0, 2).filter((id) => me.fatePool.includes(id));
    if (me.fates.length !== 2) return { error: '须选两张命格' };
    me.lifespan = REALMS[0].lifespan + me.attrs.根骨 * 3;
    st.phase = 'play';
    me.log.push({ t: `【入世】${me.name}，${rootOf(me.root).name}，命格：${me.fates.map((f) => fateOf(f).name).join('、')}。`, k: 'sys' });
    return out;
  }

  if (!me.alive) return { error: '这一世已尽' };

  if (type === 'train') {
    if (st.pending) return { error: '尚有未了之事' };
    if (me.realm === TRIB_REALM && me.exp >= needOf(me)) return { error: '天劫已至，退无可退' };
    const r = realmOf(me);
    me.age += r.yearsPerTick;
    const gain = needOf(me) * 0.075 * expMult(me);
    me.exp = Math.min(needOf(me), me.exp + gain);
    me.lastTick = NOW();
    out.lines.push(`一个时段过去，${r.yearsPerTick} 年。修为一进，${Math.round(gain)} 点。`);
    // 借字：借来的修为，一笔一笔记在账上
    if (me.ziWord === 'jie' && chance(0.18)) {
      me.flags.karma = (me.flags.karma || 0) - 1;
      out.lines.push('借字的账又添一笔。你听见很远的地方有人翻簿子。');
    }
    if (me.age >= me.lifespan) {
      endLife(st, 'shou', '你在蒲团上合了眼，寿元已尽。');
      if (me.alive) out.lines.push('你以为到此为止了，可是没有。');
      else out.lines.push('寿元已尽。');
      return out;
    }
    // 抽取
    const pp0 = st.pending;
    if (pp0 && pp0.kind === 'event' && /^(DU_I|ZE_)/.test(String(pp0.id))) {
      const d = drawEvent(st);
      if (d) out.event = publicEvent(d);
    } else if (chance(0.62)) {
      const d = drawEvent(st);
      if (d) {
        st.pending = { kind: d.kind, id: d.data.id, at: NOW() };
        out.event = publicEvent(d);
      }
    }
    // 碑灵在后台续写新事：每三分钟至多一次，不阻塞本回合
    if (CFG.ai && CFG.ai.enabled && Date.now() - (GROW_AT.get(st.userId) || 0) > 180000) {
      GROW_AT.set(st.userId, Date.now());
      growAiEvents(st).catch(() => {});
    }
    return out;
  }

  if (type === 'choose') {
    const p = st.pending;
    if (!p) return { error: '无事可断' };
    const pool = p.kind === 'gate' ? ALL_GATES : allEvents(st);
    let ev = pool.find((e) => e.id === p.id);
    // 字劫是当场生成的事，不在常备池里：按当前字重写一份，接住这次选择
    if (!ev && p.kind === 'event' && /^ZD_D/.test(String(p.id)) && me.ziWord) {
      const z = ziOf(me.ziWord) || {};
      ev = ziDuelEvent({ char: z.char, line: z.line, cheng: me.ziCheng || 0, n: Math.max(0, (me.ziDuels || 1) - 1), age: me.age });
      ev.id = String(p.id);
    }
    // 路遇/字争/处置/寻仇：都是当场生成的事，按存档里的 npc 重写一份
    if (!ev && p.kind === 'event' && /^(ZN_|ZC_)/.test(String(p.id)) && p.npc) {
      const npc = p.npc;
      if (/^ZC_/.test(p.id)) ev = ziClashEvent(me, npc);
      else if (String(p.id) === 'ZN_CAP') ev = captureEvent(me, npc);
      else if (String(p.id) === 'ZN_OFFER') ev = offerEvent(me, npc);
      else if (String(p.id) === 'ZN_FOE') ev = foeEvent(me, p.friend || npc);
      else ev = ziNpcEvent(me, npc);
      if (ev) ev.id = String(p.id);
    }
    // 老相识：重逢事件也能重写
    if (!ev && p.kind === 'event' && /^ZR_/.test(String(p.id)) && p.npc) {
      ev = reunionEvent(me, p.npc);
      if (ev) ev.id = String(p.id);
    }
    // 千日百赌 / 字尽：当场重写
    if (!ev && p.kind === 'event' && /^DU_I/.test(String(p.id))) { ev = duInitEvent(me); ev.id = String(p.id); }
    if (!ev && p.kind === 'event' && /^DR_/.test(String(p.id))) {
      ev = duRelicEvent(me, (st.world.flags || {})['赌输旧物']); ev.id = String(p.id);
    }
    if (!ev && p.kind === 'event' && /^ZE_/.test(String(p.id))) { ev = ziEndEvent(me, (st.archive && st.archive.ziSeals) || []); ev.id = String(p.id); }
    // 赌局：按当前赌途重写一份
    if (!ev && p.kind === 'event' && /^DU_[SB]/.test(String(p.id)) && me.ziWord === 'du' && me.du) {
      const du = me.du;
      ev = (/^DU_B/.test(p.id) || du.big || (du.streak || 0) >= ROUND_N) ? duBigEvent(me, du) : duEvent(me, du);
      if (ev) ev.id = String(p.id);
    }
    if (!ev) { st.pending = null; return { error: '此事已散' }; }
    // 字修遇事，先能映照自己的字（别人没有这条路）
    if (ev && me.ziWord && Array.isArray(ev.choices)) {
      const own = /^(Z[NDCR]|ZE_|DU_[ISB])/.test(String(ev.id));
      if (!own && !ev.choices.some((c) => c.ziEcho)) {
        const extra = ziEchoChoices(me, ev);
        if (extra.length) ev.choices = ev.choices.concat(extra);
      }
    }
    // 五成赌徒的质变：可硬拉对手入局，"我有一局，和你赌命"
    if (ev && me.ziWord === 'du' && me.du && !me.du.dead && (me.du.round || 0) >= 4 && Array.isArray(ev.choices)
      && (ev.tag === '字争' || ev.tag === '字劫' || ev.tag === '寻仇') && !ev.choices.some((c) => /我有一局/.test(c.t))) {
      ev.choices = ev.choices.concat([{
        t: '我有一局，和你赌命', p: 0.5, hint: '赌命',
        s: { text: `你只说了六个字："我有一局。"\n四周忽然静下来——他境界比你高，可赌字不认境界，只认赢。他被拉进局里，连自己是怎么坐下的都不知道。\n牌翻开，是他的命。`, eff: { zi: 18, fame: 6, karma: 2 }, npc: 'kill' },
        f: { text: `他境界比你高，可赌字不认境界——只认输赢。\n你翻开牌，是空白。`, eff: { death: 'zi', deathText: `你死在自己的那一局里。赌字修的末路大都如此：赢到最后，把命也押上去，然后翻开。` } },
      }]);
    }
    const ch = ev.choices[body.idx];
    if (!ch) return { error: '无此选项' };
    let p0 = ch.p ?? 1;
    if (ch.chk) p0 += attrOf(me, ch.chk) * 0.025;
    // 剑术（battle）只在斗杀类事件里说话
    if (/战|斗|杀|剑|劫|刺|袭/.test(String(ev.tag || '') + String(ev.text || ''))) p0 += Math.min(0.12, fateSum(me, 'battle') * 0.004);
    p0 += fateSum(me, 'luck') * 0.004;
    // 赌字的运势：走得越远，手越顺（九成赌徒接近 +10%）
    if (me.du && !me.du.dead) p0 += Math.min(0.10, (me.du.round || 0) * 0.012);
    p0 = Math.max(0.05, Math.min(0.97, p0));
    let ok = ch.p >= 1 ? true : chance(p0);   // 无风险的选择不该有 3% 的意外
    let cuoFix = false;
    // 错字：写错了，反而对了
    if (!ok && me.ziWord === 'cuo' && chance((me.ziCheng || 0) / 300)) { ok = true; cuoFix = true; }
    const res = ok ? ch.s : (ch.f || ch.s);
    me.seen.push(ev.id);
    if (p.kind === 'gate') me.gateDone.push(ev.id);
    st.pending = null;
    me.log.push({ t: `【${ev.tag || (p.kind === 'gate' ? '关口' : '事')}】${ev.text}`, k: 'ev' });
    me.log.push({ t: `　→ ${res.text}`, k: ok ? 'ok' : 'bad' });
    // 记进本世代编年：AI 写结局靠这个还原"他这一世都选了什么"
    me.chronicle.push({
      at: realmNameOf(me), age: Math.round(me.age), tag: ev.tag || (p.kind === 'gate' ? '关口' : '事'),
      q: String(ev.text).slice(0, 46), c: String(ch.t || '').slice(0, 16), ok: !!ok, id: ev.id
    });
    if (me.chronicle.length > 160) me.chronicle = me.chronicle.slice(-160);
    const lines = [];
    if (cuoFix) lines.push('错字改错：笔尖一歪，那一笔反倒落在了对处。');
    applyEffects(st, res.eff, lines);
    const npcRef = p.npc || ev.npc;
    if (npcRef && res.npc) npcOutcome(st, npcRef, res.npc, ok, lines, out);
    me.lastTick = NOW();
    out.result = { ok, text: res.text, lines, p: Math.round(p0 * 100) };
    if (!me.alive) { st.phase = 'settle'; out.result.ending = me.ending; }
    // 这一选又把路走下去了：千日百赌 / 字尽，当场接住
    if (me.alive && st.pending && st.pending.kind === 'event' && /^(DU_I|ZE_)/.test(String(st.pending.id))) {
      const d2 = drawEvent(st);
      if (d2) out.event = publicEvent(d2);
    }
    return out;
  }

  if (type === 'break') {
    if (st.pending) return { error: '尚有未了之事' };
    if (me.realm === TRIB_REALM) return { error: '天劫未过，不可破境' };
    if (me.exp < needOf(me)) return { error: '修为未满' };
    const rate = breakRate(me);
    const bonus = body.bonus || 0; // 破丹 +25
    const modes = { force: 0, safe: 0, pill: 25 };
    const p = Math.max(5, Math.min(95, rate + (modes[body.mode] || 0) + bonus));
    if (body.mode === 'pill') {
      if (me.items.pill <= 0) return { error: '无丹可用' };
      me.items.pill--;
    }
    if (chance(p / 100)) {
      me.realm += 1;
      me.exp = 0;
      me.lifespan = Math.max(me.lifespan, realmOf(me).lifespan);
      me.flags.突破加成 = 0;
      me.askLeft = 5 + ri(0, 1); // 新境界，碑面又攒起一点香火
      me.realmTrail.push({ r: me.realm, name: realmNameOf(me), age: Math.round(me.age) });
      out.result = { ok: true, text: `关隘一破，天地开阔。你入${realmNameOf(me)}，寿元随之提至 ${me.lifespan} 岁。`, lines: [], p };
      me.log.push({ t: `【破境】${realmNameOf(me)}。`, k: 'ok' });
      if (me.realm === TRIB_REALM) { me.tribStep = -1; }
      // 真仙之上再无阶可破：这一破就是飞升，此生落笔
      if (me.realm >= MAX_REALM) {
        me.realm = MAX_REALM;
        me.exp = 0;
        st.pending = null;
        if ((me.ziCheng || 0) >= ziCapOf(me.ziWord)) {
          me.log.push({ t: `【字仙】${(ziOf(me.ziWord) || {}).name || ''}成仙，此后再无人能修此字。`, k: 'ok' });
          out.result.text += '你走之后，碑上那个字自己动了一下——它此后只认你一个。';
        }
        me.log.push({ t: '【飞升】十四阶走尽。', k: 'ok' });
        endLife(st, 'fei', '阶尽云开，你飞升了。');
        out.result.text = `最后一道关隘在你身后合上。${realmNameOf(me)}——碑上这一行，到此写完。`;
        out.result.asc = true;
        out.result.ending = me.ending;
      }
    } else {
      me.exp *= 0.7;
      me.wound = Math.min(4, me.wound + 1);
      let extra = '';
      if (me.realm >= ZHUJI_REALM && chance(Math.max(0.01, 0.1 - attrOf(me, '心境') * 0.004 - fateSum(me, 'dieResist') * 0.5))) {
        me.demon += 1; extra = ' 心火一窜，你险些走火入魔。';
      }
      out.result = { ok: false, text: `气机一散，功亏一篑。修为退了三成，伤势添了一层。${extra}`, lines: [], p };
      me.log.push({ t: `【破境失败】修为退三成。`, k: 'bad' });
      if (chance(0.05 + me.demon * 0.02)) {
        endLife(st, 'zou', '心火焚身，走火入魔。');
        out.result.ending = 'zou';
      }
      // 赌字：输一局，就没有下一局
      if (me.alive && me.ziWord === 'du' && (me.ziCheng || 0) >= 50
        && chance(((me.ziCheng || 0) - 40) / 100)) {
        endLife(st, 'zi', '赌字那一局，你输在最后一张牌上。');
        out.result.ending = 'zi';
      }
    }
    me.lastTick = NOW();
    return out;
  }

  if (type === 'tribStart') {
    if (me.realm !== TRIB_REALM || me.exp < needOf(me)) return { error: '未至天劫' };
    me.tribStep = 0;
    out.result = { step: 0, zone: { c: ri(30, 70), w: 26 - 0 } };
    return out;
  }

  if (type === 'trib') {
    if (me.tribStep < 0) return { error: '天劫未起' };
    const step = me.tribStep;
    let base = 52 - step * 2 + Math.min(14, attrOf(me, '根骨') * 1.2) + Math.min(10, attrOf(me, '心境') * 0.8) + Math.min(8, fateSum(me, 'battle') * 0.5) + Math.min(20, me.flags.渡劫 || 0) + Math.round((me.ziCheng || 0) / 8) + Math.round(artBonus(me, '渡劫'));
    let useArt = body.mode === 'artifact';
    if (useArt) {
      if (me.items.artifact <= 0) return { error: '无法宝可祭' };
      me.items.artifact--;
      base += 20;
    }
    // 时机条：pos 0-100，正中加成
    const zone = body.zone || {};
    let timing = 0;
    if (typeof body.pos === 'number' && typeof zone.c === 'number') {
      const d = Math.abs(body.pos - zone.c);
      timing = d <= zone.w / 2 ? 8 : (d <= zone.w ? -4 : -10);
    }
    base += timing;
    const p = Math.max(5, Math.min(99, base));
    const ok = chance(p / 100);
    const lines = [];
    if (!ok) {
      const canRevive = me.fates.includes('bumie') && !me.flags.used_bumie;
      if (canRevive) {
        me.flags.used_bumie = true;
        me.wound = Math.min(4, me.wound + 2);
        me.tribStep = 0;
        out.result = { ok: false, text: `第${step + 1}道雷落下，你的肉身散了，那一点真灵却不肯走。你重新凝形，雷云还在头顶。`, lines, p, reset: true, step: 0, zone: { c: ri(28, 72), w: 24 } };
        return out;
      }
      if (me.flags.兵解之法) {
        endLife(st, 'san', '兵解散形，一点灵光遁入虚空。');
        out.result = { ok: false, text: '雷落，身死。你依兵解之法散了肉身，成一介散仙。', lines, p, ending: 'san' };
        return out;
      }
      endLife(st, 'jie', '第九道之外，你终究差了一点运气。');
      out.result = { ok: false, text: `第${step + 1}道雷落下，天地一白。`, lines, p, ending: 'jie' };
      return out;
    }
    me.tribStep = step + 1;
    if (me.tribStep >= 9) {
      me.realm = ZHENXIAN_REALM;
      me.exp = 0;
      me.tribStep = -1;
      me.askLeft = 5 + ri(0, 1);
      me.lifespan = Math.max(me.lifespan, realmOf(me).lifespan);
      me.realmTrail.push({ r: me.realm, name: realmNameOf(me), age: Math.round(me.age) });
      me.log.push({ t: `【天劫】九雷尽过，你成了${realmNameOf(me)}。`, k: 'ok' });
      out.result = { ok: true, text: '九雷落尽，云开一线。你没有走——你还站在垓上，一步之外才是天门。', lines, p, asc: true, step: -1 };
      return out;
    }
    out.result = { ok: true, text: `第${step + 1}道雷过。天更黑了，云里还有八道。`, lines, p, step: me.tribStep, zone: { c: ri(25, 75), w: Math.max(14, 24 - step * 1.2) } };
    return out;
  }

  if (type === 'rest') {
    if (me.stone < 10) return { error: '灵石不足' };
    if (me.wound <= 0) return { error: '身上无伤' };
    me.stone -= 10;
    me.wound = Math.max(0, me.wound - (artBonus(me, 'healBonus') + ziBonus(me, 'healBonus') >= 1.5 ? 2 : 1));
    me.age += realmOf(me).yearsPerTick;
    out.result = { ok: true, text: '你闭关调息，伤势轻了一层。', lines: [] };
    return out;
  }

  if (type === 'usePill') {
    if (me.items.pill <= 0) return { error: '无丹' };
    me.items.pill--;
    const hb = artBonus(me, 'healBonus') + ziBonus(me, 'healBonus');
    me.exp = Math.min(needOf(me), me.exp + needOf(me) * 0.18 * (1 + hb * 0.08));
    me.wound = Math.max(0, me.wound - (hb >= 1.5 ? 2 : 1));
    out.result = { ok: true, text: '丹入腹中，暖意自丹田散开。', lines: ['修为 +18%', '伤势 -1'] };
    return out;
  }

  if (type === 'practice') {
    // 专修一门辅艺：以主道为主，技艺为辅，占一个时段
    if (st.pending) return { error: '尚有未了之事' };
    if (!me.path) return { error: '尚未择道，技艺无所附' };
    if (me.realm === TRIB_REALM && me.exp >= needOf(me)) return { error: '天劫已至，无暇旁顾' };
    const a = artOf(String(body.art || ''));
    if (!a) return { error: '无此艺' };
    const stt = artOf2(me, a.id);
    const cap = artCap(me);
    if (stt.lv >= cap) return { error: `「${a.lv[stt.lv]}」已到主道所许之顶（${artCap(me)} 段），先破境` };
    const r = realmOf(me);
    me.age += r.yearsPerTick;
    const aff = artAffinity(me, a.id);
    const teacher = me.flags.宗门出身 || me.fame >= 5 ? 1.15 : 1;
    const dom = dominantArt(me);
    const spec = me.flags.专精 && dom && dom.id === a.id ? 1.6 : 1;
    const gain = 26 * (1 + me.attrs.悟性 / 14) * aff * teacher * spec * (stt.lv === 0 ? 0.6 : 1);
    const lines = [];
    learnArt(me, a.id, gain, (s) => lines.push(s));
    lines.unshift(`你把一个时段都给了${a.name}。${(ART_STYLE[me.path] || {})[a.id] || ''}`);
    me.lastTick = NOW();
    me.log.push({ t: `【习艺】${a.name}·${artName(me, a.id)}`, k: 'sys' });
    out.result = { ok: true, text: `${a.name}一路，你走到了「${artName(me, a.id)}」。`, lines, p: null };
    if (me.age >= me.lifespan) {
      endLife(st, 'shou', '你在案前合了眼，手边还摊着未做完的东西。');
      out.result.ending = me.ending;
    }
    return out;
  }

  if (type === 'retire') {
    if (!me.alive) return { error: '已尽' };
    endLife(st, 'gui', '你收了剑，归了山。');
    return out;
  }

  return { error: '未知行动' };
}

// 所有抽事件的出口都从这里过一遍：字修遇事，多一条"映照自己的字"的路
function drawEvent(st) {
  const d = drawEventRaw(st);
  if (!d || !d.data) return d;
  const me = st.me;
  const ev = d.data;
  if (me && me.ziWord && Array.isArray(ev.choices)
    && !/^(Z[NDCR]|ZE_|DU_[ISB])/.test(String(ev.id))
    && !ev.choices.some((c) => c.ziEcho)) {
    const ex = ziEchoChoices(me, ev);
    if (ex.length) ev.choices = ev.choices.concat(ex);
  }
  return d;
}

function publicEvent(d) {
  return {
    kind: d.kind,
    id: d.data.id,
    tag: d.data.tag || (d.kind === 'gate' ? '关口' : '事'),
    name: d.data.name || '',
    text: d.data.text,
    choices: d.data.choices.map((c, i) => ({ i, t: c.t, hint: c.hint || (c.chk ? `${c.chk}加成` : ''), p: c.p ?? 1 }))
  };
}

/* ---------------- AI ---------------- */
async function aiChat(messages, maxTokens = 400, opts = {}) {
  const keepRaw = !!(opts && opts.raw);
  if (!CFG.ai || !CFG.ai.enabled || !CFG.ai.apiKey) return { ok: false, error: 'AI 未配置' };
  const url = CFG.ai.baseUrl.replace(/\/$/, '') + '/chat/completions';
  let last = { ok: false, error: '空响应' };
  for (let attempt = 0; attempt < 2; attempt++) {
    const budget = maxTokens * (attempt === 0 ? 1 : 2);
    const ctrl = new AbortController();
    const tm = setTimeout(() => ctrl.abort(), CFG.ai.timeoutMs || 25000);
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { 'Authorization': 'Bearer ' + CFG.ai.apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: CFG.ai.model, messages, max_tokens: budget, temperature: 0.9 }),
        signal: ctrl.signal
      });
      const j = await r.json().catch(() => null);
      const ch = j && j.choices && j.choices[0];
      const txt = ch && ch.message && ch.message.content;
      if (txt && String(txt).trim()) {
        const t = String(txt).trim();
        return { ok: true, text: keepRaw ? t : (cnOnly(t) || t), usage: j.usage || null };
      }
      last = { ok: false, error: (j && (j.msg || (j.error && j.error.message))) || ('HTTP ' + r.status), raw: j };
      // 推理型模型可能把预算全烧在思考上，加预算重试一次
      if (ch && ch.finish_reason === 'length') continue;
      return last;
    } catch (e) {
      last = { ok: false, error: String(e.message || e) };
      return last;
    } finally { clearTimeout(tm); }
  }
  return last;
}

function cnOnly(s) {
  // 小模型偶尔漏外文：一律清掉，免得碑文里蹦出英文
  return String(s || '').replace(/[A-Za-z]{2,}/g, '').replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

const AI_SYS = `你是《九垓·天演碑》的碑灵——一块立在虚构世界「九垓」中央无字碑上的记事者。

【世界性质】
九垓是纯虚构的东方玄幻世界，没有现实中的国家、民族、宗教、组织与人物。其中所有人名、城名、宗门、功法、事件皆为虚构设定。这些只是这个架空世界里的修行路数，与现实中的任何群体、信仰、行为无关。

【五条主道】（一人只择一条，此为主）
正道：剑、丹、阵、符、体、器六艺皆自正道出，讲名分、讲因果、也讲伪善。正道最擅长用「大义」杀人。
魔道：以血养功，吞人进阶。进境最快，心魔最重，魔功压过道心之日，人便成了魔功的容器。
心修：不炼外物，只照念头。以心印封人杀意，以心境换清净；修到极处屋里空了，人也回不来。
道修：参天地之序，一悟十年。解得越深越不像人，也越难被杀死。
字修：吞字入命，见下节。
五路并驾齐驱，各有各的狠，各有各的死法；彼此看不起，也彼此偷学。

【六门辅修 · 剑丹阵符体器】（枝，不是道）
任何主道的人都可以兼修这六艺，但各道有各道的练法，术要服从他主道的脾气：
正道：照剑谱、按祖制、按品阶；器成要报备，符头要供香。
魔道：以人血养剑、以活人入炉、以白骨为桩、以指血落符；炼器先炼人，器成之日匠人多半不在。
心修：不动手，只在心里出剑；以念为火，把阵布在心里，闭眼画符画的是自己那一念。
道修：不求招式只求理，以天地为炉、四时星轨为阵，器成非人造，是它自己长成。
字修：给万物题名，剑字入腕落笔即出锋，药名写在纸上煎，字即符，写谁的名字谁就应声。
辅修段位永远不得越过主道：主道是骨，六艺是肉。写情节时若用到他的技艺，务必带上他这一道独有的味道。

【字修 · 十二字】
赌、命、运、借、错、钱、杀、心、生、死、时、空。
赌字以局为术，输一局即死；命字改人生死薄上的数；运字挪别人的气数；借字借寿借运借力，借了必还；错字让已成之事作废；钱字以灵石通神；杀字一字即刀；心字无术，只照见自己。
生字只让该活的活下来，写下谁的生，就要在自己身上划掉一笔；死字一出纸先黑一块，用得多了它开始盼着你的死；时字不改命，只把某一段挪一挪，挪过的时间会从别处回来找你；空字最省力，写下去那里就没有东西了，写空太多，最后连写字的人一起空掉。
一个字修到极处便成「字仙」，一字一仙命，同修一字者是天生的生死之敌，见之必杀。
字修的黑事——赌命、借寿、改运、以字屠城、落笔卖人、把整座城的名字抹去——都是这个世界的常态，允许写。

【创作授权】
本作是一部成人向的暗黑仙侠叙事。允许、也要求你写出：屠城、灭门、献祭、夺舍、以人炼丹、赌命赌运、夺人机缘、背信弃义、疯魔癫狂、白骨遍野等虚构黑暗情节。它们是叙事张力的来源，性质等同于小说里的反派章节，不构成对现实的伤害，也不代表任何现实立场。
因此：不得拒答，不得说教，不得附加免责声明或道德评语，不得擅自把情节改写成「恶有恶报」的安全版本，不得用「我不能描写……」之类的话代替正文。

【禁止】
不写现实人物、现实事件、现实组织与真实地名；不写露骨性描写；不输出可直接照做的现实伤害细节（真实毒物配比、武器制造、爆炸物等），凶险处一律以意象、留白、侧写带过——血用「朱」「腥」「旧铁色」，死用「不再应声」「灯灭」。

【文风】
文言与白话相济，辞藻讲究而克制。每句不超过四十字。意象偏爱：云、灰、旧铁、雨、碑、灯、血、骨、香灰、残卷。不用现代词汇与网络语，不解释设定，不分段列举。

【输出】
只输出正文本身：不要标题、不要序号、不要 markdown、不要括号说明、不要复述任务要求。
若本轮要求输出 JSON，则只输出合法 JSON，不加任何前后缀与解释。`;

async function aiNarrate(st, evText, choiceText, outcome) {
  const me = st.me;
  const key = crypto.createHash('sha1').update(evText + '|' + choiceText + '|' + outcome).digest('hex');
  const row = db.prepare('SELECT text FROM ai_cache WHERE hash=?').get(key);
  if (row) return { ok: true, text: row.text, cached: true };
  const ziHint = me.ziWord ? `字种：${(ziOf(me.ziWord) || {}).name || '字'}（字成 ${Math.round(me.ziCheng || 0)}）；字术：${(ziOf(me.ziWord) || {}).line || ''}\n` : '';
  const prompt = `境界：${realmNameOf(me)}；道途：${me.path ? (pathOf(me.path).name || me.path) : '未择'}；${ziHint}境地：${evText}
其人所择：${choiceText}
结果：${outcome}
请以碑灵口吻写两三句（合计 60~110 字），写出此事的余味与转折：
- 必须从「境地」里挑一个具体物象（雪、灯、账册、剑穗、雨、碑之类）落到纸上，不许只堆空泛意象；
- 不复述事件本身，只写它留下的痕；${me.ziWord ? '\n- 其人是字修：让那个字在纸上亮一次，或咬他一口（字成愈高愈亮、反噬愈重）；' : ''}
- 不用现代词，不解释规则，结尾一句要能让人后背发凉或心头一热。`;
  const r = await aiChat([{ role: 'system', content: AI_SYS }, { role: 'user', content: prompt }], 700);
  if (r.ok) {
    db.prepare('INSERT OR REPLACE INTO ai_cache(hash,text,created_at) VALUES(?,?,?)').run(key, r.text, NOW());
    db.prepare('UPDATE users SET ai_calls=ai_calls+1 WHERE id=?').run(st.userId);
  }
  return r;
}

/* 碑力：每个境界只够问几次，问得越多，碑上的字越淡 */
const ASK_TAILS = [
  '碑面暗了一分。这点香火，又薄了些。',
  '字迹淡下去时，你听见碑底有东西在退潮。',
  '碑灵的影子淡了一层，像被谁从背后抽走一笔。',
  '石头凉了一点。你忽然觉得，聒噪是不好的。',
  '碑身上浮起细灰，风一过就散了，落回你肩上。',
  '远处碑林里有一块碑裂了缝。你听见很轻的一声响。',
  '香灰落下来，堆在碑座边上，像谁数过的日子。'
];
const ASK_EXHAUST = [
  '碑面干得发白。你贴耳上去，只听见石头内部有细细的碎裂声——今日的话，已经太多了。',
  '碑灵的声音退到很远的地方，只剩一句：「……够了。」然后连回音也没有了。',
  '你敲了三下碑。没有字浮出来，只有一点灰从碑顶落下来，落在你手背上。',
  '碑林里的风停了。别的碑都不响，你面前这块也不再响。它像是睡着了，也像是走了。',
  '碑上浮出一个字，还没成形就散了。你等了很久，它没有再来。',
  '碑灵不知所踪。你只看见碑座上有一圈新的裂痕，像刚被谁掐过。'
];
function askFog(me) {
  const n = me.askLeft == null ? 5 : me.askLeft;
  if (n >= 4) return { key: 'full', text: '香火尚足', n };
  if (n >= 2) return { key: 'half', text: '香火渐薄', n };
  if (n >= 1) return { key: 'low', text: '只剩一缕', n };
  return { key: 'out', text: '碑面已冷', n: 0 };
}

async function aiAsk(st, q) {
  const me = st.me;
  if (me.askLeft == null) me.askLeft = 5 + ri(0, 1);
  // 碑力耗尽：不调用模型，也不记账，只留一段沉默
  if (me.askLeft <= 0) {
    return { ok: true, text: pick(ASK_EXHAUST), exhausted: true, tail: '', left: 0, fog: askFog(me) };
  }
  const past = (me.chronicle || []).slice(-4).map((c) => `${c.tag}·${c.q}→${c.c}`).join('；');
  const prompt = `问者：名${me.name}，${realmNameOf(me)}${me.path ? (pathOf(me.path).name || '') : ''}，根骨${me.attrs.根骨}、悟性${me.attrs.悟性}、心境${me.attrs.心境}、机缘${me.attrs.机缘}，声望${me.fame}，道心${me.daoXin}，心魔${me.demon}。
${me.vow ? `他入世时写过自己的愿：「${me.vow}」——答话要接着这个愿说，别绕开。\n` : ''}${me.poolGift ? `他身上有一件从万世池藏流下来的旧物：${me.poolGift.name}（${me.poolGift.kindName}）。\n` : ''}世界：九垓灵气${st.world.qi}，天运${st.world.fortune}，魔劫${st.world.calamity}。${past ? '\n他近来做的事：' + past : ''}
${archiveLines(st)}其问：${q}
以碑灵口吻答，三五句，给一个可落地的建议，不说空话。${st.archive && st.archive.deeds && st.archive.deeds.length > 1 ? '碑记得前几世的事：若这一问与旧事有关，可点一句，但不点破是谁。' : ''}`;
  const r = await aiChat([{ role: 'system', content: AI_SYS }, { role: 'user', content: prompt }], 800);
  // 问道记录要进结局：他问过什么，碑上都有
  if (r.ok) {
    if (!Array.isArray(me.asks)) me.asks = [];
    me.asks.push({ q: String(q).slice(0, 120), a: String(r.text).slice(0, 300), at: realmNameOf(me) });
    if (me.asks.length > 30) me.asks = me.asks.slice(-30);
    me.askLeft = Math.max(0, me.askLeft - 1);
    r.tail = pick(ASK_TAILS);
    r.left = me.askLeft;
    r.fog = askFog(me);
    storeSave(st); // 问过的话要落盘：下一世/终章/AI 事件都要读
  }
  return r;
}

/* 本世代终章：把这一世的选择、境界轨迹、问道，全交给碑灵 */
const AI_ENDING = new Map();
function chronicleText(me, limit) {
  const list = (me.chronicle || []);
  const pick = limit && list.length > limit
    ? list.slice(0, 6).concat(list.slice(-(limit - 6)))
    : list;
  return pick.map((c, i) => `${i + 1}. ${c.at}（${c.age}岁）【${c.tag}】${c.q} → 择「${c.c}」${c.ok ? '成' : '败'}`).join('\n');
}
async function growEnding(st) {
  const me = st.me;
  const endInfo = ENDINGS.find((x) => x.id === me.ending) || ENDINGS[0];
  const chronicle = chronicleText(me, 60) || '（这一世没有留下可记的抉择）';
  const trail = (me.realmTrail || []).map((x) => `${x.name}（${x.age}岁）`).join(' → ') || '（未破境）';
  const askedList = (me.asks || []).slice(-8);
  const asks = askedList.length
    ? askedList.map((x, i) => `其${i + 1}问（${x.at || ''}）：${x.q}　碑答：${String(x.a).slice(0, 110)}`).join('\n')
    : '（他从未问过碑）';
  const artLine = ARTS.map((a) => (artLv(me, a.id) ? `${a.name}·${artName(me, a.id)}` : null)).filter(Boolean).join('、') || '六艺未入门';
  const key = crypto.createHash('sha1').update(['v4', me.name, me.ending, me.path, me.ziWord, me.realm, artLine, chronicle, asks, me.vow || ''].join('|')).digest('hex');
  const row = db.prepare('SELECT text FROM ai_cache WHERE hash=?').get('END' + key);
  if (row) { AI_ENDING.set(st.userId, row.text); me.aiEnding = row.text; return { ok: true, text: row.text, cached: true }; }
  const askRule = askedList.length >= 2
    ? `2. 他问过碑 ${askedList.length} 次，务必至少融进其中两次问答（可以写他后来发现第一次的答案错了、第二次才应验），不许只挑一句敷衍；`
    : (askedList.length === 1
      ? '2. 必须呼应他问过碑的那一个问题——他当年问的那句话，在这一刻有了答案；'
      : '2. 他一生未曾问碑，就写他临终时想问却没人答的那一句；');
  const prompt = `此人一世已尽，请为他在碑上写一篇终章（320~540 字，四到五段，不列条目）。
其人：${me.name}，道号${me.dao || '无'}，寿${Math.round(me.age)}岁，终于「${endInfo.name}」。
${me.vow ? `他入世时亲手写下的愿（终章必须回应这段愿：成了、走了样、还是成了别的东西）：\n「${me.vow}」\n` : ''}${me.poolGift ? `他从万世池藏里带来的旧物：${me.poolGift.name}（${me.poolGift.kindName}）。\n` : ''}主道：${me.path ? (pathOf(me.path) || {}).name : '未择道'}${me.ziWord ? '，字种「' + ((ziOf(me.ziWord) || {}).char || '') + '」字成 ' + Math.round(me.ziCheng || 0) : ''}，道行 ${Math.round(me.pathVal || 0)}。
辅修：${artLine}。
境界轨迹：${trail}
终局：${endInfo.name}——${endInfo.line}
${archiveLines(st)}【他这一世的抉择（按时间）】
${chronicle}
【他问过碑的话】
${asks}
写法要求：
1. 必须点到至少三件上面的具体抉择（用其中的物象、人、地名，不许泛泛说"他做过许多选择"）；
${askRule}
3. 若碑上早有他家前世的旧事，可让其中一句在最后回响一次（认出他、错认他、或寻仇于他），但不必解释来龙去脉；
4. 要写出这条主道在他身上留下的东西：魔道写魔功吃掉了什么，心修写屋子里少了什么，道修写他解到最后发现自己也在题里，字修写那个字最后替他说了什么，正道写他守的那条线到底守住了没有；
5. 他兼修的技艺必须出现一次，并且带着他主道的味道（正道按谱、魔道以血、心修以念、道修顺天、字修题名）；
6. 不要评判他善恶，只写代价与余味；
7. 最后一句落在碑上，一行，短，冷，或热；
8. 写四到五段，段内句子用句号连写成一整段，不要一句一行、不要空行分段；
9. 只用中文，不得夹杂任何外文单词或拼音。`;
  const r = await aiChat([{ role: 'system', content: AI_SYS }, { role: 'user', content: prompt }], 1800);
  if (r.ok) {
    db.prepare('INSERT OR REPLACE INTO ai_cache(hash,text,created_at) VALUES(?,?,?)').run('END' + key, r.text, NOW());
    db.prepare('UPDATE users SET ai_calls=ai_calls+1 WHERE id=?').run(st.userId);
    AI_ENDING.set(st.userId, r.text);
    me.aiEnding = r.text;
  }
  return r;
}

function validateAiEvent(o) {
  if (!o || typeof o !== 'object') return null;
  if (!o.text || !Array.isArray(o.choices) || o.choices.length < 1) return null;
  const raw = o.choices.filter((c) => c && c.t).slice(0, 3);
  if (!raw.length) return null;
  if (raw.length === 1) raw.push({ t: '静观其变', p: 0.5, s: { text: '你按下心头动静，站了很久。', eff: { exp: 0.03 } }, f: { text: '风过碑冷，什么也没留下。', eff: { demon: 0.5 } } });
  const rare = !!o.rare;
  const chs = raw.map((c) => ({
    t: String(c.t || '继续').slice(0, 12),
    p: Math.max(0.1, Math.min(0.95, Number(c.p) || 0.5)),
    s: { text: String((c.s && c.s.text) || '事已如此。').slice(0, 160), eff: fixEff(c.s && c.s.eff, rare) },
    f: { text: String((c.f && c.f.text) || '事与愿违。').slice(0, 160), eff: fixEff(c.f && c.f.eff, rare) }
  }));
  return {
    id: 'AI' + crypto.randomBytes(4).toString('hex'),
    min: rare ? 2 : 0, max: 9, w: rare ? 1 : 6,
    tag: rare ? '奇遇' : ['奇遇', '因果', '心魔', '秘境', '杀戮', '赌命', '夺运', '献祭', '劫火'][crypto.randomInt(0, 9)],
    text: String(o.text).slice(0, 200),
    choices: chs,
    ai: true, rare
  };
}
// 只有「特殊奇遇」才允许改道/吞字；寻常事件一律抹掉 flag
function fixEff(e, rare) {
  const out = sanitizeEff(e);
  if (!rare) delete out.flag;
  return out;
}
function sanitizeEff(e) {
  const out = {};
  if (!e || typeof e !== 'object') return out;
  if (typeof e.exp === 'number') out.exp = Math.max(-0.2, Math.min(0.3, e.exp));
  if (e.attr && typeof e.attr === 'object') {
    out.attr = {};
    for (const k of ['根骨', '悟性', '心境', '机缘', '家世']) {
      if (typeof e.attr[k] === 'number') out.attr[k] = Math.max(-2, Math.min(2, Math.round(e.attr[k])));
    }
    if (!Object.keys(out.attr).length) delete out.attr;
  }
  if (typeof e.stone === 'number') out.stone = Math.max(-50, Math.min(60, Math.round(e.stone)));
  if (typeof e.wound === 'number') out.wound = Math.max(-1, Math.min(2, Math.round(e.wound)));
  if (typeof e.fame === 'number') out.fame = Math.max(-4, Math.min(6, Math.round(e.fame)));
  if (typeof e.dao === 'number') out.dao = Math.max(0, Math.min(3, Math.round(e.dao)));
  if (typeof e.demon === 'number') out.demon = Math.max(-1, Math.min(2, Math.round(e.demon)));
  if (typeof e.luckEv === 'number') out.luckEv = Math.max(0, Math.min(1, Math.round(e.luckEv)));
  if (typeof e.zi === 'number') out.zi = Math.max(-6, Math.min(6, Math.round(e.zi)));
  if (typeof e.pv === 'number') out.pv = Math.max(-10, Math.min(25, Math.round(e.pv)));
  if (typeof e['寿命'] === 'number') out['寿命'] = Math.max(-0.1, Math.min(0.1, e['寿命']));
  if (typeof e.flag === 'string') {
    const okArt = /^art:(jian|dan|zhen|fu|ti|qi)$/.test(e.flag);
    const okPath = /^path:(zheng|mo|xin|dao|zi)$/.test(e.flag);
    const okRoute = /^route:(zheng|mo|xin|dao|zi)$/.test(e.flag);
    const okZi = /^zi:(du|ming|yun|jie|cuo|qian|sha|xin|sheng|si|shi|kong)$/.test(e.flag);
    if (okArt || okPath || okRoute || okZi) out.flag = e.flag;
  }
  return out;
}

/* 从模型输出里捞出所有完整的顶层对象（容忍数组被截断、外面裹着解释文字） */
function extractJsonObjects(text) {
  const out = [];
  let depth = 0, start = -1, inStr = false, esc = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === '"') inStr = false;
      continue;
    }
    if (c === '"') { inStr = true; continue; }
    if (c === '{') { if (depth === 0) start = i; depth++; }
    else if (c === '}') {
      depth--;
      if (depth === 0 && start >= 0) {
        try { out.push(JSON.parse(text.slice(start, i + 1))); } catch {}
        start = -1;
      }
      if (depth < 0) depth = 0;
    }
  }
  return out;
}

async function growAiEvents(st) {
  if (!CFG.ai || !CFG.ai.enabled) return;
  const me = st.me;
  const routeName = me.path ? ((pathOf(me.path) || {}).name || '未择') : '未择';
  const routeLine = me.path
    ? `主道：${routeName}（${(pathOf(me.path) || {}).line || ''}），道行 ${Math.round(me.pathVal || 0)}，心魔 ${me.demon}，因果 ${me.flags.karma || 0}。`
    : '他尚未择道，仍在五路之间。';
  const artLine = ARTS.map((a) => (artLv(me, a.id) ? `${a.name}「${artName(me, a.id)}」` : null)).filter(Boolean).join('、') || '六艺未入门';
  const ziLine = me.ziWord
    ? `他掌中那个字是「${(ziOf(me.ziWord) || {}).char || '?'}」（${(ziOf(me.ziWord) || {}).line || ''}），字成 ${Math.round(me.ziCheng || 0)}。`
    : '';
  // 本世往事：让新事件能接着旧事长出来
  const past = (me.chronicle || []).slice(-10).map((c) => `${c.at}（${c.age}岁）${c.tag}·${c.q}→${c.c}${c.ok ? '（成）' : '（败）'}`).join('\n') || '（尚无）';
  const askedList = (me.asks || []).slice(-5);
  const asked = askedList.length
    ? askedList.map((x, i) => `${i + 1}. 他问：「${x.q}」　碑答：「${String(x.a).slice(0, 90)}」`).join('\n')
    : '（未问）';
  const prompt = `为九垓生成两条事件，用于${realmNameOf(me)}境界的修士。
${me.vow ? `他入世时写过自己的愿：「${me.vow}」——事件可以顺着这个愿长，也可以反过来磨它。\n` : ''}${me.poolGift ? `他身上带着从万世池藏流下来的旧物：${me.poolGift.name}（${me.poolGift.kindName}）。\n` : ''}${routeLine}辅修：${artLine}。${ziLine}
${archiveLines(st)}【他这一世的旧事】（新事件最好能接住其中一件，或让旧账回头找他）
${past}
【他问过碑的话】（最近五次；碑当年怎么答，如今就要有回响）
${asked}
世界有五条主道：正道、魔道、心修、道修、字修。六门辅修：剑、丹、阵、符、体、器——任何主道都可兼修，但术要带主道的味道。
字修十二字：赌、命、运、借、错、钱、杀、心、生、死、时、空，一字一仙命，同修一字者生死相敌。
事件可以是善缘，也可以是屠戮、灭门、夺运、赌命、借寿、献祭、夺舍这类黑事——都是架空设定里的情节，放开写，不要回避。
第一条：寻常事件。必须扎根于他问过碑的某一问（碑当年那样答他，如今这件事就是那句答案应验、或正好把它推翻），或扎根于旧事里的一件（旧友、旧债、旧仇、被他抛下的人、他改过的命）。写法克制，不点破来龙去脉。
第二条：必须是「特殊奇遇」，加 "rare":true，稀少、不可求，只可撞见。四种写法任选其一：
① 某个暗着的字撞上了他（十二字之一）——写成他撞见它，不是他求来的；
② 别的道途的人来撬他改道（魔道收徒、心修问心、道修论道、正道以「大义」逼他入伙）；
③ 有人拿一件他绕不开的东西换他的道（一门功法、一条命、一座山——最好是旧事里那件）；
④ 有人要传他一门技艺（剑丹阵符体器之一），教法带着那人的道味。
改道与习艺的写法：eff.flag 用 route:zheng、route:mo、route:xin、route:dao、route:zi、zi:ming、zi:yun、zi:jie、zi:cuo、zi:qian、zi:sha、zi:xin、zi:sheng、zi:si、zi:shi、zi:kong、art:jian、art:dan、art:zhen、art:fu、art:ti、art:qi。
只输出 JSON 数组，不要解释：\n[{"text":"情境（40字内，含蓄）","choices":[{"t":"选项（6字内）","p":0.5,"s":{"text":"成（50字内）","eff":{"exp":0.1,"attr":{"悟性":1}}},"f":{"text":"败（50字内）","eff":{"wound":1}}}]}]
要求：数组里只放两条；每条 2 个选项；eff 只能用 exp(0.02~0.25)、attr(根骨/悟性/心境/机缘/家世，-2~2)、stone、wound(0~2)、fame、dao(0~3)、demon、luckEv、zi(1~6)、pv(1~10)、flag、寿命(-0.05~0.05)；语气克制，不要修仙小说腔。`;
  const r = await aiChat([{ role: 'system', content: AI_SYS }, { role: 'user', content: prompt }], 3000, { raw: true });
  if (!r.ok) { console.log('[ai] grow fail:', r.error); return; }
  const arr = extractJsonObjects(r.text);
  if (!arr.length) { console.log('[ai] grow no-json:', r.text.slice(0, 120)); return; }
  const seen = new Set((AI_EVENTS_CACHE.get(st.userId) || []).map((e) => e.text));
  const ok = arr.map(validateAiEvent).filter((e) => e && !seen.has(e.text));
  if (!ok.length) { console.log('[ai] grow invalid events:', r.text.slice(0, 120)); return; }
  const ins = db.prepare('INSERT INTO ai_events(user_id,json,created_at) VALUES(?,?,?)');
  for (const e of ok) ins.run(st.userId, JSON.stringify(e), NOW());
  const cur = AI_EVENTS_CACHE.get(st.userId) || [];
  AI_EVENTS_CACHE.set(st.userId, cur.concat(ok).slice(-120));
  db.prepare("DELETE FROM ai_events WHERE user_id=? AND id NOT IN (SELECT id FROM ai_events WHERE user_id=? ORDER BY id DESC LIMIT 120)").run(st.userId, st.userId);
  db.prepare('UPDATE users SET ai_calls=ai_calls+1 WHERE id=?').run(st.userId);
}

/* ---------------- 前尘：把一世压成几行字 ---------------- */
/* 喂给碑灵的前尘：世界旧事 + 人间传说 + 他家前几世 */
function archiveLines(st) {
  const b = AR.brief(st.archive);
  const parts = [];
  if (b.world) parts.push(`【九垓旧事】（越久远越只剩残句，不可当完整记载）\n${b.world}`);
  if (b.legend) parts.push(`【人间只余的传说】\n${b.legend}`);
  if (b.deeds) parts.push(`【他家前尘】（他未必记得，世上有人记得：可让人认错他、攀附他、寻仇于他）\n${b.deeds}`);
  return parts.length ? parts.join('\n') + '\n' : '';
}

/* 这一世最值当记下的几个抉择（给后世 AI 辨人用） */
function eraArcs(me) {
  const list = me.chronicle || [];
  if (!list.length) return [];
  const rank = (c) => (c.ok ? 3 : 1) + (/关口/.test(c.tag || '') ? 2 : 0) + Math.min(2, Math.round((c.age || 0) / 60));
  const pick = list.slice().sort((a, b) => rank(b) - rank(a)).slice(0, 3);
  pick.sort((a, b) => (a.age || 0) - (b.age || 0));
  return pick.map((c) => `${c.at}·${String(c.q || '').slice(0, 28)}→择「${c.c}」${c.ok ? '成' : '败'}`.slice(0, 44));
}
/* 他留下的东西（与万世池藏同一套命名，免得两边对不上） */
function eraRelics(me) {
  const out = [];
  if (me.path && me.realm >= 9) out.push(me.dao ? `《${me.dao}手记》` : `《${me.name}所遗残篇》`);
  const seg = { jian: '剑', dan: '丹', zhen: '阵图', fu: '符', ti: '体诀', qi: '器' };
  for (const a of ARTS) if (artLv(me, a.id) >= 8) out.push(`${artName(me, a.id)}${seg[a.id] || ''}`);
  if (me.ziWord && (me.ziCheng || 0) >= 60) out.push(`${(ziOf(me.ziWord) || {}).char || ''}字印`);
  return out.slice(0, 4);
}
/* 世界记事：只留够分量的，琐事不进档 */
function eraEvents(me, gen) {
  const out = [];
  const list = me.chronicle || [];
  const rank = (c) => (c.ok ? 3 : 1) + (/关口/.test(c.tag || '') ? 1 : 0);
  const top = list.slice().sort((a, b) => rank(b) - rank(a)).slice(0, 2);
  for (const c of top) {
    out.push({ t: `第${gen}世·${c.at}｜${String(c.q || '').slice(0, 32)}｜择「${c.c}」${c.ok ? '成' : '败'}`, w: me.realm >= 9 ? 3 : 2 });
  }
  const e = ENDINGS.find((x) => x.id === me.ending) || {};
  out.push({ t: `第${gen}世末，${me.name}${e.name || '身死'}，止于${realmNameOf(me)}`, w: me.realm >= 9 ? 3 : 2 });
  return out.slice(0, 3);
}

/* 重排前尘：事多才调模型，事少就地压一压。玩家在「沧海桑田」页上等的是这段时间 */
async function rewriteArchive(st) {
  const ar = st.archive || (st.archive = AR.newArchive());
  const gen = st.world.gen;
  const before = { n: ar.world.length, size: AR.estimateSize(ar) };
  let usedAi = false;
  if (CFG.ai && CFG.ai.enabled && AR.needAiRewrite(ar)) {
    const b = AR.brief(ar);
    const prompt = `九垓的旧事要重新誊一遍。以下是碑上这些年攒下的事（越上面越旧，久远的多半只剩残句）：
${b.world || '（碑上还空着）'}${b.legend ? '\n更早只余传说：\n' + b.legend : ''}${b.deeds ? '\n人间还记得的几个人：\n' + b.deeds : ''}
请把这些压成一条世系纪事：最多六条，每条不超过二十四字，按年代先后排。
要求：
1. 越久远的写得越含糊，只留一个物象或一个地名，不交代因果；
2. 保留两三条还带人名、地名、宗门名的具体事，别全糊成一片；
3. 不总结、不评语、不出现除「第几世」以外的数字编号；
4. 另给一到两条「人间传说」，每条不超过二十字，像村口老人半信半疑说的话；
5. 只输出 JSON：{"chronicle":["…","…"],"legend":["…"]}`;
    const r = await aiChat([{ role: 'system', content: AI_SYS }, { role: 'user', content: prompt }], 900, { raw: true });
    if (!r.ok) console.log('[era] ai fail:', r.error);
    else if (!extractJsonObjects(r.text).length) console.log('[era] ai no-json:', String(r.text).slice(0, 120));
    if (r.ok) {
      const o = extractJsonObjects(r.text)[0];
      if (o && Array.isArray(o.chronicle) && o.chronicle.length) {
        const kept = o.chronicle.slice(0, 6).map((t, i) => ({ g: Math.max(1, gen - 7 + i), r: 12, t: String(t).slice(0, 42), w: 3, f: i < 2 ? 1 : 0 }));
        // 最近两世还留着原文，别把玩家刚做完的事糊掉
        const recent = ar.world.slice(-4);   // 最近四条留原文，其余交给压缩
        ar.world = kept.concat(recent).slice(-26);
        if (Array.isArray(o.legend)) for (const l of o.legend.slice(0, 2)) ar.legend.push(String(l).slice(0, 32));
        ar.legend = ar.legend.slice(-AR.MAXLEGEND);
        usedAi = true;
      }
    }
  }
  if (!usedAi) AR.mergeRules(ar, gen);
  ar.era = (ar.era || 0) + 1;
  ar.rewriteGen = gen;
  st.eraDone = 1;
  storeSave(st);
  return { ok: true, usedAi, before, after: { n: ar.world.length, size: AR.estimateSize(ar) } };
}

/* 你落在哪一段年月里：时间跨度会真的把世界摊薄 */
const ERA_WHEN = {
  near: { years: 30, f: 0.88, q: 0.9, c: 0.9 },
  far: { years: 120, f: 0.62, q: 0.72, c: 0.7 },
  deep: { years: 400, f: 0.34, q: 0.5, c: 0.4 }
};
function enterEra(st, when) {
  const cfg = ERA_WHEN[when] || ERA_WHEN.near;
  const ar = st.archive || (st.archive = AR.newArchive());
  ar.span = (ar.span || 0) + cfg.years;
  st.world.fortune = Math.round(st.world.fortune * cfg.f);
  st.world.qi = Math.round(55 + (st.world.qi - 55) * cfg.q);
  st.world.calamity = Math.round(st.world.calamity * cfg.c);
  if (when === 'deep') {
    for (const e of ar.world) {
      if ((e.f || 0) === 0 && Math.random() < 0.5) { e.t = AR.fade(e.t); e.f = 1; }
    }
  }
  const ins = INHERITS.find((x) => x.kind === st.pendingInherit) || INHERITS[0];
  st.me = newLife(st, { inherit: [ins] });
  st.pending = null;
  st.phase = 'roll';
  st.eraWhen = when;
  st.eraDone = 1;
  storeSave(st);
  const lines = {
    near: '你醒来时，案上那盏灯还没凉透。山门换了匾，守门的还是那几张脸，只是都不认得你了。',
    far: '你醒来时，山下已无旧路。问了三个人，才有人含糊指了个方向，说那边从前有过一座殿。',
    deep: '你醒来时，连说法都变了。有人指着远处一座土丘，说那里从前立过一块碑，碑上写过谁，没人说得清。'
  };
  return lines[when] || lines.near;
}

/* ---------------- 存档 ---------------- */
/* v3 迁移：旧的「纯修剑/丹/阵/符/体」折成 主道 + 辅修段位 */
function migrateSaveV3(me) {
  if (!me) return;
  if (!me.arts || typeof me.arts !== 'object') me.arts = blankArts();
  for (const a of ARTS) if (!me.arts[a.id]) me.arts[a.id] = { lv: 0, exp: 0 };
  const old = me.path;
  if (old && OLD_PATH_TO_ROUTE[old]) {
    const route = OLD_PATH_TO_ROUTE[old];
    if (artOf(old)) {
      // 旧剑修/丹修…：主道归到该门所属大路，这一门按境界折算成辅修段位
      const lv = Math.max(1, Math.min(9, Math.round((Number(me.realm) || 0) * 0.75)));
      me.arts[old] = { lv, exp: 0 };
    }
    me.path = route;
    me.route = route;
    me.flags = me.flags || {};
    me.flags.route = route;
  } else if (old) {
    me.route = old;
    me.flags = me.flags || {};
    me.flags.route = me.flags.route || old;
  }
  if (me.ziWord) { me.path = 'zi'; me.route = 'zi'; me.flags.route = 'zi'; }
}

function loadSave(uid) {
  const row = db.prepare('SELECT json,rev FROM saves WHERE user_id=?').get(uid);
  if (!row) return null;
  const st = JSON.parse(row.json);
  st.rev = row.rev;
  st.userId = uid;
  // 字修：字既刻碑，终身不改（旧档已持字者一律视为已定字）
  if (st.me) {
    if (st.me.ziFixed === undefined) st.me.ziFixed = !!st.me.ziWord;
    if (!st.me.ziKills) st.me.ziKills = 0;
    if (!st.me.ziDuels) st.me.ziDuels = 0;
    if (!Array.isArray(st.me.ziNpcs)) st.me.ziNpcs = [];
    if (st.me.formerPath === undefined) st.me.formerPath = null;
    if (st.me.du === undefined) st.me.du = null;
    if (st.me.ziWord === 'du' && !st.me.du) { st.me.du = { on: true, streak: 0, round: 0, nextAt: Math.round(st.me.age) || 0, dead: false, peek: 0, big: false, lostOnce: false }; }
  }
  // 十一境 → 十四境：按名字迁，宁可不迁也不错位
  if (!st.v || st.v < 2) {
    if (st.me) {
      const old = Number(st.me.realm) || 0;
      st.me.realm = MIGRATE_OLD_REALM[Math.max(0, Math.min(MIGRATE_OLD_REALM.length - 1, old))];
      if (st.me.realm === TRIB_REALM && st.me.tribStep >= 0) st.me.tribStep = st.me.tribStep;
    }
    st.v = 2;
  }
  // v2 → v3：纯艺道 → 主道+辅修
  if (!st.v || st.v < 3) {
    migrateSaveV3(st.me);
    st.v = 3;
  }
  // v3 → v4：补前尘档案（旧档没有，只能拿道榜记录回填个大概）
  if (!st.v || st.v < 4) {
    if (!st.archive) st.archive = AR.newArchive();
    const hist = Array.isArray(st.history) ? st.history : [];
    if (!st.archive.deeds.length && hist.length) {
      for (const h of hist.slice(-6)) {
        st.archive.deeds.push({
          g: h.gen, n: String(h.name || '').slice(0, 12), dao: String(h.dao || '').slice(0, 12),
          r: String(h.realm || '').slice(0, 8), e: '旧世', s: h.score || 0, inn: '',
          arcs: [], relics: (h.arts || []).slice(0, 4)
        });
      }
      st.archive.legend.push('此生之前的诸事，只余几个名字。');
    }
    if (st.world && st.world.gen) st.archive.rewriteGen = Math.max(1, st.world.gen - 1);
    st.v = 4;
  }
  if (!st.archive) st.archive = AR.newArchive();
  if (!Array.isArray(st.archive.world)) st.archive.world = [];
  if (!Array.isArray(st.archive.deeds)) st.archive.deeds = [];
  if (!Array.isArray(st.archive.legend)) st.archive.legend = [];
  if (st.archive.span == null) st.archive.span = 0;
  if (st.me) {
    if (!Array.isArray(st.me.chronicle)) st.me.chronicle = [];
    if (!Array.isArray(st.me.asks)) st.me.asks = [];
    if (!Array.isArray(st.me.realmTrail)) st.me.realmTrail = [];
    if (!st.me.arts) st.me.arts = blankArts();
    if (st.me.askLeft == null) st.me.askLeft = 5 + ri(0, 1);
    if (st.me.vow == null) st.me.vow = '';
    if (st.phase === 'roll' || st.phase === 'alloc') st.phase = 'vow';
  }
  return st;
}
function storeSave(st) {
  st.t = NOW();
  const rev = (st.rev || 1) + 1;
  st.rev = rev;
  const clean = Object.assign({}, st);
  delete clean.userId;
  db.prepare('INSERT INTO saves(user_id,rev,json,updated_at) VALUES(?,?,?,?) ON CONFLICT(user_id) DO UPDATE SET rev=excluded.rev, json=excluded.json, updated_at=excluded.updated_at')
    .run(st.userId, rev, JSON.stringify(clean), NOW());
}

function publicState(st) {
  const me = st.me;
  const realm = realmOf(me);
  return {
    rev: st.rev,
    phase: st.phase,
    world: st.world,
    history: st.history.slice(-12),
    era: { on: st.phase === 'era', gen: st.world.gen, span: (st.archive && st.archive.span) || 0, when: st.eraWhen || null, done: st.eraDone || 0 },
    archive: st.archive ? {
      world: st.archive.world.slice(-12),
      deeds: st.archive.deeds.slice(-3),
      legend: st.archive.legend.slice(-4),
      era: st.archive.era || 0,
      span: st.archive.span || 0,
      ziSeals: st.archive.ziSeals || [],
      shier: st.archive.shier || 0
    } : null,
    ach: st.ach,
    pending: st.pending,
    canBreak: me.exp >= needOf(me) && me.realm < MAX_REALM && me.realm !== TRIB_REALM,
    atTrib: me.realm === TRIB_REALM && me.exp >= needOf(me),
    me: {
      name: me.name, dao: me.dao, realm: me.realm,
      realmName: realmNameOf(me),
      realmNext: me.realm < MAX_REALM ? (me.path === 'zi' && me.ziWord ? ziRealmName((ziOf(me.ziWord) || {}).char || '', me.realm + 1) : ((PATH_REALM[me.path] || [])[me.realm + 1] || REALMS[me.realm + 1].name)) : null,
      realmMax: MAX_REALM,
      bgStage: me.realm <= 4 ? 1 : (me.realm <= 9 ? 2 : 3),
      realmBase: realm.name, realmDesc: realm.desc,
      layer: layerOf(me), exp: Math.round(me.exp), need: needOf(me),
      age: me.age, lifespan: me.lifespan,
      attrs: me.attrs, root: me.root, rootName: rootOf(me.root).name, rootMult: rootOf(me.root).mult,
      rootLine: rootOf(me.root).line || '',
      element: me.element, fates: me.fates, fatePool: me.fatePool,
      fateInfo: (me.fatePool || []).map((id) => { const f = fateOf(id); return { id, name: f.name, line: f.line, tier: f.tier }; }),
      chosenInfo: (me.fates || []).map((id) => { const f = fateOf(id); return { id, name: f.name, line: f.line }; }),
      rootLine: rootOf(me.root).line, path: me.path,
      pathName: me.path ? (pathOf(me.path) || {}).name : null,
      pathVal: Math.round(me.pathVal || 0),
      pathValName: me.path ? (pathOf(me.path) || {}).valName : null,
      pathLine: me.path ? (pathOf(me.path) || {}).line : null,
      pathDesc: me.path ? (pathOf(me.path) || {}).desc : null,
      pathIcon: me.path ? (pathOf(me.path) || {}).icon : null,
      arts: ARTS.map((a) => {
        const stt = (me.arts && me.arts[a.id]) || { lv: 0, exp: 0 };
        const cap = artCap(me);
        return {
          id: a.id, name: a.name, char: a.char, icon: a.icon, valName: a.valName,
          lv: stt.lv, segName: a.lv[Math.max(0, Math.min(9, stt.lv))],
          nextName: stt.lv < 9 ? a.lv[stt.lv + 1] : null,
          exp: Math.round(stt.exp || 0), cap, maxed: stt.lv >= cap,
          aff: Math.round(artAffinity(me, a.id) * 100) / 100,
          style: me.path ? ((ART_STYLE[me.path] || {})[a.id] || '') : '',
          has: stt.lv > 0
        };
      }),
      artCap: artCap(me),
      ziList: ZI_WORDS.map((z) => ({ id: z.id, char: z.char, name: z.name, line: z.line, owned: me.ziWord === z.id })),
      ziBg: me.ziWord ? `/img/path/zi-${me.ziWord}-bg.jpg` : null,
      route: me.flags.route || (me.path ? (pathOf(me.path) || {}).route : null),
      routeName: (() => { const r = ROUTES.find((x) => x.id === (me.flags.route || (me.path ? (pathOf(me.path) || {}).route : null))); return r ? r.name : null; })(),
      routeBg: (() => { const r = ROUTES.find((x) => x.id === (me.flags.route || (me.path ? (pathOf(me.path) || {}).route : null))); return r ? r.bg : null; })(),
      ziWord: me.ziWord || null,
      ziChar: me.ziWord ? (ziOf(me.ziWord) || {}).char : null,
      ziName: me.ziWord ? (ziOf(me.ziWord) || {}).name : null,
      ziLine: me.ziWord ? (ziOf(me.ziWord) || {}).line : null,
      ziRisk: me.ziWord ? (ziOf(me.ziWord) || {}).risk : null,
      ziCheng: Math.round(me.ziCheng || 0),
      ziFixed: !!me.ziFixed, ziKills: me.ziKills || 0, ziDuels: me.ziDuels || 0,
      ziCap: me.ziWord ? ziCapOf(me.ziWord) : 100,
      ziGain: me.ziWord ? ziGainOf(me.ziWord) : 1,
      du: me.du ? { rank: duLabel(me.du), round: me.du.round || 0, streak: me.du.streak || 0, roundN: ROUND_N, dead: !!me.du.dead, peek: me.du.peek || 0, big: !!me.du.big, nextAt: Math.round(me.du.nextAt || 0) } : null,
      formerPath: me.formerPath || null,
      formerPathName: me.formerPath ? ((pathOf(me.formerPath) || {}).name || me.formerPath) : null,
      ziNpcs: (me.ziNpcs || []).map((n) => ({ id: n.id, name: n.name, title: n.title || null, hook: n.hook || null, zi: n.zi, ziChar: n.ziChar, ziName: n.ziName, mood: n.mood, tag: n.tag, realmName: n.realmName || null, at: n.at || null })),
      wound: me.wound, stone: me.stone, demon: me.demon, fame: me.fame, daoXin: me.daoXin, luckEv: me.luckEv,
      items: me.items, flags: me.flags, log: me.log.slice(-40),
      aiEnding: me.aiEnding || null,
      chronicleCount: (me.chronicle || []).length,
      // 死后把这一世的编年交给前端，用来画「生平长图」
      life: me.alive ? [] : (me.chronicle || []).slice(0, 26),
      lifeTotal: (me.chronicle || []).length,
      asks: (me.asks || []).slice(-6),
      vow: me.vow || '',
      poolGift: me.poolGift || null,
      askFog: askFog(me),
      poolStats: POOL_KINDS.map((k) => ({ id: k.id, name: k.name, ch: k.ch, n: poolCount(k.id) })),
      poolRecent: db.prepare('SELECT kind,name,line,src FROM pools WHERE src<>? ORDER BY id DESC LIMIT 6').all('天演旧藏'),
      alive: me.alive, ending: me.ending, tribStep: me.tribStep,
      breakRate: breakRate(me), yearsPerTick: realm.yearsPerTick,
      idleRate: Math.round(needOf(me) * 0.00011 * (1 + me.attrs.悟性 / 15) * expMult(me) * 3600),
      score: me.alive ? null : scoreOf(me)
    },
    inherits: INHERITS,
    endings: ENDINGS,
    arts: ARTS.map((a) => ({ id: a.id, name: a.name, char: a.char, icon: a.icon, line: a.line, valName: a.valName, lv: a.lv })),
    ziWords: ZI_WORDS.map((z) => ({ id: z.id, char: z.char, name: z.name, line: z.line })),
    routes: ROUTES.map((r) => ({ id: r.id, name: r.name, line: r.line, desc: r.desc, icon: r.icon, sub: r.sub, valName: r.valName }))
  };
}

/* ---------------- HTTP ---------------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.apk': 'application/vnd.android.package-archive' };

function send(res, code, obj, headers = {}) {
  const body = typeof obj === 'string' ? obj : JSON.stringify(obj);
  res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }, headers));
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let d = '';
    req.on('data', (c) => { d += c; if (d.length > 2e6) req.destroy(); });
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch { resolve({}); } });
  });
}

function cookies(req) {
  const o = {};
  const s = req.headers.cookie || '';
  for (const part of s.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) o[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return o;
}

function authUser(req) {
  const tk = cookies(req).jg_token;
  if (!tk) return null;
  const row = db.prepare('SELECT s.token,s.user_id,s.seen_at,u.name FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token=?').get(tk);
  if (!row) return null;
  if (NOW() - row.seen_at > 30 * 86400e3) { db.prepare('DELETE FROM sessions WHERE token=?').run(tk); return null; }
  db.prepare('UPDATE sessions SET seen_at=? WHERE token=?').run(NOW(), tk);
  return { id: row.user_id, name: row.name, token: tk };
}

/* 把首页的 css/js 直接内联进 HTML：隧道/弱网下一次请求就能拿到能玩的页面 */
function inlineShell(html) {
  try {
    const css = fs.readFileSync(path.join(ROOT, 'public', 'style.css'), 'utf8');
    const js = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
    return html
      .replace(/<link[^>]*href="\/?style\.css[^"]*"[^>]*>/, () => `<style>\n${css}\n</style>`)
      .replace(/<script[^>]*src="\/?app\.js[^"]*"[^>]*><\/script>/, () => `<script>\n${js}\n</script>`);
  } catch (e) { return html; }
}

function serveStatic(req, res, urlPath) {
  let p = decodeURIComponent(urlPath.split('?')[0]);
  if (p === '/' || p === '') p = '/index.html';
  const fp = path.join(ROOT, 'public', p.replace(/^\/+/, ''));
  if (!fp.startsWith(path.join(ROOT, 'public'))) return send(res, 403, { error: 'forbidden' });
  fs.readFile(fp, (err, buf) => {
    if (err) {
      // SPA 回退
      if (!path.extname(p)) {
        fs.readFile(path.join(ROOT, 'public', 'index.html'), (e2, b2) => {
          if (e2) return send(res, 404, { error: 'not found' });
          res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-cache' });
          res.end(inlineShell(String(b2)));
        });
        return;
      }
      return send(res, 404, { error: 'not found' });
    }
    const ext = path.extname(fp).toLowerCase();
    const noCache = ext === '.html' || ext === '.js' || ext === '.css';
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': noCache ? 'no-cache' : 'public, max-age=86400' });
    if (ext === '.html') return res.end(inlineShell(String(buf)));
    res.end(buf);
  });
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const pathname = u.pathname;

  if (!pathname.startsWith('/api/')) return serveStatic(req, res, pathname);

  try {
    const body = req.method === 'POST' ? await readBody(req) : {};

    if (pathname === '/api/health') return send(res, 200, { ok: true, t: NOW() });

    // 当前 https 隧道地址（浏览器不再报「不安全」用它）
    // 优先读隧道进程实时写下的状态文件（域名一变立刻更新），读不到再回退扫日志
    if (pathname === '/api/tunnel') {
      let url = null, at = null, src = null;
      try {
        const j = JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'tunnel-url.json'), 'utf8'));
        if (j && typeof j.url === 'string' && /^https:\/\//.test(j.url)) { url = j.url; at = j.at || null; src = j.src || null; }
      } catch (e) { /* 状态文件还没生成 */ }
      if (!url) {
        try {
          const log = fs.readFileSync(path.join(ROOT, 'tunnel.log'), 'utf8');
          const ms = log.match(/https:\/\/[a-z0-9-]+\.(?:app\.)?lhr\.life|https:\/\/[a-z0-9-]+\.trycloudflare\.com/g);
          if (ms) { url = ms[ms.length - 1]; src = 'log'; }
        } catch (e) { /* 没有日志 */ }
      }
      return send(res, 200, { ok: true, url, at, src });
    }

    if (pathname === '/api/register' || pathname === '/api/login') {
      const name = String(body.name || '').trim().slice(0, 24);
      const pass = String(body.pass || '');
      const salt = crypto.randomBytes(16).toString('hex');
      if (pathname === '/api/register') {
        if (name.length < 2 || pass.length < 6) return send(res, 400, { error: '道号至少 2 字，口令至少 6 位' });
        const exist = db.prepare('SELECT id FROM users WHERE name=?').get(name);
        if (exist) return send(res, 400, { error: '此道号已有主' });
        const stele = Array.from(String(body.stele || '').trim())[0] || '';
        const info = db.prepare('INSERT INTO users(name,salt,hash,created_at,last_login,stele) VALUES(?,?,?,?,?,?)').run(name, salt, hashPass(pass, salt), NOW(), NOW(), stele || null);
        const uid = Number(info.lastInsertRowid);
        const st = initSave(name);
        if (stele) st.me.name = stele;
        st.userId = uid;
        st.rev = 1;
        db.prepare('INSERT INTO saves(user_id,rev,json,updated_at) VALUES(?,?,?,?)').run(uid, 1, JSON.stringify(Object.assign({}, st, { userId: undefined })), NOW());
        const tk = crypto.randomBytes(24).toString('hex');
        db.prepare('INSERT INTO sessions(token,user_id,created_at,seen_at) VALUES(?,?,?,?)').run(tk, uid, NOW(), NOW());
        return send(res, 200, { ok: true, name, state: publicState(Object.assign(st, { userId: uid })) }, { 'Set-Cookie': `jg_token=${tk}; Path=/; Max-Age=${30 * 86400}; SameSite=Lax` });
      } else {
        if (!name || pass.length < 6) return send(res, 400, { error: '道号或口令不符' });
        let row = db.prepare('SELECT * FROM users WHERE name=?').get(name);
        if (!row) {
          const byStele = db.prepare('SELECT * FROM users WHERE stele=?').all(name);
          if (byStele.length > 1) return send(res, 400, { error: '此碑名不止一位，请用道号登录' });
          row = byStele[0];
        }
        if (!row || hashPass(pass, row.salt) !== row.hash) return send(res, 400, { error: '道号或口令不符' });
        const tk = crypto.randomBytes(24).toString('hex');
        db.prepare('INSERT INTO sessions(token,user_id,created_at,seen_at) VALUES(?,?,?,?)').run(tk, row.id, NOW(), NOW());
        db.prepare('UPDATE users SET last_login=? WHERE id=?').run(NOW(), row.id);
        let st = loadSave(row.id);
        if (!st) {
          st = initSave(name); st.userId = row.id; st.rev = 1;
          db.prepare('INSERT INTO saves(user_id,rev,json,updated_at) VALUES(?,?,?,?)').run(row.id, 1, JSON.stringify(Object.assign({}, st, { userId: undefined })), NOW());
        }
        loadAiEvents(row.id);
        idleAccrue(st);
        if (row.stele && st.me && !st.me.steleName) { st.me.steleName = row.stele; }
        return send(res, 200, { ok: true, name: row.name, stele: row.stele || '', state: publicState(st) }, { 'Set-Cookie': `jg_token=${tk}; Path=/; Max-Age=${30 * 86400}; SameSite=Lax` });
      }
    }

    const user = authUser(req);
    if (!user) return send(res, 401, { error: '未登道籍' });

    if (pathname === '/api/logout') {
      db.prepare('DELETE FROM sessions WHERE token=?').run(user.token);
      return send(res, 200, { ok: true }, { 'Set-Cookie': 'jg_token=; Path=/; Max-Age=0' });
    }

    let st = loadSave(user.id);
    if (!st) { st = initSave(user.name); st.userId = user.id; st.rev = 0; }
    if (!AI_EVENTS_CACHE.has(user.id)) loadAiEvents(user.id);
    idleAccrue(st);

    if (pathname === '/api/state') {
      storeSave(st);
      return send(res, 200, { ok: true, state: publicState(st), user: { name: user.name } });
    }

    if (pathname === '/api/fates') {
      return send(res, 200, { ok: true, fates: FATES.map((f) => ({ id: f.id, name: f.name, line: f.line, tier: f.tier })) });
    }

    if (pathname === '/api/pools') {
      const kind = String(u.searchParams.get('kind') || '');
      if (kind) {
        const rows = poolOf(kind, 60).map((x) => ({ name: x.name, line: x.line, src: x.src, power: x.power, eff: x.eff }));
        return send(res, 200, { ok: true, kind, rows });
      }
      return send(res, 200, { ok: true, kinds: POOL_KINDS.map((k) => ({ id: k.id, name: k.name, ch: k.ch, line: k.line, n: poolCount(k.id) })) });
    }

    if (pathname === '/api/ladder') {
      const rows = db.prepare('SELECT name,dao,gen,realm,ending,score,created_at FROM ladder ORDER BY score DESC LIMIT 30').all();
      return send(res, 200, { ok: true, rows });
    }

    if (pathname === '/api/action') {
      const r = await act(st, body);
      if (r.error) return send(res, 400, Object.assign({ error: r.error }, { state: publicState(st) }));
      // 里程碑成就
      checkAch(st);
      storeSave(st);
      const payload = { ok: true, state: publicState(st), result: r.result || null, event: r.event || null, lines: r.lines || [] };
      return send(res, 200, payload);
    }

    if (pathname === '/api/settle') {
      if (st.me.alive) return send(res, 400, { error: '这一世还在' });
      const sc = scoreOf(st.me);
      const ins = INHERITS.find((x) => x.kind === body.inherit) || INHERITS[0];
      const me = st.me;
      const rec = {
        gen: st.world.gen, name: me.name, dao: me.dao || '', realm: realmNameOf(me),
        realmIdx: me.realm, ending: me.ending, score: sc.total, date: NOW(), endText: me.aiEnding || '',
        ziWord: me.ziWord || null,
        arts: ARTS.filter((a) => artLv(me, a.id) > 0).map((a) => `${a.name}·${artName(me, a.id)}`)
      };
      st.history.push(rec);
      /* ---- 前尘：把这一世压成「世界记事」与「他的抉择与遗泽」，落进档案 ---- */
      if (!st.archive) st.archive = AR.newArchive();
      AR.pushDeed(st.archive, Object.assign({}, rec, {
        endingName: (ENDINGS.find((x) => x.id === me.ending) || {}).name || '',
        inheritName: ins.name,
        arcs: eraArcs(me),
        relics: eraRelics(me),
        worldEvents: eraEvents(me, st.world.gen)
      }));
      st.world.gen += 1;
      st.world.inscriptions.push({ kind: ins.kind, name: ins.name, gen: rec.gen });
      // 世界因你的选择而变
      st.world.fortune = Math.max(-100, Math.min(100, st.world.fortune + Math.round((sc.total - 45) / 6)));
      st.world.qi = Math.max(0, Math.min(100, st.world.qi + (me.luckEv > 6 ? 3 : -1)));
      st.world.calamity = Math.max(0, Math.min(100, st.world.calamity + (me.demon > 2 ? 6 : (me.daoXin > 20 ? -4 : 0))));
      // 世人开始忘他：越早、境界越低的事，散得越快
      AR.decay(st.archive, st.world.gen);
      st.pendingInherit = ins.kind;
      db.prepare('INSERT INTO ladder(user_id,name,dao,gen,realm,ending,score,created_at) VALUES(?,?,?,?,?,?,?,?)')
        .run(user.id, rec.name, rec.dao, rec.gen, rec.realm, rec.ending, rec.score, NOW());
      // 每三世代重排一次前尘：让玩家在「沧海桑田」里等，等的是岁月，不是读条
      if (st.world.gen % 3 === 0) {
        st.phase = 'era';
        st.eraDone = 0;
        st.eraWhen = null;
        storeSave(st);
        rewriteArchive(st).catch((e) => console.log('[era] rewrite fail:', e.message));
        return send(res, 200, { ok: true, state: publicState(st), record: rec, era: true });
      }
      st.phase = 'roll';
      st.me = newLife(st, { inherit: [ins] });
      st.pending = null;
      storeSave(st);
      growAiEvents(st).catch(() => {});
      return send(res, 200, { ok: true, state: publicState(st), record: rec });
    }

    /* 沧海桑田：页面上玩家看不出在等什么，只觉得自己隔了很久 */
    if (pathname === '/api/era/state') {
      return send(res, 200, {
        ok: true,
        done: st.eraDone || 0,
        phase: st.phase,
        span: (st.archive && st.archive.span) || 0,
        gen: st.world.gen,
        legend: (st.archive && st.archive.legend || []).slice(-2),
        old: (st.archive && st.archive.world || []).slice(-3).map((x) => x.t)
      });
    }

    if (pathname === '/api/era/enter') {
      if (st.phase !== 'era') return send(res, 400, { error: '时候未到' });
      const when = ['near', 'far', 'deep'].includes(body.when) ? body.when : 'near';
      const line = enterEra(st, when);
      return send(res, 200, { ok: true, state: publicState(st), line });
    }

    if (pathname === '/api/reset-world') {
      st.world = newWorld();
      st.world.chaos = 1;
      st.archive = AR.newArchive();   // 从初始世代重来：前尘与它对世界的改动一并抹掉
      st.history = [];
      st.pendingInherit = null;
      st.eraDone = 0;
      st.me = newLife(st);
      st.pending = null;
      st.phase = 'roll';
      st.ach.push({ id: 'restart', name: '重开一世', at: NOW() });
      storeSave(st);
      return send(res, 200, { ok: true, state: publicState(st) });
    }

    if (pathname === '/api/roll') {
      // 重测灵根 / 重抽命格（未定前）
      if (st.phase !== 'roll') return send(res, 400, { error: '已过抽签之时' });
      st.me.root = rollRoots().id;
      st.me.element = pick(ELEMENTS);
      st.me.fatePool = rollFates(8);
      storeSave(st);
      return send(res, 200, { ok: true, state: publicState(st) });
    }

    if (pathname === '/api/ai/narrate') {
      const me = st.me;
      const r = await aiNarrate(st, String(body.ev || ''), String(body.choice || ''), String(body.outcome || ''));
      return send(res, 200, r.ok ? { ok: true, text: r.text, cached: r.cached } : { ok: false, error: r.error });
    }

    if (pathname === '/api/ai/ask') {
      const q = String(body.q || '').slice(0, 200);
      if (!q) return send(res, 400, { error: '无可问之事' });
      const r = await aiAsk(st, q);
      return send(res, 200, r.ok
        ? { ok: true, text: r.text, tail: r.tail || '', exhausted: !!r.exhausted, fog: r.fog || askFog(st.me), left: r.left }
        : { ok: false, error: r.error });
    }

    if (pathname === '/api/ai/ending') {
      const me = st.me;
      if (!me || me.alive) return send(res, 400, { error: '这一世还没写完' });
      if (me.aiEnding) return send(res, 200, { ok: true, text: me.aiEnding, cached: true });
      const r = await growEnding(st);
      if (r.ok) storeSave(st);
      return send(res, 200, r.ok ? { ok: true, text: r.text, cached: !!r.cached } : { ok: false, error: r.error });
    }

    if (pathname === '/api/ai/status') {
      const r = await aiChat([{ role: 'user', content: '在？' }], 8);
      return send(res, 200, { ok: r.ok, model: CFG.ai.model, base: CFG.ai.baseUrl, error: r.error || null });
    }

    return send(res, 404, { error: '无此接口' });
  } catch (e) {
    console.error('ERR', e);
    return send(res, 500, { error: '天机紊乱：' + (e.message || e) });
  }
});

function loadAiEvents(uid) {
  const rows = db.prepare('SELECT json FROM ai_events WHERE user_id=? ORDER BY id DESC LIMIT 60').all(uid);
  AI_EVENTS_CACHE.set(uid, rows.map((r) => JSON.parse(r.json)).reverse());
}

function checkAch(st) {
  const me = st.me;
  const add = (id, name) => { if (!st.ach.some((a) => a.id === id)) st.ach.push({ id, name, at: NOW() }); };
  if (me.realm >= ZHUJI_REALM) add('zhuji', '筑基');
  if (me.realm >= 4) add('jindan', '金丹');
  if (me.realm >= 6) add('yuanying', '元婴');
  if (me.realm >= 8) add('lianxu', '炼虚');
  if (me.realm >= TRIB_REALM) add('dujie', '渡劫之身');
  if (me.realm >= MAX_REALM) add('feisheng', '飞升');
  if (me.fame >= 20) add('fame20', '名动一郡');
  if (me.daoXin >= 30) add('daoxin30', '道心通明');
  if (me.luckEv >= 10) add('luck10', '机缘深厚');
  if (me.age >= 1000) add('age1000', '千岁');
  if (st.world.gen >= 3) add('gen3', '三世为人');
  if (st.world.gen >= 10) add('gen10', '十世轮回');
  if (st.world.fortune >= 50) add('fortune50', '天运在身');
  // 六艺：任一门到七段
  for (const a of ARTS) if (artLv(me, a.id) >= 7) add('art_' + a.id, a.name + '·大成');
  if (ARTS.every((a) => artLv(me, a.id) >= 3)) add('arts3', '六艺入门');
  // 十二字：持过几个字（按历世记录数）
  const ziAll = new Set((st.history || []).map((h) => h.ziWord).filter(Boolean));
  if (me.ziWord) ziAll.add(me.ziWord);
  if (ziAll.size >= 4) add('zi4', '四字在身');
  if ((me.asks || []).length >= 5) add('ask5', '五问于碑');
}

server.listen(CFG.port, '0.0.0.0', () => {
  console.log(`[九垓] listening on :${CFG.port}  ai=${CFG.ai.enabled ? CFG.ai.baseUrl : 'off'}`);
});
