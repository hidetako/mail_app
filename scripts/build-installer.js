// Windows 用インストーラー(MailApp-Setup-<version>.exe)を組み立てる。
//
// 1. このリポジトリを配布用フォルダ(dist/stage/app)へ git clone する
//    (インストール先も git リポジトリにしておくことで、起動時の自動更新 git pull がそのまま効く)
// 2. 本番用の依存パッケージを入れる(npm ci --omit=dev)
// 3. Node.js(portable)と MinGit を tools/ に同梱する(利用者のPCに Node や Git が無くても動く)
// 4. Inno Setup(ISCC)でインストーラーにまとめる(Windows のみ。他OSでは 1〜3 まで)
//
// 使い方: node scripts/build-installer.js [--stage-only] [--no-runtime]
//   --stage-only  配布用フォルダを作るだけ(ISCC を実行しない)
//   --no-runtime  Node.js / MinGit を同梱しない(動作確認用)
//
// 電子署名(任意): 環境変数 MAILAPP_SIGN_CMD に署名のコマンドを入れると、署名付きで組み立てる。
//   例: "C:\...\signtool.exe" sign /fd SHA256 /tr http://... /td SHA256 /dlib "...dll" /dmdf "...json" {file}
//   ({file} が署名するファイルに置き換わる。無ければこれまでどおり署名なし)
//   Windows 11 の保護機能(スマート アプリ コントロール)は、署名の無いインストーラーを止める。
//   止められるのは「インストーラー本体・その一時コピー・アンインストーラー」と、
//   同梱の Git のうち署名の無い DLL(自動更新で使う)なので、その両方に署名する(test/sac-audit.ps1 で洗い出した)

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const root = path.join(__dirname, '..');
const dist = path.join(root, 'dist');
const stage = path.join(dist, 'stage');
const app = path.join(stage, 'app');
const args = new Set(process.argv.slice(2));
const version = require(path.join(root, 'package.json')).version;
const NODE_VERSION = process.env.BUNDLE_NODE_VERSION || process.versions.node;
const MINGIT_VERSION = process.env.BUNDLE_MINGIT_VERSION || '2.47.1';
const ORIGIN = 'https://github.com/hidetako/mail_app.git';

const log = (m) => console.log(`[installer] ${m}`);
const run = (cmd, cmdArgs, opts = {}) => {
  const r = spawnSync(cmd, cmdArgs, { stdio: 'inherit', shell: process.platform === 'win32', ...opts });
  if (r.status !== 0) throw new Error(`${cmd} ${cmdArgs.join(' ')} が失敗しました (${r.status})`);
};
const git = (cwd, a) => execFileSync('git', a, { cwd, encoding: 'utf8' }).trim();

function download(url, file) {
  log(`取得: ${url}`);
  run('curl', ['-fsSL', '--retry', '3', '-o', file, url]);
}

function extractZip(zip, dest) {
  fs.mkdirSync(dest, { recursive: true });
  if (process.platform === 'win32') {
    run('tar', ['-xf', zip, '-C', dest]); // Windows 10 以降の tar(bsdtar)は zip も展開できる
  } else {
    run('unzip', ['-q', '-o', zip, '-d', dest]);
  }
}

function stageApp() {
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(stage, { recursive: true });
  const branch = git(root, ['rev-parse', '--abbrev-ref', 'HEAD']);
  log(`配布用フォルダを作成: ${app} (${branch})`);
  // 作業ツリーではなくコミット済みの内容を使う(手元の設定ファイル等を混ぜない)
  run('git', ['clone', '--quiet', '--no-hardlinks', '--branch', branch, `file://${root.replace(/\\/g, '/')}`, app]);
  // 自動更新は GitHub から取る。CI のチェックアウトが持つ認証情報は一切引き継がない
  git(app, ['remote', 'set-url', 'origin', ORIGIN]);
  for (const key of ['http.https://github.com/.extraheader', 'http.extraheader']) {
    try {
      git(app, ['config', '--unset-all', key]);
    } catch {}
  }
  // 取り出したときの改行の扱いを、配布先の git(同梱の MinGit)でも同じになるよう固定する
  // (違うと、入れた直後から全ファイルが「変更あり」扱いになり、更新を取り込めない)
  let autocrlf = 'false';
  try {
    autocrlf = git(app, ['config', '--get', 'core.autocrlf']) || 'false';
  } catch {}
  git(app, ['config', 'core.autocrlf', autocrlf]);
  const cfg = fs.readFileSync(path.join(app, '.git', 'config'), 'utf8');
  if (/AUTHORIZATION|extraheader|token/i.test(cfg)) {
    throw new Error('配布用フォルダの .git/config に認証情報が残っています');
  }
  log('依存パッケージを取り込み(npm ci --omit=dev)');
  run('npm', ['ci', '--omit=dev', '--no-fund', '--no-audit'], { cwd: app });
  // 自動更新(git pull)で変更を取り込めるよう、追跡しているファイルは消さずに残す
  // (以前は test/.github を消していたため、更新でそれらが変わると取り込みに失敗していた)
  // Windows の git clone は .git を「隠しフォルダ」にする。Inno Setup はワイルドカードで隠しファイルを
  // 飛ばすため、そのままだとインストール先に .git が入らず自動更新できなかった
  if (process.platform === 'win32') run('attrib', ['-h', path.join(app, '.git')], { shell: false });
}

function bundleRuntime() {
  const tools = path.join(app, 'tools');
  fs.mkdirSync(tools, { recursive: true });
  // 展開は配布用フォルダの隣で行う(別ドライブの一時フォルダからの移動で失敗しないように)
  const tmp = fs.mkdtempSync(path.join(stage, 'rt-'));
  // Node.js(公式の zip 配布。node.exe と同梱の npm が入っている)
  const nodeZip = path.join(tmp, 'node.zip');
  download(`https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-win-x64.zip`, nodeZip);
  extractZip(nodeZip, tmp);
  fs.cpSync(path.join(tmp, `node-v${NODE_VERSION}-win-x64`), path.join(tools, 'node'), { recursive: true });
  // MinGit(Git for Windows の最小構成。自動更新の git pull 用)
  const gitZip = path.join(tmp, 'mingit.zip');
  download(
    `https://github.com/git-for-windows/git/releases/download/v${MINGIT_VERSION}.windows.1/MinGit-${MINGIT_VERSION}-64-bit.zip`,
    gitZip
  );
  extractZip(gitZip, path.join(tools, 'git'));
  fs.rmSync(tmp, { recursive: true, force: true });
  log(`同梱: Node.js v${NODE_VERSION}, MinGit ${MINGIT_VERSION}`);
}

// ---- 電子署名
const SIGN_CMD = (process.env.MAILAPP_SIGN_CMD || '').trim();

// 署名の無い実行ファイル・DLL の一覧(Windows に聞く)
function unsignedBinaries(dir) {
  // 調べられなかったときに「署名の無いものは 0 個」と取り違えないよう、失敗はそのまま失敗にする
  const ps =
    `$ErrorActionPreference = 'Stop'; ` +
    `Get-ChildItem -LiteralPath '${dir.replace(/'/g, "''")}' -Recurse -File | ` +
    // 拡張子はここで絞る(Windows PowerShell では -LiteralPath と -Include を併せると絞り込みが効かず、
    // .js や .ps1 まで署名の対象になってしまう)
    `Where-Object { $_.Extension -in '.exe', '.dll' } | ` +
    `Where-Object { (Get-AuthenticodeSignature -LiteralPath $_.FullName).Status -eq 'NotSigned' } | ForEach-Object { $_.FullName }`;
  // PowerShell 7 から呼ばれると、その部品置き場(PSModulePath)を引き継いで Windows PowerShell の部品を読めなくなる。外しておく
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (k.toLowerCase() === 'psmodulepath') delete env[k];
  const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env });
  return out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
}

// 同梱の Node.js / Git のうち、署名の無い実行ファイル・DLL に署名する
// (配布元の署名があるものはそのまま。tools/ は git の管理外なので、自動更新の妨げにならない)
function signBundledBinaries() {
  if (!SIGN_CMD || process.platform !== 'win32') return;
  const tools = path.join(app, 'tools');
  if (!fs.existsSync(tools)) return;
  const files = unsignedBinaries(tools);
  log(`署名: 同梱の部品のうち署名の無いもの ${files.length} 個に署名します`);
  // コマンドの長さの上限(約 8000 文字)に収まるよう、少しずつまとめて渡す
  for (let i = 0; i < files.length; i += 15) {
    const batch = files.slice(i, i + 15).map((f) => `"${f}"`).join(' ');
    const r = spawnSync(SIGN_CMD.replace('{file}', () => batch), { stdio: ['ignore', 'ignore', 'inherit'], shell: true });
    if (r.status !== 0) throw new Error(`同梱の部品に署名できませんでした (${r.status})`);
  }
  const left = unsignedBinaries(tools);
  if (left.length) throw new Error(`署名したはずの部品に署名がありません: ${left.slice(0, 5).join(', ')}`);
}

// Inno Setup に渡す署名の指定。インストーラー本体・アンインストーラー・一時コピーに署名される
// (Inno Setup の書き方: $f = 対象ファイル、$q = 引用符、$$ = $)
function isccSignArgs() {
  if (!SIGN_CMD) return [];
  if (!SIGN_CMD.includes('{file}')) throw new Error('MAILAPP_SIGN_CMD に {file} がありません');
  const cmd = SIGN_CMD.replace(/\$/g, '$$$$').replace(/"/g, '$q').replace('{file}', () => '$f');
  return [`/Smailappsign=${cmd}`, '/DSignToolName=mailappsign'];
}

function findIscc() {
  const candidates = [
    process.env.ISCC,
    'C:\\Program Files (x86)\\Inno Setup 6\\ISCC.exe',
    'C:\\Program Files\\Inno Setup 6\\ISCC.exe',
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p)) || null;
}

function buildInstaller() {
  const iscc = findIscc();
  if (process.platform !== 'win32' || !iscc) {
    log('Inno Setup(ISCC.exe)が見つからないため、配布用フォルダの作成までで終わります');
    log('Windows で Inno Setup 6 を入れてから、もう一度このスクリプトを実行してください');
    return null;
  }
  signBundledBinaries();
  if (SIGN_CMD) log('署名: インストーラー・アンインストーラーに署名します');
  run(iscc, [...isccSignArgs(), `/DAppVersion=${version}`, `/DStageDir=${app}`, `/O${dist}`, path.join(root, 'installer', 'MailApp.iss')], { shell: false });
  const out = path.join(dist, `MailApp-Setup-${version}.exe`);
  if (!fs.existsSync(out)) throw new Error('インストーラーが作られませんでした');
  log(`完成: ${out} (${Math.round(fs.statSync(out).size / 1024 / 1024)} MB)`);
  writeManifest(out);
  return out;
}

// アプリ内からの更新(lib/installer-update.js)用に、決まった名前の写しと、その情報(版・大きさ・SHA-256)を作る。
// リリースには「版の入った名前」「決まった名前」「情報」の 3 つを付ける。アプリは先に情報を見て、
// 新しい版のときだけ決まった名前のインストーラーを取り、SHA-256 が合うことを確かめてから動かす。
// 職員用のブランチ(org-presets.json がある)は名前を MailApp-Staff-Setup にする
function writeManifest(out) {
  const base = fs.existsSync(path.join(root, 'org-presets.json')) ? 'MailApp-Staff-Setup' : 'MailApp-Setup';
  const fixed = path.join(dist, `${base}.exe`);
  fs.copyFileSync(out, fixed);
  const buf = fs.readFileSync(fixed);
  const manifest = { version, size: buf.length, sha256: require('crypto').createHash('sha256').update(buf).digest('hex') };
  fs.writeFileSync(path.join(dist, `${base}.json`), JSON.stringify(manifest) + '\n');
  log(`アプリ内更新用: ${base}.exe / ${base}.json (sha256 ${manifest.sha256.slice(0, 12)}…)`);
}

(function main() {
  stageApp();
  if (!args.has('--no-runtime')) bundleRuntime();
  if (args.has('--stage-only')) {
    log(`配布用フォルダ: ${app}`);
    return;
  }
  buildInstaller();
})();
