'use strict';

/* ============================================================
   Bing 搜索任务助手 —— 面板逻辑
   一次任务：按设定节奏在 Bing 上逐个搜索关键词。
   每个词之间等待 minDelay~maxDelay 秒，并叠加 ±jitter 抖动；
   搜索完成后随机点开 1~2 条结果、停留几秒再关掉。
   ============================================================ */

const HAS_EXT = typeof chrome !== 'undefined' && !!chrome.tabs && !!chrome.scripting;

const BING_HOME = 'https://www.bing.com/';

/* ---------------- 小工具 ---------------- */

const $ = (sel) => document.querySelector(sel);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.max(0, ms)));
const rand = (a, b) => a + Math.random() * (b - a);
const randInt = (a, b) => Math.floor(rand(a, b + 1));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

function shuffle(list) {
  const arr = list.slice();
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

const sampleN = (list, n) => shuffle(list).slice(0, Math.max(0, Math.min(n, list.length)));

/** "1-2" / "3" / "3~8" → [a, b] */
function parseRange(text, fallback) {
  const src = String(text == null ? '' : text);
  const pair = src.match(/(-?\d+(?:\.\d+)?)\s*[-~到]\s*(-?\d+(?:\.\d+)?)/);
  if (pair) return [Number(pair[1]), Number(pair[2])];
  const one = src.match(/-?\d+(?:\.\d+)?/);
  if (one) {
    const v = Number(one[0]);
    return [v, v];
  }
  return fallback.slice();
}

function parseKeywords(text) {
  const seen = new Set();
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const kw = raw.trim().replace(/\s+/g, ' ');
    if (!kw) continue;
    const key = kw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(kw);
  }
  return out;
}

/* ---------------- 状态 ---------------- */

const DEFAULT_SETTINGS = {
  count: 60,
  minDelay: 1,
  maxDelay: 10,
  jitter: 0.3,
  clicksMin: 1,
  clicksMax: 2,
  dwellMin: 3,
  dwellMax: 8,
  longRestEvery: 0,
  longRestMin: 120,
  longRestMax: 300,
  rememberUsed: true,
};

const settings = Object.assign({}, DEFAULT_SETTINGS);

const state = {
  running: false,
  paused: false,
  stopping: false,
  fetchingHot: false,
  total: 0,
  done: 0,
  failed: 0,
  skipped: 0,
  bingTabId: null,
  currentKeyword: '',
};

let wakeLock = null;
let toastTimer = null;
let kwStatsTimer = null;

/* ---------------- 日志 / 提示 ---------------- */

function log(message, level = '') {
  const box = $('#log');
  if (!box) return;
  const item = document.createElement('li');
  if (level) item.className = level;
  const time = document.createElement('time');
  time.textContent = new Date().toTimeString().slice(0, 8);
  item.appendChild(time);
  item.appendChild(document.createTextNode(message));
  box.appendChild(item);
  while (box.children.length > 400) box.removeChild(box.firstChild);
  box.scrollTop = box.scrollHeight;
}

function toast(message) {
  const el = $('#toast');
  if (!el) return;
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 2400);
}

/* ---------------- UI 渲染 ---------------- */

function setSubtitle(text) {
  const el = $('#subtitle');
  if (el) el.textContent = text;
}

function setCurrentKeyword(text) {
  const el = $('#current-kw');
  if (el) el.textContent = text || '尚未开始';
}

function renderProgress() {
  const total = state.total || settings.count || 0;
  const done = state.done + state.failed;
  const pct = total > 0 ? Math.round((done / total) * 100) : 0;
  const textEl = $('#prog-text');
  const pctEl = $('#prog-pct');
  const barEl = $('#prog-bar');
  if (textEl) textEl.textContent = `${done} / ${total}`;
  if (pctEl) pctEl.textContent = `${pct}%`;
  if (barEl) barEl.style.width = `${pct}%`;
}

function setTimerText(text) {
  const el = $('#timer');
  if (el) el.textContent = text;
}

function setLive(on) {
  const dot = $('#pulse');
  if (!dot) return;
  dot.classList.toggle('live', !!on);
}

function updateButtons() {
  const start = $('#btn-start');
  const pause = $('#btn-pause');
  const stop = $('#btn-stop');
  if (start) {
    start.disabled = state.running;
    start.textContent = state.running ? '任务进行中' : '开始任务';
  }
  if (pause) {
    pause.disabled = !state.running;
    pause.textContent = state.paused ? '继续' : '暂停';
  }
  if (stop) stop.disabled = !state.running;

  for (const key of ['weibo', 'baidu', 'both']) {
    const el = $(`#btn-hot-${key}`);
    if (el) el.disabled = state.running || state.fetchingHot;
  }
}

/* ---------------- 设置读写 ---------------- */

function readSettingsFromUI() {
  settings.count = clamp(parseInt($('#set-count').value, 10) || 60, 1, 500);

  settings.minDelay = Math.max(0, parseFloat($('#set-min').value) || 0);
  settings.maxDelay = Math.max(settings.minDelay, parseFloat($('#set-max').value) || settings.minDelay);
  settings.jitter = clamp((parseFloat($('#set-jitter').value) || 0) / 100, 0, 1);

  const [c1, c2] = parseRange($('#set-clicks').value, [1, 2]);
  settings.clicksMin = clamp(Math.round(c1), 0, 10);
  settings.clicksMax = clamp(Math.round(c2), settings.clicksMin, 10);

  const [d1, d2] = parseRange($('#set-dwell').value, [3, 8]);
  settings.dwellMin = Math.max(0.5, d1);
  settings.dwellMax = Math.max(settings.dwellMin, d2);

  settings.longRestEvery = clamp(parseInt($('#set-rest-every').value, 10) || 0, 0, 200);
  const [r1, r2] = parseRange($('#set-rest-range').value, [120, 300]);
  settings.longRestMin = Math.max(5, r1);
  settings.longRestMax = Math.max(settings.longRestMin, r2);

  settings.rememberUsed = $('#opt-remember').checked;
  return settings;
}

function writeSettingsToUI() {
  $('#set-count').value = settings.count;
  $('#set-min').value = settings.minDelay;
  $('#set-max').value = settings.maxDelay;
  $('#set-jitter').value = Math.round(settings.jitter * 100);
  $('#set-clicks').value = `${settings.clicksMin}-${settings.clicksMax}`;
  $('#set-dwell').value = `${settings.dwellMin}-${settings.dwellMax}`;
  $('#set-rest-every').value = settings.longRestEvery;
  $('#set-rest-range').value = `${settings.longRestMin}-${settings.longRestMax}`;
  $('#opt-remember').checked = !!settings.rememberUsed;
}

async function saveSettings() {
  try {
    await chrome.storage.local.set({ settings: { ...settings } });
  } catch (_) {
    /* 预览模式下忽略 */
  }
}

async function loadSettings() {
  try {
    const stored = await chrome.storage.local.get({ settings: null });
    if (stored && stored.settings) Object.assign(settings, stored.settings);
  } catch (_) {
    /* 忽略 */
  }
  writeSettingsToUI();
}

/* ---------------- 已用关键词记录 ---------------- */

async function loadUsedKeywords() {
  try {
    const stored = await chrome.storage.local.get({ usedKeywords: [] });
    const list = Array.isArray(stored.usedKeywords) ? stored.usedKeywords : [];
    return new Set(list.map((k) => String(k).toLowerCase()));
  } catch (_) {
    return new Set();
  }
}

async function rememberKeyword(keyword) {
  if (!settings.rememberUsed) return;
  try {
    const stored = await chrome.storage.local.get({ usedKeywords: [] });
    const list = Array.isArray(stored.usedKeywords) ? stored.usedKeywords : [];
    const exists = list.some((k) => String(k).toLowerCase() === keyword.toLowerCase());
    if (!exists) list.push(keyword);
    await chrome.storage.local.set({ usedKeywords: list.slice(-6000) });
  } catch (_) {
    /* 忽略 */
  }
}

async function clearUsedKeywords() {
  try {
    await chrome.storage.local.set({ usedKeywords: [] });
    toast('已清空用词记录');
    scheduleKwStats();
  } catch (_) {
    toast('清空失败');
  }
}

async function updateKwStats() {
  const pool = parseKeywords($('#kw-input').value);
  const el = $('#kw-stats');
  if (!el) return;
  if (!pool.length) {
    el.textContent = '未填写';
    return;
  }
  if (!settings.rememberUsed) {
    el.textContent = `${pool.length} 个（去重后）`;
    return;
  }
  const used = await loadUsedKeywords();
  const fresh = pool.filter((k) => !used.has(k.toLowerCase())).length;
  el.textContent = `${pool.length} 个 · 没用过的 ${fresh} 个`;
}

function scheduleKwStats() {
  clearTimeout(kwStatsTimer);
  kwStatsTimer = setTimeout(() => { updateKwStats(); }, 250);
}

/* ---------------- 节奏计算 ---------------- */

function nextDelay() {
  let delay = rand(settings.minDelay, settings.maxDelay);
  if (settings.jitter > 0) {
    delay *= 1 + rand(-settings.jitter, settings.jitter);
  }
  return clamp(delay, settings.minDelay, settings.maxDelay);
}

async function sleepAccurate(ms) {
  const t0 = Date.now();
  await sleep(ms);
  const real = Date.now() - t0;
  if (real > ms * 3 + 2000) {
    log(`计时被浏览器节流：计划 ${(ms / 1000).toFixed(1)}s，实际 ${(real / 1000).toFixed(1)}s。请别最小化面板窗口。`, 'warn');
  }
}

/** 倒计时；暂停时冻结剩余时间。返回 false 表示被停止。 */
async function countdown(seconds, label) {
  let remain = seconds * 1000;
  setTimerText(`${(remain / 1000).toFixed(1)}s`);
  setSubtitle(`${label}：${seconds.toFixed(1)} 秒`);
  while (remain > 0) {
    if (state.stopping) break;
    if (state.paused) {
      setTimerText('已暂停');
      await sleep(250);
      continue;
    }
    const t0 = Date.now();
    await sleep(Math.min(180, remain));
    remain -= Date.now() - t0;
    setTimerText(`${Math.max(0, remain / 1000).toFixed(1)}s`);
  }
  setTimerText('—');
  return !state.stopping;
}

/* ---------------- 浏览器注入函数（必须自包含） ---------------- */

/** 读取当前页面的基本信息。 */
function pageInfo() {
  return {
    url: location.href,
    title: document.title,
    hasBox: !!document.querySelector('#sb_form_q'),
    isBing: /(^|\.)bing\.com$/i.test(location.hostname),
    isHome: location.pathname === '/' || location.pathname === '',
  };
}

/** 在搜索框里逐字敲入关键词。 */
async function typeKeyword(keyword) {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const rnd = (a, b) => a + Math.random() * (b - a);

  const box = document.querySelector('#sb_form_q');
  if (!box) return { ok: false, reason: '没有找到搜索框' };

  try { box.scrollIntoView({ block: 'center' }); } catch (_) {}
  box.focus();
  box.click();
  await wait(rnd(180, 600));

  const clearBox = () => {
    try {
      box.select();
      document.execCommand('delete');
    } catch (_) {}
    const proto = box instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
    setter.call(box, '');
    box.dispatchEvent(new Event('input', { bubbles: true }));
  };

  if (box.value) {
    clearBox();
    await wait(rnd(120, 400));
  }

  const nativeSetter = Object.getOwnPropertyDescriptor(
    box instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype,
    'value'
  ).set;

  for (const ch of keyword) {
    const before = box.value;
    try {
      document.execCommand('insertText', false, ch);
    } catch (_) {}
    if (box.value === before) {
      // execCommand 没生效时退回到原生 value setter + input 事件
      nativeSetter.call(box, box.value + ch);
      box.dispatchEvent(new Event('input', { bubbles: true }));
    }
    await wait(rnd(45, 180));
    if (Math.random() < 0.06) await wait(rnd(250, 900));
  }

  await wait(rnd(300, 900));
  return { ok: true, value: box.value };
}

/** 提交搜索：优先回车（表单提交），偶尔点搜索按钮并带兜底。 */
function submitSearch(useButton) {
  const box = document.querySelector('#sb_form_q');
  if (!box) return false;
  const form = box.form || document.querySelector('#sb_form');
  const button = document.querySelector('#search_icon, #sb_form_go, button[type="submit"]');

  const submitForm = () => {
    try {
      if (form && typeof form.requestSubmit === 'function') {
        form.requestSubmit();
        return true;
      }
      if (form) {
        form.submit();
        return true;
      }
    } catch (_) {
      try { if (form) form.submit(); } catch (__) {}
    }
    return false;
  };

  if (useButton && button) {
    try {
      button.click();
    } catch (_) {}
    // 按钮没触发跳转时，稍后自动补一次表单提交
    setTimeout(() => { submitForm(); }, 700);
    return true;
  }
  return submitForm();
}

/** 等结果出来 → 滚动几屏 → 收集结果链接。 */
async function gatherResults() {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const rnd = (a, b) => a + Math.random() * (b - a);

  for (let i = 0; i < 48; i++) {
    const box = document.querySelector('#b_results');
    if (box && box.children.length > 0) break;
    await wait(250);
  }
  await wait(rnd(400, 1000));

  const rounds = 2 + Math.floor(Math.random() * 3);
  for (let i = 0; i < rounds; i++) {
    try {
      window.scrollBy({ top: rnd(150, 650), behavior: 'smooth' });
    } catch (_) {
      window.scrollBy(0, rnd(150, 650));
    }
    await wait(rnd(380, 1300));
  }

  const links = [];
  const seen = new Set();
  for (const a of document.querySelectorAll('#b_results h2 a')) {
    const href = a.href || '';
    if (!/^https?:\/\//i.test(href)) continue;
    if (a.closest('.b_ad, li.b_ad, #bads')) continue;
    if (seen.has(href)) continue;
    seen.add(href);
    links.push({ href, text: (a.textContent || '').trim().slice(0, 100) });
    if (links.length >= 20) break;
  }

  const captcha = !!document.querySelector('#captcha, .b_captcha, iframe[src*="captcha"], #challenge-form');
  const container = document.querySelector('#b_results');

  return {
    links,
    blocked: captcha || !container,
    captcha,
    url: location.href,
    title: document.title,
  };
}

/* ---------------- 热榜抓取 ---------------- */

const HOT_SOURCES = {
  weibo: {
    name: '微博热搜',
    page: 'https://tophub.today/n/KqndgxeLl9',
  },
  baidu: {
    name: '百度热搜',
    api: 'https://top.baidu.com/api/board?tab=realtime&platform=pc',
    page: 'https://top.baidu.com/board?tab=realtime',
  },
};

const HOT_LABELS = {
  weibo: '微博热搜',
  baidu: '百度热搜',
  both: '两个都抓',
};

/** 从 tophub 的微博热搜页 HTML 里提取标题。 */
function parseWeiboHtml(html) {
  let doc;
  try {
    doc = new DOMParser().parseFromString(html, 'text/html');
  } catch (_) {
    return [];
  }
  const out = [];
  const seen = new Set();
  for (const a of doc.querySelectorAll('a[href*="s.weibo.com/weibo?q="]')) {
    const text = (a.textContent || '').replace(/\s+/g, ' ').trim();
    if (text.length < 2) continue;            // 过滤“查看详细”那个图标链接
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

/** 微博热搜：先直接抓 HTML（快且无感），失败再开后台标签页渲染后抓。 */
async function fetchWeiboHot() {
  try {
    const res = await fetch(HOT_SOURCES.weibo.page, {
      credentials: 'include',
      cache: 'no-store',
    });
    if (res.ok) {
      const list = parseWeiboHtml(await res.text());
      if (list.length) return list;
    }
  } catch (_) {
    /* 反爬或网络问题，走下面的回退 */
  }
  return await scrapeByTab(HOT_SOURCES.weibo.page, extractWeiboFromDom);
}

/** 百度热搜：优先用官方 JSON 接口，不可用再回退到页面 DOM。 */
async function fetchBaiduHot() {
  try {
    const res = await fetch(HOT_SOURCES.baidu.api, { cache: 'no-store' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    const cards = (json && json.data && json.data.cards) || [];
    const out = [];
    const seen = new Set();
    for (const card of cards) {
      for (const item of card.content || []) {
        const title = String(item.word || item.query || '').replace(/\s+/g, ' ').trim();
        if (!title) continue;
        const key = title.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(title);
      }
    }
    if (out.length) return out;
  } catch (_) {
    /* 接口不可用，回退到页面 DOM */
  }
  return await scrapeByTab(HOT_SOURCES.baidu.page, extractBaiduFromDom);
}

/** 开一个后台标签页，等渲染完注入提取函数，最后关掉。 */
async function scrapeByTab(url, extractor) {
  if (!HAS_EXT) return [];
  const tab = await chrome.tabs.create({ url, active: false });
  try {
    await waitTabComplete(tab.id, 25000);
    const list = await runInTab(tab.id, extractor, [], 1);
    return Array.isArray(list) ? list : [];
  } finally {
    try { await chrome.tabs.remove(tab.id); } catch (_) {}
  }
}

/** 注入到 tophub 页面里抓微博热搜标题。 */
async function extractWeiboFromDom() {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const sel = 'a[href*="s.weibo.com/weibo?q="]';
  for (let i = 0; i < 40; i++) {
    if (document.querySelectorAll(sel).length > 5) break;
    await wait(250);
  }
  const out = [];
  const seen = new Set();
  for (const a of document.querySelectorAll(sel)) {
    const text = (a.textContent || '').replace(/\s+/g, ' ').trim();
    if (text.length < 2) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

/** 注入到百度热搜页面里抓标题。 */
async function extractBaiduFromDom() {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const sel = 'a[href*="sa=fyb_news"]';
  for (let i = 0; i < 40; i++) {
    if (document.querySelectorAll(sel).length > 5) break;
    await wait(250);
  }
  const out = [];
  const seen = new Set();
  for (const a of document.querySelectorAll(sel)) {
    const text = (a.textContent || '').replace(/\s+/g, ' ').trim();
    if (text.length < 2) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(text);
  }
  return out;
}

/** 把抓到的标题追加进关键词框（自动去重）。返回新增条数。 */
function appendKeywords(titles) {
  const box = $('#kw-input');
  const existing = parseKeywords(box.value);
  const seen = new Set(existing.map((k) => k.toLowerCase()));
  const merged = existing.slice();
  let added = 0;
  for (const raw of titles) {
    const kw = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
    if (!kw) continue;
    const key = kw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(kw);
    added += 1;
  }
  if (added > 0) {
    box.value = merged.join('\n');
    box.scrollTop = box.scrollHeight;
    scheduleKwStats();
  }
  return added;
}

function setHotBusy(busy, kind) {
  for (const key of ['weibo', 'baidu', 'both']) {
    const el = $(`#btn-hot-${key}`);
    if (!el) continue;
    el.disabled = busy || state.running;
    el.textContent = busy && kind === key ? '抓取中…' : HOT_LABELS[key];
  }
}

async function grabHot(kind) {
  if (state.running || state.fetchingHot) return;
  state.fetchingHot = true;
  setHotBusy(true, kind);

  const targets = kind === 'both' ? ['weibo', 'baidu'] : [kind];
  let totalAdded = 0;

  try {
    for (const src of targets) {
      const source = HOT_SOURCES[src];
      try {
        const list = src === 'weibo' ? await fetchWeiboHot() : await fetchBaiduHot();
        if (!list.length) {
          log(`${source.name}没有抓到内容`, 'warn');
          continue;
        }
        const added = appendKeywords(list);
        totalAdded += added;
        log(`${source.name}：抓到 ${list.length} 条，新增 ${added} 个关键词`, 'ok');
      } catch (err) {
        log(`${source.name}抓取失败：${(err && err.message) || err}`, 'error');
      }
    }
  } finally {
    state.fetchingHot = false;
    setHotBusy(false);
  }

  toast(totalAdded > 0 ? `已加入 ${totalAdded} 个热词` : '没有新增热词，看看日志');
}

/* ---------------- 注入封装 ---------------- */

async function runInTab(tabId, fn, args = [], retries = 1) {
  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const results = await chrome.scripting.executeScript({ target: { tabId }, func: fn, args });
      const first = results && results[0];
      return first && 'result' in first ? first.result : null;
    } catch (err) {
      lastError = err;
      const message = String((err && err.message) || err);
      if (/No tab with id|Invalid tab|Cannot access/i.test(message)) throw err;
      if (attempt < retries) await sleep(500 + attempt * 800);
    }
  }
  throw lastError || new Error('注入脚本失败');
}

async function waitTabComplete(tabId, timeout = 30000, options = {}) {
  if (!HAS_EXT) return true; // 预览模式没有真实标签页事件
  const mustReload = !!(options && options.mustReload);
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(value);
    };
    const timer = setTimeout(() => finish(false), timeout);
    const onUpdated = (id, info, tab) => {
      if (id === tabId && ((info && info.status === 'complete') || (tab && tab.status === 'complete'))) {
        finish(true);
      }
    };
    const onRemoved = (id) => { if (id === tabId) finish(false); };
    function cleanup() {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
    }
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
    chrome.tabs.get(tabId)
      .then((tab) => {
        if (!mustReload && tab && tab.status === 'complete') finish(true);
      })
      .catch(() => finish(false));
  });
}

/* ---------------- 任务流程 ---------------- */

async function ensureBingTab() {
  if (state.bingTabId != null) {
    try {
      await chrome.tabs.get(state.bingTabId);
      return state.bingTabId;
    } catch (_) {
      state.bingTabId = null;
    }
  }
  const tab = await chrome.tabs.create({ url: BING_HOME, active: true });
  state.bingTabId = tab.id;
  await waitTabComplete(tab.id, 30000);
  await sleep(400);
  return tab.id;
}

async function goHome(tabId) {
  // 先挂监听再导航，避免页面加载太快、complete 事件漏掉
  const navigation = waitTabComplete(tabId, 30000, { mustReload: true });
  try {
    await chrome.tabs.update(tabId, { url: BING_HOME, active: true });
  } catch (err) {
    throw new Error(`导航到 Bing 首页失败：${(err && err.message) || err}`);
  }
  const ok = await navigation;
  if (!ok) throw new Error('Bing 首页加载超时');
  await sleep(rand(300, 900));
}

async function openResult(bingTabId, link) {
  let tab = null;
  try {
    tab = await chrome.tabs.create({ url: link.href, active: true, openerTabId: bingTabId });
    await waitTabComplete(tab.id, 25000);
    await sleepAccurate(rand(settings.dwellMin, settings.dwellMax) * 1000);
  } catch (err) {
    log(`打开结果失败：${(err && err.message) || err}`, 'warn');
  } finally {
    if (tab && tab.id != null) {
      try { await chrome.tabs.remove(tab.id); } catch (_) {}
    }
    try { await chrome.tabs.update(bingTabId, { active: true }); } catch (_) {}
  }
}

async function runOneKeyword(keyword, index) {
  const tabId = await ensureBingTab();
  try { await chrome.tabs.update(tabId, { active: true }); } catch (_) {}

  // 决定这次是在首页搜，还是直接在结果页顶部搜索框改词
  let info = null;
  try {
    info = await runInTab(tabId, pageInfo, [], 1);
  } catch (_) {
    info = null;
  }

  if (!info || !info.hasBox) {
    await goHome(tabId);
  } else if (index === 0) {
    if (!info.isHome) await goHome(tabId);
  } else if (Math.random() < 0.4) {
    await goHome(tabId);
  }

  // 输入
  const typed = await runInTab(tabId, typeKeyword, [keyword], 1);
  if (!typed || !typed.ok) {
    throw new Error((typed && typed.reason) || '输入关键词失败');
  }
  const got = String(typed.value || '').replace(/\s+/g, ' ').trim();
  if (got.toLowerCase() !== keyword.toLowerCase()) {
    log(`输入结果不一致（读到“${got}”），继续尝试提交`, 'warn');
  }

  // 提交并等加载：先挂监听，再触发提交
  const navigation = waitTabComplete(tabId, 25000, { mustReload: true });
  const useButton = Math.random() < 0.15;
  chrome.scripting
    .executeScript({ target: { tabId }, func: submitSearch, args: [useButton] })
    .catch(() => { /* 页面开始跳转后上下文销毁，属正常 */ });

  const loaded = await navigation;
  if (!loaded) throw new Error('搜索没有跳转，或结果页加载超时');

  // 收集结果 + 滚动阅读
  const data = await runInTab(tabId, gatherResults, [], 1);
  if (!data) throw new Error('读取搜索结果失败');

  if (data.blocked) {
    if (data.captcha) {
      log('Bing 要求人机验证，暂停 25 秒等你手动处理…', 'error');
      await sleep(25000);
      throw new Error('被人机验证拦截');
    }
    throw new Error('结果页没有出现结果列表');
  }

  // 随机点开 1~2 条
  const want = settings.clicksMax > 0 ? randInt(settings.clicksMin, settings.clicksMax) : 0;
  const picks = sampleN(data.links, want);
  for (const link of picks) {
    if (state.stopping) break;
    await openResult(tabId, link);
    await sleep(rand(400, 1500));
  }

  return { links: data.links.length, opened: picks.length };
}

async function startTask() {
  if (state.running) return;

  readSettingsFromUI();
  await saveSettings();

  const pool = parseKeywords($('#kw-input').value);
  if (!pool.length) {
    toast('先粘贴关键词，每行一个');
    $('#kw-input').focus();
    return;
  }

  let usable = pool;
  if (settings.rememberUsed) {
    const used = await loadUsedKeywords();
    usable = pool.filter((k) => !used.has(k.toLowerCase()));
    if (!usable.length) {
      toast('这些词之前都用过了，点「清空记录」可以重新跑');
      return;
    }
  }

  const count = Math.min(settings.count, usable.length);
  const picked = sampleN(usable, count);
  if (picked.length < settings.count) {
    log(`可用关键词只有 ${picked.length} 个（本任务计划 ${settings.count} 个）`, 'warn');
  }

  state.running = true;
  state.paused = false;
  state.stopping = false;
  state.total = picked.length;
  state.done = 0;
  state.failed = 0;
  state.skipped = 0;
  state.bingTabId = null;

  renderProgress();
  updateButtons();
  setLive(true);
  setSubtitle('正在准备浏览器…');
  await keepAwake(true);

  switchTab('log');
  log(`—— 开始任务：${picked.length} 个关键词，间隔 ${settings.minDelay}~${settings.maxDelay} 秒（抖动 ±${Math.round(settings.jitter * 100)}%）`, 'ok');

  try {
    for (let i = 0; i < picked.length; i++) {
      if (state.stopping) break;

      while (state.paused && !state.stopping) await sleep(300);
      if (state.stopping) break;

      const keyword = picked[i];
      state.currentKeyword = keyword;
      setCurrentKeyword(keyword);
      setSubtitle(`正在搜索：${keyword}`);
      log(`[${i + 1}/${picked.length}] ${keyword}`);

      try {
        const result = await runOneKeyword(keyword, i);
        state.done += 1;
        await rememberKeyword(keyword);
        log(`完成，读到 ${result.links} 条结果，点开 ${result.opened} 条`, 'ok');
      } catch (err) {
        state.failed += 1;
        log(`失败：${(err && err.message) || err}`, 'error');
      }

      renderProgress();

      if (i < picked.length - 1 && !state.stopping) {
        const needRest =
          settings.longRestEvery > 0 && (i + 1) % settings.longRestEvery === 0;
        if (needRest) {
          const rest = rand(settings.longRestMin, settings.longRestMax);
          log(`长休息 ${rest.toFixed(0)} 秒…`, 'warn');
          setCurrentKeyword('长休息');
          await countdown(rest, '长休息');
        } else {
          const delay = nextDelay();
          await countdown(delay, '下一个关键词');
        }
      }
    }
  } catch (err) {
    log(`任务中断：${(err && err.message) || err}`, 'error');
  } finally {
    state.running = false;
    state.paused = false;
    state.stopping = false;
    setLive(false);
    updateButtons();
    setTimerText('—');
    setSubtitle(`已结束：成功 ${state.done} · 失败 ${state.failed}`);
    setCurrentKeyword('已结束');
    renderProgress();
    await keepAwake(false);
    log(`—— 任务结束：成功 ${state.done}，失败 ${state.failed}`, 'ok');
    scheduleKwStats();
  }
}

function stopTask() {
  if (!state.running) return;
  state.stopping = true;
  state.paused = false;
  setSubtitle('正在停止…');
  log('已请求停止，当前步骤结束后退出', 'warn');
}

function togglePause() {
  if (!state.running) return;
  state.paused = !state.paused;
  setSubtitle(state.paused ? '已暂停' : '已继续');
  log(state.paused ? '已暂停（下一步生效）' : '已继续', 'warn');
  updateButtons();
}

/* ---------------- 屏幕常亮 ---------------- */

async function keepAwake(on) {
  if (!('wakeLock' in navigator)) return;
  try {
    if (on) {
      if (!wakeLock) wakeLock = await navigator.wakeLock.request('screen');
    } else if (wakeLock) {
      await wakeLock.release();
      wakeLock = null;
    }
  } catch (_) {
    /* 拿不到就算了 */
  }
}

/* ---------------- 选项卡 ---------------- */

function switchTab(name) {
  for (const el of document.querySelectorAll('.tab')) {
    el.classList.toggle('active', el.dataset.tab === name);
  }
  for (const el of document.querySelectorAll('.tab-pane')) {
    el.classList.toggle('active', el.dataset.pane === name);
  }
}

/* ---------------- 事件绑定 ---------------- */

function bindUI() {
  for (const el of document.querySelectorAll('.tab')) {
    el.addEventListener('click', () => switchTab(el.dataset.tab));
  }
  $('#btn-start').addEventListener('click', () => {
    startTask().catch((err) => {
      log(`启动失败：${(err && err.message) || err}`, 'error');
    });
  });
  $('#btn-pause').addEventListener('click', togglePause);
  $('#btn-stop').addEventListener('click', stopTask);
  $('#btn-clear-used').addEventListener('click', () => { clearUsedKeywords(); });
  $('#btn-clear-log').addEventListener('click', () => { $('#log').innerHTML = ''; });

  $('#btn-hot-weibo').addEventListener('click', () => { grabHot('weibo'); });
  $('#btn-hot-baidu').addEventListener('click', () => { grabHot('baidu'); });
  $('#btn-hot-both').addEventListener('click', () => { grabHot('both'); });

  const settingIds = ['#set-count', '#set-min', '#set-max', '#set-jitter', '#set-clicks', '#set-dwell', '#set-rest-every', '#set-rest-range'];
  for (const id of settingIds) {
    const el = $(id);
    if (el) el.addEventListener('change', () => { readSettingsFromUI(); saveSettings(); });
  }
  $('#opt-remember').addEventListener('change', () => {
    readSettingsFromUI();
    saveSettings();
    scheduleKwStats();
  });

  $('#kw-input').addEventListener('input', scheduleKwStats);

  document.addEventListener('visibilitychange', () => {
    const badge = $('#visibility-badge');
    if (badge) badge.hidden = document.visibilityState === 'visible';
  });
}

/* ---------------- 预览模式（直接打开 panel.html 时） ---------------- */

function installMock() {
  const noopEvent = { addListener() {}, removeListener() {} };
  const fakeLinks = [
    { href: 'https://example.com/doc-a', text: '示例结果 A' },
    { href: 'https://example.com/doc-b', text: '示例结果 B' },
    { href: 'https://example.com/doc-c', text: '示例结果 C' },
    { href: 'https://example.com/doc-d', text: '示例结果 D' },
  ];

  const mockApi = {
    runtime: { getURL: (p) => p, onInstalled: noopEvent },
    storage: {
      local: {
        get: async (keys) => {
          if (keys && typeof keys === 'object') return { ...keys };
          return {};
        },
        set: async () => {},
        remove: async () => {},
      },
      session: { get: async (k) => ({ ...(k && typeof k === 'object' ? k : {}) }), set: async () => {}, remove: async () => {} },
    },
    tabs: {
      create: async (opts) => ({ id: 900 + Math.floor(Math.random() * 90), status: 'complete', url: opts && opts.url }),
      update: async () => {},
      get: async () => ({ id: 1, status: 'complete' }),
      remove: async () => {},
      onUpdated: noopEvent,
      onRemoved: noopEvent,
    },
    scripting: {
      executeScript: async ({ func, args }) => {
        const name = (func && func.name) || '';
        if (name === 'gatherResults') return [{ result: { links: fakeLinks, blocked: false, captcha: false } }];
        if (name === 'pageInfo') return [{ result: { hasBox: true, isHome: true, isBing: true, url: BING_HOME } }];
        if (name === 'typeKeyword') return [{ result: { ok: true, value: (args && args[0]) || '' } }];
        if (name === 'extractWeiboFromDom') {
          return [{ result: ['微博示例热搜：某某官宣', '微博示例热搜：某地暴雨', '微博示例热搜：新剧开播', '微博示例热搜：比赛结果'] }];
        }
        if (name === 'extractBaiduFromDom') {
          return [{ result: ['百度示例热搜：某某回应', '百度示例热搜：政策调整', '百度示例热搜：手机发布', '微博示例热搜：新剧开播'] }];
        }
        return [{ result: true }];
      },
    },
    windows: {
      get: async () => ({ id: 1 }),
      update: async () => {},
      create: async () => ({ id: 2 }),
      onRemoved: noopEvent,
    },
  };

  try {
    window.chrome = mockApi;
  } catch (_) {
    /* chrome 属性只读时走下面的兜底 */
  }
  if (!window.chrome || !window.chrome.tabs) {
    try {
      Object.defineProperty(window, 'chrome', { value: mockApi, configurable: true });
    } catch (_) {
      /* 预览不可用也不影响扩展本体 */
    }
  }
}

/* ---------------- 窗口尺寸校正 ---------------- */

/**
 * 目标尺寸按“屏幕上量到的物理像素”算。Chrome 的 windows API 用的是 DIP，
 * 在 125% / 150% 缩放的屏幕上会被放大，所以这里用 devicePixelRatio 反算。
 */
const PANEL_PHYSICAL = { width: 500, height: 800 };

async function fitWindowToPhysicalSize() {
  if (!HAS_EXT || !chrome.windows || !chrome.windows.getCurrent) return;
  try {
    const win = await chrome.windows.getCurrent();
    if (!win || win.id == null) return;

    const dpr = window.devicePixelRatio || 1;
    const width = Math.round(PANEL_PHYSICAL.width / dpr);
    const height = Math.round(PANEL_PHYSICAL.height / dpr);

    if (Math.abs((win.width || 0) - width) <= 3 && Math.abs((win.height || 0) - height) <= 3) {
      return; // 已经是目标尺寸
    }

    const update = { width, height };
    if (typeof win.left === 'number') {
      update.left = Math.max(0, Math.round(win.left + ((win.width || width) - width) / 2));
    }
    if (typeof win.top === 'number') {
      update.top = Math.max(0, Math.round(win.top + ((win.height || height) - height) / 2));
    }
    await chrome.windows.update(win.id, update);
  } catch (_) {
    /* 改不动就用默认尺寸，不影响使用 */
  }
}

/* ---------------- 启动 ---------------- */

async function init() {
  if (!HAS_EXT) {
    installMock();
    document.title = 'Bing 搜索任务助手（预览模式）';
  }
  bindUI();
  await fitWindowToPhysicalSize();
  await loadSettings();
  readSettingsFromUI();
  renderProgress();
  updateButtons();
  updateKwStats();
  if (!HAS_EXT) {
    log('预览模式：没有扩展环境，搜索流程是模拟的，只用来查看界面。', 'warn');
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', () => { init(); });
} else {
  init();
}
