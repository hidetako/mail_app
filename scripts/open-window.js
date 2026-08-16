// すでに動いているアプリの画面を開くだけの小さな入口。
// アイコンを2回目以降に押したとき、更新も再起動もせずここだけが走る。
const { openBrowser } = require('../lib/open-browser');

const url = `http://localhost:${process.env.PORT || 3000}`;
const how = openBrowser(url);
console.log(
  how === 'skipped'
    ? 'すでに起動しています(画面は開きません)'
    : `すでに起動しています。画面を開きました: ${url}`
);
