// 迷惑メールの設定(差出人・ドメイン・件名の言葉)と、メールがそれに当たるかどうかの判断。
// 通信もファイルの読み書きもしない(server.js とテストの両方から使う)。
//
// 設定の形: { auto: { on, at }, entries: { キー: { kind, at } } }
//   キー … 'taro@example.com'(アドレス) / '@example.com'(ドメイン。下のドメインも含む) / 'word:当選'(件名の言葉)
//   kind … 'block'(迷惑メールにする) / 'allow'(しない) / 'off'(消した。ほかの PC に消したことを伝えるために残す)
// 1 件ごとに変えた時刻を持ち、PC どうしでは 1 件ずつ新しい方を採る(2 台で別々に足しても、どちらも残る)
'use strict';
const { parseAddress, FREE_MAIL, orgDomain } = require('../public/mail-risk.js');

const MAX_ENTRIES = 2000;
const KINDS = new Set(['block', 'allow', 'off']);
const norm = (s) => String(s || '').normalize('NFKC').toLowerCase().replace(/\s+/g, '');
const fail = (message) => Object.assign(new Error(message), { status: 400 });

const typeOf = (key) => (key.startsWith('word:') ? 'word' : key.startsWith('@') ? 'domain' : 'address');
const valueOf = (key) => (key.startsWith('word:') ? key.slice(5) : key);

const DOMAIN_RE = /^(?=.{3,253}$)[^\s@.<>"',;()]+(\.[^\s@.<>"',;()]+)+$/;
const validKey = (key) => {
  if (typeof key !== 'string' || key.length > 330) return false;
  if (key.startsWith('word:')) return key.length > 5;
  const at = key.lastIndexOf('@');
  return at >= 0 && DOMAIN_RE.test(key.slice(at + 1)) && !/\s/.test(key);
};

// 1 つの組織を表さない広すぎる指定(co.jp など)
const tooWide = (domain) => domain.split('.').length === 2 && orgDomain(`x.${domain}`) !== domain;

// 利用者が入れた文字を、設定のキーに直す。使えないものは、わけを添えて断る
// ctx: { own: 自分のアドレス(Set) }
function keyFrom(input, type, kind, ctx = {}) {
  if (type === 'word') {
    const word = String(input || '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
    if (norm(word).length < 2) throw fail('件名の言葉は 2 文字以上で入れてください(1 文字だと、関係のないメールまで当たるため)');
    if (word.length > 100) throw fail('件名の言葉は 100 文字までです');
    return `word:${word}`;
  }
  const text = String(input || '').normalize('NFKC').trim().toLowerCase();
  const address = parseAddress(text).address;
  if (address && !text.startsWith('@')) {
    if (!validKey(address)) throw fail(`メールアドレスとして読めません: ${text}`);
    if (kind === 'block' && ctx.own?.has(address)) throw fail('自分のアドレスは迷惑メールに登録できません');
    return address;
  }
  const domain = text.replace(/^@/, '').replace(/^\*\./, '').replace(/\.$/, '');
  if (!DOMAIN_RE.test(domain)) throw fail('メールアドレス(例: info@example.com)か、ドメイン(例: example.com)を入れてください');
  if (kind === 'block') {
    if (FREE_MAIL.has(domain)) throw fail(`${domain} は多くの人が使うメールサービスです。まるごと迷惑メールにすると、知り合いのメールまで入ります。アドレスで登録してください`);
    if (tooWide(domain)) throw fail(`${domain} は範囲が広すぎます。会社のドメイン(例: example.co.jp)まで入れてください`);
    for (const own of ctx.own || []) {
      const d = own.split('@').pop();
      if (d === domain || d.endsWith(`.${domain}`)) throw fail(`${domain} は自分のメールアドレスのドメインのため、登録できません`);
    }
  }
  return `@${domain}`;
}

function clean(raw) {
  const out = { auto: { on: raw?.auto?.on !== false, at: Number(raw?.auto?.at) || 0 }, entries: {} };
  for (const [key, e] of Object.entries(raw?.entries && typeof raw.entries === 'object' ? raw.entries : {})) {
    if (!validKey(key) || !KINDS.has(e?.kind)) continue;
    if (key.startsWith('word:') && e.kind === 'allow') continue;
    out.entries[key] = { kind: e.kind, at: Number(e.at) || 0 };
  }
  return out;
}

// 際限なく育たないように。消した記録の古いものから捨てる
function cap(entries) {
  const list = Object.entries(entries);
  if (list.length <= MAX_ENTRIES) return entries;
  list.sort((a, b) => (a[1].kind === 'off') - (b[1].kind === 'off') || b[1].at - a[1].at);
  return Object.fromEntries(list.slice(0, MAX_ENTRIES));
}

// 2 台分を合わせる。時刻が同じで中身が違うときも、どちらの PC で合わせても同じ結果になるようにする
function merge(a, b) {
  const x = clean(a);
  const y = clean(b);
  const pick = (p, q) => (!p ? q : !q ? p : p.at !== q.at ? (p.at > q.at ? p : q) : JSON.stringify(p) <= JSON.stringify(q) ? p : q);
  const entries = {};
  for (const key of new Set([...Object.keys(x.entries), ...Object.keys(y.entries)])) entries[key] = pick(x.entries[key], y.entries[key]);
  return { auto: pick(x.auto, y.auto), entries: cap(entries) };
}

function set(rules, key, kind) {
  const r = clean(rules);
  // (時計の進んだ PC で付けた時刻より後になるように。そうしないと、いまの操作が負けてしまう)
  r.entries[key] = { kind, at: Math.max(Date.now(), (r.entries[key]?.at || 0) + 1) };
  r.entries = cap(r.entries);
  return r;
}
function setAuto(rules, on) {
  const r = clean(rules);
  r.auto = { on: Boolean(on), at: Math.max(Date.now(), r.auto.at + 1) };
  return r;
}

const isEmpty = (rules) => !rules?.auto?.at && !Object.keys(rules?.entries || {}).length;
const hasBlock = (rules) => Object.values(rules.entries).some((e) => e.kind === 'block');

// このメールを迷惑メールにするか。当たった設定のキーを返す(しないなら null)。
// はっきり指定したものほど強い: アドレス > 自分・アドレス帳の人 > ドメイン(細かい方) > 件名の言葉
// ctx: { own: Set, contacts: Set }
function match(mail, rules, ctx = {}) {
  const address = parseAddress(mail?.from).address;
  if (address) {
    if (ctx.own?.has(address)) return null;
    const exact = rules.entries[address]?.kind;
    if (exact === 'block') return address;
    if (exact === 'allow' || ctx.contacts?.has(address)) return null;
    const labels = address.split('@').pop().split('.');
    for (let i = 0; i < labels.length - 1; i++) {
      const key = `@${labels.slice(i).join('.')}`;
      const kind = rules.entries[key]?.kind;
      if (kind === 'allow') return null;
      if (kind === 'block') return key;
    }
  }
  const subject = norm(mail?.subject);
  if (subject) {
    for (const [key, e] of Object.entries(rules.entries)) {
      if (e.kind === 'block' && key.startsWith('word:') && subject.includes(norm(key.slice(5)))) return key;
    }
  }
  return null;
}

// 画面に出す一覧(消した記録は出さない)
function list(rules) {
  return Object.entries(rules.entries)
    .filter(([, e]) => e.kind !== 'off')
    .map(([key, e]) => ({ key, type: typeOf(key), value: valueOf(key), kind: e.kind, at: e.at }))
    .sort((a, b) => b.at - a.at || a.key.localeCompare(b.key));
}

module.exports = { keyFrom, clean, merge, set, setAuto, isEmpty, hasBlock, match, list, validKey, MAX_ENTRIES };
