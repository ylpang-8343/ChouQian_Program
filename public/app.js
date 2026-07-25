'use strict';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtTime = (iso) => new Date(iso).toLocaleString('zh-CN', { hour12: false });

let state = { title: '抽签', allowRepeatDrawer: false, options: [], records: [], stats: { remaining: 0, drawn: 0, total: 0 } };
let rolling = false;

// ---------------------------------------------------------------- 网络

async function api(url, options) {
  const res = await fetch(url, options);
  let body = {};
  try { body = await res.json(); } catch { /* 非 JSON 响应 */ }
  if (!res.ok) throw new Error(body.error || `请求失败（${res.status}）`);
  return body;
}

const jsonPost = (url, data) => api(url, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(data),
});

let toastTimer;
function toast(msg, isError) {
  const el = $('toast');
  el.textContent = msg;
  el.className = 'toast show' + (isError ? ' err' : '');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = 'toast'; }, 2600);
}

// ---------------------------------------------------------------- 渲染

function render() {
  document.title = state.title + ' · 抽签系统';
  $('appTitle').textContent = state.title;
  $('statRemaining').textContent = state.stats.remaining;
  $('statDrawn').textContent = state.stats.drawn;
  $('statTotal').textContent = state.stats.total;

  // 抽签页可用性
  const empty = state.stats.remaining === 0;
  $('drawBtn').disabled = empty || rolling;
  if (!rolling) {
    $('drawHint').textContent = empty
      ? (state.stats.total === 0 ? '签池是空的，先去「管理」里添加选项。' : '签已经抽完了。')
      : '';
    $('drawHint').classList.remove('error');
  }

  // 最近结果（倒序，最多 10 条）
  const recent = state.records.slice(-10).reverse();
  $('recentList').innerHTML = recent.length
    ? recent.map((r) => `<li>
        <span class="who">${esc(r.drawer)}</span>
        <span class="what">${esc(r.label)}</span>
        <span class="when">${fmtTime(r.time)}</span>
      </li>`).join('')
    : '<li class="empty">还没有人抽签</li>';

  // 管理页
  $('titleInput').value = state.title;
  $('allowRepeat').checked = state.allowRepeatDrawer;
  $('poolCount').textContent = state.options.length;
  $('recordCount').textContent = state.records.length;

  $('poolList').innerHTML = state.options.length
    ? state.options.map((o) => `<li class="chip">
        <span title="${esc(o.label)}">${esc(o.label)}</span>
        <button data-del-option="${esc(o.id)}" title="删除">×</button>
      </li>`).join('')
    : '<li class="empty">签池为空</li>';

  $('recordBody').innerHTML = state.records.length
    ? state.records.map((r, i) => `<tr>
        <td>${i + 1}</td>
        <td>${esc(r.drawer)}</td>
        <td class="label">${esc(r.label)}</td>
        <td>${fmtTime(r.time)}</td>
        <td><button class="link" data-del-record="${esc(r.id)}">撤销</button></td>
      </tr>`).join('')
    : '<tr><td colspan="5" class="empty">暂无记录</td></tr>';
}

async function refresh() {
  state = await api('/api/state');
  render();
}

// ---------------------------------------------------------------- 抽签

function setReel(text, cls) {
  const reel = $('reel');
  reel.className = 'reel' + (cls ? ' ' + cls : '');
  reel.innerHTML = `<span class="reel-text">${esc(text)}</span>`;
}

async function draw() {
  if (rolling) return;
  const drawer = $('drawerName').value.trim();
  if (!drawer) {
    $('drawHint').textContent = '请先填写你的名字';
    $('drawHint').classList.add('error');
    $('drawerName').focus();
    return;
  }

  rolling = true;
  $('drawBtn').disabled = true;
  $('drawHint').textContent = '';
  $('drawHint').classList.remove('error');

  // 滚动动画用当前签池的文案做视觉噪声，真正的结果由服务端决定
  const pool = state.options.map((o) => o.label);
  const spin = setInterval(() => {
    setReel(pool.length ? pool[Math.floor(Math.random() * pool.length)] : '……', 'rolling');
  }, 70);

  const started = Date.now();
  try {
    const { record } = await jsonPost('/api/draw', { drawer });
    // 至少转满 1.1 秒，太快没有仪式感
    await new Promise((r) => setTimeout(r, Math.max(0, 1100 - (Date.now() - started))));
    clearInterval(spin);
    setReel(record.label, 'settled');
    $('drawHint').textContent = `${record.drawer}，你抽到了「${record.label}」`;
    $('drawerName').value = '';
    await refresh();
  } catch (err) {
    clearInterval(spin);
    setReel('再试一次');
    $('drawHint').textContent = err.message;
    $('drawHint').classList.add('error');
    toast(err.message, true);
    await refresh();
  } finally {
    rolling = false;
    $('drawBtn').disabled = state.stats.remaining === 0;
  }
}

// ---------------------------------------------------------------- 事件

document.querySelectorAll('.tab').forEach((tab) => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('is-active', t === tab));
    document.querySelectorAll('.view').forEach((v) => {
      v.classList.toggle('is-hidden', v.id !== 'view-' + tab.dataset.view);
    });
  });
});

$('drawBtn').addEventListener('click', draw);
// 中文输入法组词时，回车是「选词」而不是「确认抽签」。
// 不拦的话打名字打到一半按回车选字就直接抽了，输入框还会被清空 —— 看起来就像名字输不进去。
let composing = false;
$('drawerName').addEventListener('compositionstart', () => { composing = true; });
$('drawerName').addEventListener('compositionend', () => { composing = false; });
$('drawerName').addEventListener('blur', () => { composing = false; }); // 兜底，别让标志卡死导致回车永久失效
$('drawerName').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  if (composing || e.isComposing || e.keyCode === 229) return; // 229 是部分浏览器的组词态标志
  draw();
});

$('saveSettings').addEventListener('click', async () => {
  try {
    state = await jsonPost('/api/settings', {
      title: $('titleInput').value.trim() || '抽签',
      allowRepeatDrawer: $('allowRepeat').checked,
    });
    render();
    toast('设置已保存');
  } catch (err) { toast(err.message, true); }
});

$('addOptions').addEventListener('click', async () => {
  const text = $('optionsInput').value;
  if (!text.trim()) return toast('请先输入内容', true);
  try {
    const res = await jsonPost('/api/options', { text });
    state = res;
    $('optionsInput').value = '';
    render();
    toast(`已添加 ${res.added} 条`);
  } catch (err) { toast(err.message, true); }
});

// 签池 / 记录里的删除按钮（事件委托）
document.addEventListener('click', async (e) => {
  const optId = e.target.dataset?.delOption;
  const recId = e.target.dataset?.delRecord;
  try {
    if (optId) {
      state = await api(`/api/options/${optId}`, { method: 'DELETE' });
      render();
    } else if (recId) {
      const restore = confirm('撤销这条记录。\n\n点「确定」= 把这支签放回签池；\n点「取消」= 只删记录，签不放回。');
      state = await api(`/api/records/${recId}?restore=${restore}`, { method: 'DELETE' });
      render();
      toast(restore ? '已撤销，签已放回' : '已撤销');
    }
  } catch (err) { toast(err.message, true); }
});

document.querySelectorAll('[data-reset]').forEach((btn) => {
  btn.addEventListener('click', async () => {
    if (!confirm(`确定要「${btn.textContent}」吗？此操作不可撤销。`)) return;
    try {
      state = await jsonPost('/api/reset', { mode: btn.dataset.reset });
      render();
      setReel('准备好了');
      toast('已完成');
    } catch (err) { toast(err.message, true); }
  });
});

$('importBtn').addEventListener('click', () => $('importFile').click());
$('importFile').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  e.target.value = '';
  if (!confirm('恢复备份会覆盖当前所有签池和记录，确定继续？')) return;
  try {
    const data = JSON.parse(await file.text());
    state = await jsonPost('/api/import', { data });
    render();
    toast('备份已恢复');
  } catch (err) { toast('恢复失败：' + err.message, true); }
});

refresh().catch((err) => toast(err.message, true));
