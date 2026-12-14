// 浏览器 Web Speech API 发音（支持语速、英/美音色、占位符口语清洗、准确播放状态回调）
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

// 按英文与中文字符占比判断主语言（避免含「(地点)」等中文注释的英文句误走中文音色）
export function isEnglishDominant(text) {
  const s = String(text || '');
  const enCount = (s.match(/[A-Za-z]/g) || []).length;
  const cjkCount = (s.match(/[\u4e00-\u9fff\u3400-\u4dbf]/g) || []).length;
  if (enCount === 0 && cjkCount > 0) return false;
  return enCount >= cjkCount;
}

/**
 * 朗读前口语化清洗：
 * - 去掉括号里的中文注释，如 (地点)
 * - 展开英文缩写占位符：sth -> something，sb -> somebody，the xxx -> the thing，xxx -> something
 * - 处理斜杠多选项（取第一项自然连读）：out/in -> out，(meeting/work/class) -> meeting
 * - 清理省略号为自然停顿，去掉残留括号
 */
export function prepareSpeechText(text) {
  let s = String(text || '').trim();
  if (!s) return { text: '', isEn: true };

  const isEn = isEnglishDominant(s);
  if (!isEn) return { text: s, isEn: false };

  // 1. 移除含中文字符的括号注释，如 (地点)、（某地）
  s = s.replace(/\s*[\(（][^\)）]*[\u4e00-\u9fff\u3400-\u4dbf][^\)）]*[\)）]\s*/g, ' ');

  // 2. 展开常见学习缩写占位符
  s = s.replace(/\bsth\.?(?=\s|$|[.,!?;:\)）])/gi, 'something');
  s = s.replace(/\bsb\.?(?=\s|$|[.,!?;:\)）])/gi, 'somebody');
  s = s.replace(/\bthe\s+xxx\b/gi, 'the thing');
  s = s.replace(/\bxxx\b/gi, 'something');

  // 3. 斜杠多选项仅保留首项，如 out/in -> out, doing/having -> doing, meeting/work/class -> meeting
  s = s.replace(/([A-Za-z][A-Za-z'-]*)(?:\s*\/\s*[A-Za-z][A-Za-z'-]*)+/g, '$1');

  // 4. 去掉英文占位提示外层的括号，如 (facility) -> facility
  s = s.replace(/[\(（]([^\)）]+)[\)）]/g, ' $1 ');

  // 5. 省略号替换为轻微停顿或去除末尾省略号
  s = s.replace(/\s*(?:\.{2,}|…+)\s*([?!.,;:]?)\s*$/g, '$1');
  s = s.replace(/\s*(?:\.{2,}|…+)\s*/g, ', ');

  // 6. 清理多余空格与标点前空白
  s = s.replace(/\s+/g, ' ').replace(/\s+([?!.,;:])/g, '$1').replace(/^,\s*|\s*,\s*$/g, '').trim();

  return { text: s || String(text).trim(), isEn: true };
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
 * 朗读文本；英文支持美音/英音、语速、占位符口语清洗与准确回调
 */
export function speak(text, { rate = 1.0, accent = 'en-US', onStart = null, onEnd = null } = {}) {
  if (!isSupported() || !text) {
    if (onEnd) onEnd();
    return false;
  }
  try {
    window.speechSynthesis.cancel();
    const prepared = prepareSpeechText(text);
    const u = new SpeechSynthesisUtterance(prepared.text);
    activeUtterance = u;

    if (prepared.isEn) {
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

    const estMs = Math.max(3000, Math.min(20000, prepared.text.length * 160 / u.rate + 2000));
    setTimeout(() => { if (activeUtterance === u && !window.speechSynthesis.speaking) finish(); }, estMs);

    window.speechSynthesis.speak(u);
    return true;
  } catch (e) {
    if (onEnd) onEnd();
    return false;
  }
}
