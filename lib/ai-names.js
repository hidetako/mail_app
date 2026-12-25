// AI が書いた文面の中の「自分の名前」の確かめ。
// AI は、読みが同じ別の漢字(例: 健太郎 → 賢太郎)を書くことがある。指示だけでは防ぎ切れないので、
// アカウントの表示名と署名に書いてある名前と、機械的に見比べる。
'use strict';

const KANJI = '[\\u3400-\\u9fff\\uf900-\\ufaff々〆ヶ]';
// 人の名前ではないもの(役職・組織)の終わり方。見比べる対象から外す
const NOT_NAME = /(長|部|科|課|室|院|会|係|社|局|所|医|師|員|者|様|店|校|園|人)$/;
const squash = (s) => String(s || '').replace(/[ \t\u3000]+/g, '');

// 署名のうち、名前や所属が書いてありそうな行だけ(電話番号・住所・アドレスなど、名前に要らないものは AI に渡さない)
function nameLines(signature) {
  return String(signature || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && l.length <= 60 && !/[0-9\uff10-\uff19@\uff20〒]|https?:|www\.|TEL|FAX|電話/i.test(l) && /[\p{L}]/u.test(l))
    .slice(0, 6);
}

// 正しい名前の候補(3〜6 文字の漢字。姓と名のあいだに空白があれば、つなげたものも)
function knownNames(senderName, signature) {
  const out = new Set();
  const isName = (s) => new RegExp(`^${KANJI}{3,6}$`).test(s) && !NOT_NAME.test(s);
  for (const line of [senderName, ...nameLines(signature)]) {
    const words = String(line || '').split(/[^\u3400-\u9fff\uf900-\ufaff々〆ヶ]+/).filter(Boolean);
    const gaps = String(line || '');
    words.forEach((w, i) => {
      if (isName(w)) out.add(w);
      const next = words[i + 1];
      // (空白だけで区切られている 2 語。「内科 山田」のような所属と姓の組は、所属の終わり方で外す)
      if (next && !NOT_NAME.test(w) && isName(w + next) && new RegExp(`${w}[ \\u3000]+${next}`).test(gaps)) out.add(w + next);
    });
  }
  return [...out];
}

// 字体だけの違い(髙/高 など)は同じ字と見なして見比べる
const VARIANTS = { 髙: '高', 﨑: '崎', 嵜: '崎', 齋: '斎', 齊: '斎', 斉: '斎', 邊: '辺', 邉: '辺', 濵: '浜', 濱: '浜', 德: '徳', 澤: '沢', 廣: '広', 國: '国', 眞: '真' };
const fold = (s) => [...s].map((c) => VARIANTS[c] || c).join('');
const diffCount = (a, b) => [...a].filter((c, i) => c !== [...b][i]).length;

// draft: AI の文面。source: 元のメールと追加指示(ここに出てくる名前は、別の人かもしれないので直さない)
// 戻り値: { draft, fixed: [{ from, to }], doubtful: [確かめてほしい名前] }
function checkOwnName(draft, { senderName, signature, source } = {}) {
  const names = knownNames(senderName, signature);
  const fixed = [];
  const doubtful = [];
  if (!names.length) return { draft, fixed, doubtful };
  const src = squash(source);
  // 名乗りの形(「〜の山田健太郎です」「山田 健太郎と申します」)だけを見る
  const re = new RegExp(`(?<!${KANJI})(${KANJI}{1,6}(?:[ \\u3000]${KANJI}{1,5})?)(?=でございます|と申し|です|でした)`, 'gu');
  const out = String(draft).replace(re, (written) => {
    const name = squash(written);
    if (names.includes(name) || NOT_NAME.test(name)) return written;
    const near = names.filter((n) => n.length === name.length && fold(n)[0] === fold(name)[0]);
    const one = near.filter((n) => diffCount(fold(n), fold(name)) <= 1);
    if (one.length === 1 && !src.includes(name)) {
      fixed.push({ from: name, to: one[0] });
      return one[0];
    }
    // 姓は同じで名が違う: 別の人の名前かもしれないので直さず、確かめてもらう
    if (near.some((n) => n.slice(0, Math.floor(n.length / 2)) === name.slice(0, Math.floor(n.length / 2)))) doubtful.push(name);
    return written;
  });
  return { draft: out, fixed, doubtful: [...new Set(doubtful)] };
}

module.exports = { checkOwnName, knownNames, nameLines };
