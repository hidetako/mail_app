// すでに動いているアプリの画面を開く小さな入口。
// アイコンを2回目以降に押したとき(窓を閉じてまた開いたとき)はここだけが走る。
//
// 先に画面を開く(すでに開いていれば前面に出す)。更新は裏で監視役に頼むだけで、待たない
// (以前は更新の結果を待ってから開いていたため、画面が出るまで 10 秒ほどかかり、その間に何度も
//  アイコンを押されて処理が重なり、さらに遅くなっていた)。新しい版が入れば、開いた画面が自分で読み込み直す
const { openOrFocusWindow } = require('../lib/request-update');

const port = Number(process.env.PORT) || 3000;
const url = `http://localhost:${port}`;

(async () => {
  const how = await openOrFocusWindow({ port, url, who: 'icon', log: console.log });
  if (how === 'focused') return;
  console.log(
    how === 'skipped'
      ? 'すでに起動しています(画面は開きません)'
      : how === 'already-open' || how === 'opening'
        ? 'すでに起動しています(画面はすでに開いている・開いている最中なので、新しい窓は開きません)'
        : `すでに起動しています。画面を開きました: ${url}`
  );
})();
