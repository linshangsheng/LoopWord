// 间隔重复（SRS）核心引擎（v2）
// 修复：
//  1. 使用 UTC 日期序数消除东八区/夏令时日期偏移
//  2. plan 计划中 Fail 不再错误推进或毕业，改为回退并安排次日复习
//  3. plan 毕业时正确判断 masterThreshold
//  4. 逾期复习后按相对间隔顺延，避免后续检查点挤在同一天过期
// 增强：
//  - 支持三档判定：again（忘了）/ hard（模糊）/ good（记得），兼容 boolean
//  - 支持两种预设：渐进模式（推荐，连对间隔 3→10→30天）与经典模式（原版 1/7/15/30 + 30天）
//  - 提供下次复习时间预览（previewNextLabel）与未来 7 天到期预测（forecastDue）

export const CLASSIC_CHECKPOINTS = [1, 7, 15, 30];
export const PROGRESSIVE_CHECKPOINTS = [1, 3, 7, 15];
export const PROGRESSIVE_PASS_STEPS = [3, 10, 30];

export const CHECKPOINTS = PROGRESSIVE_CHECKPOINTS;
export const COOLDOWN_DAYS = 30;
export const DEFAULT_MASTER_THRESHOLD = 3;

export function getScheduleConfig(opts = {}) {
  const mode = opts.srsMode || 'progressive';
  const cooldownDays = Math.max(1, Number(opts.cooldownDays) || COOLDOWN_DAYS);
  const checkpoints = mode === 'classic' ? CLASSIC_CHECKPOINTS : PROGRESSIVE_CHECKPOINTS;
  return { mode, cooldownDays, checkpoints };
}

// 本地日历对应的标准天序号（整数，与时区和夏令时无关）
export function dayNumber(date = new Date()) {
  return Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86400000);
}

export function dayNumberToLabel(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return '';
  const d = new Date(n * 86400000);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const day = String(d.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function dayNumberToShort(n) {
  if (n === null || n === undefined || !Number.isFinite(n)) return '';
  const d = new Date(n * 86400000);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
}

export function newEntry(bookId, { term, meaning, phonetic = '', example = '', note = '' }, today = dayNumber()) {
  return {
    id: undefined,
    bookId,
    term,
    meaning,
    phonetic,
    example,
    note,
    status: 'new', // new | pool | plan | cooldown | mastered
    streak: 0,
    planStep: 0,
    srsStart: null,
    nextDue: null,
    cooldownUntil: null,
    createdAt: today,
    judgedAt: null,
    reviewCount: 0,
    wrongCount: 0,
  };
}

// 冷却到期视为回到复习池
export function effectiveStatus(entry, today = dayNumber()) {
  if (entry.status === 'cooldown' && entry.cooldownUntil !== null && today >= entry.cooldownUntil) {
    return 'pool';
  }
  return entry.status;
}

// 是否应出现在学习队列中
export function isDue(entry, today = dayNumber()) {
  const s = effectiveStatus(entry, today);
  if (s === 'new') return true;
  if (s === 'pool') return entry.nextDue === null || entry.nextDue <= today;
  if (s === 'plan') return entry.nextDue !== null && entry.nextDue <= today;
  return false; // cooldown（未到期）| mastered
}

// 是否属于「到期复习」（不含新词）
export function isReviewDue(entry, today = dayNumber()) {
  const s = effectiveStatus(entry, today);
  if (s === 'pool') return entry.nextDue === null || entry.nextDue <= today;
  if (s === 'plan') return entry.nextDue !== null && entry.nextDue <= today;
  return false;
}

function normalizeRating(rating) {
  if (rating === true || rating === 'good' || rating === 'pass') return 'good';
  if (rating === 'hard') return 'hard';
  return 'again';
}

function computePassCooldown(streakAfter, cfg) {
  if (cfg.mode === 'classic') return cfg.cooldownDays;
  const idx = Math.min(streakAfter - 1, PROGRESSIVE_PASS_STEPS.length - 1);
  const base = PROGRESSIVE_PASS_STEPS[Math.max(0, idx)];
  // 若用户调过 cooldownDays，按比例缩放末档
  if (idx === PROGRESSIVE_PASS_STEPS.length - 1) return cfg.cooldownDays;
  return Math.min(base, cfg.cooldownDays);
}

/**
 * 判定一次结果（'again' | 'hard' | 'good'，兼容 boolean），直接修改 entry 并返回。
 */
export function judge(entry, ratingInput, opts = {}) {
  const rating = normalizeRating(ratingInput);
  const today = opts.today ?? dayNumber();
  const threshold = Math.max(1, opts.masterThreshold ?? DEFAULT_MASTER_THRESHOLD);
  const cfg = getScheduleConfig(opts);
  const checkpoints = cfg.checkpoints;

  entry.judgedAt = today;
  entry.reviewCount = (entry.reviewCount || 0) + 1;

  const s = effectiveStatus(entry, today);

  // ---- Again / Fail（忘了） ----
  if (rating === 'again') {
    entry.streak = 0;
    entry.wrongCount = (entry.wrongCount || 0) + 1;
    entry.cooldownUntil = null;
    if (s !== 'plan') {
      entry.status = 'plan';
      entry.planStep = 0;
      entry.srsStart = today;
      entry.nextDue = today + checkpoints[0];
    } else {
      // 计划中再次忘记：绝不毕业！至少回退一步并安排次日强化复习
      entry.status = 'plan';
      entry.planStep = Math.max(0, (entry.planStep || 0) - 1);
      entry.srsStart = today;
      entry.nextDue = today + checkpoints[0];
    }
    return entry;
  }

  // ---- Hard（模糊） ----
  if (rating === 'hard') {
    if (s === 'plan') {
      // 留在当前检查点不推进，缩短间隔 1~3 天后再检
      const curStep = Math.min(entry.planStep || 0, checkpoints.length - 1);
      const half = Math.max(1, Math.min(3, Math.round((checkpoints[curStep] || 2) / 2)));
      entry.status = 'plan';
      entry.nextDue = today + half;
      entry.cooldownUntil = null;
    } else {
      // 新词/复习池模糊：不扣连对也不加连对，3 天后回来巩固
      const hardDays = Math.max(2, Math.min(5, Math.round(cfg.cooldownDays / 6)));
      entry.status = 'cooldown';
      entry.cooldownUntil = today + hardDays;
      entry.nextDue = null;
      entry.srsStart = null;
      entry.planStep = 0;
    }
    return entry;
  }

  // ---- Good / Pass（记得） ----
  if (s === 'plan') {
    advancePlan(entry, today, threshold, cfg);
    return entry;
  }

  // 普通通过（新词 / 复习池 / 冷却到期）
  entry.streak = (entry.streak || 0) + 1;
  entry.planStep = 0;
  entry.srsStart = null;
  entry.nextDue = null;
  const coolDays = computePassCooldown(entry.streak, cfg);
  if (entry.streak >= threshold) {
    entry.status = 'mastered';
    entry.cooldownUntil = today + cfg.cooldownDays;
  } else {
    entry.status = 'cooldown';
    entry.cooldownUntil = today + coolDays;
  }
  return entry;
}

function advancePlan(entry, today, threshold, cfg) {
  const checkpoints = cfg.checkpoints;
  entry.planStep = (entry.planStep || 0) + 1;
  if (entry.planStep >= checkpoints.length) {
    // 走完全部 4 个检查点 → 毕业，计入一次有效通过，并检查掌握阈值
    entry.streak = (entry.streak || 0) + 1;
    entry.nextDue = null;
    entry.srsStart = null;
    entry.planStep = checkpoints.length;
    const coolDays = computePassCooldown(entry.streak, cfg);
    if (entry.streak >= threshold) {
      entry.status = 'mastered';
      entry.cooldownUntil = today + cfg.cooldownDays;
    } else {
      entry.status = 'cooldown';
      entry.cooldownUntil = today + coolDays;
    }
  } else {
    // 防止逾期后后续检查点堆在一起：至少距今天间隔应有的增量天数
    const prevCp = checkpoints[entry.planStep - 1] || 0;
    const nextCp = checkpoints[entry.planStep];
    const minDelta = Math.max(1, nextCp - prevCp);
    const anchored = (entry.srsStart ?? today) + nextCp;
    entry.nextDue = Math.max(today + minDelta, anchored);
  }
}

// 预览某次判定后的下次复习时间文案（不修改原对象）
export function previewNextLabel(entry, ratingInput, opts = {}) {
  const today = opts.today ?? dayNumber();
  const clone = { ...entry };
  judge(clone, ratingInput, { ...opts, today });
  if (clone.status === 'mastered') return '已掌握';
  if (clone.status === 'plan' && clone.nextDue !== null) {
    const diff = Math.max(1, clone.nextDue - today);
    return diff === 1 ? '明天' : `${diff} 天后`;
  }
  if (clone.status === 'cooldown' && clone.cooldownUntil !== null) {
    const diff = Math.max(1, clone.cooldownUntil - today);
    return diff === 1 ? '明天' : `${diff} 天后`;
  }
  return '下次';
}

// 手动重新激活 / 重置词条进度
export function reactivate(entry, today = dayNumber()) {
  entry.status = 'pool';
  entry.streak = 0;
  entry.planStep = 0;
  entry.srsStart = null;
  entry.cooldownUntil = null;
  entry.nextDue = today;
  return entry;
}

// 未来 N 天到期复习预测（不含新词）
export function forecastDue(entries, today = dayNumber(), days = 7) {
  const buckets = Array.from({ length: days }, (_, i) => ({
    day: today + i,
    label: i === 0 ? '今天' : i === 1 ? '明天' : dayNumberToShort(today + i),
    count: 0,
  }));
  for (const e of entries) {
    if (e.status === 'mastered' || e.status === 'new') continue;
    let dueDay = null;
    if (e.status === 'plan') dueDay = e.nextDue;
    else if (e.status === 'cooldown') dueDay = e.cooldownUntil;
    else if (e.status === 'pool') dueDay = e.nextDue ?? today;
    if (dueDay === null || dueDay === undefined) continue;
    const diff = dueDay - today;
    if (diff <= 0) buckets[0].count++;
    else if (diff < days) buckets[diff].count++;
  }
  return buckets;
}

// 列表徽标描述
export function statusBadge(entry, today = dayNumber()) {
  const s = effectiveStatus(entry, today);
  switch (s) {
    case 'new': return { cls: 'badge-new', text: '新词' };
    case 'pool': return { cls: 'badge-due', text: '复习池' };
    case 'plan': {
      const dueNow = isDue(entry, today);
      return { cls: dueNow ? 'badge-due' : 'badge-plan', text: `计划 ${entry.planStep}/4` };
    }
    case 'cooldown': return { cls: 'badge-cool', text: '冷却中' };
    case 'mastered': return { cls: 'badge-done', text: '已掌握' };
    default: return { cls: 'badge-new', text: '—' };
  }
}

// 下次出现时间描述
export function nextDueLabel(entry, today = dayNumber()) {
  const s = effectiveStatus(entry, today);
  if (s === 'mastered') return `连对 ${entry.streak}`;
  if (s === 'plan') {
    if (isDue(entry, today)) return '今天到期';
    const diff = entry.nextDue - today;
    return `${diff} 天后`;
  }
  if (s === 'cooldown') {
    const diff = entry.cooldownUntil - today;
    if (diff <= 0) return '今天到期';
    return `${diff} 天后回池`;
  }
  if (s === 'pool') return entry.streak > 0 ? `连对 ${entry.streak}` : '待复习';
  return '';
}
