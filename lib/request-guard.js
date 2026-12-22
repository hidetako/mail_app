// ほかの Web サイトから、このアプリの窓口(localhost)に触れないようにする。
//
// 本体は PIN なしで localhost で待ち受けるため、ブラウザで開いたよその Web サイトが、次の方法で触ろうとしうる:
//  - 自分のドメイン名の行き先を 127.0.0.1 に付け替えて、同じサイトのふりをしてメールを読む(DNS リバインディング)
//    → 宛名(Host)が localhost・IP アドレス・PC の名前のどれでもなければ断る
//  - よそのページから、このアプリの窓口へ直接送る → 送り元(Origin / Sec-Fetch-Site)がこのアプリでなければ断る
// 起動スクリプトや curl など、ブラウザ以外からの呼び出しには送り元が付かないので、影響しない。
const net = require('net');
const os = require('os');

function hostName(host) {
  const h = String(host || '').trim().toLowerCase();
  const v6 = h.match(/^\[([^\]]+)\](?::\d+)?$/);
  if (v6) return v6[1];
  return h.replace(/:\d+$/, '').replace(/\.$/, '');
}

function isOwnHost(host, extra = []) {
  const name = hostName(host);
  if (!name) return true; // (ブラウザは必ず付ける)
  if (net.isIP(name)) return true; // IP アドレスは付け替えられない
  if (name === 'localhost' || name.endsWith('.localhost') || name.endsWith('.local')) return true;
  if (!name.includes('.')) return true; // 院内の PC の名前(公開のドメイン名には必ず「.」が入る)
  return name === os.hostname().toLowerCase() || extra.includes(name);
}

const OAUTH_CALLBACK = /^\/api\/oauth\/[a-z]+\/callback$/;

function requestGuard({ pin = false, allowedHosts = '' } = {}) {
  const extra = String(allowedHosts).split(',').map((h) => hostName(h)).filter(Boolean);
  return (req, res, next) => {
    // (PIN を使う LAN 公開では、別のドメイン名のページにはログインの印が付かないので、宛名は問わない)
    if (!pin && !isOwnHost(req.headers.host, extra)) {
      return res.status(403).type('text').send('このアドレスからは開けません。http://localhost で開いてください');
    }
    if (!req.path.startsWith('/api/') || OAUTH_CALLBACK.test(req.path)) return next();
    const origin = req.headers.origin;
    if (origin) {
      let from = '';
      try {
        from = new URL(origin).host.toLowerCase();
      } catch {}
      const mine = [req.headers.host, req.headers['x-forwarded-host']].map((h) => String(h || '').toLowerCase());
      if (!from || !mine.includes(from)) return res.status(403).json({ error: 'ほかのサイトからの操作は受け付けません' });
    } else if (req.headers['sec-fetch-site'] === 'cross-site') {
      return res.status(403).json({ error: 'ほかのサイトからの操作は受け付けません' });
    }
    next();
  };
}

module.exports = { requestGuard, isOwnHost };
