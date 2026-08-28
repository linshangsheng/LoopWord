// 联网查词：dictionaryapi.dev（音标/英文释义/例句）+ MyMemory（中文释义）
// 两个均为免费无密钥 API；任一失败不阻塞另一路

const DICT_API = 'https://api.dictionaryapi.dev/api/v2/entries/en/';
const TRANS_API = 'https://api.mymemory.translated.net/get';

async function fetchJson(url, timeout = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) return null; // 404 = 未收录
    return await res.json();
  } catch (e) {
    return null; // 网络失败 / 超时
  } finally {
    clearTimeout(timer);
  }
}

// dictionaryapi.dev → { phonetic, definitions:[{pos, def, example}], synonyms }
async function lookupDict(word) {
  const data = await fetchJson(DICT_API + encodeURIComponent(word));
  if (!data || !Array.isArray(data) || !data.length) return null;

  let phonetic = '';
  const defs = [];
  const synonyms = new Set();

  for (const entry of data) {
    if (!phonetic && entry.phonetic) phonetic = entry.phonetic;
    if (Array.isArray(entry.phonetics)) {
      const p = entry.phonetics.find((x) => x.text);
      if (p && !phonetic) phonetic = p.text;
    }
    if (Array.isArray(entry.meanings)) {
      for (const m of entry.meanings) {
        if (Array.isArray(m.synonyms)) m.synonyms.forEach((s) => synonyms.add(s));
        if (!Array.isArray(m.definitions)) continue;
        for (const d of m.definitions) {
          if (!d.definition) continue;
          if (defs.length >= 5) break;
          defs.push({
            pos: m.partOfSpeech || '',
            def: d.definition,
            example: d.example || '',
          });
          if (Array.isArray(d.synonyms)) d.synonyms.forEach((s) => synonyms.add(s));
        }
      }
    }
  }
  if (!defs.length) return null;
  return { phonetic, definitions: defs, synonyms: [...synonyms].slice(0, 8) };
}

// MyMemory → 中文释义（取多个候选中投票合并，去重）
async function lookupZh(word) {
  const data = await fetchJson(`${TRANS_API}?q=${encodeURIComponent(word)}&langpair=en|zh-CN`);
  if (!data || !data.responseData || !data.responseData.translatedText) return '';

  const parts = [];
  const seen = new Set();
  const push = (t) => {
    if (!t) return;
    t = t.trim().replace(/[。.]$/, '');
    if (!t || seen.has(t)) return;
    // 过滤明显异常：全大写提示信息、与原文相同（MyMemory 查不到时会原样回显）
    if (/^[A-Z\s:'-]+$/.test(t)) return;
    if (t.toLowerCase() === word.toLowerCase()) return;
    seen.add(t);
    parts.push(t);
  };

  push(data.responseData.translatedText);
  if (Array.isArray(data.matches)) {
    for (const m of data.matches.slice(0, 6)) push(m.translation);
  }
  return parts.slice(0, 4).join('；');
}

// 组合查询：任一成功即返回结果（zh 可为空）
export async function lookupWord(word) {
  const w = word.trim();
  if (!w) return null;

  const [dict, zh] = await Promise.all([lookupDict(w), lookupZh(w)]);

  // 词典查不到且翻译也拿不到 → 完全失败
  if (!dict && !zh) return null;

  // 从英文释义提取首条例句（若 definitions 自带 example）
  let example = '';
  if (dict) {
    const withEx = dict.definitions.find((d) => d.example);
    if (withEx) example = withEx.example;
  }

  return {
    word: w,
    phonetic: dict ? dict.phonetic : '',
    zh: zh || '',
    definitions: dict ? dict.definitions : [],
    synonyms: dict ? dict.synonyms : [],
    example,
  };
}

// 将查词结果转为词条字段（加入单词本用）
export function toEntryFields(r) {
  const notes = [];
  if (r.phonetic) notes.push(`音标 ${r.phonetic}`);
  if (r.synonyms.length) notes.push(`同义词：${r.synonyms.join(', ')}`);
  if (r.definitions.length) {
    const d = r.definitions[0];
    notes.push(`${d.pos ? d.pos + '. ' : ''}${d.def}`);
  }
  return {
    term: r.word,
    meaning: r.zh || '(待补中文)',
    phonetic: r.phonetic || '',
    example: r.example || '',
    note: notes.join('\n'),
  };
}
