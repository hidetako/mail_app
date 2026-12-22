// 危険なメールの見分け(なりすまし・行き先を偽ったリンク・危険な添付)。
// 画面(app.js)と Node(テスト)の両方から使う。外部とは一切通信せず、メールの中身だけで判断する。
//
// 考え方:
//  - 「危険(danger)」は、まず間違いなく害のあるもの(プログラムの添付、表示名に別のアドレスを書いた差出人 など)
//  - 「注意(warn)」は、正しいメールでも起こるが、詐欺でよく使われるもの(表示と行き先が違うリンク など)
//  - 何度も出ると読まれなくなるので、根拠がはっきりしているものだけを出す。理由は具体的な値(アドレスや行き先)を添える
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.MailRisk = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // だれでも作れるメール(フリーメール)。組織を名乗るメールの返信先がここだと、なりすましを疑う
  const FREE_MAIL = new Set([
    'gmail.com', 'googlemail.com', 'yahoo.co.jp', 'yahoo.com', 'ymail.com', 'outlook.com', 'outlook.jp',
    'hotmail.com', 'hotmail.co.jp', 'live.com', 'live.jp', 'msn.com', 'icloud.com', 'me.com', 'mac.com',
    'aol.com', 'proton.me', 'protonmail.com', 'gmx.com', 'mail.com', 'mail.ru', 'yandex.com', 'yandex.ru',
    'qq.com', '163.com', '126.com', 'zoho.com',
  ]);

  // 開くとプログラムが動く種類(Windows でそのまま実行されるもの・スクリプト・ショートカット)
  const EXE_EXT = new Set([
    'exe', 'scr', 'com', 'pif', 'bat', 'cmd', 'msi', 'msp', 'mst', 'cpl', 'dll', 'jar', 'js', 'jse', 'vbs', 'vbe',
    'wsf', 'wsh', 'hta', 'ps1', 'psm1', 'lnk', 'url', 'reg', 'scf', 'inf', 'gadget', 'application', 'appx',
    'msix', 'appinstaller', 'chm', 'hlp', 'sct', 'ws', 'cab',
  ]);
  // マクロ(自動で動く処理)を入れられる Office の文書
  const MACRO_EXT = new Set(['docm', 'dotm', 'xlsm', 'xltm', 'xlam', 'xlsb', 'pptm', 'potm', 'ppam', 'ppsm']);
  // ブラウザで開く種類(偽のログイン画面を出すのに使われる)
  const HTML_EXT = new Set(['html', 'htm', 'shtml', 'xhtml', 'xht', 'mht', 'mhtml', 'svg']);
  // 中身をウイルス検査が見にくい入れ物(ディスクの写し・OneNote など)
  const BOX_EXT = new Set(['iso', 'img', 'vhd', 'vhdx', 'one', 'onepkg', 'ace', 'arj']);
  const EXE_TYPES = /^application\/(x-msdownload|x-dosexec|x-msdos-program|x-ms-installer|hta|x-ms-shortcut|x-bat|x-sh|java-archive|x-msi)\b/i;

  // 国ごとの「co」「ne」などの区切り(example.co.jp のように 3 つ目までが 1 つの組織を表す)
  const SECOND_LEVEL = new Set(['co', 'com', 'ne', 'net', 'or', 'org', 'ac', 'ad', 'ed', 'edu', 'go', 'gov', 'gr', 'lg', 'mil', 'nom', 'ltd', 'plc', 'sch']);

  const lower = (s) => String(s || '').trim().toLowerCase();

  // "名前 <a@b>" や "a@b" から、名前とアドレスを取り出す
  function parseAddress(text) {
    const t = String(text || '').trim();
    const m = t.match(/^(.*)<\s*([^<>\s]+@[^<>\s]+)\s*>\s*$/);
    if (m) return { name: m[1].trim().replace(/^["']+|["']+$/g, '').trim(), address: lower(m[2]) };
    const bare = t.match(/[^\s<>"',;]+@[^\s<>"',;]+/);
    return { name: '', address: bare ? lower(bare[0]) : '' };
  }
  const domainOf = (address) => lower(String(address || '').split('@').pop());
  const isIp = (host) => /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || /^\[?[0-9a-f:]+\]?$/i.test(host) && host.includes(':');

  // その組織を表す部分(mail.example.co.jp → example.co.jp)。公開されている正式な一覧は持たず、よくある形で判断する
  function orgDomain(host) {
    const h = lower(host).replace(/\.$/, '');
    if (!h || isIp(h)) return h;
    const p = h.split('.');
    if (p.length <= 2) return h;
    const tld = p[p.length - 1];
    const keep = tld.length === 2 && SECOND_LEVEL.has(p[p.length - 2]) ? 3 : 2;
    return p.slice(-keep).join('.');
  }
  const sameOrg = (a, b) => Boolean(a) && Boolean(b) && orgDomain(a) === orgDomain(b);

  // 受信したメールサーバーが付けた「差出人の確認の結果」(Authentication-Results)を読む。
  // 見るのは「失敗」だけ(「成功」は送る側が偽って書けるので、信用の根拠にはしない)
  function parseAuthResults(text) {
    const t = lower(text);
    const pick = (key) => {
      const m = t.match(new RegExp(`(?:^|[;\\s])${key}\\s*=\\s*([a-z]+)`));
      return m ? m[1] : '';
    };
    return { dmarc: pick('dmarc'), spf: pick('spf'), dkim: pick('dkim') };
  }

  // ---- 差出人 ----
  // opts: { from, replyTo, authResults, receivedSpf, ownDomains: [自分のアカウントのドメイン], knownSender: アドレス帳にある相手か }
  function checkSender(opts) {
    const out = [];
    const from = parseAddress(opts.from);
    if (!from.address) return out;
    const fromDomain = domainOf(from.address);

    // 表示名に、実際とは別のアドレスが書いてある("support@bank.co.jp" <x@evil.example>)
    const inName = from.name.match(/[\w.+-]+@([\w-]+\.)+[a-z]{2,}/i);
    if (inName && !sameOrg(domainOf(inName[0]), fromDomain)) {
      out.push({
        level: 'danger',
        code: 'name-spoof',
        text: `差出人の名前に「${inName[0]}」と書かれていますが、実際のアドレスは ${from.address} です(なりすましによく使われる手口です)`,
      });
    } else if (!opts.knownSender) {
      // 表示名に、実際とは別の組織のドメインが書いてある("Amazon.co.jp" <x@evil.example>)
      const dom = from.name.match(/\b((?:[a-z0-9-]+\.)+(?:co\.jp|ne\.jp|or\.jp|go\.jp|ac\.jp|lg\.jp|com|net|org|jp))\b/i);
      if (dom && !sameOrg(dom[1], fromDomain)) {
        out.push({
          level: 'warn',
          code: 'name-domain',
          text: `差出人の名前には「${dom[1]}」とありますが、実際のアドレスは ${from.address} です`,
        });
      }
    }

    if (/(^|\.)xn--/.test(fromDomain)) {
      out.push({ level: 'warn', code: 'idn-sender', text: `差出人のドメイン(${fromDomain})は、別の文字に見せかけられる特殊な表記です` });
    }

    // 受信サーバーによる差出人の確認の結果
    const auth = parseAuthResults(opts.authResults);
    const spf = auth.spf || (lower(opts.receivedSpf).match(/^([a-z]+)/) || [])[1] || '';
    const own = (opts.ownDomains || []).map(lower).filter((d) => d && !FREE_MAIL.has(d));
    const fromOwn = own.some((d) => sameOrg(d, fromDomain));
    const failed = auth.dmarc === 'fail' || (spf === 'fail' && auth.dkim !== 'pass');
    const doubtful = failed || (spf === 'softfail' && auth.dkim !== 'pass');
    if (fromOwn && doubtful) {
      out.push({
        level: 'danger',
        code: 'own-spoof',
        text: `自分たちと同じドメイン(${fromDomain})からのメールに見えますが、受信サーバーは本物と確認できていません(内部の人を装ったなりすましの可能性が高いです)`,
      });
    } else if (auth.dmarc === 'fail') {
      out.push({ level: 'warn', code: 'dmarc-fail', text: `受信サーバーは、このメールが本当に ${fromDomain} から送られたものと確認できていません(なりすましの可能性があります)` });
    } else if (failed && !opts.knownSender) {
      out.push({ level: 'warn', code: 'spf-fail', text: `このメールは、${fromDomain} が認めていないサーバーから送られています(なりすましの可能性があります)` });
    }

    // 組織を名乗っているのに、返信先がだれでも作れるフリーメール
    const reply = parseAddress(opts.replyTo);
    if (reply.address && !opts.knownSender) {
      const replyDomain = domainOf(reply.address);
      if (!sameOrg(replyDomain, fromDomain) && FREE_MAIL.has(replyDomain) && !FREE_MAIL.has(fromDomain)) {
        out.push({ level: 'warn', code: 'replyto-free', text: `返信すると、差出人(${from.address})ではなく ${reply.address} に届きます` });
      }
    }
    return out;
  }

  // ---- 添付(名前と種類から) ----
  const extOf = (name) => {
    const m = String(name || '').trim().replace(/[.\s]+$/, '').match(/\.([^.\\/\s]+)$/);
    return m ? m[1].toLowerCase() : '';
  };
  function checkAttachment(att) {
    const name = String(att?.filename || '');
    const shown = name.replace(/[\u202a-\u202e\u2066-\u2069]/g, '');
    const ext = extOf(shown);
    // 文字の向きを変える記号で、拡張子を別のものに見せかけている(例: "report‮fdp.exe" が "reportexe.pdf" に見える)
    if (/[\u202a-\u202e\u2066-\u2069]/.test(name)) {
      return { level: 'danger', code: 'att-rlo', text: `添付「${shown}」は、名前に細工がしてあり、ファイルの種類を偽っています` };
    }
    if (EXE_EXT.has(ext)) {
      const fake = /\.(pdf|docx?|xlsx?|pptx?|jpe?g|png|gif|txt|csv|zip)\s*\.[^.]+$/i.test(shown);
      return {
        level: 'danger',
        code: fake ? 'att-double' : 'att-exe',
        text: fake
          ? `添付「${shown}」は、文書に見せかけたプログラム(.${ext})です。開くとウイルスに感染するおそれがあります`
          : `添付「${shown}」はプログラム(.${ext})です。開くとウイルスに感染するおそれがあります`,
      };
    }
    if (EXE_TYPES.test(String(att?.contentType || ''))) {
      return { level: 'danger', code: 'att-type', text: `添付「${shown || '無題'}」は、中身がプログラムとして送られています。開くとウイルスに感染するおそれがあります` };
    }
    if (MACRO_EXT.has(ext)) {
      return { level: 'warn', code: 'att-macro', text: `添付「${shown}」はマクロ(自動で動く処理)を含められる文書です。開いても「コンテンツの有効化」は押さないでください` };
    }
    if (HTML_EXT.has(ext)) {
      return { level: 'warn', code: 'att-html', text: `添付「${shown}」はブラウザで開く種類のファイルです。偽のログイン画面が出ることがあります` };
    }
    if (BOX_EXT.has(ext)) {
      return { level: 'warn', code: 'att-box', text: `添付「${shown}」は、ウイルス検査をすり抜けるのに使われることがある種類のファイルです` };
    }
    return null;
  }

  // ---- 添付(受け取った中身から)。bytes は Uint8Array か Buffer ----
  // 名前は無害でも中身がプログラムのもの、ZIP の中のプログラム、パスワード付き ZIP を見つける
  function checkAttachmentBytes(bytes, filename) {
    if (!bytes || bytes.length < 4) return null;
    const shown = String(filename || '添付ファイル');
    const ext = extOf(shown);
    if (bytes[0] === 0x4d && bytes[1] === 0x5a && !EXE_EXT.has(ext)) {
      return { level: 'danger', code: 'att-disguised', text: `「${shown}」は、名前とは違って中身が Windows のプログラムです。開くとウイルスに感染するおそれがあります` };
    }
    if (bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05) && !/^(docx|xlsx|pptx|docm|xlsm|pptm|odt|ods|odp|jar|apk|epub)$/.test(ext)) {
      const zip = readZipNames(bytes);
      const bad = zip.names.filter((n) => EXE_EXT.has(extOf(n)));
      if (bad.length) {
        return { level: 'danger', code: 'zip-exe', text: `「${shown}」の中に、プログラム(${bad.slice(0, 3).join('、')})が入っています。開くとウイルスに感染するおそれがあります` };
      }
      const macro = zip.names.filter((n) => MACRO_EXT.has(extOf(n)));
      if (zip.encrypted) {
        return { level: 'warn', code: 'zip-encrypted', text: `「${shown}」はパスワード付きの ZIP です。中身はウイルス検査を受けていません。送り主に心当たりがなければ開かないでください` };
      }
      if (macro.length) {
        return { level: 'warn', code: 'zip-macro', text: `「${shown}」の中に、マクロを含められる文書(${macro.slice(0, 3).join('、')})が入っています。開いても「コンテンツの有効化」は押さないでください` };
      }
    }
    return null;
  }

  // ZIP の中のファイル名と、パスワード付きかどうか(中身は展開しない。名前は暗号化されないので読める)
  function readZipNames(bytes) {
    const out = { names: [], encrypted: false };
    const u16 = (o) => bytes[o] | (bytes[o + 1] << 8);
    const u32 = (o) => (bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16) | (bytes[o + 3] << 24)) >>> 0;
    const nameAt = (o, len) => {
      let s = '';
      for (let i = 0; i < len && o + i < bytes.length; i++) s += String.fromCharCode(bytes[o + i]);
      return s;
    };
    // 末尾の目次(中央ディレクトリ)を探す。見つからなければ、先頭から順に各ファイルの見出しを読む
    let eocd = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 66000); i--) {
      if (bytes[i] === 0x50 && bytes[i + 1] === 0x4b && bytes[i + 2] === 0x05 && bytes[i + 3] === 0x06) {
        eocd = i;
        break;
      }
    }
    if (eocd >= 0) {
      let o = u32(eocd + 16);
      const count = u16(eocd + 10);
      for (let n = 0; n < count && o + 46 <= bytes.length && n < 5000; n++) {
        if (u32(o) !== 0x02014b50) break;
        if (u16(o + 8) & 1) out.encrypted = true;
        const len = u16(o + 28);
        out.names.push(nameAt(o + 46, len));
        o += 46 + len + u16(o + 30) + u16(o + 32);
      }
      if (out.names.length) return out;
    }
    let o = 0;
    for (let n = 0; n < 5000 && o + 30 <= bytes.length; n++) {
      if (u32(o) !== 0x04034b50) break;
      const flags = u16(o + 6);
      if (flags & 1) out.encrypted = true;
      const len = u16(o + 26);
      out.names.push(nameAt(o + 30, len));
      if (flags & 8) break; // 大きさが後ろに書かれる形式は、次の見出しの位置が分からない
      o += 30 + len + u16(o + 28) + u32(o + 18);
    }
    return out;
  }

  // ---- リンク ----
  // href: 行き先 / text: メールに表示されている文字。問題があれば { level, code, host, shown, text, block } を返す
  function checkLink(href, text) {
    const raw = String(href || '').trim();
    if (!raw || raw.startsWith('#') || /^(mailto|tel):/i.test(raw)) return null;
    if (/^(javascript|vbscript|data|file|ms-[a-z-]+|search-ms):/i.test(raw)) {
      return { level: 'danger', code: 'link-scheme', block: true, host: '', text: 'このメールには、Web ページではない特殊なリンクがあります(開くとプログラムが動くことがあります)' };
    }
    let url;
    try {
      url = new URL(raw);
    } catch {
      return null;
    }
    if (!/^https?:$/.test(url.protocol)) return null;
    const host = url.hostname.toLowerCase();
    if (url.username) {
      return { level: 'danger', code: 'link-userinfo', host, shown: url.username, text: `「${url.username}」に見せかけて、実際は ${host} に行くリンクがあります` };
    }
    // 表示が URL やドメインなのに、行き先が別の組織
    const shownText = String(text || '').trim().replace(/[\u200b-\u200f\u2060]/g, '');
    const m =
      shownText.match(/^(?:https?:\/\/)([^\s\/?#:@]+)/i) ||
      shownText.match(/^(www\.[^\s\/?#:@]+)/i) ||
      shownText.match(/^((?:[a-z0-9-]+\.)+(?:co\.jp|ne\.jp|or\.jp|go\.jp|ac\.jp|lg\.jp|com|net|org|jp|info|biz|io))(?:[\/?#]\S*)?$/i);
    if (m) {
      const shown = m[1].toLowerCase().replace(/[.,)]+$/, '');
      if (shown.includes('.') && !sameOrg(shown, host)) {
        return { level: 'warn', code: 'link-mismatch', host, shown, text: `表示は「${shown}」なのに、実際は ${host} に行くリンクがあります` };
      }
    }
    if (isIp(host)) return { level: 'warn', code: 'link-ip', host, text: `名前のない接続先(${host})に行くリンクがあります` };
    if (/(^|\.)xn--/.test(host)) return { level: 'warn', code: 'link-idn', host, text: `別の文字に見せかけられる特殊な表記のリンク(${host})があります` };
    return null;
  }

  // HTML からリンクを取り出す(画面では DOMParser を使う。これは Node 用の簡易版)
  function extractLinks(html) {
    const out = [];
    const re = /<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a\s*>/gi;
    const decode = (s) =>
      String(s || '')
        .replace(/<[^>]*>/g, '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
        .replace(/\s+/g, ' ')
        .trim();
    let m;
    while ((m = re.exec(String(html || ''))) && out.length < 2000) {
      out.push({ href: decode(m[1] ?? m[2] ?? m[3] ?? ''), text: decode(m[4]) });
    }
    return out;
  }

  // ---- まとめ ----
  // msg: { from, replyTo, authResults, receivedSpf, attachments, html }
  // opts: { ownDomains, knownSender, links: [{href, text}](省くと html から取り出す), passwordForm: HTML に暗証の入力欄があるか }
  function analyze(msg, opts = {}) {
    const reasons = [];
    const seen = new Set();
    const add = (r) => {
      if (!r) return;
      const key = `${r.code}|${r.host || ''}|${r.shown || ''}|${r.text}`;
      if (seen.has(key)) return;
      seen.add(key);
      reasons.push({ level: r.level, code: r.code, text: r.text });
    };
    for (const r of checkSender({ from: msg.from, replyTo: msg.replyTo, authResults: msg.authResults, receivedSpf: msg.receivedSpf, ownDomains: opts.ownDomains, knownSender: opts.knownSender })) add(r);
    const links = opts.links || extractLinks(msg.html);
    const perCode = {};
    for (const l of links) {
      const r = checkLink(l.href, l.text);
      if (!r) continue;
      perCode[r.code] = (perCode[r.code] || 0) + 1;
      if (perCode[r.code] <= 2) add(r); // 同じ種類は 2 つまで(一覧を長くしない)
    }
    const hasForm = opts.passwordForm !== undefined ? opts.passwordForm : /<input\b[^>]*\btype\s*=\s*["']?password/i.test(String(msg.html || ''));
    if (hasForm) add({ level: 'warn', code: 'password-form', text: 'メールの中に、パスワードを入力させる欄があります(正しい会社は、メールの中でパスワードを聞きません)' });
    for (const a of msg.attachments || []) add(checkAttachment(a));
    const level = reasons.some((r) => r.level === 'danger') ? 'danger' : reasons.length ? 'warn' : '';
    reasons.sort((a, b) => (a.level === b.level ? 0 : a.level === 'danger' ? -1 : 1));
    return { level, reasons };
  }

  return { analyze, checkSender, checkAttachment, checkAttachmentBytes, checkLink, extractLinks, parseAddress, parseAuthResults, orgDomain, readZipNames, extOf, FREE_MAIL };
});
