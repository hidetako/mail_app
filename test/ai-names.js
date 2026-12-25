// AI の文面の「自分の名前」の確かめ(lib/ai-names.js)のテスト
const { checkOwnName, knownNames, nameLines } = require('../lib/ai-names');
let checks = 0;
let failures = 0;
const ok = (cond, label, got) => {
  checks++;
  if (!cond) failures++;
  console.log(`  ${cond ? '✅' : '❌'} ${label}${cond || got === undefined ? '' : ` (実際: ${JSON.stringify(got)})`}`);
};
const sig = '医療法人さくら会 山田病院\n理事長 山田 健隆\n〒100-0001 東京都千代田区1-1\nTEL 03-0000-0000\nyamada@example.jp';
const me = { senderName: '山田病院', signature: sig };
const run = (draft, o = {}) => checkOwnName(draft, { ...me, ...o });

ok(knownNames('山田 健隆', '').join() === '山田健隆' && knownNames('山田健隆', '').join() === '山田健隆' && knownNames('', sig).includes('山田健隆'), '表示名・署名から、空白の有無によらず名前を取り出す', knownNames('', sig));
ok(!knownNames('', sig).some((n) => /病院|理事長|法人/.test(n)) && !knownNames('内科 山田', '').length, '役職・組織は名前と見なさない', knownNames('', sig));
ok(nameLines(sig).join('|') === '医療法人さくら会 山田病院|理事長 山田 健隆', '電話・住所・アドレスの行は AI に渡さない', nameLines(sig));

let r = run('いつもお世話になっております。\n山田病院の山田秀隆でございます。\n\n資料をお送りいたします。');
ok(r.draft.includes('山田病院の山田健隆でございます。') && r.fixed[0]?.from === '山田秀隆' && !r.doubtful.length, '読みの同じ別の漢字で名乗ったものを、正しい名前に直す', r);
r = run('山田病院 理事長の山田 秀隆と申します。');
ok(r.draft.includes('山田健隆と申します'), '姓と名のあいだに空白があっても直す', r);
r = run('山田秀隆です。', { senderName: '山田健隆', signature: '' });
ok(r.draft === '山田健隆です。', '署名が無くても、表示名で直す', r);

for (const t of ['山田病院の山田健隆でございます。', '山田病院の山田 健隆でございます。', '山田病院でございます。', '山田でございます。', '山田院長です。', 'お休みです。担当は鈴木一郎です。', '日程は来週月曜日です。']) {
  r = run(t);
  ok(r.draft === t && !r.fixed.length && !r.doubtful.length, `そのまま: ${t}`, r);
}
r = run('担当は山田秀隆です。', { source: '先日、山田 秀隆様より伺いました。' });
ok(r.draft === '担当は山田秀隆です。' && r.doubtful[0] === '山田秀隆', '元のメールに出てくる名前は直さず、確かめてもらう', r);
r = run('山田病院の山田英孝でございます。');
ok(r.draft.includes('山田英孝') && r.doubtful[0] === '山田英孝', '名がまるごと違うときは直さず、確かめてもらう', r);
r = run('山田秀隆です。', { senderName: 'yamada', signature: '' });
ok(r.draft === '山田秀隆です。' && !r.fixed.length, '正しい漢字がどこにも無ければ、何もしない', r);
ok(checkOwnName('', {}).draft === '', '空でも落ちない');

ok(nameLines('電話番号 ０２６８\n総務課').join() === '総務課', '全角の番号の行も渡さない');
r = run('山田秀隆ですが、ご確認をお願いします。');
ok(r.draft.startsWith('山田健隆ですが'), '「〜ですが」の名乗りも直す', r);
r = run('髙橋健です。', { senderName: '高橋健', signature: '' });
ok(r.draft === '高橋健です。', '字体の違い(髙・高)も、登録してある字にそろえる', r);

console.log(`\n結果: ${checks - failures}/${checks} 成功, 失敗 ${failures}`);
process.exit(failures ? 1 : 0);
