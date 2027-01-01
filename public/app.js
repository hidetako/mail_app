// シンプル同期メール - フロントエンド (Thunderbird風UI)

const state = {
  view: 'mail',
  accounts: [],
  accountId: null,
  folders: [],
  mailbox: 'INBOX',
  mailboxSpecialUse: null,
  page: 1,
  total: 0,
  pageSize: 50,
  selectedUid: null,
  contacts: [],
  ai: { configured: false, patterns: [] },
  aiPatternId: null,
  replyContext: null, // 返信時の元メール(AI生成の文脈に使う)
  abookGroup: null, // アドレス帳の絞り込み中グループ(null=すべて, '__none'=グループなし)
  selectedContacts: new Set(),
  filteredContacts: [],
  unified: false, // 統合受信トレイ表示中
  ui: null, // レイアウト等のUI設定(localStorage)
  searchQ: '', // 検索キーワード
  unreadOnly: false, // 未読のみ表示
  listFilter: { flagged: false, needsReply: false }, // 重要★/要返信↩だけ表示
  loadingMore: false, // 無限スクロールの読み込み中
  loadedCount: 0, // 現在読み込み済みの件数
  msgTabs: [], // ダブルクリックで開いたメールのタブ
  unreadCounts: {}, // アカウントごとの未読件数
  outbox: [], // 送信予約
  contactPhotoDraft: undefined, // 連絡先ダイアログで選択中の写真
  special: null, // 'needsReply' = 要返信ビュー
  loadedMessages: [], // 読み込み済みメッセージ(スレッド表示用に保持)
  selectedMsgs: new Map(), // 一括操作用の選択メール (key → msg)
  drafts: [], // 下書き
  foldersByAcc: {}, // アカウントごとのフォルダ一覧キャッシュ
  expandedAccs: new Set(), // フォルダツリーを開いているアカウント
  abookTab: 'contacts', // アドレス帳のタブ ('contacts' | 'groups')
  standalone: null, // 別ウィンドウモード ('msg' | 'compose' | null)
  composeDraftId: null, // 編集中の下書きID
  forwardFrom: null, // 転送元 {account, mailbox, uid}
  replyOf: null, // 返信元 {account, mailbox, uid, messageId, references}(相手側で同じ会話にまとまるように、送るときに付ける)
  selectedKey: null, // 選択中メールのキー(追加読み込み後も選択表示を保つ)
};

// ---- フォルダ構成の記憶 ----
// フォルダ一覧はめったに変わらないので端末に覚えておき、アカウントを
// 切り替えた瞬間はこれで描く(サーバーの最新は裏で取り直して描き直す)

function loadFoldersCache() {
  try {
    state.foldersByAcc = JSON.parse(localStorage.getItem('mailapp-folders')) || {};
  } catch {
    state.foldersByAcc = {};
  }
}

function saveFoldersCache() {
  try {
    localStorage.setItem('mailapp-folders', JSON.stringify(state.foldersByAcc));
  } catch {}
}

// ---- UI設定(レイアウト・ペイン幅)。端末ごとの好みなので localStorage に保存 ----

function loadUi() {
  let ui = null;
  try {
    ui = JSON.parse(localStorage.getItem('mailapp-ui'));
  } catch {}
  state.ui = {
    layout: 'classic',
    folderW: 220,
    listH: 0,
    listW: 400,
    bccSelf: true,
    dark: false,
    zoom: 100,
    threading: false,
    sort: { key: 'date', dir: 'desc' }, // 一覧の並び順(既定: 日付の新しい順)
    mailCols: {}, // 一覧の列幅 {subject, corr, date}(px)。未設定は自動
    smartViews: { needsReply: true }, // 表示する統合ビュー(全アカウント横断)
    smartCollapsed: false, // 統合トレイの下のビューを折りたたむか
    searchScope: 'folder', // 検索の範囲: このフォルダ / 全アカウント
    ...ui,
  };
  state.ui.sort = { key: 'date', dir: 'desc' }; // 起動時は常に日付の新しい順
  if (!state.ui.mailCols || typeof state.ui.mailCols !== 'object') state.ui.mailCols = {};
  if (!state.ui.smartViews || typeof state.ui.smartViews !== 'object') {
    state.ui.smartViews = { needsReply: true };
  }
}

// 全アカウント横断のスマートビュー(⚙で表示を選べる)。
// アイコンはアカウントと同じ「色付きの丸+白抜き1文字」で統一する
const SMART_VIEWS = [
  { key: 'needsReply', glyph: '返', color: '#e05d2d', label: '要返信' },
  { key: 'flagged', glyph: '★', color: '#e6a817', label: '重要' },
  { key: 'unread', glyph: '未', color: '#0f8a6d', label: '未読' },
  { key: 'sent', glyph: '送', color: '#7a5bd6', label: '送信済み(全アカウント)' },
];

function smartAvatarHtml(glyph, color) {
  return `<span class="avatar avatar-smart" style="background:${color}">${glyph}</span>`;
}

function applyTheme() {
  document.body.classList.toggle('dark', Boolean(state.ui.dark));
  const z = (state.ui.zoom || 100) / 100;
  document.body.style.zoom = z;
  // Chrome では zoom が 100vh にも掛かるため、縮小時は本体が窓より低くなって
  // ステータスバーの下に空白が出る(拡大時ははみ出す)。高さを逆数で補正する
  document.body.style.height = z === 1 ? '' : `calc(100vh / ${z})`;
  // ダイアログの vh/vw 指定(作成ウィンドウの高さなど)も同じ補正が要るので、
  // 倍率を CSS 変数で渡す(style.css 側で calc(◯vh / var(--z)) と割って使う)
  document.body.style.setProperty('--z', z);
  $('#thread-btn').classList.toggle('filter-on', Boolean(state.ui.threading));
  const scopeSel = $('#search-scope');
  if (scopeSel) scopeSel.value = state.ui.searchScope || 'folder';
}

function saveUi() {
  // 並び順(sort)は保存しない: 起動中だけの一時的な設定で、
  // ウィンドウを閉じて起動し直したら既定(日付の新しい順)に戻す
  const { sort, ...persist } = state.ui;
  localStorage.setItem('mailapp-ui', JSON.stringify(persist));
}

function applyLayout() {
  const ui = state.ui;
  document.body.dataset.layout = ui.layout;
  $('#folder-pane').style.width = `${ui.folderW}px`;
  const list = $('#list-pane');
  if (ui.layout === 'threecol') {
    list.style.height = 'auto';
    list.style.width = `${ui.listW}px`;
  } else {
    list.style.width = 'auto';
    list.style.height = ui.listH > 0 ? `${ui.listH}px` : '45%';
  }
}

// 一覧の列幅。つまみは列の境界にあり、右隣の列(通信相手・日付)の幅を変える。
// 件名列は幅指定せず、残りのスペースを自動で使う
function applyMailCols() {
  for (const grip of $$('#message-table .col-grip')) {
    const target = grip.parentElement.nextElementSibling;
    const w = state.ui.mailCols[grip.dataset.col];
    target.style.width = w ? `${w}px` : '';
  }
}

function initMailColResizers() {
  for (const grip of $$('#message-table .col-grip')) {
    const leftTh = grip.parentElement;
    const target = leftTh.nextElementSibling; // 幅を変える列
    const col = grip.dataset.col;
    grip.addEventListener('mousedown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const move = (ev) => {
        // 境界がマウスに追従するよう、右端固定で幅を逆算する
        const rect = target.getBoundingClientRect();
        const maxW = rect.right - leftTh.getBoundingClientRect().left - 80;
        const w = Math.round(Math.min(maxW, Math.max(50, rect.right - ev.clientX)));
        state.ui.mailCols[col] = w;
        target.style.width = `${w}px`;
      };
      const up = () => {
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
        saveUi();
      };
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
    grip.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      delete state.ui.mailCols[col];
      saveUi();
      applyMailCols();
      toast('列幅を元に戻しました');
    });
  }
}

function initResizers() {
  const drag = (resizer, onMove) => {
    resizer.addEventListener('mousedown', (e) => {
      e.preventDefault();
      const move = (ev) => onMove(ev);
      const up = () => {
        document.removeEventListener('mousemove', move);
        document.removeEventListener('mouseup', up);
        saveUi();
      };
      document.addEventListener('mousemove', move);
      document.addEventListener('mouseup', up);
    });
  };
  drag($('#resizer-folder'), (e) => {
    state.ui.folderW = Math.min(420, Math.max(140, e.clientX));
    applyLayout();
  });
  drag($('#resizer-split'), (e) => {
    const rect = $('#mail-right').getBoundingClientRect();
    if (state.ui.layout === 'threecol') {
      state.ui.listW = Math.min(rect.width - 200, Math.max(240, e.clientX - rect.left));
    } else {
      state.ui.listH = Math.min(rect.height - 120, Math.max(100, e.clientY - rect.top));
    }
    applyLayout();
  });
  $('#layout-btn').onclick = () => {
    state.ui.layout = state.ui.layout === 'threecol' ? 'classic' : 'threecol';
    saveUi();
    applyLayout();
    toast(state.ui.layout === 'threecol' ? '縦3列レイアウトに切り替えました' : '上下分割レイアウトに切り替えました');
  };
  $('#theme-btn').onclick = () => {
    state.ui.dark = !state.ui.dark;
    saveUi();
    applyTheme();
  };
  $('#font-btn').onclick = () => {
    const steps = [100, 110, 125, 90];
    state.ui.zoom = steps[(steps.indexOf(state.ui.zoom) + 1) % steps.length] || 100;
    saveUi();
    applyTheme();
    toast(`文字サイズ: ${state.ui.zoom}%`);
  };
  $('#thread-btn').onclick = () => {
    state.ui.threading = !state.ui.threading;
    saveUi();
    applyTheme();
    renderList();
  };
}

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `エラー (${res.status})`);
    err.code = data.code;
    err.data = data; // 付随情報(重複した連絡先のIDなど)
    throw err;
  }
  return data;
}

function toast(message, opts = {}) {
  let el = $('#toast');
  if (!el) {
    el = document.createElement('div');
    el.id = 'toast';
    document.body.appendChild(el);
  }
  // 「元に戻す」などのボタンが付いた知らせが出ているあいだは、ほかの知らせで上書きしない
  // (上書きするとボタンが消えて、取り消せなくなる)。ボタンの期限が過ぎてから出す
  if (!opts.actionLabel && toast._actionUntil && Date.now() < toast._actionUntil && el.classList.contains('show')) {
    clearTimeout(toast._deferred);
    toast._deferred = setTimeout(() => toast(message, opts), toast._actionUntil - Date.now() + 150);
    return;
  }
  clearTimeout(toast._deferred);
  el.textContent = message;
  toast._actionUntil = 0;
  if (opts.actionLabel) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.textContent = opts.actionLabel;
    btn.onclick = () => {
      el.classList.remove('show');
      toast._actionUntil = 0;
      if (opts.onAction) opts.onAction();
    };
    el.appendChild(btn);
    toast._actionUntil = Date.now() + (opts.ms || 2500);
  }
  el.classList.add('show');
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => el.classList.remove('show'), opts.ms || 2500);
}

function setStatus(text) {
  $('#status').textContent = text;
}

function formatDate(d) {
  if (!d) return '';
  const date = new Date(d);
  const today = new Date();
  const sameDay = date.toDateString() === today.toDateString();
  return sameDay
    ? date.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' })
    : date.toLocaleDateString('ja-JP', { year: 'numeric', month: '2-digit', day: '2-digit' });
}

function escapeHtml(s) {
  const div = document.createElement('div');
  div.textContent = s ?? '';
  return div.innerHTML;
}

// すべてのパスワード欄に表示/非表示の切り替えボタン(👁)を付ける
function initPasswordToggles() {
  $$('input[type="password"]').forEach((input) => {
    const wrap = document.createElement('div');
    wrap.className = 'pw-wrap';
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pw-toggle';
    btn.title = 'パスワードを表示/隠す';
    btn.textContent = '👁';
    btn.onclick = () => {
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.textContent = show ? '🙈' : '👁';
    };
    wrap.appendChild(btn);
  });
}

// コピー&ペーストで混入しがちな空白を整える。
// Gmail のアプリパスワードは「xxxx xxxx xxxx xxxx」と表示されるため、
// 空白を除いて16文字ならアプリパスワードとみなして空白を全除去する。
function normalizePassword(raw) {
  const trimmed = String(raw).trim();
  const stripped = trimmed.replace(/\s+/g, '');
  return stripped.length === 16 ? stripped : trimmed;
}

function displayName(addrText) {
  // "Name <a@b>" → Name / "a@b" → a@b
  const m = String(addrText).match(/^\s*"?([^"<]*)"?\s*<[^>]+>/);
  return (m && m[1].trim()) || String(addrText).split(',')[0].trim();
}

// メール表示のヘッダー用: 宛先の1件ずつを右クリックできる要素にする
// (右クリック → アドレス帳で編集/登録・このアドレスにメール・コピー)
function addrListHtml(addrText) {
  return String(addrText || '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const email = extractEmail(part);
      // 登録済みの相手は登録名で表示(アドレスは添える)
      const registered = contactNameFor(email);
      const shown = registered
        ? `${registered} <${email}>`
        : prettyAddress(part);
      return `<span class="addr${registered ? ' addr-known' : ''}" data-email="${escapeHtml(email)}" data-name="${escapeHtml(
        registered || displayName(part)
      )}" title="右クリックでアドレス帳の編集・登録など">${escapeHtml(shown)}</span>`;
    })
    .join(', ');
}

// アドレスの右クリックメニュー(プレビュー・別ウィンドウ・タブ表示で共通)
document.addEventListener('contextmenu', (e) => {
  const el = e.target.closest?.('.mail-header .addr');
  if (!el) return;
  e.preventDefault();
  const email = el.dataset.email || '';
  const name = el.dataset.name || '';
  const contact = (state.contacts || []).find(
    (c) => (c.email || '').toLowerCase() === email.toLowerCase()
  );
  showCtxMenu(e.clientX, e.clientY, [
    contact
      ? { label: '👤 アドレス帳で編集', action: () => openContactDialog(contact) }
      : { label: '➕ アドレス帳に登録', action: () => openContactDialog({ name, email }) },
    { label: '✏️ このアドレスにメール', action: () => openCompose({ to: email }) },
    {
      label: '📋 アドレスをコピー',
      action: () => navigator.clipboard?.writeText(email).then(() => toast('コピーしました')),
    },
  ]);
});

function prettyAddress(addrText) {
  // 表示用: 名前を囲む引用符を除去
  return String(addrText).replace(/"([^"]*)"\s*(?=<)/g, '$1 ');
}

function extractEmail(addrText) {
  const m = String(addrText).match(/<([^>]+)>/);
  return m ? m[1] : String(addrText).trim();
}

// "A <a@x>, b@y" のような宛先文字列をメールアドレスの配列にする
function splitAddresses(addrText) {
  return String(addrText || '')
    .split(',')
    .map((part) => extractEmail(part))
    .filter((addr) => addr.includes('@'));
}

const FOLDER_ICONS = {
  INBOX: '📥',
  '\\Sent': '📤',
  '\\Drafts': '📝',
  '\\Trash': '🗑️',
  '\\Junk': '⚠️',
  '\\Archive': '📦',
  '\\All': '🗂️',
  '\\Flagged': '⭐',
};
const FOLDER_NAMES = {
  INBOX: '受信トレイ',
  '\\Sent': '送信済み',
  '\\Drafts': '下書き',
  '\\Trash': 'ゴミ箱',
  '\\Junk': '迷惑メール',
  '\\Archive': 'アーカイブ',
  '\\All': 'すべてのメール',
  '\\Flagged': 'スター付き',
};

// ---- ビュー切り替え(タブ) ----

function switchView(view) {
  state.view = view;
  const isMsgTab = view.startsWith('msg:');
  document.body.dataset.view = isMsgTab ? 'msgtab' : view;
  $$('#tabbar .tab').forEach((t) => t.classList.toggle('active', t.dataset.view === view));
  $('#mail-view').hidden = view !== 'mail';
  $('#abook-view').hidden = view !== 'abook';
  $('#tab-view').hidden = !isMsgTab;
  if (view === 'abook') renderContacts();
  if (isMsgTab) {
    const tab = state.msgTabs.find((t) => t.key === view);
    if (tab) loadTabContent(tab);
  }
}

$$('#tabbar .tab[data-view="mail"], #tabbar .tab[data-view="abook"]').forEach((tab) => {
  tab.onclick = () => switchView(tab.dataset.view);
});

// ---- メッセージタブ(ダブルクリックで別タブ表示) ----

function renderMsgTabs() {
  const box = $('#msg-tabs');
  box.innerHTML = '';
  for (const t of state.msgTabs) {
    const el = document.createElement('div');
    el.className = 'tab msg-tab' + (state.view === t.key ? ' active' : '');
    el.dataset.view = t.key;
    el.innerHTML = `✉️ <span class="tab-title">${escapeHtml(t.title)}</span><span class="tab-close" title="閉じる">×</span>`;
    el.onclick = (e) => {
      if (e.target.classList.contains('tab-close')) {
        closeMsgTab(t.key);
        return;
      }
      switchView(t.key);
    };
    box.appendChild(el);
  }
}

function openMessageTab(msgMeta) {
  const key = `msg:${msgAccountId(msgMeta)}:${msgMeta.uid}`;
  if (!state.msgTabs.find((t) => t.key === key)) {
    state.msgTabs.push({
      key,
      title: msgMeta.subject.slice(0, 18) || '(件名なし)',
      accId: msgAccountId(msgMeta),
      mailbox: viewMailbox(),
      uid: msgMeta.uid,
    });
  }
  renderMsgTabs();
  switchView(key);
}

function closeMsgTab(key) {
  state.msgTabs = state.msgTabs.filter((t) => t.key !== key);
  renderMsgTabs();
  if (state.view === key) switchView('mail');
}

// 別ウィンドウで、もう表示できないものを開いていたとき: わけを出して、自分で閉じる
// (ブラウザが閉じさせてくれない窓では、わけと「閉じる」「メールの画面を開く」を出したままにする)
function closeLeftoverWindow(reason, auto) {
  document.title = 'シンプル同期メール';
  document.body.innerHTML = `
    <div id="leftover-notice" style="display:flex;align-items:center;justify-content:center;height:100vh;background:var(--bg-pane,#f2f2f4)">
      <div style="background:var(--bg,#fff);border:1px solid var(--border,#d4d4d8);border-radius:12px;padding:28px;max-width:460px;line-height:1.8">
        <div style="font-size:18px;font-weight:bold;margin-bottom:8px">この窓は閉じて構いません</div>
        <div>${escapeHtml(reason)}</div>
        <div style="margin-top:6px;color:#666">メールは、いつものメールの画面から開いてください。</div>
        <div style="display:flex;gap:10px;margin-top:16px">
          <button type="button" class="primary" id="leftover-close">この窓を閉じる</button>
          <button type="button" id="leftover-main">メールの画面を開く</button>
        </div>
      </div>
    </div>`;
  document.getElementById('leftover-close').onclick = () => window.close();
  document.getElementById('leftover-main').onclick = () => {
    location.href = '/';
  };
  if (auto) setTimeout(() => window.close(), 1500);
}

async function loadTabContent(tab) {
  const box = $('#tab-content');
  box.innerHTML = '<div class="placeholder">読み込み中…</div>';
  try {
    const msg = await api(
      `/api/messages/${tab.uid}?account=${encodeURIComponent(tab.accId)}` +
        `&mailbox=${encodeURIComponent(tab.mailbox)}`
    );
    box.innerHTML = `
      <div class="mail-header">
        <h2>${escapeHtml(msg.subject)}</h2>
        <div class="from-line">
          ${senderAvatarHtml(msg.from)}
          <div class="meta">
            <div class="from-name">${addrListHtml(msg.from)}</div>
            <div>宛先: ${addrListHtml(msg.to)}${
              msg.cc ? ` / CC: ${addrListHtml(msg.cc)}` : ''
            } — ${msg.date ? new Date(msg.date).toLocaleString('ja-JP') : ''}${
              collectUnknownRecipients(msg).length
                ? ' <button class="add-all-btn" title="このメールの差出人・宛先・CCの未登録の相手をまとめて登録">➕ 全員をアドレス帳へ</button>'
                : ''
            }</div>
          </div>
          <div class="mail-actions">${
            isDraftsBox(tab.accId, tab.mailbox)
              ? '<button class="tab-edit-draft-btn primary" title="この下書きを開いて編集・添付・送信">✏️ 編集して送信</button>'
              : ''
          }
            <button class="tab-reply-btn">↩️ 返信</button>
            <button class="tab-reply-all-btn">👥 全員に返信</button>
            <button class="tab-forward-btn">↪️ 転送</button>
          </div>
        </div>
      </div>
      <div class="mail-risk"></div>
      <div class="mail-body"></div>
      <div class="mail-attachments"></div>`;
    if (state.standalone === 'msg') {
      document.title = `${msg.subject || '(件名なし)'} - シンプル同期メール`;
    }
    renderRiskBanner(box.querySelector('.mail-risk'), msg, () => renderMailBody(box.querySelector('.mail-body'), msg));
    renderMailBody(box.querySelector('.mail-body'), msg);
    renderAttachments(box.querySelector('.mail-attachments'), msg, tab.accId, tab.mailbox);
    const tabAddAll = box.querySelector('.add-all-btn');
    if (tabAddAll) tabAddAll.onclick = () => openBulkAddContacts(msg);
    const replyCtx = {
      from: msg.from,
      subject: msg.subject,
      date: msg.date ? new Date(msg.date).toLocaleString('ja-JP') : '',
      text: msgPlainText(msg),
    };
    const tabEditDraft = box.querySelector('.tab-edit-draft-btn');
    if (tabEditDraft) tabEditDraft.onclick = () => openServerDraft(msg, tab.accId, tab.mailbox);
    box.querySelector('.tab-reply-btn').onclick = () => {
      openCompose(
        {
          to: extractEmail(msg.from),
          subject: /^re:/i.test(msg.subject) ? msg.subject : `Re: ${msg.subject}`,
        },
        replyCtx,
        replyLink({ ...msg, uid: tab.uid }, tab.accId, tab.mailbox)
      );
    };
    box.querySelector('.tab-reply-all-btn').onclick = () => {
      const ownEmail = (state.accounts.find((a) => a.id === tab.accId)?.email || '').toLowerCase();
      const ccList = splitAddresses(`${msg.to || ''}, ${msg.cc || ''}`).filter(
        (addr) =>
          addr.toLowerCase() !== ownEmail &&
          addr.toLowerCase() !== extractEmail(msg.from).toLowerCase()
      );
      openCompose(
        {
          to: extractEmail(msg.from),
          cc: [...new Set(ccList)].join(', '),
          subject: /^re:/i.test(msg.subject) ? msg.subject : `Re: ${msg.subject}`,
        },
        replyCtx,
        replyLink({ ...msg, uid: tab.uid }, tab.accId, tab.mailbox)
      );
    };
    box.querySelector('.tab-forward-btn').onclick = () => {
      const header =
        `差出人: ${msg.from}\n` +
        `日時: ${msg.date ? new Date(msg.date).toLocaleString('ja-JP') : ''}\n` +
        `件名: ${msg.subject}\n\n`;
      openCompose(
        {
          to: '',
          subject: /^fwd?:/i.test(msg.subject) ? msg.subject : `Fwd: ${msg.subject}`,
        },
        { ...replyCtx, text: header + msgPlainText(msg), label: '転送元メッセージ' },
        { forwardFrom: { account: tab.accId, mailbox: tab.mailbox, uid: tab.uid } }
      );
    };
  } catch (err) {
    // 別ウィンドウで、アカウントやメールがもう無い(アカウントを設定し直した・メールを削除した・別の PC で移動した)とき
    if (state.standalone === 'msg' && /アカウントが見つかりません|メールが見つかりません/.test(err.message)) {
      closeLeftoverWindow(
        /アカウント/.test(err.message)
          ? 'この窓のメールは、もう表示できません(アカウントを設定し直したため、このメールの場所が変わりました)。'
          : 'この窓のメールは、もう表示できません(削除されたか、別のフォルダへ移されました)。',
        false
      );
      return;
    }
    box.innerHTML = `<div class="placeholder">⚠️ ${escapeHtml(err.message)}</div>`;
  }
}

// ---- アカウント/フォルダペイン ----

async function reloadConfig() {
  const config = await api('/api/config');
  state.accounts = config.accounts;
  state.openWith = config.openWith || {};
  state.localClient = Boolean(config.localClient);
  if (!state.accounts.find((a) => a.id === state.accountId)) {
    state.accountId = state.accounts[0]?.id || null;
  }
  renderFolderPane();
}

function avatarHtml(acc) {
  const text = acc.avatarText || ((acc.name || acc.email || '?')[0] || '?').toUpperCase();
  const style = acc.avatarColor ? ` style="background:${escapeHtml(acc.avatarColor)}"` : '';
  const cls = text.length > 1 ? 'avatar avatar-multi' : 'avatar';
  return `<span class="${cls}"${style}>${escapeHtml(text)}</span>`;
}

function unreadBadge(n) {
  return n > 0 ? `<span class="badge">${n > 99 ? '99+' : n}</span>` : '';
}

// ---- 右クリックメニュー ----

function showCtxMenu(x, y, items) {
  const menu = $('#ctx-menu');
  menu.innerHTML = '';
  for (const it of items) {
    const div = document.createElement('div');
    div.className = 'ctx-item';
    div.textContent = it.label;
    div.onclick = (e) => {
      e.stopPropagation();
      hideCtxMenu();
      it.action();
    };
    menu.appendChild(div);
  }
  menu.hidden = false;
  // 画面からはみ出さないように位置を調整
  menu.style.left = '0px';
  menu.style.top = '0px';
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(x, innerWidth - rect.width - 8))}px`;
  menu.style.top = `${Math.max(4, Math.min(y, innerHeight - rect.height - 8))}px`;
}

function hideCtxMenu() {
  $('#ctx-menu').hidden = true;
}

document.addEventListener('click', hideCtxMenu);
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') hideCtxMenu();
});

function renderFolderPane() {
  const pane = $('#folder-pane');
  pane.innerHTML = '';

  // 統合受信トレイ(パスワード設定済みアカウントが2つ以上のとき)
  const hasUnified = state.accounts.filter((a) => a.hasPass).length >= 2;
  const smartCollapsed = hasUnified && state.ui.smartCollapsed;
  if (hasUnified) {
    const totalUnread = Object.values(state.unreadCounts).reduce(
      (s, n) => s + (n || 0),
      0
    );
    const uni = document.createElement('div');
    uni.className = 'account-row unified-row' + (state.unified ? ' active-unified' : '');
    uni.innerHTML = `<span class="twisty" title="統合ビューを開く/閉じる">${
      smartCollapsed ? '▸' : '▾'
    }</span>${smartAvatarHtml('全', 'var(--accent)')}<span class="label">すべての受信トレイ</span>${unreadBadge(totalUnread)}<span class="smart-cfg" title="表示する統合ビューを選ぶ">⚙</span>`;
    uni.onclick = (e) => {
      if (e.target.classList.contains('smart-cfg')) return openSmartViewsDialog();
      if (e.target.classList.contains('twisty')) {
        state.ui.smartCollapsed = !state.ui.smartCollapsed;
        saveUi();
        renderFolderPane();
        return;
      }
      selectUnified();
    };
    uni.oncontextmenu = (e) => {
      e.preventDefault();
      showCtxMenu(e.clientX, e.clientY, [
        {
          label: '✅ 全アカウントの受信トレイを既読にする',
          action: async () => {
            for (const a of state.accounts.filter((x) => x.hasPass)) {
              await markFolderRead(a.id, 'INBOX', a.name || a.email);
            }
          },
        },
        { label: '⚙ 表示する統合ビューを選ぶ…', action: () => openSmartViewsDialog() },
      ]);
    };
    pane.appendChild(uni);
  }

  // スマートビュー・送信予約・下書き(統合トレイの ▾/▸ で開閉できる)
  if (!smartCollapsed) {
    for (const view of SMART_VIEWS) {
      if (!state.ui.smartViews[view.key]) continue;
      const nr = document.createElement('div');
      nr.className =
        'account-row smart-row' +
        (hasUnified ? ' smart-child' : '') +
        (view.key === 'needsReply' ? ' needsreply-row' : '') +
        (state.special === view.key ? ' active-unified' : '');
      nr.innerHTML = `${smartAvatarHtml(view.glyph, view.color)}<span class="label">${view.label}</span>`;
      nr.onclick = () => selectSmart(view.key);
      nr.oncontextmenu = (e) => {
        e.preventDefault();
        showCtxMenu(e.clientX, e.clientY, [
          { label: '⚙ 表示する統合ビューを選ぶ…', action: () => openSmartViewsDialog() },
        ]);
      };
      pane.appendChild(nr);
    }

    // 取りやめる前に予約されていて、まだ送られていないメールがあれば表示
    if (state.outbox.length) {
      const ob = document.createElement('div');
      ob.className = 'account-row outbox-row' + (hasUnified ? ' smart-child' : '');
      ob.innerHTML = `${smartAvatarHtml('予', '#c0392b')}<span class="label">送られていない予約</span><span class="badge badge-outbox">${state.outbox.length}</span>`;
      ob.onclick = () => openOutboxDialog();
      pane.appendChild(ob);
    }

    // 下書きがあれば表示
    if (state.drafts.length) {
      const dr = document.createElement('div');
      dr.className = 'account-row drafts-row' + (hasUnified ? ' smart-child' : '');
      dr.innerHTML = `${smartAvatarHtml('下', '#8a8a94')}<span class="label">下書き</span><span class="badge badge-outbox">${state.drafts.length}</span>`;
      dr.onclick = () => openDraftsDialog();
      pane.appendChild(dr);
    }
  }

  for (const acc of state.accounts) {
    const expanded = state.expandedAccs.has(acc.id) && state.foldersByAcc[acc.id];
    const row = document.createElement('div');
    row.className = 'account-row';
    row.innerHTML = `
      <span class="twisty" title="フォルダを開く/閉じる">${
        acc.hasPass ? (expanded ? '▾' : '▸') : ''
      }</span>
      ${avatarHtml(acc)}
      <span class="label" title="${escapeHtml(acc.email)}">${escapeHtml(acc.name || acc.email)}</span>
      ${unreadBadge(state.unreadCounts[acc.id])}
      ${acc.hasPass ? '' : '<span class="warn" title="パスワード未設定">🔑</span>'}`;
    // アカウント名を押すと、そのアカウントの受信トレイを開いてフォルダの並びを広げる。
    // いま見ている受信トレイのアカウント名をもう一度押すと、フォルダの並びを畳む(もう一度押すと広げる)。
    // ほかのフォルダ(送信済みなど)を見ているときに押した場合は、従来どおり受信トレイへ戻る
    row.onclick = () => {
      const onInbox = acc.id === state.accountId && !state.unified && !state.special && state.mailbox === 'INBOX';
      if (onInbox && acc.hasPass && state.foldersByAcc[acc.id]) {
        if (state.expandedAccs.has(acc.id)) state.expandedAccs.delete(acc.id);
        else state.expandedAccs.add(acc.id);
        renderFolderPane();
        return;
      }
      selectAccount(acc.id);
    };
    // ▸/▾ で選択を変えずにツリーだけ開閉(他のアカウントのツリーは閉じない)
    row.querySelector('.twisty').onclick = async (e) => {
      e.stopPropagation();
      if (!acc.hasPass) return;
      if (state.expandedAccs.has(acc.id)) {
        state.expandedAccs.delete(acc.id);
        renderFolderPane();
        return;
      }
      state.expandedAccs.add(acc.id);
      if (!state.foldersByAcc[acc.id]) {
        try {
          state.foldersByAcc[acc.id] = await api(
            `/api/mailboxes?account=${encodeURIComponent(acc.id)}`
          );
          saveFoldersCache();
        } catch (err) {
          state.expandedAccs.delete(acc.id);
          toast(`⚠️ ${err.message}`);
        }
      }
      renderFolderPane();
    };
    row.oncontextmenu = (e) => {
      if (!acc.hasPass) return;
      e.preventDefault();
      showCtxMenu(e.clientX, e.clientY, [
        {
          label: '✅ 受信トレイをすべて既読にする',
          action: () => markFolderRead(acc.id, 'INBOX', acc.name || acc.email),
        },
      ]);
    };
    pane.appendChild(row);

    if (expanded) {
      for (const box of state.foldersByAcc[acc.id]) {
        const depth = box.delimiter ? box.path.split(box.delimiter).length - 1 : 0;
        const active =
          acc.id === state.accountId &&
          !state.unified &&
          !state.special &&
          box.path === state.mailbox;
        const div = document.createElement('div');
        div.className = 'folder' + (active ? ' active' : '');
        div.style.paddingLeft = `${34 + depth * 14}px`;
        const icon = FOLDER_ICONS[box.path === 'INBOX' ? 'INBOX' : box.specialUse] || '📁';
        const name =
          box.path === 'INBOX'
            ? FOLDER_NAMES.INBOX
            : FOLDER_NAMES[box.specialUse] || box.name;
        div.innerHTML = `${icon} ${escapeHtml(name)}`;
        div.title = box.path;
        div.onclick = () => selectMailbox(box, acc.id);
        div.oncontextmenu = (e) => {
          e.preventDefault();
          showCtxMenu(e.clientX, e.clientY, [
            {
              label: '✅ このフォルダをすべて既読にする',
              action: () => markFolderRead(acc.id, box.path, name),
            },
            ...(box.specialUse === '\\Junk' ? [{ label: '🚫 迷惑メール設定…', action: () => openSpamSettings() }] : []),
          ]);
        };
        pane.appendChild(div);
      }
      // POP3 アカウントはサーバーに下書きフォルダを持てないので、
      // このアプリの下書き(そのアカウントで書いた分)をフォルダとして見せる。
      // 中身は他のPCとも共有される
      if (acc.type === 'pop3') {
        const mine = state.drafts.filter((d) => d.account === acc.id);
        const div = document.createElement('div');
        div.className = 'folder';
        div.style.paddingLeft = '34px';
        div.innerHTML = `📝 下書き${
          mine.length ? ` <span class="badge badge-outbox">${mine.length}</span>` : ''
        }`;
        div.title = 'このアカウントで書きかけのメール(他のPCとも共有)';
        div.onclick = () => openDraftsDialog(acc.id);
        pane.appendChild(div);
      }
    }
  }
}

// フォルダ内の全メールをまとめて既読にする(右クリックメニューから)
async function markFolderRead(accId, mailbox, label) {
  try {
    const r = await api(
      `/api/mailboxes/mark-read?account=${encodeURIComponent(accId)}` +
        `&mailbox=${encodeURIComponent(mailbox)}`,
      { method: 'POST' }
    );
    toast(
      r.marked
        ? `「${label}」の ${r.marked} 件を既読にしました`
        : `「${label}」に未読はありません`
    );
    await refreshBadges();
    // 表示中のフォルダなら一覧を更新
    if (
      state.unified ||
      state.special ||
      (state.accountId === accId && viewMailbox() === mailbox)
    ) {
      loadMessages();
    }
  } catch (err) {
    toast(`⚠️ ${err.message}`);
  }
}

function selectSmart(key) {
  state.special = key;
  state.unified = false;
  state.page = 1;
  state.selectedUid = null;
  clearPreview();
  renderFolderPane();
  loadMessages();
}

// 統合ビューの表示設定(この端末の好みとして保存)
function openSmartViewsDialog() {
  const list = $('#smartviews-list');
  list.innerHTML = '';
  for (const view of SMART_VIEWS) {
    const row = document.createElement('label');
    row.className = 'group-member-row';
    row.innerHTML = `
      <input type="checkbox" data-view="${view.key}" ${
        state.ui.smartViews[view.key] ? 'checked' : ''
      }>
      ${smartAvatarHtml(view.glyph, view.color)}
      <span>${view.label}</span>`;
    row.querySelector('input').onchange = (e) => {
      state.ui.smartViews[view.key] = e.target.checked;
      saveUi();
      renderFolderPane();
    };
    list.appendChild(row);
  }
  $('#smartviews-dialog').showModal();
}

function selectUnified() {
  state.unified = true;
  state.special = null;
  state.mailbox = 'INBOX';
  state.mailboxSpecialUse = null;
  state.page = 1;
  state.selectedUid = null;
  clearPreview();
  renderFolderPane();
  loadMessages();
}

async function selectAccount(accountId) {
  const acc = state.accounts.find((a) => a.id === accountId);
  if (!acc) return;
  if (!acc.hasPass) {
    openPasswordDialog(acc);
    return;
  }
  state.unified = false;
  state.special = null;
  state.accountId = accountId;
  state.mailbox = 'INBOX';
  state.mailboxSpecialUse = null;
  state.page = 1;
  state.selectedUid = null;
  clearPreview();
  state.expandedAccs.add(accountId); // 開いたツリーは他のアカウントに移っても閉じない
  // 覚えているフォルダ構成があれば、サーバーを待たずにすぐ描いて
  // 一覧の読み込みも同時に始める(切り替えの待ち時間をなくす)
  const cachedFolders = state.foldersByAcc[accountId];
  if (cachedFolders) {
    state.folders = cachedFolders;
    renderFolderPane();
  } else {
    setStatus(`${acc.email} に接続中…`);
  }
  const listLoading = loadMessages(); // 前回の一覧はここで即表示される
  try {
    // フォルダ構成はサーバーの最新で描き直す(一覧の読み込みと並行)
    const fresh = await api(`/api/mailboxes?account=${encodeURIComponent(accountId)}`);
    if (state.accountId !== accountId) return; // 待つ間に別へ切り替えた
    state.folders = fresh;
    state.foldersByAcc[accountId] = fresh;
    saveFoldersCache();
    renderFolderPane();
  } catch (err) {
    if (!cachedFolders) setStatus(`⚠️ ${err.message}`);
    if (err.code === 'NO_PASSWORD') openPasswordDialog(acc);
  }
  await listLoading;
}

function selectMailbox(box, accId = null) {
  if (accId && accId !== state.accountId) {
    // 別のアカウントのフォルダをクリック → そのアカウントに切り替えて開く
    state.accountId = accId;
    state.folders = state.foldersByAcc[accId] || [];
  }
  state.unified = false;
  state.mailbox = box.path;
  state.special = null;
  state.mailboxSpecialUse = box.specialUse;
  state.page = 1;
  state.selectedUid = null;
  clearPreview();
  renderFolderPane();
  loadMessages();
}

// ---- メール一覧 ----

function clearPreview() {
  $('#preview-pane').innerHTML =
    '<div class="placeholder">メッセージを選択してください</div>';
}

// メッセージの属するアカウントID(統合トレイでは行ごとに異なる)
function msgAccountId(msg) {
  return msg.account?.id || state.accountId;
}

// 表示中ビューでのメールボックス(統合・スマートビューはINBOX基準)
function viewMailbox() {
  return state.unified || state.special ? 'INBOX' : state.mailbox;
}

// メッセージの属するメールボックス(送信済みビューなどでは行ごとに異なる)
function msgMailbox(msg) {
  return msg.mailbox || viewMailbox();
}

// 差出人のアイコン: アドレス帳に写真があれば写真、なければイニシャル
function senderAvatarHtml(fromText) {
  const email = extractEmail(fromText).toLowerCase();
  const contact = state.contacts.find((c) => c.email.toLowerCase() === email);
  if (contact?.photo) {
    return `<img class="avatar avatar-img" src="${contact.photo}" alt="">`;
  }
  const initial = (displayName(fromText)[0] || '?').toUpperCase();
  return `<span class="avatar">${escapeHtml(initial)}</span>`;
}

// ---- 本文内リンク ----

// URL とメールアドレスにマッチ(split の捕捉グループとして使う)
const LINK_RE = /(https?:\/\/[^\s<>"']+|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,})/g;

// ---- 危険なメールの見分け(なりすまし・行き先を偽ったリンク・危険な添付) ----
// 判断は public/mail-risk.js(外部とは通信しない)。ここは、その結果を画面に出す・開く前に確かめる部分

// そのメールの見分けの結果 { level: '' | 'warn' | 'danger', reasons: [{level, code, text}] }(メールごとに 1 回だけ計算)
function mailRiskOf(msg) {
  if (!msg) return { level: '', reasons: [] };
  if (msg._risk) return msg._risk;
  let links;
  let passwordForm;
  if (msg.html) {
    // DOMParser は読み取るだけ(スクリプトは動かず、画像も読み込まれない)
    try {
      const doc = new DOMParser().parseFromString(msg.html, 'text/html');
      links = [...doc.querySelectorAll('a[href], area[href]')].slice(0, 2000).map((a) => ({ href: a.getAttribute('href') || '', text: a.textContent || '' }));
      passwordForm = Boolean(doc.querySelector('input[type="password" i]'));
    } catch {}
  } else {
    links = (String(msg.text || '').match(/https?:\/\/[^\s<>"']+/g) || []).slice(0, 2000).map((u) => ({ href: u, text: u }));
    passwordForm = false;
  }
  const sender = extractEmail(msg.from).toLowerCase();
  let risk = { level: '', reasons: [] };
  try {
    risk = MailRisk.analyze(msg, {
      ownDomains: state.accounts.map((a) => String(a.email || a.user || '').split('@')[1]).filter(Boolean),
      knownSender: Boolean(sender) && state.contacts.some((c) => String(c.email || '').toLowerCase() === sender),
      links,
      passwordForm,
    });
  } catch {}
  // 「この差出人では出さない」にした相手: 注意(黄色)のうち、メールの書き方から来るものは出さない。
  // 危険(赤)と、受信サーバーが差出人を確認できていないという注意は、相手を信用していても出す(その名前をかたった別人かもしれないため)
  risk.canTrust = false;
  if (risk.level === 'warn' && sender) {
    const keep = risk.reasons.filter((r) => RISK_ALWAYS_SHOWN.has(r.code));
    if ((state.ui.riskTrusted || []).includes(sender)) {
      risk = { level: keep.length ? 'warn' : '', reasons: keep, canTrust: false };
    } else {
      risk.canTrust = keep.length < risk.reasons.length;
    }
  }
  Object.defineProperty(msg, '_risk', { value: risk, enumerable: false, configurable: true }); // (下書きや転送に写らないように、数えない項目として持つ)
  return risk;
}
const RISK_ALWAYS_SHOWN = new Set(['dmarc-fail', 'spf-fail']);

// この差出人のメールでは、注意(黄色)を今後出さない(この PC の設定)
function trustRiskSender(msg) {
  const sender = extractEmail(msg.from).toLowerCase();
  state.ui.riskTrusted = [...new Set([...(state.ui.riskTrusted || []), sender])].slice(-500);
  saveUi();
  delete msg._risk;
}

// 答えを選んでもらう窓。ブラウザの確認の窓は「OK」「キャンセル」しか出せず、何が起こるのか分かりにくいため、
// ボタンに「開く」「開かない」のように書く。最初に選ばれているのは「しない」方(Enter や Esc で進んでしまわないように)。
// opts: { title, lines: [文], reasons: [理由], yes, no, danger: 危険(赤)か, check: チェック欄の文(省くと出さない) }
// 戻り値: { ok: yes を押したか, checked: チェックを入れて yes を押したか }
let askQueue = Promise.resolve();
function askDialog(opts) {
  const show = () =>
    new Promise((resolve) => {
      const dlg = $('#ask-dialog');
      const yes = $('#ask-yes');
      const no = $('#ask-no');
      $('#ask-title').textContent = opts.title;
      const fill = (el, tag, texts) => {
        el.innerHTML = '';
        for (const t of texts || []) {
          const row = document.createElement(tag);
          row.textContent = t;
          el.appendChild(row);
        }
        el.hidden = !el.children.length;
      };
      fill($('#ask-lines'), 'p', opts.lines);
      fill($('#ask-reasons'), 'li', opts.reasons);
      $('#ask-check').checked = false;
      $('#ask-check-row').hidden = !opts.check;
      $('#ask-check-label').textContent = opts.check || '';
      yes.textContent = opts.yes;
      no.textContent = opts.no;
      yes.className = opts.danger ? 'danger' : 'primary';
      let ok = false;
      yes.onclick = () => {
        ok = true;
        dlg.close();
      };
      no.onclick = () => dlg.close();
      dlg.onclose = () => resolve({ ok, checked: ok && Boolean(opts.check) && $('#ask-check').checked });
      dlg.showModal();
      no.focus();
    });
  // (続けて 2 つ出そうとしたときは、前のものに答えてから次を出す)
  const answer = askQueue.then(show);
  askQueue = answer.catch(() => {});
  return answer;
}

// メールの上に、注意の帯を出す(問題が無ければ何も出さない)。
// rerender: 「この差出人では出さない」を押した後に、本文を描き直す処理
function renderRiskBanner(el, msg, rerender) {
  if (!el) return;
  const risk = mailRiskOf(msg);
  el.innerHTML = '';
  el.className = 'mail-risk';
  if (!risk.level) return;
  el.classList.add(risk.level === 'danger' ? 'risk-danger' : 'risk-warn');
  const title = document.createElement('div');
  title.className = 'risk-title';
  title.textContent = risk.level === 'danger' ? '🚨 このメールは危険な可能性が高いです' : '⚠️ このメールには注意が必要です';
  const list = document.createElement('ul');
  for (const r of risk.reasons.slice(0, 6)) {
    const li = document.createElement('li');
    li.textContent = r.text;
    list.appendChild(li);
  }
  const advice = document.createElement('div');
  advice.className = 'risk-advice';
  advice.textContent =
    risk.level === 'danger'
      ? '心当たりがあっても、リンクを押す・添付を開く・返信する前に、電話など別の方法で相手に確かめてください。パスワードや個人情報は入力しないでください。'
      : '心当たりのないメールなら、リンクや添付は開かないでください。迷ったら、電話など別の方法で相手に確かめてください。';
  el.append(title, list, advice);
  // 注意(黄色)だけのとき: よく知っている相手なら、今後は出さないようにできる(この PC の設定)
  if (risk.canTrust) {
    const sender = extractEmail(msg.from).toLowerCase();
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'risk-trust-btn';
    btn.textContent = `${sender} からのメールでは、この注意を出さない`;
    btn.title = 'よく知っている相手のメールで毎回出るときに。危険(赤)の知らせと、差出人を確認できないという注意は、これを押しても出ます';
    btn.onclick = async () => {
      const ans = await askDialog({
        title: 'この相手のメールでは、今後この注意を出しませんか?',
        lines: [`相手: ${sender}`, 'よく知っている相手で、このメールにも心当たりがある場合だけにしてください。'],
        yes: '今後は出さない',
        no: 'やめる',
      });
      if (!ans.ok) return;
      trustRiskSender(msg);
      renderRiskBanner(el, msg, rerender);
      if (rerender) rerender();
    };
    el.appendChild(btn);
  }
}

// リンクを開く(mailto はこのアプリの作成画面で開く)。
// ctx: { text: メールに表示されていた文字, risk: そのメールの見分けの結果, msg: そのメール, banner: 注意の帯の要素 }
// 行き先に問題があるリンクと、注意の出ているメールのリンクは、本当の行き先を見せて確かめてから開く
async function openLink(href, ctx = {}) {
  if (/^mailto:/i.test(href)) {
    const to = decodeURIComponent(href.slice(7).split('?')[0]);
    openCompose({ to });
    return;
  }
  let found = null;
  try {
    found = MailRisk.checkLink(href, ctx.text || '');
  } catch {}
  if (found && found.block) {
    toast('⚠️ このリンクは Web ページではないため、開きません(開くとプログラムが動くことがあります)', { ms: 8000 });
    return;
  }
  if (!/^https?:/i.test(href)) return;
  if (found || ctx.risk?.level) {
    let host = '';
    try {
      host = new URL(href).hostname;
    } catch {}
    const lines = [`行き先: ${host || href}`];
    if (found?.shown) lines.push(`メールの表示: ${found.shown}`);
    lines.push('心当たりがなければ、開かないでください。');
    // リンクそのものに問題が無ければ、メールに注意が出ている理由を見せる
    const risk = ctx.risk || { level: '', reasons: [] };
    const reasons = found ? [found.text] : risk.reasons.slice(0, 3).map((r) => r.text);
    if (!found && reasons.length) lines.push('このメールに注意が出ている理由:');
    // よく知っている相手なら、ここから「今後は確かめない」にもできる(帯のボタンと同じ設定。押しても確認が残る場合は出さない)
    const canTrust = !found && Boolean(ctx.msg) && risk.canTrust && !risk.reasons.some((r) => RISK_ALWAYS_SHOWN.has(r.code));
    const ans = await askDialog({
      title: 'このリンクを開きますか?',
      lines,
      reasons,
      yes: '開く',
      no: '開かない',
      danger: risk.level === 'danger' || found?.level === 'danger',
      check: canTrust ? `今後、${extractEmail(ctx.msg.from).toLowerCase()} からのメールでは、この注意を出さない` : '',
    });
    if (!ans.ok) return;
    if (ans.checked) {
      trustRiskSender(ctx.msg);
      Object.assign(risk, mailRiskOf(ctx.msg)); // いま表示している本文のリンクにも、すぐ効くように
      renderRiskBanner(ctx.banner, ctx.msg);
    }
  }
  window.open(href, '_blank', 'noopener');
}

// テキスト本文の URL・メールアドレスをクリックできるリンクにする
// (innerHTML は使わず DOM を組み立てる = 本文の HTML が実行されることはない)
function linkifyInto(container, text, ctx = {}) {
  container.innerHTML = '';
  for (const part of String(text || '').split(LINK_RE)) {
    if (!part) continue;
    if (/^https?:\/\//i.test(part)) {
      // 末尾の句読点や閉じ括弧はリンクに含めない
      const tail = (part.match(/[),.。、」』】>]+$/) || [''])[0];
      const url = tail ? part.slice(0, -tail.length) : part;
      const a = document.createElement('a');
      a.href = url;
      a.textContent = url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.onclick = (e) => {
        e.preventDefault(); // 行き先を確かめてから開く(問題が無ければ、そのまま開く)
        openLink(url, { ...ctx, text: url });
      };
      container.appendChild(a);
      if (tail) container.appendChild(document.createTextNode(tail));
    } else if (/^[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}$/.test(part)) {
      const a = document.createElement('a');
      a.href = `mailto:${part}`;
      a.textContent = part;
      a.onclick = (e) => {
        e.preventDefault();
        openCompose({ to: part });
      };
      container.appendChild(a);
    } else {
      container.appendChild(document.createTextNode(part));
    }
  }
}

// HTML メールに「外部のものを読み込まない」決まり(CSP)を付ける。メールの中に埋め込まれた画像(data:)は出る
function withRemoteBlocked(html) {
  const meta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; media-src data:">`;
  const src = String(html || '');
  // (決まりは <head> の中に置く。<head> が無ければ <html> の直後、どちらも無ければ先頭)
  if (/<head[^>]*>/i.test(src)) return src.replace(/<head[^>]*>/i, (m) => m + meta);
  if (/<html[^>]*>/i.test(src)) return src.replace(/<html[^>]*>/i, (m) => `${m}<head>${meta}</head>`);
  return meta + src;
}

// 本文表示。HTMLメールは確認してから表示(「常にHTMLで表示」も選べる)
function renderMailBody(container, msg) {
  const risk = mailRiskOf(msg);
  const linkCtx = {
    risk,
    msg,
    get banner() {
      return container.parentElement?.querySelector('.mail-risk');
    },
  };
  // 注意の出ているメールは、外部の画像などを読み込まない(開いたことが相手に伝わる・偽の画面を見せられる、を防ぐ)
  const showHtml = (blockRemote = Boolean(risk.level)) => {
    container.innerHTML = '';
    if (blockRemote) {
      const bar = document.createElement('div');
      bar.className = 'html-banner remote-blocked';
      bar.innerHTML = '🛡 安全のため、外部の画像は読み込んでいません <button type="button" class="load-remote-btn">画像を読み込む</button>';
      bar.querySelector('.load-remote-btn').onclick = () => showHtml(false);
      container.appendChild(bar);
    }
    const iframe = document.createElement('iframe');
    // allow-same-origin は高さの自動調整(中身の計測)のために必要。
    // allow-scripts は付けないのでスクリプトは実行されない
    iframe.setAttribute('sandbox', 'allow-same-origin');
    iframe.srcdoc = blockRemote ? withRemoteBlocked(msg.html) : msg.html;
    // 中身の高さに合わせて iframe を伸ばす(画像の読み込みでも再計測)
    const fit = () => {
      try {
        const doc = iframe.contentDocument;
        if (!doc) return;
        const h = Math.max(
          doc.documentElement?.scrollHeight || 0,
          doc.body?.scrollHeight || 0
        );
        if (h > 0) iframe.style.height = `${Math.min(h + 24, 50000)}px`;
      } catch {}
    };
    iframe.onload = () => {
      fit();
      try {
        for (const img of iframe.contentDocument.querySelectorAll('img')) {
          img.addEventListener('load', fit);
        }
        // リンクにマウスを乗せると、本当の行き先が出る(アプリの窓にはアドレスの表示が無いため)
        for (const a of iframe.contentDocument.querySelectorAll('a[href]')) {
          const href = a.getAttribute('href') || '';
          if (/^https?:/i.test(href)) a.title = `行き先: ${href}`;
        }
        // 本文内のリンクは新しいタブで開く(サンドボックス内では開けないため親側で開く)
        iframe.contentDocument.addEventListener('click', (e) => {
          const a = e.target.closest && e.target.closest('a[href], area[href]');
          if (!a) return;
          e.preventDefault();
          openLink(a.getAttribute('href') || '', { ...linkCtx, text: a.textContent || '' });
        });
      } catch {}
      setTimeout(fit, 300);
      setTimeout(fit, 1500);
    };
    container.appendChild(iframe);
  };
  if (!msg.html) {
    linkifyInto(container, msg.text, linkCtx); // URL・メールアドレスをリンク化
    return;
  }
  // 注意の出ているメールは、「常にHTMLで表示」でも、まず文字だけで見せる
  if (state.ui.alwaysHtml && !risk.level) {
    showHtml();
    return;
  }
  container.innerHTML = `
    <div class="html-banner">
      ${
        risk.level
          ? '🌐 HTML形式のメールです。注意が出ているため、まず文字だけで表示しています'
          : '🌐 HTML形式のメールです(画像などは表示時に読み込まれます)'
      }
      <button type="button" class="show-html-btn">HTMLで表示</button>
      <label${risk.level ? ' hidden' : ''}><input type="checkbox" class="always-html"> 今後は常にHTMLで表示</label>
    </div>
    <div class="text-fallback"></div>`;
  linkifyInto(
    container.querySelector('.text-fallback'),
    msg.text || '(テキスト版はありません。「HTMLで表示」を押してください)',
    { risk }
  );
  container.querySelector('.show-html-btn').onclick = () => {
    if (container.querySelector('.always-html').checked) {
      state.ui.alwaysHtml = true;
      saveUi();
    }
    showHtml();
  };
}

// 添付を進捗つきで取得する。大きなファイルでも「止まっている」ように
// 見えないよう、受信した割合をその場に表示する
async function fetchBlobWithProgress(url, type, onProgress) {
  const r = await fetch(url);
  if (!r.ok) {
    let m = `HTTP ${r.status}`;
    try {
      m = (await r.json()).error || m;
    } catch {}
    throw new Error(m);
  }
  const total = Number(r.headers.get('content-length')) || 0;
  if (!r.body || !r.body.getReader) {
    const buf = await r.arrayBuffer();
    return new Blob([buf], type ? { type } : undefined);
  }
  const reader = r.body.getReader();
  const chunks = [];
  let received = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    received += value.length;
    if (onProgress) onProgress(received, total);
  }
  return new Blob(chunks, type ? { type } : undefined);
}

function progressText(received, total) {
  const mb = (n) => (n / 1024 / 1024).toFixed(1);
  return total
    ? `取得中 ${Math.floor((received * 100) / total)}%`
    : `取得中 ${mb(received)}MB`;
}

// 添付ファイルを保存する。ブラウザ任せにせず、取得してから名前を付けて保存する
// (サーバーが指定した日本語のファイル名を解釈できないブラウザがあり、
//  「download」という拡張子なしのファイルになってしまうため)
// 危険な種類のファイルは、保存する前に確かめる。名前と種類で分かるものは取得の前に、
// 中身を見ないと分からないもの(名前を偽ったプログラム・ZIP の中身・パスワード付き ZIP)は取得の後に
async function confirmRiskySave(found) {
  if (!found) return true;
  const ans = await askDialog({
    title: found.level === 'danger' ? '🚨 危険な可能性が高いファイルです' : '⚠️ 注意が必要なファイルです',
    lines: ['送り主に電話などで確かめるまで、保存しないことをおすすめします。それでも保存しますか?'],
    reasons: [found.text],
    yes: '保存する',
    no: '保存しない',
    danger: found.level === 'danger',
  });
  return ans.ok;
}
async function saveAttachment(url, filename, statusEl, opts = {}) {
  if (statusEl && statusEl.dataset.busy) return; // 二重クリック防止
  let named = opts.risk || null;
  try {
    if (!named && !opts.skipNameCheck) named = MailRisk.checkAttachment({ filename, contentType: opts.contentType });
  } catch {}
  if (!(await confirmRiskySave(named))) {
    if (statusEl) {
      statusEl.textContent = ' 保存をやめました';
      setTimeout(() => (statusEl.textContent = ''), 4000);
    }
    return;
  }
  if (statusEl) {
    statusEl.dataset.busy = '1';
    statusEl.textContent = ' 取得中…';
  }
  try {
    const blob = await fetchBlobWithProgress(url, null, (received, total) => {
      if (statusEl) statusEl.textContent = ` ${progressText(received, total)}`;
    });
    // 中身を調べる(名前ですでに確かめたものは聞き直さない)
    if (!named) {
      let inside = null;
      try {
        const part = blob.size <= 64 * 1024 * 1024 ? blob : blob.slice(0, 4096);
        inside = MailRisk.checkAttachmentBytes(new Uint8Array(await part.arrayBuffer()), filename);
      } catch {}
      if (!(await confirmRiskySave(inside))) {
        if (statusEl) statusEl.textContent = ' 保存をやめました';
        return;
      }
    }
    const objUrl = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = objUrl;
    a.download = filename || 'attachment';
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(objUrl), 30000);
    if (statusEl) statusEl.textContent = ' ✓ 保存しました';
  } catch (err) {
    toast(`⚠️ 添付ファイルを取得できませんでした: ${err.message}`);
    if (statusEl) statusEl.textContent = ' ⚠️ 取得できませんでした';
  } finally {
    if (statusEl) {
      delete statusEl.dataset.busy;
      setTimeout(() => (statusEl.textContent = ''), 4000);
    }
  }
}
// 設定したアプリで添付を開く(本体が同じPCで動いているときだけ)。失敗したらダウンロードに切り替える
// app: 今回だけ使うアプリ(省くと、設定してあるいつものアプリ)
async function openAttachmentWithApp(msg, accId, mailbox, idx, statusEl, url, name, app) {
  if (statusEl && statusEl.dataset.busy) return;
  if (statusEl) {
    statusEl.dataset.busy = '1';
    statusEl.textContent = ' アプリで開いています…';
  }
  try {
    await api('/api/attachments/open', {
      method: 'POST',
      body: JSON.stringify({ account: accId, mailbox, uid: msg.uid, idx, ...(app ? { app } : {}) }),
    });
    if (statusEl) statusEl.textContent = app === 'chooser' ? ' ✓ アプリを選ぶ画面を出しました' : ' ✓ 開きました';
  } catch (err) {
    toast(`⚠️ アプリで開けませんでした: ${err.message}\nダウンロードに切り替えます`);
    if (statusEl) delete statusEl.dataset.busy;
    return saveAttachment(url, name || 'attachment', statusEl);
  } finally {
    if (statusEl) {
      delete statusEl.dataset.busy;
      setTimeout(() => (statusEl.textContent = ''), 4000);
    }
  }
}

// 添付のプレビューを開閉する。画像も PDF もメール画面の中に表示するので、
// 見終わったら「✕ 閉じる」で元のメールにそのまま戻れる
function closeAttachmentPreview(container) {
  const box = container.querySelector('.att-preview');
  if (box) {
    if (box.dataset.blobUrl) URL.revokeObjectURL(box.dataset.blobUrl);
    box.remove();
  }
  container
    .querySelectorAll('.att-preview-btn')
    .forEach((b) => (b.textContent = b.dataset.label || '👁 プレビュー'));
}

async function toggleAttachmentPreview(container, url, opts) {
  const { btn, label, isImage, filename, contentType } = opts;
  const shown = container.querySelector('.att-preview');
  if (shown && shown.dataset.url === url) {
    closeAttachmentPreview(container); // もう一度押すと閉じる
    return;
  }
  btn.disabled = true;
  btn.textContent = '読み込み中…';
  try {
    const blob = await fetchBlobWithProgress(
      url,
      isImage ? contentType || 'image/png' : 'application/pdf',
      (received, total) => (btn.textContent = progressText(received, total))
    );
    closeAttachmentPreview(container);
    const blobUrl = URL.createObjectURL(blob);
    const box = document.createElement('div');
    box.className = 'att-preview';
    box.dataset.url = url;
    box.dataset.blobUrl = blobUrl;
    box.innerHTML =
      `<div class="att-preview-bar"><span>${escapeHtml(filename)}</span>` +
      `<button type="button" class="att-preview-close">✕ 閉じる</button></div>`;
    const view = document.createElement(isImage ? 'img' : 'iframe');
    view.className = isImage ? 'att-image' : 'pdf-frame';
    view.dataset.url = url;
    view.src = blobUrl;
    box.appendChild(view);
    container.appendChild(box);
    box.querySelector('.att-preview-close').onclick = () =>
      closeAttachmentPreview(container);
    btn.textContent = '✕ 閉じる';
    box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  } catch (err) {
    toast(`⚠️ プレビューを読み込めませんでした: ${err.message}`);
  } finally {
    btn.disabled = false;
    if (btn.textContent.startsWith('読み込み中') || btn.textContent.startsWith('取得中')) {
      btn.textContent = label;
    }
  }
}

// 添付ファイル一覧(ダウンロードリンク + プレビュー)
function renderAttachments(container, msg, accId, mailbox) {
  container.innerHTML = '';
  if (!msg.attachments?.length) return;
  const box = document.createElement('div');
  box.className = 'attachments';
  // 2件以上は一括ダウンロード(ZIP)ボタンを出す
  if (msg.attachments.length >= 2) {
    const zipUrl =
      `/api/messages/${msg.uid}/attachments.zip` +
      `?account=${encodeURIComponent(accId)}&mailbox=${encodeURIComponent(mailbox)}`;
    const all = document.createElement('div');
    all.className = 'attachment-row';
    all.innerHTML = `<a class="zip-all" href="${zipUrl}">⬇ すべてダウンロード (${msg.attachments.length}件をZIPで)</a><span class="att-status dim"></span>`;
    const zipLink = all.querySelector('a');
    zipLink.onclick = (e) => {
      e.preventDefault();
      // まとめて保存するときも、危険な種類の添付が入っていれば先に確かめる(危険なものを先に見せる)
      const risky = msg.attachments.map((x) => MailRisk.checkAttachment(x)).filter(Boolean);
      const worst = risky.find((r) => r.level === 'danger') || risky[0] || null;
      saveAttachment(
        zipUrl,
        `${(msg.subject || 'attachments').slice(0, 40)}.zip`,
        all.querySelector('.att-status'),
        { risk: worst, skipNameCheck: true }
      );
    };
    box.appendChild(all);
  }
  msg.attachments.forEach((a, i) => {
    const url =
      `/api/messages/${msg.uid}/attachment/${i}` +
      `?account=${encodeURIComponent(accId)}&mailbox=${encodeURIComponent(mailbox)}`;
    const row = document.createElement('div');
    row.className = 'attachment-row';
    const ctype = (a.contentType || '').toLowerCase();
    const name = a.filename || '';
    const isPdf = ctype.includes('pdf') || /\.pdf$/i.test(name);
    const isImage =
      ctype.startsWith('image/') || /\.(png|jpe?g|gif|webp|bmp)$/i.test(name);
    const label = isImage ? '🖼 表示' : '👁 プレビュー';
    row.innerHTML = `📎 <a href="${url}" download="${escapeHtml(
      name || 'attachment'
    )}">${escapeHtml(name || '無題')}</a>
      <span class="dim">(${Math.ceil((a.size || 0) / 1024)} KB)</span><span class="att-status dim"></span>
      ${
        isPdf || isImage
          ? `<button type="button" class="pdf-preview-btn att-preview-btn">${label}</button>`
          : ''
      }`;
    const link = row.querySelector('a');
    const status = row.querySelector('.att-status');
    // 危険な種類の添付には印を付ける(マウスを乗せると理由が出る。保存の前にも確かめる)
    const attRisk = MailRisk.checkAttachment(a);
    if (attRisk) {
      const mark = document.createElement('span');
      mark.className = `att-risk ${attRisk.level === 'danger' ? 'risk-danger' : 'risk-warn'}`;
      mark.textContent = attRisk.level === 'danger' ? '🚨 危険' : '⚠️ 注意';
      mark.title = attRisk.text;
      link.after(mark);
    }
    // このPCで「アプリで開く」が設定されている種類のファイルは、名前のクリックでそのアプリが開く。
    // 保存したいときのために「⬇ 保存」も横に出す
    const ext = (name.split('.').pop() || '').toLowerCase();
    const openApp = state.localClient && (state.openWith || {})[ext];
    // PDF は、開くアプリをその場で選べる(今回だけ別のアプリで開く・いつも使うアプリを決める)
    if (state.localClient && ext === 'pdf') {
      const choose = document.createElement('button');
      choose.type = 'button';
      choose.className = 'att-choose-btn';
      choose.textContent = '▾ アプリを選んで開く';
      choose.title = '開くアプリを選ぶ';
      choose.onclick = async (e) => {
        e.stopPropagation();
        const r = choose.getBoundingClientRect();
        if (!state.openApps) await loadOpenWith();
        const openOnce = (app) => openAttachmentWithApp(msg, accId, mailbox, i, status, url, name, app);
        const always = async (app, label) => {
          try {
            const res = await api('/api/open-with', { method: 'POST', body: JSON.stringify({ pdf: app }) });
            state.openWith = res.openWith || {};
            toast(`PDF は、これから ${label} で開きます(名前を押すと開きます)`);
            renderAttachments(container, msg, accId, mailbox);
          } catch (err) {
            toast(`⚠️ ${err.message}`);
          }
        };
        const current = (state.openWith || {}).pdf;
        const items = [];
        for (const a of openAppsFor('pdf')) items.push({ label: `${a.name} で開く`, action: () => openOnce(a.path) });
        items.push({ label: 'Windows の既定のアプリで開く', action: () => openOnce('default') });
        if (state.openChooser) items.push({ label: 'ほかのアプリを選ぶ…(Windows の選ぶ画面)', action: () => openOnce('chooser') });
        for (const a of openAppsFor('pdf')) {
          if (a.path !== current) items.push({ label: `いつも ${a.name} で開くようにする`, action: () => always(a.path, a.name) });
        }
        if (current !== 'default') items.push({ label: 'いつも Windows の既定のアプリで開くようにする', action: () => always('default', '既定のアプリ') });
        if (current) items.push({ label: 'いつもの設定をやめる(名前を押すとダウンロード)', action: () => always('', 'ダウンロード') });
        showCtxMenu(r.left, r.bottom + 2, items);
      };
      row.appendChild(choose);
    }
    if (openApp) {
      link.title = openApp === 'default' ? '既定のアプリで開く' : `${openApp} で開く`;
      link.onclick = (e) => {
        e.preventDefault();
        openAttachmentWithApp(msg, accId, mailbox, i, status, url, name);
      };
      const save = document.createElement('a');
      save.href = url;
      save.className = 'att-save';
      save.textContent = '⬇ 保存';
      save.onclick = (e) => {
        e.preventDefault();
        saveAttachment(url, name || 'attachment', status, { contentType: ctype });
      };
      status.before(save);
    } else {
      link.onclick = (e) => {
        e.preventDefault(); // 画面が添付ファイルに切り替わってしまわないように
        saveAttachment(url, name || 'attachment', status, { contentType: ctype });
      };
    }
    const btn = row.querySelector('.att-preview-btn');
    if (btn) {
      btn.dataset.label = label;
      btn.onclick = () =>
        toggleAttachmentPreview(container, url, {
          btn,
          label,
          isImage,
          filename: name || '添付ファイル',
          contentType: ctype,
        });
    }
    box.appendChild(row);
  });
  container.appendChild(box);
}

// ---- 削除の「元に戻す」 ----
// 削除はすぐにはサーバーへ送らず、画面から消すだけにして数秒待つ。
// その間に「元に戻す」を押せば取り消せる。時間が過ぎたら実際に削除する

let pendingDelete = null; // { groups, keys(Set), timer }
if (window.undoDelayMs === undefined) window.undoDelayMs = 6000;

async function executeDelete(groups) {
  let mode = 'trash';
  await Promise.all(
    groups.map(({ accId, mailbox, uids }) =>
      api('/api/messages/bulk-delete', {
        method: 'POST',
        body: JSON.stringify({ account: accId, mailbox, uids }),
      })
        .then((r) => {
          if (r.mode === 'purge') mode = 'purge';
        })
        .catch((err) => toast(`⚠️ ${err.message}`))
    )
  );
  invalidateListCache();
  refreshBadges();
  return mode;
}

function flushPendingDelete() {
  if (!pendingDelete) return Promise.resolve();
  const pending = pendingDelete;
  pendingDelete = null;
  clearTimeout(pending.timer);
  return executeDelete(pending.groups).then(() => {
    state.loadedMessages = (state.loadedMessages || []).filter(
      (m) => !pending.keys.has(`${msgAccountId(m)}:${m.uid}`)
    );
  });
}

async function requestDelete(groups, count) {
  clearPreview();
  if (!window.undoDelayMs) {
    // 猶予なし(テスト用): 従来どおり先にサーバーへ反映してから描き直す
    const mode = await executeDelete(groups);
    toast(mode === 'trash' ? 'ゴミ箱に移動しました' : '完全に削除しました');
    await loadMessages();
    return;
  }
  await flushPendingDelete(); // 前の削除が保留中なら先に確定させる
  const keys = new Set();
  for (const g of groups) for (const uid of g.uids) keys.add(`${g.accId}:${uid}`);
  pendingDelete = {
    groups,
    keys,
    timer: setTimeout(() => flushPendingDelete(), window.undoDelayMs),
  };
  renderList();
  updateMailBulkbar();
  toast(`${count} 件を削除しました`, {
    actionLabel: '元に戻す',
    ms: window.undoDelayMs,
    onAction: () => {
      if (!pendingDelete) return;
      clearTimeout(pendingDelete.timer);
      pendingDelete = null;
      renderList();
      toast('元に戻しました');
    },
  });
}

// 画面を閉じるときに保留中の削除が消えないよう、確実に送ってから閉じる
window.addEventListener('beforeunload', () => {
  if (!pendingDelete) return;
  for (const g of pendingDelete.groups) {
    navigator.sendBeacon(
      '/api/messages/bulk-delete',
      new Blob([JSON.stringify({ account: g.accId, mailbox: g.mailbox, uids: g.uids })], {
        type: 'application/json',
      })
    );
  }
  pendingDelete = null;
});

// ---- 直前の操作を一覧の再描画から守る ----
// ★・↩・既読/未読を切り替えた直後に、それより前から取得中だった一覧が届くと、
// 古い内容で上書きされてマークが消えたように見える。操作内容を覚えておき、
// 「操作より前に始まった取得」の結果には後から反映する

const flagOverrides = new Map();

// 未読バッジを操作の瞬間に増減させる(サーバーの数え直しは3分ごとの
// 自動更新に任せると「読んだのにバッジが減らない」時間差が生まれるため)
function bumpUnread(accId, delta) {
  const cur = state.unreadCounts?.[accId];
  if (typeof cur !== 'number') return;
  state.unreadCounts[accId] = Math.max(0, cur + delta);
  renderFolderPane();
}

function rememberFlag(msg, patch) {
  // 既読/未読が変わったら、受信トレイのメールに限りバッジへ即反映
  if (patch.seen !== undefined && Boolean(msg.seen) !== Boolean(patch.seen) && msgMailbox(msg) === 'INBOX') {
    bumpUnread(msgAccountId(msg), patch.seen ? -1 : 1);
  }
  flagOverrides.set(`${msgAccountId(msg)}:${msg.uid}`, {
    ...(flagOverrides.get(`${msgAccountId(msg)}:${msg.uid}`) || {}),
    ...patch,
    at: Date.now(),
  });
  Object.assign(msg, patch);
}

// 一覧が描き直されていても、そのメールの行を今のDOMから探して表示を合わせる
// (開いたときの行をつかんだままだと、再描画後は画面に無い行を触ってしまう)
function refreshRowFlags(msg) {
  applyFlagOverrides([msg]); // 別の場所で付けた★なども取り込んでから反映する
  const key = `${msgAccountId(msg)}:${msg.uid}`;
  const row = document.querySelector(`#list-items tr[data-key="${CSS.escape(key)}"]`);
  if (!row) return;
  row.classList.toggle('unread', !msg.seen);
  row.querySelector('.mark-star')?.classList.toggle('on', Boolean(msg.flagged));
  row.querySelector('.mark-reply')?.classList.toggle('on', Boolean(msg.needsReply));
}

// 取得のタイミングに左右されないよう、覚えている操作は描画のたびに反映する
function applyFlagOverrides(messages) {
  const limit = Date.now() - 2 * 60 * 1000; // 念のための期限
  for (const [k, v] of flagOverrides) if (v.at < limit) flagOverrides.delete(k);
  for (const m of messages) {
    const o = flagOverrides.get(`${msgAccountId(m)}:${m.uid}`);
    if (!o) continue;
    const { at, ...patch } = o;
    Object.assign(m, patch);
  }
  return messages;
}

// サーバーから届いた内容が操作に追いついていれば、覚えておく必要はない。
// 判定は必ず「サーバーから来たそのままの値」で行う(画面側で書き換えた値で
// 判定すると、まだ反映されていないのに忘れてしまう)
function reconcileFlagOverrides(serverMessages) {
  for (const m of serverMessages) {
    const key = `${msgAccountId(m)}:${m.uid}`;
    const o = flagOverrides.get(key);
    if (!o) continue;
    const { at, ...patch } = o;
    if (Object.entries(patch).every(([k, v]) => m[k] === v)) flagOverrides.delete(key);
  }
}

// 重要(★)/要返信(↩)マークの切り替え
async function toggleMark(msg, key) {
  const next = !msg[key];
  await api(
    `/api/messages/${msg.uid}/flags?account=${encodeURIComponent(msgAccountId(msg))}` +
      `&mailbox=${encodeURIComponent(msgMailbox(msg))}`,
    { method: 'POST', body: JSON.stringify({ [key]: next }) }
  );
  rememberFlag(msg, { [key]: next });
  refreshRowFlags(msg);
}

// 一覧の「通信相手」に出す相手。自分が差出人のメール(送信済み・自分宛BCCの
// 送信控え)は、自分の名前ではなく宛先を「→」付きで表示する
// アドレス帳に登録済みなら登録名を返す(後から登録した相手も、一覧・ヘッダーに即反映)
function contactNameFor(email) {
  const key = String(email || '').toLowerCase();
  if (!key) return '';
  const c = (state.contacts || []).find((x) => (x.email || '').toLowerCase() === key);
  return (c && c.name) || '';
}

// "名前 <a@x>, b@y" を、登録名 > メールの表示名 > アドレス の順で人が読める形にする
function friendlyAddrText(addrText) {
  return String(addrText || '')
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => {
      const email = extractEmail(part);
      return contactNameFor(email) || displayName(part) || email;
    })
    .join(', ');
}

function correspondentOf(msg) {
  const inSentBox = !state.unified && !state.special && state.mailboxSpecialUse === '\\Sent';
  const fromEmail = extractEmail(msg.from || '').toLowerCase();
  const fromMe =
    Boolean(fromEmail) &&
    state.accounts.some((a) => (a.email || '').toLowerCase() === fromEmail);
  if ((inSentBox || fromMe) && msg.to) return `→ ${friendlyAddrText(msg.to)}`;
  return friendlyAddrText(msg.from);
}

// メールの大きさ(本文と添付を合わせた情報量)を短く表示
function formatSize(bytes) {
  const n = Number(bytes) || 0;
  if (!n) return '';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
  return `${(n / 1024 / 1024).toFixed(n < 10 * 1024 * 1024 ? 1 : 0)} MB`;
}

function buildMessageRow(msg) {
  const tr = document.createElement('tr');
  tr.className = msg.seen ? '' : 'unread';
  // 要返信のまま3日以上経過したメールは色を変えて放置を防ぐ
  if (msg.needsReply && Date.now() - new Date(msg.date).getTime() > 3 * 86400000) {
    tr.classList.add('overdue');
  }
  tr.dataset.uid = msg.uid;
  // 「通信相手」は、自分が送ったメールなら宛先、受け取ったメールなら差出人。
  // 自分宛のBCCで受信トレイに入った送信控えも、宛先が出るようにする
  const corr = correspondentOf(msg);
  const accChip = msg.account
    ? `<span class="acc-chip" style="background:${escapeHtml(
        msg.account.avatarColor || '#1373d9'
      )}">${escapeHtml(msg.account.avatarText || msg.account.name.slice(0, 2))}</span>`
    : '';
  const msgKey = `${msgAccountId(msg)}:${msg.uid}`;
  tr.dataset.key = msgKey;
  tr._msg = msg;
  if (msgKey === state.selectedKey) tr.className += ' selected'; // 追加読み込み後も選択を保つ
  if (state.selectedMsgs.has(msgKey)) tr.className += ' picked'; // 複数選択中の行も色を保つ
  tr.innerHTML = `
    <td class="sel"><input type="checkbox" ${
      state.selectedMsgs.has(msgKey) ? 'checked' : ''
    }></td>
    <td class="dot"><span></span></td>
    <td class="mark mark-star ${msg.flagged ? 'on' : ''}" title="重要">★</td>
    <td class="mark mark-reply ${msg.needsReply ? 'on' : ''}" title="要返信">↩</td>
    <td>${accChip}${
      msg.hasAttachment ? '<span class="att-clip" title="添付ファイルあり">📎</span>' : ''
    }${escapeHtml(msg.subject)}</td>
    <td class="dim" title="${escapeHtml(corr)}">${escapeHtml(displayName(corr))}</td>
    <td class="dim">${formatDate(msg.date)}</td>
    <td class="dim size${(msg.size || 0) >= 1024 * 1024 ? ' big' : ''}" title="${msg.size ? `${Number(msg.size).toLocaleString('ja-JP')} バイト` : ''}">${formatSize(msg.size)}</td>`;
  const selBox = tr.querySelector('input[type="checkbox"]');
  selBox.onclick = (e) => e.stopPropagation();
  selBox.onchange = () => {
    setRowSelected(tr, selBox.checked); // 選択の記録と行の色付けを一元化
    selAnchorKey = msgKey; // チェックした行を Shift 範囲選択の起点にもする
    updateMailBulkbar();
  };
  tr.querySelector('.mark-star').onclick = (e) => {
    e.stopPropagation();
    toggleMark(msg, 'flagged').catch((err) => toast(`⚠️ ${err.message}`));
  };
  tr.querySelector('.mark-reply').onclick = (e) => {
    e.stopPropagation();
    toggleMark(msg, 'needsReply').catch((err) => toast(`⚠️ ${err.message}`));
  };
  tr.onclick = (e) => {
    // Ctrl(⌘)+クリック: 開かずに選択をトグル
    if (e.ctrlKey || e.metaKey) {
      setRowSelected(tr, !state.selectedMsgs.has(msgKey));
      selAnchorKey = msgKey;
      updateMailBulkbar();
      return;
    }
    // Shift+クリック: 直前にクリックした行からの範囲を選択
    // (Ctrl+Shift+クリックなら、今の選択を残したまま範囲を足す)
    if (e.shiftKey) {
      selectRangeTo(tr, e.ctrlKey || e.metaKey);
      return;
    }
    selAnchorKey = msgKey;
    openMessage(msg, tr);
  };
  tr.ondblclick = () => openMessageWindow(msg); // ダブルクリックで別ウィンドウに開く
  // 右クリック: 選択中のメール(未選択の行ならその1通)にまとめて操作
  tr.oncontextmenu = (e) => {
    e.preventDefault();
    if (!state.selectedMsgs.has(msgKey)) {
      // 選択に含まれていない行を右クリック → その行だけを対象にする
      visibleRows().forEach((r) => setRowSelected(r, false));
      state.selectedMsgs.clear();
      setRowSelected(tr, true);
      selAnchorKey = msgKey;
      updateMailBulkbar();
    }
    const n = state.selectedMsgs.size;
    const msgs = [...state.selectedMsgs.values()];
    const anyUnread = msgs.some(looksUnread);
    const anyUnstarred = msgs.some((m) => !m.flagged);
    const anyNoReply = msgs.some((m) => !m.needsReply);
    const label = (t) => (n > 1 ? `${t}(${n}件)` : t);
    showCtxMenu(e.clientX, e.clientY, [
      anyUnread
        ? { label: label('✅ 既読にする'), action: () => mailBulkFlags({ seen: true }).then((ok) => ok && toast('既読にしました')) }
        : { label: label('📩 未読にする'), action: () => mailBulkFlags({ seen: false }).then((ok) => ok && toast('未読にしました')) },
      anyUnstarred
        ? { label: label('★ 重要を付ける'), action: () => mailBulkFlags({ flagged: true }) }
        : { label: label('☆ 重要を外す'), action: () => mailBulkFlags({ flagged: false }) },
      anyNoReply
        ? { label: label('↩ 要返信を付ける'), action: () => mailBulkFlags({ needsReply: true }) }
        : { label: label('↩ 要返信を外す'), action: () => mailBulkFlags({ needsReply: false }) },
      ...junkMenuItems(msgs, label),
      {
        label: label('🗑️ 削除'),
        action: async () => {
          if (mailBulkBusy) return;
          const groups = selectedUidsByAccount();
          await runMailBulk(`${n} 件を削除中…`, async () => {
            state.selectedMsgs.clear();
            await requestDelete(groups, n);
          });
        },
      },
    ]);
  };
  return tr;
}

// メールを別ウィンドウで開く
function openMessageWindow(msgMeta) {
  const accId = msgAccountId(msgMeta);
  const w = window.open(
    `?standalone=msg&account=${encodeURIComponent(accId)}` +
      `&mailbox=${encodeURIComponent(msgMailbox(msgMeta))}&uid=${msgMeta.uid}&boot=${encodeURIComponent(state.bootId || '')}`,
    '_blank',
    'width=980,height=760'
  );
  if (!w) openMessageTab(msgMeta); // ポップアップがブロックされたらタブで開く
}

// ---- キーボードでメールを移動(↓=次のメール、↑=前のメール) ----

let navPreviewTimer = null;

// 行の選択表示だけ先に動かし、キー入力が落ち着いてから本文を読み込む
// (連打しても途中のメールを全部開かない=速い・全部既読にならない)
function selectRowForPreview(tr) {
  state.selectedKey = tr.dataset.key;
  $$('#list-items tr').forEach((el) => el.classList.remove('selected'));
  tr.classList.add('selected');
  clearTimeout(navPreviewTimer);
  const key = tr.dataset.key;
  navPreviewTimer = setTimeout(() => {
    // 追加読み込みなどで行が作り直されていても、同じメールの行を探して開く
    const cur = document.querySelector(`#list-items tr[data-key="${CSS.escape(key)}"]`) || tr;
    if (cur._msg) openMessage(cur._msg, cur);
  }, 250);
}

// Delete / Backspace: 選択中のメールを削除(「元に戻す」付き)。
// チェックで複数選んでいればそれらを、そうでなければ開いている1通を削除し、
// 次のメールを選択する。入力欄・ダイアログの中では何もしない
document.addEventListener('keydown', async (e) => {
  if (e.key !== 'Delete' && e.key !== 'Backspace') return;
  if (state.standalone || state.view !== 'mail') return;
  if (document.querySelector('dialog[open]')) return;
  const t = e.target;
  if (
    t &&
    (t.tagName === 'INPUT' ||
      t.tagName === 'TEXTAREA' ||
      t.tagName === 'SELECT' ||
      t.isContentEditable)
  ) {
    return; // 検索欄などで文字を消しているだけ
  }
  if (state.selectedMsgs.size > 0) {
    e.preventDefault();
    if (mailBulkBusy) return;
    const n = state.selectedMsgs.size;
    const groups = selectedUidsByAccount();
    await runMailBulk(`${n} 件を削除中…`, async () => {
      state.selectedMsgs.clear();
      await requestDelete(groups, n);
    });
    return;
  }
  const rows = [...document.querySelectorAll('#list-items tr[data-uid]')].filter((r) => !r.hidden);
  const idx = rows.findIndex((r) => r.classList.contains('selected'));
  if (idx === -1 || !rows[idx]._msg) return;
  e.preventDefault();
  const msg = rows[idx]._msg;
  await requestDelete([{ accId: msgAccountId(msg), mailbox: msgMailbox(msg), uids: [msg.uid] }], 1);
  // 消した位置の次(末尾なら前)のメールを選んで続けて読めるようにする
  const after = [...document.querySelectorAll('#list-items tr[data-uid]')].filter((r) => !r.hidden);
  const next = after[Math.min(idx, after.length - 1)];
  if (next) selectRowForPreview(next);
});

// Ctrl(⌘)+A: 見えている行をすべて選択 / Esc: 選択をすべて解除
document.addEventListener('keydown', (e) => {
  if (state.standalone || state.view !== 'mail') return;
  if (document.querySelector('dialog[open]')) return;
  const t = e.target;
  if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
  if ((e.ctrlKey || e.metaKey) && (e.key === 'a' || e.key === 'A')) {
    const rows = visibleRows();
    if (!rows.length) return;
    e.preventDefault();
    rows.forEach((r) => setRowSelected(r, true));
    updateMailBulkbar();
  } else if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === 'm' || e.key === 'M')) {
    // M: 選択中(なければ開いている1通)を既読に。すべて既読なら未読に戻す
    let targets = [...state.selectedMsgs.values()];
    if (!targets.length) {
      const cur = document.querySelector('#list-items tr.selected');
      if (!cur?._msg) return;
      setRowSelected(cur, true);
      targets = [cur._msg];
    }
    e.preventDefault();
    const toSeen = targets.some(looksUnread);
    mailBulkFlags({ seen: toSeen }).then((ok) => ok && toast(toSeen ? '既読にしました' : '未読にしました'));
  } else if (e.key === 'Escape' && state.selectedMsgs.size > 0) {
    e.preventDefault();
    visibleRows().forEach((r) => setRowSelected(r, false));
    state.selectedMsgs.clear();
    updateMailBulkbar();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  if (state.standalone || state.view !== 'mail') return;
  if (document.querySelector('dialog[open]')) return;
  const t = e.target;
  if (
    t &&
    (t.tagName === 'INPUT' ||
      t.tagName === 'TEXTAREA' ||
      t.tagName === 'SELECT' ||
      t.isContentEditable)
  ) {
    return; // 検索欄などの入力中はカーソルキーを奪わない
  }
  const rows = [...document.querySelectorAll('#list-items tr[data-uid]')].filter(
    (r) => !r.hidden
  );
  if (!rows.length) return;
  e.preventDefault();
  const cur = rows.findIndex((r) => r.classList.contains('selected'));
  const dir = e.key === 'ArrowDown' ? 1 : -1;
  const next =
    cur === -1
      ? dir === 1
        ? 0
        : rows.length - 1
      : Math.min(rows.length - 1, Math.max(0, cur + dir));
  // 下端に近づいたら続きを読み込む(スクロールを待たない)
  if (
    dir === 1 &&
    next >= rows.length - 3 &&
    !state.loadingMore &&
    state.loadedCount < state.total
  ) {
    state.page++;
    loadMessages(true);
  }
  if (next === cur) return;
  const tr = rows[next];
  tr.scrollIntoView({ block: 'nearest' });
  if (e.shiftKey) {
    // Shift+↑↓: 起点からこの行までを範囲選択(本文は開かない)
    if (!selAnchorKey || !rows.some((r) => r.dataset.key === selAnchorKey)) {
      selAnchorKey = rows[cur === -1 ? next : cur].dataset.key;
    }
    $$('#list-items tr').forEach((el) => el.classList.remove('selected'));
    tr.classList.add('selected');
    state.selectedKey = tr.dataset.key;
    selectRangeTo(tr, false);
    return;
  }
  selAnchorKey = tr.dataset.key; // Shift+クリックの範囲選択の起点も追従させる
  selectRowForPreview(tr);
});

// Shift/Ctrl 選択用: 範囲選択の起点と、行の選択状態の反映
let selAnchorKey = null;

function setRowSelected(tr, on) {
  const key = tr.dataset.key;
  if (on) state.selectedMsgs.set(key, tr._msg);
  else state.selectedMsgs.delete(key);
  const cb = tr.querySelector('td.sel input');
  if (cb) cb.checked = on;
  tr.classList.toggle('picked', on); // 選択中の行は色を付けて分かるようにする
}

// そのメールが画面上で「未読」として出ているか(行の表示を基準にする。
// 開いた直後など、記録の反映タイミングで msg.seen と表示がずれることがあるため)
function looksUnread(m) {
  const row = document.querySelector(
    `#list-items tr[data-key="${CSS.escape(`${msgAccountId(m)}:${m.uid}`)}"]`
  );
  return row ? row.classList.contains('unread') : !m.seen;
}

// 一覧で見えている行(スレッドで畳まれた行を除く)
function visibleRows() {
  return [...document.querySelectorAll('#list-items tr[data-key]')].filter((r) => !r.hidden);
}

// 起点(selAnchorKey)から指定の行までを範囲選択する。additive=true なら今の選択に足す
function selectRangeTo(tr, additive = false) {
  const rows = visibleRows();
  const ai = rows.findIndex((r) => r.dataset.key === selAnchorKey);
  const bi = rows.indexOf(tr);
  const [from, to] = ai === -1 ? [bi, bi] : [Math.min(ai, bi), Math.max(ai, bi)];
  if (!additive) state.selectedMsgs.clear();
  rows.forEach((r, i) => {
    const inRange = i >= from && i <= to;
    if (inRange) setRowSelected(r, true);
    else if (!additive) setRowSelected(r, false);
  });
  updateMailBulkbar();
}

function listQueryParams() {
  let p = `&page=${state.page}`;
  if (state.searchQ) p += `&q=${encodeURIComponent(state.searchQ)}`;
  if (state.unreadOnly) p += '&unseen=1';
  if (state.listFilter.flagged) p += '&flagged=1';
  if (state.listFilter.needsReply) p += '&needsReply=1';
  const sort = state.ui.sort || {};
  if (sort.key === 'size') p += `&sort=size&dir=${sort.dir === 'asc' ? 'asc' : 'desc'}`;
  return p;
}

// 未読・★・↩のどれかで絞り込んでいるか
function anyListFilter() {
  return Boolean(state.unreadOnly || state.listFilter.flagged || state.listFilter.needsReply);
}

// 一覧の並べ替え(既定は日付の新しい順。見出しのクリックで昇順/降順を切り替え)
function sortForList(msgs) {
  const { key = 'date', dir = 'desc' } = state.ui.sort || {};
  const sign = dir === 'asc' ? 1 : -1;
  const val = (m) =>
    key === 'subject'
      ? String(m.subject || '')
      : key === 'from'
        ? String(correspondentOf(m) || '').replace(/^→\s*/, '')
        : key === 'size'
          ? Number(m.size) || 0
          : new Date(m.date).getTime() || 0;
  return [...msgs].sort((a, b) => {
    const va = val(a);
    const vb = val(b);
    const c = typeof va === 'number' ? va - vb : va.localeCompare(vb, 'ja');
    return c * sign;
  });
}

// スレッド表示用: Re:/Fwd: を除いた件名で同一スレッド判定
function threadKey(subject) {
  return String(subject || '')
    .replace(/^((re|fwd?|返信|転送)[::]\s*)+/i, '')
    .trim()
    .toLowerCase();
}

// 読み込み済みメッセージから一覧を描画(フラット or スレッド)
function renderList() {
  const tbody = $('#list-items');
  tbody.innerHTML = '';
  const msgs = sortForList(
    applyFlagOverrides(state.loadedMessages || []).filter(
      (m) => !pendingDelete || !pendingDelete.keys.has(`${msgAccountId(m)}:${m.uid}`)
    )
  );
  if (!msgs.length) {
    tbody.innerHTML = '<tr><td colspan="8" class="dim">メッセージはありません</td></tr>';
    return;
  }
  if (!state.ui.threading) {
    for (const msg of msgs) tbody.appendChild(buildMessageRow(msg));
    return;
  }
  // スレッド: 同じ件名をまとめ、最新をまとめ役にする
  const groups = new Map();
  for (const msg of msgs) {
    const key = threadKey(msg.subject);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(msg);
  }
  const rendered = new Set();
  for (const msg of msgs) {
    const key = threadKey(msg.subject);
    if (rendered.has(key)) continue;
    rendered.add(key);
    const group = groups.get(key);
    const parentRow = buildMessageRow(group[0]);
    tbody.appendChild(parentRow);
    if (group.length > 1) {
      // スレッドの塊が分かるよう、まとめ役と続きに色を付ける(CSS側で着色)
      parentRow.classList.add('thread-parent');
      const childRows = group.slice(1).map((m, i) => {
        const tr = buildMessageRow(m);
        tr.classList.add('thread-child');
        if (i === group.length - 2) tr.classList.add('thread-last'); // 塊の終わり
        tr.hidden = true;
        return tr;
      });
      const badge = document.createElement('span');
      badge.className = 'thread-count';
      badge.textContent = `▸ ${group.length}`;
      badge.title = 'スレッドを展開/折りたたみ';
      badge.onclick = (e) => {
        e.stopPropagation();
        const open = childRows[0].hidden;
        childRows.forEach((tr) => (tr.hidden = !open));
        badge.textContent = `${open ? '▾' : '▸'} ${group.length}`;
      };
      parentRow.children[4].prepend(badge);
      for (const tr of childRows) tbody.appendChild(tr);
    }
  }
}

// ---- 一覧の下書き表示(前回開いたときの内容をすぐ出す) ----
// サーバーからの取得を待つ間、前回の一覧をそのまま描いておく。
// 中身は届き次第そっくり置き換わるので、体感の待ち時間が短くなる

function listCacheKey() {
  const view = state.special
    ? `smart:${state.special}`
    : state.unified
      ? 'unified'
      : `${state.accountId}:${state.mailbox}`;
  const f = `${state.unreadOnly ? 1 : 0}${state.listFilter.flagged ? 1 : 0}${state.listFilter.needsReply ? 1 : 0}`;
  return `mailapp-list-${view}:${state.searchQ || ''}:${f}:${state.ui.searchScope || 'folder'}`;
}

function saveListCache(messages, total) {
  try {
    localStorage.setItem(
      listCacheKey(),
      JSON.stringify({ total, messages: messages.slice(0, 50) })
    );
  } catch {
    // 容量が足りなければ古い一覧を捨ててから諦める
    for (const k of Object.keys(localStorage)) {
      if (k.startsWith('mailapp-list-')) localStorage.removeItem(k);
    }
  }
}

function invalidateListCache() {
  try {
    localStorage.removeItem(listCacheKey());
  } catch {}
}

function showCachedList() {
  try {
    const c = JSON.parse(localStorage.getItem(listCacheKey()) || 'null');
    if (!c?.messages?.length) return false;
    state.loadedMessages = c.messages;
    state.loadedCount = c.messages.length;
    state.total = c.total || c.messages.length;
    renderList();
    $('#page-info').textContent = '最新を確認中…';
    return true;
  } catch {
    return false;
  }
}

// 読み込みの通し番号。絞り込みやフォルダを素早く切り替えたとき、
// 先に始まった古い読み込みの結果が後から届いて新しい表示を上書きしないようにする
let loadSeq = 0;

// opts.refresh: 「受信」ボタン。メールサーバーへ新着を見に行き、その結果を待ってから表示する
// (それ以外は、この PC に取り込み済みのメールをすぐ表示し、新着の確認は裏で行う)
let listFollowUpTimer = null;
let listFollowUps = 0;
async function loadMessages(append = false, opts = {}) {
  if (!state.accountId && !state.unified && !state.special) return;
  if (append && state.loadingMore) return;
  clearTimeout(listFollowUpTimer);
  if (!opts.followUp) listFollowUps = 0;
  const force = opts.refresh ? '&refresh=1' : '';
  // 追加読み込み(スクロール)は番号を進めない: 進行中の本体の読み込みを邪魔しない
  const reqId = append ? loadSeq : ++loadSeq;
  const tbody = $('#list-items');
  if (append) {
    state.loadingMore = true;
    $('#page-info').textContent = 'さらに読み込み中…';
  } else {
    state.page = 1;
    state.selectedMsgs.clear();
    updateMailBulkbar();
    // 前回の内容をすぐ表示(無ければ従来どおり「読み込み中…」)
    if (!showCachedList()) {
      tbody.innerHTML = '<tr><td colspan="8">読み込み中…</td></tr>';
    }
    setStatus('メッセージを受信中…');
  }
  try {
    const scopeAll =
      state.ui.searchScope === 'all' && Boolean(state.searchQ || anyListFilter());
    const data = scopeAll
      ? await api(
          `/api/search-all?dummy=1${listQueryParams().replace(/&page=\d+/, '')}` // q・未読・★・↩を含む
        )
      : state.special
      ? await api(`/api/smart/${encodeURIComponent(state.special)}`)
      : state.unified
        ? await api(`/api/unified?dummy=1${listQueryParams()}${force}`)
        : await api(
            `/api/messages?account=${encodeURIComponent(state.accountId)}` +
              `&mailbox=${encodeURIComponent(state.mailbox)}${listQueryParams()}${force}`
          );
    if (reqId !== loadSeq) return; // その後に別の読み込みが始まっている(古い結果は捨てる)
    reconcileFlagOverrides(data.messages); // サーバーが追いついた操作は忘れる
    state.total = data.total;
    state.pageSize = data.pageSize;
    if (!append) {
      state.loadedMessages = [];
      state.loadedCount = 0;
      // 読み込みを待つあいだに選んだメールは、選んだままにする(以前は読み込みが終わると選択が消えていた)。
      // 「すべて選択」にしていたら、新しい一覧もすべて選ぶ
      const allOn = $('#mail-sel-all')?.checked && state.selectedMsgs.size > 0;
      const kept = new Map();
      for (const m of data.messages) {
        const k = `${msgAccountId(m)}:${m.uid}`;
        if (allOn || state.selectedMsgs.has(k)) kept.set(k, m);
      }
      state.selectedMsgs = kept;
    }
    state.loadedMessages.push(...data.messages);
    state.loadedCount += data.messages.length;
    if (!append) updateMailBulkbar(); // (一覧がそろってから: 「すべて選択」の印を正しく付ける)
    renderList();
    if (!append) saveListCache(data.messages, data.total); // 次回すぐ出せるように残す
    const filters = [
      state.searchQ ? `「${state.searchQ}」で検索` : '',
      state.unreadOnly ? '未読のみ' : '',
      state.listFilter.flagged ? '重要のみ' : '',
      state.listFilter.needsReply ? '要返信のみ' : '',
    ]
      .filter(Boolean)
      .join(' / ');
    $('#page-info').textContent =
      (state.loadedCount < state.total
        ? `${state.loadedCount} / ${state.total} 件(スクロールで続きを読み込み)`
        : `全 ${state.total} 件`) +
      (data.refreshing ? ' — 新着を確認中…' : '');
    // 新着の確認が裏で続いているあいだは、少ししてから読み直す(届いていれば一覧に出る)。
    // 続きを読み込んだあと・メールを選んでいるあいだ・ダイアログを開いているあいだは、画面を動かさない
    if (data.refreshing && !append && listFollowUps < 40) {
      const view = `${state.accountId}|${state.mailbox}|${state.unified}|${state.special}|${state.searchQ}`;
      listFollowUpTimer = setTimeout(
        () => {
          const same = view === `${state.accountId}|${state.mailbox}|${state.unified}|${state.special}|${state.searchQ}`;
          if (!same || reqId !== loadSeq || state.page > 1 || state.selectedMsgs.size || document.querySelector('dialog[open]') || mailBulkBusy) return;
          listFollowUps++;
          loadMessages(false, { followUp: true });
        },
        listFollowUps < 2 ? 3000 : 8000
      );
    }
    const viewLabel = scopeAll
      ? '全アカウントから検索'
      : state.special
        ? SMART_VIEWS.find((v) => v.key === state.special)?.label || state.special
        : state.unified
          ? 'すべての受信トレイ'
          : folderLabel();
    setStatus(`${viewLabel}${filters ? ` (${filters})` : ''}: 全 ${state.total} 件`);
  } catch (err) {
    if (reqId !== loadSeq) return; // 古い読み込みの失敗は表示しない
    if (!append) {
      if (state.loadedMessages?.length) {
        // 取得できなくても、前回の内容は消さずに残す(圏外・サーバー停止時)。
        // 原因の1行目(認証失敗など)も添えて、何が起きたか分かるようにする
        $('#page-info').textContent =
          `⚠️ 更新できませんでした(前回の内容を表示中): ${String(err.message || '').split('\n')[0].slice(0, 120)}`;
      } else {
        tbody.innerHTML = `<tr><td colspan="8">⚠️ ${escapeHtml(err.message)}</td></tr>`;
      }
    }
    setStatus(`⚠️ ${err.message}`);
  } finally {
    state.loadingMore = false;
  }
}

// ---- メール一覧の一括操作 ----

function updateMailBulkbar() {
  const n = state.selectedMsgs.size;
  $('#mail-bulkbar').hidden = n === 0;
  $('#mail-bulk-count').textContent = `${n} 件選択中:`;
  const [junkItem] = junkMenuItems([...state.selectedMsgs.values()], (t) => t);
  $('#mail-bulk-junk').hidden = !junkItem;
  if (junkItem) $('#mail-bulk-junk').textContent = junkItem.label.replace('にする', '');
  $('#mail-sel-all').checked = n > 0 && n === (state.loadedMessages || []).length;
}

// リボンは見出し行(全選択のチェックボックス)の上に重なるので、同じ操作をリボンにも置く
$('#mail-bulk-all').onclick = () => {
  $('#mail-sel-all').checked = true;
  $('#mail-sel-all').onchange();
};
$('#mail-bulk-clear').onclick = () => {
  $('#mail-sel-all').checked = false;
  $('#mail-sel-all').onchange();
};

$('#mail-sel-all').onchange = () => {
  state.selectedMsgs.clear();
  if ($('#mail-sel-all').checked) {
    for (const msg of state.loadedMessages || []) {
      state.selectedMsgs.set(`${msgAccountId(msg)}:${msg.uid}`, msg);
    }
  }
  renderList();
  updateMailBulkbar();
};

// 選択中のメールをアカウント×メールボックスごとの UID リストにまとめる
// (送信済みビューなどメールボックスが行ごとに異なるビューにも対応)
function selectedUidsByAccount() {
  const groups = new Map(); // key → { accId, mailbox, uids }
  for (const msg of state.selectedMsgs.values()) {
    const accId = msgAccountId(msg);
    const mailbox = msgMailbox(msg);
    const key = `${accId} ${mailbox}`;
    if (!groups.has(key)) groups.set(key, { accId, mailbox, uids: [] });
    groups.get(key).uids.push(msg.uid);
  }
  return [...groups.values()];
}

// 一括操作の実行中ガード(二重実行と自動更新の割り込みを防ぐ)
let mailBulkBusy = false;

async function runMailBulk(progressLabel, fn) {
  if (mailBulkBusy) return false;
  mailBulkBusy = true;
  const buttons = $$('#mail-bulkbar button');
  buttons.forEach((b) => (b.disabled = true));
  const countEl = $('#mail-bulk-count');
  const prevText = countEl.textContent;
  countEl.textContent = progressLabel;
  try {
    await fn();
    return true;
  } finally {
    mailBulkBusy = false;
    buttons.forEach((b) => (b.disabled = false));
    countEl.textContent = prevText;
  }
}

async function mailBulkFlags(flags) {
  return runMailBulk('処理中…', async () => {
    // 直前の個別操作(開いて既読など)の記録を今回の内容で上書きしておく。
    // これが無いと、古い記録が一覧の再描画時に勝ってしまい結果が見えない
    for (const m of state.selectedMsgs.values()) rememberFlag(m, flags);
    await Promise.all(
      selectedUidsByAccount().map(({ accId, mailbox, uids }) =>
        api('/api/messages/bulk-flags', {
          method: 'POST',
          body: JSON.stringify({ account: accId, mailbox, uids, ...flags }),
        }).catch((err) => toast(`⚠️ ${err.message}`))
      )
    );
    state.selectedMsgs.clear();
    await loadMessages();
    refreshBadges();
  });
}

$('#mail-bulk-read').onclick = () => {
  mailBulkFlags({ seen: true }).then((ok) => ok && toast('既読にしました'));
};
$('#mail-bulk-unread').onclick = () => {
  mailBulkFlags({ seen: false }).then((ok) => ok && toast('未読にしました'));
};
$('#mail-bulk-delete').onclick = async () => {
  const n = state.selectedMsgs.size;
  if (mailBulkBusy) return;
  const groups = selectedUidsByAccount();
  await runMailBulk(`${n} 件を削除中…`, async () => {
    state.selectedMsgs.clear();
    await requestDelete(groups, n);
  });
};

$('#mail-bulk-junk').onclick = () => {
  const [item] = junkMenuItems([...state.selectedMsgs.values()], (t) => t);
  if (item && !mailBulkBusy) item.action();
};

// ---- 迷惑メール ----

// サーバーの(POP3 はこの PC の)迷惑メールフォルダかどうか
function isJunkBox(accId, mailbox) {
  const box = (state.foldersByAcc[accId] || []).find((b) => b.path === mailbox);
  if (box) return box.specialUse === '\\Junk';
  return /junk|spam|迷惑メール/i.test(String(mailbox || ''));
}
// 自分が書いたもの(送信済み・下書き)は、迷惑メールにする対象ではない
function canJunk(accId, mailbox) {
  const box = (state.foldersByAcc[accId] || []).find((b) => b.path === mailbox);
  if (box?.specialUse) return box.specialUse !== '\\Sent' && box.specialUse !== '\\Drafts';
  return !/^sent|\/sent|\.sent|送信済|drafts|下書き/i.test(String(mailbox || ''));
}

// 選んだメールに合わせて「迷惑メールにする」か「迷惑メールではない」のどちらかを出す
function junkMenuItems(msgs, label) {
  const items = msgs.map((m) => ({ accId: msgAccountId(m), mailbox: msgMailbox(m), uid: m.uid, from: m.from }));
  if (!items.length || !items.every((i) => canJunk(i.accId, i.mailbox))) return [];
  return items.every((i) => isJunkBox(i.accId, i.mailbox))
    ? [{ label: label('✅ 迷惑メールではない'), action: () => markNotJunk(items) }]
    : [{ label: label('🚫 迷惑メールにする'), action: () => openJunkDialog(items.filter((i) => !isJunkBox(i.accId, i.mailbox))) }];
}

const junkSenderOf = (from) => MailRisk.parseAddress(from).address;
const isOwnAddress = (email) => state.accounts.some((a) => [a.email, a.user].some((x) => String(x || '').toLowerCase() === email));

function openJunkDialog(items) {
  const senders = [...new Set(items.map((i) => junkSenderOf(i.from)).filter(Boolean))];
  const known = new Set(state.contacts.map((c) => c.email.toLowerCase()));
  const own = senders.filter(isOwnAddress);
  const usable = senders.filter((s) => !own.includes(s)); // 自分のアドレスは登録できない(なりすましのメールなど)
  const inBook = usable.filter((s) => known.has(s));
  const domains = [...new Set(usable.map((s) => s.split('@').pop()))];
  const ownDomains = state.accounts.map((a) => String(a.email || a.user || '').toLowerCase().split('@').pop());
  const domain = domains.length === 1 ? domains[0] : '';
  const domainOk = Boolean(domain) && !MailRisk.FREE_MAIL.has(domain) && !ownDomains.some((d) => d === domain || d.endsWith(`.${domain}`));
  const one = items.length === 1;
  $('#junk-target').textContent = one ? `差出人: ${items[0].from || '(不明)'}` : `選んだ ${items.length} 件のメール`;
  $('#junk-label-address').textContent =
    usable.length === 1 ? `今後も ${usable[0]} からのメールは迷惑メールにする` : `今後も、選んだメールの差出人(${usable.length} 人)からのメールは迷惑メールにする`;
  $('#junk-label-domain').textContent = `今後も @${domain} からのメールはすべて迷惑メールにする(アドレス帳の人は除く)`;
  $('#junk-label-none').textContent = one ? '今回のこのメールだけ' : '今回選んだメールだけ';
  const radio = (v) => document.querySelector(`#junk-choices input[value="${v}"]`);
  radio('address').closest('label').hidden = !usable.length;
  radio('domain').closest('label').hidden = !domainOk;
  // アドレス帳の人・差出人の分からないメールは「今回だけ」を選んだ状態で出す(知り合いをうっかり登録しないように)
  radio(usable.length && !inBook.length ? 'address' : 'none').checked = true;
  $('#junk-note').textContent = inBook.length
    ? `${inBook.slice(0, 3).join('、')}${inBook.length > 3 ? ` ほか ${inBook.length - 3} 人` : ''} はアドレス帳に登録されています。本人のアドレスを騙ったメールのこともあるので、「だけ」を選んであります。`
    : own.length
      ? '差出人があなた自身のアドレスになっています(騙られたものです)。自分のアドレスは登録できません。'
      : '';
  $('#junk-confirm').onclick = async () => {
    const scope = document.querySelector('#junk-choices input:checked')?.value;
    const changes =
      scope === 'address' ? usable.map((value) => ({ value, kind: 'block' })) : scope === 'domain' ? [{ value: `@${domain}`, kind: 'block' }] : [];
    $('#junk-dialog').close();
    const ok = await moveJunk(items, true, changes);
    if (ok) toast(changes.length ? '迷惑メールへ移し、差出人を登録しました(全PC共通)' : '迷惑メールへ移しました');
  };
  $('#junk-dialog').showModal();
}

// 受信トレイへ戻す。差出人は「迷惑メールにしない」に登録する(登録済みの指定でまた移されないように)
async function markNotJunk(items) {
  const senders = [...new Set(items.map((i) => junkSenderOf(i.from)).filter((s) => s && !isOwnAddress(s)))];
  const ok = await moveJunk(items, false, senders.map((value) => ({ value, kind: 'allow' })));
  if (ok) toast('受信トレイへ戻しました。この差出人は今後、迷惑メールにしません');
}

async function moveJunk(items, junk, changes) {
  const groups = new Map();
  for (const i of items) {
    const key = JSON.stringify([i.accId, i.mailbox]);
    if (!groups.has(key)) groups.set(key, { account: i.accId, mailbox: i.mailbox, uids: [] });
    groups.get(key).uids.push(i.uid);
  }
  const errors = [];
  const ran = await runMailBulk('移動中…', async () => {
    await Promise.all(
      [...groups.values()].map((g) =>
        api('/api/messages/junk', { method: 'POST', body: JSON.stringify({ ...g, junk, changes }) }).catch((err) => errors.push(err.message))
      )
    );
    state.selectedMsgs.clear();
    clearPreview();
    invalidateListCache();
    await loadMessages();
  });
  if (!ran) {
    toast('ほかの操作の処理中です。少し待ってからもう一度押してください');
    return false;
  }
  refreshBadges();
  if (errors.length) toast(`⚠️ ${errors[0]}`);
  // 迷惑メールフォルダが新しくできたかもしれないので、並びに無いアカウントだけ読み直す
  for (const { account } of groups.values()) {
    if ((state.foldersByAcc[account] || []).some((b) => b.specialUse === '\\Junk')) continue;
    api(`/api/mailboxes?account=${encodeURIComponent(account)}`)
      .then((boxes) => {
        state.foldersByAcc[account] = boxes;
        if (state.accountId === account) state.folders = boxes;
        saveFoldersCache();
        renderFolderPane();
      })
      .catch(() => {});
  }
  return !errors.length;
}

function renderSpamSettings(cfg) {
  $('#spam-auto').checked = cfg.auto;
  $('#spam-problems').textContent = cfg.problems.map((p) => `⚠️ ${p.account}: ${p.message}`).join(' / ');
  const fill = (sel, rules, empty) => {
    const box = $(sel);
    box.innerHTML = rules.length ? '' : `<div class="hint">${empty}</div>`;
    for (const r of rules) {
      const row = document.createElement('div');
      row.className = 'spam-row';
      const value = document.createElement('span');
      value.className = 'spam-value';
      value.textContent = r.type === 'domain' ? `${r.value} (このドメインすべて)` : r.value;
      const del = document.createElement('button');
      del.type = 'button';
      del.textContent = '削除';
      del.title = 'この設定を消す';
      del.onclick = () => changeSpamSettings({ changes: [{ value: r.value, type: r.type, kind: 'off' }] });
      row.append(value, del);
      box.appendChild(row);
    }
  };
  fill('#spam-list-block', cfg.rules.filter((r) => r.kind === 'block' && r.type !== 'word'), 'まだありません。メールを開いて「🚫 迷惑メール」を押しても登録できます。');
  fill('#spam-list-word', cfg.rules.filter((r) => r.type === 'word'), 'まだありません。');
  fill('#spam-list-allow', cfg.rules.filter((r) => r.kind === 'allow'), 'まだありません。');
}

let spamChanged = false; // この画面を開いているあいだに設定を変えたか(閉じたときに一覧を読み直す)
async function changeSpamSettings(body) {
  $('#spam-error').textContent = '';
  try {
    renderSpamSettings(await api('/api/spam', { method: 'POST', body: JSON.stringify(body) }));
    spamChanged = true;
    return true;
  } catch (err) {
    $('#spam-error').textContent = `⚠️ ${err.message}`;
    return false;
  }
}

async function openSpamSettings() {
  $('#spam-error').textContent = '';
  try {
    renderSpamSettings(await api('/api/spam'));
  } catch (err) {
    toast(`⚠️ ${err.message}`);
    return;
  }
  spamChanged = false;
  $('#spam-dialog').showModal();
}
$('#spam-settings-btn').onclick = openSpamSettings;
$('#spam-auto').onchange = async () => {
  const on = $('#spam-auto').checked;
  if (!(await changeSpamSettings({ auto: on }))) $('#spam-auto').checked = !on;
};
$$('#spam-dialog .spam-add').forEach((form) => {
  form.onsubmit = async (e) => {
    e.preventDefault();
    const input = form.querySelector('input');
    if (!input.value.trim()) return;
    const type = form.dataset.type === 'word' ? 'word' : undefined;
    if (await changeSpamSettings({ changes: [{ value: input.value, type, kind: form.dataset.kind }] })) input.value = '';
    input.focus();
  };
});
$('#spam-dialog').addEventListener('close', () => {
  if (!spamChanged) return;
  invalidateListCache();
  loadMessages();
  refreshBadges();
});

// スクロールで過去のメールを追加読み込み(無限スクロール)
$('#list-scroll').addEventListener('scroll', () => {
  const el = $('#list-scroll');
  if (el.scrollTop + el.clientHeight < el.scrollHeight - 80) return;
  if (state.loadingMore || state.loadedCount >= state.total) return;
  state.page++;
  loadMessages(true);
});

// 検索の範囲(このフォルダ / 全アカウント)
$('#search-scope').onchange = () => {
  state.ui.searchScope = $('#search-scope').value;
  saveUi();
  if (state.searchQ || anyListFilter()) loadMessages();
};

// 検索(入力後少し待ってから実行)
let searchTimer = null;
$('#mail-search').oninput = () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => {
    state.searchQ = $('#mail-search').value.trim();
    loadMessages();
  }, 400);
};

// 未読のみ表示の切り替え
$('#filter-unread').onclick = () => {
  state.unreadOnly = !state.unreadOnly;
  $('#filter-unread').classList.toggle('filter-on', state.unreadOnly);
  updateListHeaders();
  loadMessages();
};

// ---- 一覧の見出し: 並べ替え(件名・通信相手・日付)と絞り込み(●★↩) ----
function updateListHeaders() {
  const { key = 'date', dir = 'desc' } = state.ui.sort || {};
  for (const [id, k] of [
    ['th-subject', 'subject'],
    ['th-corr', 'from'],
    ['th-date', 'date'],
    ['th-size', 'size'],
  ]) {
    const th = $('#' + id);
    if (!th) continue;
    const ind = th.querySelector('.sort-ind');
    if (ind) ind.textContent = key === k ? (dir === 'asc' ? '▲' : '▼') : '';
    th.classList.toggle('sorted', key === k);
  }
  $('#th-unread')?.classList.toggle('filter-on', Boolean(state.unreadOnly));
  $('#th-flagged')?.classList.toggle('filter-on', state.listFilter.flagged);
  $('#th-reply')?.classList.toggle('filter-on', state.listFilter.needsReply);
}

function setListSort(k) {
  const cur = state.ui.sort || { key: 'date', dir: 'desc' };
  state.ui.sort =
    cur.key === k
      ? { key: k, dir: cur.dir === 'asc' ? 'desc' : 'asc' } // 同じ列: 昇順⇔降順
      : { key: k, dir: k === 'date' || k === 'size' ? 'desc' : 'asc' }; // 日付は新しい順、サイズは大きい順、他は昇順から
  saveUi();
  updateListHeaders();
  // サイズ順はフォルダ全体から並べ直す(読み込み済みの分だけでなく)ので、本体から取り直す
  if (k === 'size' || cur.key === 'size') {
    state.page = 1;
    loadMessages();
  } else {
    renderList();
  }
}

for (const [id, k] of [
  ['th-subject', 'subject'],
  ['th-corr', 'from'],
  ['th-date', 'date'],
  ['th-size', 'size'],
]) {
  const th = $('#' + id);
  if (!th) continue;
  th.onclick = (e) => {
    if (e.target.classList.contains('col-grip')) return; // 幅の調整つまみは対象外
    setListSort(k);
  };
}
if ($('#th-unread')) $('#th-unread').onclick = () => $('#filter-unread').click();
if ($('#th-flagged')) {
  $('#th-flagged').onclick = () => {
    state.listFilter.flagged = !state.listFilter.flagged;
    updateListHeaders();
    loadMessages();
  };
}
if ($('#th-reply')) {
  $('#th-reply').onclick = () => {
    state.listFilter.needsReply = !state.listFilter.needsReply;
    updateListHeaders();
    loadMessages();
  };
}

function folderLabel() {
  return state.mailbox === 'INBOX'
    ? FOLDER_NAMES.INBOX
    : FOLDER_NAMES[state.mailboxSpecialUse] || state.mailbox;
}

// ---- メッセージ表示 ----

// サーバー上の「下書き」フォルダ(Gmail などで作った下書きが入る)かどうか
function isDraftsBox(accId, mailbox) {
  const box = (state.foldersByAcc[accId] || []).find((b) => b.path === mailbox);
  if (box) return box.specialUse === '\\Drafts';
  return /drafts|下書き/i.test(String(mailbox || ''));
}

// HTML の本文を、作成画面に入れられる文字だけの本文に直す(段落・改行・箇条書きの区切りは残す)
function htmlToPlainText(html) {
  if (!html) return '';
  try {
    const doc = new DOMParser().parseFromString(String(html), 'text/html');
    doc.querySelectorAll('script,style,head,title,noscript,template').forEach((el) => el.remove());
    const BLOCK = /^(P|DIV|LI|TR|H[1-6]|BLOCKQUOTE|PRE|TABLE|UL|OL|SECTION|ARTICLE|HEADER|FOOTER|HR|DT|DD)$/;
    let out = '';
    const walk = (node) => {
      for (const n of node.childNodes) {
        if (n.nodeType === 3) {
          out += n.nodeValue.replace(/\s+/g, ' ');
        } else if (n.nodeType === 1) {
          const tag = n.tagName;
          if (tag === 'BR') {
            out += '\n';
            continue;
          }
          const block = BLOCK.test(tag);
          if (block && out && !out.endsWith('\n')) out += '\n';
          if (tag === 'LI') out += '・';
          if (tag === 'PRE') out += n.textContent;
          else walk(n);
          if (tag === 'TD' || tag === 'TH') out += ' ';
          if (block && !out.endsWith('\n')) out += '\n';
          if (tag === 'P') out += '\n'; // (段落のあいだは 1 行空ける)
        }
      }
    };
    walk(doc.body);
    return out
      .replace(/\u00a0/g, ' ')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n[ \t]+/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  } catch {
    return '';
  }
}

// メールの本文を文字で取り出す。文字だけの版が無い(HTML だけで書かれた)メールは、HTML から取り出す。
// (返信の引用・転送・下書きの編集に使う。以前は文字だけの版しか見ておらず、HTML だけのメールでは本文が空になっていた)
function msgPlainText(msg) {
  const text = String(msg?.text || '');
  return text.trim() ? text : htmlToPlainText(msg?.html);
}

const sameServerDraft = (a, b) => Boolean(a && b) && a.account === b.account && a.mailbox === b.mailbox && String(a.uid) === String(b.uid);

// サーバー上の下書きを作成画面で開く(編集・添付の追加・送信ができる)。
// 元の下書きに付いていた添付は転送と同じ仕組みで引き継ぎ、送信したら下書きは消す。
// 編集して保存すると、サーバー上の下書きそのものを書き換える(saveComposeToServerDraft)
async function openServerDraft(msg, accId, mailbox) {
  const link = { account: accId, mailbox, uid: msg.uid };
  // 前に開いて編集した続きがこのアプリの中に残っていれば(書き換えの途中で回線が切れた・窓が不意に閉じた など)、
  // 古い本文ではなく、その続きを開く
  // (メインの画面では、窓を開く操作を待たせないよう、手元の一覧から探す)
  const locals = state.standalone ? await api('/api/drafts').catch(() => []) : state.drafts || [];
  const local = locals.find((d) => sameServerDraft(d.serverDraft, link));
  if (local) {
    openCompose(
      { account: local.account || accId, to: local.to, cc: local.cc, bcc: local.bcc, subject: local.subject, text: local.text },
      null,
      { draftId: local.id, forwardFrom: link, serverDraft: link, resumed: true, fileNames: local.fileNames || [] }
    );
    return;
  }
  openCompose(
    {
      // (差出人を別のアカウントに変えて保存した下書きなら、その差出人で開く)
      account: state.accounts.find((a) => a.hasPass && (a.email || '').toLowerCase() === extractEmail(msg.from).toLowerCase())?.id || accId,
      to: splitAddresses(msg.to).join(', '),
      cc: splitAddresses(msg.cc).join(', '),
      bcc: splitAddresses(msg.bcc).join(', '),
      subject: msg.subject === '(件名なし)' ? '' : msg.subject || '',
      text: msgPlainText(msg),
    },
    null,
    { forwardFrom: link, serverDraft: link }
  );
}

// どのメールへの返信か(送るときに In-Reply-To / References として付け、相手のメールソフトで同じ会話にまとまる)
const replyLink = (msg, accId, mailbox) => ({
  replyOf: { account: accId, mailbox, uid: msg.uid, messageId: msg.messageId || '', references: msg.references || '' },
});

let openMessageSeq = 0; // 連続で開いたとき、後から完了した古い取得でプレビューを上書きしない

async function openMessage(msgMeta, rowEl) {
  const seq = ++openMessageSeq;
  state.selectedUid = msgMeta.uid;
  state.selectedKey = rowEl.dataset.key || null;
  const accId = msgAccountId(msgMeta);
  const mailbox = msgMailbox(msgMeta);
  $$('#list-items tr').forEach((el) => el.classList.remove('selected'));
  rowEl.classList.add('selected');
  const view = $('#preview-pane');
  view.innerHTML = '<div class="placeholder">読み込み中…</div>';
  try {
    const msg = await api(
      `/api/messages/${msgMeta.uid}?account=${encodeURIComponent(accId)}` +
        `&mailbox=${encodeURIComponent(mailbox)}`
    );
    if (seq !== openMessageSeq) return; // すでに別のメールが選ばれている
    rememberFlag(msgMeta, { seen: true }); // 開いた=既読(再描画で戻らないように)
    refreshRowFlags(msgMeta);

    const senderEmail = extractEmail(msg.from).toLowerCase();
    const senderKnown = state.contacts.some((c) => c.email.toLowerCase() === senderEmail);
    view.innerHTML = `
      <div class="mail-header">
        <h2>${escapeHtml(msg.subject)}</h2>
        <div class="from-line">
          ${senderAvatarHtml(msg.from)}
          <div class="meta">
            <div class="from-name">${addrListHtml(msg.from)}${
              senderKnown
                ? ''
                : ' <button id="add-contact-btn" title="この差出人をアドレス帳に追加">➕ アドレス帳へ</button>'
            }</div>
            <div>宛先: ${addrListHtml(msg.to)}${
              msg.cc ? ` / CC: ${addrListHtml(msg.cc)}` : ''
            } — ${msg.date ? new Date(msg.date).toLocaleString('ja-JP') : ''}${
              collectUnknownRecipients(msg).length
                ? ' <button class="add-all-btn" title="このメールの差出人・宛先・CCの未登録の相手をまとめて登録">➕ 全員をアドレス帳へ</button>'
                : ''
            }</div>
          </div>
          <div class="mail-actions">
            <button id="popout-btn" title="別ウィンドウで開く">⧉</button>${
              isDraftsBox(accId, mailbox)
                ? '<button id="edit-draft-btn" class="primary" title="この下書きを開いて編集・添付・送信">✏️ 編集して送信</button>'
                : ''
            }
            <button id="reply-btn">↩️ 返信</button>
            <button id="reply-all-btn">👥 全員に返信</button>
            <button id="forward-btn">↪️ 転送</button>
            <button id="mark-star-btn" class="${msgMeta.flagged ? 'mark-on' : ''}">⭐ 重要</button>
            <button id="mark-reply-btn" class="${msgMeta.needsReply ? 'mark-on' : ''}">↩ 要返信</button>
            <button id="unread-btn">📩 未読にする</button>
            <button id="move-btn">📁 移動</button>${
              isJunkBox(accId, mailbox)
                ? '<button id="junk-btn" class="primary" title="受信トレイへ戻し、この差出人を今後は迷惑メールにしない">✅ 迷惑メールではない</button>'
                : canJunk(accId, mailbox)
                  ? '<button id="junk-btn" title="迷惑メールフォルダへ移す(この差出人の今後の扱いも選べます)">🚫 迷惑メール</button>'
                  : ''
            }
            <button id="headers-btn" title="配送経路などの生ヘッダーを表示">📋 ヘッダー</button>
            <button id="delete-btn">🗑️ 削除</button>
          </div>
        </div>
      </div>
      <div class="mail-risk"></div>
      <div class="mail-body"></div>
      <div class="mail-attachments"></div>`;

    renderRiskBanner(view.querySelector('.mail-risk'), msg, () => renderMailBody(view.querySelector('.mail-body'), msg));
    renderMailBody(view.querySelector('.mail-body'), msg);
    renderAttachments(view.querySelector('.mail-attachments'), msg, accId, mailbox);

    // 未登録の差出人をワンクリックでアドレス帳へ
    const addBtn = $('#add-contact-btn');
    if (addBtn) {
      addBtn.onclick = () => {
        openContactDialog({
          name: displayName(msg.from),
          email: extractEmail(msg.from),
        });
      };
    }
    // 宛先・CCに並んでいる未登録の相手をまとめて登録
    const addAllBtn = view.querySelector('.add-all-btn');
    if (addAllBtn) addAllBtn.onclick = () => openBulkAddContacts(msg);

    $('#popout-btn').onclick = () => openMessageWindow(msgMeta);
    const editDraftBtn = $('#edit-draft-btn');
    if (editDraftBtn) editDraftBtn.onclick = () => openServerDraft(msg, accId, mailbox);
    $('#reply-btn').onclick = () => {
      openCompose(
        {
          to: extractEmail(msg.from),
          subject: /^re:/i.test(msg.subject) ? msg.subject : `Re: ${msg.subject}`,
        },
        {
          from: msg.from,
          subject: msg.subject,
          date: msg.date ? new Date(msg.date).toLocaleString('ja-JP') : '',
          text: msgPlainText(msg),
        },
        replyLink({ ...msg, uid: msgMeta.uid }, accId, mailbox)
      );
    };
    $('#reply-all-btn').onclick = () => {
      const ownEmail = (state.accounts.find((a) => a.id === accId)?.email || '').toLowerCase();
      const ccList = splitAddresses(`${msg.to || ''}, ${msg.cc || ''}`).filter(
        (addr) => addr.toLowerCase() !== ownEmail && addr.toLowerCase() !== extractEmail(msg.from).toLowerCase()
      );
      openCompose(
        {
          to: extractEmail(msg.from),
          cc: [...new Set(ccList)].join(', '),
          subject: /^re:/i.test(msg.subject) ? msg.subject : `Re: ${msg.subject}`,
        },
        {
          from: msg.from,
          subject: msg.subject,
          date: msg.date ? new Date(msg.date).toLocaleString('ja-JP') : '',
          text: msgPlainText(msg),
        },
        replyLink({ ...msg, uid: msgMeta.uid }, accId, mailbox)
      );
    };
    $('#forward-btn').onclick = () => {
      const header =
        `差出人: ${msg.from}\n` +
        `日時: ${msg.date ? new Date(msg.date).toLocaleString('ja-JP') : ''}\n` +
        `件名: ${msg.subject}\n\n`;
      openCompose(
        {
          to: '',
          subject: /^fwd?:/i.test(msg.subject) ? msg.subject : `Fwd: ${msg.subject}`,
        },
        {
          from: msg.from,
          subject: msg.subject,
          date: msg.date ? new Date(msg.date).toLocaleString('ja-JP') : '',
          text: header + msgPlainText(msg),
          label: '転送元メッセージ',
        },
        { forwardFrom: { account: accId, mailbox, uid: msg.uid } }
      );
    };
    const moveBtn = $('#move-btn');
    const accType = state.accounts.find((a) => a.id === accId)?.type || 'imap';
    if (accType === 'pop3') moveBtn.hidden = true; // POP3はサーバー側フォルダがない
    moveBtn.onclick = () => openMoveDialog(accId, mailbox, msg.uid);
    const junkBtn = $('#junk-btn');
    if (junkBtn) {
      const item = { accId, mailbox, uid: msg.uid, from: msg.from };
      junkBtn.onclick = () => (isJunkBox(accId, mailbox) ? markNotJunk([item]) : openJunkDialog([item]));
    }
    $('#headers-btn').onclick = () => openHeadersDialog(accId, mailbox, msg.uid);
    $('#mark-star-btn').onclick = async () => {
      await toggleMark(msgMeta, 'flagged');
      $('#mark-star-btn').classList.toggle('mark-on', msgMeta.flagged);
    };
    $('#mark-reply-btn').onclick = async () => {
      await toggleMark(msgMeta, 'needsReply');
      $('#mark-reply-btn').classList.toggle('mark-on', msgMeta.needsReply);
    };
    $('#unread-btn').onclick = async () => {
      await api(
        `/api/messages/${msg.uid}/flags?account=${encodeURIComponent(accId)}` +
          `&mailbox=${encodeURIComponent(mailbox)}`,
        { method: 'POST', body: JSON.stringify({ seen: false }) }
      );
      rememberFlag(msgMeta, { seen: false });
      refreshRowFlags(msgMeta);
      toast('未読にしました(他のPCにも同期されます)');
    };
    $('#delete-btn').onclick = () =>
      requestDelete([{ accId, mailbox, uids: [msg.uid] }], 1);
  } catch (err) {
    view.innerHTML = `<div class="placeholder">⚠️ ${escapeHtml(err.message)}</div>`;
  }
}

// ---- 宛先をまとめてアドレス帳へ ----

// メールの From/To/CC から、未登録かつ自分以外のアドレスを集める
function collectUnknownRecipients(msg) {
  const own = new Set(
    state.accounts.map((a) => (a.email || a.user || '').toLowerCase()).filter(Boolean)
  );
  const known = new Set(state.contacts.map((c) => c.email.toLowerCase()));
  const seen = new Set();
  const out = [];
  for (const field of [msg.from, msg.to, msg.cc]) {
    for (const part of String(field || '').split(',')) {
      const email = extractEmail(part).trim();
      if (!email.includes('@')) continue;
      const lower = email.toLowerCase();
      if (own.has(lower) || known.has(lower) || seen.has(lower)) continue;
      seen.add(lower);
      const name = displayName(part);
      out.push({ name: name && name !== email ? name : '', email });
    }
  }
  return out;
}

function openBulkAddContacts(msg) {
  const cands = collectUnknownRecipients(msg);
  const list = $('#bulk-contacts-list');
  list.innerHTML = '';
  if (!cands.length) {
    list.innerHTML = '<p class="dim">このメールの相手はすべて登録済みです。</p>';
  }
  for (const c of cands) {
    const row = document.createElement('div');
    row.className = 'group-member-row bulk-contact-row';
    row.dataset.email = c.email;
    row.innerHTML = `
      <input type="checkbox" checked>
      <input type="text" class="bc-name" value="${escapeHtml(c.name)}"
             placeholder="名前(空欄ならアドレスのまま)">
      <span class="dim">${escapeHtml(c.email)}</span>`;
    list.appendChild(row);
  }
  $('#bulk-contacts-error').textContent = '';
  $('#bulk-contacts-dialog').showModal();
}

$('#bulk-contacts-save').onclick = async () => {
  const rows = [...$$('#bulk-contacts-list .bulk-contact-row')].filter(
    (r) => r.querySelector('input[type="checkbox"]').checked
  );
  if (!rows.length) return toast('登録する相手にチェックを入れてください');
  let added = 0;
  for (const row of rows) {
    try {
      await api('/api/contacts', {
        method: 'POST',
        body: JSON.stringify({
          name: row.querySelector('.bc-name').value.trim(),
          email: row.dataset.email,
        }),
      });
      added++;
    } catch {}
  }
  await reloadContacts();
  $('#bulk-contacts-dialog').close();
  toast(`${added} 件をアドレス帳に登録しました`);
};

// ---- 生ヘッダーの表示 ----

// RFC 2047 のエンコード語 (=?charset?B/Q?...?=) を読める文字列に戻す
function decodeMimeWords(text) {
  return String(text)
    .replace(/(\?=)[ \t\r\n]+(=\?)/g, '$1$2') // 連続するエンコード語の間の空白は除去
    .replace(/=\?([^?]+)\?([bqBQ])\?([^?]*)\?=/g, (m, charset, enc, data) => {
      try {
        let bytes;
        if (enc.toUpperCase() === 'B') {
          bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
        } else {
          const s = data.replace(/_/g, ' ');
          const out = [];
          for (let i = 0; i < s.length; i++) {
            if (s[i] === '=' && /^[0-9a-f]{2}/i.test(s.slice(i + 1, i + 3))) {
              out.push(parseInt(s.slice(i + 1, i + 3), 16));
              i += 2;
            } else {
              out.push(s.charCodeAt(i));
            }
          }
          bytes = Uint8Array.from(out);
        }
        return new TextDecoder(charset.split('*')[0]).decode(bytes);
      } catch {
        return m; // 未知の文字コードなどはそのまま表示
      }
    });
}

let headersRaw = ''; // 表示中メールの生ヘッダー

function renderHeadersText() {
  $('#headers-text').textContent = $('#headers-decode').checked
    ? decodeMimeWords(headersRaw)
    : headersRaw;
}

async function openHeadersDialog(accId, mailbox, uid) {
  const dlg = $('#headers-dialog');
  headersRaw = '';
  $('#headers-text').textContent = '読み込み中…';
  const q = `?account=${encodeURIComponent(accId)}&mailbox=${encodeURIComponent(mailbox)}`;
  $('#headers-eml').href = `/api/messages/${uid}/source${q}`;
  dlg.showModal();
  try {
    const r = await api(`/api/messages/${uid}/headers${q}`);
    headersRaw = r.headers;
    renderHeadersText();
  } catch (err) {
    $('#headers-text').textContent = `⚠️ ${err.message}`;
  }
}

$('#headers-decode').onchange = () => renderHeadersText();
$('#headers-copy').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('#headers-text').textContent);
    toast('ヘッダーをコピーしました');
  } catch {
    toast('⚠️ コピーできませんでした');
  }
};

// ---- メールの移動 ----

async function openMoveDialog(accId, mailbox, uid) {
  const select = $('#move-target');
  select.innerHTML = '<option>読み込み中…</option>';
  const dlg = $('#move-dialog');
  dlg.showModal();
  try {
    const boxes = await api(`/api/mailboxes?account=${encodeURIComponent(accId)}`);
    select.innerHTML = '';
    for (const box of boxes) {
      if (box.path === mailbox) continue;
      const opt = document.createElement('option');
      opt.value = box.path;
      const name =
        box.path === 'INBOX' ? FOLDER_NAMES.INBOX : FOLDER_NAMES[box.specialUse] || box.name;
      opt.textContent = name;
      if (box.specialUse === '\\Archive') opt.selected = true;
      select.appendChild(opt);
    }
  } catch (err) {
    select.innerHTML = `<option>⚠️ ${escapeHtml(err.message)}</option>`;
    return;
  }
  $('#move-confirm').onclick = async () => {
    const target = select.value;
    if (!target) return;
    // 迷惑メールフォルダから受信トレイへ戻すときは「迷惑メールではない」と同じ扱いにする
    // (差出人が登録されたままだと、戻してもすぐまた移されるため)
    if (target === 'INBOX' && isJunkBox(accId, mailbox)) {
      const from = (state.loadedMessages || []).find((m) => msgAccountId(m) === accId && String(m.uid) === String(uid))?.from || '';
      dlg.close();
      await markNotJunk([{ accId, mailbox, uid, from }]);
      return;
    }
    try {
      await api(
        `/api/messages/${uid}/move?account=${encodeURIComponent(accId)}` +
          `&mailbox=${encodeURIComponent(mailbox)}`,
        { method: 'POST', body: JSON.stringify({ target }) }
      );
      dlg.close();
      clearPreview();
      toast('移動しました');
      invalidateListCache();
      loadMessages();
    } catch (err) {
      toast(`⚠️ ${err.message}`);
    }
  };
}

// ---- 未読件数・送信予約の更新 ----

async function refreshBadges() {
  // 下書き・予約の数はこの PC の中だけで分かるので、先に出す
  // (未読の数はメールサーバーに数えてもらうため時間がかかることがあり、それを待たせない)
  const local = Promise.all([api('/api/outbox'), api('/api/drafts')])
    .then(([outbox, drafts]) => {
      state.outbox = outbox;
      renderOutboxBanner();
      state.drafts = drafts;
      renderFolderPane();
    })
    .catch(() => {});
  try {
    const { counts, pending } = await api('/api/unread-counts?detail=1');
    // (数え終わっていないアカウントは、前に数えた数のまま。少ししてから聞き直す)
    for (const id of pending || []) if (counts[id] == null && state.unreadCounts[id] != null) counts[id] = state.unreadCounts[id];
    notifyNewMail(state.unreadCounts, counts);
    state.unreadCounts = counts;
    renderFolderPane();
    clearTimeout(refreshBadges._retry);
    if ((pending || []).length && (refreshBadges._retries = (refreshBadges._retries || 0) + 1) <= 6) {
      refreshBadges._retry = setTimeout(() => refreshBadges(), 4000);
    } else refreshBadges._retries = 0;
  } catch {}
  await local;
  refreshHealth().catch(() => {});
}

// ---- 接続できないアカウントの自動診断(画面上部の案内) ----
// 本体が接続・認証に失敗したアカウントを覚えて裏で診断している。その結果を出す
const healthDismissed = new Set(); // 「閉じる」した案内(同じ原因のうちは出さない)
const healthOpen = new Set(); // 対処を展開中のアカウント

let healthRetryTimer = null;
async function refreshHealth() {
  if (state.standalone) return;
  const h = await api('/api/health');
  const wasFailing = (state.health || []).some((a) => a.failing);
  const wasNetworkDown = Boolean(state.networkDown);
  state.health = h.accounts || [];
  state.networkDown = Boolean(h.networkDown);
  renderHealthBanner();
  const nowFailing = state.health.some((a) => a.failing);
  // 接続できないアカウントがある間は 30 秒ごとに確かめ、回復したら一覧を読み直す
  // (PC起動直後にネットワークがまだつながっていない、などは放っておけば直る)
  clearTimeout(healthRetryTimer);
  if (nowFailing) healthRetryTimer = setTimeout(() => refreshHealth().catch(() => {}), 30 * 1000);
  if (wasNetworkDown && wasFailing && !nowFailing) {
    toast('接続が回復しました。最新のメールを確認します');
    if (state.view === 'mail' && (state.accountId || state.unified) && !document.querySelector('dialog[open]')) loadMessages();
  }
  state.update = h.update || null;
  renderUpdateBanner();
  renderVersionLabel();
  state.join = h.join || null;
  renderJoinBanner();
  // 本体が新しい版に入れ替わっていたら(深夜の更新・アイコンの押し直し・他の窓からの「今すぐ更新」)、
  // 古い画面のまま使い続けないよう読み込み直す。書きかけ(ダイアログ)があるときは待つ
  if (h.version && state.loadedVersion && h.version !== state.loadedVersion && !document.querySelector('dialog[open]')) {
    toast(`v${h.version} に更新されました。画面を読み込み直します`);
    setTimeout(() => location.reload(), 1500);
  }
}

// ---- パスワードの受け渡し ----
// 新しい PC(Google でログインしただけ等)は、他の PC のパスワードを開ける鍵を持たない。
// そのPCの画面には確認コードを出して待ち、すでに使えている PC の画面に「許可」を出す
const joinDismissed = new Set();
let joinPollTimer = null;
// 受け渡しが「いまどこで止まっているか」を、次に何をすればよいかが分かる言葉にする
function joinWaitingReason(w) {
  const d = w.diag;
  const generic = '起動しているほかの PC から自動で届きます(数分)。ほかの PC がすべて止まっているときは、どれか 1 台を起動してください。';
  if (!d) return generic;
  if (d.oldPeer) {
    const others = (d.givers || []).filter((h) => h !== d.oldPeer.host);
    return (
      `⚠️ 「${d.oldPeer.host}」のアプリが古い版(v${d.oldPeer.version})です。この版は自動の受け渡しに対応しておらず、こちらの依頼も消してしまうため、届かないか、届くのが遅れます。` +
      'その PC でアプリを更新してください(右下の版の番号を押す。「更新できませんでした」と出る PC は、最新のインストーラーを 1 回だけ入れ直す)。' +
      (others.length ? `ほかに ${others.map((h) => `「${h}」`).join('・')} が持っているので、そちらからは自動で届く見込みです。` : '')
    );
  }
  if (!d.givers.length) {
    return 'このパスワードを持っている PC が、まだ見つかりません。持っている PC でアプリを起動しておくと、数分で見つかります(その PC のアプリが古いと見つかりません)。';
  }
  const hosts = d.givers.map((h) => `「${h}」`).join('・');
  if (!d.canProve) {
    return `この PC には接続できているアカウント(Gmail など)が無いため、自動では受け取れません。どれか 1 つのアカウントを接続できる状態にするか、「パスワードを入力する」で入れてください。`;
  }
  if (d.proofSent) {
    const mins = Math.max(0, Math.round((Date.now() - (d.proofsAt || Date.now())) / 60000));
    return `${hosts} に受け渡しを頼みました(${mins} 分前)。その PC でアプリが動いていれば、数分で自動的に届きます。${mins >= 10 ? 'まだ届かないのは、その PC でアプリが動いていないか、スリープ中のためと思われます。動き出せば人の操作なしで届きます。' : ''}`;
  }
  return `${hosts} が持っています。受け渡しを頼む準備をしています(1〜2 分)。`;
}

const fmtJoinCode = (c) => String(c || '').replace(/^(\d{3})(\d{3})$/, '$1 $2');
const joinNames = (keys) =>
  (keys || [])
    .map((k) => {
      if (k === '__update__') return 'アプリの更新用トークン';
      const a = state.accounts.find((x) => (x.email || '').toLowerCase() === k);
      return a ? a.name || a.email : k;
    })
    .join('、');

function renderJoinBanner() {
  const el = $('#join-banner');
  if (!el) return;
  const j = state.join || {};
  const parts = [];
  if (j.waiting) {
    parts.push(`<div class="join-item" data-kind="waiting">
      <span>🔑</span><strong>このPCにまだ届いていないパスワードがあります</strong>
      <span class="join-muted">(${escapeHtml(joinNames(j.waiting.missing))})</span>
      <span class="join-why">${escapeHtml(joinWaitingReason(j.waiting))}</span>
      ${
        // 確認コードは、ほかの PC に「許可」が出たときに見比べるためのもの。ふだんは自動で届くので出さない
        Date.now() - (j.waiting.at || 0) > 30 * 60 * 1000
          ? `<span class="join-muted">確認コード</span><span class="join-code">${escapeHtml(fmtJoinCode(j.waiting.code))}</span>`
          : ''
      }
      <button type="button" class="join-check">今すぐ確認</button>
      <button type="button" class="join-settings" title="パスワードを手で入力する場合">パスワードを入力する</button>
    </div>`);
  }
  for (const r of j.requests || []) {
    if (joinDismissed.has(r.id)) continue;
    parts.push(`<div class="join-item" data-id="${escapeHtml(r.id)}">
      <span>🔑</span><strong>「${escapeHtml(r.host || '別のPC')}」がパスワードの受け取りを求めています</strong>
      <span class="join-muted">(${escapeHtml(joinNames(r.canGive || r.missing))})</span>
      <span>${escapeHtml(r.host || 'そのPC')} の画面の確認コードが</span>
      <span class="join-code">${escapeHtml(fmtJoinCode(r.code))}</span>
      <span>と同じなら許可してください。</span>
      <button type="button" class="join-approve">許可</button>
      <button type="button" class="join-deny" title="心当たりがない・コードが違う">拒否</button>
    </div>`);
  }
  el.hidden = parts.length === 0;
  el.innerHTML = parts.join('');
  el.querySelector('.join-check')?.addEventListener('click', async (e) => {
    e.currentTarget.disabled = true;
    await api('/api/sync/now', { method: 'POST' }).catch(() => {});
    await reloadConfig().catch(() => {});
    await refreshHealth().catch(() => {});
  });
  el.querySelector('.join-settings')?.addEventListener('click', () => {
    const first = state.accounts.find((a) => (j.waiting?.missing || []).includes((a.email || '').toLowerCase()));
    openSettings(first?.id || null);
  });
  for (const row of el.querySelectorAll('.join-item[data-id]')) {
    const id = row.dataset.id;
    row.querySelector('.join-approve').onclick = async (e) => {
      e.currentTarget.disabled = true;
      try {
        const r = await api(`/api/join/${encodeURIComponent(id)}/approve`, { method: 'POST' });
        toast(`「${r.host}」にパスワードを渡しました。数分以内に向こうの PC で使えるようになります`, { ms: 6000 });
      } catch (err) {
        toast(`⚠️ ${err.message}`, { ms: 6000 });
      }
      joinDismissed.add(id);
      refreshHealth().catch(() => {});
    };
    row.querySelector('.join-deny').onclick = async () => {
      await api(`/api/join/${encodeURIComponent(id)}/deny`, { method: 'POST' }).catch(() => {});
      joinDismissed.add(id);
      toast('受け渡しを拒否しました');
      refreshHealth().catch(() => {});
    };
  }
  // 待っている間は 1 分ごとに同期して、許可されたらすぐ受け取る
  clearInterval(joinPollTimer);
  if (j.waiting) {
    joinPollTimer = setInterval(async () => {
      const r = await api('/api/sync/now', { method: 'POST' }).catch(() => null);
      if (r) {
        await reloadConfig().catch(() => {});
        await refreshHealth().catch(() => {});
        if (!state.join?.waiting) {
          toast('パスワードを受け取りました。すべてのアカウントが使えます');
          renderFolderPane();
        }
      }
    }, 60 * 1000);
  }
}

const updateDismissed = new Set(); // 「あとで」にした版(同じ版のうちは出さない)

// 右下の版数の表示。いまの版が最新かどうかを、版数と並べて出す
//  - 新しい版がある: 「v1.14.93 (クリックで更新)」を赤地に白い字で(押すと、その場で更新する)
//  - 最新版と確かめられている: 「v1.14.95 (最新版)」
//  - まだ確かめていない・確かめられなかった: 版数だけ(最新かどうか分からないのに「最新版」とは出さない)
function renderVersionLabel() {
  const el = $('#app-version');
  if (!el || !state.versionText) return;
  if (el.disabled) return; // 更新の途中(「更新しています…」を出している)は書き換えない
  const u = state.update;
  const newer = u?.available === true;
  const latest = !newer && u?.available === false && Boolean(u.checkedAt) && !u.error;
  el.textContent = `${state.versionText}${newer ? ' (クリックで更新)' : latest ? ' (最新版)' : ''}`;
  el.classList.toggle('update-available', newer);
  el.title = newer
    ? `新しい版${u.availableVersion ? ` v${u.availableVersion}` : ''}があります。クリックすると、いま取り込んで立ち上げ直します(数十秒。設定やメールはそのまま残ります)`
    : latest
      ? '動作中のアプリのバージョン(最新版です)。クリックすると、いま新しい版があるか確かめ直します'
      : '動作中のアプリのバージョン。クリックすると、いま新しい版があるか確かめ、あれば取り込んで立ち上げ直します';
}

// 新しい版があるときの画面上部の案内(設定を開かなくても気づけるように)
function renderUpdateBanner() {
  const el = $('#update-banner');
  if (!el) return;
  const u = state.update;
  const ver = u?.availableVersion || '';
  if (!u || u.available !== true || updateDismissed.has(ver || '*') || updatingNow) {
    el.hidden = true;
    el.innerHTML = '';
    return;
  }
  el.hidden = false;
  el.innerHTML =
    `<span>🆕</span><strong>新しい版${ver ? ` v${escapeHtml(ver)}` : ''}があります</strong>` +
    `<span>(いまは v${escapeHtml(state.loadedVersion || '?')}。画面を閉じて 15 分たつか深夜 3〜5 時になれば自動で更新します)</span>` +
    '<button type="button" class="primary" id="update-banner-now" title="いま更新して本体を立ち上げ直します(数十秒)">⬇ 今すぐ更新して立ち上げ直す</button>' +
    '<button type="button" id="update-banner-later">あとで</button>';
  el.querySelector('#update-banner-now').onclick = (e) => updateNow(e.currentTarget);
  el.querySelector('#update-banner-later').onclick = () => {
    updateDismissed.add(ver || '*');
    renderUpdateBanner();
  };
}

function renderHealthBanner() {
  const el = $('#health-banner');
  if (!el) return;
  const failing = (state.health || []).filter((a) => a.failing);
  const items = failing.filter((a) => !healthDismissed.has(`${a.id}:${a.diagnosis?.verdict?.title || a.lastError}`));
  if (!items.length) {
    el.hidden = true;
    el.innerHTML = '';
    return;
  }
  el.hidden = false;
  // 全アカウントが同時に「通信の問題」で失敗 → アカウントではなくこのPCの接続の問題。1本にまとめて出す
  if (state.networkDown) {
    if (healthDismissed.has('network')) {
      el.hidden = true;
      el.innerHTML = '';
      return;
    }
    el.innerHTML = `<div class="health-item" data-id="network">
      <span>📡</span><strong>インターネットに接続できていないようです</strong>
      <span>(すべてのアカウントで接続に失敗。Wi-Fi/有線の接続を確認してください。つながれば 1 分以内に自動で回復します)</span>
      <button type="button" class="health-close-btn" title="この案内を閉じる">閉じる</button>
    </div>`;
    el.querySelector('.health-close-btn').addEventListener('click', () => {
      healthDismissed.add('network');
      renderHealthBanner();
    });
    return;
  }
  el.innerHTML = items
    .map((a) => {
      const v = a.diagnosis?.verdict;
      const title = v ? v.title : a.diagnosing ? '原因を診断しています…' : a.lastError || '接続できません';
      const open = healthOpen.has(a.id);
      return `<div class="health-item" data-id="${escapeHtml(a.id)}">
        <span>⚠️</span><strong>${escapeHtml(a.name)}</strong> に接続できません: <span>${escapeHtml(title)}</span>
        ${v?.steps?.length ? `<button type="button" class="health-steps-btn">${open ? '対処を隠す' : '対処を見る'}</button>` : ''}
        <button type="button" class="health-settings-btn">⚙️ 設定を開く</button>
        <button type="button" class="health-close-btn" title="この案内を閉じる(原因が変われば再表示)">閉じる</button>
        ${open && v?.steps?.length ? `<ol class="health-steps">${v.steps.map((st) => `<li>${escapeHtml(st)}</li>`).join('')}</ol>` : ''}
      </div>`;
    })
    .join('');
  for (const row of el.querySelectorAll('.health-item')) {
    const id = row.dataset.id;
    const acc = items.find((a) => a.id === id);
    row.querySelector('.health-steps-btn')?.addEventListener('click', () => {
      if (healthOpen.has(id)) healthOpen.delete(id);
      else healthOpen.add(id);
      renderHealthBanner();
    });
    row.querySelector('.health-settings-btn').addEventListener('click', () => {
      openSettings(id);
      if (acc?.diagnosis) {
        $('#diag-result').hidden = false;
        renderDiagnosis(acc.diagnosis);
      }
    });
    row.querySelector('.health-close-btn').addEventListener('click', () => {
      healthDismissed.add(`${id}:${acc?.diagnosis?.verdict?.title || acc?.lastError}`);
      renderHealthBanner();
    });
  }
}

// ---- 新着デスクトップ通知 ----

let notifyReady = false; // 初回取得が済むまでは通知しない(起動時の既存未読で鳴らさない)

function notifyNewMail(prevCounts, newCounts) {
  if (!notifyReady) {
    notifyReady = true;
    return;
  }
  if (!state.ui.notify || typeof Notification === 'undefined') return;
  if (Notification.permission !== 'granted') return;
  for (const acc of state.accounts) {
    const prev = prevCounts[acc.id] || 0;
    const now = newCounts[acc.id] || 0;
    if (now > prev) {
      new Notification('新着メール', {
        body: `${acc.name || acc.email}: 未読 ${now} 件`,
        icon: '/icon-192.png',
        tag: `mailapp-${acc.id}`,
      });
    }
  }
}

// 予約送信は取りやめた。以前に予約されていて送られていないメールがあれば、画面の上に出して気づけるようにする
function renderOutboxBanner() {
  const el = $('#outbox-banner');
  if (!el) return;
  el.hidden = !state.outbox.length;
  if (!state.outbox.length) {
    el.innerHTML = '';
    return;
  }
  el.innerHTML = `<span>⏰</span><strong>予約していたメールが ${state.outbox.length} 通、まだ送られていません</strong>
    <span>予約送信の機能は取りやめました。自動では送りません。</span>
    <button type="button">内容を見て、送るか取り消すか選ぶ</button>`;
  el.querySelector('button').onclick = () => openOutboxDialog();
}

function openOutboxDialog() {
  const tbody = $('#outbox-items');
  tbody.innerHTML = '';
  if (!state.outbox.length) {
    tbody.innerHTML = '<tr><td colspan="5" class="dim">送られていない予約メールはありません</td></tr>';
  }
  for (const it of state.outbox) {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${escapeHtml(it.to)}<div class="dim">${escapeHtml(it.accountEmail || '')} から</div></td>
      <td>${escapeHtml(it.subject || '(件名なし)')}${
        it.attachmentCount ? ` 📎${it.attachmentCount}` : ''
      }</td>
      <td>${new Date(it.sendAt).toLocaleString('ja-JP')}</td>
      <td class="dim">${it.lastError ? `⚠️ ${escapeHtml(it.lastError)}` : '送られていません'}</td>
      <td class="outbox-actions"><button type="button" class="outbox-send">今すぐ送る</button> <button type="button" class="outbox-cancel">取り消す</button></td>`;
    const refresh = async () => {
      await refreshBadges();
      openOutboxDialog();
    };
    tr.querySelector('.outbox-send').onclick = async (e) => {
      if (!confirm(`${it.to} あてのメール「${it.subject || '(件名なし)'}」を、いま送ります。よろしいですか?`)) return;
      e.currentTarget.disabled = true;
      try {
        const r = await api(`/api/outbox/${it.id}/send-now`, { method: 'POST' });
        if (r.failed?.length) {
          toast(`⚠️ ${r.total} 人中 ${r.sent} 人には送りました。次の宛先には送れていません: ${r.failed.map((f) => f.address).slice(0, 10).join('、')}`, { ms: 15000 });
        } else {
          toast('送信しました');
        }
        notifyOtherWindows('sent');
      } catch (err) {
        toast(`⚠️ 送れませんでした: ${err.message}`, { ms: 8000 });
      }
      await refresh();
    };
    tr.querySelector('.outbox-cancel').onclick = async () => {
      if (!confirm(`${it.to} あてのメール「${it.subject || '(件名なし)'}」の予約を取り消します(メールは送られず、内容も消えます)。よろしいですか?`)) return;
      await api(`/api/outbox/${it.id}`, { method: 'DELETE' });
      toast('予約を取り消しました');
      await refresh();
    };
    tbody.appendChild(tr);
  }
  const dlg = $('#outbox-dialog');
  if (!dlg.open) dlg.showModal();
}

// ---- 作成 ----

let composeSignature = ''; // 現在本文に挿入されている署名
// ---- 窓どうしの通知 ----
// 作成ウィンドウ(別窓)で送信・下書き保存・削除をしたら、メインの窓に知らせて
// 下書きの数や一覧をすぐ更新する(以前は「受信」を押すか 3 分後まで古いままだった)
const windowEvents = (() => {
  try {
    return new BroadcastChannel('mailapp-events');
  } catch {
    return null;
  }
})();
function notifyOtherWindows(type) {
  const msg = { type, at: Date.now() };
  try {
    windowEvents?.postMessage(msg);
  } catch {}
  try {
    localStorage.setItem('mailapp-event', JSON.stringify(msg)); // BroadcastChannel が無い環境向け
  } catch {}
}
let draftsDialogAcc = null; // 下書き一覧を開いているアカウント(更新時に同じ絞り込みで描き直す)
// サーバー上の下書きが書き換わった(番号が変わる)あと: 下書きフォルダを見ていれば、一覧を読み直す。
// 表示中の下書きが一覧から無くなっていたら(= 書き換わって、古い版になった)、その表示を片付ける
// (古いほうを開き直して、古い本文で送ってしまわないように。いま表示している下書きがそのままあるなら、触らない)
let draftsBoxReloadSeq = 0;
async function reloadDraftsBoxIfShown() {
  const shown = () => !state.standalone && state.view === 'mail' && !state.unified && !state.special && isDraftsBox(state.accountId, state.mailbox);
  if (!shown() || document.querySelector('dialog[open]')) return;
  const seq = ++draftsBoxReloadSeq;
  const acc = state.accountId;
  const box = state.mailbox;
  invalidateListCache();
  await loadMessages();
  if (seq !== draftsBoxReloadSeq || !shown() || state.accountId !== acc || state.mailbox !== box) return;
  const uid = state.selectedUid;
  if (uid == null || !document.querySelector('#edit-draft-btn')) return;
  if (state.loadedCount < state.total) return; // (一覧をまだ全部読んでいないときは、無くなったと決めつけない)
  if ((state.loadedMessages || []).some((m) => String(m.uid) === String(uid))) return;
  $('#preview-pane').innerHTML = '<div class="placeholder">この下書きは書き換えられました。一覧から選び直してください</div>';
  state.selectedUid = null;
  state.selectedKey = null;
}
async function onOtherWindowEvent(msg) {
  if (!msg?.type) return;
  if (msg.type === 'ai') {
    // 返信パターンの変更: どの窓でも読み直し、作成画面ならボタンを描き直す
    await reloadAiConfig();
    if ($('#compose-dialog')?.open) renderAiPanel();
    return;
  }
  if (state.standalone) return;
  await refreshBadges();
  if ($('#drafts-dialog')?.open) openDraftsDialog(draftsDialogAcc);
  if (msg.type === 'server-draft') reloadDraftsBoxIfShown();
  if (msg.type === 'sent' && state.view === 'mail' && !document.querySelector('dialog[open]')) {
    const box = (typeof viewMailbox === 'function' && viewMailbox()) || '';
    if (state.special === 'sent' || /sent|送信済/i.test(box)) loadMessages();
  }
}
windowEvents?.addEventListener('message', (e) => onOtherWindowEvent(e.data).catch(() => {}));
window.addEventListener('storage', (e) => {
  if (e.key !== 'mailapp-event' || !e.newValue) return;
  try {
    onOtherWindowEvent(JSON.parse(e.newValue)).catch(() => {});
  } catch {}
});

let composeSent = false; // このダイアログで送信(または予約)が完了したか
let composeSendId = ''; // この作成画面の送信識別子(同じ画面からの送り直しを本体側で 1 通にまとめる)
let composeInitial = ''; // 開いた時点の内容(閉じるときの下書き保存の判定用)

function signatureOf(accountId) {
  return state.accounts.find((a) => a.id === accountId)?.signature || '';
}

// 本文の中の署名を入れ替える。
// - 直前に入れた署名が見つかればそれを置き換える
// - 見つからなければ、どれかのアカウントの署名が入っていないか探して置き換える
//   (下書きを開き直したとき・改行コードの違いなどで取りこぼさないように)
// - どこにも無ければ、返信の引用(「----- 元のメッセージ -----」)の前、なければ末尾に入れる
function swapSignatureInBody(body, oldSig, newSig) {
  const nl = (t) => String(t || '').replace(/\r\n?/g, '\n');
  let text = nl(body);
  const candidates = [oldSig, ...state.accounts.map((a) => a.signature)]
    .map((x) => nl(x).trim())
    .filter(Boolean)
    .sort((a, b) => b.length - a.length); // 長いものから(短い署名が長い署名の一部のとき誤置換しない)
  const target = nl(newSig).trim();
  for (const sig of candidates) {
    if (sig === target && text.includes(sig)) return text; // すでに新しい署名が入っている
    const at = text.indexOf(sig);
    if (at === -1) continue;
    const before = text.slice(0, at);
    const after = text.slice(at + sig.length);
    return target ? before + target + after : (before.replace(/\n+$/, '\n') + after.replace(/^\n+/, '\n'));
  }
  if (!target) return text;
  const quoteAt = text.search(/^----- .+ -----$/m);
  if (quoteAt !== -1) {
    return `${text.slice(0, quoteAt).replace(/\n*$/, '\n\n')}${target}\n\n${text.slice(quoteAt)}`;
  }
  return `${text.replace(/\n*$/, '')}\n\n${target}`;
}

// 作成画面の現在の内容(下書き保存・変更判定に使う)
function composeSnapshot() {
  return {
    account: $('#compose-from').value,
    to: toSuggest.getValue(),
    cc: ccSuggest.getValue(),
    bcc: bccSuggest.getValue(),
    subject: $('#compose-subject').value.trim(),
    text: $('#compose-text').value,
    bccSelf: $('#compose-bcc-self').checked,
  };
}

// テスト・デバッグ用: チップ+入力途中を合わせた宛先文字列を返す
window.composeFieldValue = (sel) =>
  ({
    '#compose-to': toSuggest,
    '#compose-cc': ccSuggest,
    '#compose-bcc': bccSuggest,
  })[sel]?.getValue() || '';

function composeChanged() {
  const snap = composeSnapshot();
  return JSON.stringify({ ...snap, account: '', bccSelf: false }) !== composeInitial;
}

// 新規作成・返信・転送はすべて「別ウィンドウ」で開く。
// (このウィンドウ自体が作成/メッセージ用ウィンドウのときは、その場でダイアログを開く)
function openCompose(prefill = {}, replyContext = null, opts = {}) {
  // 表示中のアカウントを差出人として引き継ぐ(別ウィンドウでは選択状態が無いため)
  if (!prefill.account && state.accountId) prefill = { ...prefill, account: state.accountId };
  if (state.standalone) return openComposeDialog(prefill, replyContext, opts);
  const key = `mailapp-handoff-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  try {
    localStorage.setItem(key, JSON.stringify({ prefill, replyContext, opts }));
  } catch {
    return openComposeDialog(prefill, replyContext, opts);
  }
  // 本文を広く使えるよう、画面の大きさに合わせて開く(高さは画面の 9 割まで)
  const sw = window.screen?.availWidth || 1280;
  const sh = window.screen?.availHeight || 800;
  const ww = Math.min(1200, Math.round(sw * 0.9));
  const wh = Math.min(1100, Math.round(sh * 0.92));
  const left = Math.max(0, Math.round((sw - ww) / 2));
  const top = Math.max(0, Math.round((sh - wh) / 2));
  const w = window.open(
    `?standalone=compose&handoff=${encodeURIComponent(key)}&boot=${encodeURIComponent(state.bootId || '')}`,
    '_blank',
    `width=${ww},height=${wh},left=${left},top=${top}`
  );
  if (!w) {
    // ポップアップがブロックされたらその場で開く
    localStorage.removeItem(key);
    openComposeDialog(prefill, replyContext, opts);
    return;
  }
  trackComposeWindow(w);
}

// ---- 作成ウィンドウの呼び戻し ----
// 他のアプリを操作している間に作成ウィンドウが他の窓の背後に回ると
// 見失いやすいので、開いている間はステータスバーに表示し、
// クリックで前面に呼び戻せるようにする

const composeWindows = [];

function updateComposeIndicator() {
  for (let i = composeWindows.length - 1; i >= 0; i--) {
    if (composeWindows[i].closed) composeWindows.splice(i, 1);
  }
  const el = $('#compose-open');
  if (!el) return;
  el.hidden = composeWindows.length === 0;
  el.textContent = composeWindows.length
    ? `✏️ 作成中のメール ${composeWindows.length}件(クリックで前面に)`
    : '';
}

function trackComposeWindow(w) {
  composeWindows.push(w);
  updateComposeIndicator();
  // 閉じられたことは監視しないと分からないので定期的に確認する
  const timer = setInterval(() => {
    if (!w.closed) return;
    clearInterval(timer);
    updateComposeIndicator();
    refreshBadges(); // 送信・下書き保存の結果(下書きの数など)を反映
    // (窓を × で閉じたときの下書きの書き換えは、窓が閉じたあとに終わる。少し待って、下書きフォルダを読み直す)
    setTimeout(reloadDraftsBoxIfShown, 3000);
  }, 2000);
}

$('#compose-open').onclick = () => {
  updateComposeIndicator();
  if (!composeWindows.length) return toast('作成中のメールはありません');
  for (const w of composeWindows) {
    try {
      w.focus();
    } catch {}
  }
};

// 元の画面に戻ってきたときに、閉じられた分の表示を消す
window.addEventListener('focus', updateComposeIndicator);

// 既知のアドレスなら「登録名 <アドレス>」の形で表示する
function formatRecipient(part) {
  const token = part.trim();
  if (!token || token.includes('<')) return token; // すでに名前付きならそのまま
  const email = extractEmail(token).toLowerCase();
  const c = state.contacts.find((x) => x.email.toLowerCase() === email);
  return c ? `${c.name} <${c.email}>` : token;
}

function formatRecipientList(text) {
  return String(text || '')
    .split(',')
    .map(formatRecipient)
    .filter(Boolean)
    .join(', ');
}

// 返信の冒頭に入れる宛名(企業名+氏名様)を組み立てる。
// アドレス帳に登録があれば登録名を使い、メモの中に組織名らしい行が
// あれば1行目に添える。未登録なら差出人の表示名をそのまま使う
const ORG_PATTERN =
  /株式会社|有限会社|合同会社|合資会社|法人|病院|クリニック|診療所|医院|薬局|大学|学校|高校|センター|事務所|組合|協会|会議所|役所|役場|銀行|信用金庫|保険|新聞|放送/;

function replyGreeting(fromText) {
  const email = extractEmail(fromText || '').toLowerCase();
  if (!email) return '';
  const contact = (state.contacts || []).find(
    (c) => (c.email || '').toLowerCase() === email
  );
  if (contact?.name) {
    const orgLine = String(contact.memo || '')
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && l.length <= 40 && ORG_PATTERN.test(l));
    return (orgLine ? orgLine + '\n' : '') + contact.name + '様';
  }
  // 未登録: 差出人の表示名(「名前 <addr>」の名前部分)を使う
  const display = String(fromText || '')
    .replace(/<[^>]*>/g, '')
    .replace(/["']/g, '')
    .trim();
  if (!display || display.includes('@')) return '';
  return display + '様';
}

function openComposeDialog(prefill = {}, replyContext = null, opts = {}) {
  state.replyContext = replyContext;
  state.composeDraftId = opts.draftId || null;
  state.forwardFrom = opts.forwardFrom || null;
  state.serverDraft = opts.serverDraft || null; // サーバー上の下書き {account, mailbox, uid}
  state.replyOf = opts.replyOf || null;
  // 下書きを開いたときは「削除」、新規作成中は「破棄」と表示する
  $('#compose-discard').textContent = opts.draftId ? '🗑️ 下書きを削除' : '🗑️ 破棄';
  const select = $('#compose-from');
  select.innerHTML = '';
  for (const acc of state.accounts.filter((a) => a.hasPass)) {
    const opt = document.createElement('option');
    opt.value = acc.id;
    opt.textContent = `${acc.name || ''} <${acc.email}>`;
    if (acc.id === state.accountId) opt.selected = true;
    select.appendChild(opt);
  }
  if (!select.options.length) {
    toast('先にアカウントを設定してください');
    openSettings();
    return;
  }
  if (prefill.account) select.value = prefill.account; // 下書きの差出人を復元
  // 宛先・CC・BCC はチップとして表示(登録済みの相手は登録名+色付き)
  toSuggest.setValue(prefill.to);
  ccSuggest.setValue(prefill.cc);
  bccSuggest.setValue(prefill.bcc);
  $('#compose-subject').value = prefill.subject || '';

  // 差出人アカウントの署名を自動挿入(返信時は引用の前)。下書きは保存時のまま復元
  const sig = signatureOf(select.value);
  composeSignature = sig;
  let text = prefill.text || '';
  if (opts.draftId) {
    // 下書きの本文には署名も含まれているので手を加えない
  } else if (replyContext) {
    // 冒頭に宛名(企業名+氏名様)を入れてから書き始められるようにする
    const greeting = replyGreeting(replyContext.from);
    text = `${greeting ? greeting + '\n' : ''}\n\n${sig ? sig + '\n\n' : ''}----- ${replyContext.label || '元のメッセージ'} -----\n${replyContext.text}`;
  } else if (sig && !opts.serverDraft) {
    // サーバー上の下書きは本文がそのまま完成形なので署名を足さない
    text = `${text}\n\n${sig}`;
  }
  $('#compose-text').value = text;
  if (opts.draftId && opts.fileNames?.length) {
    toast(`この下書きには、ファイル(${opts.fileNames.slice(0, 3).join('、')}${opts.fileNames.length > 3 ? ` ほか ${opts.fileNames.length - 3} 件` : ''})を付けていました。ファイルは下書きに残らないため、付け直してください`, { ms: 12000 });
  }
  if (opts.draftId && opts.forwardFrom && !opts.serverDraft) {
    // 転送の書きかけ: 転送元のメールがまだあるか確かめる(無ければ、元の添付は付けられない)
    const link = opts.forwardFrom;
    api(`/api/messages/${link.uid}?account=${encodeURIComponent(link.account || '')}&mailbox=${encodeURIComponent(link.mailbox || 'INBOX')}`).catch((err) => {
      if (!/見つかりません/.test(err.message) || !sameServerDraft(state.forwardFrom, link)) return;
      state.forwardFrom = null;
      toast('転送元のメールが見つかりません(削除・移動されたか、この PC に無いアカウントのメールです)。本文はこのまま送れますが、元の添付は付きません', { ms: 12000 });
    });
  }
  if (opts.serverDraft) {
    toast(
      opts.resumed
        ? '前にこの下書きを編集した続きを開きました(下書きに付いていた添付は、そのまま送信されます)'
        : '下書きに付いていた添付はそのまま送信されます(追加の添付もできます)',
      { ms: 6000 }
    );
    // このアプリの中に残っていた続きを開いたとき: 元の下書きがメールサーバーにまだあるか確かめる。
    // 無ければ(ほかの場所で送った・消した・書き直した)、元の下書きとのつながりを外す(添付の引き継ぎで送信が失敗しないように)
    if (opts.draftId) {
      const link = opts.serverDraft;
      api(`/api/messages/${link.uid}?account=${encodeURIComponent(link.account)}&mailbox=${encodeURIComponent(link.mailbox)}`).catch((err) => {
        if (!/見つかりません/.test(err.message) || !sameServerDraft(state.serverDraft, link)) return;
        state.serverDraft = null;
        state.forwardFrom = null;
        toast('元の下書きは、メールサーバーにもうありません(ほかの場所で送信・削除・書き直しされたようです)。この内容はこのまま送れますが、元の下書きの添付は付きません', { ms: 12000 });
      });
    }
  }

  // 差出人を切り替えたら署名も入れ替える
  select.title = 'クリックで差出人のアカウントを変更できます(本文の署名も切り替わります)';
  select.onchange = () => {
    const newSig = signatureOf(select.value);
    const ta = $('#compose-text');
    ta.value = swapSignatureInBody(ta.value, composeSignature, newSig);
    composeSignature = newSig;
    toast(`差出人を ${select.options[select.selectedIndex].textContent} に変更しました`);
  };

  $('#compose-bcc-self').checked = state.ui.bccSelf !== false;
  $('#compose-files').value = '';
  $('#compose-file-list').innerHTML = '';
  $('#compose-error').textContent = '';
  $('#ai-instructions').value = '';
  $('#ai-compose-error').textContent = '';
  renderAiPanel();
  hideToSuggest();
  composeSent = false;
  composeSendId = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`;
  composeInitial = JSON.stringify({ ...composeSnapshot(), account: '', bccSelf: false });
  $('#compose-dialog').showModal();
  startComposeAutoSave();
}

// 未送信の内容を下書きに保存(閉じたとき・ウィンドウを閉じたとき)
// (サーバー上の下書きを開いているときは、どの下書きの続きかも一緒に残す)
const composeDraftBody = () => ({
  id: state.composeDraftId || undefined,
  ...composeSnapshot(),
  ...(state.serverDraft ? { serverDraft: state.serverDraft } : state.forwardFrom ? { forwardFrom: state.forwardFrom } : {}),
  ...(state.replyOf ? { replyOf: state.replyOf } : {}),
  // 付けたファイルの中身は下書きに残らない。開き直したときに付け忘れないよう、名前だけ残す
  fileNames: [...$('#compose-files').files].map((f) => f.name),
});
async function saveComposeAsDraft() {
  const draft = await api('/api/drafts', {
    method: 'POST',
    body: JSON.stringify(composeDraftBody()),
  });
  state.composeDraftId = draft.id;
  notifyOtherWindows('drafts');
  return draft;
}

// サーバー上の下書き(Gmail などの「下書き」フォルダ)を開いて編集したとき: その下書きを、いまの内容で書き換える。
// (以前はこのアプリの中の下書きにだけ保存していたため、下書きフォルダの下書きは古いままで、
//  そこから開き直して送ると古い本文で送られていた)
// 書き換えられなかったときは、本体がこのアプリの中の下書きに残す。返り値: 'server'(書き換えた) | 'local'(アプリの中に残した)
// (account は下書きのある場所。画面で選んでいる差出人は fromAccount で渡す)
const serverDraftBody = () => ({ ...composeSnapshot(), fromAccount: $('#compose-from').value, ...state.serverDraft, localDraftId: state.composeDraftId || undefined });
async function saveComposeToServerDraft() {
  const r = await api('/api/server-draft', { method: 'POST', body: JSON.stringify(serverDraftBody()) });
  if (r.ok) {
    state.composeDraftId = null;
    state.serverDraft = r.uid ? { ...state.serverDraft, uid: r.uid } : null;
    state.forwardFrom = state.serverDraft;
    notifyOtherWindows('server-draft');
    return 'server';
  }
  state.composeDraftId = r.draft?.id || state.composeDraftId;
  notifyOtherWindows('drafts');
  return 'local';
}
// 作成画面の内容を下書きとして残す(手動の保存・閉じたとき)。返り値は画面に出す知らせ
async function saveComposeOnClose() {
  if (!state.serverDraft) {
    await saveComposeAsDraft();
    return '';
  }
  toast('下書きを保存しています…');
  const where = await saveComposeToServerDraft();
  return where === 'server'
    ? '下書きフォルダの下書きを、いまの内容で書き換えました'
    : '下書きフォルダの下書きを書き換えられなかったため、このアプリの「下書き」に保存しました(次に開くと、この続きから始まります)';
}

// 書きかけを定期的に下書きへ自動保存する。
// 作成ウィンドウを見失った・不意に閉じてしまった場合でも、書いた内容が
// 「下書き」に残っていて開き直せるようにするための保険
const COMPOSE_AUTOSAVE_MS = 20000;
let composeAutoSaveTimer = null;
let composeAutoSaved = '';

async function composeAutoSave() {
  if (composeSent || !$('#compose-dialog').open || !composeChanged()) return false;
  const snap = JSON.stringify(composeSnapshot());
  if (snap === composeAutoSaved) return false; // 前回の保存から変わっていない
  try {
    await saveComposeAsDraft();
    composeAutoSaved = snap;
    return true;
  } catch {
    return false;
  }
}
window.composeAutoSave = composeAutoSave; // テスト・デバッグ用

function startComposeAutoSave() {
  clearInterval(composeAutoSaveTimer);
  composeAutoSaved = '';
  composeAutoSaveTimer = setInterval(() => composeAutoSave(), COMPOSE_AUTOSAVE_MS);
}

// 作成ダイアログが閉じたとき: 送信していなければ自動で下書きに保存
$('#compose-dialog').addEventListener('close', async () => {
  clearInterval(composeAutoSaveTimer);
  if (!composeSent && composeChanged()) {
    try {
      const note = await saveComposeOnClose();
      toast(note || '下書きに保存しました', { ms: note ? 6000 : undefined });
      refreshBadges();
    } catch {}
  }
  if (state.standalone === 'compose') {
    setTimeout(() => window.close(), composeSent ? 600 : 300); // トーストを見せてから閉じる
  }
});

// 作成ウィンドウをそのまま閉じた場合も下書きに残す(sendBeaconで確実に送る)
window.addEventListener('beforeunload', () => {
  if (state.standalone !== 'compose') return;
  if (composeSent || !$('#compose-dialog').open || !composeChanged()) return;
  // (サーバー上の下書きを開いているときは、その下書きを書き換える。できなければ本体がアプリの中の下書きに残す)
  navigator.sendBeacon(
    state.serverDraft ? '/api/server-draft' : '/api/drafts',
    new Blob([JSON.stringify(state.serverDraft ? serverDraftBody() : composeDraftBody())], { type: 'application/json' })
  );
});

// ---- 宛先の補完+チップ表示(To/CC/BCC共通) ----
// 確定した宛先は「塊(チップ)」として枠付きで表示し、× や Backspace で塊ごと削除する。
// アドレス帳に登録済みの相手は色付き、未登録はグレーのチップになる。

function attachAutocomplete(input, box) {
  let items = [];
  let index = -1;
  let keyTyped = false; // 実際のキー入力かどうか(自動入力と区別)
  const chips = []; // 確定済みの宛先 {text, email, known}

  // 入力欄をチップ置き場(枠)の中に移動する
  const wrap = document.createElement('div');
  wrap.className = 'chips-input';
  input.parentElement.insertBefore(wrap, input);
  wrap.appendChild(input);
  wrap.addEventListener('mousedown', (e) => {
    if (e.target === wrap) {
      e.preventDefault();
      input.focus();
    }
  });

  const renderChips = () => {
    for (const el of [...wrap.querySelectorAll('.chip-item')]) el.remove();
    chips.forEach((c, i) => {
      const el = document.createElement('span');
      el.className = 'chip-item' + (c.known ? ' chip-known' : '');
      el.title = c.email || c.text;
      el.innerHTML =
        '<span class="chip-label"></span><button type="button" class="chip-x" title="この宛先を削除">×</button>';
      el.querySelector('.chip-label').textContent = c.text;
      el.querySelector('.chip-x').onclick = () => {
        chips.splice(i, 1);
        renderChips();
        input.focus();
      };
      wrap.insertBefore(el, input);
    });
  };

  const addChip = (token) => {
    const t = token.trim();
    if (!t) return;
    const email = extractEmail(t).toLowerCase();
    if (email && chips.some((x) => x.email === email)) return; // 同じ宛先は二重に入れない
    const c = email ? state.contacts.find((x) => x.email.toLowerCase() === email) : null;
    chips.push({
      text: c ? `${c.name} <${c.email}>` : t,
      email,
      known: Boolean(c),
    });
    renderChips();
  };

  // テキストをチップに変換(グループ名はメンバー全員に展開)
  const commitText = (text) => {
    const { groups } = abookGroups();
    for (const part of normalizeRecipientSeparators(text).split(',')) {
      const token = part.trim();
      if (!token) continue;
      const g = groups.find((n) => n.toLowerCase() === token.toLowerCase());
      if (g) {
        for (const m of state.contacts.filter((c) => c.tags?.includes(g))) {
          addChip(`${m.name} <${m.email}>`);
        }
        continue;
      }
      addChip(token);
    }
  };

  const commitTyping = () => {
    if (!input.value.trim()) return;
    commitText(input.value);
    input.value = '';
  };

  const hide = () => {
    box.hidden = true;
    index = -1;
  };

  const pick = (c) => {
    if (c.group) {
      for (const m of c.members) addChip(`${m.name} <${m.email}>`);
    } else {
      addChip(`${c.name} <${c.email}>`);
    }
    input.value = '';
    hide();
    input.focus();
  };

  const show = () => {
    const token = input.value.trim().toLowerCase();
    if (!token) return hide();
    // グループ名にもマッチさせる(選ぶと全員に展開)
    const groupItems = abookGroups()
      .groups.filter((g) => g.toLowerCase().includes(token))
      .map((g) => ({
        group: g,
        members: state.contacts.filter((c) => c.tags?.includes(g)),
      }))
      .filter((g) => g.members.length)
      .slice(0, 3);
    // 氏名・アドレスに加えてメモ(勤務先名など)でも候補を出す
    const contactItems = state.contacts
      .filter((c) => contactSearchText(c).includes(token))
      .slice(0, 8);
    items = [...groupItems, ...contactItems];
    if (!items.length) return hide();
    box.innerHTML = '';
    items.forEach((c, i) => {
      const div = document.createElement('div');
      div.className = 'ac-item' + (i === index ? ' active' : '');
      div.innerHTML = c.group
        ? `🏷️ <strong>${escapeHtml(c.group)}</strong> <span class="dim">グループ全員 (${c.members.length}人)</span>`
        : `${
            c.photo ? `<img class="contact-photo" src="${c.photo}" alt="">` : ''
          }<strong>${escapeHtml(c.name)}</strong> <span class="dim">${escapeHtml(c.email)}</span>`;
      div.onmousedown = (e) => {
        e.preventDefault(); // blurより先に選択を確定
        pick(c);
      };
      box.appendChild(div);
    });
    box.hidden = false;
  };

  input.addEventListener('keydown', (e) => {
    keyTyped = true;
    // Backspace: 入力が空なら直前のチップを塊ごと削除
    if (e.key === 'Backspace' && !input.value && chips.length) {
      e.preventDefault();
      chips.pop();
      renderChips();
      return;
    }
    // Enter: 候補を選んでいなければ、入力中の宛先をチップにする(送信はしない)
    if (e.key === 'Enter' && (box.hidden || index < 0)) {
      if (input.value.trim()) {
        e.preventDefault();
        commitTyping();
        hide();
      } else if (box.hidden) {
        e.preventDefault(); // 宛先欄のEnterで誤送信しない
      }
      return;
    }
    if (box.hidden) return;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      index = (index + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
      [...box.children].forEach((el, i) => el.classList.toggle('active', i === index));
    } else if (e.key === 'Enter' && index >= 0) {
      e.preventDefault();
      pick(items[index]);
    } else if (e.key === 'Escape') {
      hide();
    }
  });
  input.addEventListener('input', (e) => {
    // 日本語の「、」やセミコロンで区切ってもカンマとして扱う
    if (/[、;;,]/.test(input.value)) {
      const pos = input.selectionStart;
      const before = input.value;
      input.value = normalizeRecipientSeparators(before);
      if (input.value !== before && pos !== null) input.setSelectionRange(pos, pos);
    }
    // カンマまで入力された宛先は、その場でチップにする
    if (input.value.includes(',')) {
      const parts = input.value.split(',');
      const rest = parts.pop();
      commitText(parts.join(','));
      input.value = rest.replace(/^\s+/, '');
    }
    // キー入力・IME・貼り付けでは出す。プログラムからの値設定では出さない
    if (!keyTyped && !(e.inputType || '').startsWith('insert')) return hide();
    keyTyped = false;
    index = -1;
    show();
  });
  input.addEventListener('blur', () => {
    setTimeout(hide, 150);
    // アドレスとして完結している入力はチップに確定する
    if (input.value.includes('@')) commitTyping();
  });

  return {
    hide,
    // チップ+入力途中のテキストをまとめた宛先文字列
    getValue: () =>
      [...chips.map((c) => c.text), input.value.trim()].filter(Boolean).join(', '),
    setValue: (text) => {
      chips.length = 0;
      input.value = '';
      commitText(text || '');
      renderChips();
    },
  };
}

const toSuggest = attachAutocomplete($('#compose-to'), $('#to-suggest'));
const ccSuggest = attachAutocomplete($('#compose-cc'), $('#cc-suggest'));
const bccSuggest = attachAutocomplete($('#compose-bcc'), $('#bcc-suggest'));

// 「、」「;」「;」「,」など日本語入力で使われがちな区切りをカンマに揃える
function normalizeRecipientSeparators(text) {
  return String(text || '').replace(/[、;;,]/g, ',');
}

// 宛先欄に直接書かれたグループ名をメンバーのアドレスに展開する
// (例: 「院内, bob@example.com」→ 院内メンバー全員 + bob)
function expandGroupsInRecipients(text) {
  const { groups } = abookGroups();
  return normalizeRecipientSeparators(text)
    .split(',')
    .map((part) => {
      const token = part.trim();
      if (!token) return '';
      const g = groups.find((name) => name.toLowerCase() === token.toLowerCase());
      if (!g) return token;
      return state.contacts
        .filter((c) => c.tags?.includes(g))
        .map((c) => c.email)
        .join(', ');
    })
    .filter(Boolean)
    .join(', ');
}

function hideToSuggest() {
  toSuggest.hide();
  ccSuggest.hide();
  bccSuggest.hide();
}

// 添付ファイルの選択内容を表示
$('#compose-files').onchange = () => {
  const list = $('#compose-file-list');
  list.innerHTML = [...$('#compose-files').files]
    .map(
      (f) =>
        `<span class="file-chip">📎 ${escapeHtml(f.name)} (${Math.ceil(f.size / 1024)} KB)</span>`
    )
    .join('');
};

async function collectAttachments() {
  const files = [...$('#compose-files').files];
  const totalSize = files.reduce((s, f) => s + f.size, 0);
  if (totalSize > 15 * 1024 * 1024) {
    throw new Error('添付ファイルの合計は 15MB までにしてください');
  }
  const attachments = [];
  for (const f of files) {
    attachments.push({
      filename: f.name,
      contentType: f.type || 'application/octet-stream',
      data: await readFileBase64(f),
    });
  }
  return attachments;
}

let composeSending = false; // 二重送信ガード

// 送信時に件名が空だったとき: AIに件名を考えてもらい、人間が確認してから送る。
// 「この件名で送信」「書き換えて送信」「空のまま送信」「キャンセル」を選べる。
// AI が使えない/失敗したときは、従来どおり空のまま送るかの確認だけ行う。
// 戻り値: true = 送信を続ける(件名欄は確定済み) / false = 送らずに戻る
let subjectAsking = false;
async function confirmEmptySubject() {
  if (subjectAsking) return false;
  subjectAsking = true;
  try {
    const text = $('#compose-text').value.trim();
    let proposal = '';
    // window.skipSubjectAi はテスト用(AIの提案を使わず、従来の確認だけにする)
    if (state.ai?.configured && text && !window.skipSubjectAi) {
      const sendBtn = $('#compose-form button.primary');
      const prev = sendBtn.textContent;
      sendBtn.textContent = '✨ 件名を考えています…';
      try {
        const r = await api('/api/ai/subject', {
          method: 'POST',
          body: JSON.stringify({ text, to: toSuggest.getValue() }),
        });
        proposal = r.subject || '';
      } catch {
        proposal = '';
      } finally {
        sendBtn.textContent = prev;
      }
    }
    if (!proposal) {
      return confirm('件名が空です。このまま送信しますか?\n(「キャンセル」で戻って件名を入力できます)');
    }
    const dlg = $('#subject-dialog');
    $('#subject-proposal').value = proposal;
    dlg.showModal();
    $('#subject-proposal').focus();
    $('#subject-proposal').select();
    const choice = await new Promise((resolve) => {
      $('#subject-send').onclick = () => resolve('send');
      $('#subject-blank').onclick = () => resolve('blank');
      $('#subject-cancel').onclick = () => resolve('cancel');
      dlg.oncancel = (ev) => {
        ev.preventDefault();
        resolve('cancel');
      };
      $('#subject-proposal').onkeydown = (ev) => {
        if (ev.key === 'Enter' && !ev.isComposing) {
          ev.preventDefault();
          resolve('send');
        }
      };
    });
    dlg.close();
    if (choice === 'cancel') return false;
    if (choice === 'send') {
      const chosen = $('#subject-proposal').value.trim();
      if (!chosen) return false;
      $('#compose-subject').value = chosen;
    }
    return true; // 'blank' は空のまま送る
  } finally {
    subjectAsking = false;
  }
}

// Enter キーで送信してしまわないようにする。
// 件名などの1行入力で Enter を押すとフォームが送信されるのがブラウザの既定だが、
// メールでは事故になるため止める。送信は「📨 送信」ボタンか Ctrl+Enter(Mac は ⌘+Enter)
$('#compose-form').addEventListener(
  'keydown',
  (e) => {
    if (e.key !== 'Enter' || e.isComposing) return;
    const t = e.target;
    if (e.ctrlKey || e.metaKey) {
      // Ctrl+Enter: どの欄からでも送信
      if (t.tagName === 'TEXTAREA' || t.tagName === 'INPUT') {
        e.preventDefault();
        $('#compose-form').requestSubmit();
      }
      return;
    }
    if (t.tagName === 'INPUT' && t.type !== 'checkbox' && t.type !== 'file') {
      e.preventDefault(); // 1行入力の Enter は何もしない(宛先欄は自前の処理でチップにする)
    }
  },
  true
);

$('#compose-form').onsubmit = async (e) => {
  e.preventDefault();
  if (composeSending) return;
  // 件名が空のまま送ってしまう事故を防ぐ(相手に「件名なし」で届くため)。
  // AIの提案を見てから「その件名で送る/書き換える/空のまま送る」を選ぶ
  if (!$('#compose-subject').value.trim()) {
    const goOn = await confirmEmptySubject();
    if (!goOn) {
      $('#compose-subject').focus();
      return;
    }
  }
  composeSending = true;
  const sendBtn = $('#compose-form button.primary');
  sendBtn.disabled = true;
  const errEl = $('#compose-error');
  const attCount = $('#compose-files').files.length;
  errEl.textContent = attCount
    ? `送信中…(添付 ${attCount} 件をアップロードしています。回線によっては時間がかかります)`
    : '送信中…';
  try {
    const bccSelf = $('#compose-bcc-self').checked;
    state.ui.bccSelf = bccSelf; // 次回のデフォルトとして記憶
    saveUi();
    const payload = {
      account: $('#compose-from').value,
      to: expandGroupsInRecipients(toSuggest.getValue()),
      cc: expandGroupsInRecipients(ccSuggest.getValue()),
      bcc: expandGroupsInRecipients(bccSuggest.getValue()),
      subject: $('#compose-subject').value.trim(),
      text: $('#compose-text').value,
      bccSelf,
      attachments: await collectAttachments(),
      forwardFrom: state.forwardFrom,
      fromServerDraft: Boolean(state.serverDraft),
      replyOf: state.replyOf || undefined,
      sendId: composeSendId,
    };
    // (宛先は To・CC・BCC のどれかにあればよい。BCC だけで送れば、受け取った人どうしにアドレスが見えない)
    if (!payload.to && !payload.cc && !payload.bcc) throw new Error('宛先を入力してください');
    const sent = await api('/api/send', { method: 'POST', body: JSON.stringify(payload) });
    if (sent.failed?.length) {
      // 一部の宛先に送れなかった: 画面は閉じず、宛先を「送れなかった人だけ」にして知らせる。
      // そのまま「送信」を押せば、その人たちにだけ送り直せる(送れた人には重ねて届かない)
      const failedSet = new Set(sent.failed.map((f) => String(f.address).toLowerCase()));
      const onlyFailed = (text) =>
        normalizeRecipientSeparators(text)
          .split(',')
          .map((t) => t.trim())
          .filter((t) => t && failedSet.has(extractEmail(t).toLowerCase()))
          .join(', ');
      toSuggest.setValue(onlyFailed(payload.to));
      ccSuggest.setValue(onlyFailed(payload.cc));
      bccSuggest.setValue(onlyFailed(payload.bcc));
      composeSendId = crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`; // (送り直しは別の送信として扱う)
      const lines = sent.failed.slice(0, 10).map((f) => `・${f.address} … ${f.reason}`);
      if (sent.failed.length > 10) lines.push(`…ほか ${sent.failed.length - 10} 人`);
      errEl.style.whiteSpace = 'pre-wrap';
      errEl.textContent =
        `⚠️ ${sent.total} 人中 ${sent.sent} 人には送りました。次の ${sent.failed.length} 人には送れていません:\n` +
        `${lines.join('\n')}\n` +
        '宛先を、送れなかった人だけにしてあります。アドレスを確かめて直してから「送信」を押すと、この人たちにだけ送り直せます(すでに送れた人には、もう一度は届きません)。';
      toast(`⚠️ ${sent.failed.length} 人には送れませんでした。画面の説明を確認してください`, { ms: 8000 });
      notifyOtherWindows('sent');
      return;
    }
    composeSent = true;
    $('#compose-dialog').close();
    toast(sent.duplicate ? '送信済みでした(同じメールを二重に送らないようにしました)' : '送信しました');
    notifyOtherWindows('sent');
    // サーバー上の下書き(Gmailなど)から送信した場合は、その下書きを消す
    if (state.serverDraft) {
      const d = state.serverDraft;
      state.serverDraft = null;
      await api('/api/messages/bulk-delete', {
        method: 'POST',
        body: JSON.stringify({ account: d.account, mailbox: d.mailbox, uids: [d.uid] }),
      }).catch(() => {});
      invalidateListCache();
    }
    // 下書きから送信した場合は下書きを消す
    if (state.composeDraftId) {
      await api(`/api/drafts/${state.composeDraftId}`, { method: 'DELETE' }).catch(() => {});
      state.composeDraftId = null;
      refreshBadges();
      notifyOtherWindows('drafts');
    }
  } catch (err) {
    errEl.textContent = err.message;
  } finally {
    composeSending = false;
    sendBtn.disabled = false;
  }
};

// 下書き保存(手動)
// 破棄: 内容を確認したうえで、下書きに残さず(既存の下書きは消して)閉じる
$('#compose-discard').onclick = async () => {
  const opened = Boolean(state.composeDraftId);
  const label = opened
    ? 'この下書きを削除しますか?(元に戻せません)'
    : '書きかけの内容を破棄しますか?(下書きにも残りません)';
  if (composeChanged() && !confirm(label)) return;
  try {
    if (state.composeDraftId) {
      await api(`/api/drafts/${state.composeDraftId}`, { method: 'DELETE' });
      state.composeDraftId = null;
      notifyOtherWindows('drafts');
    }
    composeSent = true; // 閉じるときの自動保存を止める
    $('#compose-dialog').close();
    toast(opened ? '下書きを削除しました' : '破棄しました');
    refreshBadges();
  } catch (err) {
    $('#compose-error').textContent = err.message;
  }
};

$('#compose-save-draft').onclick = async (e) => {
  const btn = e.currentTarget;
  btn.disabled = true;
  try {
    const note = await saveComposeOnClose();
    // 閉じるときの自動保存が重複しないよう「変更なし」の状態にする
    composeInitial = JSON.stringify({ ...composeSnapshot(), account: '', bccSelf: false });
    $('#compose-dialog').close();
    toast(note || '下書きを保存しました', { ms: note ? 6000 : undefined });
    refreshBadges();
  } catch (err) {
    $('#compose-error').textContent = err.message;
  } finally {
    btn.disabled = false;
  }
};

// accId を渡すと、そのアカウントで書いた下書きだけを表示する
function openDraftsDialog(accId = null) {
  draftsDialogAcc = accId;
  const tbody = $('#drafts-items');
  tbody.innerHTML = '';
  const list = accId ? state.drafts.filter((d) => d.account === accId) : state.drafts;
  const acc = accId && state.accounts.find((a) => a.id === accId);
  $('#drafts-title').textContent = acc
    ? `📝 下書き(${acc.name || acc.email})`
    : '📝 下書き';
  if (!list.length) {
    tbody.innerHTML = '<tr><td colspan="4" class="dim">下書きはありません</td></tr>';
  }
  for (const d of list) {
    const tr = document.createElement('tr');
    tr.innerHTML = `
      <td>${escapeHtml(d.to || '(宛先なし)')}</td>
      <td>${escapeHtml(d.subject || '(件名なし)')}</td>
      <td class="dim">${new Date(d.savedAt).toLocaleString('ja-JP')}</td>
      <td>
        <button type="button" class="draft-open">✏️ 開く</button>
        <button type="button" class="draft-del" title="削除">🗑️</button>
      </td>`;
    tr.querySelector('.draft-open').onclick = () => {
      $('#drafts-dialog').close();
      openCompose(
        { account: d.account, to: d.to, cc: d.cc, bcc: d.bcc, subject: d.subject, text: d.text },
        null,
        // draftId 付きは本文をそのまま復元(署名の自動挿入なし)。
        // サーバー上の下書きを編集した続きなら、元の下書きとのつながりも戻す(添付を引き継ぎ、送ったら元の下書きも片付ける)
        {
          draftId: d.id,
          replyOf: d.replyOf || null,
          fileNames: d.fileNames || [],
          ...(d.forwardFrom ? { forwardFrom: d.forwardFrom } : {}),
          ...(d.serverDraft ? { serverDraft: d.serverDraft, forwardFrom: d.serverDraft, resumed: true } : {}),
        }
      );
    };
    tr.querySelector('.draft-del').onclick = async () => {
      await api(`/api/drafts/${d.id}`, { method: 'DELETE' });
      await refreshBadges();
      openDraftsDialog(accId);
    };
    tbody.appendChild(tr);
  }
  const dlg = $('#drafts-dialog');
  if (!dlg.open) dlg.showModal();
}

// ---- AI 返信アシスト ----

async function reloadAiConfig() {
  try {
    state.ai = await api('/api/ai/config');
    if (!state.ai.patterns.find((p) => p.id === state.aiPatternId)) {
      state.aiPatternId = state.ai.patterns[0]?.id || null;
    }
  } catch {
    state.ai = { available: state.ai?.available, configured: false, patterns: [] };
  }
  // AI を使わない版(職員用)では、AI のボタンと欄を出さない(分かるまでは隠しておく)
  document.body.classList.toggle('ai-on', state.ai.available === true);
}

function renderAiPanel() {
  const box = $('#ai-patterns');
  box.innerHTML = '';
  for (const p of state.ai.patterns) {
    const chip = document.createElement('button');
    chip.type = 'button';
    chip.className = 'chip' + (p.id === state.aiPatternId ? ' selected' : '');
    chip.textContent = p.label;
    chip.title = p.instruction;
    chip.dataset.patternId = p.id;
    chip.onclick = () => {
      state.aiPatternId = p.id;
      renderAiPanel();
    };
    box.appendChild(chip);
  }
  $('#ai-hint').hidden = state.ai.configured;
  $('#ai-generate-btn').disabled = !state.ai.configured;
}

$('#ai-generate-btn').onclick = async () => {
  const btn = $('#ai-generate-btn');
  const errEl = $('#ai-compose-error');
  errEl.textContent = '';
  btn.disabled = true;
  btn.textContent = '⏳ 生成中…';
  try {
    const fromAcc = state.accounts.find((a) => a.id === $('#compose-from').value);
    const wantSubject = !$('#compose-subject').value.trim(); // 件名が空なら一緒に作る
    const r = await api('/api/ai/reply', {
      method: 'POST',
      body: JSON.stringify({
        patternId: state.aiPatternId,
        instructions: $('#ai-instructions').value.trim(),
        senderName: fromAcc?.name || '',
        signature: signatureOf($('#compose-from').value), // (名前を正しい漢字で書かせるため。電話・住所などの行は本体側で除く)
        original: state.replyContext,
        wantSubject,
        recipientLine: state.replyContext ? replyGreeting(state.replyContext.from) : '',
      }),
    });
    if (wantSubject && r.subject && !$('#compose-subject').value.trim()) {
      $('#compose-subject').value = r.subject;
    }
    let text = r.draft;
    const sig = signatureOf($('#compose-from').value);
    if (sig) text += `\n\n${sig}`;
    composeSignature = sig;
    if (state.replyContext) {
      text += `\n\n----- 元のメッセージ -----\n${state.replyContext.text}`;
    }
    $('#compose-text').value = text;
    if (r.nameDoubtful?.length) {
      // (送る前に気づけるよう、消えない場所にも出す)
      errEl.textContent = `⚠️ 本文の「${r.nameDoubtful.join('」「')}」は、登録してあるお名前と違います。ご自分の名前なら直してください`;
    }
    toast(
      r.nameFixed?.length
        ? `下書きを生成しました。名前の漢字が「${r.nameFixed[0].from}」になっていたので「${r.nameFixed[0].to}」に直しました`
        : `「${r.pattern}」の下書きを生成しました。内容を確認・編集して送信してください`,
      r.nameFixed?.length ? { ms: 8000 } : {}
    );
  } catch (err) {
    errEl.textContent = err.message;
  } finally {
    btn.disabled = !state.ai.configured;
    btn.textContent = '✨ 下書きを生成';
  }
};

// AI設定ダイアログ

const AI_PATTERN_LIMIT = 3; // 返信パターンは 3 種類まで(本体側も同じ上限)
let aiDialogPatternsOnly = false; // 作成画面の「パターンを編集」から開いた(APIキー欄は出さない)

function openAiSettings(opts = {}) {
  aiDialogPatternsOnly = Boolean(opts.patternsOnly);
  $('#ai-key-section').hidden = aiDialogPatternsOnly;
  $('#ai-dialog-title').textContent = aiDialogPatternsOnly ? '✏️ 返信パターンの編集(3 種類まで)' : '✨ AI設定 (Claude API)';
  $('#ai-key').value = '';
  $('#ai-key').placeholder = state.ai.configured
    ? '設定済み(変更する場合のみ入力)'
    : 'sk-ant-…';
  $('#ai-model-label').textContent = state.ai.model || '';
  $('#ai-settings-error').textContent = '';
  renderAiPatternEditor();
  $('#ai-dialog').showModal();
}

function renderAiPatternEditor() {
  const list = $('#ai-pattern-list');
  list.innerHTML = '';
  for (const p of state.ai.patterns.slice(0, AI_PATTERN_LIMIT)) {
    list.appendChild(aiPatternRow(p));
  }
  updateAiPatternLimit();
}

// 3 種類に達したら「追加」を止める(行の削除で再び追加できる)
function updateAiPatternLimit() {
  const n = $$('#ai-pattern-list .ai-pattern-row').length;
  const full = n >= AI_PATTERN_LIMIT;
  $('#ai-add-pattern').disabled = full;
  $('#ai-add-pattern').textContent = full ? `＋ パターンを追加(${AI_PATTERN_LIMIT} 種類まで)` : `＋ パターンを追加(あと ${AI_PATTERN_LIMIT - n})`;
  $('#ai-pattern-limit').hidden = !full;
}

function aiPatternRow(p = { id: '', label: '', instruction: '' }) {
  const row = document.createElement('div');
  row.className = 'ai-pattern-row';
  row.dataset.patternId = p.id;
  row.innerHTML = `
    <input type="text" class="p-label" placeholder="名前(例: 院内用)" value="${escapeHtml(p.label)}">
    <textarea class="p-instruction" rows="2"
      placeholder="AIへの指示(トーン・書き出し・注意点など)">${escapeHtml(p.instruction)}</textarea>
    <button type="button" class="p-delete" title="このパターンを削除">🗑️</button>`;
  row.querySelector('.p-delete').onclick = () => {
    row.remove();
    updateAiPatternLimit();
  };
  return row;
}

$('#ai-add-pattern').onclick = () => {
  if ($$('#ai-pattern-list .ai-pattern-row').length >= AI_PATTERN_LIMIT) return;
  const row = aiPatternRow();
  $('#ai-pattern-list').appendChild(row);
  row.querySelector('.p-label').focus();
  updateAiPatternLimit();
};

$('#ai-settings-btn').onclick = () => openAiSettings();
// 作成画面から: 名前と指示文だけを編集する(APIキーはこのPCの設定なので出さない)
$('#ai-edit-patterns-btn').onclick = () => openAiSettings({ patternsOnly: true });

$('#ai-form').onsubmit = async (e) => {
  e.preventDefault();
  const errEl = $('#ai-settings-error');
  errEl.textContent = '保存中…';
  const patterns = [...$$('#ai-pattern-list .ai-pattern-row')].map((row) => ({
    id: row.dataset.patternId || undefined,
    label: row.querySelector('.p-label').value.trim(),
    instruction: row.querySelector('.p-instruction').value.trim(),
  }));
  if (patterns.length > AI_PATTERN_LIMIT) {
    errEl.textContent = `返信パターンは ${AI_PATTERN_LIMIT} 種類までです`;
    return;
  }
  try {
    await api('/api/ai/config', {
      method: 'POST',
      body: JSON.stringify({
        apiKey: aiDialogPatternsOnly ? undefined : $('#ai-key').value.trim() || undefined,
        patterns,
      }),
    });
    await reloadAiConfig();
    renderAiPanel(); // 作成画面を開いたまま編集したときは、ボタンの並びをすぐ入れ替える
    $('#ai-dialog').close();
    toast(aiDialogPatternsOnly ? '返信パターンを保存しました(全PCで共有されます)' : 'AI設定を保存しました');
    notifyOtherWindows('ai'); // 他の窓(メイン/他の作成ウィンドウ)にも反映
  } catch (err) {
    errEl.textContent = err.message;
  }
};

// ---- かんたん設定: ドメインからサーバー設定を自動入力 ----

const DOMAIN_PRESETS = {
  'gmail.com': {
    imap: ['imap.gmail.com', 993, 'ssl'],
    smtp: ['smtp.gmail.com', 465, 'ssl'],
    type: 'imap',
    note: 'Gmail の設定を自動入力しました。パスワードにはアプリパスワード(16文字)を入れてください',
  },
  'googlemail.com': {
    imap: ['imap.gmail.com', 993, 'ssl'],
    smtp: ['smtp.gmail.com', 465, 'ssl'],
    type: 'imap',
    note: 'Gmail の設定を自動入力しました。パスワードにはアプリパスワードを入れてください',
  },
  'yahoo.co.jp': {
    imap: ['imap.mail.yahoo.co.jp', 993, 'ssl'],
    smtp: ['smtp.mail.yahoo.co.jp', 465, 'ssl'],
    type: 'imap',
    note: 'Yahoo!メールの設定を自動入力しました(Yahoo側でIMAPアクセスの有効化が必要です)',
  },
  'yahoo.com': {
    imap: ['imap.mail.yahoo.com', 993, 'ssl'],
    smtp: ['smtp.mail.yahoo.com', 465, 'ssl'],
    type: 'imap',
    note: 'Yahoo Mail の設定を自動入力しました(アプリパスワードが必要です)',
  },
  'icloud.com': {
    imap: ['imap.mail.me.com', 993, 'ssl'],
    smtp: ['smtp.mail.me.com', 587, 'plain'],
    type: 'imap',
    note: 'iCloudメールの設定を自動入力しました(App用パスワードが必要です)',
  },
  'gmoserver.jp': {
    imap: ['pop4.gmoserver.jp', 110, 'plain'],
    smtp: ['smtp4.gmoserver.jp', 587, 'plain'],
    type: 'pop3',
    note: 'GMOサーバーの設定を自動入力しました(受信はPOP3です)',
  },
};
// Hotmail・Outlook.com など Microsoft の個人向けメール。パスワードでの接続は Microsoft が廃止したので、
// サーバーと一緒に「Microsoft でログイン」の方式に切り替える
const MS_DOMAINS = ['outlook.com', 'outlook.jp', 'hotmail.com', 'hotmail.co.jp', 'live.com', 'live.jp', 'msn.com'];
const MS_HOST_RE = /(^|\.)(office365\.com|outlook\.com|hotmail\.com|live\.com)$/i;
for (const d of MS_DOMAINS) {
  DOMAIN_PRESETS[d] = {
    imap: ['outlook.office365.com', 993, 'ssl'],
    smtp: ['smtp.office365.com', 587, 'plain'], // 587 は STARTTLS で暗号化してから送る
    type: 'imap',
    auth: 'oauth',
    note: 'Hotmail / Outlook.com の設定を自動入力しました。「Microsoft でログイン」を押してください(パスワードは不要です)',
  };
}

const PRESET_HOSTS = new Set(
  Object.values(DOMAIN_PRESETS).flatMap((p) => [p.imap[0], p.smtp[0]])
);

// 組織(病院など)のドメインも、通常の設定画面でアドレスを入れたら自動入力する
function orgDomainPreset(domain) {
  const o = (state.orgPresets || []).find((x) => x.domain === domain);
  if (!o) return null;
  return {
    imap: [o.imap.host, o.imap.port, o.imap.secure ? 'ssl' : 'plain'],
    smtp: [o.smtp.host, o.smtp.port, o.smtp.secure ? 'ssl' : 'plain'],
    type: o.type || 'pop3',
    note: `${o.label}(@${o.domain})の設定を自動入力しました`,
  };
}

let autoOauthSwitched = false; // アドレスから自動で「Microsoft でログイン」に切り替えたか
function applyDomainPreset() {
  const email = $('#cfg-user').value.trim().toLowerCase();
  const domain = email.split('@')[1];
  const preset = DOMAIN_PRESETS[domain] || orgDomainPreset(domain);
  if (!preset) return;
  const curHost = $('#cfg-imap-host').value.trim();
  // 未入力か、別プリセットの値のときだけ上書き(手入力は尊重)
  if (curHost && !PRESET_HOSTS.has(curHost) && !(state.orgPresets || []).some((o) => o.imap.host === curHost)) return;
  $('#cfg-recv-type').value = preset.type;
  $('#pop3-hint').hidden = preset.type !== 'pop3';
  $('#cfg-imap-host').value = preset.imap[0];
  $('#cfg-imap-port').value = preset.imap[1];
  $('#cfg-imap-sec').value = preset.imap[2];
  $('#cfg-smtp-host').value = preset.smtp[0];
  $('#cfg-smtp-port').value = preset.smtp[1];
  $('#cfg-smtp-sec').value = preset.smtp[2];
  // Hotmail などは「Microsoft でログイン」しか使えないので、方式も切り替える。
  // その後で別のサービスのアドレスに直されたら、自動で切り替えた分は元(パスワード)に戻す
  if (preset.auth === 'oauth' && $('#cfg-auth').value !== 'oauth') {
    $('#cfg-auth').value = 'oauth';
    autoOauthSwitched = true;
  } else if (preset.auth !== 'oauth' && autoOauthSwitched && $('#cfg-auth').value === 'oauth') {
    $('#cfg-auth').value = 'password';
    autoOauthSwitched = false;
  }
  updateAuthUi(state.accounts.find((a) => a.id === $('#cfg-id').value));
  toast(preset.note);
}

$('#cfg-user').addEventListener('change', applyDomainPreset);
$('#cfg-user').addEventListener('blur', applyDomainPreset);
// 受信サーバーを手で変えたら、「Google / Microsoft でログイン」のどちらを出すかも合わせる
$('#cfg-imap-host').addEventListener('change', () => {
  if ($('#cfg-auth').value === 'oauth') updateAuthUi(state.accounts.find((a) => a.id === $('#cfg-id').value));
});

// ---- 組織(病院)のメールのかんたん設定: 頭の部分とパスワードだけ ----
let orgPreset = null;

// 「ようこそ」に、組織のメール用のボタンを出す(いちばん上)
function renderOrgButtons() {
  const box = $('#welcome-org');
  if (!box) return;
  box.innerHTML = '';
  for (const o of state.orgPresets || []) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'primary welcome-btn org-setup-btn';
    btn.textContent = `🏥 ${o.label}(@${o.domain})を設定`;
    btn.onclick = () => {
      $('#welcome-dialog').close();
      openOrgSetup(o);
    };
    box.appendChild(btn);
    const hint = document.createElement('p');
    hint.className = 'hint';
    hint.textContent = 'メールアドレスの頭の部分とパスワードを入れるだけで使えます。';
    box.appendChild(hint);
  }
  // 組織のメールがあるときは、そちらを主ボタンにする
  $('#welcome-easy').classList.toggle('primary', !(state.orgPresets || []).length);
}

function openOrgSetup(preset) {
  orgPreset = preset;
  $('#org-title').textContent = `🏥 ${preset.label}を設定`;
  $('#org-domain').textContent = `@${preset.domain}`;
  $('#org-local').value = '';
  $('#org-pass').value = '';
  $('#org-name').value = '';
  $('#org-error').textContent = '';
  $('#org-error-detail').hidden = true;
  $('#org-manual').hidden = !state.orgManual; // 説明書がある版(職員用)でだけ出す
  $('#org-dialog').showModal();
  $('#org-local').focus();
}

// 入力された「頭の部分」を整える(全角→半角、空白除去、小文字)。アドレス全体を入れてしまった場合も受け付ける
function orgLocalPart(input, domain) {
  let v = String(input || '').normalize('NFKC').replace(/\s+/g, '').toLowerCase();
  if (v.includes('@')) {
    const [local, dom] = v.split('@');
    if (dom && dom !== domain) throw new Error(`ここでは @${domain} のアドレスだけ設定できます(@ より前だけを入れてください)`);
    v = local;
  }
  if (!v) throw new Error('メールアドレスの頭の部分(@ より前)を入れてください');
  if (!/^[a-z0-9._+-]+$/.test(v)) throw new Error('メールアドレスの頭の部分は、半角の英数字と . _ - で入れてください');
  return v;
}

$('#org-form').onsubmit = async (e) => {
  e.preventDefault();
  const errEl = $('#org-error');
  const btn = $('#org-submit');
  $('#org-error-detail').hidden = true;
  let local;
  try {
    local = orgLocalPart($('#org-local').value, orgPreset.domain);
  } catch (err) {
    errEl.textContent = err.message;
    return;
  }
  const email = `${local}@${orgPreset.domain}`;
  $('#org-local').value = local;
  errEl.textContent = '接続を確かめています…';
  btn.disabled = true;
  try {
    const r = await api('/api/accounts', {
      method: 'POST',
      body: JSON.stringify({
        name: $('#org-name').value.trim() || email,
        email,
        user: email,
        pass: normalizePassword($('#org-pass').value),
        type: orgPreset.type || 'pop3',
        imap: orgPreset.imap,
        smtp: orgPreset.smtp,
      }),
    });
    $('#org-dialog').close();
    toast(`${email} を設定しました。メールを受信します`, { ms: 5000 });
    await reloadConfig();
    renderFolderPane();
    selectAccount(r.account.id);
  } catch (err) {
    const raw = String(err.message || err);
    errEl.textContent = /認証|拒否|auth|password|login/i.test(raw)
      ? 'メールアドレスの頭の部分か、パスワードが違うようです。もう一度確かめて入れ直してください(大文字と小文字、全角と半角の違いに注意)'
      : 'メールサーバーに接続できませんでした。インターネットにつながっているか確かめて、もう一度お試しください';
    $('#org-error-raw').textContent = raw;
    $('#org-error-detail').hidden = false;
  } finally {
    btn.disabled = false;
  }
};

// 初回セットアップ(ようこそ)
$('#welcome-easy').onclick = () => {
  $('#welcome-dialog').close();
  openSettings();
  $('#cfg-user').focus();
};
$('#welcome-import').onclick = () => {
  $('#welcome-dialog').close();
  $('#import-btn').click();
};

// ---- アカウント設定 ----

// 添付を開くアプリの設定と、この PC に入っているアプリの一覧を読み込む
function loadOpenWith() {
  return api('/api/open-with')
    .then((r) => {
      state.openWith = r.openWith || {};
      state.localClient = Boolean(r.localClient);
      state.openApps = r.apps || {};
      state.openChooser = Boolean(r.chooser);
    })
    .catch(() => {});
}

// この PC に入っている、PDF を開けるアプリ(本体が Windows に聞いた一覧)。選ぶだけで設定できるようにする
function openAppsFor(ext) {
  return ((state.openApps || {})[ext] || []).filter((a) => a && a.name && a.path);
}
function fillOpenWithForm() {
  const pdf = (state.openWith || {}).pdf || '';
  const sel = $('#open-pdf-mode');
  // 一覧のアプリを選択肢に入れる(「既定のアプリ」と「場所を自分で入力」のあいだ)
  sel.querySelectorAll('option[data-app]').forEach((o) => o.remove());
  const custom = sel.querySelector('option[value="custom"]');
  for (const a of openAppsFor('pdf')) {
    const o = document.createElement('option');
    o.value = a.path;
    o.dataset.app = '1';
    o.textContent = `${a.name} で開く`;
    o.title = a.path;
    sel.insertBefore(o, custom);
  }
  const listed = openAppsFor('pdf').some((a) => a.path === pdf);
  const mode = !pdf ? '' : pdf === 'default' ? 'default' : listed ? pdf : 'custom';
  $('#open-pdf-mode').value = mode;
  $('#open-pdf-path').value = mode === 'custom' ? pdf : '';
  $('#open-pdf-path-label').hidden = mode !== 'custom';
  // 別の端末(iPad など)から見ているときは、この設定は効かない
  $('#open-with-row').title = state.localClient
    ? ''
    : 'この設定は本体が動いているPCの画面でだけ使えます(別の端末からはダウンロードになります)';
}

$('#pwa-install-btn').onclick = () => {
  // アプリ窓からは通常のタブで開く(インストールは通常のタブからしかできない)
  window.open(`${location.origin}/?install=1`, '_blank');
};

$('#open-pdf-mode').onchange = () => {
  $('#open-pdf-path-label').hidden = $('#open-pdf-mode').value !== 'custom';
};

$('#open-with-save').onclick = async () => {
  const mode = $('#open-pdf-mode').value; // '' | 'default' | 'custom' | 一覧のアプリの場所
  const value = mode === 'custom' ? $('#open-pdf-path').value.trim() : mode;
  if (mode === 'custom' && !value) return toast('⚠️ アプリの場所(.exe のフルパス)を入れてください');
  try {
    const r = await api('/api/open-with', { method: 'POST', body: JSON.stringify({ pdf: value }) });
    state.openWith = r.openWith || {};
    toast(
      !state.openWith.pdf
        ? 'PDF はブラウザでダウンロードします'
        : state.openWith.pdf === 'default'
          ? 'PDF は既定のアプリで開きます'
          : `PDF は ${openAppsFor('pdf').find((a) => a.path === state.openWith.pdf)?.name || state.openWith.pdf} で開きます`
    );
    fillOpenWithForm();
  } catch (err) {
    toast(`⚠️ ${err.message}`);
  }
};

function openSettings(editId = null) {
  renderAccountList(editId);
  fillSettingsForm(editId ? state.accounts.find((a) => a.id === editId) : null);
  fillOpenWithForm();
  $('#diag-result').hidden = true;
  // 他の画面で変えた設定も拾えるよう、開くたびに読み直す
  loadOpenWith().then(fillOpenWithForm);
  $('#settings-error').textContent = '';
  $('#notify-toggle').checked = Boolean(state.ui.notify);
  reloadOauthCfg();
  api('/api/update-token')
    .then((r) => {
      $('#update-token-status').textContent = r.configured
        ? '✅ 設定済み(全PCに同期されます)。変える場合だけ入力してください'
        : '未設定です。自動更新ができない PC(インストーラーで入れた PC など)がある場合に入れてください';
    })
    .catch(() => {});
  const dlg = $('#settings-dialog');
  if (!dlg.open) dlg.showModal();
  api('/api/sync/status')
    .then(renderSyncStatus)
    .catch(() => {});
}

// 設定画面の「同期の状況」。他のPCの既読が届かないときに、
// どこで止まっているか(取り込めていない/送れていない/データが古い)が分かるようにする
function fmtSyncTime(ts) {
  if (!ts) return 'まだ';
  const d = new Date(ts);
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return sameDay ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

// 更新できない理由を、何をすればよいかの形で言い直す
const UPDATE_TOKEN_HINT = '「⚙️ アカウント設定」の「アプリの更新」に GitHub の読み取り用トークンを入れてください(全PC共通・1回だけ)';
let installerUpdateSupported = false; // このPCは、インストーラーを自動で取ってきて入れ直せるか(本体が知らせる)
function explainUpdateProblem(result, error) {
  if ((result === 'disabled' || result === 'no-git') && installerUpdateSupported) {
    return 'このPCには通常の更新の部品が入っていませんが、「今すぐ更新」を押すとアプリが自分でインストーラーを取ってきて入れ直します(画面を閉じて放置している間にも自動で行います。設定やメールはそのまま残ります)';
  }
  if (result === 'disabled' || result === 'no-git') {
    return 'このPCはインストーラーの古い版で入れたため、自動更新の仕組みが入っていません。GitHub のリリースから最新のインストーラーを 1 回だけ入れ直してください(設定やメールはそのまま残ります)';
  }
  if (/could not read Username|Authentication failed|terminal prompts disabled|Repository not found|returned error: 40[13]|Invalid username or password/i.test(String(error || ''))) {
    return `このPCには GitHub から更新を取る権限がありません(アプリの置き場所が非公開のため)。${UPDATE_TOKEN_HINT}`;
  }
  return error || result;
}

function renderSyncStatus(st) {
  const el = $('#sync-status');
  if (!el || !st) return;
  const lines = [];
  lines.push(
    `🔄 同期の状況(このPC: ${st.hostname || '?'} / v${st.version || '?'})` +
      ` — 取り込み: ${fmtSyncTime(st.lastPullAt)}、送信: ${fmtSyncTime(st.lastPushAt)}` +
      (st.lastPushSkipped ? '(変更なしのため省略)' : '')
  );
  if (st.pullRunning) {
    lines.push(
      `⏳ 取り込み中(${fmtSyncTime(st.pullStartedAt)} 開始、いまの段階: ${st.pullStage || '?'})` +
        (Date.now() - st.pullStartedAt > 60 * 1000 ? ' — 1分以上かかっています。この段階で止まっている可能性があります' : '')
    );
  }
  if (st.remote?.savedAt) {
    lines.push(
      `📦 サーバー上の同期データ: ${fmtSyncTime(st.remote.savedAt)} に ${st.remote.savedBy || '不明なPC'}` +
        `(v${st.remote.savedVersion || '?'})が保存` +
        (st.remote.via ? `(${st.remote.via} 経由)` : '')
    );
    if (st.remote.legacy) {
      lines.push(
        '⚠️ v1.14.12 より前の版のPCが同期しています。その版は新しい形式の同期データを読めず、' +
          '他のPCの既読やアドレス帳を取り込めません(消してしまうこともあります)。そのPCで MailApp を起動し直して更新してください'
      );
    }
  } else if (st.lastPullAt) {
    lines.push('📦 サーバー上に同期データが見つかりません(他のPCがまだ一度も保存していません)');
  }
  if (st.lastApplied) {
    const a = st.lastApplied;
    lines.push(
      `✅ 直近の取り込み: ` +
        (a.pop3 ? `既読・★・↩ ${a.pop3}件を反映` : '既読・★・↩の変更なし') +
        (a.pop3Pending ? `(未受信メール分 ${a.pop3Pending}件は受信時に反映)` : '')
    );
    for (const e of a.errors || []) lines.push(`⚠️ 一部取り込めませんでした: ${e}`);
  }
  for (const e of st.lastPullErrors || []) lines.push(`⚠️ 取り込みに失敗: ${e}`);
  if (st.lastPushError) lines.push(`⚠️ 送信に失敗: ${st.lastPushError}`);
  installerUpdateSupported = !!st.installerUpdate;
  // 時間のかかった処理の記録(動きが重いときに、どこで時間がかかっているかを確かめるため)
  const slow = (st.slow || []).slice(-8);
  if (slow.length) {
    lines.push('🐢 時間のかかった処理(新しいものが下):');
    for (const x of slow) {
      lines.push(
        x.kind === 'stall'
          ? `　${fmtSyncTime(x.at)} アプリが ${(x.ms / 1000).toFixed(1)} 秒応答できませんでした${x.what ? `: ${x.what}` : ''}`
          : x.kind === 'sync'
            ? `　${fmtSyncTime(x.at)} 　↳ 同期の内訳: ${x.what}`
            : `　${fmtSyncTime(x.at)} ${(x.ms / 1000).toFixed(1)} 秒: ${x.what}`
      );
    }
  }
  // 窓を開いた・開かなかった判断の記録(二重に開く不具合が起きたときに、原因を確かめるため)
  const winLog = (st.windowLog || []).slice(-6);
  if (winLog.length) {
    lines.push('🪟 画面を開いた記録(新しいものが下):');
    for (const l of winLog) {
      const m = l.match(/^(\S+) \[(\S+)[^\]]*\] (.*)$/);
      lines.push(m ? `　${fmtSyncTime(Date.parse(m[1]))} ${m[2]}: ${m[3]}` : `　${l}`);
    }
  }
  for (const c of st.legacyCleanups || []) {
    lines.push(`🧹 ${c.account}: 以前の版が残していた古い同期データ ${c.moved} 通を、ゴミ箱へ移しました(${fmtSyncTime(c.at)})`);
  }
  // POP3 のアカウント(病院のメールなど)が、PC 間の同期に使えているか
  for (const p of st.pop3Sync || []) {
    if (p.ok) lines.push(`🔗 ${p.email}: このメールサーバーは IMAP にも対応しているので、PC 間の同期に使っています(${p.host}:${p.port})`);
    else if (p.checkedAt) {
      lines.push(
        `ℹ️ ${p.email}: このメールサーバーには IMAP で入れなかったため、このアカウントだけでは PC 間で同期できません` +
          ((st.syncVia || []).length ? '(ほかのアカウント経由で同期しています)' : '(メールは各 PC に届きますが、既読・下書き・アドレス帳は PC ごとになります)')
      );
    }
  }
  if (st.update?.installer) {
    const ins = st.update.installer;
    const when = fmtSyncTime(ins.doneAt || ins.at);
    lines.push(
      ins.state === 'done'
        ? `🧰 インストーラーでの入れ直し(${when}): v${ins.from || '?'} → v${ins.version} に更新しました`
        : ins.state === 'failed'
          ? `⚠️ インストーラーでの入れ直し(${when})に失敗: ${ins.error || '理由不明'}(「今すぐ更新」でもう一度試せます)`
          : `🧰 インストーラーで v${ins.from || '?'} → v${ins.version} に入れ直しています(${when} 開始)`
    );
  }
  if (st.update?.startup) {
    const su = st.update.startup;
    const when = fmtSyncTime(su.at);
    lines.push(
      su.result === 'installing'
        ? `🚀 更新(${when}): インストーラーで v${su.from || '?'} → v${su.version} に入れ直しています`
        : su.result === 'updated'
        ? `🚀 起動時の更新確認(${when}): v${su.from || '?'} → v${su.version} に更新しました`
        : su.result === 'uptodate'
          ? `🚀 起動時の更新確認(${when}): 最新版でした(v${su.version})`
          : su.result === 'failed'
            ? `⚠️ 起動時の更新確認(${when})に失敗: ${explainUpdateProblem(su.result, su.error)}`
            : su.result === 'disabled'
              ? `⚠️ 起動時の更新確認(${when}): ${explainUpdateProblem('disabled')}`
              : `⚠️ 起動時の更新確認(${when}): ${explainUpdateProblem('no-git')}`
    );
  }
  if (st.update) {
    if (st.update.error) {
      lines.push(
        `⚠️ 更新の確認に失敗しました(${fmtSyncTime(st.update.checkedAt)}): ${explainUpdateProblem('failed', st.update.error)}` +
          ' — このPCから GitHub に接続できていません。ネットワークか Git の認証(非公開リポジトリのため必要)を確認してください。' +
          '確認できるまで自動更新は行われません'
      );
    } else if (st.update.available === true) {
      lines.push(
        `🆕 新しい版${st.update.availableVersion ? ` v${st.update.availableVersion}` : ''}があります(画面を閉じて 15 分たつか深夜 3〜5 時に自動で更新します)。__UPDATE_NOW__`
      );
    } else if (st.update.available === false && st.update.checkedAt) {
      lines.push(`✅ アプリは最新版です(確認: ${fmtSyncTime(st.update.checkedAt)}) __CHECK_NOW__`);
    } else {
      lines.push('🔄 更新の確認はまだです(起動から 10 分後、以後 1 時間ごとに確認します) __CHECK_NOW__');
    }
  }
  el.innerHTML = lines
    .map((l) =>
      escapeHtml(l)
        .replace(
          '__UPDATE_NOW__',
          '<button type="button" id="update-now-btn" title="いま更新して本体を立ち上げ直します(数十秒)">⬇ 今すぐ更新して立ち上げ直す</button>'
        )
        .replace(
          '__CHECK_NOW__',
          '<button type="button" id="update-check-btn" title="1時間ごとの確認を待たずに、いま新しい版があるか確かめます。あれば取り込んで立ち上げ直します">🔄 いま更新を確認する</button>'
        )
    )
    .join('<br>');
  for (const id of ['#update-now-btn', '#update-check-btn']) {
    const btn = el.querySelector(id);
    if (btn) btn.onclick = () => updateNow(btn);
  }
}

// 「今すぐ更新」: 監視役に頼み、版が変わったら画面を読み込み直す
let updatingNow = false;
async function updateNow(btn) {
  const label = btn.textContent; // 元の表示(終わったら戻す)。書き換える前に控える
  btn.disabled = true;
  btn.textContent = '⬇ 更新しています…';
  let before = '';
  try {
    before = (await api('/api/config')).version;
    await api('/api/update/now', { method: 'POST' });
  } catch (err) {
    toast(`⚠️ ${err.message}`);
    btn.disabled = false;
    btn.textContent = label;
    return;
  }
  updatingNow = true;
  toast('更新を確認しています…(新しい版があれば取り込んで立ち上げ直し、画面を読み込み直します)');
  const started = Date.now();
  const restore = () => {
    updatingNow = false;
    btn.disabled = false;
    btn.textContent = label;
    renderVersionLabel(); // (右下の版数: 確かめた結果(最新版 / 新しい版がある)で出し直す)
  };
  let updating = false; // 監視役が「更新した」と記録した(立ち上げ直し待ち)
  let installing = false; // 通常の更新ができず、インストーラーで入れ直している(数分かかる)
  const poll = setInterval(async () => {
    try {
      const v = (await api('/api/config')).version;
      if (v && v !== before) {
        clearInterval(poll);
        toast(`v${v} に更新しました。画面を読み込み直します`);
        setTimeout(() => location.reload(), 1200);
        return;
      }
      if (!updating) {
        // 監視役の記録(startup.manual)で結果を見分ける: 最新版/失敗ならここで終わる
        const st = await api('/api/sync/status');
        const su = st.update?.startup;
        const ins = st.update?.installer;
        if (!installing && ins && ins.at >= started - 10000 && (ins.state === 'downloading' || ins.state === 'installing')) {
          installing = true;
          btn.textContent = '⬇ 入れ直しています…';
          toast(`通常の更新ができないため、インストーラーで v${ins.version} に入れ直しています。数分で自動的に新しい版になります(このままお待ちください。設定やメールはそのまま残ります)`, { ms: 60000 });
        }
        if (su?.manual && su.at >= started - 10000) {
          if (su.result === 'updated' || su.result === 'installing') updating = true;
          else {
            clearInterval(poll);
            if (st.update) state.update = st.update;
            restore();
            if (st.update) renderSyncStatus(st);
            toast(su.result === 'uptodate' ? `✅ すでに最新版です(v${su.version})` : `⚠️ 更新できませんでした: ${explainUpdateProblem(su.result, su.error)}`, { ms: 12000 });
            return;
          }
        }
      }
    } catch {
      // 立ち上げ直し中は応答が無い。待つ
    }
    if (Date.now() - started > (installing ? 15 : 3) * 60 * 1000) {
      clearInterval(poll);
      restore();
      toast(
        installing
          ? '⚠️ 15分たっても入れ直しが終わりません。しばらくしてからもう一度「今すぐ更新」を押してください(設定画面の「同期の状況」に理由が出ます)'
          : '⚠️ 3分たっても版が変わりません。アプリのフォルダの mailapp-start.log を確認してください'
      );
    }
  }, 3000);
}

function renderAccountList(editId) {
  const list = $('#account-list');
  list.innerHTML = '';
  state.accounts.forEach((acc, i) => {
    const div = document.createElement('div');
    div.className = 'acc' + (acc.id === editId ? ' editing' : '');
    div.dataset.id = acc.id;
    div.innerHTML = `
      <span class="acc-order">
        <button type="button" class="order-up" title="表示順を上へ" ${i === 0 ? 'disabled' : ''}>▲</button>
        <button type="button" class="order-down" title="表示順を下へ" ${
          i === state.accounts.length - 1 ? 'disabled' : ''
        }>▼</button>
      </span>
      <span>👤 ${escapeHtml(acc.name || acc.email)}</span>
      <span class="mail">${escapeHtml(acc.email)}</span>
      ${acc.auth === 'oauth' ? `<span class="nopass" title="${oauthLabel(acc.oauthProvider)} でログイン(OAuth)">🔐 ${oauthLabel(acc.oauthProvider)}</span>` : ''}${acc.hasPass ? '' : acc.auth === 'oauth' ? `<span class="nopass">⚠️ ${oauthLabel(acc.oauthProvider)} でログインが必要</span>` : '<span class="nopass">🔑 パスワード未設定</span>'}`;
    div.onclick = () => openSettings(acc.id);
    div.querySelector('.order-up').onclick = (e) => {
      e.stopPropagation();
      moveAccount(acc.id, -1);
    };
    div.querySelector('.order-down').onclick = (e) => {
      e.stopPropagation();
      moveAccount(acc.id, 1);
    };
    list.appendChild(div);
  });
  const add = document.createElement('span');
  add.className = 'new-acc';
  add.textContent = '＋ 新しいアカウントを追加';
  add.onclick = () => openSettings(null);
  list.appendChild(add);
  // 組織(病院)のメール: 頭の部分とパスワードだけで追加(まだ設定していないときだけ出す)
  for (const o of state.orgPresets || []) {
    if (state.accounts.some((a) => (a.email || '').toLowerCase().endsWith(`@${o.domain}`))) continue;
    const orgAdd = document.createElement('span');
    orgAdd.className = 'new-acc acc-org-add';
    orgAdd.textContent = `🏥 ${o.label}をかんたん追加`;
    orgAdd.onclick = () => {
      $('#settings-dialog').close();
      openOrgSetup(o);
    };
    list.appendChild(orgAdd);
  }
  // 職員向けの説明書(設定を済ませたあとでも、ここからいつでも開ける)
  if (state.orgManual) {
    const manual = document.createElement('a');
    manual.className = 'new-acc acc-manual';
    manual.href = '/staff-manual.pdf';
    manual.target = '_blank';
    manual.rel = 'noopener';
    manual.textContent = '📖 説明書(PDF)';
    list.appendChild(manual);
  }
}

// アカウントの表示順を1つ上/下へ動かす(左のフォルダ一覧にも反映され、他のPCへも同期)
async function moveAccount(id, delta) {
  const ids = state.accounts.map((a) => a.id);
  const i = ids.indexOf(id);
  const j = i + delta;
  if (i < 0 || j < 0 || j >= ids.length) return;
  [ids[i], ids[j]] = [ids[j], ids[i]];
  try {
    await api('/api/accounts/order', { method: 'POST', body: JSON.stringify({ ids }) });
    await reloadConfig(); // 左ペインも新しい並びで描き直す
    renderAccountList($('#cfg-id').value || null);
  } catch (err) {
    toast(`⚠️ ${err.message}`);
  }
}

function fillSettingsForm(acc) {
  autoOauthSwitched = false;
  $('#cfg-id').value = acc?.id || '';
  $('#cfg-name').value = acc?.name || '';
  $('#cfg-user').value = acc?.user || '';
  $('#cfg-pass').value = '';
  $('#cfg-auth').value = acc?.auth === 'oauth' ? 'oauth' : 'password';
  updateAuthUi(acc);
  $('#cfg-recv-type').value = acc?.type || 'imap';
  $('#pop3-hint').hidden = (acc?.type || 'imap') !== 'pop3';
  $('#cfg-imap-host').value = acc?.imap.host || '';
  $('#cfg-imap-port').value = acc?.imap.port || 993;
  $('#cfg-imap-sec').value = acc && acc.imap.secure === false ? 'plain' : 'ssl';
  $('#cfg-smtp-host').value = acc?.smtp.host || '';
  $('#cfg-smtp-port').value = acc?.smtp.port || 465;
  $('#cfg-smtp-sec').value = acc && acc.smtp.secure === false ? 'plain' : 'ssl';
  $('#cfg-signature').value = acc?.signature || '';
  $('#cfg-avatar-color').value = acc?.avatarColor || '#1373d9';
  $('#cfg-avatar-text').value = acc?.avatarText || '';
  updateAvatarPreview(acc);
  $('#account-delete-btn').hidden = !acc;
}

function updateAvatarPreview(acc) {
  const preview = $('#cfg-avatar-preview');
  const text =
    $('#cfg-avatar-text').value.trim() ||
    ((acc?.name || acc?.email || $('#cfg-name').value || '?')[0] || '?').toUpperCase();
  preview.textContent = text;
  preview.style.background = $('#cfg-avatar-color').value;
  preview.classList.toggle('avatar-multi', text.length > 1);
}
$('#cfg-avatar-color').oninput = () => updateAvatarPreview();
$('#cfg-avatar-text').oninput = () => updateAvatarPreview();

// ---- アプリの更新用トークン ----
$('#update-token-save').onclick = async () => {
  const btn = $('#update-token-save');
  btn.disabled = true;
  try {
    await api('/api/update-token', { method: 'POST', body: JSON.stringify({ token: $('#update-token').value.trim() }) });
    $('#update-token').value = '';
    $('#update-token-status').textContent = '✅ 設定済み(全PCに同期されます)。変える場合だけ入力してください';
    toast('更新用トークンを保存しました。全PCに届き、自動更新ができるようになります');
  } catch (err) {
    toast(`⚠️ ${err.message}`, { ms: 8000 });
  } finally {
    btn.disabled = false;
  }
};

// ---- Google でログイン(OAuth) ----
// 認証方式の切り替えに合わせて、パスワード欄と「Google でログイン」の表示を切り替える
const oauthLabel = (provider) => (provider === 'microsoft' ? 'Microsoft' : 'Google');
// 設定画面の入力から、どちらでログインするか(受信サーバーかメールアドレスの @ の後ろで決める)
function formOauthProvider() {
  if (MS_HOST_RE.test($('#cfg-imap-host').value.trim())) return 'microsoft';
  if ($('#cfg-imap-host').value.trim()) return 'google';
  const domain = ($('#cfg-user').value.trim().toLowerCase().split('@')[1] || '');
  return MS_DOMAINS.includes(domain) ? 'microsoft' : 'google';
}
// 保存済みでログインも済んでいればその相手、そうでなければ入力中の内容から
function settingsOauthProvider(acc) {
  if (acc?.auth === 'oauth' && acc.hasPass && acc.oauthProvider) return acc.oauthProvider;
  return formOauthProvider();
}
function updateAuthUi(acc) {
  const oauth = $('#cfg-auth').value === 'oauth';
  $('#cfg-pass-label').hidden = oauth;
  $('#oauth-block').hidden = !oauth;
  const provider = settingsOauthProvider(acc);
  const label = oauthLabel(provider);
  const st = $('#oauth-status');
  const loggedIn = acc?.auth === 'oauth' && acc?.hasPass;
  st.textContent = loggedIn
    ? `✅ ${label} でログイン済み(${acc.oauthEmail || acc.email})。${provider === 'microsoft' ? 'パスワード' : 'アプリパスワード'}は不要です`
    : acc?.auth === 'oauth'
      ? `⚠️ まだログインしていません。「${label} でログイン」を押してください`
      : provider === 'microsoft'
        ? 'Hotmail・Outlook.com は、ブラウザで Microsoft にログインして許可する方式で使います(パスワードはこのアプリに入れません)。「Microsoft でログイン」を押すと手続きが始まります'
        : 'アプリパスワードの代わりに、ブラウザで Google にログインして許可する方式です。「Google でログイン」を押すと手続きが始まります';
  st.classList.toggle('ok', Boolean(loggedIn));
  $('#oauth-login-btn').textContent = loggedIn ? `🔐 ${label} でログインし直す` : `🔐 ${label} でログイン`;
  $('#oauth-login-btn').classList.toggle('oauth-primary', !loggedIn); // ※ 'primary' は使わない(フォームの送信ボタンと紛れる)
  $('#oauth-revert-btn').hidden = acc?.auth !== 'oauth';
  renderOauthClient();
}
// 「Google でログイン」は Google のアカウント専用。独自ドメイン(Google Workspace)のアドレスは
// ドメインからサーバーを決められないので、受信/送信サーバーの欄が空なら Gmail の設定を入れる
// (Microsoft のときは Outlook.com / Microsoft 365 の設定)
function fillGoogleServersIfEmpty(provider = 'google') {
  if ($('#cfg-imap-host').value.trim() && $('#cfg-smtp-host').value.trim()) return false;
  const g = DOMAIN_PRESETS[provider === 'microsoft' ? 'outlook.com' : 'gmail.com'];
  $('#cfg-recv-type').value = 'imap';
  $('#pop3-hint').hidden = true;
  $('#cfg-imap-host').value = g.imap[0];
  $('#cfg-imap-port').value = g.imap[1];
  $('#cfg-imap-sec').value = g.imap[2];
  $('#cfg-smtp-host').value = g.smtp[0];
  $('#cfg-smtp-port').value = g.smtp[1];
  $('#cfg-smtp-sec').value = g.smtp[2];
  return true;
}
// 設定画面のエラーは欄のいちばん下に出る。画面の外で気づけないことがあるので、通知にも出して見える位置へ寄せる
function showSettingsError(message) {
  const el = $('#settings-error');
  el.textContent = message;
  if (message) {
    el.scrollIntoView({ block: 'nearest' });
    toast(`⚠️ ${message}`, { ms: 8000 });
  }
}
$('#cfg-auth').onchange = () => {
  const provider = formOauthProvider();
  if ($('#cfg-auth').value === 'oauth' && $('#cfg-user').value.trim() && fillGoogleServersIfEmpty(provider)) {
    toast(provider === 'microsoft' ? 'Hotmail / Outlook.com のサーバー設定を自動入力しました' : 'Google(Gmail)のサーバー設定を自動入力しました');
  }
  updateAuthUi(state.accounts.find((a) => a.id === $('#cfg-id').value));
};

function renderOauthClient() {
  const provider = settingsOauthProvider(state.accounts.find((a) => a.id === $('#cfg-id').value));
  const c = state.oauthCfg || {};
  $('#oauth-client-details').hidden = provider === 'microsoft';
  $('#oauth-client-status').textContent = c.configured
    ? `✅ 設定済み(クライアント ID: ${c.clientId.slice(0, 12)}…)。全PCに同期されます`
    : '⚠️ 未設定です。最初の 1 回だけ、下の手順で作ったクライアント ID とシークレットを入れてください';
  $('#oauth-client-details').open = !c.configured && $('#cfg-auth').value === 'oauth' && provider === 'google';
  $('#oauth-redirect-uri').textContent = c.redirectUri || '';
  if (c.configured && !$('#oauth-client-id').value) $('#oauth-client-id').value = c.clientId || '';
  const m = state.msOauthCfg || {};
  $('#ms-client-details').hidden = provider !== 'microsoft';
  $('#ms-client-status').textContent = !m.configured
    ? '⚠️ まだ登録がありません。最初の 1 回だけ、下の手順で作ったアプリケーション ID を入れてください'
    : m.builtIn
      ? '✅ アプリに組み込みの登録を使います(ここは空欄のままで大丈夫です)'
      : `✅ 設定済み(ID: ${m.clientId.slice(0, 8)}…)。全PCに同期されます。空欄で保存すると組み込みの登録に戻します`;
  $('#ms-client-details').open = !m.configured && $('#cfg-auth').value === 'oauth' && provider === 'microsoft';
  $('#ms-redirect-uri').textContent = String(m.redirectUri || '').replace(/:\d+\//, '/');
  if (m.configured && !m.builtIn && !$('#ms-client-id').value) $('#ms-client-id').value = m.clientId || '';
}

async function reloadOauthCfg() {
  const [g, m] = await Promise.all([api('/api/oauth/google').catch(() => null), api('/api/oauth/microsoft').catch(() => null)]);
  state.oauthCfg = g;
  state.msOauthCfg = m;
  renderOauthClient();
}

$('#ms-client-save').onclick = async () => {
  try {
    await api('/api/oauth/microsoft', { method: 'POST', body: JSON.stringify({ clientId: $('#ms-client-id').value.trim() }) });
    toast('Microsoft のアプリ登録を保存しました(他のPCにも同期されます)');
    if (!$('#ms-client-id').value.trim()) $('#ms-client-id').value = '';
    await reloadOauthCfg();
  } catch (err) {
    toast(`⚠️ ${err.message}`, { ms: 6000 });
  }
};

$('#oauth-client-save').onclick = async () => {
  try {
    await api('/api/oauth/google', {
      method: 'POST',
      body: JSON.stringify({ clientId: $('#oauth-client-id').value.trim(), clientSecret: $('#oauth-client-secret').value.trim() }),
    });
    $('#oauth-client-secret').value = '';
    toast('Google のクライアント設定を保存しました(他のPCにも同期されます)');
    await reloadOauthCfg();
  } catch (err) {
    toast(`⚠️ ${err.message}`, { ms: 5000 });
  }
};

// 「Google でログイン」: 必要ならアカウントを先に保存し、ブラウザの別窓で Google の許可画面を開く。
// 許可が済むと本体が更新トークンを保存するので、それを待って画面を更新する
let oauthLoginRunning = false;
let oauthWindow = null; // 開いている Google のログイン画面
async function startOauthLogin(accId, { fromSettings = true, provider: given } = {}) {
  const accNow = state.accounts.find((a) => a.id === accId);
  const provider = given || (fromSettings ? settingsOauthProvider(accNow) : accNow?.oauthProvider) || 'google';
  const label = oauthLabel(provider);
  if (oauthLoginRunning) {
    // すでにログイン画面を開いている。黙って何もしないと「押しても動かない」ように見えるので、
    // その画面を前に出す。閉じられていたら、待たずにやり直せるようにする
    if (oauthWindow && !oauthWindow.closed) {
      oauthWindow.focus();
      toast(`${label} のログイン画面がすでに開いています(別の窓)。そちらで続けてください`, { ms: 6000 });
      return;
    }
    oauthLoginRunning = false;
  }
  if (!state.oauthCfg || !state.msOauthCfg) await reloadOauthCfg();
  const cfgNow = provider === 'microsoft' ? state.msOauthCfg : state.oauthCfg;
  if (!cfgNow?.configured) {
    if (fromSettings) {
      $('#cfg-auth').value = 'oauth';
      updateAuthUi(accNow);
      const det = provider === 'microsoft' ? '#ms-client-details' : '#oauth-client-details';
      $(det).open = true;
      $(provider === 'microsoft' ? '#ms-client-id' : '#oauth-client-id').focus();
    }
    toast(
      provider === 'microsoft'
        ? '先に「Microsoft のアプリ登録」(アプリケーション ID)を入れてください'
        : '先に「Google Cloud のクライアント設定」(クライアント ID とシークレット)を入れてください',
      { ms: 6000 }
    );
    return;
  }
  let id = accId;
  if (!id) {
    // 新規アカウント: ログイン待ちの状態で先に保存する(メールアドレスとサーバーが必要)
    if (!$('#cfg-user').value.trim()) {
      showSettingsError(`メールアドレスを入力してから「${label} でログイン」を押してください`);
      $('#cfg-user').focus();
      return;
    }
    fillGoogleServersIfEmpty(provider); // 独自ドメインのアカウントでも、サーバーの入力なしで進める
    const payload = { ...settingsFormPayload(), auth: 'oauth', pass: '', oauthProvider: provider };
    try {
      const r = await api('/api/accounts', { method: 'POST', body: JSON.stringify(payload) });
      id = r.account.id;
      await reloadConfig();
      renderAccountList(id);
      $('#cfg-id').value = id;
    } catch (err) {
      showSettingsError(err.message);
      return;
    }
  }
  const acc = state.accounts.find((a) => a.id === id);
  const w = window.open(`/api/oauth/${provider}/start?account=${encodeURIComponent(id)}`, 'mailapp-oauth', 'width=560,height=720');
  if (!w) {
    toast('⚠️ ポップアップがブロックされました。許可してからもう一度押してください', { ms: 6000 });
    return;
  }
  oauthLoginRunning = true;
  oauthWindow = w;
  toast(`${label} の画面で ${acc?.email || ''} を選んで許可してください。終わるとここに戻ります`, { ms: 8000 });
  const started = Date.now();
  const before = acc ? `${acc.auth}:${acc.hasPass}:${acc.oauthEmail || ''}` : '';
  const poll = setInterval(async () => {
    try {
      const cfg = await api('/api/config');
      const now = (cfg.accounts || []).find((a) => a.id === id);
      const sig = now ? `${now.auth}:${now.hasPass}:${now.oauthEmail || ''}` : '';
      if (now && now.auth === 'oauth' && now.hasPass && sig !== before) {
        clearInterval(poll);
        oauthLoginRunning = false;
        state.accounts = cfg.accounts;
        toast(`✅ ${now.email} で ${oauthLabel(now.oauthProvider)} にログインしました`);
        if ($('#settings-dialog').open) {
          renderAccountList(id);
          fillSettingsForm(now);
          $('#settings-error').textContent = '';
        }
        if ($('#password-dialog').open) $('#password-dialog').close();
        renderFolderPane();
        if (!state.accountId) selectAccount(id);
        pullSharedSettings();
        return;
      }
    } catch {}
    if (Date.now() - started > 5 * 60 * 1000 || (w.closed && Date.now() - started > 15 * 1000)) {
      clearInterval(poll);
      oauthLoginRunning = false;
    }
  }, 2000);
}
$('#oauth-login-btn').onclick = () => startOauthLogin($('#cfg-id').value || null);
$('#oauth-revert-btn').onclick = async () => {
  const id = $('#cfg-id').value;
  if (!id || !confirm('パスワード(アプリパスワード)方式に戻しますか? 戻した後はパスワードの入力が必要です(Hotmail・Outlook.com はパスワードでは接続できません)')) return;
  try {
    await api(`/api/accounts/${id}/auth-method`, { method: 'POST', body: JSON.stringify({ auth: 'password' }) });
    await reloadConfig();
    renderAccountList(id);
    fillSettingsForm(state.accounts.find((a) => a.id === id));
    toast('パスワード方式に戻しました。パスワードを入れて保存してください');
  } catch (err) {
    toast(`⚠️ ${err.message}`, { ms: 5000 });
  }
};
$('#password-oauth-btn').onclick = () => {
  if (passwordDialogAccount) startOauthLogin(passwordDialogAccount.id, { fromSettings: false, provider: $('#password-oauth-btn').dataset.provider || 'google' });
};

// 設定画面の入力内容(アカウント1件分)。保存と診断で共通
function settingsFormPayload() {
  const user = $('#cfg-user').value.trim();
  return {
    id: $('#cfg-id').value || undefined,
    name: $('#cfg-name').value.trim(),
    email: user,
    user,
    type: $('#cfg-recv-type').value,
    auth: $('#cfg-auth').value === 'oauth' ? 'oauth' : 'password',
    ...($('#cfg-auth').value === 'oauth' ? { oauthProvider: formOauthProvider() } : {}),
    pass: $('#cfg-auth').value === 'oauth' ? '' : $('#cfg-pass').value ? normalizePassword($('#cfg-pass').value) : '',
    signature: $('#cfg-signature').value.trim(),
    avatarColor: $('#cfg-avatar-color').value,
    avatarText: $('#cfg-avatar-text').value.trim(),
    imap: {
      host: $('#cfg-imap-host').value.trim(),
      port: $('#cfg-imap-port').value,
      secure: $('#cfg-imap-sec').value === 'ssl',
    },
    smtp: {
      host: $('#cfg-smtp-host').value.trim(),
      port: $('#cfg-smtp-port').value,
      secure: $('#cfg-smtp-sec').value === 'ssl',
    },
  };
}

// 接続の自動診断: 結果(どの段階で何が返ったか)と、原因・対処をその場に出す
async function runDiagnosis() {
  const box = $('#diag-result');
  box.hidden = false;
  box.innerHTML = '<h3>🩺 接続を診断しています…</h3><p class="hint">名前解決 → 接続 → ログイン → 送信サーバー の順に調べます(最長 1 分ほど)</p>';
  try {
    const r = await api('/api/accounts/diagnose', { method: 'POST', body: JSON.stringify(settingsFormPayload()) });
    renderDiagnosis(r);
    return r;
  } catch (err) {
    box.innerHTML = `<h3>🩺 診断できませんでした</h3><p class="error">${escapeHtml(err.message)}</p>`;
    return null;
  }
}

function renderDiagnosis(r) {
  const box = $('#diag-result');
  const checks = (r.checks || [])
    .map(
      (c) =>
        `<li>${c.ok ? '✅' : '❌'} ${escapeHtml(c.name)}${c.detail ? `<span class="detail">${escapeHtml(c.detail)}</span>` : ''}</li>`
    )
    .join('');
  const v = r.verdict || { title: '', steps: [], severity: 'error' };
  box.innerHTML =
    `<h3>🩺 診断結果</h3><ul class="checks">${checks}</ul>` +
    `<div class="verdict ${escapeHtml(v.severity || 'error')}"><strong>${escapeHtml(v.title)}</strong>` +
    (v.steps?.length ? `<ol>${v.steps.map((st) => `<li>${escapeHtml(st)}</li>`).join('')}</ol>` : '') +
    `</div>`;
}

$('#diag-btn').onclick = () => runDiagnosis();

$('#settings-form').onsubmit = async (e) => {
  e.preventDefault();
  const errEl = $('#settings-error');
  errEl.textContent = '接続テスト中…';
  $('#diag-result').hidden = true;
  try {
    await api('/api/accounts', { method: 'POST', body: JSON.stringify(settingsFormPayload()) });
    $('#settings-dialog').close();
    toast('アカウントを保存しました');
    await reloadConfig();
    if (!state.folders.length && state.accountId) selectAccount(state.accountId);
    pullSharedSettings(); // かんたん設定・新規登録の直後に共有設定を取り込む
  } catch (err) {
    errEl.textContent = err.message;
    // 接続・認証で失敗したら、その場で自動診断して原因と対処を示す
    if (/接続できませんでした|認証に失敗|Command failed|ECONN|ENOTFOUND|timeout|タイムアウト/i.test(err.message)) {
      runDiagnosis();
    }
  }
};

// 受信方式・接続の保護に応じて標準ポートを自動補完(手入力済みの値は変えない)
function autoFillRecvPort() {
  const defaults = { imap: { ssl: 993, plain: 143 }, pop3: { ssl: 995, plain: 110 } };
  const cur = Number($('#cfg-imap-port').value);
  if (![993, 143, 995, 110, 0].includes(cur || 0)) return; // カスタム値は尊重
  $('#cfg-imap-port').value =
    defaults[$('#cfg-recv-type').value][$('#cfg-imap-sec').value];
}
$('#cfg-recv-type').onchange = () => {
  $('#pop3-hint').hidden = $('#cfg-recv-type').value !== 'pop3';
  autoFillRecvPort();
};
$('#cfg-imap-sec').onchange = autoFillRecvPort;

// 今すぐ同期(他のPCの設定を待たずに取り込む/送り出す)
$('#sync-now-btn').onclick = async () => {
  const btn = $('#sync-now-btn');
  btn.disabled = true;
  btn.textContent = '🔄 同期中…';
  try {
    const r = await api('/api/sync/now', { method: 'POST' });
    await reloadConfig();
    await reloadContacts();
    await reloadAiConfig();
    renderAccountList($('#cfg-id').value || null);
    if (r.status) renderSyncStatus(r.status);
    const via = (r.via || []).join(', ');
    toast(
      (r.pulled
        ? '同期しました(サーバーから更新を取り込みました)'
        : '同期しました(このPCが最新です)') + (via ? `\n経由: ${via}` : '')
    );
    if (r.errors?.length) toast(`⚠️ 一部のアカウントで同期できませんでした: ${r.errors[0]}`);
  } catch (err) {
    toast(`⚠️ ${err.message}`);
  } finally {
    btn.disabled = false;
    btn.textContent = '🔄 今すぐ同期';
  }
};

$('#account-delete-btn').onclick = async () => {
  const id = $('#cfg-id').value;
  if (!id) return;
  if (!confirm('このアカウントを削除しますか?(サーバー上のメールは消えません)')) return;
  await api(`/api/accounts/${id}`, { method: 'DELETE' });
  toast('アカウントを削除しました');
  await reloadConfig();
  openSettings();
};

// ---- パスワード入力(インポート直後) ----

let passwordDialogAccount = null;

function openPasswordDialog(acc) {
  passwordDialogAccount = acc;
  $('#password-account-label').textContent = acc.email;
  $('#password-input').value = '';
  $('#password-error').textContent = '';
  const ms = (acc.auth === 'oauth' && acc.oauthProvider === 'microsoft') || MS_HOST_RE.test(acc.imap?.host || '');
  const google = !ms && (acc.auth === 'oauth' || /gmail\.com|googlemail\.com|google\.com$/i.test(acc.imap?.host || ''));
  $('#password-oauth-row').hidden = !google && !ms;
  $('#password-oauth-btn').textContent = ms ? '🔐 Microsoft でログイン(Hotmail・Outlook.com はこちら)' : '🔐 Google でログイン(アプリパスワード不要)';
  $('#password-oauth-btn').dataset.provider = ms ? 'microsoft' : 'google';
  $('#password-dialog').showModal();
}

// アカウントが使えるようになった直後に、共有設定(アドレス帳・署名・
// 他のアカウント定義など)をサーバーから取り込む。5分の定期同期を待たない
async function pullSharedSettings() {
  try {
    const r = await api('/api/sync/now', { method: 'POST' });
    await reloadConfig();
    await reloadContacts();
    await reloadAiConfig();
    refreshBadges();
    if (state.view === 'abook') renderContacts();
    if (r.pulled) toast('他のPCの設定(アドレス帳・アカウント)を取り込みました');
  } catch {}
}

$('#password-form').onsubmit = async (e) => {
  e.preventDefault();
  const errEl = $('#password-error');
  errEl.textContent = '接続テスト中…';
  try {
    await api(`/api/accounts/${passwordDialogAccount.id}/password`, {
      method: 'POST',
      body: JSON.stringify({ pass: normalizePassword($('#password-input').value) }),
    });
    $('#password-dialog').close();
    toast('パスワードを保存しました');
    await reloadConfig();
    selectAccount(passwordDialogAccount.id);
    pullSharedSettings(); // 初ログイン直後にアドレス帳などを取り込む
  } catch (err) {
    errEl.textContent = err.message;
  }
};

// ---- アドレス帳 ----

async function reloadContacts() {
  state.contacts = await api('/api/contacts');
  if (state.view === 'abook') renderContacts();
  // 一覧の「通信相手」は登録名で表示しているので、登録・変更をすぐ反映する
  if (state.loadedMessages?.length) renderList();
}

// アドレス帳のグループ名一覧
function abookGroups() {
  const counts = {};
  for (const c of state.contacts) {
    for (const t of c.tags || []) counts[t] = (counts[t] || 0) + 1;
  }
  return { counts, groups: Object.keys(counts).sort((a, b) => a.localeCompare(b, 'ja')) };
}

// サイドバー(「個別」タブ: 全連絡先/未分類、「グループ」タブ: グループ一覧+新規作成)
function renderAbookSidebar() {
  $('#abook-tab-contacts').classList.toggle('active', state.abookTab === 'contacts');
  $('#abook-tab-groups').classList.toggle('active', state.abookTab === 'groups');
  const side = $('#abook-side-boxes');
  side.innerHTML = '';
  const { counts, groups } = abookGroups();
  let untagged = 0;
  for (const c of state.contacts) if (!c.tags?.length) untagged++;

  const addBox = (label, value, count, mailable) => {
    const div = document.createElement('div');
    div.className = 'box' + (state.abookGroup === value ? ' active' : '');
    div.dataset.group = value ?? '';
    const groupBtns = mailable
      ? `<button class="group-edit" title="グループ名・メンバーを編集">✏️</button>
         <button class="group-mail" title="このグループ全員にメールを作成">✉️</button>`
      : '';
    div.innerHTML = `<span class="label">${escapeHtml(label)}</span><span class="count">${count}</span>${groupBtns}`;
    div.onclick = (e) => {
      if (e.target.closest('button')) return;
      state.abookGroup = value;
      state.selectedContacts.clear();
      renderContacts();
    };
    const mailBtn = div.querySelector('.group-mail');
    if (mailBtn) {
      mailBtn.onclick = () => {
        const members = state.contacts.filter((c) => c.tags?.includes(value));
        switchView('mail');
        openCompose({ to: members.map((c) => c.email).join(', ') });
      };
    }
    const editBtn = div.querySelector('.group-edit');
    if (editBtn) editBtn.onclick = () => openGroupDialog(value);
    side.appendChild(div);
  };

  if (state.abookTab === 'contacts') {
    addBox('📇 すべての連絡先', null, state.contacts.length, false);
    if (untagged > 0 && groups.length) addBox('未分類', '__none', untagged, false);
  } else {
    for (const g of groups) addBox(`🏷️ ${g}`, g, counts[g], true);
    if (!groups.length) {
      const p = document.createElement('p');
      p.className = 'hint';
      p.textContent = 'グループはまだありません。';
      side.appendChild(p);
    }
    const add = document.createElement('div');
    add.className = 'box new-group';
    add.innerHTML = `<span class="label">➕ 新しいグループ</span>`;
    add.onclick = () => openGroupDialog(null);
    side.appendChild(add);
  }
}

// アドレス帳のタブ切り替え
function switchAbookTab(tab) {
  state.abookTab = tab;
  state.selectedContacts.clear();
  if (tab === 'contacts') {
    state.abookGroup = null;
  } else {
    const { groups } = abookGroups();
    // グループタブでは最初のグループを自動選択
    state.abookGroup = groups.includes(state.abookGroup) ? state.abookGroup : groups[0] || null;
  }
  renderContacts();
}

$('#abook-tab-contacts').onclick = () => switchAbookTab('contacts');
$('#abook-tab-groups').onclick = () => switchAbookTab('groups');

// 検索は氏名・アドレスだけでなく、メモやグループ名も対象にする
// (勤務先名など、氏名を思い出せないときの手がかりで探せるように)
function contactSearchText(c) {
  return [c.name, c.email, c.memo, ...(c.tags || [])]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

function contactMatchesFilter(c) {
  const q = $('#contact-search').value.trim().toLowerCase();
  if (q && !contactSearchText(c).includes(q)) {
    return false;
  }
  if (state.abookGroup === '__none') return !c.tags?.length;
  if (state.abookGroup) return c.tags?.includes(state.abookGroup);
  return true;
}

function renderContacts() {
  renderAbookSidebar();
  renderGroupAddbar();
  const tbody = $('#contact-items');
  tbody.innerHTML = '';
  state.selectedContacts = new Set(
    [...state.selectedContacts].filter((id) => state.contacts.some((c) => c.id === id))
  );
  const inGroupView =
    state.abookTab === 'groups' && state.abookGroup && state.abookGroup !== '__none';
  const filtered =
    state.abookTab === 'groups' && !state.abookGroup
      ? []
      : state.contacts.filter(contactMatchesFilter);
  state.filteredContacts = filtered;
  if (!filtered.length) {
    tbody.innerHTML =
      state.abookTab === 'groups'
        ? `<tr><td colspan="5" class="dim">${
            state.abookGroup
              ? 'このグループにはまだメンバーがいません。上の欄から追加できます。'
              : '左でグループを選ぶか、「➕ 新しいグループ」で作成してください。'
          }</td></tr>`
        : '<tr><td colspan="5" class="dim">連絡先がありません。「インポート」から Thunderbird のアドレス帳を取り込めます。</td></tr>';
  }
  for (const c of filtered) {
    const tr = document.createElement('tr');
    tr.dataset.contactId = c.id;
    const tagChips = (c.tags || [])
      .map((t) => `<span class="tag-chip">${escapeHtml(t)}</span>`)
      .join('');
    tr.innerHTML = `
      <td class="sel"><input type="checkbox" ${
        state.selectedContacts.has(c.id) ? 'checked' : ''
      }></td>
      <td>${
        c.photo ? `<img class="contact-photo" src="${c.photo}" alt="">` : ''
      }${escapeHtml(c.name)}${
        c.memo ? `<div class="contact-memo">${escapeHtml(c.memo)}</div>` : ''
      }</td>
      <td class="dim">${escapeHtml(c.email)}</td>
      <td class="tags">${tagChips}</td>
      <td class="actions">
        <button title="メールを作成">✉️</button>
        ${
          inGroupView
            ? '<button class="group-remove" title="このグループから外す(連絡先は残ります)">➖</button>'
            : ''
        }
        <button class="contact-del" title="削除">🗑️</button>
      </td>`;
    const checkbox = tr.querySelector('input[type="checkbox"]');
    checkbox.onchange = () => {
      if (checkbox.checked) state.selectedContacts.add(c.id);
      else state.selectedContacts.delete(c.id);
      updateBulkbar();
    };
    const mailBtn = tr.querySelector('.actions button');
    const delBtn = tr.querySelector('.actions .contact-del');
    mailBtn.onclick = (e) => {
      e.stopPropagation();
      switchView('mail');
      openCompose({ to: c.email });
    };
    const removeBtn = tr.querySelector('.actions .group-remove');
    if (removeBtn) {
      removeBtn.onclick = async (e) => {
        e.stopPropagation();
        await api('/api/contacts/bulk', {
          method: 'POST',
          body: JSON.stringify({ action: 'tag-remove', ids: [c.id], tag: state.abookGroup }),
        });
        await reloadContacts();
        toast(`「${c.name}」をグループから外しました`);
      };
    }
    delBtn.onclick = async (e) => {
      e.stopPropagation();
      if (!confirm(`「${c.name}」を削除しますか?`)) return;
      await api(`/api/contacts/${c.id}`, { method: 'DELETE' });
      await reloadContacts();
      toast('連絡先を削除しました');
    };
    // 行クリックで編集(ボタン・チェックボックスを除く)
    tr.onclick = (e) => {
      if (e.target.closest('button, input')) return;
      openContactDialog(c);
    };
    tbody.appendChild(tr);
  }
  updateBulkbar();
  const groupLabel =
    state.abookGroup === '__none' ? '未分類' : state.abookGroup || 'すべて';
  setStatus(`アドレス帳 (${groupLabel}): ${filtered.length} 件`);
}

// グループタブ上部のバー(メンバー追加・一斉メール・グループ編集)
function renderGroupAddbar() {
  const bar = $('#group-addbar');
  const show =
    state.abookTab === 'groups' && state.abookGroup && state.abookGroup !== '__none';
  bar.hidden = !show;
  if (!show) return;
  const members = state.contacts.filter((c) => c.tags?.includes(state.abookGroup));
  $('#group-addbar-label').textContent = `🏷️ ${state.abookGroup} (${members.length}人)`;
  // 追加候補 = まだメンバーでない連絡先
  const list = $('#group-add-list');
  list.innerHTML = '';
  for (const c of state.contacts) {
    if (c.tags?.includes(state.abookGroup)) continue;
    const opt = document.createElement('option');
    opt.value = `${c.name} <${c.email}>`;
    list.appendChild(opt);
  }
  $('#group-add-input').value = '';
}

async function groupAddMember() {
  const raw = $('#group-add-input').value.trim();
  if (!raw) return toast('追加する連絡先を入力してください');
  const email = extractEmail(raw).toLowerCase();
  const q = raw.toLowerCase();
  // 「名前 <メール>」形式 → メール一致、そうでなければ名前/メールの部分一致で特定
  let target = state.contacts.find((c) => c.email.toLowerCase() === email);
  if (!target) {
    const hits = state.contacts.filter(
      (c) => c.name.toLowerCase().includes(q) || c.email.toLowerCase().includes(q)
    );
    if (hits.length === 1) target = hits[0];
    else if (hits.length > 1) return toast('候補が複数あります。リストから選んでください');
  }
  if (!target) return toast('連絡先が見つかりません');
  if (target.tags?.includes(state.abookGroup)) return toast('すでにメンバーです');
  await api('/api/contacts/bulk', {
    method: 'POST',
    body: JSON.stringify({ action: 'tag-add', ids: [target.id], tag: state.abookGroup }),
  });
  await reloadContacts();
  toast(`「${target.name}」を「${state.abookGroup}」に追加しました`);
}

$('#group-add-btn').onclick = () => groupAddMember().catch((e) => toast(`⚠️ ${e.message}`));
$('#group-add-input').onkeydown = (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    groupAddMember().catch((err) => toast(`⚠️ ${err.message}`));
  }
};
$('#group-addbar-mail').onclick = () => {
  const members = state.contacts.filter((c) => c.tags?.includes(state.abookGroup));
  if (!members.length) return toast('メンバーがいません');
  switchView('mail');
  openCompose({ to: members.map((c) => c.email).join(', ') });
};
$('#group-addbar-edit').onclick = () => openGroupDialog(state.abookGroup);

// 一括操作バー
function updateBulkbar() {
  const n = state.selectedContacts.size;
  $('#abook-bulkbar').hidden = n === 0;
  $('#bulk-count').textContent = `${n} 件選択中:`;
  const selAll = $('#sel-all');
  selAll.checked = n > 0 && n === state.filteredContacts.length;
}

$('#sel-all').onchange = () => {
  if ($('#sel-all').checked) {
    for (const c of state.filteredContacts) state.selectedContacts.add(c.id);
  } else {
    state.selectedContacts.clear();
  }
  renderContacts();
};

async function bulkAction(action, tag) {
  try {
    await api('/api/contacts/bulk', {
      method: 'POST',
      body: JSON.stringify({ action, ids: [...state.selectedContacts], tag }),
    });
    state.selectedContacts.clear(); // 操作完了後は選択を解除
    await reloadContacts();
  } catch (err) {
    toast(`⚠️ ${err.message}`);
  }
}

$('#bulk-tag-add').onclick = () => {
  const tag = $('#bulk-tag').value.trim();
  if (!tag) return toast('グループ名を入力してください');
  bulkAction('tag-add', tag).then(() => toast(`グループ「${tag}」に追加しました`));
};
$('#bulk-tag-remove').onclick = () => {
  const tag = $('#bulk-tag').value.trim();
  if (!tag) return toast('グループ名を入力してください');
  bulkAction('tag-remove', tag).then(() => toast(`グループ「${tag}」から外しました`));
};
$('#bulk-delete').onclick = () => {
  const n = state.selectedContacts.size;
  if (!confirm(`選択した ${n} 件の連絡先を削除しますか?`)) return;
  bulkAction('delete').then(() => toast('削除しました'));
};

$('#contact-search').oninput = () => renderContacts();

// ---- グループの編集(名前・メンバー構成) ----

let editingGroupName = null;

function openGroupDialog(groupName) {
  // groupName が null なら新しいグループの作成
  editingGroupName = groupName;
  $('#group-name').value = groupName || '';
  $('#group-delete-btn').hidden = !groupName;
  const list = $('#group-members');
  list.innerHTML = '';
  for (const c of state.contacts) {
    const row = document.createElement('label');
    row.className = 'group-member-row';
    row.dataset.name = c.name.toLowerCase();
    row.dataset.email = c.email.toLowerCase();
    row.innerHTML = `
      <input type="checkbox" data-contact-id="${c.id}" ${
        groupName && c.tags?.includes(groupName) ? 'checked' : ''
      }>
      ${c.photo ? `<img class="contact-photo" src="${c.photo}" alt="">` : ''}
      <span>${escapeHtml(c.name)}</span>
      <span class="dim">${escapeHtml(c.email)}</span>`;
    list.appendChild(row);
  }
  $('#group-member-search').value = '';
  filterGroupMemberRows();
  $('#group-error').textContent = '';
  $('#group-dialog').showModal();
}

// メンバー一覧の絞り込み(名前・アドレスの先頭一致。チェック済みは常に表示)
function filterGroupMemberRows() {
  const q = $('#group-member-search').value.trim().toLowerCase();
  for (const row of $$('#group-members .group-member-row')) {
    const checked = row.querySelector('input').checked;
    row.hidden =
      Boolean(q) &&
      !checked &&
      !row.dataset.name.startsWith(q) &&
      !row.dataset.email.startsWith(q);
  }
}

$('#group-member-search').oninput = () => filterGroupMemberRows();

$('#group-form').onsubmit = async (e) => {
  e.preventDefault();
  const newName = $('#group-name').value.trim();
  if (!newName) return;
  const errEl = $('#group-error');
  errEl.textContent = '保存中…';
  try {
    const checked = [...$$('#group-members input:checked')].map(
      (el) => el.dataset.contactId
    );
    const currentMembers = state.contacts
      .filter((c) => c.tags?.includes(editingGroupName))
      .map((c) => c.id);
    if (newName !== editingGroupName) {
      // 改名: 旧グループを全員から外し、チェックされた人に新グループを付ける
      if (currentMembers.length) {
        await api('/api/contacts/bulk', {
          method: 'POST',
          body: JSON.stringify({ action: 'tag-remove', ids: currentMembers, tag: editingGroupName }),
        });
      }
      if (checked.length) {
        await api('/api/contacts/bulk', {
          method: 'POST',
          body: JSON.stringify({ action: 'tag-add', ids: checked, tag: newName }),
        });
      }
    } else {
      const toAdd = checked.filter((id) => !currentMembers.includes(id));
      const toRemove = currentMembers.filter((id) => !checked.includes(id));
      if (toAdd.length) {
        await api('/api/contacts/bulk', {
          method: 'POST',
          body: JSON.stringify({ action: 'tag-add', ids: toAdd, tag: newName }),
        });
      }
      if (toRemove.length) {
        await api('/api/contacts/bulk', {
          method: 'POST',
          body: JSON.stringify({ action: 'tag-remove', ids: toRemove, tag: newName }),
        });
      }
    }
    $('#group-dialog').close();
    // グループタブで見ていたグループの改名・新規作成に選択を追随させる
    if (state.abookTab === 'groups' && (state.abookGroup === editingGroupName || !editingGroupName)) {
      state.abookGroup = newName;
    }
    await reloadContacts();
    toast(editingGroupName ? 'グループを更新しました' : `グループ「${newName}」を作成しました`);
  } catch (err) {
    errEl.textContent = err.message;
  }
};

$('#group-delete-btn').onclick = async () => {
  if (!confirm(`グループ「${editingGroupName}」を解散しますか?(連絡先自体は残ります)`)) return;
  const members = state.contacts
    .filter((c) => c.tags?.includes(editingGroupName))
    .map((c) => c.id);
  if (members.length) {
    await api('/api/contacts/bulk', {
      method: 'POST',
      body: JSON.stringify({ action: 'tag-remove', ids: members, tag: editingGroupName }),
    });
  }
  $('#group-dialog').close();
  await reloadContacts();
  toast('グループを解散しました');
};

// 追加・編集ダイアログ
function renderContactPhotoPreview() {
  const box = $('#contact-photo-preview');
  const photo = state.contactPhotoDraft;
  box.innerHTML = photo ? `<img class="avatar avatar-img" src="${photo}" alt="">` : '';
  $('#contact-photo-remove').hidden = !photo;
}

function openContactDialog(contact = null) {
  $('#contact-dialog-title').textContent = contact?.id ? '👤 連絡先を編集' : '👤 新しい連絡先';
  $('#contact-id').value = contact?.id || '';
  $('#contact-name').value = contact?.name || '';
  $('#contact-email').value = contact?.email || '';
  $('#contact-tags').value = (contact?.tags || []).join(', ');
  $('#contact-memo').value = contact?.memo || '';
  $('#contact-photo').value = '';
  state.contactPhotoDraft = contact?.photo || '';
  renderContactPhotoPreview();
  $('#contact-error').textContent = '';
  $('#contact-dialog').showModal();
}

// 写真を選んだら小さくリサイズしてデータURL化(96px・JPEG)
$('#contact-photo').onchange = async () => {
  const file = $('#contact-photo').files[0];
  if (!file) return;
  const img = new Image();
  img.src = URL.createObjectURL(file);
  await new Promise((r) => (img.onload = r));
  const size = 96;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const min = Math.min(img.width, img.height);
  ctx.drawImage(
    img,
    (img.width - min) / 2,
    (img.height - min) / 2,
    min,
    min,
    0,
    0,
    size,
    size
  );
  URL.revokeObjectURL(img.src);
  state.contactPhotoDraft = canvas.toDataURL('image/jpeg', 0.8);
  renderContactPhotoPreview();
};

$('#contact-photo-remove').onclick = () => {
  state.contactPhotoDraft = '';
  $('#contact-photo').value = '';
  renderContactPhotoPreview();
};

$('#new-contact-btn').onclick = () => openContactDialog();

$('#contact-form').onsubmit = async (e) => {
  e.preventDefault();
  const id = $('#contact-id').value;
  const body = {
    name: $('#contact-name').value.trim(),
    email: $('#contact-email').value.trim(),
    tags: $('#contact-tags').value.split(/[,、]/).map((t) => t.trim()).filter(Boolean),
    memo: $('#contact-memo').value.trim(),
    photo: state.contactPhotoDraft || '',
  };
  try {
    await api(id ? `/api/contacts/${id}` : '/api/contacts', {
      method: id ? 'PUT' : 'POST',
      body: JSON.stringify(body),
    });
    $('#contact-dialog').close();
    await reloadContacts();
    toast(id ? '連絡先を更新しました' : '連絡先を追加しました');
  } catch (err) {
    const errEl = $('#contact-error');
    errEl.textContent = err.message;
    // 新規登録で同じアドレスが既にある場合は、その連絡先に上書き保存できる
    // (空欄のままの項目は既存の内容を残す)
    if (!id && err.code === 'DUPLICATE_EMAIL' && err.data?.duplicateId) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.id = 'contact-overwrite';
      btn.textContent = '上書き保存';
      btn.onclick = async () => {
        const existing = (state.contacts || []).find((c) => c.id === err.data.duplicateId) || {};
        const merged = {
          name: body.name || existing.name || '',
          email: body.email,
          tags: body.tags.length ? body.tags : existing.tags || [],
          memo: body.memo || existing.memo || '',
          photo: body.photo || existing.photo || '',
        };
        try {
          await api(`/api/contacts/${err.data.duplicateId}`, {
            method: 'PUT',
            body: JSON.stringify(merged),
          });
          $('#contact-dialog').close();
          await reloadContacts();
          toast('既存の連絡先に上書き保存しました');
        } catch (e2) {
          errEl.textContent = e2.message;
        }
      };
      errEl.append(' ', btn);
    }
  }
};

// ---- Thunderbird インポート ----

$('#import-btn').onclick = () => {
  $('#profiles-result').innerHTML = '';
  $('#import-result').textContent = '';
  $('#file-prefs').value = '';
  $('#file-abook').value = '';
  $('#file-gcontacts').value = '';
  $('#import-dialog').showModal();
};

// 取り込むファイルを、サーバーに渡す形にする(種類は拡張子で決める。文字コードの判定はサーバー側)
async function importBookPayload(f) {
  const ext = f.name.split('.').pop().toLowerCase();
  if (ext === 'sqlite') return { name: f.name, type: 'sqlite', data: await readFileBase64(f) };
  const type = ext === 'ldif' ? 'ldif' : ext === 'vcf' ? 'vcf' : 'csv';
  return { name: f.name, type, data: await readFileBase64(f), encoding: 'base64' };
}

// Gmail のアドレス帳(Google コンタクトから書き出したファイル)を取り込む
$('#import-gcontacts-btn').onclick = async () => {
  const files = [...$('#file-gcontacts').files];
  const resultEl = $('#import-result');
  if (!files.length) {
    resultEl.className = 'error';
    resultEl.textContent = 'Google コンタクトから書き出したファイル(contacts.csv)を選んでください';
    return;
  }
  resultEl.className = '';
  resultEl.textContent = '取り込んでいます…';
  try {
    const books = [];
    for (const f of files) books.push(await importBookPayload(f));
    await afterImport(await api('/api/import/files', { method: 'POST', body: JSON.stringify({ books }) }), { contactsOnly: true });
  } catch (err) {
    resultEl.className = 'error';
    resultEl.textContent = err.message;
  }
};

$('#detect-btn').onclick = async () => {
  const box = $('#profiles-result');
  box.innerHTML = '<p class="dim">検索中…</p>';
  try {
    const profiles = await api('/api/import/thunderbird/profiles');
    box.innerHTML = '';
    if (!profiles.length) {
      box.innerHTML =
        '<p>このPCに Thunderbird プロファイルが見つかりませんでした。下の「ファイルを指定して」からインポートできます。</p>';
      return;
    }
    for (const p of profiles) {
      const div = document.createElement('div');
      div.className = 'profile';
      div.innerHTML = `
        <strong>${escapeHtml(p.name)}</strong>
        <div class="dir">${escapeHtml(p.dir)}</div>
        <div class="summary">
          アカウント: ${
            p.accounts.length ? escapeHtml(p.accounts.join(', ')) : 'なし'
          } / 連絡先: ${p.contactCount} 件
        </div>
        <button class="primary">このプロファイルをインポート</button>`;
      div.querySelector('button').onclick = async (e) => {
        e.target.disabled = true;
        e.target.textContent = 'インポート中…';
        try {
          const r = await api('/api/import/thunderbird', {
            method: 'POST',
            body: JSON.stringify({ dir: p.dir }),
          });
          await afterImport(r);
        } catch (err) {
          $('#import-result').className = 'error';
          $('#import-result').textContent = err.message;
        } finally {
          e.target.disabled = false;
          e.target.textContent = 'このプロファイルをインポート';
        }
      };
      box.appendChild(div);
    }
  } catch (err) {
    box.innerHTML = `<p class="error">${escapeHtml(err.message)}</p>`;
  }
};

function readFileText(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = reject;
    r.readAsText(file);
  });
}

function readFileBase64(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).split(',')[1]);
    r.onerror = reject;
    r.readAsDataURL(file);
  });
}

$('#import-files-btn').onclick = async () => {
  const prefsFile = $('#file-prefs').files[0];
  const bookFiles = [...$('#file-abook').files];
  const resultEl = $('#import-result');
  if (!prefsFile && !bookFiles.length) {
    resultEl.className = 'error';
    resultEl.textContent = 'ファイルを選択してください';
    return;
  }
  resultEl.className = '';
  resultEl.textContent = 'インポート中…';
  try {
    const body = {};
    if (prefsFile) body.prefs = await readFileText(prefsFile);
    body.books = [];
    for (const f of bookFiles) body.books.push(await importBookPayload(f));
    const r = await api('/api/import/files', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    await afterImport(r);
  } catch (err) {
    resultEl.className = 'error';
    resultEl.textContent = err.message;
  }
};

async function afterImport(r, { contactsOnly = false } = {}) {
  const resultEl = $('#import-result');
  resultEl.className = r.warnings?.length ? 'error' : 'ok';
  let text = contactsOnly
    ? `✅ 連絡先 ${r.contactsAdded} 件を取り込みました。`
    : `✅ アカウント ${r.accountsAdded} 件、連絡先 ${r.contactsAdded} 件をインポートしました。`;
  if (r.contactsUpdated) text += ` すでにあった ${r.contactsUpdated} 件には、グループなどを書き足しました。`;
  const dup = (r.contactsFound || 0) - (r.contactsAdded || 0) - (r.contactsUpdated || 0);
  if (contactsOnly && dup > 0) text += ` (${dup} 件は、すでに同じ内容で入っているため変えていません)`;
  if (r.skippedPop3) text += ` (POP3 アカウント ${r.skippedPop3} 件は IMAP 非対応のためスキップ)`;
  if (r.warnings?.length) text += `\n⚠️ ${r.warnings.join(' / ')}`;
  resultEl.textContent = text;
  await reloadConfig();
  await reloadContacts();
  // パスワード未設定のアカウントがあれば入力を促す
  const noPass = state.accounts.find((a) => !a.hasPass);
  if (r.accountsAdded > 0 && noPass) {
    setTimeout(() => {
      $('#import-dialog').close();
      openPasswordDialog(noPass);
    }, 1200);
  }
}

// ---- 共通イベント ----

// 他のPCで付けた既読・★・↩(POP3分)を確実に取り込む。
// 定期取り込み(1分ごと)に加えて、「受信」を押した時と
// 別の作業からこの画面に戻ってきた時にも同期する
let lastSyncNowAt = 0;
let lastSyncWarnAt = 0;
function syncNowQuietly() {
  if (Date.now() - lastSyncNowAt < 30 * 1000) return Promise.resolve();
  lastSyncNowAt = Date.now();
  return api('/api/sync/now', { method: 'POST' })
    .then((r) => {
      // 取り込めていないのに黙っていると「既読が共有されない」の原因が分からないため、
      // 失敗はステータスバーで知らせる(10分に1回まで)
      const errs = r?.errors || [];
      if (errs.length && Date.now() - lastSyncWarnAt > 10 * 60 * 1000) {
        lastSyncWarnAt = Date.now();
        setStatus(`⚠️ 他のPCとの同期に失敗しました: ${errs[0]}`);
      }
      return r;
    })
    .catch(() => {});
}

$('#refresh-btn').onclick = async () => {
  const p = syncNowQuietly();
  await loadMessages(false, { refresh: true }); // メールサーバーへ新着を見に行く
  const synced = await p;
  refreshBadges();
  // 同期で変わった既読などを反映(そのあいだにメールを選び始めていたら、選択を消さないよう読み直さない)
  if (synced && !state.selectedMsgs.size) loadMessages();
};

window.addEventListener('focus', () => {
  if (state.standalone) return; // 別ウィンドウ(作成・メール表示)では不要
  syncNowQuietly().then((r) => {
    if (r) {
      refreshBadges();
      if (!state.selectedMsgs.size) loadMessages(); // (選んでいる最中のメールの選択を消さない)
    }
  });
});
$('#compose-btn').onclick = () => openCompose();
$('#settings-btn').onclick = () => openSettings();
$('#export-contacts-btn').onclick = () =>
  saveAttachment(
    '/api/contacts/export.csv',
    `アドレス帳-${new Date().toISOString().slice(0, 10)}.csv`,
    null
  );

$('#notify-toggle').onchange = async (e) => {
  if (e.target.checked) {
    if (typeof Notification === 'undefined') {
      toast('⚠️ このブラウザは通知に対応していません');
      e.target.checked = false;
      return;
    }
    const perm =
      Notification.permission === 'granted'
        ? 'granted'
        : await Notification.requestPermission();
    if (perm !== 'granted') {
      toast('⚠️ ブラウザの通知が許可されませんでした');
      e.target.checked = false;
      return;
    }
    state.ui.notify = true;
    toast('新着メールをデスクトップ通知します');
  } else {
    state.ui.notify = false;
  }
  saveUi();
};

$$('dialog .cancel').forEach((btn) => {
  btn.onclick = () => btn.closest('dialog').close();
});

// ---- 初期化 ----

// サーバー(MailApp.bat)が起動していないときの案内画面
function showServerDown() {
  document.body.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:center;height:100vh;background:#f2f2f4">
      <div style="background:#fff;border:1px solid #d4d4d8;border-radius:12px;padding:32px;max-width:440px;text-align:center;font-family:sans-serif">
        <div style="font-size:40px">📮</div>
        <h2 style="margin:8px 0">サーバーが起動していません</h2>
        <p style="color:#555;line-height:1.8;text-align:left">
          このアプリはPC上のメールサーバーと通信して動きます。<br>
          <strong>C:\\dev\\mail_app の MailApp.bat をダブルクリック</strong>して
          起動してから、下のボタンを押してください。<br><br>
          💡 毎回起動するのが面倒な場合は、MailApp.bat のショートカットを
          スタートアップ(Win+R →「shell:startup」)に入れると、
          PCの起動時に自動で立ち上がります。
        </p>
        <button onclick="location.reload()"
          style="padding:10px 30px;font-size:15px;border:none;border-radius:8px;background:#1373d9;color:#fff;cursor:pointer">
          🔄 再接続
        </button>
        <p style="color:#999;font-size:12px">10秒ごとに自動で再接続を試みます</p>
      </div>
    </div>`;
  setInterval(() => {
    fetch('/api/config')
      .then((r) => {
        if (r.ok) location.reload();
      })
      .catch(() => {});
  }, 10000);
}

// ---- Chrome に「アプリとしてインストール」(タスクバーに専用アイコンで出すため) ----
// --app=URL で開いた窓はタスクバーで Chrome にまとめられる。インストール済みアプリなら
// 専用のアイコンになるので、通常のタブ(?install=1)でインストールを促す
let pwaInstallEvent = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  pwaInstallEvent = e;
  const btn = document.querySelector('#pwa-install-now');
  if (btn) btn.disabled = false;
});
window.addEventListener('appinstalled', () => {
  const box = document.querySelector('#pwa-install-banner .box');
  if (box) {
    box.innerHTML =
      '<h2>✅ インストールしました</h2>' +
      '<p>次回から、タスクバーにはこのアプリ専用のアイコンで表示されます。' +
      'メールアプリは「シンプル同期メール」のアイコン(スタートメニューにも入ります)から開いてください。' +
      'このタブは閉じて構いません。</p>';
  }
});

function showPwaInstallBanner() {
  const standaloneMode = window.matchMedia('(display-mode: standalone)').matches;
  const el = document.createElement('div');
  el.id = 'pwa-install-banner';
  el.innerHTML = `<div class="box">
    <h2>📌 アプリとしてインストール</h2>
    <p>${standaloneMode
      ? 'この画面はすでにアプリとして開いています。インストール済みなら、次回からタスクバーに専用のアイコンで表示されます。'
      : 'Chrome にアプリとしてインストールすると、タスクバーに Chrome ではなく「シンプル同期メール」専用のアイコンで表示されます。'}</p>
    <p class="hint" id="pwa-install-hint">インストールの準備をしています…</p>
    <div class="actions">
      <button type="button" id="pwa-install-close">閉じる</button>
      <button type="button" class="primary" id="pwa-install-now" disabled>インストール</button>
    </div>
  </div>`;
  document.body.appendChild(el);
  el.querySelector('#pwa-install-close').onclick = () => el.remove();
  el.querySelector('#pwa-install-now').onclick = async () => {
    if (!pwaInstallEvent) return;
    const ev = pwaInstallEvent;
    pwaInstallEvent = null;
    el.querySelector('#pwa-install-now').disabled = true;
    try {
      await ev.prompt();
    } catch {}
  };
  if (pwaInstallEvent) el.querySelector('#pwa-install-now').disabled = false;
  // Chrome がインストール可能と判断しない(既にインストール済み・対応外ブラウザ)ときは手順を案内
  setTimeout(() => {
    const hint = document.querySelector('#pwa-install-hint');
    if (!hint) return;
    if (pwaInstallEvent) {
      hint.textContent = '「インストール」を押すと Chrome の確認が出ます。';
    } else {
      hint.innerHTML =
        'このブラウザでは自動のインストール案内が出ませんでした。すでにインストール済みか、Chrome 以外のブラウザです。<br>' +
        'Chrome で手動で行う場合:<ol><li>アドレスバー右端の「インストール」アイコン(画面にモニターと矢印のマーク)を押す</li>' +
        '<li>無ければ Chrome メニュー(⋮)→「キャスト、保存、共有」→「ページをアプリとしてインストール」</li></ol>';
    }
  }, 2500);
}

async function init() {
  const params = new URLSearchParams(location.search);
  state.standalone = params.get('standalone'); // 'msg' | 'compose' | null
  if (state.standalone) document.body.classList.add('standalone');
  if (params.get('install') === '1') showPwaInstallBanner();
  loadUi();
  loadFoldersCache();
  applyLayout();
  applyTheme();
  updateListHeaders();
  initResizers();
  initMailColResizers();
  applyMailCols();
  initPasswordToggles();
  // PWA: サービスワーカー登録(https または localhost でのみ有効)
  if ('serviceWorker' in navigator && !state.standalone) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  // サーバーに到達できるか確認(PWA起動でサーバー未起動のケース)
  let config;
  try {
    config = await api('/api/config');
  } catch {
    showServerDown();
    return;
  }
  await reloadContacts().catch(() => {});
  await reloadAiConfig();
  state.accounts = config.accounts;
  // 職員用の版は呼び名(例: 「安藤病院職員用」)を添える(メイン用と職員用のどちらが入っているか、ひと目で分かるように)
  state.versionText = config.version ? `v${config.version}${config.edition === 'staff' ? ` ${config.editionLabel || '職員用'}` : ''}` : '';
  if (config.update) state.update = config.update; // (最新かどうかを、最初の表示から出す)
  renderVersionLabel();
  state.loadedVersion = config.version || '';
  state.bootId = config.bootId || '';
  state.orgPresets = config.orgPresets || [];
  state.orgManual = !!config.orgManual;
  // 右下の版数をクリック → その場で更新確認(設定画面を開かなくても更新できる入口)
  $('#app-version').onclick = (e) => updateNow(e.currentTarget);

  // 別ウィンドウ(メール表示・作成)の残りもの: PC やアプリを起動し直したとき、Chrome が前回開いていた窓を
  // 開き直すことがある。中身はもう古く(アカウントの番号が変わって「アカウントが見つかりません」になるなど)、
  // 開いた覚えのない窓が出てきて紛らわしいので、自分で閉じる。
  // 見分け方: メールの画面から開いた窓は、開いた時点の本体の印(boot)を持ち、開いた画面(opener)とつながっている。
  // 本体が起動し直していて(印が違う)、開いた画面ともつながっていなければ、前回の残りもの
  if (state.standalone && params.get('boot') !== state.bootId && !window.opener) {
    closeLeftoverWindow(
      'この窓は、前回開いたままになっていたものです(PC やアプリを起動し直したときに、ブラウザが開き直しました)。',
      true
    );
    return;
  }
  // 別ウィンドウ(メール表示)モード
  if (state.standalone === 'msg') {
    $('#mail-view').hidden = true;
    $('#abook-view').hidden = true;
    $('#tab-view').hidden = false;
    state.accountId = params.get('account');
    await loadTabContent({
      accId: params.get('account'),
      mailbox: params.get('mailbox') || 'INBOX',
      uid: params.get('uid'),
    });
    return;
  }
  // 別ウィンドウ(メール作成)モード
  if (state.standalone === 'compose') {
    $('#mail-view').hidden = true;
    document.title = 'メッセージ作成 - シンプル同期メール';
    let data = {};
    const key = params.get('handoff');
    if (key) {
      try {
        data = JSON.parse(localStorage.getItem(key)) || {};
      } catch {}
      localStorage.removeItem(key);
    }
    openComposeDialog(data.prefill || {}, data.replyContext || null, data.opts || {});
    return;
  }

  if (!config.configured) {
    renderFolderPane();
    // 初回: かんたん設定 or インポートを選んでもらう
    renderOrgButtons();
    $('#welcome-dialog').showModal();
    return;
  }
  const first = state.accounts.find((a) => a.hasPass) || state.accounts[0];
  if (first) {
    renderFolderPane();
    if (first.hasPass) await selectAccount(first.id);
    else openPasswordDialog(first);
  }
  refreshBadges();
}

init();

// ---- この画面が開いていることを本体に知らせる ----
// アイコンを押し直したとき、本体は画面が開いていれば新しい窓を開かず、この画面に前面へ出るよう頼む
const windowId = (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random()}`);
let closingAsDuplicate = false; // 二重に開いたメインの窓として、自分を閉じる途中(下の「二重に開いたメインの窓を片付ける」)
let presenceSince = 0;
async function presencePing(reopen = false) {
  if (state.standalone) return; // 別ウィンドウ(作成・メッセージ)は数えない
  if (closingAsDuplicate) return; // 二重に開いたので閉じる途中の窓は数えない
  try {
    const r = await api('/api/presence', { method: 'POST', body: JSON.stringify({ id: windowId, since: presenceSince, ...(reopen === true ? { reopen: true } : {}) }) });
    if (r.focus) {
      presenceSince = r.focus;
      try {
        window.focus();
      } catch {}
      toast('アイコンが押されました。この画面をそのまま使ってください(新しい窓は開きません)', { ms: 5000 });
    }
  } catch {}
}
// (最初の合図は少し待ってから送る。二重に開いた窓なら、そのあいだに先の窓から返事が来て自分で閉じるので、
//  開いている画面として数えられずに済む)
setTimeout(presencePing, 600);
setInterval(presencePing, 20 * 1000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) presencePing();
});
window.addEventListener('pagehide', () => {
  if (state.standalone) return;
  try {
    navigator.sendBeacon(`/api/presence/${encodeURIComponent(windowId)}/close`);
  } catch {}
});

// ---- 二重に開いたメインの窓を片付ける ----
// 起動する側では、窓がすでに開いていれば二つ目を開かないようにしている。それでも何かの拍子に
// 二つ目が開いたときのために、画面の側でも片付ける: 新しく開いたメインの窓は、同じブラウザの中に
// 先に開いていたメインの窓がいないか声をかけ、いればその窓に前面へ出てもらって、自分は閉じる。
// (声かけは窓どうしで直接行うので、閉じたあとに合図だけ残っている窓に惑わされない。
//  別ウィンドウ(作成・メッセージ)と、アプリとして入れるための案内の画面は対象外)
const mainWindowOpenedAt = Date.now();
function closeAsDuplicate() {
  if (closingAsDuplicate) return;
  closingAsDuplicate = true;
  try {
    navigator.sendBeacon(`/api/presence/${encodeURIComponent(windowId)}/close`);
    navigator.sendBeacon('/api/presence/takeover?why=duplicate-window');
  } catch {}
  // 自分では閉じられない画面(ふつうのブラウザのタブなど)では、案内を出す
  setTimeout(showDuplicateNotice, 700);
  try {
    window.close();
  } catch {}
}
function showDuplicateNotice() {
  if (document.getElementById('duplicate-notice')) return;
  // (ほかのダイアログが開いていても上に出るよう、ダイアログとして出す)
  const box = document.createElement('dialog');
  box.id = 'duplicate-notice';
  box.style.cssText = 'max-width:440px;padding:24px;text-align:center;font-size:16px;line-height:1.7';
  box.innerHTML =
    '<div style="font-size:20px;font-weight:bold;margin-bottom:12px">この画面は二重に開いています</div>' +
    '<div style="margin-bottom:18px">メールの画面は、先に開いていた窓をそのまま使ってください。<br>この窓は閉じて構いません。</div>' +
    '<div style="display:flex;gap:12px;justify-content:center"><button id="duplicate-close" class="primary">この窓を閉じる</button>' +
    '<button id="duplicate-keep">それでもこの窓を使う</button></div>';
  document.body.appendChild(box);
  box.addEventListener('cancel', (e) => e.preventDefault()); // Esc では消さない(どちらかを選んでもらう)
  box.querySelector('#duplicate-close').addEventListener('click', () => window.close());
  box.querySelector('#duplicate-keep').addEventListener('click', () => {
    box.close();
    box.remove();
    closingAsDuplicate = false;
    presencePing(true); // (いったん「閉じる」と知らせてあるので、使い続けることを知らせ直す)
  });
  try {
    box.showModal();
  } catch {
    box.setAttribute('open', '');
  }
}
const mainWindowChannel = (() => {
  const params = new URLSearchParams(location.search);
  if (params.get('standalone') || params.get('install') === '1') return null;
  try {
    return new BroadcastChannel('mailapp-main-window');
  } catch {
    return null;
  }
})();
if (mainWindowChannel) {
  mainWindowChannel.onmessage = (ev) => {
    const m = ev.data || {};
    if (closingAsDuplicate || !m.id || m.id === windowId) return;
    if (m.type === 'hello') {
      // 先に開いていた側だけが名乗る(同時に開いたときに、両方が閉じてしまわないように)
      const older = mainWindowOpenedAt < m.openedAt || (mainWindowOpenedAt === m.openedAt && windowId < m.id);
      if (!older) return;
      mainWindowChannel.postMessage({ type: 'here', id: windowId, to: m.id });
      try {
        window.focus();
      } catch {}
      toast('二重に開いた窓を閉じました。この画面をそのまま使ってください', { ms: 6000 });
    } else if (m.type === 'here' && m.to === windowId) {
      closeAsDuplicate();
    }
  };
  mainWindowChannel.postMessage({ type: 'hello', id: windowId, openedAt: mainWindowOpenedAt });
}

// 3分ごとに自動更新(他のPCでのメール・設定・アドレス帳の変更を取り込む)
setInterval(() => {
  if (state.standalone) return; // 別ウィンドウでは自動更新しない
  if (document.querySelector('dialog[open]')) return;
  if (mailBulkBusy) return; // 一括操作中は自動更新で画面を上書きしない
  if (state.selectedMsgs.size) return; // メールを選んでいる最中は、選択を消さないよう読み直さない
  if (state.view === 'mail' && (state.accountId || state.unified)) loadMessages();
  refreshBadges();
  reloadContacts().catch(() => {});
  reloadAiConfig().then(() => {
    if (state.view === 'abook') renderContacts();
  });
}, 180000);
