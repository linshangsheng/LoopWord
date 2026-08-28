// 批量导入解析器：txt / csv / xlsx / json
// 统一输出：[{ term, meaning, phonetic, note, example, line, error }]

const TERM_KEYS = ['term', 'word', 'english', 'en', 'text', 'front', '单词', '词', '英文', '句子', '内容'];
const MEANING_KEYS = ['meaning', 'chinese', 'zh', 'cn', 'translation', 'definition', 'back', '释义', '中文', '意思', '翻译'];
const PHONETIC_KEYS = ['phonetic', 'ipa', 'pronunciation', '音标'];
const NOTE_KEYS = ['note', 'remark', 'notes', '备注', '注释'];
const EXAMPLE_KEYS = ['example', 'examples', 'sentence', '例句'];

function makeRow(line, term, meaning, phonetic = '', note = '', example = '', error = '') {
  return { line, term: (term || '').trim(), meaning: (meaning || '').trim(), phonetic: (phonetic || '').trim(), note: (note || '').trim(), example: (example || '').trim(), error };
}

function normKey(k) {
  return String(k || '').trim().toLowerCase().replace(/[\s_-]/g, '');
}

function pickField(obj, keys) {
  for (const key of Object.keys(obj)) {
    if (keys.includes(normKey(key))) {
      const v = obj[key];
      if (v !== null && v !== undefined && String(v).trim() !== '') return String(v).trim();
    }
  }
  return '';
}

// ---------- TXT：每行一条，格式 单词[Tab]中文（可扩展 音标/备注/例句 列） ----------
export function parseTxt(text) {
  const rows = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((raw, i) => {
    const line = i + 1;
    const s = raw.trim();
    if (!s) return;
    if (s.includes('\t')) {
      const parts = s.split('\t').map((p) => p.trim());
      if (parts.length >= 2 && parts[0] && parts[1]) {
        rows.push(makeRow(line, parts[0], parts[1], parts[2] || '', parts[3] || '', parts[4] || ''));
        return;
      }
    }
    // 容错：尝试 2 个以上连续空格分隔
    const parts2 = s.split(/\s{2,}/).map((p) => p.trim());
    if (parts2.length >= 2 && parts2[0] && parts2[1]) {
      rows.push(makeRow(line, parts2[0], parts2[1], parts2[2] || '', parts2[3] || '', parts2[4] || ''));
      return;
    }
    rows.push(makeRow(line, s, '', '', '', '', '格式有误：未找到分隔符（应为 单词[Tab]中文）'));
  });
  return rows;
}

// ---------- CSV（支持引号转义） ----------
function splitCsvLine(line) {
  const out = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (inQuotes) {
      if (c === '"') {
        if (line[i + 1] === '"') { cur += '"'; i++; }
        else inQuotes = false;
      } else cur += c;
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out.map((p) => p.trim());
}

export function parseCsv(text) {
  const rows = [];
  const lines = text.split(/\r?\n/);
  lines.forEach((raw, i) => {
    const line = i + 1;
    if (!raw.trim()) return;
    const parts = splitCsvLine(raw);
    if (parts.length >= 2 && parts[0] && parts[1]) {
      rows.push(makeRow(line, parts[0], parts[1], parts[2] || '', parts[3] || '', parts[4] || ''));
    } else {
      rows.push(makeRow(line, raw, '', '', '', '', '格式有误：列数不足（至少需要 单词、中文 两列）'));
    }
  });
  return rows;
}

// ---------- XLSX（借助 SheetJS，懒加载 CDN） ----------
let xlsxLoader = null;
export function loadXlsxLib() {
  if (window.XLSX) return Promise.resolve(window.XLSX);
  if (xlsxLoader) return xlsxLoader;
  xlsxLoader = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js';
    s.onload = () => resolve(window.XLSX);
    s.onerror = () => { xlsxLoader = null; reject(new Error('xlsx 库加载失败（需要网络）')); };
    document.head.appendChild(s);
  });
  return xlsxLoader;
}

function isHeaderRow(cells) {
  const joined = cells.map(normKey).filter(Boolean);
  if (!joined.length) return false;
  const termHit = joined.some((k) => TERM_KEYS.includes(k));
  const meaningHit = joined.some((k) => MEANING_KEYS.includes(k));
  return termHit || meaningHit;
}

export async function parseXlsx(file) {
  const XLSX = await loadXlsxLib();
  const buf = await file.arrayBuffer();
  const wb = XLSX.read(buf, { type: 'array' });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  if (!sheet) return [];
  const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: false });
  const rows = [];
  let start = 0;
  let termCol = 0, meaningCol = 1, phoneticCol = 2, noteCol = 3, exampleCol = 4;

  if (matrix.length && isHeaderRow(matrix[0])) {
    const header = matrix[0].map(normKey);
    termCol = header.findIndex((k) => TERM_KEYS.includes(k));
    meaningCol = header.findIndex((k) => MEANING_KEYS.includes(k));
    phoneticCol = header.findIndex((k) => PHONETIC_KEYS.includes(k));
    noteCol = header.findIndex((k) => NOTE_KEYS.includes(k));
    exampleCol = header.findIndex((k) => EXAMPLE_KEYS.includes(k));
    if (termCol < 0) termCol = 0;
    if (meaningCol < 0) meaningCol = 1;
    start = 1;
  }

  for (let i = start; i < matrix.length; i++) {
    const r = matrix[i] || [];
    const line = i + 1;
    const term = String(r[termCol] ?? '').trim();
    const meaning = String(r[meaningCol] ?? '').trim();
    if (!term && !meaning) continue;
    if (term && meaning) {
      const phonetic = phoneticCol >= 0 ? String(r[phoneticCol] ?? '').trim() : '';
      const note = noteCol >= 0 ? String(r[noteCol] ?? '').trim() : '';
      const example = exampleCol >= 0 ? String(r[exampleCol] ?? '').trim() : '';
      rows.push(makeRow(line, term, meaning, phonetic, note, example));
    } else {
      rows.push(makeRow(line, term, meaning, '', '', '', '格式有误：单词与中文释义均不能为空'));
    }
  }
  return rows;
}

// ---------- JSON（结构化字段） ----------
export function parseJson(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch (e) {
    return [{ line: 0, term: '', meaning: '', phonetic: '', note: '', example: '', error: 'JSON 解析失败：' + e.message }];
  }
  // 兼容 {entries:[]}/{words:[]}/{data:[]} 或直接数组
  if (!Array.isArray(data)) {
    const candidate = ['entries', 'words', 'items', 'data', 'list'].find((k) => Array.isArray(data[k]));
    if (candidate) data = data[candidate];
    else return [{ line: 0, term: '', meaning: '', phonetic: '', note: '', example: '', error: 'JSON 结构不支持：应为对象数组，或含 entries/words/data 数组字段' }];
  }
  const rows = [];
  data.forEach((item, i) => {
    const line = i + 1;
    if (typeof item !== 'object' || item === null) {
      rows.push(makeRow(line, '', '', '', '', '', '格式有误：应为对象'));
      return;
    }
    const term = pickField(item, TERM_KEYS);
    const meaning = pickField(item, MEANING_KEYS);
    const phonetic = pickField(item, PHONETIC_KEYS);
    const note = pickField(item, NOTE_KEYS);
    const example = pickField(item, EXAMPLE_KEYS);
    if (term && meaning) rows.push(makeRow(line, term, meaning, phonetic, note, example));
    else rows.push(makeRow(line, term, meaning, phonetic, note, example, '格式有误：缺少 word/meaning 对应字段'));
  });
  return rows;
}

// ---------- 统一入口 ----------
export async function parseFile(file) {
  const name = file.name.toLowerCase();
  if (name.endsWith('.xlsx') || name.endsWith('.xls')) return parseXlsx(file);
  const text = await file.text();
  if (name.endsWith('.json')) return parseJson(text);
  if (name.endsWith('.csv')) return parseCsv(text);
  if (name.endsWith('.txt')) return parseTxt(text);
  // 未知后缀：按文本尝试
  return parseTxt(text);
}
