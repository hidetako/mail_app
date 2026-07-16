// シンプル同期メールアプリ - サーバー
//
// メールの実体と状態(既読/削除/送信済み)はすべて IMAP/SMTP サーバー側に
// 保存されるため、複数の PC から同じアカウントを設定するだけで同期されます。

const express = require('express');
const fs = require('fs');
const path = require('path');
const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const nodemailer = require('nodemailer');

const PORT = process.env.PORT || 3000;
const CONFIG_PATH = path.join(__dirname, 'config.json');

const app = express();
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ---- 設定の読み書き ----

function loadConfig() {
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch {
    return null;
  }
}

function saveConfig(config) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), { mode: 0o600 });
}

// ---- IMAP 接続 ----

function createImapClient(config) {
  return new ImapFlow({
    host: config.imap.host,
    port: config.imap.port,
    secure: config.imap.secure !== false,
    auth: { user: config.user, pass: config.pass },
    logger: false,
  });
}

// リクエストごとに接続を張り、必ず閉じる
async function withImap(fn) {
  const config = loadConfig();
  if (!config) {
    const err = new Error('アカウントが未設定です');
    err.status = 400;
    throw err;
  }
  const client = createImapClient(config);
  await client.connect();
  try {
    return await fn(client, config);
  } finally {
    await client.logout().catch(() => {});
  }
}

function addressToText(addr) {
  if (!addr || !addr.length) return '';
  return addr
    .map((a) => (a.name ? `${a.name} <${a.address}>` : a.address))
    .join(', ');
}

// ---- API ----

// 設定状態の取得(パスワードは返さない)
app.get('/api/config', (req, res) => {
  const config = loadConfig();
  if (!config) return res.json({ configured: false });
  res.json({
    configured: true,
    user: config.user,
    imap: { host: config.imap.host, port: config.imap.port },
    smtp: { host: config.smtp.host, port: config.smtp.port },
  });
});

// 設定の保存(保存前に IMAP 接続テスト)
app.post('/api/config', async (req, res) => {
  const { user, pass, imap, smtp } = req.body || {};
  if (!user || !pass || !imap?.host || !smtp?.host) {
    return res.status(400).json({ error: 'メールアドレス・パスワード・IMAP/SMTPホストは必須です' });
  }
  const config = {
    user,
    pass,
    imap: { host: imap.host, port: Number(imap.port) || 993, secure: true },
    smtp: { host: smtp.host, port: Number(smtp.port) || 465, secure: Number(smtp.port) !== 587 },
  };
  const client = createImapClient(config);
  try {
    await client.connect();
    await client.logout().catch(() => {});
  } catch (err) {
    return res.status(400).json({ error: `IMAPサーバーに接続できませんでした: ${err.message}` });
  }
  saveConfig(config);
  res.json({ ok: true });
});

// メールボックス一覧
app.get('/api/mailboxes', async (req, res, next) => {
  try {
    const boxes = await withImap(async (client) => {
      const list = await client.list();
      return list
        .filter((b) => !b.flags?.has('\\Noselect'))
        .map((b) => ({
          path: b.path,
          name: b.name,
          specialUse: b.specialUse || null,
        }));
    });
    res.json(boxes);
  } catch (err) {
    next(err);
  }
});

// メール一覧(新しい順・ページング)
app.get('/api/messages', async (req, res, next) => {
  const mailbox = req.query.mailbox || 'INBOX';
  const page = Math.max(1, Number(req.query.page) || 1);
  const pageSize = 30;
  try {
    const result = await withImap(async (client) => {
      const lock = await client.getMailboxLock(mailbox);
      try {
        const total = client.mailbox.exists;
        if (total === 0) return { total: 0, page, pageSize, messages: [] };
        // シーケンス番号は 1 が最古なので、末尾からページ分を切り出す
        const end = total - (page - 1) * pageSize;
        const start = Math.max(1, end - pageSize + 1);
        if (end < 1) return { total, page, pageSize, messages: [] };
        const messages = [];
        for await (const msg of client.fetch(`${start}:${end}`, {
          uid: true,
          envelope: true,
          flags: true,
        })) {
          messages.push({
            uid: msg.uid,
            subject: msg.envelope.subject || '(件名なし)',
            from: addressToText(msg.envelope.from),
            to: addressToText(msg.envelope.to),
            date: msg.envelope.date,
            seen: msg.flags.has('\\Seen'),
          });
        }
        messages.sort((a, b) => new Date(b.date) - new Date(a.date));
        return { total, page, pageSize, messages };
      } finally {
        lock.release();
      }
    });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// メール本文の取得(開くと既読になり、他の PC にも反映される)
app.get('/api/messages/:uid', async (req, res, next) => {
  const mailbox = req.query.mailbox || 'INBOX';
  const uid = Number(req.params.uid);
  try {
    const message = await withImap(async (client) => {
      const lock = await client.getMailboxLock(mailbox);
      try {
        const raw = await client.download(String(uid), undefined, { uid: true });
        if (!raw?.content) {
          const err = new Error('メールが見つかりません');
          err.status = 404;
          throw err;
        }
        const parsed = await simpleParser(raw.content);
        await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
        return {
          uid,
          subject: parsed.subject || '(件名なし)',
          from: parsed.from?.text || '',
          to: parsed.to?.text || '',
          date: parsed.date,
          text: parsed.text || '',
          html: parsed.html || null,
          attachments: (parsed.attachments || []).map((a) => ({
            filename: a.filename,
            size: a.size,
          })),
        };
      } finally {
        lock.release();
      }
    });
    res.json(message);
  } catch (err) {
    next(err);
  }
});

// 既読/未読の切り替え
app.post('/api/messages/:uid/flags', async (req, res, next) => {
  const mailbox = req.query.mailbox || 'INBOX';
  const uid = String(Number(req.params.uid));
  const { seen } = req.body || {};
  try {
    await withImap(async (client) => {
      const lock = await client.getMailboxLock(mailbox);
      try {
        if (seen) {
          await client.messageFlagsAdd(uid, ['\\Seen'], { uid: true });
        } else {
          await client.messageFlagsRemove(uid, ['\\Seen'], { uid: true });
        }
      } finally {
        lock.release();
      }
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// メールの削除
app.delete('/api/messages/:uid', async (req, res, next) => {
  const mailbox = req.query.mailbox || 'INBOX';
  const uid = String(Number(req.params.uid));
  try {
    await withImap(async (client) => {
      const lock = await client.getMailboxLock(mailbox);
      try {
        await client.messageDelete(uid, { uid: true });
      } finally {
        lock.release();
      }
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// メール送信(送信済みフォルダにも保存 → 他の PC からも見える)
app.post('/api/send', async (req, res, next) => {
  const { to, subject, text } = req.body || {};
  if (!to || !text) {
    return res.status(400).json({ error: '宛先と本文は必須です' });
  }
  try {
    const config = loadConfig();
    if (!config) return res.status(400).json({ error: 'アカウントが未設定です' });

    const transporter = nodemailer.createTransport({
      host: config.smtp.host,
      port: config.smtp.port,
      secure: config.smtp.secure,
      auth: { user: config.user, pass: config.pass },
    });
    const info = await transporter.sendMail({
      from: config.user,
      to,
      subject: subject || '(件名なし)',
      text,
    });

    // 送信済みフォルダへ保存(失敗しても送信自体は成功扱い)
    try {
      await withImap(async (client) => {
        const list = await client.list();
        const sent =
          list.find((b) => b.specialUse === '\\Sent') ||
          list.find((b) => /sent/i.test(b.path));
        if (sent) {
          const raw = [
            `From: ${config.user}`,
            `To: ${to}`,
            `Subject: ${subject || ''}`,
            `Date: ${new Date().toUTCString()}`,
            `Message-ID: ${info.messageId}`,
            'Content-Type: text/plain; charset=utf-8',
            '',
            text,
          ].join('\r\n');
          await client.append(sent.path, raw, ['\\Seen']);
        }
      });
    } catch {
      // Gmail は SMTP 送信時に自動で送信済みへ保存するため、ここでの失敗は無視してよい
    }

    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// エラーハンドラ
app.use((err, req, res, next) => {
  console.error(err.message);
  res.status(err.status || 500).json({ error: err.message });
});

app.listen(PORT, '127.0.0.1', () => {
  console.log(`シンプル同期メール: http://localhost:${PORT} で起動しました`);
});
