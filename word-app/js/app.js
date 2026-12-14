// 拾词 · 主应用逻辑（v10）
import * as db from './db.js';
import * as srs from './srs.js';
import * as parse from './parse.js';
import { lookupWord, lookupMetaOnly, toEntryFields } from './dict.js';
import { speak, stopSpeak } from './tts.js';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];

const DEFAULT_SETTINGS = {
  direction: 'en2zh',
  studyMode: 'card',        // card | type | scramble | listen
  studyScope: 'smart',      // smart | review | new | wrong
  autoSpeakMode: 'reveal',  // off | reveal | front
  speechRate: 1.0,
  speechAccent: 'en-US',
  masterThreshold: srs.DEFAULT_MASTER_THRESHOLD,
  srsMode: 'progressive',   // progressive | classic
  cooldownDays: srs.COOLDOWN_DAYS,
  sessionLimit: 20,         // 0 = 不限
  dailyNewLimit: 20,
  requeueOnAgain: true,
  theme: 'system',          // system | light | dark
  autoSyncFile: false,
};

const PAGE_SIZE = 80;

const state = {
  view: 'book',             // empty | book | stats | study
  books: [],
  entries: [],              // 当前单词本词条缓存
  allEntries: [],           // 全部词条缓存（侧边栏角标 / 统计用）
  logs: [],                 // 每日学习日志
  entryCounts: {},          // bookId -> { total, due }
  currentBookId: null,
  settings: { ...DEFAULT_SETTINGS },
  backupMeta: { lastBackupAt: 0, reviewsSinceBackup: 0 },
  syncHandle: null,
  tab: 'all',
  sort: 'newest',
  search: '',
  visibleLimit: PAGE_SIZE,
  batchMode: false,
  selectedIds: new Set(),
  session: null,            // { queue:[{id,isRequeue}], idx, revealed, direction, mode, scope, history, pass, hard, fail, practice }
};

let stageHTML = '';
let isJudging = false;
let searchTimer = null;
let lastLookup = null;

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

function todayNum() {
  return srs.dayNumber();
}

function srsOpts() {
  return {
    masterThreshold: state.settings.masterThreshold,
    srsMode: state.settings.srsMode,
    cooldownDays: state.settings.cooldownDays,
  };
}

function speakText(text, { slow = false, btn = null } = {}) {
  if (!text) return;
  const rate = slow ? 0.75 : (state.settings.speechRate || 1.0);
  if (btn) btn.classList.add('speaking');
  speak(text, {
    rate,
    accent: state.settings.speechAccent || 'en-US',
    onStart: () => { if (btn) btn.classList.add('speaking'); },
    onEnd: () => { if (btn) btn.classList.remove('speaking'); },
  });
}

// ============ 主题管理 ============
function applyTheme(theme = state.settings.theme) {
  const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
  const isDark = theme === 'dark' || (theme === 'system' && prefersDark);
  document.documentElement.setAttribute('data-theme', isDark ? 'dark' : 'light');
  const meta = $('#metaThemeColor');
  if (meta) meta.setAttribute('content', isDark ? '#000000' : '#f5f5f7');
  try { localStorage.setItem('shici-theme', theme); } catch (_) {}
}

function cycleThemeQuick() {
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark';
  state.settings.theme = isDark ? 'light' : 'dark';
  applyTheme();
  saveSettings();
  toast(isDark ? '已切换浅色外观' : '已切换深色外观');
}

// ============ 初始化 ============
async function init() {
  await db.openDB();
  await loadSettings();
  await loadBackupMeta();
  applyTheme();
  if (window.matchMedia) {
    window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
      if (state.settings.theme === 'system') applyTheme('system');
    });
  }
  await loadAllData();
  stageHTML = $('#studyView .study-stage').innerHTML;
  bindGlobalEvents();
  render();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
}

async function loadSettings() {
  const saved = await db.get(db.STORES.META, 'settings');
  if (saved && saved.value) {
    const v = { ...saved.value };
    // 兼容旧版 autoSpeak boolean
    if (v.autoSpeakMode === undefined && typeof v.autoSpeak === 'boolean') {
      v.autoSpeakMode = v.autoSpeak ? 'reveal' : 'off';
    }
    state.settings = { ...DEFAULT_SETTINGS, ...v };
  }
}

async function saveSettings() {
  await db.put(db.STORES.META, { key: 'settings', value: state.settings });
}

async function loadBackupMeta() {
  const saved = await db.get(db.STORES.META, 'backupMeta');
  if (saved && saved.value) state.backupMeta = { ...state.backupMeta, ...saved.value };
  try {
    const handleRec = await db.get(db.STORES.META, 'syncFileHandle');
    if (handleRec && handleRec.value) state.syncHandle = handleRec.value;
  } catch (_) {}
}

async function saveBackupMeta() {
  await db.put(db.STORES.META, { key: 'backupMeta', value: state.backupMeta });
  updateBackupDot();
}

function updateBackupDot() {
  const dot = $('#backupDot');
  if (!dot) return;
  const hasData = state.allEntries.length > 0;
  const daysSince = state.backupMeta.lastBackupAt
    ? (Date.now() - state.backupMeta.lastBackupAt) / 86400000
    : Infinity;
  const overdue = hasData && (daysSince >= 7 || (state.backupMeta.reviewsSinceBackup || 0) >= 50);
  dot.hidden = !overdue;
}

async function loadAllData() {
  const today = todayNum();
  const [books, allEntries, logs] = await Promise.all([
    db.getAll(db.STORES.BOOKS),
    db.getAll(db.STORES.ENTRIES),
    db.getAll(db.STORES.LOGS),
  ]);
  state.books = books.sort((a, b) => a.createdAt - b.createdAt || a.id - b.id);
  state.allEntries = allEntries;
  state.logs = logs.sort((a, b) => a.date - b.date);

  const counts = {};
  for (const e of allEntries) {
    if (!counts[e.bookId]) counts[e.bookId] = { total: 0, due: 0 };
    counts[e.bookId].total++;
    if (srs.isDue(e, today)) counts[e.bookId].due++;
  }
  state.entryCounts = counts;

  if (state.currentBookId !== null) {
    state.entries = allEntries.filter((e) => e.bookId === state.currentBookId);
  }
  updateBackupDot();
}

async function selectBook(id) {
  state.currentBookId = id;
  state.view = 'book';
  state.tab = 'all';
  state.search = '';
  state.visibleLimit = PAGE_SIZE;
  state.batchMode = false;
  state.selectedIds.clear();
  if ($('#entrySearch')) $('#entrySearch').value = '';
  state.entries = state.allEntries.filter((e) => e.bookId === id);
  render();
}

async function refreshEntries() {
  await loadAllData();
}

// ============ 视图切换 ============
function showView(view) {
  state.view = view;
  $('#emptyView').hidden = view !== 'empty';
  $('#bookView').hidden = view !== 'book';
  $('#statsView').hidden = view !== 'stats';
  $('#studyView').hidden = view !== 'study';
  $('#navStats').classList.toggle('active', view === 'stats');
}

function render() {
  renderSidebar();
  if (state.session && state.view === 'study') {
    showView('study');
    renderStudy();
    return;
  }
  if (state.view === 'stats') {
    showView('stats');
    renderStatsView();
    return;
  }
  if (!state.books.length) {
    state.currentBookId = null;
    showView('empty');
    return;
  }
  if (state.currentBookId === null || !state.books.some((b) => b.id === state.currentBookId)) {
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
    list.innerHTML = '<div class="list-empty" style="padding:18px 10px;font-size:12.5px;">还没有单词本</div>';
    return;
  }
  list.innerHTML = state.books.map((b) => {
    const active = state.view === 'book' && b.id === state.currentBookId ? ' active' : '';
    const c = state.entryCounts[b.id] || { total: 0, due: 0 };
    const duePill = c.due > 0 ? `<span class="b-due" title="待学 ${c.due}">${c.due}</span>` : '';
    return `<div class="book-item${active}" data-id="${b.id}">
      <span class="b-name">${esc(b.name)}</span>
      <span class="b-badges">${duePill}<span class="b-count">${c.total}</span></span>
    </div>`;
  }).join('');
}

$('#bookList').addEventListener('click', async (e) => {
  const item = e.target.closest('.book-item');
  if (!item) return;
  if (state.session) stopSpeak();
  state.session = null;
  await selectBook(Number(item.dataset.id));
  closeSidebar();
});

// ============ 单词本详情 ============
function currentBook() {
  return state.books.find((b) => b.id === state.currentBookId);
}

function calcStreakDays() {
  const today = todayNum();
  const activeDates = new Set(state.logs.filter((l) => (l.reviewed || 0) > 0).map((l) => l.date));
  let cur = activeDates.has(today) ? today : today - 1;
  let streak = 0;
  while (activeDates.has(cur)) {
    streak++;
    cur--;
  }
  return streak;
}

function getTodayLog() {
  const today = todayNum();
  return state.logs.find((l) => l.date === today) || { date: today, reviewed: 0, pass: 0, hard: 0, fail: 0, newLearned: 0 };
}

function bookStats(entries = state.entries) {
  const today = todayNum();
  const book = currentBook();
  const learnedToday = book && book.statDate === today ? (book.statLearned || 0) : 0;
  let due = 0, reviewDue = 0, newCount = 0, planCount = 0, coolCount = 0, mastered = 0, wrongCount = 0;
  for (const e of entries) {
    const eff = srs.effectiveStatus(e, today);
    if (srs.isDue(e, today)) due++;
    if (srs.isReviewDue(e, today)) reviewDue++;
    if (eff === 'new') newCount++;
    else if (eff === 'plan') planCount++;
    else if (eff === 'cooldown') coolCount++;
    else if (eff === 'mastered') mastered++;
    if ((e.wrongCount || 0) > 0 || eff === 'plan') wrongCount++;
  }
  return { learnedToday, due, reviewDue, newCount, planCount, coolCount, mastered, wrongCount, total: entries.length };
}

function renderBookView() {
  const book = currentBook();
  if (!book) return;
  const stats = bookStats();
  $('#bookTitle').textContent = book.name;
  const phraseCnt = state.entries.filter((e) => /\s/.test(e.term.trim())).length;
  $('#bookCount').textContent = `${stats.total} 个词条${phraseCnt ? ` · 含 ${phraseCnt} 条短语/句子` : ''}`;

  renderStatsRow(stats);
  renderCta(stats);
  syncLauncherControls();
  renderBatchBar();
  renderEntriesList(stats);
}

function renderStatsRow(s) {
  const streak = calcStreakDays();
  const pct = s.total ? Math.round((s.mastered / s.total) * 100) : 0;
  $('#statsRow').innerHTML = `
    <div class="stat-card">
      <div class="s-top">
        <span class="s-label">今日已学</span>
        ${streak > 0 ? `<span class="s-chip">连续 ${streak} 天</span>` : ''}
      </div>
      <span class="s-num accent">${s.learnedToday}</span>
    </div>
    <div class="stat-card">
      <div class="s-top">
        <span class="s-label">待复习 / 新词</span>
      </div>
      <span class="s-num">${s.reviewDue}<span class="s-sub-num"> / ${s.newCount}</span></span>
    </div>
    <div class="stat-card">
      <div class="s-top"><span class="s-label">词库总量</span></div>
      <span class="s-num">${s.total}</span>
    </div>
    <div class="stat-card">
      <div class="s-top">
        <span class="s-label">已掌握</span>
        <span class="s-chip green">${pct}%</span>
      </div>
      <span class="s-num green">${s.mastered}</span>
    </div>
  `;
}

function syncLauncherControls() {
  $$('input[name="direction"]').forEach((r) => { r.checked = r.value === state.settings.direction; });
  $$('input[name="studyMode"]').forEach((r) => { r.checked = r.value === state.settings.studyMode; });
  $$('input[name="studyScope"]').forEach((r) => { r.checked = r.value === state.settings.studyScope; });
  // 默写/拼句固定看中文写英文，盲听固定听英文，隐藏多余的方向切换
  const dirGroup = $('#directionGroup');
  if (dirGroup) {
    const showDir = state.settings.studyMode === 'card';
    dirGroup.classList.toggle('is-disabled', !showDir);
  }
}

function renderCta(s) {
  const cta = $('#ctaTitle');
  const sub = $('#ctaSub');
  const limit = state.settings.sessionLimit || 0;
  const scope = state.settings.studyScope;

  if (s.total === 0) {
    cta.textContent = '单词本还是空的';
    sub.textContent = '点击下方「添加」或「导入」快速建立你的专属词库';
    return;
  }

  const queuePreview = buildQueue(state.entries, scope, false);
  const count = queuePreview.length;

  if (count === 0) {
    if (scope === 'review') {
      cta.textContent = '今日到期复习已全部完成';
      sub.textContent = s.newCount ? `还有 ${s.newCount} 条新词，可切换「智能」或「仅新词」继续学习` : '太棒了，保持节奏明天见';
    } else if (scope === 'new') {
      cta.textContent = '没有未学的新词了';
      sub.textContent = '可以导入更多词汇，或切换「仅复习」巩固已有词条';
    } else if (scope === 'wrong') {
      cta.textContent = '暂无错词记录';
      sub.textContent = '学习过程中点「忘了」的词会自动归入错词本';
    } else {
      cta.textContent = s.newCount > 0 ? '今日学习额度已达标' : '当前没有待复习的内容';
      sub.textContent = s.newCount > 0
        ? `今日新词上限（${state.settings.dailyNewLimit} 条）已完成，切到「仅新词」可继续加练`
        : '所有词条都在冷却或已掌握，休息一下明天见';
    }
    return;
  }

  const scopeNames = { smart: '智能混合', review: '到期复习', new: '新词学习', wrong: '错词巩固' };
  const limitText = limit > 0 ? ` · 每轮上限 ${limit} 条` : '';
  cta.textContent = `本轮准备 ${count} 条`;
  const parts = [];
  if (s.reviewDue) parts.push(`到期复习 ${s.reviewDue}`);
  if (s.newCount) parts.push(`新词 ${s.newCount}`);
  sub.textContent = `${scopeNames[scope]}（${parts.join(' · ') || `共 ${s.total} 条`}）${limitText}`;
}

// ============ 词条列表（筛选、排序、分页、批量） ============
function filteredEntries() {
  const today = todayNum();
  const q = state.search.trim().toLowerCase();
  let list = state.entries;

  if (state.tab === 'due') list = list.filter((e) => srs.isDue(e, today));
  else if (state.tab === 'new') list = list.filter((e) => srs.effectiveStatus(e, today) === 'new');
  else if (state.tab === 'plan') list = list.filter((e) => srs.effectiveStatus(e, today) === 'plan');
  else if (state.tab === 'cooldown') list = list.filter((e) => srs.effectiveStatus(e, today) === 'cooldown');
  else if (state.tab === 'mastered') list = list.filter((e) => e.status === 'mastered');

  if (q) {
    list = list.filter((e) =>
      e.term.toLowerCase().includes(q) ||
      e.meaning.toLowerCase().includes(q) ||
      (e.phonetic || '').toLowerCase().includes(q) ||
      (e.example || '').toLowerCase().includes(q) ||
      (e.note || '').toLowerCase().includes(q)
    );
  }

  const sorted = [...list];
  if (state.sort === 'az') {
    sorted.sort((a, b) => a.term.localeCompare(b.term, 'en', { sensitivity: 'base' }));
  } else if (state.sort === 'wrong') {
    sorted.sort((a, b) => (b.wrongCount || 0) - (a.wrongCount || 0) || b.id - a.id);
  } else if (state.sort === 'due') {
    const rank = (e) => {
      const eff = srs.effectiveStatus(e, today);
      if (eff === 'plan' && srs.isDue(e, today)) return 0;
      if (eff === 'pool' && srs.isDue(e, today)) return 1;
      if (eff === 'new') return 2;
      if (eff === 'plan') return 3;
      if (eff === 'cooldown') return 4;
      return 5;
    };
    sorted.sort((a, b) => rank(a) - rank(b) || (a.nextDue ?? 999999) - (b.nextDue ?? 999999) || b.id - a.id);
  } else {
    sorted.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0) || b.id - a.id);
  }
  return sorted;
}

function renderBatchBar() {
  const bar = $('#batchBar');
  const toggleBtn = $('#btnBatchToggle');
  if (bar) bar.hidden = !state.batchMode;
  if (toggleBtn) toggleBtn.classList.toggle('active-pill', state.batchMode);
  if (!state.batchMode) return;
  const cnt = state.selectedIds.size;
  $('#batchCount').textContent = `已选 ${cnt} 项`;
  $('#batchMove').disabled = cnt === 0 || state.books.length < 2;
  $('#batchReset').disabled = cnt === 0;
  $('#batchDelete').disabled = cnt === 0;
}

function renderEntriesList(statsInput = null) {
  const today = todayNum();
  const s = statsInput || bookStats();
  const tabCounts = {
    all: s.total,
    due: s.due,
    new: s.newCount,
    plan: s.planCount,
    cooldown: s.coolCount,
    mastered: s.mastered,
  };
  const tabLabels = { all: '全部', due: '待复习', new: '新词', plan: '计划中', cooldown: '冷却中', mastered: '已掌握' };
  $$('#entryTabs .tab').forEach((t) => {
    const k = t.dataset.tab;
    t.classList.toggle('active', k === state.tab);
    t.innerHTML = `${tabLabels[k]}<span class="t-n">${tabCounts[k] ?? 0}</span>`;
  });

  if ($('#entrySort')) $('#entrySort').value = state.sort;

  const list = filteredEntries();
  const box = $('#entriesList');

  if (state.batchMode && $('#batchSelectAll')) {
    $('#batchSelectAll').checked = list.length > 0 && list.every((e) => state.selectedIds.has(e.id));
  }

  if (!list.length) {
    const emptyMsgs = {
      all: '还没有词条，点击右上角「添加」或「导入」开始积累',
      due: '当前没有待复习的词条',
      new: '当前没有未学的新词',
      plan: '当前没有进行中的复习计划',
      cooldown: '当前没有处于冷却中的词条',
      mastered: '还没有已掌握的词条',
    };
    box.innerHTML = `<div class="list-empty"><div class="le-icon">✦</div>${emptyMsgs[state.tab] || '暂无内容'}${state.search ? '<br>（当前有搜索关键词过滤）' : ''}</div>`;
    return;
  }

  const slice = list.slice(0, state.visibleLimit);
  const rowsHtml = slice.map((e) => {
    const badge = srs.statusBadge(e, today);
    const meta = srs.nextDueLabel(e, today);
    const checked = state.selectedIds.has(e.id) ? 'checked' : '';
    const checkCol = state.batchMode
      ? `<label class="row-check"><input type="checkbox" data-check="${e.id}" ${checked}></label>`
      : '';
    const wrongChip = (e.wrongCount || 0) > 0
      ? `<span class="e-wrong" title="累计点忘了 ${e.wrongCount} 次">错 ${e.wrongCount}</span>` : '';
    const exLine = e.example
      ? `<div class="e-example" title="${esc(e.example)}">${esc(e.example)}</div>` : '';
    const reactBtn = e.status === 'mastered'
      ? `<button class="icon-btn" data-act="reactivate" data-id="${e.id}" title="重新激活">激活</button>` : '';
    return `<div class="entry-row${state.selectedIds.has(e.id) ? ' selected' : ''}">
      ${checkCol}
      <div class="e-main">
        <div class="e-line1">
          <span class="e-term" title="${esc(e.term)}">${esc(e.term)}</span>
          ${e.phonetic ? `<span class="e-phon">${esc(e.phonetic)}</span>` : ''}
        </div>
        <div class="e-meaning" title="${esc(e.meaning)}">${esc(e.meaning)}</div>
        ${exLine}
      </div>
      <div class="e-right">
        <div class="e-tags">
          ${wrongChip}
          <span class="e-badge ${badge.cls}">${badge.text}</span>
          <span class="e-meta">${esc(meta)}</span>
        </div>
        <div class="e-actions">
          <button class="icon-btn" data-act="speak" data-id="${e.id}" title="朗读">朗读</button>
          ${reactBtn}
          <button class="icon-btn" data-act="edit" data-id="${e.id}">编辑</button>
          <button class="icon-btn danger-text" data-act="delete" data-id="${e.id}">删除</button>
        </div>
      </div>
    </div>`;
  }).join('');

  const moreHtml = list.length > slice.length
    ? `<div class="load-more-wrap"><button class="btn ghost sm" id="btnLoadMore">加载更多（剩余 ${list.length - slice.length} 条）</button></div>`
    : '';

  box.innerHTML = rowsHtml + moreHtml;
}

// ============ 统计仪表盘 ============
function renderStatsView() {
  const today = todayNum();
  const entries = state.allEntries;
  const totalEntries = entries.length;
  const mastered = entries.filter((e) => e.status === 'mastered').length;
  const masteredPct = totalEntries ? Math.round((mastered / totalEntries) * 100) : 0;

  let totalReviews = 0, totalPass = 0, totalHard = 0;
  for (const l of state.logs) {
    totalReviews += l.reviewed || 0;
    totalPass += l.pass || 0;
    totalHard += l.hard || 0;
  }
  const accPct = totalReviews ? Math.round(((totalPass + totalHard * 0.5) / totalReviews) * 100) : 0;
  const streak = calcStreakDays();

  // 近 30 天热力图
  const logMap = new Map(state.logs.map((l) => [l.date, l.reviewed || 0]));
  const heatCells = [];
  for (let i = 29; i >= 0; i--) {
    const d = today - i;
    const cnt = logMap.get(d) || 0;
    const lvl = cnt === 0 ? 0 : cnt < 10 ? 1 : cnt < 25 ? 2 : cnt < 50 ? 3 : 4;
    const label = srs.dayNumberToLabel(d);
    heatCells.push(`<div class="heat-cell lv-${lvl}" title="${label}：学习 ${cnt} 次"><span>${i === 0 ? '今' : ''}</span></div>`);
  }

  // 未来 7 天到期预测
  const forecast = srs.forecastDue(entries, today, 7);
  const maxForecast = Math.max(1, ...forecast.map((f) => f.count));
  const barsHtml = forecast.map((f, idx) => {
    const h = Math.round((f.count / maxForecast) * 100);
    return `<div class="bar-col">
      <span class="bar-val">${f.count}</span>
      <div class="bar-track"><div class="bar-fill${idx === 0 ? ' today' : ''}" style="height:${Math.max(4, h)}%"></div></div>
      <span class="bar-lbl">${esc(f.label)}</span>
    </div>`;
  }).join('');

  // 高频错词榜 Top 10
  const hardWords = entries
    .filter((e) => (e.wrongCount || 0) > 0)
    .sort((a, b) => (b.wrongCount || 0) - (a.wrongCount || 0))
    .slice(0, 10);

  const bookMap = new Map(state.books.map((b) => [b.id, b.name]));
  const hardListHtml = hardWords.length
    ? hardWords.map((e, i) => `
      <div class="hard-row">
        <span class="hard-rank">${i + 1}</span>
        <div class="hard-info">
          <div class="hard-term">${esc(e.term)}</div>
          <div class="hard-mean">${esc(e.meaning)} · <span class="hard-book">${esc(bookMap.get(e.bookId) || '')}</span></div>
        </div>
        <span class="e-wrong">忘了 ${e.wrongCount} 次</span>
        <button class="icon-btn" data-stat-speak="${esc(e.term)}">朗读</button>
      </div>`).join('')
    : '<div class="list-empty" style="padding:26px 12px;">暂无高频错词记录，继续保持！</div>';

  $('#statsContent').innerHTML = `
    <div class="stats-row">
      <div class="stat-card">
        <div class="s-top"><span class="s-label">连续学习</span></div>
        <span class="s-num accent">${streak}<span class="s-unit"> 天</span></span>
      </div>
      <div class="stat-card">
        <div class="s-top"><span class="s-label">累计复习</span></div>
        <span class="s-num">${totalReviews}<span class="s-unit"> 次</span></span>
      </div>
      <div class="stat-card">
        <div class="s-top"><span class="s-label">记忆正确率</span></div>
        <span class="s-num green">${totalReviews ? accPct + '%' : '—'}</span>
      </div>
      <div class="stat-card">
        <div class="s-top"><span class="s-label">已掌握词条</span><span class="s-chip green">${masteredPct}%</span></div>
        <span class="s-num">${mastered}<span class="s-sub-num"> / ${totalEntries}</span></span>
      </div>
    </div>

    <div class="analytics-grid">
      <div class="card-panel analytics-card">
        <div class="ac-head">
          <div>
            <h3>近 30 天学习活跃度</h3>
            <p class="ac-sub">每日复习次数分布（悬停查看详情）</p>
          </div>
          <div class="heat-legend">
            <span>少</span>
            <i class="lv-0"></i><i class="lv-1"></i><i class="lv-2"></i><i class="lv-3"></i><i class="lv-4"></i>
            <span>多</span>
          </div>
        </div>
        <div class="heatmap-grid">${heatCells.join('')}</div>
      </div>

      <div class="card-panel analytics-card">
        <div class="ac-head">
          <div>
            <h3>未来 7 天到期复习预测</h3>
            <p class="ac-sub">不含尚未开始的新词</p>
          </div>
        </div>
        <div class="forecast-bars">${barsHtml}</div>
      </div>
    </div>

    <div class="card-panel analytics-card" style="margin-top:16px;">
      <div class="ac-head">
        <div>
          <h3>高频错词榜</h3>
          <p class="ac-sub">最容易遗忘的 Top 10 词条</p>
        </div>
        ${hardWords.length ? '<button class="btn primary sm" id="btnDrillHard">专项练习这些错词</button>' : ''}
      </div>
      <div class="hard-list">${hardListHtml}</div>
    </div>
  `;

  $('#statsContent').querySelectorAll('[data-stat-speak]').forEach((btn) => {
    btn.addEventListener('click', () => speakText(btn.dataset.statSpeak, { btn }));
  });
  const drillBtn = $('#btnDrillHard');
  if (drillBtn) {
    drillBtn.addEventListener('click', () => startCustomStudy(hardWords, 'wrong'));
  }
}

// ============ 词条添加 / 编辑（内嵌自动查词补全） ============
function openEntryModal(entry = null, seed = '', onSavedInStudy = null) {
  const isEdit = !!entry;
  const modal = openModal({
    title: isEdit ? '编辑词条' : '添加词条',
    body: `
      <div class="form-row">
        <label>单词 / 句子 <span class="opt">必填</span></label>
        <div class="input-with-btn">
          <input class="form-input" id="fTerm" value="${esc(entry?.term || seed)}" placeholder="例如：resilient 或 How's it going?">
          <button type="button" class="btn ghost sm" id="fAutoLookup" title="联网自动填充音标、释义与例句">✨ 自动补全</button>
        </div>
      </div>
      <div class="form-row">
        <label>中文释义 <span class="opt">必填</span></label>
        <input class="form-input" id="fMeaning" value="${esc(entry?.meaning || '')}" placeholder="例如：有韧性的；最近怎么样">
      </div>
      <div class="form-row">
        <label>音标 <span class="opt">选填</span></label>
        <input class="form-input" id="fPhonetic" value="${esc(entry?.phonetic || '')}" placeholder="例如：/rɪˈzɪliənt/">
      </div>
      <div class="form-row">
        <label>常用例句 <span class="opt">选填</span></label>
        <textarea class="form-textarea sm" id="fExample" placeholder="例如：She is remarkably resilient under pressure.">${esc(entry?.example || '')}</textarea>
      </div>
      <div class="form-row">
        <label>备注 <span class="opt">选填</span></label>
        <textarea class="form-textarea sm" id="fNote" placeholder="易混淆点、固定搭配、口语场景…">${esc(entry?.note || '')}</textarea>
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
        // 检查改名后是否与同本其他词条冲突
        const bookEntries = await db.entriesOfBook(entry.bookId);
        const dup = bookEntries.some((x) => x.id !== entry.id && x.term.trim().toLowerCase() === term.toLowerCase());
        if (dup) { toast(`「${term}」已存在于该单词本`, 'err'); return false; }
        Object.assign(entry, { term, meaning, phonetic, example, note });
        await db.put(db.STORES.ENTRIES, entry);
        toast('已保存');
      } else {
        const bookEntries = await db.entriesOfBook(state.currentBookId);
        const dup = bookEntries.some((x) => x.term.trim().toLowerCase() === term.toLowerCase());
        if (dup) { toast(`「${term}」已存在于当前单词本`, 'err'); return false; }
        const e = srs.newEntry(state.currentBookId, { term, meaning, phonetic, example, note });
        await db.put(db.STORES.ENTRIES, e);
        toast('已添加');
      }
      await refreshEntries();
      if (onSavedInStudy) onSavedInStudy();
      else render();
      return true;
    },
  });

  const autoBtn = modal.root.querySelector('#fAutoLookup');
  autoBtn.addEventListener('click', async () => {
    const term = modal.root.querySelector('#fTerm').value.trim();
    if (!term) { toast('请先输入英文单词或短语', 'err'); return; }
    autoBtn.disabled = true;
    autoBtn.textContent = '查询中…';
    const r = await lookupWord(term);
    autoBtn.disabled = false;
    autoBtn.textContent = '✨ 自动补全';
    if (!r) { toast('未查询到词典结果', 'warn'); return; }
    const fMean = modal.root.querySelector('#fMeaning');
    const fPhon = modal.root.querySelector('#fPhonetic');
    const fEx = modal.root.querySelector('#fExample');
    const fNote = modal.root.querySelector('#fNote');
    if (!fMean.value.trim() && r.zh) fMean.value = r.zh;
    if (!fPhon.value.trim() && r.phonetic) fPhon.value = r.phonetic;
    if (!fEx.value.trim() && r.example) fEx.value = r.example;
    if (!fNote.value.trim()) {
      const f = toEntryFields(r);
      if (f.note) fNote.value = f.note;
    }
    toast('已自动填充空白字段');
  });

  if (!isEdit) setTimeout(() => $('#fTerm')?.focus(), 50);
}

// ============ 学习队列构建与核心流程 ============
function buildQueue(entries, scope = state.settings.studyScope, applyDailyQuota = true) {
  const today = todayNum();
  const limit = state.settings.sessionLimit || 0;

  // 复习池细分：逾期 plan 最优先 -> 到期 pool
  const planDue = shuffle(entries.filter((e) => srs.effectiveStatus(e, today) === 'plan' && srs.isDue(e, today)));
  const poolDue = shuffle(entries.filter((e) => srs.effectiveStatus(e, today) === 'pool' && srs.isDue(e, today)));
  const reviewDue = [...planDue, ...poolDue];
  const newList = shuffle(entries.filter((e) => e.status === 'new'));

  let picked = [];
  if (scope === 'review') {
    picked = reviewDue;
  } else if (scope === 'new') {
    picked = newList;
  } else if (scope === 'wrong') {
    picked = [...entries]
      .filter((e) => (e.wrongCount || 0) > 0 || srs.effectiveStatus(e, today) === 'plan')
      .sort((a, b) => (b.wrongCount || 0) - (a.wrongCount || 0));
  } else {
    // smart：先清到期复习，再按今日新词上限补充新词
    const todayLog = getTodayLog();
    const newQuota = applyDailyQuota
      ? Math.max(0, (state.settings.dailyNewLimit ?? 20) - (todayLog.newLearned || 0))
      : (state.settings.dailyNewLimit ?? 20);
    picked = [...reviewDue, ...newList.slice(0, newQuota)];
  }

  if (limit > 0) picked = picked.slice(0, limit);
  return picked.map((e) => ({ id: e.id, isRequeue: false }));
}

async function startStudy(scopeOverride = null) {
  stopSpeak();
  await loadAllData();
  const scope = scopeOverride || state.settings.studyScope;
  const queue = buildQueue(state.entries, scope, true);
  launchSession(queue, scope);
}

function startCustomStudy(entriesList, scope = 'wrong') {
  stopSpeak();
  const queue = entriesList.map((e) => ({ id: e.id, isRequeue: false }));
  launchSession(queue, scope);
}

function launchSession(queue, scope) {
  const mode = state.settings.studyMode || 'card';
  // 默写与拼句固定为中文出题、英文作答；盲听固定听英文
  const direction = (mode === 'type' || mode === 'scramble')
    ? 'zh2en'
    : (mode === 'listen' ? 'en2zh' : state.settings.direction);

  state.session = {
    queue,
    totalInitial: queue.length,
    idx: 0,
    revealed: false,
    direction,
    mode,
    scope,
    history: [],
    pass: 0,
    hard: 0,
    fail: 0,
    practice: null,
    spokenForIdx: -1,
  };
  showView('study');
  renderStudy();
}

function sessionItem() {
  const s = state.session;
  if (!s || s.idx >= s.queue.length) return null;
  return s.queue[s.idx];
}

function sessionEntry() {
  const item = sessionItem();
  if (!item) return null;
  return state.allEntries.find((e) => e.id === item.id) || null;
}

// 文本标准化比对（忽略大小写、多余空格、常见标点）
function normAnswer(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[’‘]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[.,!?;:()（）[\]/]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenizeNorm(text) {
  const n = normAnswer(text);
  return n ? n.split(' ') : [];
}

// 拆分句型模板为原子词块：保留括号整体，并将粘连词尾的省略号独立拆出
function tokenizeTemplateRaw(text) {
  const s = String(text || '').trim();
  if (!s) return [];
  const out = [];
  const re = /[\(（][^\)）]+[\)）]|\.{2,}|…+|[^\s()（）]+/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const tok = m[0];
    if (!/^[\(（]/.test(tok) && /(?:\.{2,}|…+)[?!.,;:]*$/.test(tok) && !/^(?:\.{2,}|…+)[?!.,;:]*$/.test(tok)) {
      const idx = tok.search(/\.{2,}|…+/);
      const head = tok.slice(0, idx);
      const tail = tok.slice(idx);
      if (head) out.push(head);
      if (tail) out.push(tail);
    } else {
      out.push(tok);
    }
  }
  return out;
}

// 解析模板词块：区分固定词（word）、斜杠多选（alt）与占位填空槽（slot）
function parseTemplateSegments(term) {
  return tokenizeTemplateRaw(term).map((raw) => {
    if (/^[\(（][^\)）]+[\)）]$/.test(raw) || /^(?:\.{2,}|…+)[?!.,;:]*$/.test(raw) || /^(?:sth|sb|xxx)[?!.,;:]*$/i.test(raw)) {
      return { kind: 'slot', raw };
    }
    if (/^[A-Za-z][A-Za-z'-]*(?:\/[A-Za-z][A-Za-z'-]*)+[?!.,;:]*$/.test(raw)) {
      const options = raw.replace(/[?!.,;:]+$/, '').split('/').map((x) => normAnswer(x)).filter(Boolean);
      if (options.length >= 2) return { kind: 'alt', raw, options };
    }
    return { kind: 'word', raw, norm: normAnswer(raw) };
  }).filter((seg) => seg.kind !== 'word' || seg.norm);
}

function hasTemplatePlaceholder(term) {
  return parseTemplateSegments(term).some((seg) => seg.kind === 'slot' || seg.kind === 'alt');
}

// 模板感知默写匹配：占位槽可留空或填入任意具体词，固定词干须准确匹配
function matchTemplateAnswer(term, actual) {
  const userTokens = tokenizeNorm(actual);
  if (!userTokens.length) return false;
  const segments = parseTemplateSegments(term);
  if (!segments.length) return false;

  const memo = new Map();
  function dfs(i, j) {
    if (i === segments.length) return j === userTokens.length;
    const key = `${i}:${j}`;
    if (memo.has(key)) return memo.get(key);

    const seg = segments[i];
    let ok = false;
    if (seg.kind === 'slot') {
      for (let k = 0; k <= userTokens.length - j; k++) {
        if (dfs(i + 1, j + k)) { ok = true; break; }
      }
    } else if (seg.kind === 'alt') {
      if (j < userTokens.length && seg.options.includes(userTokens[j]) && dfs(i + 1, j + 1)) {
        ok = true;
      } else if (
        j + seg.options.length <= userTokens.length &&
        seg.options.every((opt, idx) => userTokens[j + idx] === opt) &&
        dfs(i + 1, j + seg.options.length)
      ) {
        ok = true;
      }
    } else {
      const parts = seg.norm.split(' ').filter(Boolean);
      if (
        j + parts.length <= userTokens.length &&
        parts.every((pt, idx) => userTokens[j + idx] === pt) &&
        dfs(i + 1, j + parts.length)
      ) {
        ok = true;
      }
    }
    memo.set(key, ok);
    return ok;
  }

  return dfs(0, 0);
}

function initPracticeState(entry, mode) {
  if (mode === 'type') {
    return {
      type: 'type',
      value: '',
      hintLevel: 0,
      submitted: false,
      isCorrect: false,
      isTemplate: hasTemplatePlaceholder(entry.term),
    };
  }
  if (mode === 'scramble') {
    const segments = parseTemplateSegments(entry.term);
    if (segments.length < 2) {
      // 单词自动回退为拼写输入框
      return {
        type: 'type',
        value: '',
        hintLevel: 0,
        submitted: false,
        isCorrect: false,
        fallbackFromScramble: true,
        isTemplate: hasTemplatePlaceholder(entry.term),
      };
    }
    const tokens = segments.map((seg) => ({ word: seg.raw, isSlot: seg.kind === 'slot' }));
    let bank = tokens.map((t, idx) => ({ id: idx, word: t.word, isSlot: t.isSlot }));
    // 确保打乱顺序与原顺序不同
    for (let tries = 0; tries < 5; tries++) {
      bank = shuffle(bank);
      if (bank.some((b, i) => b.word !== tokens[i].word)) break;
    }
    return { type: 'scramble', tokens, bank, picked: [], submitted: false, isCorrect: false };
  }
  return null;
}

function renderStudy() {
  const s = state.session;
  if (!s) return;
  const stage = $('#studyView .study-stage');
  if (stage && !stage.querySelector('#studyCard')) stage.innerHTML = stageHTML;

  const modeLabels = { card: '闪卡', type: '默写', scramble: '拼句', listen: '盲听' };
  $('#studyModePill').textContent = modeLabels[s.mode] || '闪卡';
  $('#undoBtn').disabled = s.history.length === 0;
  $('#studyEditBtn').disabled = !sessionEntry();

  const total = s.queue.length;
  const doneCount = Math.min(s.idx, total);
  const pct = total ? Math.round((doneCount / total) * 100) : 100;
  $('#studyProgressFill').style.width = `${pct}%`;
  $('#studyProgress').textContent = `${Math.min(s.idx + 1, total)} / ${total}`;

  const entry = sessionEntry();
  if (!entry) {
    renderStudyDone();
    return;
  }

  if (!s.practice || s.practice.entryId !== entry.id || s.practice.idx !== s.idx) {
    const p = initPracticeState(entry, s.mode);
    s.practice = p ? { ...p, entryId: entry.id, idx: s.idx } : null;
  }

  renderCard(entry);

  // 自动朗读（盲听模式始终自动播，普通英→中且开启「出题时朗读」时自动播）
  if (s.spokenForIdx !== s.idx) {
    s.spokenForIdx = s.idx;
    const shouldAutoFront = s.mode === 'listen' || (s.mode === 'card' && s.direction === 'en2zh' && state.settings.autoSpeakMode === 'front');
    if (shouldAutoFront) {
      setTimeout(() => {
        if (state.session === s && s.idx === s.spokenForIdx) {
          speakText(entry.term, { btn: $('#speakBtn') });
        }
      }, 120);
    }
  }
}

function dynamicFontClass(text) {
  const len = String(text || '').length;
  if (len > 48) return 'sz-xs';
  if (len > 26) return 'sz-sm';
  if (len > 14) return 'sz-md';
  return 'sz-lg';
}

function renderCard(entry) {
  const s = state.session;
  const item = sessionItem();
  const en2zh = s.direction === 'en2zh';
  const isListen = s.mode === 'listen';
  const today = todayNum();

  // 重置卡片拖动样式
  const card = $('#studyCard');
  card.style.transform = '';
  card.classList.remove('swiping-left', 'swiping-right');

  // 状态徽标
  const badge = srs.statusBadge(entry, today);
  let chips = `<span class="e-badge ${badge.cls}">${badge.text}</span>`;
  if (srs.effectiveStatus(entry, today) === 'plan') {
    chips = `<span class="e-badge badge-due">复习计划 第 ${Math.min((entry.planStep || 0) + 1, 4)}/4 次</span>`;
  }
  if (entry.streak > 0 && entry.status !== 'mastered') {
    chips += `<span class="e-badge badge-done">连对 ${entry.streak}</span>`;
  }
  if (item && item.isRequeue) {
    chips += '<span class="e-badge badge-requeue">本轮回炉巩固</span>';
  }
  $('#cardStatus').innerHTML = chips;

  // 正面文本
  const cardText = $('#cardText');
  cardText.classList.remove('sz-lg', 'sz-md', 'sz-sm', 'sz-xs', 'is-zh', 'is-listen-mask');
  if (isListen && !s.revealed) {
    cardText.textContent = '听音辨义';
    cardText.classList.add('is-zh', 'is-listen-mask', 'sz-md');
  } else {
    const frontText = en2zh ? entry.term : entry.meaning;
    cardText.textContent = frontText;
    cardText.classList.add(dynamicFontClass(frontText));
    if (!en2zh) cardText.classList.add('is-zh');
  }

  // 正面音标
  const fp = $('#frontPhonetic');
  const showFrontPhonetic = en2zh && entry.phonetic && (!isListen || s.revealed);
  fp.textContent = showFrontPhonetic ? entry.phonetic : '';
  fp.hidden = !showFrontPhonetic;

  // 音频控制行（英文可见或盲听模式才显示，中→英翻面前隐藏防止剧透）
  const showAudio = en2zh || isListen || s.revealed;
  $('#cardAudioRow').hidden = !showAudio;

  // 默写 / 拼句交互区
  const practiceArea = $('#practiceArea');
  if (s.practice) {
    practiceArea.hidden = false;
    renderPracticeArea(entry, s.practice);
  } else {
    practiceArea.hidden = true;
    practiceArea.innerHTML = '';
  }

  // 背面答案
  $('#cardBack').hidden = !s.revealed;
  if (s.revealed) {
    const backPhon = $('#cardPhonetic');
    backPhon.textContent = !en2zh && entry.phonetic ? entry.phonetic : '';
    backPhon.hidden = !(!en2zh && entry.phonetic);

    $('#cardAnswer').textContent = en2zh ? entry.meaning : entry.term;
    $('#cardAnswer').className = `card-answer ${dynamicFontClass(en2zh ? entry.meaning : entry.term)}`;

    const exWrap = $('#cardExampleWrap');
    if (entry.example) {
      $('#cardExample').textContent = entry.example;
      exWrap.hidden = false;
    } else {
      exWrap.hidden = true;
    }

    const noteEl = $('#cardNote');
    noteEl.textContent = entry.note || '';
    noteEl.hidden = !entry.note;
  }

  // 底部提示与三档判定按钮预览
  const hint = $('#cardHint');
  if (s.revealed) {
    hint.style.visibility = 'hidden';
  } else {
    hint.style.visibility = 'visible';
    hint.textContent = isListen
      ? '先听发音回忆意思，点击卡片或按空格查看答案'
      : s.practice
        ? '完成后点击核对，或按空格直接查看答案'
        : '点击卡片或按空格键翻开';
  }

  const opts = { ...srsOpts(), today };
  const isReq = item && item.isRequeue;
  $('#subAgain').textContent = isReq ? '继续回炉' : srs.previewNextLabel(entry, 'again', opts);
  $('#subHard').textContent = isReq ? '结束回炉' : srs.previewNextLabel(entry, 'hard', opts);
  $('#subGood').textContent = isReq ? '巩固完成' : srs.previewNextLabel(entry, 'good', opts);

  $('#btnAgain').disabled = !s.revealed;
  $('#btnHard').disabled = !s.revealed;
  $('#btnGood').disabled = !s.revealed;
  $('#judgeRow').style.display = '';
  $('.kbd-tips').style.display = '';
}

function renderDiffHtml(expected, actual, isCorrect = false) {
  const segments = parseTemplateSegments(expected);
  if (isCorrect) {
    return segments.map((seg) =>
      `<span class="diff-tok ${seg.kind === 'slot' ? 'slot' : 'ok'}">${esc(seg.raw)}</span>`
    ).join(' ');
  }

  // 对必填词干做保序 LCS 对齐，避免漏写一词导致整句全红；占位槽始终以柔和虚线样式呈现
  const userTokens = tokenizeNorm(actual);
  const reqIndices = [];
  segments.forEach((seg, idx) => {
    if (seg.kind !== 'slot') reqIndices.push(idx);
  });

  const m = reqIndices.length;
  const n = userTokens.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  const segMatchesTok = (seg, tok) => (seg.kind === 'alt' ? seg.options.includes(tok) : seg.norm === tok);

  for (let i = m - 1; i >= 0; i--) {
    const seg = segments[reqIndices[i]];
    for (let j = n - 1; j >= 0; j--) {
      if (segMatchesTok(seg, userTokens[j])) dp[i][j] = 1 + dp[i + 1][j + 1];
      else dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const matchedSegIdx = new Set();
  let i = 0, j = 0;
  while (i < m && j < n) {
    const segIdx = reqIndices[i];
    if (segMatchesTok(segments[segIdx], userTokens[j])) {
      matchedSegIdx.add(segIdx);
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i++;
    } else {
      j++;
    }
  }

  return segments.map((seg, idx) => {
    if (seg.kind === 'slot') return `<span class="diff-tok slot" title="占位填空处">${esc(seg.raw)}</span>`;
    const ok = matchedSegIdx.has(idx);
    return `<span class="diff-tok ${ok ? 'ok' : 'miss'}">${esc(seg.raw)}</span>`;
  }).join(' ');
}

function renderPracticeArea(entry, p) {
  const box = $('#practiceArea');
  if (p.type === 'type') {
    const hintText = p.hintLevel > 0 ? buildTypingHint(entry.term, p.hintLevel) : '';
    const feedback = p.submitted
      ? `<div class="practice-feedback ${p.isCorrect ? 'ok' : 'err'}">
          <span>${p.isCorrect ? '✓ 拼写正确' : '✕ 与参考有差异'}</span>
          <div class="diff-line">${renderDiffHtml(entry.term, p.value, p.isCorrect)}</div>
        </div>`
      : '';
    box.innerHTML = `
      ${p.fallbackFromScramble ? '<div class="practice-sub">单词自动切换为拼写练习</div>' : ''}
      ${p.isTemplate ? '<div class="practice-template-tip">句型模板：占位处（如 … / sth / 括号内容）可留空或直接填入具体词</div>' : ''}
      ${hintText ? `<div class="practice-hint">提示：<code>${esc(hintText)}</code></div>` : ''}
      <div class="type-row">
        <input type="text" class="type-input" id="practiceInput" value="${esc(p.value)}" placeholder="${p.isTemplate ? '输入句型主干（占位处可留空或填具体词）…' : '输入对应的英文…'}" autocomplete="off" spellcheck="false" ${p.submitted ? 'disabled' : ''}>
        ${!p.submitted ? '<button type="button" class="btn ghost sm" id="btnPracticeHint">提示</button><button type="button" class="btn primary sm" id="btnPracticeCheck">核对</button>' : ''}
      </div>
      ${feedback}
    `;
    const inp = box.querySelector('#practiceInput');
    if (inp && !p.submitted) {
      inp.addEventListener('input', () => { p.value = inp.value; });
      inp.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          e.stopPropagation();
          submitTypingPractice(entry, p);
        }
      });
      setTimeout(() => inp.focus(), 40);
    }
    const hintBtn = box.querySelector('#btnPracticeHint');
    if (hintBtn) {
      hintBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        p.hintLevel++;
        renderPracticeArea(entry, p);
      });
    }
    const chkBtn = box.querySelector('#btnPracticeCheck');
    if (chkBtn) {
      chkBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        submitTypingPractice(entry, p);
      });
    }
    return;
  }

  // 拼句模式
  const pickedHtml = p.picked.length
    ? p.picked.map((tok, i) => `<button type="button" class="word-chip picked${tok.isSlot ? ' is-slot' : ''}" data-unpick="${i}" ${p.submitted ? 'disabled' : ''}>${esc(tok.word)}</button>`).join('')
    : '<span class="tray-placeholder">点击下方词块按顺序拼出完整句子</span>';

  const pickedIds = new Set(p.picked.map((x) => x.id));
  const bankHtml = p.bank.map((tok) => {
    const used = pickedIds.has(tok.id);
    return `<button type="button" class="word-chip${used ? ' used' : ''}${tok.isSlot ? ' is-slot' : ''}" data-pick="${tok.id}" ${used || p.submitted ? 'disabled' : ''}>${esc(tok.word)}</button>`;
  }).join('');

  const feedback = p.submitted
    ? `<div class="practice-feedback ${p.isCorrect ? 'ok' : 'err'}">
        <span>${p.isCorrect ? '✓ 语序完全正确' : '✕ 语序有误，对照下方参考句子'}</span>
      </div>`
    : '';

  box.innerHTML = `
    <div class="scramble-tray">${pickedHtml}</div>
    <div class="scramble-bank">${bankHtml}</div>
    ${!p.submitted ? `
      <div class="scramble-actions">
        <button type="button" class="btn ghost sm" id="btnScrambleClear">清空</button>
        <button type="button" class="btn ghost sm" id="btnScrambleHint">提示下一词</button>
        <button type="button" class="btn primary sm" id="btnScrambleCheck" ${p.picked.length === 0 ? 'disabled' : ''}>核对</button>
      </div>` : ''}
    ${feedback}
  `;

  box.querySelectorAll('[data-pick]').forEach((b) => {
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      const id = Number(b.dataset.pick);
      const tok = p.bank.find((x) => x.id === id);
      if (tok) {
        p.picked.push(tok);
        if (p.picked.length === p.tokens.length) submitScramblePractice(entry, p);
        else renderPracticeArea(entry, p);
      }
    });
  });
  box.querySelectorAll('[data-unpick]').forEach((b) => {
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      p.picked.splice(Number(b.dataset.unpick), 1);
      renderPracticeArea(entry, p);
    });
  });
  const clearBtn = box.querySelector('#btnScrambleClear');
  if (clearBtn) {
    clearBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      p.picked = [];
      renderPracticeArea(entry, p);
    });
  }
  const hintBtn = box.querySelector('#btnScrambleHint');
  if (hintBtn) {
    hintBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      const nextIdx = p.picked.length;
      if (nextIdx >= p.tokens.length) return;
      const targetWord = p.tokens[nextIdx].word;
      const usedIds = new Set(p.picked.map((x) => x.id));
      const match = p.bank.find((x) => !usedIds.has(x.id) && x.word === targetWord);
      if (match) {
        p.picked.push(match);
        if (p.picked.length === p.tokens.length) submitScramblePractice(entry, p);
        else renderPracticeArea(entry, p);
      }
    });
  }
  const chkBtn = box.querySelector('#btnScrambleCheck');
  if (chkBtn) {
    chkBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      submitScramblePractice(entry, p);
    });
  }
}

function buildTypingHint(term, level) {
  return parseTemplateSegments(term).map((seg) => {
    if (seg.kind === 'slot') return seg.raw;
    const w = seg.raw;
    const show = Math.min(w.length, level);
    if (show >= w.length) return w;
    return w.slice(0, show) + '_'.repeat(Math.max(1, w.length - show));
  }).join(' ');
}

function submitTypingPractice(entry, p) {
  p.submitted = true;
  p.isCorrect = matchTemplateAnswer(entry.term, p.value);
  revealCard();
}

function submitScramblePractice(entry, p) {
  p.submitted = true;
  const built = p.picked.map((x) => x.word).join(' ');
  const expected = p.tokens.map((x) => x.word).join(' ');
  p.isCorrect = built === expected;
  revealCard();
}

function revealCard() {
  const s = state.session;
  const entry = sessionEntry();
  if (!s || s.revealed || !entry) return;
  s.revealed = true;
  renderCard(entry);
  if (state.settings.autoSpeakMode === 'reveal' || (s.mode !== 'card' && s.mode !== 'listen' && state.settings.autoSpeakMode !== 'off')) {
    speakText(entry.term, { btn: $('#speakBtn') });
  }
}

async function judgeCurrent(rating) {
  if (isJudging) return;
  const s = state.session;
  const item = sessionItem();
  const entry = sessionEntry();
  if (!s || !s.revealed || !entry || !item) return;

  isJudging = true;
  try {
    const today = todayNum();
    const isRequeue = !!item.isRequeue;
    const wasNew = entry.status === 'new';
    const snapshot = { ...entry };
    let insertedRequeueAt = -1;

    if (!isRequeue) {
      srs.judge(entry, rating, { ...srsOpts(), today });
      await db.put(db.STORES.ENTRIES, entry);

      // 更新本单词本今日已学计数
      const book = state.books.find((b) => b.id === entry.bookId);
      if (book) {
        if (book.statDate !== today) { book.statDate = today; book.statLearned = 1; }
        else book.statLearned = (book.statLearned || 0) + 1;
        await db.put(db.STORES.BOOKS, book);
      }

      // 写入每日学习日志
      await db.recordDailyLog(today, { rating, isNew: wasNew, delta: 1 });
      state.backupMeta.reviewsSinceBackup = (state.backupMeta.reviewsSinceBackup || 0) + 1;
      await saveBackupMeta();

      if (rating === 'good') s.pass++;
      else if (rating === 'hard') s.hard++;
      else s.fail++;
    }

    // 忘了时本轮靠后位置回炉巩固（直到答对或模糊）
    if (rating === 'again' && state.settings.requeueOnAgain) {
      const insertAt = Math.min(s.queue.length, s.idx + 4);
      s.queue.splice(insertAt, 0, { id: entry.id, isRequeue: true });
      insertedRequeueAt = insertAt;
    }

    s.history.push({
      snapshot,
      rating,
      isRequeue,
      wasNew,
      insertedRequeueAt,
      bookId: entry.bookId,
    });

    s.idx++;
    s.revealed = false;
    s.practice = null;
    stopSpeak();
    renderStudy();
  } finally {
    isJudging = false;
  }
}

async function undoJudge() {
  if (isJudging) return;
  const s = state.session;
  if (!s || !s.history.length) return;

  isJudging = true;
  try {
    const h = s.history.pop();
    const today = todayNum();

    // 若上一步插入了回炉卡片，精准移除它
    if (h.insertedRequeueAt >= 0 && h.insertedRequeueAt < s.queue.length) {
      const cand = s.queue[h.insertedRequeueAt];
      if (cand && cand.id === h.snapshot.id && cand.isRequeue) {
        s.queue.splice(h.insertedRequeueAt, 1);
      }
    }

    if (!h.isRequeue) {
      const entry = state.allEntries.find((e) => e.id === h.snapshot.id);
      if (entry) {
        Object.assign(entry, h.snapshot);
        await db.put(db.STORES.ENTRIES, entry);
      }
      const book = state.books.find((b) => b.id === h.bookId);
      if (book && book.statDate === today && book.statLearned > 0) {
        book.statLearned--;
        await db.put(db.STORES.BOOKS, book);
      }
      await db.recordDailyLog(today, { rating: h.rating, isNew: h.wasNew, delta: -1 });
      if (state.backupMeta.reviewsSinceBackup > 0) {
        state.backupMeta.reviewsSinceBackup--;
        await saveBackupMeta();
      }
      if (h.rating === 'good') s.pass = Math.max(0, s.pass - 1);
      else if (h.rating === 'hard') s.hard = Math.max(0, s.hard - 1);
      else s.fail = Math.max(0, s.fail - 1);
    }

    s.idx = Math.max(0, s.idx - 1);
    s.revealed = true;
    s.practice = null;
    renderStudy();
    toast('已撤销上一次判定');
  } finally {
    isJudging = false;
  }
}

async function renderStudyDone() {
  const s = state.session;
  const stage = $('#studyView .study-stage');
  const empty = s.totalInitial === 0;

  if (!empty && state.settings.autoSyncFile && state.syncHandle) {
    writeToBoundFile(true).catch(() => {});
  }

  const reviewed = s.pass + s.hard + s.fail;
  const acc = reviewed ? Math.round(((s.pass + s.hard * 0.5) / reviewed) * 100) : 0;

  stage.innerHTML = `
    <div class="study-done">
      <div class="sd-icon">${empty ? '🌙' : '✦'}</div>
      <h2>${empty ? '当前没有待学习的内容' : '本轮学习完成'}</h2>
      <p>${empty
        ? '到期复习词与新词出现时会自动进入学习队列。<br>你可以切换学习范围（如「仅新词」），或明天继续。'
        : `记得 <b>${s.pass}</b> · 模糊 <b>${s.hard}</b> · 忘了 <b>${s.fail}</b> · 掌握度 <b>${acc}%</b>`}</p>
      <div class="sd-actions">
        <button class="btn ghost big" id="doneExit">返回单词本</button>
        ${!empty ? '<button class="btn primary big" id="doneAgain">再来一轮</button>' : ''}
      </div>
    </div>`;
  $('#judgeRow').style.display = 'none';
  $('.kbd-tips').style.display = 'none';
  $('#studyProgress').textContent = `${s.queue.length} / ${s.queue.length}`;
  $('#studyProgressFill').style.width = '100%';
  $('#doneExit').addEventListener('click', exitStudy);
  const again = $('#doneAgain');
  if (again) again.addEventListener('click', () => startStudy(s.scope));
}

async function exitStudy() {
  stopSpeak();
  state.session = null;
  await loadAllData();
  state.view = state.books.length ? 'book' : 'empty';
  render();
}

// ============ 卡片移动端左右滑手势 ============
function bindCardSwipe() {
  const stage = $('#studyView .study-stage');
  let startX = 0, startY = 0, dx = 0, tracking = false;

  stage.addEventListener('touchstart', (e) => {
    const s = state.session;
    if (!s || !s.revealed || e.touches.length !== 1) return;
    if (e.target.closest('button, input, textarea')) return;
    const card = e.target.closest('#studyCard');
    if (!card) return;
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    dx = 0;
    tracking = true;
    card.style.transition = 'none';
  }, { passive: true });

  stage.addEventListener('touchmove', (e) => {
    if (!tracking || e.touches.length !== 1) return;
    const curX = e.touches[0].clientX - startX;
    const curY = e.touches[0].clientY - startY;
    if (Math.abs(curY) > Math.abs(curX) && Math.abs(dx) < 12) {
      tracking = false;
      return;
    }
    dx = curX;
    const card = $('#studyCard');
    if (!card) return;
    const rot = Math.max(-12, Math.min(12, dx * 0.04));
    card.style.transform = `translate3d(${dx}px, 0, 0) rotate(${rot}deg)`;
    card.classList.toggle('swiping-right', dx > 28);
    card.classList.toggle('swiping-left', dx < -28);
  }, { passive: true });

  stage.addEventListener('touchend', () => {
    if (!tracking) return;
    tracking = false;
    const card = $('#studyCard');
    if (card) {
      card.style.transition = '';
      card.style.transform = '';
      card.classList.remove('swiping-left', 'swiping-right');
    }
    if (dx > 92) judgeCurrent('good');
    else if (dx < -92) judgeCurrent('again');
    dx = 0;
  });
}

// ============ 批量管理动作 ============
function openBatchMoveModal() {
  const ids = [...state.selectedIds];
  if (!ids.length) return;
  const targets = state.books.filter((b) => b.id !== state.currentBookId);
  if (!targets.length) { toast('请先新建另一个单词本', 'warn'); return; }
  const optsHtml = targets.map((b) => `<option value="${b.id}">${esc(b.name)}</option>`).join('');
  openModal({
    title: `移动 ${ids.length} 个词条`,
    body: `
      <div class="form-row">
        <label>目标单词本</label>
        <select class="form-select" id="moveTargetBook" style="width:100%;">${optsHtml}</select>
        <div class="form-hint">目标单词本中已存在的同名词条将被跳过，其余连同复习进度一起移动。</div>
      </div>`,
    okText: '确认移动',
    onOk: async (root) => {
      const targetId = Number(root.querySelector('#moveTargetBook').value);
      const targetEntries = await db.entriesOfBook(targetId);
      const existingTerms = new Set(targetEntries.map((e) => e.term.trim().toLowerCase()));
      const toMove = [];
      let skipped = 0;
      for (const id of ids) {
        const entry = state.entries.find((e) => e.id === id);
        if (!entry) continue;
        if (existingTerms.has(entry.term.trim().toLowerCase())) { skipped++; continue; }
        existingTerms.add(entry.term.trim().toLowerCase());
        toMove.push({ ...entry, bookId: targetId });
      }
      if (toMove.length) await db.bulkPut(db.STORES.ENTRIES, toMove);
      state.selectedIds.clear();
      await refreshEntries();
      render();
      toast(`已移动 ${toMove.length} 条${skipped ? `，跳过 ${skipped} 条重复` : ''}`);
      return true;
    },
  });
}

async function batchResetSelected() {
  const ids = [...state.selectedIds];
  if (!ids.length) return;
  openModal({
    title: '批量重置进度',
    body: `<p class="modal-p">将选中的 <b>${ids.length}</b> 个词条重置回复习池（连对与复习计划清零），确定继续吗？</p>`,
    okText: '重置进度',
    onOk: async () => {
      const today = todayNum();
      const updated = ids
        .map((id) => state.entries.find((e) => e.id === id))
        .filter(Boolean)
        .map((e) => srs.reactivate({ ...e }, today));
      await db.bulkPut(db.STORES.ENTRIES, updated);
      state.selectedIds.clear();
      await refreshEntries();
      render();
      toast(`已重置 ${updated.length} 个词条的进度`);
      return true;
    },
  });
}

async function batchDeleteSelected() {
  const ids = [...state.selectedIds];
  if (!ids.length) return;
  openModal({
    title: '批量删除词条',
    body: `<p class="modal-p">确定删除选中的 <b>${ids.length}</b> 个词条吗？<br><span class="danger-text">其复习进度将一并删除，不可恢复。</span></p>`,
    okText: '删除',
    okClass: 'danger',
    onOk: async () => {
      await db.bulkDelete(db.STORES.ENTRIES, ids);
      state.selectedIds.clear();
      await refreshEntries();
      render();
      toast(`已删除 ${ids.length} 个词条`);
      return true;
    },
  });
}

// ============ 一键联网补全缺失音标/例句 ============
function openEnrichModal() {
  const candidates = state.entries.filter((e) =>
    (!e.phonetic || !e.example) && e.term.trim().split(/\s+/).length <= 3
  );
  let aborted = false;
  let running = false;

  const modal = openModal({
    title: '联网补全音标与例句',
    body: `
      <p class="modal-p">
        当前单词本中共有 <b>${candidates.length}</b> 个单词/短语缺少音标或例句。<br>
        将通过免费词典接口（dictionaryapi.dev）限速逐条查询并只填补空白字段，不会覆盖你已填写的内容。
      </p>
      <div class="enrich-progress" id="enrichProg" hidden>
        <div class="ep-bar"><div class="ep-fill" id="epFill"></div></div>
        <div class="ep-meta" id="epMeta">准备中…</div>
      </div>
    `,
    okText: candidates.length ? '开始补全' : '知道了',
    okDisabled: false,
    onOk: async (root) => {
      if (!candidates.length || running) return true;
      running = true;
      const okBtn = root.querySelector('[data-ok]');
      const cancelBtn = root.querySelector('[data-close]');
      okBtn.disabled = true;
      okBtn.textContent = '补全中…';
      cancelBtn.textContent = '停止';
      const prog = root.querySelector('#enrichProg');
      const fill = root.querySelector('#epFill');
      const meta = root.querySelector('#epMeta');
      prog.hidden = false;

      let updated = 0, done = 0;
      const batchToSave = [];

      for (const e of candidates) {
        if (aborted) break;
        const info = await lookupMetaOnly(e.term);
        done++;
        if (info) {
          let changed = false;
          const copy = { ...e };
          if (!copy.phonetic && info.phonetic) { copy.phonetic = info.phonetic; changed = true; }
          if (!copy.example && info.example) { copy.example = info.example; changed = true; }
          if (changed) {
            batchToSave.push(copy);
            updated++;
          }
        }
        fill.style.width = `${Math.round((done / candidates.length) * 100)}%`;
        meta.textContent = `已处理 ${done} / ${candidates.length} · 成功补全 ${updated} 条`;
        if (batchToSave.length >= 10) {
          await db.bulkPut(db.STORES.ENTRIES, batchToSave.splice(0));
        }
        await new Promise((r) => setTimeout(r, 380));
      }

      if (batchToSave.length) await db.bulkPut(db.STORES.ENTRIES, batchToSave);
      await refreshEntries();
      render();
      toast(aborted ? `已停止，本次共补全 ${updated} 条` : `补全完成，共更新 ${updated} 条`);
      running = false;
      return true;
    },
  });

  modal.onClose = () => { aborted = true; };
}

// ============ 批量导入 ============
function openImportModal() {
  let parsedRows = null;
  let fileName = '';

  const modal = openModal({
    title: '批量导入词条',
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
        · txt：每行一条，<code>单词[Tab]中文</code>（可扩展 音标、备注、例句 列，自动跳过表头）<br>
        · csv / xlsx：支持任意表头列顺序，自动识别并跳过表头<br>
        · json：对象数组，字段如 <code>{"word":"...","meaning":"...","example":"..."}</code>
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
      if (dup) msg += `，跳过 ${dup} 条重复`;
      if (err) msg += `，跳过 ${err} 条格式有误`;
      toast(msg, err ? 'warn' : '');
      return true;
    },
  });

  const zone = modal.root.querySelector('#dropZone');
  const input = modal.root.querySelector('#importFile');
  const previewBox = modal.root.querySelector('#importPreviewBox');
  const okBtn = modal.root.querySelector('[data-ok]');

  zone.addEventListener('click', () => input.click());
  input.addEventListener('change', () => { if (input.files[0]) handleFile(input.files[0]); });
  zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    zone.classList.remove('over');
    if (e.dataTransfer.files[0]) handleFile(e.dataTransfer.files[0]);
  });

  async function handleFile(file) {
    fileName = file.name;
    parsedRows = null;
    previewBox.innerHTML = '<p class="modal-p">解析中…</p>';
    okBtn.disabled = true;
    try {
      const rows = await parse.parseFile(file);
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
      previewBox.innerHTML = `<p class="modal-p danger-text">解析失败：${esc(err.message)}</p>`;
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
      previewBox.innerHTML = '<p class="modal-p">未解析到任何内容</p>';
      return;
    }

    const MAX = 200;
    const rowsHtml = rows.slice(0, MAX).map((r) => {
      const mark = r._status === 'ok'
        ? '<span class="ip-mark ok">✓ 导入</span>'
        : r._status === 'dup'
          ? `<span class="ip-mark dup" title="${esc(r._note || '')}">↷ 跳过</span>`
          : `<span class="ip-mark err" title="${esc(r.error || '')}">✕ 有误</span>`;
      return `<div class="ip-row" title="第 ${r.line} 行">
        <span class="ip-term">${esc(r.term) || '<i style="color:var(--ink-3)">（空）</i>'}</span>
        <span class="ip-mean">${esc(r.meaning) || `<i class="danger-text">${esc(r.error || '（空）')}</i>`}</span>
        ${mark}
      </div>`;
    }).join('');

    previewBox.innerHTML = `
      <div style="margin:14px 0 6px;font-size:13px;color:var(--ink-2);">
        <b>${esc(fileName)}</b> · 解析到 ${rows.length} 行${rows.length > MAX ? `（预览前 ${MAX} 行）` : ''}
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

// ============ 备份（导出 / 合并恢复 / 本地直连同步） ============
async function buildBackupObject() {
  const [books, logs] = await Promise.all([
    db.getAll(db.STORES.BOOKS),
    db.getAll(db.STORES.LOGS),
  ]);
  const out = {
    app: 'shici',
    version: 2,
    exportedAt: new Date().toISOString(),
    settings: state.settings,
    logs,
    books: [],
  };
  for (const b of books) {
    const entries = await db.entriesOfBook(b.id);
    out.books.push({
      name: b.name,
      createdAt: b.createdAt,
      statDate: b.statDate ?? null,
      statLearned: b.statLearned ?? 0,
      entries,
    });
  }
  return out;
}

function openBackupModal() {
  const canFsSync = typeof window.showSaveFilePicker === 'function';
  const lastStr = state.backupMeta.lastBackupAt
    ? new Date(state.backupMeta.lastBackupAt).toLocaleString('zh-CN', { hour12: false })
    : '尚未备份';
  const boundName = state.syncHandle ? state.syncHandle.name : '';

  const modal = openModal({
    title: '数据备份与同步',
    body: `
      <p class="modal-p">
        所有数据保存在本机浏览器（IndexedDB）中。上次备份：<b>${esc(lastStr)}</b>
      </p>
      <div class="settings-group">
        <div class="setting-row">
          <div>
            <div class="sr-label">导出 JSON 备份</div>
            <div class="sr-sub">包含全部单词本、词条、例句、复习进度、学习日志与设置</div>
          </div>
          <button class="btn primary sm" id="btnExport">导出</button>
        </div>
        <div class="setting-row">
          <div>
            <div class="sr-label">恢复 / 合并备份</div>
            <div class="sr-sub">导入 JSON 备份，可选「智能合并」或「全量覆盖」</div>
          </div>
          <button class="btn ghost sm" id="btnRestore">选择文件…</button>
          <input type="file" id="restoreFile" accept=".json" hidden>
        </div>
      </div>
      ${canFsSync ? `
      <div class="settings-section-title">本地文件直连同步（桌面端）</div>
      <div class="settings-group">
        <div class="setting-row">
          <div>
            <div class="sr-label">${boundName ? `已绑定：${esc(boundName)}` : '绑定本地同步文件'}</div>
            <div class="sr-sub">绑定后可一键覆盖保存，无需每次下载带时间戳的副本</div>
          </div>
          <div style="display:flex;gap:6px;">
            ${boundName ? '<button class="btn primary sm" id="btnWriteSync">立即同步</button>' : ''}
            <button class="btn ghost sm" id="btnBindSync">${boundName ? '更换' : '绑定文件'}</button>
          </div>
        </div>
        ${boundName ? `
        <div class="setting-row">
          <div>
            <div class="sr-label">每轮学完自动同步</div>
            <div class="sr-sub">完成一轮学习后自动静默写入已绑定的 JSON 文件</div>
          </div>
          <label class="switch">
            <input type="checkbox" id="mAutoSyncFile" ${state.settings.autoSyncFile ? 'checked' : ''}>
            <span class="sl"></span>
          </label>
        </div>` : ''}
      </div>` : ''}
    `,
    hideFooter: true,
  });

  const bindBtn = modal.root.querySelector('#btnBindSync');
  if (bindBtn) bindBtn.addEventListener('click', bindSyncFile);
  const writeBtn = modal.root.querySelector('#btnWriteSync');
  if (writeBtn) writeBtn.addEventListener('click', () => writeToBoundFile(false));
  const autoChk = modal.root.querySelector('#mAutoSyncFile');
  if (autoChk) {
    autoChk.addEventListener('change', async () => {
      state.settings.autoSyncFile = autoChk.checked;
      await saveSettings();
      toast(autoChk.checked ? '已开启自动同步到本地文件' : '已关闭自动同步');
    });
  }
}

async function bindSyncFile() {
  try {
    const handle = await window.showSaveFilePicker({
      suggestedName: '拾词同步备份.json',
      types: [{ description: 'JSON 备份文件', accept: { 'application/json': ['.json'] } }],
    });
    state.syncHandle = handle;
    await db.put(db.STORES.META, { key: 'syncFileHandle', value: handle });
    await writeToBoundFile(false);
    openBackupModal();
  } catch (e) {
    if (e && e.name !== 'AbortError') toast('绑定文件失败：' + e.message, 'err');
  }
}

async function writeToBoundFile(silent = false) {
  if (!state.syncHandle) return;
  try {
    let perm = await state.syncHandle.queryPermission({ mode: 'readwrite' });
    if (perm !== 'granted') {
      if (silent) return;
      perm = await state.syncHandle.requestPermission({ mode: 'readwrite' });
      if (perm !== 'granted') { toast('未获得文件写入权限', 'warn'); return; }
    }
    const out = await buildBackupObject();
    const writable = await state.syncHandle.createWritable();
    await writable.write(JSON.stringify(out, null, 2));
    await writable.close();
    state.backupMeta = { lastBackupAt: Date.now(), reviewsSinceBackup: 0 };
    await saveBackupMeta();
    if (!silent) toast(`已同步写入「${state.syncHandle.name}」`);
  } catch (e) {
    if (!silent) toast('同步写入失败：' + e.message, 'err');
  }
}

async function exportBackup() {
  const out = await buildBackupObject();
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  const blob = new Blob([JSON.stringify(out, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `拾词备份-${stamp}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  state.backupMeta = { lastBackupAt: Date.now(), reviewsSinceBackup: 0 };
  await saveBackupMeta();
  toast(`已导出 ${out.books.length} 个单词本`);
}

function parseBackupData(data) {
  const rawBooks = (data && data.app === 'shici' && Array.isArray(data.books))
    ? data.books
    : Array.isArray(data) ? data : null;
  if (!rawBooks) return null;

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
        reviewCount: Number(e.reviewCount) || 0,
        wrongCount: Number(e.wrongCount) || 0,
      });
      entryTotal++;
    }
  }
  const logs = Array.isArray(data?.logs) ? data.logs : null;
  const settings = (data?.settings && typeof data.settings === 'object') ? { ...DEFAULT_SETTINGS, ...data.settings } : null;
  return { books, entries, logs, settings, entryTotal };
}

async function mergeParsedBackup(parsed) {
  await loadAllData();
  const bookByName = new Map(state.books.map((b) => [b.name.trim(), b]));
  const idMap = new Map();
  let addedBooks = 0, addedEntries = 0, updatedEntries = 0;

  for (const b of parsed.books) {
    const existing = bookByName.get(b.name.trim());
    if (existing) {
      idMap.set(b.id, existing.id);
    } else {
      const newId = await db.put(db.STORES.BOOKS, {
        name: b.name,
        createdAt: b.createdAt,
        statDate: b.statDate,
        statLearned: b.statLearned,
      });
      idMap.set(b.id, newId);
      addedBooks++;
    }
  }

  const existingByBook = new Map();
  for (const e of state.allEntries) {
    if (!existingByBook.has(e.bookId)) existingByBook.set(e.bookId, new Map());
    existingByBook.get(e.bookId).set(e.term.trim().toLowerCase(), e);
  }

  const toPut = [];
  for (const e of parsed.entries) {
    const targetBookId = idMap.get(e.bookId);
    if (!targetBookId) continue;
    if (!existingByBook.has(targetBookId)) existingByBook.set(targetBookId, new Map());
    const map = existingByBook.get(targetBookId);
    const key = e.term.trim().toLowerCase();
    const cur = map.get(key);

    if (!cur) {
      const fresh = { ...e, id: undefined, bookId: targetBookId };
      toPut.push(fresh);
      map.set(key, fresh);
      addedEntries++;
    } else {
      let changed = false;
      const merged = { ...cur };
      if (!merged.phonetic && e.phonetic) { merged.phonetic = e.phonetic; changed = true; }
      if (!merged.example && e.example) { merged.example = e.example; changed = true; }
      if (!merged.note && e.note) { merged.note = e.note; changed = true; }
      // 若备份侧的复习时间更新，同步进度；否则保留本机最新进度
      if ((e.judgedAt || 0) > (merged.judgedAt || 0)) {
        Object.assign(merged, {
          status: e.status,
          streak: e.streak,
          planStep: e.planStep,
          srsStart: e.srsStart,
          nextDue: e.nextDue,
          cooldownUntil: e.cooldownUntil,
          judgedAt: e.judgedAt,
          reviewCount: Math.max(merged.reviewCount || 0, e.reviewCount || 0),
          wrongCount: Math.max(merged.wrongCount || 0, e.wrongCount || 0),
        });
        changed = true;
      }
      if (changed) {
        toPut.push(merged);
        updatedEntries++;
      }
    }
  }

  if (toPut.length) await db.bulkPut(db.STORES.ENTRIES, toPut);

  if (Array.isArray(parsed.logs) && parsed.logs.length) {
    const curLogMap = new Map(state.logs.map((l) => [l.date, l]));
    const logsToPut = [];
    for (const l of parsed.logs) {
      if (!l || !Number.isFinite(l.date)) continue;
      const cur = curLogMap.get(l.date);
      if (!cur || (l.reviewed || 0) > (cur.reviewed || 0)) logsToPut.push(l);
    }
    if (logsToPut.length) await db.bulkPut(db.STORES.LOGS, logsToPut);
  }

  return { addedBooks, addedEntries, updatedEntries };
}

async function restoreBackup(file) {
  let data;
  try {
    data = JSON.parse(await file.text());
  } catch (e) {
    toast('备份文件解析失败：不是有效的 JSON', 'err');
    return;
  }
  const parsed = parseBackupData(data);
  if (!parsed || !parsed.books.length) {
    toast('备份文件格式不正确或没有有效单词本', 'err');
    return;
  }

  const hasLocal = state.allEntries.length > 0;
  openModal({
    title: '恢复备份方式',
    body: `
      <p class="modal-p">
        已解析备份：<b>${parsed.books.length} 个单词本 · ${parsed.entryTotal} 个词条</b>。
      </p>
      <div class="restore-choices">
        <label class="choice-card">
          <input type="radio" name="restoreMode" value="merge" ${hasLocal ? 'checked' : ''}>
          <div>
            <div class="cc-title">智能合并（推荐）</div>
            <div class="cc-sub">保留本机最新复习进度，补充新词条及缺失的例句、音标与备注</div>
          </div>
        </label>
        <label class="choice-card">
          <input type="radio" name="restoreMode" value="replace" ${!hasLocal ? 'checked' : ''}>
          <div>
            <div class="cc-title danger-text">全量覆盖恢复</div>
            <div class="cc-sub">清空本机现有全部数据，完全替换为该备份文件</div>
          </div>
        </label>
      </div>
    `,
    okText: '确认执行',
    onOk: async (root) => {
      const mode = root.querySelector('input[name="restoreMode"]:checked')?.value || 'merge';
      state.session = null;
      if (mode === 'replace') {
        await db.replaceAll(parsed);
        if (parsed.settings) {
          state.settings = parsed.settings;
          applyTheme();
        }
        state.currentBookId = null;
        state.backupMeta = { lastBackupAt: Date.now(), reviewsSinceBackup: 0 };
        await saveBackupMeta();
        await loadAllData();
        render();
        toast(`已覆盖恢复 ${parsed.books.length} 个单词本 · ${parsed.entryTotal} 个词条`);
      } else {
        const res = await mergeParsedBackup(parsed);
        state.backupMeta = { lastBackupAt: Date.now(), reviewsSinceBackup: 0 };
        await saveBackupMeta();
        await loadAllData();
        render();
        toast(`合并完成：新增 ${res.addedEntries} 条，补全更新 ${res.updatedEntries} 条`);
      }
      return true;
    },
  });
}

// ============ 联网查词 ============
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
        <button class="btn ghost sm" id="dictManual">手动添加该词</button>
      </div>`;
    box.querySelector('#dictManual').addEventListener('click', () => {
      closeModal();
      setTimeout(() => openEntryModal(null, word), 60);
    });
    return;
  }

  lastLookup = r;
  const examples = r.definitions.map((d) => d.example).filter(Boolean);
  let chosenExample = r.example || examples[0] || '';

  const defsHtml = r.definitions.map((d) => `
    <div class="dict-def">
      ${d.pos ? `<span class="dict-pos">${esc(d.pos)}</span>` : ''}
      <span>${esc(d.def)}</span>
      ${d.example ? `<div class="dict-def-ex" data-pick-ex="${esc(d.example)}" title="点击选用此例句">${esc(d.example)}</div>` : ''}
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
        <button class="icon-btn" id="dictSpeak" title="朗读">🔊 朗读</button>
      </div>
      ${r.zh ? `<div class="dict-zh">${esc(r.zh)}</div>` : '<div class="dict-zh dict-zh-miss">（未获取到中文释义，可加入后手动补充）</div>'}
      ${defsHtml ? `<div class="dict-defs">${defsHtml}</div>` : ''}
      ${r.synonyms.length ? `<div class="dict-syn">近义词：${esc(r.synonyms.join(', '))}</div>` : ''}
    </div>
    <div class="dict-add-row">
      <select class="form-select" id="dictBook">${bookOptions}</select>
      <button class="btn primary" id="dictAdd">＋ 加入单词本</button>
    </div>`;

  box.querySelectorAll('[data-pick-ex]').forEach((el) => {
    if (el.dataset.pickEx === chosenExample) el.classList.add('active-ex');
    el.addEventListener('click', () => {
      chosenExample = el.dataset.pickEx;
      box.querySelectorAll('[data-pick-ex]').forEach((x) => x.classList.remove('active-ex'));
      el.classList.add('active-ex');
      toast('已选用该例句');
    });
  });

  box.querySelector('#dictSpeak').addEventListener('click', (e) => speakText(r.word, { btn: e.currentTarget }));
  box.querySelector('#dictAdd').addEventListener('click', async () => {
    const bookId = Number(box.querySelector('#dictBook').value);
    const book = state.books.find((b) => b.id === bookId);
    if (!book) return;

    // 修复 Bug：查目标单词本真实词条，而不是仅查当前打开的 state.entries
    const targetEntries = await db.entriesOfBook(bookId);
    const exists = targetEntries.some((e) => e.term.trim().toLowerCase() === r.word.toLowerCase());
    if (exists) { toast(`「${r.word}」已存在于「${book.name}」`, 'err'); return; }

    const fields = toEntryFields(r, chosenExample);
    const e = srs.newEntry(bookId, fields);
    await db.put(db.STORES.ENTRIES, e);
    await refreshEntries();
    render();
    toast(`已加入「${book.name}」`);
    lastLookup = null;
    box.innerHTML = `<div class="dict-empty"><div>✓ 已将「${esc(r.word)}」加入「${esc(book.name)}」</div>
      <div class="dict-empty-sub">可继续查询下一个单词</div></div>`;
    root.querySelector('#dictInput').value = '';
    root.querySelector('#dictInput').focus();
  });
}

function openDictModal() {
  const seed = ($('#entrySearch')?.value || '').trim();
  openModal({
    title: '联网查词',
    body: `
      <div class="dict-search-row">
        <input class="form-input" id="dictInput" placeholder="输入英文单词或短语，如 resilient" value="${esc(seed)}" autocomplete="off">
        <button class="btn primary" id="dictGo">查询</button>
      </div>
      <div class="dict-tip">数据来源：dictionaryapi.dev + MyMemory（点击任意例句可指定选用）</div>
      <div id="dictResult"></div>
    `,
    hideFooter: true,
  });
  const root = $('#modalRoot');
  const input = root.querySelector('#dictInput');
  root.querySelector('#dictGo').addEventListener('click', () => doLookup(root));
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') doLookup(root); });
  setTimeout(() => input.focus(), 60);
  if (seed) doLookup(root);
}

// ============ 设置（iOS 分组设置风格） ============
function openSettingsModal() {
  const s = state.settings;
  openModal({
    title: '设置',
    wide: true,
    body: `
      <div class="settings-section-title">学习计划</div>
      <div class="settings-group">
        <div class="setting-row">
          <div>
            <div class="sr-label">每轮学习上限</div>
            <div class="sr-sub">拆分小批次学习，减轻单轮压力</div>
          </div>
          <select class="form-select sm" id="mSessionLimit">
            ${[10, 20, 30, 50, 0].map((v) => `<option value="${v}" ${Number(s.sessionLimit) === v ? 'selected' : ''}>${v === 0 ? '不限' : v + ' 条'}</option>`).join('')}
          </select>
        </div>
        <div class="setting-row">
          <div>
            <div class="sr-label">每日新词上限</div>
            <div class="sr-sub">「智能」模式下每天自动引入的新词数</div>
          </div>
          <div class="stepper">
            <button type="button" data-step="-5" data-target="mDailyNew">−</button>
            <span class="st-val" id="mDailyNew">${s.dailyNewLimit}</span>
            <button type="button" data-step="5" data-target="mDailyNew">＋</button>
          </div>
        </div>
        <div class="setting-row">
          <div>
            <div class="sr-label">间隔重复策略</div>
            <div class="sr-sub">渐进：3→10→30天 & 1/3/7/15；经典：固定 30天 & 1/7/15/30</div>
          </div>
          <div class="segmented">
            <label><input type="radio" name="mSrsMode" value="progressive" ${s.srsMode !== 'classic' ? 'checked' : ''}><span>科学渐进</span></label>
            <label><input type="radio" name="mSrsMode" value="classic" ${s.srsMode === 'classic' ? 'checked' : ''}><span>经典固定</span></label>
          </div>
        </div>
        <div class="setting-row">
          <div>
            <div class="sr-label">已掌握阈值</div>
            <div class="sr-sub">连续记得达到该次数后归档为「已掌握」</div>
          </div>
          <div class="stepper">
            <button type="button" data-step="-1" data-target="mThreshold">−</button>
            <span class="st-val" id="mThreshold">${s.masterThreshold}</span>
            <button type="button" data-step="1" data-target="mThreshold">＋</button>
          </div>
        </div>
        <div class="setting-row">
          <div>
            <div class="sr-label">忘了本轮回炉巩固</div>
            <div class="sr-sub">点「忘了」后在本轮稍后再考一次，强化短期记忆</div>
          </div>
          <label class="switch">
            <input type="checkbox" id="mRequeue" ${s.requeueOnAgain ? 'checked' : ''}>
            <span class="sl"></span>
          </label>
        </div>
      </div>

      <div class="settings-section-title">发音与听读</div>
      <div class="settings-group">
        <div class="setting-row">
          <div>
            <div class="sr-label">自动朗读时机</div>
            <div class="sr-sub">英文正面出题或翻开背面时自动发音</div>
          </div>
          <div class="segmented">
            <label><input type="radio" name="mAutoSpeak" value="off" ${s.autoSpeakMode === 'off' ? 'checked' : ''}><span>关闭</span></label>
            <label><input type="radio" name="mAutoSpeak" value="reveal" ${s.autoSpeakMode === 'reveal' ? 'checked' : ''}><span>翻卡时</span></label>
            <label><input type="radio" name="mAutoSpeak" value="front" ${s.autoSpeakMode === 'front' ? 'checked' : ''}><span>出题时</span></label>
          </div>
        </div>
        <div class="setting-row">
          <div>
            <div class="sr-label">默认语速</div>
            <div class="sr-sub">卡片内随时可点 0.75× 慢速跟读</div>
          </div>
          <select class="form-select sm" id="mSpeechRate">
            ${[0.75, 0.9, 1.0, 1.15].map((r) => `<option value="${r}" ${Number(s.speechRate) === r ? 'selected' : ''}>${r}×</option>`).join('')}
          </select>
        </div>
        <div class="setting-row">
          <div>
            <div class="sr-label">英语口音偏好</div>
            <div class="sr-sub">优先调用系统对应口音的语音引擎</div>
          </div>
          <div class="segmented">
            <label><input type="radio" name="mAccent" value="en-US" ${s.speechAccent !== 'en-GB' ? 'checked' : ''}><span>美音 US</span></label>
            <label><input type="radio" name="mAccent" value="en-GB" ${s.speechAccent === 'en-GB' ? 'checked' : ''}><span>英音 UK</span></label>
          </div>
        </div>
      </div>

      <div class="settings-section-title">外观</div>
      <div class="settings-group">
        <div class="setting-row">
          <div>
            <div class="sr-label">主题模式</div>
            <div class="sr-sub">支持浅色、深色或自动跟随系统外观</div>
          </div>
          <div class="segmented">
            <label><input type="radio" name="mTheme" value="system" ${s.theme === 'system' ? 'checked' : ''}><span>跟随系统</span></label>
            <label><input type="radio" name="mTheme" value="light" ${s.theme === 'light' ? 'checked' : ''}><span>浅色</span></label>
            <label><input type="radio" name="mTheme" value="dark" ${s.theme === 'dark' ? 'checked' : ''}><span>深色</span></label>
          </div>
        </div>
      </div>
    `,
    okText: '保存设置',
    onOk: async (root) => {
      state.settings.sessionLimit = Number(root.querySelector('#mSessionLimit').value) || 0;
      state.settings.dailyNewLimit = Math.min(200, Math.max(5, Number(root.querySelector('#mDailyNew').textContent) || 20));
      state.settings.srsMode = root.querySelector('input[name="mSrsMode"]:checked')?.value || 'progressive';
      state.settings.masterThreshold = Math.min(10, Math.max(1, Number(root.querySelector('#mThreshold').textContent) || 3));
      state.settings.requeueOnAgain = root.querySelector('#mRequeue').checked;
      state.settings.autoSpeakMode = root.querySelector('input[name="mAutoSpeak"]:checked')?.value || 'reveal';
      state.settings.speechRate = Number(root.querySelector('#mSpeechRate').value) || 1.0;
      state.settings.speechAccent = root.querySelector('input[name="mAccent"]:checked')?.value || 'en-US';
      state.settings.theme = root.querySelector('input[name="mTheme"]:checked')?.value || 'system';
      applyTheme();
      await saveSettings();
      render();
      toast('设置已保存');
      return true;
    },
  });

  const root = $('#modalRoot');
  root.querySelectorAll('[data-step]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = root.querySelector('#' + btn.dataset.target);
      const step = Number(btn.dataset.step);
      const isThresh = btn.dataset.target === 'mThreshold';
      const min = isThresh ? 1 : 5;
      const max = isThresh ? 10 : 200;
      target.textContent = Math.min(max, Math.max(min, Number(target.textContent) + step));
    });
  });
}

// ============ 单词本 增删改 ============
function openAddBookModal() {
  openModal({
    title: '新建单词本',
    body: `
      <div class="form-row">
        <label>单词本名称</label>
        <input class="form-input" id="fBookName" placeholder="例如：日常口语句子 / 核心词汇本" maxlength="30">
        <div class="form-hint">每个单词本拥有独立的学习与复习队列，互不干扰。</div>
      </div>
    `,
    okText: '创建',
    onOk: async (root) => {
      const name = root.querySelector('#fBookName').value.trim();
      if (!name) { toast('请输入单词本名称', 'err'); return false; }
      const book = { name, createdAt: srs.dayNumber(), statDate: null, statLearned: 0 };
      const id = await db.put(db.STORES.BOOKS, book);
      await loadAllData();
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
      await loadAllData();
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
    body: `<p class="modal-p">
      确定删除单词本 <b>「${esc(book.name)}」</b> 吗？<br>
      其下 <b>${state.entries.length}</b> 个词条及全部复习进度将一并删除，不可恢复。
    </p>`,
    okText: '删除',
    okClass: 'danger',
    onOk: async () => {
      await db.deleteBookWithEntries(book.id);
      state.currentBookId = null;
      await loadAllData();
      render();
      toast('单词本已删除');
    },
  });
}

async function reactivateEntry(entry) {
  srs.reactivate(entry, todayNum());
  await db.put(db.STORES.ENTRIES, entry);
  await refreshEntries();
  render();
  toast(`「${entry.term}」已重新激活`);
}

function confirmDeleteEntry(entry) {
  openModal({
    title: '删除词条',
    body: `<p class="modal-p">确定删除词条 <b>${esc(entry.term)}</b> 吗？<br>其复习进度将一并删除，不可恢复。</p>`,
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

// ============ 弹窗 / Toast ============
let modalCloseHandler = null;

function openModal({ title, body, okText = '确定', cancelText = '取消', okClass = 'primary', okDisabled = false, wide = false, hideFooter = false, onOk }) {
  const root = $('#modalRoot');
  root.hidden = false;
  root.innerHTML = `
    <div class="modal${wide ? ' wide' : ''}">
      <div class="modal-head">
        <h3>${esc(title)}</h3>
        <button class="modal-close" data-close aria-label="关闭">✕</button>
      </div>
      <div class="modal-body">${body}</div>
      ${hideFooter ? '' : `
      <div class="modal-foot">
        <button class="btn ghost" data-close>${esc(cancelText)}</button>
        <button class="btn ${okClass}" data-ok ${okDisabled ? 'disabled' : ''}>${esc(okText)}</button>
      </div>`}
    </div>`;

  const handle = { root, close: null, onClose: null };
  const close = () => {
    if (handle.onClose) handle.onClose();
    root.hidden = true;
    root.innerHTML = '';
    modalCloseHandler = null;
  };
  handle.close = close;
  modalCloseHandler = close;

  const okBtn = root.querySelector('[data-ok]');
  if (okBtn && onOk) {
    okBtn.addEventListener('click', async () => {
      const done = await onOk(root);
      if (done !== false) close();
    });
  }
  return handle;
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
    setTimeout(() => el.remove(), 320);
  }, 2600);
}

// ============ 全局事件绑定 ============
function bindGlobalEvents() {
  $('#addBookBtn').addEventListener('click', openAddBookModal);
  $('#welcomeAddBook').addEventListener('click', openAddBookModal);
  $('#welcomeRestore').addEventListener('click', openBackupModal);
  $('#btnAdd').addEventListener('click', () => openEntryModal());
  $('#btnImport').addEventListener('click', openImportModal);
  $('#btnDict').addEventListener('click', openDictModal);
  $('#btnEnrich').addEventListener('click', openEnrichModal);
  $('#btnRename').addEventListener('click', openRenameBookModal);
  $('#btnDeleteBook').addEventListener('click', openDeleteBookModal);
  $('#btnSettings').addEventListener('click', openSettingsModal);
  $('#btnBackup').addEventListener('click', openBackupModal);
  $('#btnThemeQuick').addEventListener('click', cycleThemeQuick);

  $('#navStats').addEventListener('click', async () => {
    if (state.session) stopSpeak();
    state.session = null;
    await loadAllData();
    showView('stats');
    renderSidebar();
    renderStatsView();
    closeSidebar();
  });

  // 学习启动器分段控件
  $$('input[name="direction"]').forEach((r) => {
    r.addEventListener('change', async () => {
      if (r.checked) {
        state.settings.direction = r.value;
        await saveSettings();
      }
    });
  });
  $$('input[name="studyMode"]').forEach((r) => {
    r.addEventListener('change', async () => {
      if (r.checked) {
        state.settings.studyMode = r.value;
        await saveSettings();
        syncLauncherControls();
      }
    });
  });
  $$('input[name="studyScope"]').forEach((r) => {
    r.addEventListener('change', async () => {
      if (r.checked) {
        state.settings.studyScope = r.value;
        await saveSettings();
        renderCta(bookStats());
      }
    });
  });

  // 学习界面按钮
  $('#btnStudy').addEventListener('click', () => startStudy());
  $('#exitStudy').addEventListener('click', exitStudy);
  $('#btnAgain').addEventListener('click', () => judgeCurrent('again'));
  $('#btnHard').addEventListener('click', () => judgeCurrent('hard'));
  $('#btnGood').addEventListener('click', () => judgeCurrent('good'));
  $('#undoBtn').addEventListener('click', undoJudge);
  $('#studyEditBtn').addEventListener('click', () => {
    const entry = sessionEntry();
    if (!entry) return;
    openEntryModal(entry, '', () => renderStudy());
  });

  // 词条标签 / 搜索（150ms 防抖）/ 排序
  $('#entryTabs').addEventListener('click', (e) => {
    const tab = e.target.closest('.tab');
    if (!tab) return;
    state.tab = tab.dataset.tab;
    state.visibleLimit = PAGE_SIZE;
    renderEntriesList();
  });

  $('#entrySearch').addEventListener('input', (e) => {
    const val = e.target.value;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.search = val;
      state.visibleLimit = PAGE_SIZE;
      renderEntriesList();
    }, 150);
  });

  $('#entrySort').addEventListener('change', (e) => {
    state.sort = e.target.value;
    state.visibleLimit = PAGE_SIZE;
    renderEntriesList();
  });

  // 批量模式
  $('#btnBatchToggle').addEventListener('click', () => {
    state.batchMode = !state.batchMode;
    if (!state.batchMode) state.selectedIds.clear();
    renderBatchBar();
    renderEntriesList();
  });
  $('#batchDone').addEventListener('click', () => {
    state.batchMode = false;
    state.selectedIds.clear();
    renderBatchBar();
    renderEntriesList();
  });
  $('#batchSelectAll').addEventListener('change', (e) => {
    const list = filteredEntries();
    if (e.target.checked) list.forEach((x) => state.selectedIds.add(x.id));
    else state.selectedIds.clear();
    renderBatchBar();
    renderEntriesList();
  });
  $('#batchMove').addEventListener('click', openBatchMoveModal);
  $('#batchReset').addEventListener('click', batchResetSelected);
  $('#batchDelete').addEventListener('click', batchDeleteSelected);

  // 词条列表事件委托
  $('#entriesList').addEventListener('click', (e) => {
    const more = e.target.closest('#btnLoadMore');
    if (more) {
      state.visibleLimit += PAGE_SIZE;
      renderEntriesList();
      return;
    }
    const chk = e.target.closest('input[data-check]');
    if (chk) {
      const id = Number(chk.dataset.check);
      if (chk.checked) state.selectedIds.add(id);
      else state.selectedIds.delete(id);
      chk.closest('.entry-row')?.classList.toggle('selected', chk.checked);
      renderBatchBar();
      return;
    }
    const btn = e.target.closest('[data-act]');
    if (!btn) return;
    const id = Number(btn.dataset.id);
    const entry = state.entries.find((en) => en.id === id);
    if (!entry) return;
    const act = btn.dataset.act;
    if (act === 'speak') speakText(entry.term, { btn });
    else if (act === 'edit') openEntryModal(entry);
    else if (act === 'delete') confirmDeleteEntry(entry);
    else if (act === 'reactivate') reactivateEntry(entry);
  });

  // 学习舞台事件委托（朗读、慢速、例句朗读、点卡翻面）
  $('#studyView .study-stage').addEventListener('click', (e) => {
    const speakBtn = e.target.closest('#speakBtn');
    if (speakBtn) {
      const entry = sessionEntry();
      if (entry) speakText(entry.term, { btn: speakBtn });
      return;
    }
    const slowBtn = e.target.closest('#speakSlowBtn');
    if (slowBtn) {
      const entry = sessionEntry();
      if (entry) speakText(entry.term, { slow: true, btn: slowBtn });
      return;
    }
    const exBtn = e.target.closest('#speakExampleBtn');
    if (exBtn) {
      const entry = sessionEntry();
      if (entry && entry.example) speakText(entry.example, { btn: exBtn });
      return;
    }
    if (e.target.closest('#practiceArea')) return;
    if (e.target.closest('#studyCard')) revealCard();
  });

  bindCardSwipe();

  // 键盘快捷键
  document.addEventListener('keydown', (e) => {
    const modalOpen = !$('#modalRoot').hidden;
    if (modalOpen) {
      if (e.key === 'Escape') closeModal();
      return;
    }
    const studying = !$('#studyView').hidden && state.session;
    if (!studying) return;
    const tag = (e.target && e.target.tagName || '').toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return;

    const s = state.session;
    const entry = sessionEntry();

    if (e.code === 'Space') {
      e.preventDefault();
      if (!s.revealed) revealCard();
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      if (s.revealed) judgeCurrent('again');
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (s.revealed) judgeCurrent('hard');
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      if (s.revealed) judgeCurrent('good');
    } else if (e.key.toLowerCase() === 'r') {
      e.preventDefault();
      if (entry && (s.direction === 'en2zh' || s.mode === 'listen' || s.revealed)) {
        speakText(entry.term, { btn: $('#speakBtn') });
      }
    } else if (e.key.toLowerCase() === 'e') {
      e.preventDefault();
      if (entry) openEntryModal(entry, '', () => renderStudy());
    } else if (e.key === 'Escape') {
      exitStudy();
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') {
      e.preventDefault();
      undoJudge();
    }
  });

  // 弹窗关闭
  $('#modalRoot').addEventListener('click', (e) => {
    if (e.target.id === 'modalRoot' || e.target.closest('[data-close]')) closeModal();
  });

  // 备份弹窗动态按钮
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
  const openSidebar = () => {
    $('#sidebar').classList.add('open');
    $('#sideMask').hidden = false;
  };
  $('#menuBtn').addEventListener('click', openSidebar);
  $('#statsMenuBtn').addEventListener('click', openSidebar);
  $('#sideMask').addEventListener('click', closeSidebar);
}

function closeSidebar() {
  $('#sidebar').classList.remove('open');
  $('#sideMask').hidden = true;
}

// ============ 启动 ============
init();
