'use strict';
/**
 * 2026 年度电子专辑 Top 10 —— 免费音乐元数据服务
 * 零第三方依赖，Node.js 内置模块即可运行。
 *
 * 接口（返回 Apple Music / iTunes 兼容 JSON，附带 _meta）：
 *   GET /api/health                       服务状态
 *   GET /api/search?q=xxx&artist=xxx      多策略检索，按歌手分组（组内 专辑/EP/单曲）
 *   GET /api/lookup?id=collectionId       读取专辑曲目列表
 *   GET /api/editorial?id=collectionId    读取 Apple Music 专辑页编辑点评文案（优先官方中文，不足时翻译为简体中文）
 *   社区榜单：GET /api/community、POST/DELETE /api/community/publish、POST /api/community/rate、
 *            POST /api/community/like（榜单/专辑点赞）、POST/DELETE /api/community/comment（留言与回复）
 */
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');

const PORT = Number(process.env.PORT) || 3000;
const HOST = '0.0.0.0';
const ROOT = __dirname;
const CACHE_TTL = 10 * 60 * 1000; // 10 分钟
const UPSTREAM_TIMEOUT = 9000;
const cache = new Map();

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
};

function fetchText(url, extraHeaders) {
  return new Promise((resolve, reject) => {
    const mod = url.startsWith('https:') ? https : http;
    const req = mod.get(url, {
      headers: Object.assign({
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36',
        'Accept': 'application/json, text/plain, */*'
      }, extraHeaders || {}),
      timeout: UPSTREAM_TIMEOUT
    }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => { body += c; if (body.length > 8e6) req.destroy(new Error('response too large')); });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error('upstream HTTP ' + res.statusCode));
        }
        resolve(body);
      });
    });
    req.on('timeout', () => req.destroy(new Error('upstream timeout')));
    req.on('error', reject);
  });
}
function fetchJSON(url, extraHeaders) {
  return fetchText(url, extraHeaders).then(body => {
    try { return JSON.parse(body); }
    catch (_) { throw new Error('upstream invalid JSON'); }
  });
}

function getCached(key, producer) {
  const hit = cache.get(key);
  if (hit && hit.expires > Date.now()) {
    return Promise.resolve(Object.assign({}, hit.data, { _meta: { servedBy: 'top9-api', upstream: 'itunes.apple.com', cached: true } }));
  }
  return producer().then(data => {
    if (cache.size > 300) {
      for (const [k, v] of cache) if (v.expires <= Date.now()) cache.delete(k);
    }
    cache.set(key, { data, expires: Date.now() + CACHE_TTL });
    return Object.assign({}, data, { _meta: { servedBy: 'top9-api', upstream: 'itunes.apple.com', cached: false } });
  });
}

// 归一化：去掉变音符号、大小写与标点差异，提升 ROSALÍA / Rosalia 等命中率
function norm(s) {
  return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}
// iTunes 将 EP / 单曲的 collectionType 也标为 Album，需结合标题与曲目数判定
function releaseTypeOf(r) {
  const name = String(r.collectionName || '');
  const count = Number(r.trackCount) || 0;
  if (r.collectionType === 'Single' || /\bSingle\b/i.test(name) || count <= 1) return 'Single';
  if (/\bEP\b/i.test(name) || (count >= 2 && count <= 6)) return 'EP';
  return 'Album';
}
const TYPE_ORDER = { Album: 0, EP: 1, Single: 2 };

// 从 entity=song 的曲目结果聚合出专辑条目，补上 entity=album 索引漏收的正式专辑
function collectionsFromResponse(data) {
  const map = new Map();
  for (const r of (data.results || [])) {
    if (r.wrapperType === 'collection' && r.collectionId) {
      if (!map.has(r.collectionId)) map.set(r.collectionId, r);
    } else if (r.wrapperType === 'track' && r.collectionId && r.collectionName) {
      if (map.has(r.collectionId)) continue;
      map.set(r.collectionId, {
        wrapperType: 'collection',
        collectionType: 'Album',
        collectionId: r.collectionId,
        collectionName: r.collectionName,
        artistName: r.artistName,
        artworkUrl100: r.artworkUrl100,
        releaseDate: r.releaseDate,
        primaryGenreName: r.primaryGenreName,
        trackCount: r.trackCount,
        discCount: r.discCount,
        collectionViewUrl: String(r.collectionViewUrl || '').split('?i=')[0]
      });
    }
  }
  return [...map.values()].filter(r => r.collectionId && r.collectionName &&
    ['Album', 'EP', 'Single', 'Compilation', undefined].includes(r.collectionType));
}

function matchScore(r, q, artist) {
  const title = norm(r.collectionName);
  const who = norm(r.artistName);
  const nq = norm(q), na = norm(artist);
  let s = 0;
  if (nq) {
    if (title === nq) s += 12;
    else if (title.startsWith(nq)) s += 9;
    else if (title.includes(nq)) s += 6;
    else if (nq.split(' ').filter(w => w.length > 1).some(w => title.includes(w))) s += 2;
  }
  if (na) {
    if (who === na) s += 7;
    else if (who.includes(na) || na.includes(who)) s += 5;
  }
  if (nq && na && title.includes(nq) && (who.includes(na) || na.includes(who))) s += 8;
  return s;
}
function artistRank(name, artist) {
  const who = norm(name), na = norm(artist);
  if (!na) return 0; // 未指定歌手时，组顺序完全由组内最佳匹配度决定
  if (who === na) return 30;
  if (who.includes(na)) return 22;
  if (na.includes(who)) return 16;
  return 0;
}
// 同一歌手的全部发行连续排列；歌手组按匹配度优先，组内保持 专辑 → EP → 单曲
function sortByArtist(rows, q, artist, limit) {
  const groups = new Map();
  for (const r of rows) {
    const key = norm(r.artistName) || String(r.artistName || '');
    if (!groups.has(key)) groups.set(key, { name: r.artistName, rows: [] });
    groups.get(key).rows.push(r);
  }
  const arr = [...groups.values()];
  for (const g of arr) {
    g.rows.sort((x, y) => {
      const t = TYPE_ORDER[releaseTypeOf(x)] - TYPE_ORDER[releaseTypeOf(y)];
      if (t) return t;
      return matchScore(y, q, artist) - matchScore(x, q, artist);
    });
    g.rank = artistRank(g.name, artist);
    g.best = Math.max(0, ...g.rows.map(r => matchScore(r, q, artist)));
  }
  arr.sort((a, b) => (b.rank - a.rank) || (b.best - a.best) || (b.rows.length - a.rows.length));
  const out = [];
  for (const g of arr) {
    if (limit && out.length >= limit) break;
    out.push(...g.rows); // 按歌手整组加入，避免同一歌手被截断
  }
  return out;
}

function queryStore(term, n) {
  const url = 'https://itunes.apple.com/search?term=' + encodeURIComponent(term) +
    '&entity=album,song&limit=' + n;
  return fetchJSON(url).then(collectionsFromResponse).catch(() => []);
}

function searchAlbums(q, artist, limit) {
  const term = [artist, q].filter(Boolean).join(' ').trim();
  if (!term) return Promise.reject(Object.assign(new Error('缺少 q 或 artist 参数'), { status: 400 }));
  const n = Math.min(Math.max(parseInt(limit, 10) || 40, 20), 200);
  const key = 'search:' + norm(q) + ':' + norm(artist) + ':' + n;

  return getCached(key, async () => {
    const nq = norm(q), na = norm(artist);
    const rows = [];
    const terms = [];
    const push = t => { const v = String(t || '').trim(); if (v && !terms.includes(v)) terms.push(v); };
    push(term);
    push(q);
    push([norm(artist), norm(q)].filter(Boolean).join(' '));
    // 首轮：组合词 + 单独专辑名并行检索（album,song 双实体）
    const first = await Promise.all(terms.slice(0, 3).map(t => queryStore(t, n)));
    first.forEach(list => rows.push(...list));

    // 若仍未命中标题，补查去变音词与歌手名
    if (nq && !rows.some(r => norm(r.collectionName).includes(nq))) {
      const extra = await Promise.all([norm(q), artist].filter(Boolean).map(t => queryStore(t, n)));
      extra.forEach(list => rows.push(...list));
    }

    const seen = new Set();
    const results = rows.filter(r => {
      const k = norm(r.collectionName) + '|' + norm(r.artistName) + '|' + (r.trackCount || 0);
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    // 按歌手分组连续排列（组内 专辑 → EP → 单曲，匹配度优先）
    const trimmed = sortByArtist(results, q, artist, Math.max(n, 60));
    return { resultCount: trimmed.length, results: trimmed };
  });
}

function lookupAlbum(id) {
  if (!id) return Promise.reject(Object.assign(new Error('缺少 id 参数'), { status: 400 }));
  const key = 'lookup:' + String(id);
  return getCached(key, async () => {
    const url = 'https://itunes.apple.com/lookup?id=' + encodeURIComponent(id) + '&entity=song&limit=60';
    const data = await fetchJSON(url);
    return { resultCount: (data.results || []).length, results: data.results || [] };
  });
}

// --- Apple Music 专辑页编辑点评（Editorial Notes） ---
// 使用 Apple Music 官网公开下发的只读前端令牌，启动时自动向官网刷新；仅读取公开专辑文案。
const FALLBACK_WEB_TOKEN = 'eyJ0eXAiOiJKV1QiLCJhbGciOiJFUzI1NiIsImtpZCI6IldlYlBsYXlLaWQifQ.eyJpc3MiOiJBTVBXZWJQbGF5IiwiaWF0IjoxNzk2NDA4MzU2LCJleHAiOjE4MDI0NTYzNTYsInJvb3RfaHR0cHNfb3JpZ2luIjpbImFwcGxlLmNvbSJdfQ.Gzt2dclupkLEymDDmGw7kQd9PzcH6mIyzcficIKId9akjhHGCZK6OC8yVxK8JUVDE70hCnXrahjidy5Mcb-LKQ';
let webToken = { value: FALLBACK_WEB_TOKEN, expires: Date.parse('2027-02-10T00:00:00Z') };
let tokenRefresh = null;
async function getWebToken() {
  if (webToken.value && webToken.expires > Date.now() + 3600e3) return webToken.value;
  if (tokenRefresh) return tokenRefresh;
  tokenRefresh = (async () => {
    try {
      const html = await fetchText('https://music.apple.com/cn/new');
      const m = html.match(/src="(\/assets\/index~[^"]+\.js)"/);
      if (m) {
        const js = await fetchText('https://music.apple.com' + m[1]);
        const tokens = js.match(/eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{10,}/g) || [];
        for (const t of tokens) {
          const payload = JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString('utf8'));
          if (payload.exp && payload.exp * 1000 > Date.now() + 3600e3) {
            webToken = { value: t, expires: payload.exp * 1000 - 86400e3 };
            break;
          }
        }
      }
    } catch (_) { /* 网络受限时沿用内置令牌 */ }
    tokenRefresh = null;
    return webToken.value;
  })();
  return tokenRefresh;
}
function stripHTML(s) {
  return String(s || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ')
    .replace(/\r/g, '').replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n').trim();
}
function clipText(text, max) {
  if (!text || text.length <= max) return text || '';
  const cut = text.slice(0, max);
  const para = cut.lastIndexOf('\n\n');
  if (para > max * 0.55) return cut.slice(0, para).trim();
  const sent = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('。'), cut.lastIndexOf('！'), cut.lastIndexOf('! '));
  if (sent > max * 0.55) return cut.slice(0, sent + 1).trim();
  return cut.replace(/\s+\S*$/, '').trim() + '…';
}
// --- 中文处理：优先官方中文点评；港台繁体转简体；只有英文时翻译为简体中文 ---
const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';
function hasCJK(s) { return /[\u4e00-\u9fff]/.test(String(s || '')); }
function isKana(s) { return /[\u3040-\u30ff]/.test(String(s || '')); }
function isChineseText(s) { return hasCJK(s) && !isKana(s); }

let bingAuth = null;
let bingAuthPending = null;
async function getBingAuth() {
  if (bingAuth && bingAuth.expires > Date.now()) return bingAuth;
  if (bingAuthPending) return bingAuthPending;
  bingAuthPending = (async () => {
    try {
      const html = await fetchText('https://cn.bing.com/translator', {
        'Accept': 'text/html,application/xhtml+xml',
        'Accept-Language': 'zh-CN,zh;q=0.9'
      });
      const km = html.match(/params_AbusePreventionHelper\s*=\s*\[([^\]]+)\]/);
      const ig = html.match(/IG:"([^"]+)"/);
      const iid = html.match(/data-iid="([^"]+)"/);
      if (!km || !ig) throw new Error('bing token parse failed');
      const parts = km[1].split(',');
      bingAuth = {
        key: String(parts[0] || '').replace(/"/g, ''),
        token: String(parts[1] || '').replace(/"/g, ''),
        ig: ig[1],
        iid: (iid && iid[1]) || 'translator.5028.1',
        expires: Date.now() + 5 * 60 * 1000
      };
      return bingAuth;
    } finally {
      bingAuthPending = null;
    }
  })();
  return bingAuthPending;
}
function postForm(url, form, headers) {
  return new Promise((resolve, reject) => {
    const body = Object.keys(form).map(k => encodeURIComponent(k) + '=' + encodeURIComponent(form[k])).join('&');
    const req = https.request(url, {
      method: 'POST',
      headers: Object.assign({
        'User-Agent': BROWSER_UA,
        'Accept': 'application/json, text/plain, */*',
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'Content-Length': Buffer.byteLength(body)
      }, headers || {}),
      timeout: UPSTREAM_TIMEOUT
    }, res => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', c => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('timeout', () => req.destroy(new Error('upstream timeout')));
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}
// 按段落/句子切分，保证单次翻译请求不过长
function splitForTranslate(text, max) {
  const chunks = [];
  let buf = '';
  const flush = () => { if (buf.trim()) chunks.push(buf.trim()); buf = ''; };
  for (const para of String(text || '').split(/\n+/)) {
    const p = para.trim();
    if (!p) continue;
    if (p.length <= max) {
      if (buf && buf.length + 1 + p.length > max) flush();
      buf = buf ? buf + '\n' + p : p;
      continue;
    }
    flush();
    const sentences = p.match(/[^.!?。！？]*[.!?。！？]+|[^.!?。！？]+$/g) || [p];
    for (let s of sentences) {
      s = s.trim();
      while (s.length > max) { chunks.push(s.slice(0, max)); s = s.slice(max); }
      if (!s) continue;
      if (buf && buf.length + s.length > max) flush();
      buf = buf ? buf + s : s;
    }
  }
  flush();
  return chunks.length ? chunks : [''];
}
async function bingTranslate(text, fromLang, toLang) {
  const chunks = splitForTranslate(text, 650);
  const out = [];
  for (const chunk of chunks) {
    let ok = false;
    for (let attempt = 0; attempt < 2 && !ok; attempt++) {
      try {
        const a = await getBingAuth();
        const url = 'https://cn.bing.com/ttranslatev3?isVertical=1&&IG=' + encodeURIComponent(a.ig) + '&IID=' + encodeURIComponent(a.iid);
        const r = await postForm(url, {
          fromLang, to: toLang, text: chunk, token: a.token, key: a.key, tryFetchingGenderDeboosters: 'true'
        }, { Referer: 'https://cn.bing.com/translator' });
        if (r.status !== 200) throw new Error('bing HTTP ' + r.status);
        const j = JSON.parse(r.body);
        const t = j && j[0] && j[0].translations && j[0].translations[0] && j[0].translations[0].text;
        if (!t) throw new Error('bing empty result');
        out.push(t);
        ok = true;
      } catch (err) {
        bingAuth = null;
        if (attempt === 1) throw err;
      }
    }
  }
  return out.join(fromLang === 'zh-Hant' ? '' : '\n').trim();
}
async function myMemoryTranslate(text) {
  const chunks = splitForTranslate(text, 450);
  const out = [];
  for (const chunk of chunks) {
    const data = await fetchJSON('https://api.mymemory.translated.net/get?q=' + encodeURIComponent(chunk) + '&langpair=en|zh-CN');
    const t = data && data.responseData && data.responseData.translatedText;
    if (!t) throw new Error('mymemory empty result');
    out.push(String(t).replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&'));
  }
  return out.join('\n').trim();
}
async function translateToZh(text) {
  try { return await bingTranslate(text, 'en', 'zh-Hans'); }
  catch (_) { return await myMemoryTranslate(text); }
}

const editorialCache = new Map();
function fetchStoreNotes(id, store, headers) {
  const url = `https://amp-api.music.apple.com/v1/catalog/${store}/albums/${encodeURIComponent(id)}` +
    '?fields%5Balbums%5D=name,artistName,editorialNotes';
  return fetchJSON(url, headers).then(data => {
    const attr = data && data.data && data.data[0] && data.data[0].attributes;
    const notes = attr && attr.editorialNotes;
    if (!notes) return null;
    const short = stripHTML(notes.short), standard = stripHTML(notes.standard);
    return (short || standard) ? { store, short, standard } : null;
  }).catch(() => null);
}
async function fetchEditorial(id) {
  const token = await getWebToken();
  const headers = {
    Authorization: 'Bearer ' + token,
    Origin: 'https://music.apple.com',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
  };
  // 1) 先查华语区（中国区官方简体优先，其次港台繁体）
  const zhHits = await Promise.all(['cn', 'tw', 'hk'].map(store => fetchStoreNotes(id, store, headers)));
  let hit = zhHits.find(h => h && isChineseText(h.short || h.standard));
  let short = '', standard = '', storefront = '', translated = false, language = 'zh';
  if (hit) {
    storefront = hit.store;
    short = hit.short;
    standard = hit.standard;
    if (hit.store !== 'cn') {
      // 港台区为繁体，转成简体（失败则保留繁体中文）
      try {
        const [s1, s2] = await Promise.all([
          short ? bingTranslate(clipText(short, 600), 'zh-Hant', 'zh-Hans') : Promise.resolve(''),
          standard ? bingTranslate(clipText(standard, 650), 'zh-Hant', 'zh-Hans') : Promise.resolve('')
        ]);
        if (s1) { short = s1; translated = true; }
        if (s2) { standard = s2; translated = true; }
      } catch (_) { /* 保留繁体原文 */ }
    }
  } else {
    // 2) 华语区没有点评，则取英文区并翻译为简体中文
    const enHits = await Promise.all(['us', 'gb', 'au', 'ca'].map(store => fetchStoreNotes(id, store, headers)));
    hit = enHits.find(Boolean);
    if (hit) {
      storefront = hit.store;
      try {
        const [s1, s2] = await Promise.all([
          hit.short ? translateToZh(clipText(hit.short, 600)) : Promise.resolve(''),
          hit.standard ? translateToZh(clipText(hit.standard, 650)) : Promise.resolve('')
        ]);
        short = s1 || '';
        standard = s2 || '';
        translated = true;
      } catch (_) {
        short = hit.short;
        standard = hit.standard;
        language = 'en';
      }
    }
  }
  if (!storefront) {
    return {
      ok: true, albumId: id, short: '', standard: '', excerpt: '', longExcerpt: '',
      storefront: '', translated: false, language: '', source: 'Apple Music 编辑点评'
    };
  }
  return {
    ok: true,
    albumId: id,
    short,
    standard,
    excerpt: clipText(short || standard, 460),
    longExcerpt: clipText(standard, 460),
    storefront,
    translated,
    language,
    source: 'Apple Music 编辑点评'
  };
}
function getEditorial(id) {
  const key = String(id);
  const hit = editorialCache.get(key);
  if (hit && hit.expires > Date.now()) {
    return Promise.resolve(Object.assign({}, hit.data, { _meta: { servedBy: 'top9-api', upstream: 'music.apple.com', cached: true } }));
  }
  return fetchEditorial(key).then(data => {
    if (editorialCache.size > 200) {
      for (const [k, v] of editorialCache) if (v.expires <= Date.now()) editorialCache.delete(k);
    }
    editorialCache.set(key, { data, expires: Date.now() + 6 * 60 * 60 * 1000 });
    return Object.assign({}, data, { _meta: { servedBy: 'top9-api', upstream: 'music.apple.com', cached: false } });
  });
}

// --- 社区榜单持久化（零依赖本地 JSON 文件） ---
const DATA_DIR = path.join(ROOT, 'data');
const DATA_FILE = path.join(DATA_DIR, 'community.json');
function readCommunity() {
  try {
    const obj = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    return obj && typeof obj === 'object' && obj.users ? obj : { users: {} };
  } catch (_) { return { users: {} }; }
}
function writeCommunity(obj) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8');
  fs.renameSync(tmp, DATA_FILE);
}
function cleanScores(scores) {
  const out = {};
  if (!scores || typeof scores !== 'object') return out;
  for (const [k, v] of Object.entries(scores)) {
    const n = Number(v);
    if (/^\d{2}$/.test(k) && Number.isFinite(n) && n >= 0 && n <= 10) out[k] = Number(n.toFixed(1));
  }
  return out;
}
function cleanAlbum(a) {
  return {
    id: String(a.id || '').slice(0, 60),
    title: String(a.title || '未命名').slice(0, 100),
    artist: String(a.artist || '未知音乐人').slice(0, 100),
    year: String(a.year || '').slice(0, 10),
    genre: String(a.genre || '').slice(0, 80),
    category: String(a.category || '').slice(0, 40),
    tags: Array.isArray(a.tags) ? a.tags.slice(0, 12).map(t => String(t).slice(0, 30)) : [],
    desc: String(a.desc || '').slice(0, 600),
    descSource: a.descSource === 'apple' ? 'apple' : '',
    descTranslated: a.descSource === 'apple' && a.descTranslated === true,
    why: String(a.why || '').slice(0, 600),
    tracks: Array.isArray(a.tracks) ? a.tracks.slice(0, 40).map(t => String(t).slice(0, 120)) : [],
    accent: /^#[0-9a-fA-F]{6}$/.test(a.accent) ? a.accent : '#8fd1dd',
    cover: /^(https?:|data:image\/)/i.test(a.cover || '') ? String(a.cover).slice(0, 400000) : ''
  };
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', c => {
      body += c;
      if (body.length > 2.5e6) { req.destroy(new Error('请求体过大')); reject(new Error('请求体过大')); }
    });
    req.on('end', () => {
      try { resolve(JSON.parse(body)); }
      catch (_) { reject(Object.assign(new Error('无效的 JSON'), { status: 400 })); }
    });
    req.on('error', reject);
  });
}
function genCommentId() {
  return 'c_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
}
function cleanComment(c) {
  const text = String((c && c.text) || '').replace(/\r/g, '').trim().slice(0, 300);
  return {
    id: String((c && c.id) || genCommentId()).slice(0, 40),
    voterId: String((c && c.voterId) || '').slice(0, 60),
    voterName: String((c && c.voterName) || '匿名听众').trim().slice(0, 24) || '匿名听众',
    text,
    ts: String((c && c.ts) || new Date().toISOString()).slice(0, 30),
    replyTo: String((c && c.replyTo) || '').slice(0, 40)
  };
}
function cleanCommentList(list) {
  if (!Array.isArray(list)) return [];
  return list.map(cleanComment).filter(c => c.text).slice(-300);
}
function cleanAlbumCommentMap(map) {
  const out = {};
  if (!map || typeof map !== 'object') return out;
  for (const [aid, list] of Object.entries(map)) {
    const cleaned = cleanCommentList(list);
    if (cleaned.length) out[String(aid).slice(0, 60)] = cleaned;
  }
  return out;
}
function cleanLikeMap(map) {
  const out = {};
  if (!map || typeof map !== 'object') return out;
  for (const [vid, rec] of Object.entries(map)) {
    out[String(vid).slice(0, 60)] = {
      name: String((rec && rec.name) || '匿名听众').slice(0, 24),
      ts: String((rec && rec.ts) || '').slice(0, 30)
    };
  }
  return out;
}
function cleanAlbumLikeMap(map) {
  const out = {};
  if (!map || typeof map !== 'object') return out;
  for (const [aid, likes] of Object.entries(map)) {
    const cleaned = cleanLikeMap(likes);
    if (Object.keys(cleaned).length) out[String(aid).slice(0, 60)] = cleaned;
  }
  return out;
}
function communityStats(user) {
  const albumScores = (user.albums || []).map(a => {
    const votes = Object.assign({}, (user.ratings && user.ratings[a.id] && user.ratings[a.id].scores) || {});
    const pub = (user.publicRatings && user.publicRatings[a.id]) || {};
    const allScores = [];
    const voters = new Set();
    const entry = user.ratings && user.ratings[a.id];
    const own = cleanScores(entry && entry.scores);
    if (Object.keys(own).length) { voters.add(user.id); Object.values(own).forEach(v => allScores.push(v)); }
    for (const [vid, rec] of Object.entries(pub)) {
      if (vid === user.id) continue; // 作者分数只计 ratings，避免双计
      const s = cleanScores(rec && rec.scores);
      if (Object.keys(s).length) { voters.add(vid); Object.values(s).forEach(v => allScores.push(v)); }
    }
    return {
      albumId: a.id,
      score: allScores.length ? Number((allScores.reduce((s, v) => s + v, 0) / allScores.length).toFixed(1)) : null,
      voters: voters.size,
      scoredTracks: allScores.length
    };
  });
  const rated = albumScores.filter(x => x.score != null);
  return {
    albumCount: (user.albums || []).length,
    ratedAlbumCount: rated.length,
    avgScore: rated.length ? Number((rated.reduce((s, x) => s + x.score, 0) / rated.length).toFixed(1)) : null,
    totalVoters: new Set((user.albums || []).flatMap(a => Object.keys((user.publicRatings && user.publicRatings[a.id]) || {}))
      .concat(Object.keys(user.ratings || {}).length ? [user.id] : [])).size,
    likeCount: Object.keys(user.likes || {}).length,
    commentCount: (user.comments || []).length,
    albumScores
  };
}
function publicView(user) {
  return {
    id: user.id,
    username: user.username,
    updatedAt: user.updatedAt,
    albums: user.albums || [],
    ratings: user.ratings || {},
    publicRatings: user.publicRatings || {},
    likes: user.likes || {},
    comments: user.comments || [],
    albumLikes: user.albumLikes || {},
    albumComments: user.albumComments || {},
    stats: communityStats(user)
  };
}
async function handleCommunity(req, res, pathname, parsed) {
  if (pathname === '/api/community' && req.method === 'GET') {
    const db = readCommunity();
    const users = Object.values(db.users).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return sendJSON(res, 200, { users: users.map(publicView) });
  }
  if (pathname === '/api/community/publish' && req.method === 'POST') {
    const body = await readBody(req);
    const uid = String(body.userId || '').trim().slice(0, 60);
    const username = String(body.username || '').trim().slice(0, 24);
    if (!uid || !username || !Array.isArray(body.albums) || !body.albums.length) {
      return sendJSON(res, 400, { error: '需要 userId、username 和至少一张专辑' });
    }
    const db = readCommunity();
    const prev = db.users[uid] || {};
    const albums = body.albums.slice(0, 30).map(cleanAlbum);
    const validIds = new Set(albums.map(a => a.id));
    const ratings = {};
    for (const [aid, r] of Object.entries(body.ratings || {})) {
      if (!validIds.has(aid)) continue;
      const s = cleanScores(r && r.scores);
      if (Object.keys(s).length) ratings[aid] = { scores: s, note: String((r && r.note) || '').slice(0, 500) };
    }
    const albumLikes = {};
    const albumComments = {};
    for (const a of albums) {
      if (prev.albumLikes && prev.albumLikes[a.id]) albumLikes[a.id] = cleanLikeMap(prev.albumLikes[a.id]);
      if (prev.albumComments && prev.albumComments[a.id]) {
        const list = cleanCommentList(prev.albumComments[a.id]);
        if (list.length) albumComments[a.id] = list;
      }
    }
    db.users[uid] = {
      id: uid, username, updatedAt: new Date().toISOString(), albums, ratings,
      publicRatings: prev.publicRatings || {},
      likes: cleanLikeMap(prev.likes),
      comments: cleanCommentList(prev.comments),
      albumLikes, albumComments
    };
    writeCommunity(db);
    return sendJSON(res, 200, { ok: true, user: publicView(db.users[uid]) });
  }
  if (pathname === '/api/community/publish' && req.method === 'DELETE') {
    const uid = String(parsed.searchParams.get('userId') || '').trim().slice(0, 60);
    const db = readCommunity();
    if (db.users[uid]) { delete db.users[uid]; writeCommunity(db); }
    return sendJSON(res, 200, { ok: true });
  }
  if (pathname === '/api/community/rate' && req.method === 'POST') {
    const body = await readBody(req);
    const ownerId = String(body.ownerId || '').trim().slice(0, 60);
    const voterId = String(body.voterId || '').trim().slice(0, 60);
    const albumId = String(body.albumId || '').trim().slice(0, 60);
    if (!ownerId || !voterId || !albumId) return sendJSON(res, 400, { error: '缺少 ownerId / voterId / albumId' });
    const db = readCommunity();
    const owner = db.users[ownerId];
    if (!owner) return sendJSON(res, 404, { error: '榜单不存在' });
    if (!owner.albums.some(a => a.id === albumId)) return sendJSON(res, 404, { error: '专辑不存在' });
    const scores = cleanScores(body.scores);
    const note = String(body.note || '').slice(0, 500);
    if (voterId === ownerId) {
      // 作者给自己榜单打分：直接更新自己的原始评分，避免与访客记录重复计分
      if (!owner.ratings) owner.ratings = {};
      if (Object.keys(scores).length) owner.ratings[albumId] = { scores, note };
      else delete owner.ratings[albumId];
      if (owner.publicRatings && owner.publicRatings[albumId]) delete owner.publicRatings[albumId][ownerId];
    } else {
      if (!owner.publicRatings) owner.publicRatings = {};
      if (!owner.publicRatings[albumId]) owner.publicRatings[albumId] = {};
      if (Object.keys(scores).length) {
        owner.publicRatings[albumId][voterId] = {
          scores, note,
          voterName: String(body.voterName || '匿名听众').slice(0, 24),
          updatedAt: new Date().toISOString()
        };
      } else {
        delete owner.publicRatings[albumId][voterId];
      }
    }
    writeCommunity(db);
    return sendJSON(res, 200, { ok: true, user: publicView(owner) });
  }
  // 点赞：albumId 为空时点为「整份榜单」点赞，带 albumId 时为该专辑点赞；同一身份再次点击即取消
  if (pathname === '/api/community/like' && req.method === 'POST') {
    const body = await readBody(req);
    const ownerId = String(body.ownerId || '').trim().slice(0, 60);
    const voterId = String(body.voterId || '').trim().slice(0, 60);
    const voterName = String(body.voterName || '匿名听众').trim().slice(0, 24) || '匿名听众';
    const albumId = String(body.albumId || '').trim().slice(0, 60);
    if (!ownerId || !voterId) return sendJSON(res, 400, { error: '缺少 ownerId / voterId' });
    const db = readCommunity();
    const owner = db.users[ownerId];
    if (!owner) return sendJSON(res, 404, { error: '榜单不存在' });
    let liked;
    if (albumId) {
      if (!(owner.albums || []).some(a => a.id === albumId)) return sendJSON(res, 404, { error: '专辑不存在' });
      if (!owner.albumLikes || typeof owner.albumLikes !== 'object') owner.albumLikes = {};
      if (!owner.albumLikes[albumId] || typeof owner.albumLikes[albumId] !== 'object') owner.albumLikes[albumId] = {};
      const box = owner.albumLikes[albumId];
      if (box[voterId]) { delete box[voterId]; liked = false; }
      else { box[voterId] = { name: voterName, ts: new Date().toISOString() }; liked = true; }
      if (!Object.keys(box).length) delete owner.albumLikes[albumId];
    } else {
      if (!owner.likes || typeof owner.likes !== 'object') owner.likes = {};
      if (owner.likes[voterId]) { delete owner.likes[voterId]; liked = false; }
      else { owner.likes[voterId] = { name: voterName, ts: new Date().toISOString() }; liked = true; }
    }
    writeCommunity(db);
    return sendJSON(res, 200, { ok: true, liked, user: publicView(owner) });
  }
  // 留言 / 回复：albumId 为空时留言到榜单，带 albumId 时留言到该专辑；replyTo 指向被回复的留言
  if (pathname === '/api/community/comment' && req.method === 'POST') {
    const body = await readBody(req);
    const ownerId = String(body.ownerId || '').trim().slice(0, 60);
    const voterId = String(body.voterId || '').trim().slice(0, 60);
    const voterName = String(body.voterName || '匿名听众').trim().slice(0, 24) || '匿名听众';
    const albumId = String(body.albumId || '').trim().slice(0, 60);
    const text = String(body.text || '').replace(/\r/g, '').trim().slice(0, 300);
    if (!ownerId || !voterId) return sendJSON(res, 400, { error: '缺少 ownerId / voterId' });
    if (!text) return sendJSON(res, 400, { error: '留言内容不能为空' });
    const db = readCommunity();
    const owner = db.users[ownerId];
    if (!owner) return sendJSON(res, 404, { error: '榜单不存在' });
    let list;
    if (albumId) {
      if (!(owner.albums || []).some(a => a.id === albumId)) return sendJSON(res, 404, { error: '专辑不存在' });
      if (!owner.albumComments || typeof owner.albumComments !== 'object') owner.albumComments = {};
      if (!Array.isArray(owner.albumComments[albumId])) owner.albumComments[albumId] = [];
      list = owner.albumComments[albumId];
    } else {
      if (!Array.isArray(owner.comments)) owner.comments = [];
      list = owner.comments;
    }
    let replyTo = String(body.replyTo || '').trim().slice(0, 40);
    if (replyTo && !list.some(c => c && c.id === replyTo)) replyTo = '';
    const comment = {
      id: genCommentId(), voterId, voterName, text,
      ts: new Date().toISOString(), replyTo
    };
    list.push(comment);
    if (list.length > 300) list.splice(0, list.length - 300);
    writeCommunity(db);
    return sendJSON(res, 200, { ok: true, comment, user: publicView(owner) });
  }
  // 删除留言：本人可删自己的留言，榜单作者可删自己榜单下的任意留言；连同其下回复一并移除
  if (pathname === '/api/community/comment' && req.method === 'DELETE') {
    const ownerId = String(parsed.searchParams.get('ownerId') || '').trim().slice(0, 60);
    const voterId = String(parsed.searchParams.get('voterId') || '').trim().slice(0, 60);
    const albumId = String(parsed.searchParams.get('albumId') || '').trim().slice(0, 60);
    const commentId = String(parsed.searchParams.get('commentId') || '').trim().slice(0, 40);
    if (!ownerId || !voterId || !commentId) return sendJSON(res, 400, { error: '缺少 ownerId / voterId / commentId' });
    const db = readCommunity();
    const owner = db.users[ownerId];
    if (!owner) return sendJSON(res, 404, { error: '榜单不存在' });
    const list = albumId
      ? ((owner.albumComments && owner.albumComments[albumId]) || [])
      : (owner.comments || []);
    const target = list.find(c => c && c.id === commentId);
    if (!target) return sendJSON(res, 404, { error: '留言不存在' });
    if (target.voterId !== voterId && ownerId !== voterId) return sendJSON(res, 403, { error: '只能删除自己的留言' });
    const remove = new Set([commentId]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const c of list) {
        if (c && c.replyTo && remove.has(c.replyTo) && !remove.has(c.id)) { remove.add(c.id); grew = true; }
      }
    }
    const next = list.filter(c => !(c && remove.has(c.id)));
    if (albumId) {
      if (next.length) owner.albumComments[albumId] = next;
      else if (owner.albumComments) delete owner.albumComments[albumId];
    } else {
      owner.comments = next;
    }
    writeCommunity(db);
    return sendJSON(res, 200, { ok: true, user: publicView(owner) });
  }
  return null;
}

function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, HEAD, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type'
  });
  res.end(body);
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const file = path.resolve(ROOT, rel);
  if (!file.startsWith(ROOT + path.sep) && file !== path.join(ROOT, 'index.html')) {
    return sendJSON(res, 403, { error: 'forbidden' });
  }
  const ext = path.extname(file).toLowerCase();
  if (!MIME[ext]) return sendJSON(res, 404, { error: 'not found' });
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) return sendJSON(res, 404, { error: 'not found' });
    res.writeHead(200, { 'Content-Type': MIME[ext], 'Cache-Control': 'no-cache' });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

const server = http.createServer(async (req, res) => {
  const parsed = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
  const pathname = parsed.pathname;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, HEAD, POST, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type'
    });
    return res.end();
  }
  if (req.method !== 'GET' && req.method !== 'HEAD' && !pathname.startsWith('/api/community')) {
    return sendJSON(res, 405, { error: 'method not allowed' });
  }

  try {
    if (pathname.startsWith('/api/community')) {
      const handled = await handleCommunity(req, res, pathname, parsed);
      if (handled !== null) return handled;
    }
    if (pathname === '/api/health') {
      return sendJSON(res, 200, {
        ok: true,
        service: 'top9-music-api',
        version: '1.6',
        upstream: 'itunes.apple.com + music.apple.com (zh editorial notes)',
        cacheEntries: cache.size
      });
    }
    if (pathname === '/api/search') {
      const data = await searchAlbums(
        parsed.searchParams.get('q') || '',
        parsed.searchParams.get('artist') || '',
        parsed.searchParams.get('limit')
      );
      return sendJSON(res, 200, data);
    }
    if (pathname === '/api/lookup') {
      const data = await lookupAlbum(parsed.searchParams.get('id'));
      return sendJSON(res, 200, data);
    }
    if (pathname === '/api/editorial') {
      const data = await getEditorial(parsed.searchParams.get('id'));
      return sendJSON(res, 200, data);
    }
    if (pathname.startsWith('/api/')) {
      return sendJSON(res, 404, { error: 'unknown api endpoint' });
    }
    serveStatic(req, res, pathname);
  } catch (err) {
    sendJSON(res, err.status || 502, { error: err.message || 'upstream failed' });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`Top9 music API listening on http://${HOST}:${PORT}`);
});
