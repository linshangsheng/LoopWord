// 联网查词：dictionaryapi.dev（音标/英文释义/例句）+ MyMemory（中文释义）
// 两个均为免费无密钥 API；任一失败不阻塞另一路

const DICT_API = 'https://api.dictionaryapi.dev/api/v2/entries/en/';
const TRANS_API = 'https://api.mymemory.translated.net/get';

function decodeHtml(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

async function fetchJson(url, timeout = 8000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, { signal: ctrl.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch (e) {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// dictionaryapi.dev → { phonetic, definitions:[{pos, def, example}], synonyms }
async function lookupDict(word) {
  // 多词长句跳过英文词典接口（该接口仅收单词/少量固定词组）
  if (word.split(/\s+/).length > 3) return null;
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
          if (defs.length >= 6) break;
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
  if (!defs.length && !phonetic) return null;
  return { phonetic, definitions: defs, synonyms: [...synonyms].slice(0, 8) };
}

// MyMemory → 中文释义（去重与去噪）
async function lookupZh(word) {
  const data = await fetchJson(`${TRANS_API}?q=${encodeURIComponent(word)}&langpair=en|zh-CN`);
  if (!data || !data.responseData || !data.responseData.translatedText) return '';

  const parts = [];
  const seen = new Set();
  const push = (t) => {
    if (!t) return;
    t = decodeHtml(t).trim().replace(/[。.]$/, '');
    if (!t || seen.has(t)) return;
    if (/^[A-Z\s:'-]+$/.test(t)) return;
    if (/MYMEMORY WARNING/i.test(t)) return;
    if (t.toLowerCase() === word.toLowerCase()) return;
    seen.add(t);
    parts.push(t);
  };

  push(data.responseData.translatedText);
  // 句子只取主翻译；单词可补充高质量候选
  if (!/\s/.test(word) && Array.isArray(data.matches)) {
    for (const m of data.matches.slice(0, 5)) {
      if (Number(m.quality) >= 50 || Number(m.match) >= 0.85) push(m.translation);
    }
  }
  return parts.slice(0, 3).join('；');
}

// 组合查询：任一成功即返回结果（zh 可为空）
export async function lookupWord(word) {
  const w = word.trim();
  if (!w) return null;

  const [dict, zh] = await Promise.all([lookupDict(w), lookupZh(w)]);
  if (!dict && !zh) return null;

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

// 仅查询音标与例句（用于批量自动补全）
export async function lookupMetaOnly(word) {
  const w = word.trim();
  if (!w || w.split(/\s+/).length > 3) return null;
  const dict = await lookupDict(w);
  if (!dict) return null;
  const withEx = dict.definitions.find((d) => d.example);
  return {
    phonetic: dict.phonetic || '',
    example: withEx ? withEx.example : '',
  };
}

// 将查词结果转为词条字段（修复：不再把音标重复塞进 note）
export function toEntryFields(r, chosenExample = null) {
  const notes = [];
  if (r.synonyms && r.synonyms.length) notes.push(`近义词：${r.synonyms.join(', ')}`);
  if (r.definitions && r.definitions.length) {
    const d = r.definitions[0];
    notes.push(`${d.pos ? d.pos + '. ' : ''}${d.def}`);
  }
  return {
    term: r.word,
    meaning: r.zh || '(待补中文)',
    phonetic: r.phonetic || '',
    example: chosenExample !== null ? chosenExample : (r.example || ''),
    note: notes.join('\n'),
  };
}
