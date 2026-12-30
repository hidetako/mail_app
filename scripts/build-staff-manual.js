// 職員向けの説明書(docs/staff-manual.pdf)を作る。
// 実際のアプリを見本用のメールサーバーにつないで画面を撮り、説明文と合わせて A4 の PDF にする。
// 画面を変えたら作り直す: node scripts/build-staff-manual.js
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { spawn } = require('child_process');
const { chromium } = require('playwright-core');
const { SMTPServer } = require('smtp-server');
const MailComposer = require('nodemailer/lib/mail-composer');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'docs', 'staff-manual.pdf');
const APP_PORT = 3180;
const POP3_PORT = 3181;
const SMTP_PORT = 3182;
// ドメインや呼び名は、アプリが使うのと同じ設定(org-presets.json)から取る
const ORG = (({ id, domain, label, editionLabel }) => ({ id, domain, label, editionLabel }))(require('../org-presets.json')[0]);
const LOCAL = 'yamada';
const PASS = 'sample-pass';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const chromiumPath = fs.existsSync('/opt/pw-browsers/chromium') ? '/opt/pw-browsers/chromium' : undefined;

// ---- 見本のメール ----
async function sampleMails() {
  const now = Date.now();
  const H = 3600 * 1000;
  const defs = [
    { from: '"総務課" <soumu@ando-hp.com>', subject: '【お知らせ】1月の院内研修について', at: now - 26 * H,
      text: '職員各位\n\nお疲れ様です。総務課です。\n1月の院内研修(感染対策)を下記のとおり行います。\n\n日時: 1月20日(水)17:30〜18:30\n場所: 2階 会議室\n\n出欠は1月13日までに総務課へお知らせください。\nよろしくお願いします。' },
    { from: '"医事課" <iji@ando-hp.com>', subject: '年末年始の外来体制について', at: now - 5 * H,
      text: '各部署 ご担当者様\n\nお疲れ様です。医事課です。\n年末年始の外来体制の表を添付します。ご確認ください。\n\n不明な点は医事課までお問い合わせください。',
      attachments: [{ filename: '年末年始の外来体制.pdf', content: Buffer.from('%PDF-1.4\n% sample\n'), contentType: 'application/pdf' }] },
    { from: '"看護部" <kango@ando-hp.com>', subject: 'Re: 来週の勉強会の資料', at: now - 2 * H,
      text: '山田さん\n\nお疲れ様です。資料ありがとうございました。\n当日は10部ほど印刷をお願いできますか。\n\nよろしくお願いします。' },
    { from: '"システム担当" <system@ando-hp.com>', subject: 'メールアプリの使い方(説明書)', at: now - 0.4 * H,
      text: '職員各位\n\nお疲れ様です。\n新しいメールアプリの説明書をお配りしています。\n分からないことがあれば、いつでも声をかけてください。' },
  ];
  return Promise.all(defs.map((d, i) => buildMail(d, i)));
}
// 「迷惑メールが届いたら」のページで使う 1 通(ふだんの画面の写真には写らないよう、後から届かせる)
const JUNK = { name: 'お得情報センター', address: 'info@otoku-news.example' };
const junkMail = () =>
  buildMail({ from: `"${JUNK.name}" <${JUNK.address}>`, subject: '【本日限り】特別ご優待のお知らせ', at: Date.now() - 60 * 1000,
    text: 'おめでとうございます!\n\nあなたは特別ご優待の対象に選ばれました。\n本日中にお申し込みください。' }, 'junk');

async function buildMail(d, i) {
  const raw = await new MailComposer({
    from: d.from, to: `${LOCAL}@${ORG.domain}`, subject: d.subject, text: d.text, date: new Date(d.at), attachments: d.attachments || [],
    messageId: `<manual-${i}@ando-hp.com>`,
  }).compile().build();
  return { uid: `manual-${i}`, raw: raw.toString('utf8').replace(/\r?\n/g, '\r\n').replace(/\r\n\./g, '\r\n..') };
}

// ---- 見本用のメールサーバー(POP3) ----
function startPop3(messages) {
  const server = net.createServer((socket) => {
    let user = '';
    socket.write('+OK ready\r\n');
    let buf = '';
    socket.on('error', () => {});
    socket.on('data', (d) => {
      buf += d.toString('utf8');
      let i;
      while ((i = buf.indexOf('\r\n')) !== -1) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const [cmd, ...args] = line.split(' ');
        const n = Number(args[0]);
        switch (cmd.toUpperCase()) {
          case 'USER': user = args[0]; socket.write('+OK\r\n'); break;
          case 'PASS': socket.write(user === `${LOCAL}@${ORG.domain}` && args[0] === PASS ? '+OK\r\n' : '-ERR [AUTH] Authentication failed.\r\n'); break;
          case 'STAT': socket.write(`+OK ${messages.length} 1000\r\n`); break;
          case 'UIDL': socket.write('+OK\r\n' + messages.map((m, idx) => `${idx + 1} ${m.uid}\r\n`).join('') + '.\r\n'); break;
          case 'LIST': socket.write('+OK\r\n' + messages.map((m, idx) => `${idx + 1} ${m.raw.length}\r\n`).join('') + '.\r\n'); break;
          case 'RETR': messages[n - 1] ? socket.write('+OK\r\n' + messages[n - 1].raw + '\r\n.\r\n') : socket.write('-ERR\r\n'); break;
          case 'TOP': messages[n - 1] ? socket.write('+OK\r\n' + messages[n - 1].raw.split('\r\n\r\n')[0] + '\r\n\r\n.\r\n') : socket.write('-ERR\r\n'); break;
          case 'DELE': socket.write('+OK\r\n'); break;
          case 'QUIT': socket.write('+OK bye\r\n'); socket.end(); break;
          default: socket.write('-ERR unsupported\r\n');
        }
      }
    });
  });
  return new Promise((resolve) => server.listen(POP3_PORT, '127.0.0.1', () => resolve(server)));
}

function startSmtp() {
  const server = new SMTPServer({
    secure: false, disabledCommands: ['STARTTLS'], allowInsecureAuth: true,
    onAuth: (auth, session, cb) => cb(null, { user: auth.username }),
    onData: (stream, session, cb) => { stream.resume(); stream.on('end', cb); },
  });
  return new Promise((resolve) => server.listen(SMTP_PORT, '127.0.0.1', () => resolve(server)));
}

// 画面の部品に番号の印を付ける
async function mark(page, items) {
  await page.evaluate((list) => {
    document.querySelectorAll('.manual-mark').forEach((el) => el.remove());
    for (const it of list) {
      const el = document.querySelector(it.sel);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      const box = document.createElement('div');
      box.className = 'manual-mark';
      box.style.cssText = `position:fixed;left:${r.left - 3}px;top:${r.top - 3}px;width:${r.width + 6}px;height:${r.height + 6}px;border:2px solid #e02424;border-radius:7px;z-index:99998;pointer-events:none`;
      // 開いているダイアログは最前面の層にあるので、印もその中に置く
      const host = el.closest('dialog[open]') || document.body;
      host.appendChild(box);
      const b = document.createElement('div');
      b.className = 'manual-mark';
      b.textContent = it.n;
      b.style.cssText = `position:fixed;left:${r.left - 12 + (it.dx || 0)}px;top:${r.top - 12 + (it.dy || 0)}px;width:22px;height:22px;border-radius:50%;background:#e02424;color:#fff;font:700 13px/22px sans-serif;text-align:center;z-index:99999;box-shadow:0 1px 4px rgba(0,0,0,.35)`;
      host.appendChild(b);
    }
  }, items);
}
const unmark = (page) => page.evaluate(() => document.querySelectorAll('.manual-mark').forEach((el) => el.remove()));
const shot = async (page, clip) => `data:image/png;base64,${(await page.screenshot(clip ? { clip } : {})).toString('base64')}`;
async function dialogShot(page, sel, pad = 10) {
  const b = await (await page.$(sel)).boundingBox();
  return shot(page, { x: Math.max(0, b.x - pad), y: Math.max(0, b.y - pad), width: b.width + pad * 2, height: b.height + pad * 2 });
}

function manualHtml(img, version) {
  const today = new Date();
  const ym = `${today.getFullYear()}年${today.getMonth() + 1}月`;
  return `<!doctype html><html lang="ja"><head><meta charset="utf-8"><style>
  @page { size: A4; margin: 14mm 14mm 16mm; }
  * { box-sizing: border-box; }
  body { font-family: "IPAPGothic", "IPAGothic", "Yu Gothic", "Hiragino Sans", "Noto Color Emoji", sans-serif; font-size: 10.5pt; line-height: 1.7; color: #1f2328; margin: 0; }
  h1 { font-size: 22pt; margin: 0 0 2mm; letter-spacing: .02em; }
  .sub { color: #555; margin: 0 0 6mm; }
  h2 { font-size: 14pt; margin: 7mm 0 3mm; padding: 1.5mm 3mm; background: #1a66c9; color: #fff; border-radius: 2mm; break-after: avoid; }
  h3 { font-size: 11.5pt; margin: 4mm 0 1.5mm; break-after: avoid; }
  p { margin: 1.5mm 0; }
  ol, ul { margin: 1.5mm 0; padding-left: 6mm; }
  li { margin: 1mm 0; }
  .page { break-after: page; }
  .lead { background: #eef4fc; border: 1px solid #c6daf5; border-radius: 2mm; padding: 3mm 4mm; }
  .need { display: flex; gap: 4mm; margin: 3mm 0; }
  .need div { flex: 1; border: 1.5px solid #1a66c9; border-radius: 2mm; padding: 3mm 4mm; }
  .need b { display: block; font-size: 12pt; color: #1a66c9; }
  .ex { font-family: "IPAGothic", monospace; background: #f3f4f6; border-radius: 1mm; padding: 0 1.5mm; }
  .steps { display: flex; gap: 3mm; margin: 3mm 0 0; }
  .steps div { flex: 1; text-align: center; border: 1px solid #cfd6de; border-radius: 2mm; padding: 2.5mm 2mm; }
  .steps .n { display: block; font-size: 16pt; font-weight: 700; color: #1a66c9; line-height: 1.2; }
  figure { margin: 3mm 0; text-align: center; break-inside: avoid; }
  figure img { max-width: 100%; border: 1px solid #c9ced6; border-radius: 1.5mm; }
  figure.narrow img { max-width: 108mm; }
  figure.mid img { max-width: 150mm; }
  figcaption { font-size: 9pt; color: #555; margin-top: 1mm; }
  .num { display: inline-block; width: 5mm; height: 5mm; line-height: 5mm; border-radius: 50%; background: #e02424; color: #fff; font-weight: 700; font-size: 9pt; text-align: center; margin-right: 1mm; }
  table { border-collapse: collapse; width: 100%; margin: 2mm 0; break-inside: avoid; }
  th, td { border: 1px solid #cfd6de; padding: 1.8mm 2.5mm; vertical-align: top; text-align: left; }
  th { background: #f3f4f6; font-weight: 700; white-space: nowrap; }
  .warn { background: #fff6df; border: 1px solid #e9c46a; border-radius: 2mm; padding: 2.5mm 4mm; margin: 3mm 0; break-inside: avoid; }
  .memo { border: 1.5px dashed #888; border-radius: 2mm; padding: 3mm 4mm; margin: 4mm 0 0; break-inside: avoid; }
  .memo .line { border-bottom: 1px solid #888; height: 9mm; }
  .two { display: flex; gap: 5mm; align-items: flex-start; }
  .two > div { flex: 1; min-width: 0; }
  .small { font-size: 9pt; color: #555; }
  </style></head><body>

  <div class="page">
  <h1>メールアプリ かんたん説明書</h1>
  <p class="sub">安藤病院職員用 / 病院のメール(@${ORG.domain})を使うために ・ ${ym}版(アプリ v${version})</p>
  <p class="lead">病院のメールを、このパソコンで読み書きするためのアプリ「シンプル同期メール」の説明書です。
  むずかしい設定はありません。<b>メールアドレスの頭の部分</b>と<b>パスワード</b>の 2 つを入れるだけで使えます。</p>

  <h2>用意するもの</h2>
  <div class="need">
    <div><b>① メールアドレスの頭の部分</b>@ より前の部分です。<br>例: <span class="ex">yamada@${ORG.domain}</span> なら <span class="ex">yamada</span></div>
    <div><b>② パスワード</b>メールアドレスと一緒に担当者から渡されたものです。大文字と小文字は区別されます。</div>
  </div>
  <p class="small">分からないときは、院内の担当者に確認してください(最後のページに連絡先を書く欄があります)。</p>

  <h2>使えるようになるまで(3 ステップ)</h2>
  <div class="steps">
    <div><span class="n">1</span>アプリを入れる<br><span class="small">約 2 分</span></div>
    <div><span class="n">2</span>頭の部分とパスワードを入れる<br><span class="small">約 1 分</span></div>
    <div><span class="n">3</span>メールを読む・書く</div>
  </div>

  <h2>ステップ 1 アプリを入れる</h2>
  <ol>
    <li>次のリンクを押すと、インストーラー <b>MailApp-Staff-Setup.exe</b> のダウンロードが始まります(紙で見ているときは、ブラウザに入力します)。<br><a class="ex" href="https://github.com/hidetako/mail_app/releases/download/staff-installer/MailApp-Staff-Setup.exe">https://github.com/hidetako/mail_app/releases/download/staff-installer/MailApp-Staff-Setup.exe</a></li>
    <li>ダウンロードしたファイルを開きます。画面の案内どおり「次へ」→「インストール」→「完了」と進めます。</li>
    <li>デスクトップにできた <b>「シンプル同期メール」</b> のアイコンから、いつでも開けます。</li>
  </ol>
  <div class="warn"><b>「Windows によって PC が保護されました」と出たら</b><br>
  青い画面の <b>「詳細情報」</b> を押し、続けて出てくる <b>「実行」</b> を押してください。ブラウザに「一般的にダウンロードされていません」と出た場合は、「保存」(または「…」→「保存」)を選びます。</div>
  <p class="small">管理者の権限は要りません。アプリは自動で新しい版に更新されます。</p>
  </div>

  <div class="page">
  <h2>ステップ 2 頭の部分とパスワードを入れる</h2>
  <div class="two">
    <div>
      <p>はじめてアプリを開くと「ようこそ」の画面が出ます。</p>
      <ol>
        <li>いちばん上の <b>「🏥 病院のメール(@${ORG.domain})を設定」</b> を押します。</li>
      </ol>
      <figure><img src="${img.welcome}"><figcaption>はじめの画面</figcaption></figure>
    </div>
    <div>
      <ol start="2">
        <li><b>メールアドレス</b>の欄に、頭の部分だけを入れます(@ 以降は入力不要です)。</li>
        <li><b>パスワード</b>を入れます。右の 👁 を押すと、入れた文字を確かめられます。</li>
        <li><b>お名前</b>は、相手に表示される名前です(空欄でも構いません)。</li>
        <li><b>「設定する」</b>を押します。</li>
      </ol>
      <figure><img src="${img.org}"><figcaption>入れるのはこれだけです</figcaption></figure>
    </div>
  </div>
  <p>数秒で設定が終わり、届いているメールが一覧に出ます。これで準備は完了です。</p>
  <div class="warn"><b>「頭の部分か、パスワードが違うようです」と出たら</b><br>
  もう一度ゆっくり入れ直してください。よくある原因は、大文字と小文字の違い、数字の 0 と英字の O、数字の 1 と英字の l の見間違いです。
  何度か試してもだめなときは、担当者にパスワードを確認してください。</div>

  <h2>ステップ 3 メールを読む・書く</h2>
  <figure><img src="${img.main}"><figcaption>ふだん使う画面</figcaption></figure>
  <table>
    <tr><th><span class="num">1</span>受信</th><td>新しいメールを取りに行きます。押さなくても 3 分ごとに自動で受信します。</td></tr>
    <tr><th><span class="num">2</span>メッセージ作成</th><td>新しいメールを書きます(次のページ)。</td></tr>
    <tr><th><span class="num">3</span>検索</th><td>件名・差出人・本文の言葉でメールを探します。</td></tr>
    <tr><th><span class="num">4</span>一覧</th><td>読みたいメールを押すと、内容が表示されます。太字はまだ読んでいないメール、📎 は添付ファイル付きです。</td></tr>
    <tr><th><span class="num">5</span>返信</th><td>開いているメールに返事を書きます。「全員に返信」「転送」もここです。</td></tr>
    <tr><th><span class="num">6</span>削除</th><td>開いているメールをゴミ箱に入れます。まちがえたときは、直後に出る「元に戻す」で戻せます。</td></tr>
  </table>
  </div>

  <div class="page">
  <h2>メールを書いて送る</h2>
  <p>「✏️ メッセージ作成」または「↩️ 返信」を押すと、メールを書く窓が開きます。</p>
  <figure class="mid"><img src="${img.compose}"><figcaption>メールを書く窓</figcaption></figure>
  <table>
    <tr><th><span class="num">1</span>宛先</th><td>相手のメールアドレスを入れます。一度やりとりした相手は、名前の一部を入れると候補が出ます。</td></tr>
    <tr><th><span class="num">2</span>件名</th><td>用件が分かる短い題を入れます。</td></tr>
    <tr><th><span class="num">3</span>本文</th><td>文章を書きます。Enter キーで改行できます(Enter だけでは送信されません)。</td></tr>
    <tr><th><span class="num">4</span>添付</th><td>ファイルを付けるときに押して、ファイルを選びます。</td></tr>
    <tr><th><span class="num">5</span>送信</th><td>押すと送信されます。同じメールを二重に送ってしまうことはありません。</td></tr>
  </table>
  <p class="small">書きかけで窓を閉じても、内容は「下書き」に自動で残ります。左の「下書き」から開いて続きを書けます。</p>
  </div>

  <div class="page">
  <h2>迷惑メールが届いたら</h2>
  <p>いらない広告やあやしいメールは「迷惑メール」へ移せます。同じ差出人の次のメールも、自動でそこへ入ります。</p>
  <h3>迷惑メールにする</h3>
  <figure><img src="${img.junkMail}"></figure>
  <div class="two">
    <div>
      <ol>
        <li>そのメールを開いて、<b>「🚫 迷惑メール」</b>(上の写真の赤い枠)を押します。</li>
        <li>これからの扱いを選びます。ふつうは、<b>はじめに選ばれているまま</b>で大丈夫です。</li>
        <li><b>「迷惑メールにする」</b>を押します。</li>
      </ol>
      <table>
        <tr><th><span class="num">1</span></th><td>この差出人のメールを、今後もすべて。</td></tr>
        <tr><th><span class="num">2</span></th><td>@ より後ろが同じ差出人を、今後もすべて。必要な相手がいないときだけ選びます。</td></tr>
        <tr><th><span class="num">3</span></th><td>このメールだけ。次からは受信トレイに入ります。</td></tr>
      </table>
    </div>
    <div><figure><img src="${img.junkDialog}"><figcaption>これからの扱いを選ぶ画面</figcaption></figure></div>
  </div>
  <h3>まちがえて入れたとき・必要なメールが入っていたとき</h3>
  <p>左の <b>「迷惑メール」</b>を押してそのメールを開き、<b>「✅ 迷惑メールではない」</b>を押します。受信トレイに戻り、その差出人は今後、迷惑メールになりません。</p>
  <figure><img src="${img.junkBack}"></figure>
  <p>登録した差出人の一覧は、画面の右上の <b>「🚫 迷惑メール」</b>で見られます。足したり消したりもできます。</p>
  <div class="warn"><b>あやしいメールは、リンクや添付ファイルを開かないでください。</b>
  開いてしまったとき、パスワードを入れてしまったときは、すぐに担当者へ知らせてください。
  「迷惑メール」に移しても、メールは消えません。必要なメールが入っていないか、ときどき見てください。</div>
  </div>

  <div class="page">

  <h2>知っておくと安心なこと</h2>
  <ul>
    <li><b>2 台目のパソコンでも、同じように設定するだけで使えます。</b>同じ頭の部分とパスワードを入れると、読んだ・読んでいないの印、★、下書き、アドレス帳、署名が、このアプリを入れたパソコンどうしで自動的にそろいます(数分かかることがあります)。スマートフォンなど、ほかのメールアプリとはそろいません。</li>
    <li><b>メールはそれぞれのパソコンに保存されます。</b>新しいメールは、どのパソコンにも届きます。</li>
    <li><b>削除したメールは、メールサーバーからも消えます。</b>必要なメールは削除せずに残しておいてください。ゴミ箱に入れた直後なら「元に戻す」で戻せます。</li>
    <li><b>アプリの窓を閉じても大丈夫です。</b>デスクトップのアイコンを押せば、また開きます。新しい版への更新は自動で行われます。</li>
    <li><b>添付ファイルは、開く前に差出人を確かめてください。</b>心当たりのないメールの添付やリンクは開かず、担当者に相談してください。</li>
  </ul>

  <h2>困ったときは</h2>
  <table>
    <tr><th>こんなとき</th><th>こうします</th></tr>
    <tr><td>画面の上に「⚠️ … に接続できません」と出る</td><td>インターネットにつながっているか確かめます。「対処を見る」を押すと、原因と直し方が表示されます。しばらくして自動で消えれば問題ありません。</td></tr>
    <tr><td>パスワードが変わった・分からなくなった</td><td>担当者に確認し、右上の「⚙️ アカウント設定」で自分のアドレスを選んで、新しいパスワードを入れて「接続して保存」を押します。</td></tr>
    <tr><td>メールが届かない気がする</td><td>左上の「受信」を押します。左の「迷惑メール」に入っていないかも見てください。どちらにも無いときは、担当者に確認してください。</td></tr>
    <tr><td>アプリが開かない</td><td>パソコンを再起動してから、もう一度アイコンを押します。</td></tr>
    <tr><td>この説明書をもう一度見たい</td><td>右上の「⚙️ アカウント設定」を押すと出る「📖 説明書(PDF)」から開けます。</td></tr>
  </table>
  <div class="memo"><b>院内の連絡先(分からないことがあるとき)</b><div class="line"></div></div>
  </div>
  </body></html>`;
}

(async () => {
  const version = require(path.join(ROOT, 'package.json')).version;
  const mails = await sampleMails();
  const pop3 = await startPop3(mails);
  const smtp = await startSmtp();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mailapp-manual-'));
  const app = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    env: {
      ...process.env, PORT: String(APP_PORT), DATA_DIR: tmp, HOME: tmp, NO_BROWSER: '1', SYNC_DISABLED: '1',
      ORG_PRESETS_JSON: JSON.stringify([{ ...ORG, type: 'pop3', imap: { host: '127.0.0.1', port: POP3_PORT, secure: false }, smtp: { host: '127.0.0.1', port: SMTP_PORT, secure: false } }]),
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const browser = await chromium.launch({ executablePath: chromiumPath, args: ['--lang=ja-JP'], env: { ...process.env, LANGUAGE: 'ja', LANG: 'ja_JP.UTF-8' } });
  try {
    await new Promise((resolve, reject) => {
      app.stdout.on('data', (d) => String(d).includes('起動しました') && resolve());
      app.on('exit', (c) => reject(new Error(`app exited ${c}`)));
      setTimeout(() => reject(new Error('app start timeout')), 15000);
    });
    const ctx = await browser.newContext({ viewport: { width: 1180, height: 700 }, deviceScaleFactor: 2, locale: 'ja-JP' });
    const page = await ctx.newPage();
    const img = {};
    await page.goto(`http://localhost:${APP_PORT}/`);
    await page.waitForSelector('#welcome-dialog[open] .org-setup-btn');
    await sleep(300);
    img.welcome = await dialogShot(page, '#welcome-dialog');
    await page.click('#welcome-dialog .org-setup-btn');
    await page.waitForSelector('#org-dialog[open]');
    await page.fill('#org-local', LOCAL);
    await page.fill('#org-pass', PASS);
    await page.fill('#org-name', '山田 太郎');
    await sleep(200);
    img.org = await dialogShot(page, '#org-dialog');
    await page.click('#org-submit');
    await page.waitForFunction(() => !document.querySelector('#org-dialog[open]'), null, { timeout: 30000 });
    await page.waitForSelector('#list-items tr[data-uid]', { timeout: 30000 });
    // 「設定しました」の通知が写り込まないようにする
    await page.addStyleTag({ content: '#toast{display:none !important}' });
    await page.click('#list-items tr:has-text("年末年始")');
    await page.waitForSelector('#reply-btn');
    await page.mouse.move(600, 690);
    await sleep(500);
    await mark(page, [
      { sel: '#refresh-btn', n: 1 }, { sel: '#compose-btn', n: 2 }, { sel: '#mail-search', n: 3 },
      { sel: '#list-items tr[data-uid]', n: 4 }, { sel: '#reply-btn', n: 5 }, { sel: '#delete-btn', n: 6 },
    ]);
    img.main = await shot(page);
    await unmark(page);
    // 迷惑メールのページの写真
    mails.push(await junkMail());
    await page.click('#refresh-btn');
    await page.waitForSelector('#list-items tr:has-text("本日限り")', { timeout: 30000 });
    await page.click('#list-items tr:has-text("本日限り")');
    await page.waitForSelector('#junk-btn');
    await page.mouse.move(600, 690);
    await sleep(500);
    // 開いているメールの頭(件名からボタンの並びまで)だけを撮る。押すボタンに赤い枠を付ける
    const junkButtonShot = async () => {
      await mark(page, [{ sel: '#junk-btn', n: '' }]);
      await page.evaluate(() => document.querySelectorAll('.manual-mark:nth-last-child(1)').forEach((el) => el.remove()));
      const b = await (await page.$('#junk-btn')).boundingBox();
      const left = 218;
      const image = await shot(page, { x: left, y: b.y - 88, width: page.viewportSize().width - left, height: 88 + b.height + 12 });
      await unmark(page);
      return image;
    };
    img.junkMail = await junkButtonShot();
    await page.click('#junk-btn');
    await page.waitForSelector('#junk-dialog[open]');
    await sleep(200);
    await mark(page, [
      { sel: '#junk-choices label:nth-of-type(1) input', n: 1, dx: -14, dy: 6 },
      { sel: '#junk-choices label:nth-of-type(2) input', n: 2, dx: -14, dy: 6 },
      { sel: '#junk-choices label:nth-of-type(3) input', n: 3, dx: -14, dy: 6 },
    ]);
    // 丸い選択ボタンが見えるように、枠は外して番号だけ残す
    await page.evaluate(() => document.querySelectorAll('.manual-mark').forEach((el) => !el.textContent && el.remove()));
    img.junkDialog = await dialogShot(page, '#junk-dialog');
    await unmark(page);
    await page.click('#junk-confirm');
    await page.waitForFunction(() => !document.querySelector('#junk-dialog[open]') && ![...document.querySelectorAll('#list-items tr')].some((r) => r.textContent.includes('本日限り')), null, { timeout: 30000 });
    await page.click('#folder-pane :text("迷惑メール")');
    await page.waitForSelector('#list-items tr:has-text("本日限り")', { timeout: 30000 });
    await page.click('#list-items tr:has-text("本日限り")');
    await page.waitForSelector('#junk-btn:has-text("迷惑メールではない")');
    await page.setViewportSize({ width: 1260, height: 700 }); // (ボタンの並びが 1 行に収まる幅)
    await page.mouse.move(600, 690);
    await sleep(500);
    img.junkBack = await junkButtonShot();
    await page.setViewportSize({ width: 1180, height: 700 });
    // メールを書く窓(別ウィンドウ)
    const [cw] = await Promise.all([ctx.waitForEvent('page'), page.click('#compose-btn')]);
    await cw.waitForSelector('#compose-dialog[open]');
    await cw.setViewportSize({ width: 900, height: 700 });
    await cw.fill('#compose-to', 'soumu@ando-hp.com');
    await cw.keyboard.press('Tab');
    await cw.fill('#compose-subject', '院内研修の出欠について');
    await cw.fill('#compose-text', '総務課 ご担当者様\n\nお疲れ様です。山田です。\n1月20日の院内研修に出席します。\n\nよろしくお願いします。');
    await cw.addStyleTag({ content: '#ai-panel{display:none !important}' });
    await sleep(400);
    await mark(cw, [
      { sel: '#compose-to', n: 1 }, { sel: '#compose-subject', n: 2 }, { sel: '#compose-text', n: 3 },
      { sel: '#compose-files', n: 4 }, { sel: '#compose-form button.primary', n: 5 },
    ]);
    const cb = await (await cw.$('#compose-dialog')).boundingBox();
    img.compose = await shot(cw, { x: Math.max(0, cb.x - 14), y: Math.max(0, cb.y - 14), width: Math.min(900, cb.width + 28), height: Math.min(700, cb.height + 28) });
    await cw.close().catch(() => {});
    // PDF にする
    const doc = await ctx.newPage();
    await doc.setContent(manualHtml(img, version), { waitUntil: 'load' });
    await doc.pdf({
      path: OUT, format: 'A4', printBackground: true, displayHeaderFooter: true, headerTemplate: '<span></span>',
      footerTemplate: '<div style="width:100%;font-size:8px;color:#777;text-align:center;font-family:IPAPGothic,sans-serif">メールアプリ かんたん説明書 ・ <span class="pageNumber"></span> / <span class="totalPages"></span></div>',
      margin: { top: '14mm', bottom: '16mm', left: '14mm', right: '14mm' },
    });
    console.log(`できました: ${OUT} (${Math.round(fs.statSync(OUT).size / 1024)} KB)`);
  } finally {
    await browser.close().catch(() => {});
    app.kill();
    pop3.close();
    smtp.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
