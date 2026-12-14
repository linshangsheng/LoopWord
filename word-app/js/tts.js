// 浏览器 Web Speech API 发音（支持语速、英/美音色、准确播放状态回调）
let cachedVoices = [];
let activeUtterance = null;

function refreshVoices() {
  if (!('speechSynthesis' in window)) return;
  cachedVoices = window.speechSynthesis.getVoices() || [];
}

if ('speechSynthesis' in window) {
  refreshVoices();
  window.speechSynthesis.onvoiceschanged = refreshVoices;
}

export function isSupported() {
  return 'speechSynthesis' in window;
}

function hasCJK(text) {
  return /[\u4e00-\u9fff\u3400-\u4dbf]/.test(text);
}

function pickVoice(langPrefix, accent = 'en-US') {
  if (!cachedVoices.length) refreshVoices();
  const prefs = [];
  if (langPrefix === 'en') {
    if (accent === 'en-GB') prefs.push('en-GB', 'en-US', 'en-AU', 'en');
    else prefs.push('en-US', 'en-GB', 'en-AU', 'en');
  } else {
    prefs.push('zh-CN', 'zh-TW', 'zh');
  }
  // 优先挑自然度更高的系统/微软/苹果音色
  for (const p of prefs) {
    const matches = cachedVoices.filter((v) =>
      v.lang && v.lang.replace('_', '-').toLowerCase().startsWith(p.toLowerCase())
    );
    if (!matches.length) continue;
    const preferred = matches.find((v) => /natural|samantha|daniel|alex|aria|jenny|google/i.test(v.name));
    return preferred || matches[0];
  }
  return null;
}

export function stopSpeak() {
  activeUtterance = null;
  if (isSupported()) {
    try { window.speechSynthesis.cancel(); } catch (_) {}
  }
}

/**
 * 朗读文本；英文支持美音/英音与语速，支持 onStart/onEnd 准确回调
 */
export function speak(text, { rate = 1.0, accent = 'en-US', onStart = null, onEnd = null } = {}) {
  if (!isSupported() || !text) {
    if (onEnd) onEnd();
    return false;
  }
  try {
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    activeUtterance = u;
    const isEn = !hasCJK(text);
    if (isEn) {
      u.lang = accent === 'en-GB' ? 'en-GB' : 'en-US';
      const v = pickVoice('en', accent);
      if (v) u.voice = v;
    } else {
      u.lang = 'zh-CN';
      const v = pickVoice('zh');
      if (v) u.voice = v;
    }
    u.rate = Math.min(1.5, Math.max(0.5, Number(rate) || 1.0));

    let ended = false;
    const finish = () => {
      if (ended) return;
      ended = true;
      if (activeUtterance === u) activeUtterance = null;
      if (onEnd) onEnd();
    };
    u.onstart = () => { if (onStart) onStart(); };
    u.onend = finish;
    u.onerror = finish;

    // 兜底定时器：防止部分浏览器偶发不触发 onend
    const estMs = Math.max(3000, Math.min(20000, text.length * 160 / u.rate + 2000));
    setTimeout(() => { if (activeUtterance === u && !window.speechSynthesis.speaking) finish(); }, estMs);

    window.speechSynthesis.speak(u);
    return true;
  } catch (e) {
    if (onEnd) onEnd();
    return false;
  }
}
