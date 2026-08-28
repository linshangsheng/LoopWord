// 间隔重复（SRS）核心引擎
// 规则：
//  - Pass（非计划中词条）→ 连续 pass +1，进入 30 天冷却；达到阈值 → 已掌握
//  - Fail → 进入固定 4 检查点计划（第 1/7/15/30 天），连续 pass 清零
//  - 计划中的判定只推进检查点，不改变 / 不重启计划
//  - 计划走完 → 冷却 30 天（等同普通 Pass 结果）

export const CHECKPOINTS = [1, 7, 15, 30]; // 相对首次 fail 天数
export const COOLDOWN_DAYS = 30;
export const DEFAULT_MASTER_THRESHOLD = 3;

// 本地时区"天序号"（整数），避免跨时区/UTC 偏移问题
export function dayNumber(date = new Date()) {
  const d = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  return Math.floor(d.getTime() / 86400000);
}

export function dayNumberToLabel(n) {
  if (n === null || n === undefined) return '';
  const d = new Date(n * 86400000);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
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
    planStep: 0,       // 已完成的检查点数（0~4）
    srsStart: null,    // 当前 fail 计划起始日（天序号）
    nextDue: null,     // 下次应出现日（天序号）
    cooldownUntil: null,
    createdAt: today,
    judgedAt: null,
  };
}

// 冷却到期视为回到复习池
export function effectiveStatus(entry, today) {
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

/**
 * 判定一次 Pass / Fail，直接修改 entry 并返回。
 */
export function judge(entry, pass, opts = {}) {
  const today = opts.today ?? dayNumber();
  const threshold = opts.masterThreshold ?? DEFAULT_MASTER_THRESHOLD;

  entry.judgedAt = today;

  if (!pass) {
    // ---- Fail ----
    entry.streak = 0;
    const inPlan = effectiveStatus(entry, today) === 'plan';
    if (!inPlan) {
      // 开启新一轮固定 4 检查点计划
      entry.status = 'plan';
      entry.planStep = 0;
      entry.srsStart = today;
      entry.nextDue = today + CHECKPOINTS[0];
      entry.cooldownUntil = null;
    } else {
      // 计划中再次 fail：不重启计划，仅推进检查点
      advancePlan(entry, today);
    }
    return entry;
  }

  // ---- Pass ----
  const s = effectiveStatus(entry, today);
  if (s === 'plan') {
    advancePlan(entry, today);
    return entry;
  }

  // 普通通过（新词 / 复习池 / 冷却到期）
  entry.streak += 1;
  entry.planStep = 0;
  entry.srsStart = null;
  entry.nextDue = null;
  if (entry.streak >= threshold) {
    entry.status = 'mastered';
    entry.cooldownUntil = today + COOLDOWN_DAYS;
  } else {
    entry.status = 'cooldown';
    entry.cooldownUntil = today + COOLDOWN_DAYS;
  }
  return entry;
}

function advancePlan(entry, today) {
  entry.planStep += 1;
  if (entry.planStep >= CHECKPOINTS.length) {
    // 走完全部 4 个检查点 → 毕业，进入冷却（等同普通 Pass 结果）
    entry.status = 'cooldown';
    entry.cooldownUntil = today + COOLDOWN_DAYS;
    entry.nextDue = null;
    entry.srsStart = null;
    entry.planStep = CHECKPOINTS.length;
    entry.streak += 1; // 毕业视作一次通过，计入连续 pass
  } else {
    entry.nextDue = entry.srsStart + CHECKPOINTS[entry.planStep];
  }
}

// 手动重新激活已掌握词条：回到复习池并立即出现一次
export function reactivate(entry, today = dayNumber()) {
  entry.status = 'pool';
  entry.streak = 0;
  entry.planStep = 0;
  entry.srsStart = null;
  entry.cooldownUntil = null;
  entry.nextDue = today;
  return entry;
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
  if (s === 'pool') return '随场次出现';
  return '新词';
}
