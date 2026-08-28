// 拾词 · 主应用逻辑
import * as db from './db.js';
import * as srs from './srs.js';
import * as parse from './parse.js';
import { lookupWord, toEntryFields } from './dict.js';
import { speak, stopSpeak } from './tts.js';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

const state = {
  books: [],
  entries: [],          // 当前单词本的词条（缓存）
  entryCounts: {},      // bookId -> 词条数（侧边栏展示）
  currentBookId: null,
  settings: { direction: 'en2zh', autoSpeak: false, masterThreshold: srs.DEFAULT_MASTER_THRESHOLD },
  tab: 'all',
  search: '',
  session: null,        // { queue, idx, revealed, direction, history, pass, fail }
};

let stageHTML = ''; // 学习舞台原始 HTML（完成页会替换，需可还原）

const esc = (s) => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ============ 初始化 ============
async function init() {
  await db.openDB();
  await loadSettings();
  await loadBooks();
  stageHTML = $('#studyView .study-stage').innerHTML;
  bindGlobalEvents();
  render();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

async function loadSettings() {
  const saved = await db.get(db.STORES.META, 'settings');
  if (saved) state.settings = { ...state.settings, ...saved.value };
}

async function saveSettings() {
  await db.put(db.STORES.META, { key: 'settings', value: state.settings });
}

async function loadBooks() {
  state.books = (await db.getAll(db.STORES.BOOKS)).sort((a, b) => a.createdAt - b.createdAt);
  const all = await db.getAll(db.STORES.ENTRIES);
  const counts = {};
  for (const e of all) counts[e.bookId] = (counts[e.bookId] || 0) + 1;
  state.entryCounts = counts;
}

async function selectBook(id) {
  state.currentBookId = id;
  state.tab = 'all';
  state.search = '';
  $('#entrySearch').value = '';
  state.entries = await db.entriesOfBook(id);
  render();
}

async function refreshEntries() {
  if (state.currentBookId !== null) {
    state.entries = await db.entriesOfBook(state.currentBookId);
  }
  await loadBooks();
}

// ============ 视图切换 ============
function showView(view) {
  $('#emptyView').hidden = view !== 'empty';
  $('#bookView').hidden = view !== 'book';
  $('#studyView').hidden = view !== 'study';
}

function render() {
  renderSidebar();
  if (!state.books.length) {
    state.currentBookId = null;
    showView('empty');
    return;
  }
  if (state.currentBookId === null || !state.books.some((b) => b.id === state.currentBookId)) {
    // 异步选择第一个单词本
    selectBook(state.books[0].id);
    return;
  }
  showView('book');
  renderBookView();
}

// ============ 侧边栏 ============
function renderSidebar() {
  const list = $('#bookList');
  if (!state.books.length) {
    list.innerHTML = '<div class="list-empty" style="padding:20px 10px;font-size:12.5px;">还没有单词本</div>';
    return;
  }
  list.innerHTML = state.books.map((b) => {
    const active = b.id === state.currentBookId ? ' active' : '';
    return `<div class="book-item${active}" data-id="${b.id}">
      <span class="b-name">${esc(b.name)}</span>
      <span class="b-count">${state.entryCounts?.[b.id] ?? 0}</span>
    </div>`;
  }).join('');
}

$('#bookList').addEventListener('click', async (e) => {
  const item = e.target.closest('.book-item');
  if (!item) return;
  await selectBook(Number(item.dataset.id));
  closeSidebar();
});

// ============ 单词本详情 ============
function currentBook() {
  return state.books.find((b) => b.id === state.currentBookId);
}

function todayNum() {
  return srs.dayNumber();
}

function bookStats() {
  const today = todayNum();
  const book = currentBook();
  const learnedToday = book && book.statDate === today ? (book.statLearned || 0) : 0;
  let due = 0, mastered = 0;
  for (const e of state.entries) {
    if (srs.isDue(e, today)) due++;
    if (e.status === 'mastered') mastered++;
  }
  return { learnedToday, due, mastered, total: state.entries.length };
}

function renderBookView() {
  const book = currentBook();
  if (!book) return;
  $('#bookTitle').textContent = book.name;
  $('#bookCount').textContent = `${state.entries.length} 个词条`;
  renderStatsRow();
  renderCta();
  renderEntriesList();

  const radios = $$('input[name="direction"]');
  radios.forEach((r) => { r.checked = r.value === state.settings.direction; });
}

function renderStatsRow() {
  const s = bookStats();
  $('#statsRow').innerHTML = `
    <div class="stat-card"><span class="s-num accent">${s.learnedToday}</span><span class="s-label">今日已学</span></div>
    <div class="stat-card"><span class="s-num">${s.due}</span><span class="s-label">待复习</span></div>
    <div class="stat-card"><span class="s-num">${s.total}</span><span class="s-label">词库总量</span></div>
    <div class="stat-card"><span class="s-num gold">${s.mastered}</span><span class="s-label">已掌握</span></div>
  `;
}

function renderCta() {
  const s = bookStats();
  const cta = $('#ctaTitle');
  const sub = $('#ctaSub');
  if (s.total === 0) {
    cta.textContent = '单词本是空的';
    sub.textContent = '先添加词条，或从 txt / csv / xlsx / json 批量导入';
  } else if (s.due === 0) {
    cta.textContent = '当前没有待复习的内容';
    sub.textContent = '到期复习词与新词出现时会自动进入队列';
  } else {
    const newCount = state.entries.filter((e) => e.status === 'new').length;
    const reviewCount = s.due - newCount;
    const parts = [];
    if (newCount) parts.push(`新词 ${newCount}`);
    if (reviewCount) parts.push(`到期复习 ${reviewCount}`);
    cta.textContent = `待学习 ${s.due} 条`;
    sub.textContent = parts.join(' · ') + '（到期复习与新词一起出现）';
  }
}

// ============ 词条列表 ============
function filteredEntries() {
  const today = todayNum();
  const q = state.search.trim().toLowerCase();
  let list = state.entries;
  if (state.tab === 'due') list = list.filter((e) => srs.isDue(e, today));
  if (state.tab === 'mastered') list = list.filter((e) => e.status === 'mastered');
  if (q) list = list.filter((e) =>
    e.term.toLowerCase().includes(q) ||
    e.meaning.toLowerCase().includes(q) ||
    (e.phonetic || '').toLowerCase().includes(q)
  );
  return [...list].sort((a, b) => b.createdAt - a.createdAt || b.id - a.id);
}

function renderEntriesList() {
  const today = todayNum();
  const tabs = { all: state.entries.length, due: bookStats().due, mastered: bookStats().mastered };
  $$('#entryTabs .tab').forEach((t) => {
    t.classList.toggle('active', t.dataset.tab === state.tab);
    const n = tabs[t.dataset.tab];
    t.innerHTML = `${t.textContent.replace(/\s*\d*$/, '')}<span class="t-n">${n}</span>`;
  });

  const list = filteredEntries();
  const box = $('#entriesList');
  if (!list.length) {
    const emptyMsgs = {
      all: '还没有词条，点击右上角「添加词条」或「批量导入」开始',
      due: '当前没有待复习的词条',
      mastered: '还没有已掌握的词条',
    };
    box.innerHTML = `<div class="list-empty"><div class="le-icon">✦</div>${emptyMsgs[state.tab]}${state.search ? '<br>（当前有搜索关键词过滤）' : ''}</div>`;
    return;
  }
  box.innerHTML = list.map((e) => {
    const badge = srs.statusBadge(e, today);
    const meta = srs.nextDueLabel(e, today);
    const speakBtn = `<button class="icon-btn" data-act="speak" data-id="${e.id}" title="朗读">朗读</button>`;
    const reactBtn = e.status === 'mastered'
      ? `<button class="icon-btn" data-act="reactivate" data-id="${e.id}" title="重新激活">激活</button>` : '';
    return `<div class="entry-row">
      <div class="e-term">${esc(e.term)}${e.phonetic ? `<span class="e-phon">${esc(e.phonetic)}</span>` : ''}</div>
      <div class="e-meaning">${esc(e.meaning)}</div>
      <span class="e-badge ${badge.cls}">${badge.text}</span>
      <div class="e-meta">${esc(meta)}</div>
      <div class="e-actions">
        ${speakBtn}${reactBtn}
        <button class="icon-btn" data-act="edit" data-id="${e.id}">编辑</button>
        <button class="icon-btn danger-text" data-act="delete" data-id="${e.id}">删除</button>
      </div>
    </div>`;
  }).join('');
}

$('#entryTabs').addEventListener('click', (e) => {
  const tab = e.target.closest('.tab');
  if (!tab) return;
  state.tab = tab.dataset.tab;
  renderEntriesList();
});

$('#entrySearch').addEventListener('input', (e) => {
  state.search = e.target.value;
  renderEntriesList();
});

$('#entriesList').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-act]');
  if (!btn) return;
  const id = Number(btn.dataset.id);
  const entry = state.entries.find((en) => en.id === id);
  if (!entry) return;
  const act = btn.dataset.act;
  if (act === 'speak') speak(entry.term);
  else if (act === 'edit') openEntryModal(entry);
  else if (act === 'delete') confirmDeleteEntry(entry);
  else if (act === 'reactivate') reactivateEntry(entry);
});

async function reactivateEntry(entry) {
  srs.reactivate(entry, todayNum());
  await db.put(db.STORES.ENTRIES, entry);
  await refreshEntries();
  render();
  toast(`「${entry.term}」已重新激活，将在下次学习时出现`);
}

async function confirmDeleteEntry(entry) {
  openModal({
    title: '删除词条',
    body: `<p style="font-size:14px;color:var(--ink-2);">确定删除词条 <b style="color:var(--ink);">${esc(entry.term)}</b> 吗？<br>其复习进度将一并删除，不可恢复。</p>`,
    okText: '删除',
    okClass: 'danger',
    onOk: async () => {
      await db.del(db.STORES.ENTRIES, entry.id);
      await refreshEntries();
      render();
      toast('已删除');
    },
  });
}

// ============ 词条 添加 / 编辑 ============
function openEntryModal(entry = null, seed = '') {
  const isEdit = !!entry;
  openModal({
    title: isEdit ? '编辑词条' : '添加词条',
    body: `
      <div class="form-row">
        <label>单词 / 句子 <span class="opt">必填</span></label>
        <input class="form-input" id="fTerm" value="${esc(entry?.term || seed)}" placeholder="例如：resilient 或 How are you doing?">
      </div>
      <div class="form-row">
        <label>中文释义 <span class="opt">必填</span></label>
        <input class="form-input" id="fMeaning" value="${esc(entry?.meaning || '')}" placeholder="例如：有韧性的；能快速恢复的">
      </div>
      <div class="form-row">
        <label>音标 <span class="opt">选填</span></label>
        <input class="form-input" id="fPhonetic" value="${esc(entry?.phonetic || '')}" placeholder="例如：/rɪˈzɪliənt/">
      </div>
      <div class="form-row">
        <label>例句 <span class="opt">选填</span></label>
        <input class="form-input" id="fExample" value="${esc(entry?.example || '')}" placeholder="例如：She is remarkably resilient under pressure.">
      </div>
      <div class="form-row">
        <label>备注 <span class="opt">选填</span></label>
        <textarea class="form-textarea" id="fNote" placeholder="易混淆点、用法提示…">${esc(entry?.note || '')}</textarea>
      </div>
    `,
    okText: isEdit ? '保存' : '添加',
    onOk: async (root) => {
      const term = root.querySelector('#fTerm').value.trim();
      const meaning = root.querySelector('#fMeaning').value.trim();
      const phonetic = root.querySelector('#fPhonetic').value.trim();
      const example = root.querySelector('#fExample').value.trim();
      const note = root.querySelector('#fNote').value.trim();
      if (!term || !meaning) { toast('单词与中文释义均为必填', 'err'); return false; }
      if (isEdit) {
        Object.assign(entry, { term, meaning, phonetic, example, note });
        await db.put(db.STORES.ENTRIES, entry);
        toast('已保存');
      } else {
        const e = srs.newEntry(state.currentBookId, { term, meaning, phonetic, example, note });
        await db.put(db.STORES.ENTRIES, e);
        toast('已添加');
      }
      await refreshEntries();
      render();
      return true;
    },
  });
  if (!isEdit) setTimeout(() => $('#fTerm')?.focus(), 50);
}

// ============ 学习流程 ============
async function startStudy() {
  stopSpeak();
  const today = todayNum();
  state.entries = await db.entriesOfBook(state.currentBookId);
  const queue = shuffle(state.entries.filter((e) => srs.isDue(e, today)).map((e) => e.id));
  state.session = {
    queue, idx: 0, revealed: false,
    direction: state.settings.direction,
    history: [], pass: 0, fail: 0,
  };
  showView('study');
  renderStudy();
}

function sessionEntry() {
  const s = state.session;
  if (!s || s.idx >= s.queue.length) return null;
  return state.entries.find((e) => e.id === s.queue[s.idx]) || null;
}

function renderStudy() {
  const s = state.session;
  if (!s) return;
  // 完成页会替换舞台内容，这里还原卡片结构
  const stage = $('#studyView .study-stage');
  if (stage && !stage.querySelector('#studyCard')) stage.innerHTML = stageHTML;
  $('#undoBtn').disabled = s.history.length === 0;
  $('#studyProgress').textContent = `${Math.min(s.idx + 1, s.queue.length)} / ${s.queue.length}`;
  const entry = sessionEntry();
  if (!entry) { renderStudyDone(); return; }
  renderCard(entry);
}

function renderCard(entry) {
  const s = state.session;
  const en2zh = s.direction === 'en2zh';
  const today = todayNum();

  // 状态徽标
  const badge = srs.statusBadge(entry, today);
  let chips = `<span class="e-badge ${badge.cls}">${badge.text}</span>`;
  if (srs.effectiveStatus(entry, today) === 'plan') {
    chips = `<span class="e-badge badge-due">复习计划 第 ${Math.min(entry.planStep + 1, 4)}/4 次</span>`;
  }
  if (entry.streak > 0 && entry.status !== 'mastered') {
    chips += `<span class="e-badge badge-done">连对 ${entry.streak}</span>`;
  }
  $('#cardStatus').innerHTML = chips;

  // 正面文本
  const frontText = en2zh ? entry.term : entry.meaning;
  const cardText = $('#cardText');
  cardText.textContent = frontText;
  cardText.classList.toggle('is-zh', !en2zh);

  // 正面音标（英文在正面时显示）
  let fp = $('#frontPhonetic');
  if (!fp) {
    fp = document.createElement('div');
    fp.id = 'frontPhonetic';
    fp.className = 'card-phonetic';
    cardText.after(fp);
  }
  fp.textContent = en2zh ? (entry.phonetic || '') : '';
  fp.hidden = !(en2zh && entry.phonetic);

  // 喇叭：英文可见时才显示（中文背英文模式下翻面前隐藏，避免泄露答案）
  $('#speakBtn').style.display = (en2zh || s.revealed) ? '' : 'none';

  // 背面
  $('#cardBack').hidden = !s.revealed;
  if (s.revealed) {
    $('#cardPhonetic').textContent = !en2zh ? (entry.phonetic || '') : '';
    $('#cardPhonetic').hidden = !!en2zh;
    $('#cardAnswer').textContent = en2zh ? entry.meaning : entry.term;
    $('#cardExample').textContent = entry.example || '';
    $('#cardExample').hidden = !entry.example;
    $('#cardNote').textContent = entry.note || '';
    $('#cardNote').hidden = !entry.note;
  }

  $('#cardHint').style.visibility = s.revealed ? 'hidden' : 'visible';
  $('#btnPass').disabled = !s.revealed;
  $('#btnFail').disabled = !s.revealed;

  // 恢复 judge 按钮与提示
  $('#judgeRow').style.display = '';
  $('.kbd-tips').style.display = '';
}

function revealCard() {
  const s = state.session;
  const entry = sessionEntry();
  if (!s || s.revealed || !entry) return;
  s.revealed = true;
  renderCard(entry);
  // 自动朗读：翻开后读英文一次（不读中文），重复听需手动点喇叭
  if (state.settings.autoSpeak) speak(entry.term);
}

async function judgeCurrent(pass) {
  const s = state.session;
  const entry = sessionEntry();
  if (!s || !s.revealed || !entry) return;

  // 快照用于撤销
  s.history.push({ snapshot: { ...entry }, pass });
  srs.judge(entry, pass, { masterThreshold: state.settings.masterThreshold });
  await db.put(db.STORES.ENTRIES, entry);

  // 今日已学 +1
  const book = currentBook();
  const today = todayNum();
  if (book) {
    if (book.statDate !== today) { book.statDate = today; book.statLearned = 1; }
    else book.statLearned = (book.statLearned || 0) + 1;
    await db.put(db.STORES.BOOKS, book);
  }

  if (pass) s.pass++; else s.fail++;
  s.idx++;
  s.revealed = false;
  renderStudy();
}

async function undoJudge() {
  const s = state.session;
  if (!s || !s.history.length) return;
  const h = s.history.pop();
  const entry = state.entries.find((e) => e.id === h.snapshot.id);
  if (entry) {
    Object.assign(entry, h.snapshot);
    await db.put(db.STORES.ENTRIES, entry);
  }
  // 回退今日已学计数
  const book = currentBook();
  const today = todayNum();
  if (book && book.statDate === today && book.statLearned > 0) {
    book.statLearned--;
    await db.put(db.STORES.BOOKS, book);
  }
  if (h.pass) s.pass--; else s.fail--;
  s.idx = Math.max(0, s.idx - 1);
  s.revealed = true; // 回到已翻开状态，便于重新判定
  renderStudy();
  toast('已撤销上一次判定');
}

function renderStudyDone() {
  const s = state.session;
  const stage = $('#studyView .study-stage');
  const empty = s.queue.length === 0;
  stage.innerHTML = `
    <div class="study-done">
      <div class="sd-icon">${empty ? '🌙' : '✅'}</div>
      <h2>${empty ? '当前没有待复习的内容' : '本轮学习完成'}</h2>
      <p>${empty
        ? '到期复习词与新词出现时，会自动进入学习队列。<br>休息一下，明天再见。'
        : `本轮 Pass <b>${s.pass}</b> · Fail <b>${s.fail}</b> · 共 ${s.queue.length} 条`}</p>
      <div style="display:flex;gap:12px;justify-content:center;flex-wrap:wrap;">
        <button class="btn ghost big" id="doneExit">返回单词本</button>
        <button class="btn primary big" id="doneAgain">再学一轮</button>
      </div>
    </div>`;
  $('#judgeRow').style.display = 'none';
  $('.kbd-tips').style.display = 'none';
  $('#studyProgress').textContent = `${s.queue.length} / ${s.queue.length}`;
  $('#doneExit').addEventListener('click', exitStudy);
  $('#doneAgain').addEventListener('click', startStudy);
}

async function exitStudy() {
  stopSpeak();
  state.session = null;
  showView('book');
  await refreshEntries();
  render();
}

$('#exitStudy').addEventListener('click', exitStudy);
$('#btnPass').addEventListener('click', () => judgeCurrent(true));
$('#btnFail').addEventListener('click', () => judgeCurrent(false));
$('#undoBtn').addEventListener('click', undoJudge);
$('#btnStudy').addEventListener('click', startStudy);

$$('input[name="direction"]').forEach((r) => {
  r.addEventListener('change', async () => {
    if (r.checked) {
      state.settings.direction = r.value;
      await saveSettings();
    }
  });
});

// ============ 键盘快捷键 ============
document.addEventListener('keydown', (e) => {
  const modalOpen = !$('#modalRoot').hidden;
  if (modalOpen) {
    if (e.key === 'Escape') closeModal();
    return;
  }
  const studying = !$('#studyView').hidden && state.session;
  if (!studying) return;
  const s = state.session;
  if (e.code === 'Space') {
    e.preventDefault();
    if (!s.revealed) revealCard();
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault();
    if (s.revealed) judgeCurrent(false);
  } else if (e.key === 'ArrowRight') {
    e.preventDefault();
    if (s.revealed) judgeCurrent(true);
  } else if (e.key === 'Escape') {
    exitStudy();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
    e.preventDefault();
    undoJudge();
  }
});

// ============ 批量导入 ============
function openImportModal() {
  let parsedRows = null;
  let fileName = '';

  const modal = openModal({
    title: '批量导入',
    wide: true,
    body: `
      <div class="drop-zone" id="dropZone">
        <div class="dz-icon">📄</div>
        <div class="dz-main">点击选择文件，或将文件拖到这里</div>
        <div class="dz-sub">支持 txt / csv / xlsx / json，导入到「${esc(currentBook()?.name || '')}」</div>
      </div>
      <input type="file" id="importFile" accept=".txt,.csv,.xlsx,.xls,.json" hidden>
      <div class="format-help">
        <b>格式说明</b><br>
        · txt：每行一条，<code>单词[Tab]中文</code>（可扩展 音标、备注、例句 列）<br>
        · csv / xlsx：两列以上，第 1 列单词、第 2 列中文（可含表头）<br>
        · json：对象数组，字段如 <code>{"word":"...","meaning":"..."}</code>（支持 phonetic / example / note）
      </div>
      <div id="importPreviewBox"></div>
    `,
    okText: '确认导入',
    okDisabled: true,
    onOk: async () => {
      if (!parsedRows) return false;
      const okRows = parsedRows.filter((r) => r._status === 'ok');
      if (!okRows.length) return false;
      const today = todayNum();
      const entries = okRows.map((r) => srs.newEntry(state.currentBookId, {
        term: r.term, meaning: r.meaning, phonetic: r.phonetic, example: r.example, note: r.note,
      }, today));
      await db.bulkPut(db.STORES.ENTRIES, entries);
      await refreshEntries();
      render();
      const dup = parsedRows.filter((r) => r._status === 'dup').length;
      const err = parsedRows.filter((r) => r._status === 'err').length;
      let msg = `成功导入 ${okRows.length} 条`;
      if (dup) msg += `，已跳过 ${dup} 条重复`;
      if (err) msg += `，跳过 ${err} 条格式有误`;
      toast(msg, err ? 'warn' : '');
      return true;
    },
  });

  const zone = modal.root.querySelector('#dropZone');
  const input = modal.root.querySelector('#importFile');
  const previewBox = modal.root.querySelector('#importPreviewBox');
  const okBtn = modal.root.querySelector('.modal-foot .btn.primary');

  zone.addEventListener('click', () => input.click());
  input.addEventListener('change', () => {
    if (input.files[0]) handleFile(input.files[0]);
  });
  zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    zone.classList.remove('over');
    const f = e.dataTransfer.files[0];
    if (f) handleFile(f);
  });

  async function handleFile(file) {
    fileName = file.name;
    parsedRows = null;
    previewBox.innerHTML = '<p style="color:var(--ink-3);font-size:13px;padding:8px 2px;">解析中…</p>';
    okBtn.disabled = true;
    try {
      const rows = await parse.parseFile(file);
      // 校验 + 判重（忽略大小写与首尾空格）
      const existing = new Set(state.entries.map((e) => e.term.trim().toLowerCase()));
      const seen = new Set();
      for (const r of rows) {
        if (!r.term || !r.meaning) { r._status = 'err'; continue; }
        const key = r.term.toLowerCase();
        if (existing.has(key)) { r._status = 'dup'; r._note = '已存在于本单词本'; }
        else if (seen.has(key)) { r._status = 'dup'; r._note = '文件内重复'; }
        else { r._status = 'ok'; }
        seen.add(key);
      }
      parsedRows = rows;
      renderPreview();
    } catch (err) {
      previewBox.innerHTML = `<p style="color:var(--fail);font-size:13px;padding:8px 2px;">解析失败：${esc(err.message)}</p>`;
    }
  }

  function renderPreview() {
    const rows = parsedRows;
    const ok = rows.filter((r) => r._status === 'ok');
    const dup = rows.filter((r) => r._status === 'dup');
    const err = rows.filter((r) => r._status === 'err');
    okBtn.disabled = ok.length === 0;
    okBtn.textContent = ok.length ? `确认导入 ${ok.length} 条` : '确认导入';

    if (!rows.length) {
      previewBox.innerHTML = '<p style="color:var(--ink-3);font-size:13px;padding:8px 2px;">未解析到任何内容</p>';
      return;
    }

    const MAX = 200;
    const rowsHtml = rows.slice(0, MAX).map((r) => {
      const mark = r._status === 'ok'
        ? '<span class="ip-mark ok">✓ 导入</span>'
        : r._status === 'dup'
          ? `<span class="ip-mark dup" title="${esc(r._note || '')}">↷ 跳过</span>`
          : `<span class="ip-mark err" title="${esc(r.error || '')}">✕ 有误</span>`;
      const title = `第 ${r.line} 行`;
      return `<div class="ip-row" title="${title}">
        <span class="ip-term">${esc(r.term) || '<i style="color:var(--ink-3)">（空）</i>'}</span>
        <span class="ip-mean">${esc(r.meaning) || `<i style="color:var(--fail)">${esc(r.error || '（空）')}</i>`}</span>
        ${mark}
      </div>`;
    }).join('');

    previewBox.innerHTML = `
      <div style="margin:16px 0 6px;font-size:13px;color:var(--ink-2);">
        <b>${esc(fileName)}</b> · 解析到 ${rows.length} 行${rows.length > MAX ? `（仅预览前 ${MAX} 行）` : ''}
      </div>
      <div class="import-summary">
        <span class="chip ok">可导入 ${ok.length}</span>
        <span class="chip dup">重复跳过 ${dup.length}</span>
        <span class="chip err">格式有误 ${err.length}</span>
      </div>
      <div class="import-preview" style="margin-top:10px;">
        <div class="ip-head"><span>单词 / 句子</span><span>中文释义</span><span style="text-align:right;">结果</span></div>
        ${rowsHtml}
      </div>
    `;
  }
}

// ============ 备份（导出 / 恢复） ============
function openBackupModal() {
  openModal({
    title: '数据备份',
    body: `
      <p style="font-size:13.5px;color:var(--ink-2);line-height:1.7;margin-bottom:16px;">
        所有数据仅保存在本设备浏览器（IndexedDB）中。清除浏览器缓存、更换设备或长期不使用 iOS Safari
        都可能导致数据丢失，建议定期导出备份。
      </p>
      <div class="setting-row">
        <div>
          <div class="sr-label">导出备份</div>
          <div class="sr-sub">含全部单词本、词条与复习进度（JSON 文件）</div>
        </div>
        <button class="btn primary" id="btnExport">导出</button>
      </div>
      <div class="setting-row">
        <div>
          <div class="sr-label">恢复备份</div>
          <div class="sr-sub">从备份 JSON 文件恢复，将<span style="color:var(--fail);">覆盖当前全部数据</span></div>
        </div>
        <button class="btn ghost" id="btnRestore">选择文件…</button>
        <input type="file" id="restoreFile" accept=".json" hidden>
      </div>
    `,
    hideFooter: true,
  });
}

async function exportBackup() {
  const books = await db.getAll(db.STORES.BOOKS);
  const out = { app: 'shici', version: 1, exportedAt: new Date().toISOString(), books: [] };
  for (const b of books) {
    const entries = await db.entriesOfBook(b.id);
    out.books.push({ name: b.name, createdAt: b.createdAt, statDate: b.statDate ?? null, statLearned: b.statLearned ?? 0, entries });
  }
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  const blob = new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `拾词备份-${stamp}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  toast(`已导出 ${books.length} 个单词本`);
}

async function restoreBackup(file) {
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch (e) {
    toast('备份文件解析失败：不是有效的 JSON', 'err');
    return;
  }
  const rawBooks = (data && data.app === 'shici' && Array.isArray(data.books))
    ? data.books
    : Array.isArray(data) ? data : null;
  if (!rawBooks) { toast('备份文件格式不正确', 'err'); return; }

  let entryTotal = 0;
  let bookId = 1, entryId = 1;
  const books = [], entries = [];
  for (const b of rawBooks) {
    if (!b || !b.name) continue;
    const newBook = {
      id: bookId++,
      name: String(b.name),
      createdAt: typeof b.createdAt === 'number' ? b.createdAt : srs.dayNumber(),
      statDate: typeof b.statDate === 'number' ? b.statDate : null,
      statLearned: Number(b.statLearned) || 0,
    };
    books.push(newBook);
    for (const e of (Array.isArray(b.entries) ? b.entries : [])) {
      if (!e || !e.term || !e.meaning) continue;
      entries.push({
        id: entryId++,
        bookId: newBook.id,
        term: String(e.term),
        meaning: String(e.meaning),
        phonetic: String(e.phonetic || ''),
        example: String(e.example || ''),
        note: String(e.note || ''),
        status: ['new', 'pool', 'plan', 'cooldown', 'mastered'].includes(e.status) ? e.status : 'new',
        streak: Number(e.streak) || 0,
        planStep: Number(e.planStep) || 0,
        srsStart: Number.isFinite(e.srsStart) ? e.srsStart : null,
        nextDue: Number.isFinite(e.nextDue) ? e.nextDue : null,
        cooldownUntil: Number.isFinite(e.cooldownUntil) ? e.cooldownUntil : null,
        createdAt: Number.isFinite(e.createdAt) ? e.createdAt : srs.dayNumber(),
        judgedAt: Number.isFinite(e.judgedAt) ? e.judgedAt : null,
      });
      entryTotal++;
    }
  }
  if (!books.length) { toast('备份中没有有效的单词本', 'err'); return; }

  openModal({
    title: '确认恢复备份',
    body: `<p style="font-size:14px;color:var(--ink-2);line-height:1.8;">
      将恢复 <b style="color:var(--ink);">${books.length} 个单词本 · ${entryTotal} 个词条</b>（含复习进度）。<br>
      <span style="color:var(--fail);">当前设备上的全部现有数据将被覆盖删除</span>，此操作不可撤销，确定继续吗？
    </p>`,
    okText: '覆盖并恢复',
    okClass: 'danger',
    onOk: async () => {
      await db.replaceAll({ books, entries });
      state.currentBookId = null;
      state.session = null;
      await loadBooks();
      render();
      toast(`已恢复 ${books.length} 个单词本 · ${entryTotal} 个词条`);
    },
  });
}

// ============ 联网查词 ============
let lastLookup = null; // 最近一次查词结果（加入单词本用）

async function doLookup(root) {
  const word = root.querySelector('#dictInput').value.trim();
  const box = root.querySelector('#dictResult');
  if (!word) { toast('请输入要查询的单词', 'err'); return; }

  lastLookup = null;
  box.innerHTML = '<div class="dict-loading">查询中…</div>';

  const r = await lookupWord(word);
  if (!r) {
    box.innerHTML = `
      <div class="dict-empty">
        <div>未找到「${esc(word)}」的词典结果</div>
        <div class="dict-empty-sub">可能是拼写有误、网络不通，或该词不在词典库中</div>
        <button class="btn ghost" id="dictManual">手动添加该词</button>
      </div>`;
    box.querySelector('#dictManual').addEventListener('click', () => {
      closeModal();
      setTimeout(() => openEntryModal(null, word), 60);
    });
    return;
  }

  lastLookup = r;
  const defsHtml = r.definitions.map((d) => `
    <div class="dict-def">
      ${d.pos ? `<span class="dict-pos">${esc(d.pos)}</span>` : ''}
      <span>${esc(d.def)}</span>
      ${d.example ? `<div class="dict-def-ex">${esc(d.example)}</div>` : ''}
    </div>`).join('');

  const bookOptions = state.books.map((b) =>
    `<option value="${b.id}" ${b.id === state.currentBookId ? 'selected' : ''}>${esc(b.name)}</option>`).join('');

  box.innerHTML = `
    <div class="dict-card">
      <div class="dict-head">
        <div>
          <span class="dict-word">${esc(r.word)}</span>
          ${r.phonetic ? `<span class="dict-ph">${esc(r.phonetic)}</span>` : ''}
        </div>
        <button class="icon-btn" id="dictSpeak" title="朗读">🔊</button>
      </div>
      ${r.zh ? `<div class="dict-zh">${esc(r.zh)}</div>` : '<div class="dict-zh dict-zh-miss">（未获取到中文释义，可加入后手动补充）</div>'}
      ${defsHtml ? `<div class="dict-defs">${defsHtml}</div>` : ''}
      ${r.synonyms.length ? `<div class="dict-syn">近义词：${esc(r.synonyms.join(', '))}</div>` : ''}
    </div>
    <div class="dict-add-row">
      <select class="form-select" id="dictBook">${bookOptions}</select>
      <button class="btn primary" id="dictAdd">＋ 加入该单词本</button>
    </div>`;

  box.querySelector('#dictSpeak').addEventListener('click', () => speak(r.word));
  box.querySelector('#dictAdd').addEventListener('click', async () => {
    const bookId = Number(box.querySelector('#dictBook').value);
    const book = state.books.find((b) => b.id === bookId);
    if (!book) return;

    // 判重：忽略大小写
    const exists = state.entries.some((e) => e.bookId === bookId && e.term.toLowerCase() === r.word.toLowerCase());
    if (exists) { toast(`「${r.word}」已存在于「${book.name}」`, 'err'); return; }

    const fields = toEntryFields(r);
    const e = srs.newEntry(bookId, fields);
    await db.put(db.STORES.ENTRIES, e);
    await refreshEntries();
    render();
    toast(`已加入「${book.name}」`);
    // 若加的不是当前单词本，保持界面在当前页
    lastLookup = null;
    box.innerHTML = `<div class="dict-empty"><div>✓ 已将「${esc(r.word)}」加入「${esc(book.name)}」</div>
      <div class="dict-empty-sub">可继续查询下一个单词</div></div>`;
    root.querySelector('#dictInput').value = '';
    root.querySelector('#dictInput').focus();
  });
}

function openDictModal() {
  const seed = ($('#entrySearch').value || '').trim();
  openModal({
    title: '联网查词',
    body: `
      <div class="dict-search-row">
        <input class="form-input" id="dictInput" placeholder="输入英文单词，如 resilient" value="${esc(seed)}" autocomplete="off">
        <button class="btn primary" id="dictGo">查询</button>
      </div>
      <div class="dict-tip">数据来源：dictionaryapi.dev 词典 + MyMemory 翻译（免费接口，需联网；中文释义为机器翻译，加入后可编辑微调）</div>
      <div id="dictResult"></div>
    `,
    hideFooter: true,
  });
  const root = $('#modalRoot');
  const input = root.querySelector('#dictInput');
  root.querySelector('#dictGo').addEventListener('click', () => doLookup(root));
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') doLookup(root);
  });
  setTimeout(() => input.focus(), 60);
  if (seed) doLookup(root);
}

// ============ 设置 ============
function openSettingsModal() {
  const s = state.settings;
  openModal({
    title: '设置',
    body: `
      <div class="setting-row">
        <div>
          <div class="sr-label">默认学习方向</div>
          <div class="sr-sub">开始学习时的出题方向</div>
        </div>
        <div class="direction-toggle">
          <label><input type="radio" name="mDirection" value="en2zh" ${s.direction === 'en2zh' ? 'checked' : ''}><span>英文背中文</span></label>
          <label><input type="radio" name="mDirection" value="zh2en" ${s.direction === 'zh2en' ? 'checked' : ''}><span>中文背英文</span></label>
        </div>
      </div>
      <div class="setting-row">
        <div>
          <div class="sr-label">翻卡后自动发音</div>
          <div class="sr-sub">翻开卡片时自动朗读一次英文，再听需点喇叭</div>
        </div>
        <label class="switch">
          <input type="checkbox" id="mAutoSpeak" ${s.autoSpeak ? 'checked' : ''}>
          <span class="sl"></span>
        </label>
      </div>
      <div class="setting-row">
        <div>
          <div class="sr-label">已掌握阈值</div>
          <div class="sr-sub">连续 Pass 达到该次数后归档为「已掌握」</div>
        </div>
        <div class="stepper">
          <button id="mMinus">−</button>
          <span class="st-val" id="mThreshold">${s.masterThreshold}</span>
          <button id="mPlus">＋</button>
        </div>
      </div>
    `,
    okText: '保存',
    onOk: async (root) => {
      const dir = root.querySelector('input[name="mDirection"]:checked');
      state.settings.direction = dir ? dir.value : 'en2zh';
      state.settings.autoSpeak = root.querySelector('#mAutoSpeak').checked;
      state.settings.masterThreshold = Math.min(10, Math.max(1, Number(root.querySelector('#mThreshold').textContent) || 3));
      await saveSettings();
      render();
      toast('设置已保存');
      return true;
    },
  });

  const root = $('#modalRoot');
  root.querySelector('#mMinus').addEventListener('click', () => {
    const el = root.querySelector('#mThreshold');
    el.textContent = Math.max(1, Number(el.textContent) - 1);
  });
  root.querySelector('#mPlus').addEventListener('click', () => {
    const el = root.querySelector('#mThreshold');
    el.textContent = Math.min(10, Number(el.textContent) + 1);
  });
}

// ============ 单词本 增删改 ============
function openAddBookModal() {
  openModal({
    title: '新建单词本',
    body: `
      <div class="form-row">
        <label>单词本名称</label>
        <input class="form-input" id="fBookName" placeholder="例如：技术词汇本 / 日常口语本" maxlength="30">
        <div class="form-hint">每个单词本拥有独立的学习与复习队列，互不混合。</div>
      </div>
    `,
    okText: '创建',
    onOk: async (root) => {
      const name = root.querySelector('#fBookName').value.trim();
      if (!name) { toast('请输入单词本名称', 'err'); return false; }
      const book = { name, createdAt: srs.dayNumber(), statDate: null, statLearned: 0 };
      const id = await db.put(db.STORES.BOOKS, book);
      await loadBooks();
      await selectBook(id);
      toast(`已创建「${name}」`);
      return true;
    },
  });
  setTimeout(() => $('#fBookName')?.focus(), 50);
}

function openRenameBookModal() {
  const book = currentBook();
  if (!book) return;
  openModal({
    title: '重命名单词本',
    body: `
      <div class="form-row">
        <label>单词本名称</label>
        <input class="form-input" id="fBookName" value="${esc(book.name)}" maxlength="30">
      </div>
    `,
    okText: '保存',
    onOk: async (root) => {
      const name = root.querySelector('#fBookName').value.trim();
      if (!name) { toast('名称不能为空', 'err'); return false; }
      book.name = name;
      await db.put(db.STORES.BOOKS, book);
      await loadBooks();
      render();
      toast('已保存');
      return true;
    },
  });
  setTimeout(() => $('#fBookName')?.select(), 50);
}

function openDeleteBookModal() {
  const book = currentBook();
  if (!book) return;
  openModal({
    title: '删除单词本',
    body: `<p style="font-size:14px;color:var(--ink-2);line-height:1.8;">
      确定删除单词本 <b style="color:var(--ink);">「${esc(book.name)}」</b> 吗？<br>
      其下 <b style="color:var(--ink);">${state.entries.length}</b> 个词条及全部复习进度将一并删除，不可恢复。
    </p>`,
    okText: '删除',
    okClass: 'danger',
    onOk: async () => {
      const entries = await db.entriesOfBook(book.id);
      for (const e of entries) await db.del(db.STORES.ENTRIES, e.id);
      await db.del(db.STORES.BOOKS, book.id);
      state.currentBookId = null;
      await loadBooks();
      render();
      toast('单词本已删除');
    },
  });
}

// ============ 弹窗 / Toast ============
let modalCloseHandler = null;

function openModal({ title, body, okText = '确定', cancelText = '取消', okClass = 'primary', okDisabled = false, wide = false, hideFooter = false, onOk }) {
  const root = $('#modalRoot');
  root.hidden = false;
  root.innerHTML = `
    <div class="modal${wide ? ' wide' : ''}">
      <div class="modal-head">
        <h3>${esc(title)}</h3>
        <button class="modal-close" data-close>✕</button>
      </div>
      <div class="modal-body">${body}</div>
      ${hideFooter ? '' : `
      <div class="modal-foot">
        <button class="btn ghost" data-close>${esc(cancelText)}</button>
        <button class="btn ${okClass}" data-ok ${okDisabled ? 'disabled' : ''}>${esc(okText)}</button>
      </div>`}
    </div>`;

  const close = () => { root.hidden = true; root.innerHTML = ''; modalCloseHandler = null; };
  modalCloseHandler = close;

  const okBtn = root.querySelector('[data-ok]');
  if (okBtn && onOk) {
    okBtn.addEventListener('click', async () => {
      const done = await onOk(root);
      if (done !== false) close();
    });
  }
  return { root, close };
}

function closeModal() {
  if (modalCloseHandler) modalCloseHandler();
}

function toast(msg, type = '') {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  $('#toastRoot').appendChild(el);
  setTimeout(() => {
    el.classList.add('hide');
    setTimeout(() => el.remove(), 350);
  }, 2600);
}

// ============ 事件绑定 ============
function bindGlobalEvents() {
  $('#addBookBtn').addEventListener('click', openAddBookModal);
  $('#welcomeAddBook').addEventListener('click', openAddBookModal);
  $('#btnAdd').addEventListener('click', () => openEntryModal());
  $('#btnImport').addEventListener('click', openImportModal);
  $('#btnDict').addEventListener('click', openDictModal);
  $('#btnRename').addEventListener('click', openRenameBookModal);
  $('#btnDeleteBook').addEventListener('click', openDeleteBookModal);
  $('#btnSettings').addEventListener('click', openSettingsModal);
  $('#btnBackup').addEventListener('click', openBackupModal);

  // 学习舞台：卡片点击翻面 / 喇叭朗读（事件委托，舞台内容会被替换）
  $('#studyView .study-stage').addEventListener('click', (e) => {
    const speakBtn = e.target.closest('#speakBtn');
    if (speakBtn) {
      const entry = sessionEntry();
      if (entry) {
        speak(entry.term);
        speakBtn.classList.add('speaking');
        setTimeout(() => speakBtn.classList.remove('speaking'), 1200);
      }
      return;
    }
    if (e.target.closest('#studyCard')) revealCard();
  });

  // 弹窗：遮罩点击 / 关闭按钮（事件委托）
  $('#modalRoot').addEventListener('click', (e) => {
    if (e.target.id === 'modalRoot' || e.target.closest('[data-close]')) closeModal();
  });

  // 备份弹窗内的动态按钮（事件委托）
  document.addEventListener('click', (e) => {
    if (e.target.id === 'btnExport') exportBackup();
    else if (e.target.id === 'btnRestore') $('#restoreFile')?.click();
  });
  document.addEventListener('change', (e) => {
    if (e.target.id === 'restoreFile' && e.target.files[0]) {
      restoreBackup(e.target.files[0]);
      e.target.value = '';
    }
  });

  // 移动端侧边栏
  $('#menuBtn').addEventListener('click', () => {
    $('#sidebar').classList.add('open');
    $('#sideMask').hidden = false;
  });
  $('#sideMask').addEventListener('click', closeSidebar);
}

function closeSidebar() {
  $('#sidebar').classList.remove('open');
  $('#sideMask').hidden = true;
}

// ============ 启动 ============
init();
