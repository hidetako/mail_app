// 迷惑メールの設定の判断(lib/spam-rules.js)のテスト
const R = require('../lib/spam-rules');
let checks = 0;
let failures = 0;
const ok = (cond, label) => {
  checks++;
  if (!cond) failures++;
  console.log(`  ${cond ? '✅' : '❌'} ${label}`);
};
const refuses = (fn) => { try { fn(); return ''; } catch (e) { return e.status === 400 ? e.message : ''; } };
const own = new Set(['me@hospital.example.jp']);
const contacts = new Set(['friend@shop.example.com']);
const ctx = { own, contacts };
let r = R.clean(null);
const add = (input, type, kind = 'block') => (r = R.set(r, R.keyFrom(input, type, kind, ctx), kind));
const hit = (from, subject = '') => R.match({ from, subject }, r, ctx);

ok(R.isEmpty(r) && r.auto.on && !R.hasBlock(r), '何も設定していないときは空で、自動の振り分けは入');
add('"売り込み" <SPAM@Bad.example.com>');
ok(hit('Spam <spam@bad.example.com>') === 'spam@bad.example.com', 'アドレスは大文字・表示名の違いによらず当たる');
ok(hit('other@bad.example.com') === null, '同じドメインの別の人は当たらない');
ok(hit('"spam@bad.example.com" <ok@good.example.org>') === null, '表示名にアドレスを書いただけのものは当たらない');
add('@shop.example.com');
ok(hit('a@shop.example.com') === '@shop.example.com' && hit('a@news.shop.example.com') === '@shop.example.com', 'ドメインは、下のドメインも当たる');
ok(hit('a@myshop.example.com') === null && hit('a@shop.example.com.evil.test') === null, '似ているだけのドメインは当たらない');
ok(hit('friend@shop.example.com') === null, 'アドレス帳の人は、ドメインの指定では当たらない');
add('friend@shop.example.com');
ok(hit('friend@shop.example.com') === 'friend@shop.example.com', 'アドレス帳の人でも、アドレスで指定すれば当たる');
add('info@shop.example.com', undefined, 'allow');
ok(hit('info@shop.example.com', '当選') === null, '「迷惑メールにしない」アドレスは、ドメインの指定より強い');
add('@ok.shop.example.com', undefined, 'allow');
ok(hit('x@ok.shop.example.com') === null, 'ドメインどうしは、細かい指定の方が強い');
add('ご 当選', 'word');
ok(hit('x@y.example.net', '【ご当選】おめでとう') === 'word:ご 当選' && hit('x@y.example.net', '当院のご案内') === null, '件名の言葉は、空白の有無によらず当たる');
ok(hit('x@y.example.net', 'ご  当  選') !== null && hit('', 'ご当選') !== null, '差出人の無いメールでも、件名で当たる');
ok(hit('me@hospital.example.jp', 'ご当選') === null && hit('friend2@shop.example.com') !== null, '自分のメールは当たらない');
add('ＡＢＣ', 'word');
ok(hit('x@y.example.net', 'about abc') === 'word:abc', '全角・半角の違いによらず当たる');

ok(/自分のアドレス/.test(refuses(() => R.keyFrom('me@hospital.example.jp', '', 'block', ctx))), '自分のアドレスは断る');
ok(/自分のメールアドレスのドメイン/.test(refuses(() => R.keyFrom('hospital.example.jp', '', 'block', ctx))) && /自分/.test(refuses(() => R.keyFrom('example.jp', '', 'block', ctx))), '自分のドメイン(上のドメインも)は断る');
ok(/多くの人/.test(refuses(() => R.keyFrom('gmail.com', '', 'block', ctx))) && R.keyFrom('x@gmail.com', '', 'block', ctx) === 'x@gmail.com', 'Gmail まるごとは断り、アドレスなら受け付ける');
ok(/広すぎ/.test(refuses(() => R.keyFrom('co.jp', '', 'block', ctx))) && refuses(() => R.keyFrom('jp', '', 'block', ctx)), 'co.jp のような広すぎる指定は断る');
ok(refuses(() => R.keyFrom('', '', 'block', ctx)) && refuses(() => R.keyFrom('あいう', '', 'block', ctx)) && refuses(() => R.keyFrom('a', 'word', 'block', ctx)) && refuses(() => R.keyFrom('a b@c', '', 'block', ctx)), '空・読めない文字・1 文字の言葉は断る');

const a = R.set(R.clean(null), '@a.test', 'block');
const b = R.set(R.clean(null), '@b.test', 'block');
const ab = R.merge(a, b);
ok(ab.entries['@a.test'] && ab.entries['@b.test'] && JSON.stringify(R.list(ab)) === JSON.stringify(R.list(R.merge(b, a))), '2 台で別々に足しても、どちらも残る');
const off = R.set(ab, '@a.test', 'off');
ok(R.merge(ab, off).entries['@a.test'].kind === 'off' && R.merge(off, ab).entries['@a.test'].kind === 'off' && R.list(off).length === 1, '消したものが、ほかの PC の古い内容で復活しない');
const ahead = { entries: { '@a.test': { kind: 'block', at: Date.now() + 1e7 } } };
ok(R.merge(ahead, R.set(ahead, '@a.test', 'off')).entries['@a.test'].kind === 'off', '時計の進んだ PC で付けた設定も、あとから消せる');
const t = { entries: { '@t.test': { kind: 'block', at: 5 } } };
const u = { entries: { '@t.test': { kind: 'off', at: 5 } } };
ok(JSON.stringify(R.merge(t, u)) === JSON.stringify(R.merge(u, t)), '時刻が同じでも、どちらで合わせても同じ結果になる');
ok(R.merge(R.setAuto(R.clean(null), false), null).auto.on === false, '自動の振り分けの入切も合わせられる');
const bad = R.clean({ entries: { '__proto__x': { kind: 'block' }, '@ok.test': { kind: 'evil' }, 'word:': { kind: 'block' }, '@fine.test': { kind: 'block', at: 'x' } } });
ok(Object.keys(bad.entries).join() === '@fine.test', '届いた設定のうち、形のおかしいものは捨てる');
let many = { entries: {} };
for (let i = 0; i < R.MAX_ENTRIES + 50; i++) many.entries[`u${i}@x.test`] = { kind: i < 100 ? 'off' : 'block', at: i };
many = R.merge(many, null);
ok(Object.keys(many.entries).length === R.MAX_ENTRIES && Object.values(many.entries).filter((e) => e.kind === 'block').length === R.MAX_ENTRIES - 50, '上限を超えたら、消した記録の方から捨てる');

console.log(`\n結果: ${checks - failures}/${checks} 成功, 失敗 ${failures}`);
process.exit(failures ? 1 : 0);
