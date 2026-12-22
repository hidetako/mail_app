// 危険なメールの見分け(public/mail-risk.js)の単体テスト。ブラウザもメールサーバーも使わない。
//   node test/mail-risk.js
const path = require('path');
const R = require(path.join(__dirname, '..', 'public', 'mail-risk.js'));

let failures = 0;
function assert(cond, name) {
  if (cond) console.log(`  ✅ ${name}`);
  else {
    failures++;
    console.log(`  ❌ ${name}`);
  }
}
const codes = (r) => r.reasons.map((x) => x.code);

console.log('== 組織を表すドメインの取り出し ==');
assert(R.orgDomain('mail.example.co.jp') === 'example.co.jp' && R.orgDomain('a.b.example.com') === 'example.com' && R.orgDomain('example.jp') === 'example.jp', 'サブドメインを除いた部分を取り出す(co.jp などは 3 つ目まで)');
assert(R.orgDomain('192.168.1.5') === '192.168.1.5', 'IP アドレスはそのまま');

console.log('== 差出人 ==');
const own = { ownDomains: ['ando-example.jp', 'gmail.com'] };
let r = R.analyze({ from: '"support@bank-example.co.jp" <x9@evil.example>' }, own);
assert(r.level === 'danger' && codes(r).includes('name-spoof') && /x9@evil\.example/.test(r.reasons[0].text), '表示名に別のアドレスが書いてあると「危険」(実際のアドレスを示す)');
r = R.analyze({ from: '"info@mail.bank-example.co.jp" <news@bank-example.co.jp>' }, own);
assert(r.level === '', '表示名のアドレスが同じ組織なら出さない');
r = R.analyze({ from: 'Shop-Example.co.jp <notice@evil.example>' }, own);
assert(r.level === 'warn' && codes(r).includes('name-domain'), '表示名に別の組織のドメインがあると「注意」');
r = R.analyze({ from: 'Shop-Example.co.jp <notice@evil.example>' }, { ...own, knownSender: true });
assert(r.level === '', 'アドレス帳にある相手なら、名前のドメインの違いは出さない');
r = R.analyze({ from: '山田 太郎 <taro@partner-example.co.jp>', replyTo: 'taro.partner@gmail.com' }, own);
assert(r.level === 'warn' && codes(r).includes('replyto-free') && /taro\.partner@gmail\.com/.test(r.reasons[0].text), '組織のメールなのに返信先がフリーメールだと「注意」');
r = R.analyze({ from: '山田 <taro@gmail.com>', replyTo: 'taro2@yahoo.co.jp' }, own);
assert(r.level === '', '差出人もフリーメールなら、返信先の違いは出さない');
r = R.analyze({ from: 'news <news@shop-example.com>', replyTo: 'support@shop-example.com' }, own);
assert(r.level === '', '同じ組織の返信先は出さない');
r = R.analyze({ from: '事務長 <jimu@ando-example.jp>', authResults: 'mx.example.net; spf=softfail smtp.mailfrom=x@evil.example; dkim=none; dmarc=fail header.from=ando-example.jp' }, own);
assert(r.level === 'danger' && codes(r).includes('own-spoof'), '自分たちのドメインを名乗り、受信サーバーが確認できていないと「危険」');
r = R.analyze({ from: '事務長 <jimu@ando-example.jp>', authResults: 'mx.example.net; spf=pass; dkim=pass; dmarc=pass' }, own);
assert(r.level === '', '自分たちのドメインでも、確認できていれば出さない');
r = R.analyze({ from: '自分 <me@gmail.com>', authResults: 'mx.google.com; spf=softfail; dkim=none' }, own);
assert(r.level === '', 'フリーメールは「自分たちのドメイン」として扱わない');
r = R.analyze({ from: 'Bank <info@bank-example.co.jp>', authResults: 'mx.google.com; dkim=fail; spf=fail; dmarc=fail (p=NONE) header.from=bank-example.co.jp' }, own);
assert(r.level === 'warn' && codes(r).includes('dmarc-fail'), 'ほかの組織で確認に失敗していると「注意」');
r = R.analyze({ from: 'Bank <info@bank-example.co.jp>', authResults: 'mx.google.com; spf=fail; dkim=pass' }, own);
assert(r.level === '', '署名(DKIM)が通っていれば、SPF の失敗だけでは出さない');
r = R.analyze({ from: 'Bank <info@bank-example.co.jp>', receivedSpf: 'fail (domain of x does not designate ...)' }, own);
assert(r.level === 'warn' && codes(r).includes('spf-fail'), 'Received-SPF の失敗も見る');
r = R.analyze({ from: 'x <a@xn--80ak6aa92e.com>' }, own);
assert(codes(r).includes('idn-sender'), '見せかけに使える特殊な表記のドメインは「注意」');
r = R.analyze({ from: 'attacker <a@evil.example>', authResults: 'forged.example; dmarc=pass; spf=pass; dkim=pass' }, own);
assert(r.level === '', '「成功」と書かれていても、それを安全の根拠にはしない(出さないだけ)');

console.log('== リンク ==');
assert(R.checkLink('https://evil.example/login', 'https://www.bank-example.co.jp/login')?.code === 'link-mismatch', '表示の URL と行き先が別の組織だと見つける');
assert(R.checkLink('https://evil.example/login', 'www.bank-example.co.jp')?.shown === 'www.bank-example.co.jp', '表示が www. で始まるときも見つける');
assert(R.checkLink('https://evil.example/', 'bank-example.co.jp')?.code === 'link-mismatch', '表示がドメインだけのときも見つける');
assert(R.checkLink('https://login.bank-example.co.jp/a', 'https://www.bank-example.co.jp/') === null, '同じ組織の別のサブドメインは問題にしない');
assert(R.checkLink('https://evil.example/', 'こちらをクリック') === null, '表示がふつうの文なら問題にしない');
assert(R.checkLink('https://evil.example/', '請求書.pdf') === null && R.checkLink('https://evil.example/', 'v1.2.3 のお知らせ') === null, 'ファイル名や版の数字をドメインと取り違えない');
assert(R.checkLink('https://www.bank-example.co.jp@evil.example/x', '')?.code === 'link-userinfo', '@ の前で見せかけるリンクを見つける');
assert(R.checkLink('http://203.0.113.9/login', 'ログイン')?.code === 'link-ip', 'IP アドレスへのリンクを見つける');
assert(R.checkLink('https://xn--pypal-4ve.com/', 'ログイン')?.code === 'link-idn', '特殊な表記のドメインへのリンクを見つける');
const js = R.checkLink('javascript:alert(1)', '開く');
assert(js?.block === true && js.level === 'danger', 'Web ページではないリンク(javascript: など)は開かせない');
assert(R.checkLink('mailto:a@example.com', 'a@example.com') === null && R.checkLink('#top', '上へ') === null, 'メールアドレスやページ内のリンクは対象外');
const links = R.extractLinks('<p><a class="x" href="https://evil.example/a?b=1&amp;c=2"><b>https://www.bank-example.co.jp</b></a> と <a href=\'https://ok.example/\'>こちら</a></p>');
assert(links.length === 2 && links[0].href === 'https://evil.example/a?b=1&c=2' && links[0].text === 'https://www.bank-example.co.jp', 'HTML からリンクの行き先と表示を取り出す');
r = R.analyze({ from: 'a <a@shop-example.com>', html: '<a href="https://evil.example/">https://www.bank-example.co.jp/</a><form><input type="password" name="p"></form>' }, own);
assert(r.level === 'warn' && codes(r).includes('link-mismatch') && codes(r).includes('password-form'), 'HTML の中の偽のリンクとパスワードの入力欄を見つける');
r = R.analyze({ from: 'a <a@shop-example.com>', html: Array.from({ length: 10 }, (_, i) => `<a href="https://evil${i}.example/">https://www.bank-example.co.jp/</a>`).join('') }, own);
assert(r.reasons.filter((x) => x.code === 'link-mismatch').length === 2, '同じ種類の指摘は 2 つまでにする');

console.log('== 添付(名前と種類) ==');
assert(R.checkAttachment({ filename: 'setup.exe' })?.level === 'danger', 'プログラム(.exe)は「危険」');
assert(R.checkAttachment({ filename: '請求書.pdf.exe' })?.code === 'att-double', '文書に見せかけたプログラム(二重の拡張子)を見つける');
assert(R.checkAttachment({ filename: '請求書.pdf        .scr' })?.level === 'danger', '空白で拡張子を隠したものも見つける');
assert(R.checkAttachment({ filename: 'invoice.js' })?.level === 'danger' && R.checkAttachment({ filename: 'doc.lnk' })?.level === 'danger', 'スクリプトやショートカットも「危険」');
assert(R.checkAttachment({ filename: 'report\u202efdp.exe' })?.code === 'att-rlo', '文字の向きを変える細工を見つける');
assert(R.checkAttachment({ filename: 'document.pdf', contentType: 'application/x-msdownload' })?.code === 'att-type', '名前は文書でも、種類がプログラムなら「危険」');
assert(R.checkAttachment({ filename: '見積.xlsm' })?.code === 'att-macro', 'マクロ付きの文書は「注意」');
assert(R.checkAttachment({ filename: 'login.html' })?.code === 'att-html' && R.checkAttachment({ filename: 'disk.iso' })?.code === 'att-box', 'HTML やディスクの写しは「注意」');
assert(R.checkAttachment({ filename: '議事録.pdf' }) === null && R.checkAttachment({ filename: '写真.JPG' }) === null && R.checkAttachment({ filename: '資料.xlsx' }) === null && R.checkAttachment({ filename: 'まとめ.zip' }) === null, 'ふつうの文書・画像・ZIP は出さない');
assert(R.checkAttachment({ filename: '' }) === null && R.checkAttachment({}) === null, '名前が無くても落ちない');

console.log('== 添付(中身) ==');
const zip = require(path.join(__dirname, '..', 'lib', 'zip.js'));
// アプリ自身が作る ZIP(末尾に目次がある、ふつうの形)
const zipOk = zip.buildZip([{ name: 'a.txt', data: Buffer.from('hello') }, { name: 'invoice.pdf.exe', data: Buffer.from('MZ....') }]);
const z = R.readZipNames(zipOk);
assert(z.names.includes('invoice.pdf.exe') && z.encrypted === false, 'ZIP の中のファイル名を読む');
assert(R.checkAttachmentBytes(zipOk, 'まとめ.zip')?.code === 'zip-exe', 'ZIP の中のプログラムを見つける');
// 手で組んだ ZIP(目次なし・パスワード付きの印あり)
const local = (name, flags) => {
  const n = Buffer.from(name);
  const h = Buffer.alloc(30);
  h.writeUInt32LE(0x04034b50, 0);
  h.writeUInt16LE(flags, 6);
  h.writeUInt32LE(3, 18);
  h.writeUInt16LE(n.length, 26);
  return Buffer.concat([h, n, Buffer.from('abc')]);
};
assert(R.checkAttachmentBytes(Buffer.concat([local('a.docx', 1), local('b.txt', 1)]), '資料.zip')?.code === 'zip-encrypted', 'パスワード付きの ZIP を見つける');
assert(R.checkAttachmentBytes(Buffer.concat([local('a.docm', 0)]), '資料.zip')?.code === 'zip-macro', 'ZIP の中のマクロ付き文書を見つける');
assert(R.checkAttachmentBytes(Buffer.concat([local('a.txt', 0), local('b.pdf', 0)]), '資料.zip') === null, 'ふつうの ZIP は出さない');
assert(R.checkAttachmentBytes(Buffer.from('MZ\x90\x00\x03\x00'), '請求書.pdf')?.code === 'att-disguised', '名前は文書でも中身がプログラムなら「危険」');
assert(R.checkAttachmentBytes(Buffer.from('%PDF-1.7 ...'), '請求書.pdf') === null, 'ふつうの PDF は出さない');
assert(R.checkAttachmentBytes(Buffer.concat([local('word/document.xml', 0), local('word/vbaProject.bin', 0)]), '資料.docx') === null, 'Office の文書(中身は ZIP)を ZIP として調べない');

console.log(`\n結果: 失敗 ${failures}`);
process.exit(failures ? 1 : 0);
