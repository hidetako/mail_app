// シンプル同期メール - フロントエンド

const state = {
  mailbox: 'INBOX',
  page: 1,
  total: 0,
  pageSize: 30,
  selectedUid: null,
};

const $ = (sel) => document.querySelector(sel);

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `エラー (${res.status})`);
  return data;
}

function toast(message) {
  let el = $('#toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = message;
  el.classList.add('show');
  setTimeout(() => el.classList.remove('show'), 2500);
}

function formatDate(d) {
  if (!d) return '';
  const date = new Date(d);
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  return sameDay
    ? date.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString('ja-JP', { month: 'numeric', day: 'numeric' });
}

function escapeHtml(s) {
  const div = document.createElement('div');
  div.textContent = s ?? '';
  return div.innerHTML;
}

// ---- メールボックス ----

async function loadMailboxes() {
  const boxes = await api('/api/mailboxes');
  const nav = $('#mailboxes');
  nav.innerHTML = '';
  const labels = {
    '\\Sent': '📤 送信済み',
    '\\Drafts': '📝 下書き',
    '\\Trash': '🗑 ゴミ箱',
    '\\Junk': '⚠️ 迷惑メール',
    '\\All': '📁 すべてのメール',
    '\\Flagged': '⭐ スター付き',
  };
  for (const box of boxes) {
    const div = document.createElement('div');
    div.className = 'box' + (box.path === state.mailbox ? ' active' : '');
    div.textContent =
      box.path === 'INBOX' ? '📥 受信トレイ' : labels[box.specialUse] || box.name;
    div.title = box.path;
    div.onclick = () => {
      state.mailbox = box.path;
      state.page = 1;
      state.selectedUid = null;
      $('#message-view').innerHTML = '<div class="placeholder">メールを選択してください</div>';
      document.querySelectorAll('#mailboxes .box').forEach((b) => b.classList.remove('active'));
      div.classList.add('active');
      loadMessages();
    };
    nav.appendChild(div);
  }
}

// ---- メール一覧 ----

async function loadMessages() {
  const list = $('#list-items');
  list.innerHTML = '<div class="item">読み込み中…</div>';
  try {
    const data = await api(
      `/api/messages?mailbox=${encodeURIComponent(state.mailbox)}&page=${state.page}`
    );
    state.total = data.total;
    state.pageSize = data.pageSize;
    list.innerHTML = '';
    if (!data.messages.length) {
      list.innerHTML = '<div class="item">メールはありません</div>';
    }
    for (const msg of data.messages) {
      const div = document.createElement('div');
      div.className = 'item' + (msg.seen ? '' : ' unread');
      div.dataset.uid = msg.uid;
      div.innerHTML = `
        <div class="from">${escapeHtml(msg.from)}</div>
        <div class="subject">${escapeHtml(msg.subject)}</div>
        <div class="date">${formatDate(msg.date)}</div>`;
      div.onclick = () => openMessage(msg.uid, div);
      list.appendChild(div);
    }
    updatePager();
  } catch (err) {
    list.innerHTML = `<div class="item">⚠️ ${escapeHtml(err.message)}</div>`;
  }
}

function updatePager() {
  const totalPages = Math.max(1, Math.ceil(state.total / state.pageSize));
  $('#page-info').textContent = `${state.page} / ${totalPages} (全${state.total}件)`;
  $('#prev-page').disabled = state.page <= 1;
  $('#next-page').disabled = state.page >= totalPages;
}

// ---- メール表示 ----

async function openMessage(uid, itemEl) {
  state.selectedUid = uid;
  document.querySelectorAll('.item').forEach((el) => el.classList.remove('active'));
  itemEl.classList.add('active');
  const view = $('#message-view');
  view.innerHTML = '<div class="placeholder">読み込み中…</div>';
  try {
    const msg = await api(
      `/api/messages/${uid}?mailbox=${encodeURIComponent(state.mailbox)}`
    );
    itemEl.classList.remove('unread');

    view.innerHTML = `
      <div class="mail-header">
        <h2>${escapeHtml(msg.subject)}</h2>
        <div class="meta">
          <div>差出人: ${escapeHtml(msg.from)}</div>
          <div>宛先: ${escapeHtml(msg.to)}</div>
          <div>日時: ${msg.date ? new Date(msg.date).toLocaleString('ja-JP') : ''}</div>
        </div>
        <div class="mail-actions">
          <button id="reply-btn">↩️ 返信</button>
          <button id="unread-btn">📩 未読にする</button>
          <button id="delete-btn">🗑 削除</button>
        </div>
      </div>
      <div class="mail-body"></div>
      ${
        msg.attachments.length
          ? `<div class="attachments">📎 添付: ${msg.attachments
              .map((a) => escapeHtml(a.filename || '無題'))
              .join(', ')}</div>`
          : ''
      }`;

    const body = view.querySelector('.mail-body');
    if (msg.html) {
      // HTML メールはサンドボックス化した iframe で表示(スクリプト無効)
      const iframe = document.createElement('iframe');
      iframe.setAttribute('sandbox', '');
      iframe.srcdoc = msg.html;
      body.appendChild(iframe);
    } else {
      body.textContent = msg.text;
    }

    $('#reply-btn').onclick = () => {
      openCompose({
        to: msg.from.match(/<([^>]+)>/)?.[1] || msg.from,
        subject: msg.subject.startsWith('Re:') ? msg.subject : `Re: ${msg.subject}`,
        text: `\n\n----- 元のメール -----\n${msg.text}`,
      });
    };
    $('#unread-btn').onclick = async () => {
      await api(`/api/messages/${uid}/flags?mailbox=${encodeURIComponent(state.mailbox)}`, {
        method: 'POST',
        body: JSON.stringify({ seen: false }),
      });
      itemEl.classList.add('unread');
      toast('未読にしました(他のPCにも同期されます)');
    };
    $('#delete-btn').onclick = async () => {
      if (!confirm('このメールを削除しますか?')) return;
      await api(`/api/messages/${uid}?mailbox=${encodeURIComponent(state.mailbox)}`, {
        method: 'DELETE',
      });
      view.innerHTML = '<div class="placeholder">削除しました</div>';
      toast('削除しました');
      loadMessages();
    };
  } catch (err) {
    view.innerHTML = `<div class="placeholder">⚠️ ${escapeHtml(err.message)}</div>`;
  }
}

// ---- 新規作成 ----

function openCompose(prefill = {}) {
  $('#compose-to').value = prefill.to || '';
  $('#compose-subject').value = prefill.subject || '';
  $('#compose-text').value = prefill.text || '';
  $('#compose-error').textContent = '';
  $('#compose-dialog').showModal();
}

// ---- 設定 ----

async function openSettings() {
  const config = await api('/api/config');
  if (config.configured) {
    $('#cfg-user').value = config.user;
    $('#cfg-imap-host').value = config.imap.host;
    $('#cfg-imap-port').value = config.imap.port;
    $('#cfg-smtp-host').value = config.smtp.host;
    $('#cfg-smtp-port').value = config.smtp.port;
  }
  $('#settings-error').textContent = '';
  $('#settings-dialog').showModal();
}

// ---- イベント登録 ----

$('#refresh-btn').onclick = () => {
  loadMessages();
  toast('更新しました');
};
$('#compose-btn').onclick = () => openCompose();
$('#settings-btn').onclick = openSettings;
$('#prev-page').onclick = () => {
  state.page--;
  loadMessages();
};
$('#next-page').onclick = () => {
  state.page++;
  loadMessages();
};

document.querySelectorAll('dialog .cancel').forEach((btn) => {
  btn.onclick = () => btn.closest('dialog').close();
});

$('#settings-form').onsubmit = async (e) => {
  e.preventDefault();
  const errEl = $('#settings-error');
  errEl.textContent = '接続テスト中…';
  try {
    await api('/api/config', {
      method: 'POST',
      body: JSON.stringify({
        user: $('#cfg-user').value.trim(),
        pass: $('#cfg-pass').value,
        imap: { host: $('#cfg-imap-host').value.trim(), port: $('#cfg-imap-port').value },
        smtp: { host: $('#cfg-smtp-host').value.trim(), port: $('#cfg-smtp-port').value },
      }),
    });
    $('#settings-dialog').close();
    toast('設定を保存しました');
    init();
  } catch (err) {
    errEl.textContent = err.message;
  }
};

$('#compose-form').onsubmit = async (e) => {
  e.preventDefault();
  const errEl = $('#compose-error');
  errEl.textContent = '送信中…';
  try {
    await api('/api/send', {
      method: 'POST',
      body: JSON.stringify({
        to: $('#compose-to').value.trim(),
        subject: $('#compose-subject').value.trim(),
        text: $('#compose-text').value,
      }),
    });
    $('#compose-dialog').close();
    toast('送信しました');
  } catch (err) {
    errEl.textContent = err.message;
  }
};

// ---- 初期化 ----

async function init() {
  const config = await api('/api/config');
  if (!config.configured) {
    openSettings();
    return;
  }
  await loadMailboxes();
  await loadMessages();
}

init();

// 60秒ごとに一覧を自動更新(他のPCでの変更を取り込む)
setInterval(() => {
  if (!document.querySelector('dialog[open]')) loadMessages();
}, 60000);
