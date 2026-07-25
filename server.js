'use strict';

const express = require('express');
const path = require('path');
const fs = require('fs');
const fsp = require('fs/promises');
const crypto = require('crypto');

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const TMP_FILE = path.join(DATA_DIR, 'db.json.tmp');

const MAX_LABEL_LEN = 100;
const MAX_NAME_LEN = 40;
const MAX_OPTIONS = 5000;

// ---------------------------------------------------------------- 数据层

function defaultDb() {
  return {
    title: '抽签',
    allowRepeatDrawer: false, // false = 同一个人只能抽一次
    options: [],              // 剩余签池 [{ id, label }]
    records: [],              // 抽签记录 [{ id, drawer, label, time }]
  };
}

let db = defaultDb();

/** 把外部读入的数据洗成可信结构，脏字段一律丢弃 */
function normalize(raw) {
  const clean = defaultDb();
  if (!raw || typeof raw !== 'object') return clean;

  if (typeof raw.title === 'string' && raw.title.trim()) {
    clean.title = raw.title.trim().slice(0, 60);
  }
  clean.allowRepeatDrawer = raw.allowRepeatDrawer === true;

  if (Array.isArray(raw.options)) {
    for (const o of raw.options.slice(0, MAX_OPTIONS)) {
      const label = typeof o === 'string' ? o : o && o.label;
      if (typeof label !== 'string' || !label.trim()) continue;
      clean.options.push({
        id: typeof o?.id === 'string' ? o.id : crypto.randomUUID(),
        label: label.trim().slice(0, MAX_LABEL_LEN),
      });
    }
  }

  if (Array.isArray(raw.records)) {
    for (const r of raw.records) {
      if (!r || typeof r.drawer !== 'string' || typeof r.label !== 'string') continue;
      clean.records.push({
        id: typeof r.id === 'string' ? r.id : crypto.randomUUID(),
        drawer: r.drawer.slice(0, MAX_NAME_LEN),
        label: r.label.slice(0, MAX_LABEL_LEN),
        time: typeof r.time === 'string' ? r.time : new Date().toISOString(),
      });
    }
  }
  return clean;
}

function loadDb() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (!fs.existsSync(DB_FILE)) return;
  try {
    db = normalize(JSON.parse(fs.readFileSync(DB_FILE, 'utf8')));
  } catch (err) {
    const backup = `${DB_FILE}.corrupt.${Date.now()}`;
    fs.renameSync(DB_FILE, backup);
    console.error(`数据文件无法解析（${err.message}），已备份到 ${backup}，以空数据启动。`);
    db = defaultDb();
  }
}

// 写盘串行化：先同步取快照保证顺序，再排队做「写临时文件 + 改名」的原子替换
let saveChain = Promise.resolve();
function save() {
  const snapshot = JSON.stringify(db, null, 2);
  saveChain = saveChain.then(async () => {
    await fsp.writeFile(TMP_FILE, snapshot, 'utf8');
    await fsp.rename(TMP_FILE, DB_FILE);
  }).catch((err) => {
    console.error('保存数据失败：', err);
  });
  return saveChain;
}

// ---------------------------------------------------------------- 工具

function publicState() {
  const drawn = db.records.length;
  return {
    title: db.title,
    allowRepeatDrawer: db.allowRepeatDrawer,
    options: db.options,
    records: db.records,
    stats: { remaining: db.options.length, drawn, total: db.options.length + drawn },
  };
}

/**
 * 解析批量输入：每行一个选项，支持 `一等奖*3` / `一等奖 x3` 表示重复 3 份。
 */
function parseLabels(text) {
  const out = [];
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(/^(.*?)\s*[*xX×]\s*(\d{1,4})$/);
    let label = line;
    let count = 1;
    if (m && m[1].trim()) {
      label = m[1].trim();
      count = Math.min(Number(m[2]), 1000);
    }
    label = label.slice(0, MAX_LABEL_LEN);
    for (let i = 0; i < count; i++) out.push(label);
  }
  return out;
}

// ---------------------------------------------------------------- 路由

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/state', (req, res) => {
  res.json(publicState());
});

app.post('/api/settings', async (req, res) => {
  const { title, allowRepeatDrawer } = req.body || {};
  if (typeof title === 'string' && title.trim()) db.title = title.trim().slice(0, 60);
  if (typeof allowRepeatDrawer === 'boolean') db.allowRepeatDrawer = allowRepeatDrawer;
  await save();
  res.json(publicState());
});

/** 批量添加签 */
app.post('/api/options', async (req, res) => {
  const labels = parseLabels(req.body?.text ?? '');
  if (labels.length === 0) return res.status(400).json({ error: '没有解析到任何选项' });
  if (db.options.length + labels.length > MAX_OPTIONS) {
    return res.status(400).json({ error: `签池上限 ${MAX_OPTIONS} 条，当前会超出` });
  }
  for (const label of labels) {
    db.options.push({ id: crypto.randomUUID(), label });
  }
  await save();
  res.json({ added: labels.length, ...publicState() });
});

/** 删除一条未抽出的签 */
app.delete('/api/options/:id', async (req, res) => {
  const idx = db.options.findIndex((o) => o.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: '该选项不存在' });
  db.options.splice(idx, 1);
  await save();
  res.json(publicState());
});

/** 抽签：随机取一条 → 从签池移除 → 落到记录 */
app.post('/api/draw', async (req, res) => {
  const drawer = String(req.body?.drawer ?? '').trim();
  if (!drawer) return res.status(400).json({ error: '请先填写抽签人姓名' });
  if (drawer.length > MAX_NAME_LEN) {
    return res.status(400).json({ error: `姓名不能超过 ${MAX_NAME_LEN} 个字符` });
  }
  if (!db.allowRepeatDrawer && db.records.some((r) => r.drawer === drawer)) {
    return res.status(409).json({ error: `「${drawer}」已经抽过签了` });
  }
  if (db.options.length === 0) {
    return res.status(409).json({ error: '签已经抽完了' });
  }

  // 到这里为止全部是同步操作，Node 单线程下这段不会被其它请求插入，
  // 所以不存在两个人抽到同一支签的竞态。
  const [picked] = db.options.splice(crypto.randomInt(db.options.length), 1);
  const record = {
    id: crypto.randomUUID(),
    drawer,
    label: picked.label,
    time: new Date().toISOString(),
  };
  db.records.push(record);

  await save();
  res.json({ record, ...publicState() });
});

/** 撤销一条记录，restore=true 时把签放回签池 */
app.delete('/api/records/:id', async (req, res) => {
  const idx = db.records.findIndex((r) => r.id === req.params.id);
  if (idx === -1) return res.status(404).json({ error: '该记录不存在' });
  const [removed] = db.records.splice(idx, 1);
  if (req.query.restore === 'true') {
    db.options.push({ id: crypto.randomUUID(), label: removed.label });
  }
  await save();
  res.json(publicState());
});

/**
 * mode=records 清空记录并把已抽的签放回；
 * mode=pool    只清空签池；
 * mode=all     全部清空。
 */
app.post('/api/reset', async (req, res) => {
  const mode = req.body?.mode;
  if (mode === 'records') {
    for (const r of db.records) db.options.push({ id: crypto.randomUUID(), label: r.label });
    db.records = [];
  } else if (mode === 'pool') {
    db.options = [];
  } else if (mode === 'all') {
    db.options = [];
    db.records = [];
  } else {
    return res.status(400).json({ error: '未知的重置方式' });
  }
  await save();
  res.json(publicState());
});

app.get('/api/export', (req, res) => {
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="chouqian-backup.json"');
  res.send(JSON.stringify(db, null, 2));
});

app.get('/api/export.csv', (req, res) => {
  const esc = (v) => `"${String(v).replace(/"/g, '""')}"`;
  const rows = [['序号', '抽签人', '抽到的签', '时间'].map(esc).join(',')];
  db.records.forEach((r, i) => {
    rows.push([i + 1, r.drawer, r.label, new Date(r.time).toLocaleString('zh-CN')].map(esc).join(','));
  });
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="chouqian-records.csv"');
  res.send('﻿' + rows.join('\r\n')); // BOM，Excel 打开不乱码
});

app.post('/api/import', async (req, res) => {
  db = normalize(req.body?.data);
  await save();
  res.json(publicState());
});

app.use((err, req, res, next) => {
  console.error(err);
  res.status(500).json({ error: '服务器内部错误' });
});

loadDb();
app.listen(PORT, () => {
  console.log(`抽签系统已启动：http://localhost:${PORT}`);
  console.log(`数据文件：${DB_FILE}`);
});
