// すでに動いているアプリの画面を開く小さな入口。
// アイコンを2回目以降に押したとき(窓を閉じてまた開いたとき)はここだけが走る。
// 以前は画面を開くだけだったが、それだと裏で動き続けている本体が古い版のまま
// 「立ち上げ直したのに更新されない」ように見える。そこで先に監視役へ
// 「いま更新して」と頼み、新しい版で立ち上がってから画面を開く(数秒〜数十秒)。
const { openBrowser } = require('../lib/open-browser');
const { updateRunningApp, windowAlreadyOpen, hasOpenWindow } = require('../lib/request-update');

const port = Number(process.env.PORT) || 3000;
const url = `http://localhost:${port}`;

(async () => {
  // 画面が開いているかは、更新を頼む前に確かめる(更新で本体が立ち上げ直されると、しばらく分からなくなる。
  // 後で確かめていたため、更新のたびに窓が二重に開いていた)
  const hadWindow = await hasOpenWindow(port);
  const r = await updateRunningApp({ port, log: console.log });
  if (r === 'updated') console.log('新しい版に更新しました。');
  else if (r === 'failed') console.log('更新できませんでした(理由は設定画面の「同期の状況」に出ます)。');
  else if (r === 'unsupported') console.log('監視役が古いため更新できません。「シンプル同期メール を停止」してから起動し直してください。');
  if (hadWindow) {
    await windowAlreadyOpen(port); // 開いている画面に、前面へ出るよう頼む
    console.log('すでに画面が開いています(その画面を使ってください。新しい窓は開きません)');
    return;
  }
  // (更新を待っているあいだに窓が開いたかもしれないので、開く側でもう一度確かめる)
  const how = openBrowser(url, { who: 'icon' });
  console.log(
    how === 'skipped'
      ? 'すでに起動しています(画面は開きません)'
      : how === 'already-open' || how === 'opening'
        ? 'すでに起動しています(画面はすでに開いている・開いている最中なので、新しい窓は開きません)'
        : `すでに起動しています。画面を開きました: ${url}`
  );
})();
