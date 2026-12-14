// 批量导入解析器：txt / csv / xlsx / json
// 修复：
//  1. 去除 UTF-8 BOM
//  2. CSV 支持 RFC 4180 引号内换行与表头自动识别跳过
//  3. TXT 支持自动跳过明显表头行

const TERM_KEYS = ['term', 'word', 'english', 'en', 'text', 'front', '单词', '词', '英文', '句子', '内容', '单词句子'];
const MEANING_KEYS = ['meaning', 'chinese', 'zh', 'cn', 'translation', 'definition', 'back', '释义', '中文', '中文释义', '意思', '翻译'];
const PHONETIC_KEYS = ['phonetic', 'ipa', 'pronunciation', '音标'];
const NOTE_KEYS = ['note', 'remark', 'notes', '备注', '注释'];
const EXAMPLE_KEYS = ['example', 'examples', 'sentence', '例句'];

function stripBom(text) {
  return String(text || '').replace(/^\uFEFF/, '');
}

function makeRow(line, term, meaning, phonetic = '', note = '', example = '', error = '') {
  return {
    line,
    term: (term || '').trim(),
    meaning: (meaning || '').trim(),
    phonetic: (phonetic || '').trim(),
    note: (note || '').trim(),
    example: (example || '').trim(),
    error,
  };
}

function normKey(k) {
  return String(k || '').trim().toLowerCase().replace(/[\s_\-/／]/g, '');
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

function isHeaderRow(cells) {
  const joined = cells.map(normKey).filter(Boolean);
  if (joined.length < 2) return false;
  const termHit = joined.some((k) => TERM_KEYS.includes(k));
  const meaningHit = joined.some((k) => MEANING_KEYS.includes(k));
  return termHit && meaningHit;
}

function resolveColumns(headerCells) {
  const header = headerCells.map(normKey);
  let termCol = header.findIndex((k) => TERM_KEYS.includes(k));
  let meaningCol = header.findIndex((k) => MEANING_KEYS.includes(k));
  const phoneticCol = header.findIndex((k) => PHONETIC_KEYS.includes(k));
  const noteCol = header.findIndex((k) => NOTE_KEYS.includes(k));
  const exampleCol = header.findIndex((k) => EXAMPLE_KEYS.includes(k));
  if (termCol < 0) termCol = 0;
  if (meaningCol < 0) meaningCol = 1;
  return { termCol, meaningCol, phoneticCol, noteCol, exampleCol };
}

// ---------- TXT：每行一条，格式 单词[Tab]中文（可扩展 音标/备注/例句 列） ----------
export function parseTxt(text) {
  const clean = stripBom(text);
  const rows = [];
  const lines = clean.split(/\r?\n/);
  let cols = { termCol: 0, meaningCol: 1, phoneticCol: 2, noteCol: 3, exampleCol: 4 };
  let checkedHeader = false;

  lines.forEach((raw, i) => {
    const line = i + 1;
    const s = raw.trim();
    if (!s) return;

    let parts = null;
    if (s.includes('\t')) {
      parts = s.split('\t').map((p) => p.trim());
    } else {
      const p2 = s.split(/\s{2,}/).map((p) => p.trim());
      if (p2.length >= 2) parts = p2;
    }

    if (!checkedHeader) {
      checkedHeader = true;
      if (parts && isHeaderRow(parts)) {
        cols = resolveColumns(parts);
        return;
      }
    }

    if (parts && parts.length >= 2 && parts[cols.termCol] && parts[cols.meaningCol]) {
      rows.push(makeRow(
        line,
        parts[cols.termCol],
        parts[cols.meaningCol],
        cols.phoneticCol >= 0 ? (parts[cols.phoneticCol] || '') : '',
        cols.noteCol >= 0 ? (parts[cols.noteCol] || '') : '',
        cols.exampleCol >= 0 ? (parts[cols.exampleCol] || '') : ''
      ));
      return;
    }
    rows.push(makeRow(line, s, '', '', '', '', '格式有误：未找到分隔符（应为 单词[Tab]中文）'));
  });
  return rows;
}

// ---------- CSV（RFC 4180，支持引号转义、字段内换行、自动识别表头） ----------
function parseCsvRecords(text) {
  const records = [];
  let row = [];
  let field = '';
  let inQuotes = false;
  let lineNum = 1;
  let rowStartLine = 1;

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inQuotes) {
      if (c === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        if (c === '\n') lineNum++;
        field += c;
      }
    } else if (c === '"') {
      inQuotes = true;
    } else if (c === ',') {
      row.push(field.trim());
      field = '';
    } else if (c === '\r' || c === '\n') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(field.trim());
      if (row.some((cell) => cell !== '')) {
        records.push({ line: rowStartLine, cells: row });
      }
      row = [];
      field = '';
      lineNum++;
      rowStartLine = lineNum;
    } else {
      field += c;
    }
  }
  row.push(field.trim());
  if (row.some((cell) => cell !== '')) {
    records.push({ line: rowStartLine, cells: row });
  }
  return records;
}

export function parseCsv(text) {
  const clean = stripBom(text);
  const records = parseCsvRecords(clean);
  if (!records.length) return [];

  let start = 0;
  let cols = { termCol: 0, meaningCol: 1, phoneticCol: 2, noteCol: 3, exampleCol: 4 };
  if (isHeaderRow(records[0].cells)) {
    cols = resolveColumns(records[0].cells);
    start = 1;
  }

  const rows = [];
  for (let i = start; i < records.length; i++) {
    const { line, cells } = records[i];
    const term = cells[cols.termCol] || '';
    const meaning = cells[cols.meaningCol] || '';
    if (term && meaning) {
      rows.push(makeRow(
        line,
        term,
        meaning,
        cols.phoneticCol >= 0 ? (cells[cols.phoneticCol] || '') : '',
        cols.noteCol >= 0 ? (cells[cols.noteCol] || '') : '',
        cols.exampleCol >= 0 ? (cells[cols.exampleCol] || '') : ''
      ));
    } else {
      rows.push(makeRow(line, term || cells.join(', '), meaning, '', '', '', '格式有误：列数不足（至少需要 单词、中文 两列）'));
    }
  }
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

export async function parseXlsx(file) {
  const XLSX = await loadXlsxLib();
  const buf = await file.arrayBuffer();
  const wb = XLSX.read(buf, { type: 'array' });
  const sheet = wb.Sheets[wb.SheetNames[0]];
  if (!sheet) return [];
  const matrix = XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: false });
  const rows = [];
  let start = 0;
  let cols = { termCol: 0, meaningCol: 1, phoneticCol: 2, noteCol: 3, exampleCol: 4 };

  if (matrix.length && isHeaderRow(matrix[0])) {
    cols = resolveColumns(matrix[0]);
    start = 1;
  }

  for (let i = start; i < matrix.length; i++) {
    const r = matrix[i] || [];
    const line = i + 1;
    const term = String(r[cols.termCol] ?? '').trim();
    const meaning = String(r[cols.meaningCol] ?? '').trim();
    if (!term && !meaning) continue;
    if (term && meaning) {
      const phonetic = cols.phoneticCol >= 0 ? String(r[cols.phoneticCol] ?? '').trim() : '';
      const note = cols.noteCol >= 0 ? String(r[cols.noteCol] ?? '').trim() : '';
      const example = cols.exampleCol >= 0 ? String(r[cols.exampleCol] ?? '').trim() : '';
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
    data = JSON.parse(stripBom(text));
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
  return parseTxt(text);
}
