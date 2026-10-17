// 最小限の POP3 クライアント (USER/PASS, STAT, UIDL, RETR, DELE, QUIT)
// GMOサーバー等の POP3 のみ提供のメールサーバー向け。
// secure: true なら POP3S (995等)、false なら平文 (110等)。

const net = require('net');
const tls = require('tls');

class Pop3Client {
  constructor({ host, port, secure = true, user, pass, timeout = 30000 }) {
    this.opts = { host, port, secure, user, pass, timeout };
    this.buffer = Buffer.alloc(0);
    this.pending = null;
    this.connected = false;
  }

  connect() {
    return new Promise((resolve, reject) => {
      const { host, port, secure, timeout } = this.opts;
      this.socket = secure
        ? tls.connect({ host, port, servername: host })
        : net.connect({ host, port });
      this.socket.setTimeout(timeout, () => {
        this.socket.destroy(new Error('POP3接続がタイムアウトしました'));
      });
      this.socket.on('error', (err) => {
        const p = this.pending;
        this.pending = null;
        if (p) p.reject(err);
        else if (!this.connected) reject(err);
      });
      this.socket.on('data', (d) => {
        this.buffer = Buffer.concat([this.buffer, d]);
        this.tryParse();
      });
      // サーバーからの greeting を最初の応答として待つ
      this.pending = {
        multiline: false,
        resolve: () => {
          this.connected = true;
          resolve();
        },
        reject,
      };
    });
  }

  tryParse() {
    if (!this.pending) return;
    const p = this.pending;
    const headEnd = this.buffer.indexOf('\r\n');
    if (headEnd === -1) return;
    const first = this.buffer.slice(0, headEnd).toString('utf8');

    if (first.startsWith('-ERR') || !p.multiline) {
      this.buffer = this.buffer.slice(headEnd + 2);
      this.pending = null;
      if (first.startsWith('+OK')) p.resolve({ line: first });
      else p.reject(new Error(first.replace(/^-ERR\s*/, '') || 'POP3エラー'));
      return;
    }
    // マルチライン: +OK ... のあと本文、\r\n.\r\n で終端
    const termIdx = this.buffer.indexOf('\r\n.\r\n', headEnd);
    if (termIdx === -1) return;
    const body = this.buffer.slice(headEnd + 2, termIdx);
    this.buffer = this.buffer.slice(termIdx + 5);
    this.pending = null;
    // 行頭の ".." → "." (byte-stuffing の解除)
    const unstuffed = body
      .toString('binary')
      .split('\r\n')
      .map((l) => (l.startsWith('..') ? l.slice(1) : l))
      .join('\r\n');
    p.resolve({ line: first, body: Buffer.from(unstuffed, 'binary') });
  }

  command(cmd, multiline = false) {
    return new Promise((resolve, reject) => {
      if (this.pending) return reject(new Error('POP3コマンドの多重実行'));
      this.pending = { resolve, reject, multiline };
      this.socket.write(cmd + '\r\n');
      this.tryParse();
    });
  }

  async login() {
    await this.command('USER ' + this.opts.user);
    await this.command('PASS ' + this.opts.pass);
  }

  // [{num, uid}] を返す
  async uidl() {
    const r = await this.command('UIDL', true);
    return r.body
      .toString('utf8')
      .split('\r\n')
      .filter(Boolean)
      .map((l) => {
        const [num, uid] = l.trim().split(/\s+/);
        return { num: Number(num), uid };
      });
  }

  async retr(num) {
    const r = await this.command('RETR ' + num, true);
    return r.body;
  }

  // ヘッダーだけ取り出す(本文を落とさずに Message-ID などを調べる)
  async top(num, lines = 0) {
    const r = await this.command(`TOP ${num} ${lines}`, true);
    return r.body;
  }

  async dele(num) {
    await this.command('DELE ' + num);
  }

  async quit() {
    try {
      await this.command('QUIT');
    } catch {}
    this.socket.destroy();
  }
}

module.exports = { Pop3Client };
