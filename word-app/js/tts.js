// 浏览器 Web Speech API 发音
let cachedVoices = [];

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

function pickVoice(langPrefix) {
  if (!cachedVoices.length) refreshVoices();
  const prefs = [];
  if (langPrefix === 'en') prefs.push('en-US', 'en-GB', 'en-AU', 'en');
  else prefs.push('zh-CN', 'zh-TW', 'zh');
  for (const p of prefs) {
    const v = cachedVoices.find((v) => v.lang && v.lang.replace('_', '-').toLowerCase().startsWith(p.toLowerCase()));
    if (v) return v;
  }
  return null;
}

export function stopSpeak() {
  if (isSupported()) window.speechSynthesis.cancel();
}

/**
 * 朗读文本；英文用英文音色，中文用中文音色。
 */
export function speak(text, { rate = 0.95 } = {}) {
  if (!isSupported() || !text) return false;
  try {
    window.speechSynthesis.cancel();
    const u = new SpeechSynthesisUtterance(text);
    const isEn = !hasCJK(text);
    if (isEn) {
      u.lang = 'en-US';
      const v = pickVoice('en');
      if (v) u.voice = v;
    } else {
      u.lang = 'zh-CN';
      const v = pickVoice('zh');
      if (v) u.voice = v;
    }
    u.rate = rate;
    window.speechSynthesis.speak(u);
    return true;
  } catch (e) {
    return false;
  }
}
