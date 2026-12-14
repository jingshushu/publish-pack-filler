// Pure-JS Zero-Dependency Feishu / Lark Bitable Engine (v2.0.0)
// Runs inside Chrome MV3 Service Worker (background.js) — 100% decoupled from local Python / CLI / OS environment.
// Supports both Feishu Custom App (App ID + App Secret) and Personal Base Token, Multi-Table (Z3/B/C) & Single-Table schemas,
// Schema Auto-Discovery, Cloud PublishPack Snapshot Fallback, and 6h Schedule Conflict Detection.

'use strict';

const FEISHU_CONFIG_STORAGE_KEY = 'ppf_feishu_config_v1';
const FEISHU_SCHEMA_CACHE_KEY = 'ppf_feishu_schema_cache_v1';
const FEISHU_TAT_CACHE_KEY = 'ppf_feishu_tat_cache_v1';

const DEFAULT_FEISHU_CONFIG = {
  enabled: false,
  authType: 'app', // 'app' | 'personal_token'
  apiDomain: 'https://open.feishu.cn', // or 'https://open.larksuite.com'
  appId: '',
  appSecret: '',
  personalBaseToken: '',
  baseUrl: '',
  baseToken: '',
  schemaMode: 'multi_table', // 'multi_table' | 'single_table'
  statusSyncMode: 'auto', // 'auto' (优先写状态，遇 1254062 自动降级仅写时间文案) | 'time_only' (仅写时间与文案，状态交由飞书自动化流转)
  minGapHours: 6,
  batchConfirmAlways: false, // 批量多端打开前是否总是停留在中转页确认（false=无异常极速自动打开，遇异常自动停留选择）
  batchMaxAutoTabs: 6, // 单次全自动打开的最大标签页数量阈值，超出时停留在中转页确认防卡顿
  customPlatforms: {}, // 可扩展自定义平台发布页映射：{ "平台名或账号关键词": "https://..." }
  tables: {
    accounts: '',
    works: '',
    publishes: '',
  },
  fieldMap: {
    accounts: {
      name: '账号名称',
      nickname: '账号昵称',
      platform: '平台',
      brand: '所属品牌',
      status: '账号状态',
      goldenWindows: '黄金发布时段',
      defaultCollection: '默认合集兜底',
      publishUrl: '发布页链接',
    },
    works: {
      title: '选题方向',
      slug: '本地作品目录',
      status: '状态',
      brand: '所属品牌',
      approvedAt: '审片通过时间',
      fallbackTitle: '通用标题',
      fallbackBody: '通用文案',
      packSnapshot: '发布包快照',
    },
    publishes: {
      recordLabel: '文本',
      serialNo: '发布编号',
      workLink: '内容运营表',
      accountLink: '分发账号',
      accountText: '分发账号',
      platformText: '平台',
      workTitleText: '作品名称',
      status: '状态',
      publishedAt: '真实发布日期',
      title: '标题',
      body: '正文',
      tags: '话题标签',
      postUrl: '发布内容链接',
      notes: '备注',
    },
  },
  statusValues: {
    accountActive: 'Z310运营中',
    workReady: 'B12等待发布至平台',
    workCompleted: 'B21已完成',
    pubPending: 'C00未发布',
    pubScheduled: 'C21已发布',
    pubPublished: 'C21已发布',
  },
};

let memQueryCache = {
  key: '',
  ts: 0,
  data: null,
};
let memWorksCache = {
  key: '',
  ts: 0,
  rows: null,
};
let memAccountsCache = {
  key: '',
  ts: 0,
  rows: null,
};
let inflightSnapshotPromise = null;
let inflightSnapshotKey = '';
let inflightWorksPromise = null;
let inflightWorksKey = '';

// 全局飞书请求平滑限速队列（严格控制在 <4.8 QPS，彻底规避个人授权码 base-api 5 QPS 滑动窗口触发 HTTP 429）
let lastFeishuReqAt = 0;
let feishuPaceChain = Promise.resolve();
const MIN_FEISHU_REQ_GAP_MS = 210;

function acquireFeishuPaceSlot() {
  const run = async () => {
    const now = Date.now();
    const waitMs = Math.max(0, lastFeishuReqAt + MIN_FEISHU_REQ_GAP_MS - now);
    if (waitMs > 0) {
      await new Promise((r) => setTimeout(r, waitMs));
    }
    lastFeishuReqAt = Date.now();
  };
  const next = feishuPaceChain.then(run, run);
  feishuPaceChain = next;
  return next;
}

// 记录在 Bitable v1 接口上触发过 1254062 (引用选项单选列限制) 的 tableId，后续同步自动跳过单选状态列（交由飞书自动化流转），实现 1 次请求零报错直通
const dynamicSingleSelectTables = new Set();

// 并发写入去重互斥锁 & 审片幂等防重缓存（彻底拦截连点/并发触发重复写表）
const inflightWritePromises = new Map();
const recentApprovedWorksMap = new Map();
const RECENT_APPROVE_TTL_MS = 90_000;

function coalesceInflightWrite(lockKey, asyncFn) {
  if (inflightWritePromises.has(lockKey)) {
    return inflightWritePromises.get(lockKey);
  }
  const p = Promise.resolve()
    .then(asyncFn)
    .finally(() => {
      inflightWritePromises.delete(lockKey);
    });
  inflightWritePromises.set(lockKey, p);
  return p;
}

function invalidateFeishuMemCache({ keepAccounts = true } = {}) {
  memQueryCache = { key: '', ts: 0, data: null };
  memWorksCache = { key: '', ts: 0, rows: null };
  if (!keepAccounts) {
    memAccountsCache = { key: '', ts: 0, rows: null };
    recentApprovedWorksMap.clear();
  }
}

function deepMergeConfig(saved = {}) {
  const customPlatformsRaw = saved?.customPlatforms;
  const customPlatforms =
    customPlatformsRaw && typeof customPlatformsRaw === 'object' && !Array.isArray(customPlatformsRaw)
      ? { ...customPlatformsRaw }
      : {};
  const out = {
    ...DEFAULT_FEISHU_CONFIG,
    ...(saved || {}),
    batchConfirmAlways: Boolean(saved?.batchConfirmAlways),
    batchMaxAutoTabs: Math.max(1, Math.min(20, Number(saved?.batchMaxAutoTabs || DEFAULT_FEISHU_CONFIG.batchMaxAutoTabs))),
    customPlatforms,
    tables: { ...DEFAULT_FEISHU_CONFIG.tables, ...(saved?.tables || {}) },
    fieldMap: {
      accounts: { ...DEFAULT_FEISHU_CONFIG.fieldMap.accounts, ...(saved?.fieldMap?.accounts || {}) },
      works: { ...DEFAULT_FEISHU_CONFIG.fieldMap.works, ...(saved?.fieldMap?.works || {}) },
      publishes: { ...DEFAULT_FEISHU_CONFIG.fieldMap.publishes, ...(saved?.fieldMap?.publishes || {}) },
    },
    statusValues: { ...DEFAULT_FEISHU_CONFIG.statusValues, ...(saved?.statusValues || {}) },
  };
  if (out.baseUrl && !out.baseToken) {
    out.baseToken = extractBaseTokenFromUrl(out.baseUrl);
  }
  out.enabled = Boolean(
    out.baseToken &&
      ((out.authType === 'personal_token' && out.personalBaseToken) || (out.appId && out.appSecret))
  );
  return out;
}

function extractBaseTokenFromUrl(input = '') {
  const s = String(input || '').trim();
  if (!s) return '';
  const m = s.match(/\/base\/([A-Za-z0-9_-]{12,})/);
  if (m) return m[1];
  if (/^[A-Za-z0-9_-]{15,}$/.test(s) && !s.includes('/')) return s;
  return '';
}

function detectApiDomainFromUrl(input = '', current = 'https://open.feishu.cn') {
  const s = String(input || '').toLowerCase();
  if (s.includes('larksuite.com') || s.includes('larkoffice.com')) {
    return 'https://open.larksuite.com';
  }
  if (s.includes('feishu.cn')) {
    return 'https://open.feishu.cn';
  }
  return current || 'https://open.feishu.cn';
}

function utf8ToBase64Url(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function base64UrlToUtf8(b64u) {
  let b64 = String(b64u || '').replace(/-/g, '+').replace(/_/g, '/');
  while (b64.length % 4) b64 += '=';
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

function exportFeishuConfigCode(cfg, { includeSecret = true } = {}) {
  const clean = deepMergeConfig(cfg);
  const payload = {
    v: 2,
    authType: clean.authType,
    apiDomain: clean.apiDomain,
    appId: clean.appId,
    appSecret: includeSecret ? clean.appSecret : '',
    personalBaseToken: includeSecret ? clean.personalBaseToken : '',
    baseUrl: clean.baseUrl,
    baseToken: clean.baseToken,
    schemaMode: clean.schemaMode,
    statusSyncMode: clean.statusSyncMode,
    minGapHours: clean.minGapHours,
    batchConfirmAlways: clean.batchConfirmAlways,
    batchMaxAutoTabs: clean.batchMaxAutoTabs,
    customPlatforms: clean.customPlatforms,
    tables: clean.tables,
    fieldMap: clean.fieldMap,
    statusValues: clean.statusValues,
  };
  return `PPF2:${utf8ToBase64Url(JSON.stringify(payload))}`;
}

function importFeishuConfigCode(codeStr) {
  const raw = String(codeStr || '').trim();
  const body = raw.startsWith('PPF2:') ? raw.slice(5) : raw;
  let obj;
  if (body.startsWith('{')) {
    obj = JSON.parse(body);
  } else {
    obj = JSON.parse(base64UrlToUtf8(body));
  }
  if (!obj || typeof obj !== 'object') {
    throw new Error('无效的配置码格式');
  }
  return deepMergeConfig(obj);
}

async function loadFeishuConfig() {
  const res = await chrome.storage.local.get(FEISHU_CONFIG_STORAGE_KEY);
  const raw = res?.[FEISHU_CONFIG_STORAGE_KEY];
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return deepMergeConfig(parsed || {});
}

async function saveFeishuConfig(cfg) {
  const merged = deepMergeConfig(cfg);
  invalidateFeishuMemCache({ keepAccounts: false });
  await chrome.storage.local.set({ [FEISHU_CONFIG_STORAGE_KEY]: merged });
  return merged;
}

async function getAccessToken(cfg) {
  if (cfg.authType === 'personal_token') {
    if (!cfg.personalBaseToken) throw new Error('尚未填写多维表格个人授权码');
    return {
      token: cfg.personalBaseToken.trim(),
      baseOrigin: cfg.apiDomain.includes('larksuite')
        ? 'https://base-api.larksuite.com'
        : 'https://base-api.feishu.cn',
    };
  }

  if (!cfg.appId || !cfg.appSecret) {
    throw new Error('尚未配置飞书 App ID 或 App Secret');
  }

  const cacheKey = `${cfg.apiDomain}|${cfg.appId}`;
  const stored = await chrome.storage.local.get(FEISHU_TAT_CACHE_KEY);
  const tatMap = stored?.[FEISHU_TAT_CACHE_KEY] || {};
  const hit = tatMap[cacheKey];
  const nowSec = Math.floor(Date.now() / 1000);
  if (hit && hit.token && hit.expireAt > nowSec + 120) {
    return { token: hit.token, baseOrigin: cfg.apiDomain };
  }

  const resp = await fetch(`${cfg.apiDomain}/open-apis/auth/v3/tenant_access_token/internal`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify({ app_id: cfg.appId.trim(), app_secret: cfg.appSecret.trim() }),
  });
  const json = await resp.json();
  if (json.code !== 0 || !json.tenant_access_token) {
    throw new Error(`飞书应用鉴权失败 (${json.code}): ${json.msg || '请检查 App ID 与 App Secret'}`);
  }

  tatMap[cacheKey] = {
    token: json.tenant_access_token,
    expireAt: nowSec + Number(json.expire || 7200),
  };
  await chrome.storage.local.set({ [FEISHU_TAT_CACHE_KEY]: tatMap });
  return { token: json.tenant_access_token, baseOrigin: cfg.apiDomain };
}

async function feishuApiRequest(cfg, method, path, { params = null, body = null } = {}) {
  if (!cfg.baseToken) {
    throw new Error('尚未配置飞书多维表格 Base Token');
  }
  const { token, baseOrigin } = await getAccessToken(cfg);
  let url = `${baseOrigin}${path}`;
  if (params && Object.keys(params).length > 0) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    }
    const qStr = qs.toString();
    if (qStr) url += (url.includes('?') ? '&' : '?') + qStr;
  }

  const init = {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json; charset=utf-8',
    },
    cache: 'no-store',
  };
  if (body !== null && method !== 'GET') {
    init.body = JSON.stringify(body);
  }

  const maxAttempts = 4;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    await acquireFeishuPaceSlot();
    const res = await fetch(url, init);
    const json = await res.json().catch(() => ({}));
    const code = json.code ?? json.error?.code ?? res.status;
    const isRateLimited =
      res.status === 429 ||
      code === 429 ||
      code === 99991400 ||
      code === 1254290 ||
      code === 1254607 ||
      /too many requests|rate limit|frequency limit/i.test(String(json.msg || json.message || ''));

    if (isRateLimited && attempt < maxAttempts - 1) {
      const retryAfterSec = Number(res.headers?.get?.('Retry-After') || 0);
      const baseDelay = retryAfterSec > 0 ? retryAfterSec * 1000 : 850 * Math.pow(1.85, attempt);
      const jitter = Math.floor(Math.random() * 220);
      await new Promise((r) => setTimeout(r, Math.min(5000, Math.round(baseDelay + jitter))));
      continue;
    }

    if (!res.ok || (typeof json.code === 'number' && json.code !== 0)) {
      let hint = json.msg || json.message || json.error?.message || `HTTP ${res.status}`;
      if (code === 91403 || code === 1254302) {
        hint += '（请确认已在多维表格右上角「... -> 添加文档应用」将机器人加入并设为可编辑，且应用已开通 bitable:app 权限）';
      }
      const err = new Error(`飞书接口错误 (${code}): ${hint}`);
      err.feishuCode = code;
      err.httpStatus = res.status;
      throw err;
    }
    return json.data || {};
  }
  return {};
}

async function listAllRecords(cfg, tableId, maxRecords = 500) {
  if (!tableId) return [];
  const items = [];
  let pageToken = '';
  while (items.length < maxRecords) {
    const pageSize = Math.min(500, maxRecords - items.length);
    const data = await feishuApiRequest(
      cfg,
      'GET',
      `/open-apis/bitable/v1/apps/${cfg.baseToken}/tables/${tableId}/records`,
      { params: { page_size: pageSize, page_token: pageToken } }
    );
    for (const it of data.items || []) {
      items.push({ record_id: it.record_id, fields: it.fields || {} });
    }
    if (!data.has_more || !data.page_token) break;
    pageToken = data.page_token;
  }
  return items;
}

async function getTableFieldsMeta(cfg, tableId, { forceRefresh = false } = {}) {
  if (!tableId) return [];
  const cacheKey = `${cfg.baseToken}|${tableId}`;
  if (!forceRefresh) {
    const stored = await chrome.storage.local.get(FEISHU_SCHEMA_CACHE_KEY);
    const map = stored?.[FEISHU_SCHEMA_CACHE_KEY] || {};
    if (map[cacheKey] && Date.now() - map[cacheKey].ts < 600_000) {
      return map[cacheKey].fields;
    }
  }
  const data = await feishuApiRequest(
    cfg,
    'GET',
    `/open-apis/bitable/v1/apps/${cfg.baseToken}/tables/${tableId}/fields`,
    { params: { page_size: 100 } }
  );
  const fields = data.items || [];
  const stored = await chrome.storage.local.get(FEISHU_SCHEMA_CACHE_KEY);
  const map = stored?.[FEISHU_SCHEMA_CACHE_KEY] || {};
  map[cacheKey] = { ts: Date.now(), fields };
  await chrome.storage.local.set({ [FEISHU_SCHEMA_CACHE_KEY]: map });
  return fields;
}

// 自动探测多维表格内的表结构与列名映射（支持 Z3/B/C 多表体系与单张排期表体系）
async function discoverAndSaveSchema(rawInputCfg) {
  const cfg = deepMergeConfig(rawInputCfg);
  if (cfg.baseUrl) {
    const extracted = extractBaseTokenFromUrl(cfg.baseUrl);
    if (extracted) cfg.baseToken = extracted;
    cfg.apiDomain = detectApiDomainFromUrl(cfg.baseUrl, cfg.apiDomain);
  }
  if (!cfg.baseToken) {
    throw new Error('请填写有效的飞书多维表格链接或 Base Token');
  }

  const data = await feishuApiRequest(cfg, 'GET', `/open-apis/bitable/v1/apps/${cfg.baseToken}/tables`, {
    params: { page_size: 100 },
  });
  const tables = (data.items || []).map((t) => ({ table_id: t.table_id, name: t.name }));
  if (!tables.length) {
    throw new Error('该多维表格内没有任何数据表');
  }

  // 智能匹配表：若用户尚未手选或旧表 ID 不在此 Base 中，自动按表名特征匹配
  const validIds = new Set(tables.map((t) => t.table_id));
  const findTable = (regexList) => {
    for (const re of regexList) {
      const hit = tables.find((t) => re.test(t.name));
      if (hit) return hit.table_id;
    }
    return '';
  };

  if (!validIds.has(cfg.tables.accounts)) {
    cfg.tables.accounts = findTable([/^Z3/i, /账号资产|账号管理|分发账号表|账号表/]);
  }
  if (!validIds.has(cfg.tables.works)) {
    cfg.tables.works = findTable([/^B\s|^B[内容_·]/i, /内容运营|作品管理|作品库|选题库|内容表/]);
  }
  if (!validIds.has(cfg.tables.publishes)) {
    cfg.tables.publishes =
      findTable([/^C\s|^C[发布_·]/i, /发布记录|发布排期|分发记录|排期表|发布表/]) || tables[0].table_id;
  }

  cfg.schemaMode = cfg.tables.works && cfg.tables.works !== cfg.tables.publishes ? 'multi_table' : 'single_table';

  // 自动校准列名别名（兼容不同团队的表头命名习惯）
  const matchCol = (fieldsMeta, currentName, candidates) => {
    const names = fieldsMeta.map((f) => f.field_name);
    if (currentName && names.includes(currentName)) return currentName;
    for (const cand of candidates) {
      if (typeof cand === 'string' && names.includes(cand)) return cand;
      if (cand instanceof RegExp) {
        const found = names.find((n) => cand.test(n));
        if (found) return found;
      }
    }
    return currentName;
  };

  const schemaSummary = { tables, detectedFields: {} };

  if (cfg.tables.accounts) {
    const fAcc = await getTableFieldsMeta(cfg, cfg.tables.accounts, { forceRefresh: true });
    schemaSummary.detectedFields.accounts = fAcc.map((f) => f.field_name);
    cfg.fieldMap.accounts.name = matchCol(fAcc, cfg.fieldMap.accounts.name, ['账号名称', '账号名', '名称', /账号/]);
    cfg.fieldMap.accounts.nickname = matchCol(fAcc, cfg.fieldMap.accounts.nickname, ['账号昵称', '昵称']);
    cfg.fieldMap.accounts.platform = matchCol(fAcc, cfg.fieldMap.accounts.platform, ['平台', '分发平台', '渠道']);
    cfg.fieldMap.accounts.brand = matchCol(fAcc, cfg.fieldMap.accounts.brand, ['所属品牌', '品牌', '项目']);
    cfg.fieldMap.accounts.status = matchCol(fAcc, cfg.fieldMap.accounts.status, ['账号状态', '状态']);
    cfg.fieldMap.accounts.goldenWindows = matchCol(fAcc, cfg.fieldMap.accounts.goldenWindows, ['黄金发布时段', /黄金.*时段/]);
    cfg.fieldMap.accounts.defaultCollection = matchCol(fAcc, cfg.fieldMap.accounts.defaultCollection, ['默认合集兜底', /合集/]);
    cfg.fieldMap.accounts.publishUrl = matchCol(fAcc, cfg.fieldMap.accounts.publishUrl, [
      '发布页链接',
      '创作者后台链接',
      '发布后台链接',
      '发布地址',
      /发布页|发布后台|创作者后台/,
    ]);
  }

  if (cfg.tables.works) {
    const fWork = await getTableFieldsMeta(cfg, cfg.tables.works, { forceRefresh: true });
    schemaSummary.detectedFields.works = fWork.map((f) => f.field_name);
    cfg.fieldMap.works.title = matchCol(fWork, cfg.fieldMap.works.title, ['选题方向', '作品名称', '选题名称', '内容标题', '名称']);
    cfg.fieldMap.works.slug = matchCol(fWork, cfg.fieldMap.works.slug, ['本地作品目录', '作品目录', '本地目录', '目录名', /目录/]);
    cfg.fieldMap.works.status = matchCol(fWork, cfg.fieldMap.works.status, ['状态', '制作状态', '进度']);
    cfg.fieldMap.works.brand = matchCol(fWork, cfg.fieldMap.works.brand, ['所属品牌', '品牌', '账号归属']);
    cfg.fieldMap.works.approvedAt = matchCol(fWork, cfg.fieldMap.works.approvedAt, [
      '审片通过时间',
      '审核通过时间',
      '审片日期',
      /审片.*时间|审核.*时间/,
    ]);
    cfg.fieldMap.works.fallbackTitle = matchCol(fWork, cfg.fieldMap.works.fallbackTitle, ['通用标题', '参考标题', '主标题']);
    cfg.fieldMap.works.fallbackBody = matchCol(fWork, cfg.fieldMap.works.fallbackBody, ['通用文案', '正文草稿', '文案']);
    cfg.fieldMap.works.packSnapshot = matchCol(fWork, cfg.fieldMap.works.packSnapshot, [
      '发布包快照',
      '发布包JSON',
      'publish_pack',
      /发布包.*快照|发布包.*json/i,
    ]);
    schemaSummary.hasPackSnapshotColumn = fWork.some((f) => f.field_name === cfg.fieldMap.works.packSnapshot);
  }

  if (cfg.tables.publishes) {
    const fPub = await getTableFieldsMeta(cfg, cfg.tables.publishes, { forceRefresh: true });
    schemaSummary.detectedFields.publishes = fPub.map((f) => f.field_name);
    const primaryPubField = fPub.find((f) => f.is_primary)?.field_name;
    cfg.fieldMap.publishes.recordLabel = matchCol(
      fPub,
      cfg.fieldMap.publishes.recordLabel,
      [...(primaryPubField ? [primaryPubField] : []), '文本', '发布记录', '记录名称', '名称']
    );
    cfg.fieldMap.publishes.serialNo = matchCol(fPub, cfg.fieldMap.publishes.serialNo, ['发布编号', '编号', '记录编号']);
    cfg.fieldMap.publishes.workLink = matchCol(fPub, cfg.fieldMap.publishes.workLink, ['内容运营表', '关联内容', '关联作品', /内容|作品/]);
    cfg.fieldMap.publishes.accountLink = matchCol(fPub, cfg.fieldMap.publishes.accountLink, ['分发账号', '关联账号', '发布账号', '账号']);
    cfg.fieldMap.publishes.platformText = matchCol(fPub, cfg.fieldMap.publishes.platformText, ['平台', '发布平台', '渠道']);
    cfg.fieldMap.publishes.status = matchCol(fPub, cfg.fieldMap.publishes.status, ['状态', '发布状态']);
    cfg.fieldMap.publishes.publishedAt = matchCol(fPub, cfg.fieldMap.publishes.publishedAt, ['真实发布日期', '发布日期', '实际发布时间', '发布时间']);
    cfg.fieldMap.publishes.title = matchCol(fPub, cfg.fieldMap.publishes.title, ['标题', '实发标题', '发布标题']);
    cfg.fieldMap.publishes.body = matchCol(fPub, cfg.fieldMap.publishes.body, ['正文', '描述', '实发正文', '文案']);
    cfg.fieldMap.publishes.tags = matchCol(fPub, cfg.fieldMap.publishes.tags, ['话题标签', '标签', '话题']);
    cfg.fieldMap.publishes.postUrl = matchCol(fPub, cfg.fieldMap.publishes.postUrl, ['发布内容链接', '作品链接', '线上链接', '链接']);
    cfg.fieldMap.publishes.notes = matchCol(fPub, cfg.fieldMap.publishes.notes, ['备注', '说明']);
  }

  const saved = await saveFeishuConfig(cfg);
  return { config: saved, schemaSummary };
}

async function ensurePackSnapshotColumn() {
  const cfg = await loadFeishuConfig();
  if (!cfg.tables.works) {
    throw new Error('当前未映射「内容表(B表)」，请先探测并选择内容表');
  }
  const colName = (cfg.fieldMap.works.packSnapshot || '发布包快照').trim();
  const fields = await getTableFieldsMeta(cfg, cfg.tables.works, { forceRefresh: true });
  const exists = fields.find((f) => f.field_name === colName);
  if (exists) {
    return { created: false, fieldName: colName };
  }
  await feishuApiRequest(
    cfg,
    'POST',
    `/open-apis/bitable/v1/apps/${cfg.baseToken}/tables/${cfg.tables.works}/fields`,
    { body: { field_name: colName, type: 1 } }
  );
  await getTableFieldsMeta(cfg, cfg.tables.works, { forceRefresh: true });
  return { created: true, fieldName: colName };
}

// ==================== 字段读取与类型安全写入转换工具 ====================
function cellText(val) {
  if (val === null || val === undefined) return '';
  if (typeof val === 'string' || typeof val === 'number' || typeof val === 'boolean') {
    return String(val).trim();
  }
  if (Array.isArray(val)) {
    if (!val.length) return '';
    // Feishu rich text segment array: [{ type: 'text', text: '...' }, ...]
    if (val.every((item) => item && typeof item === 'object' && 'text' in item && !('record_ids' in item))) {
      return val.map((item) => item.text || '').join('').trim();
    }
    const first = val[0];
    if (first && typeof first === 'object') {
      return String(first.text || first.name || first.link || first.id || '').trim();
    }
    return val.map((x) => String(x)).join(', ').trim();
  }
  if (typeof val === 'object') {
    if (Array.isArray(val.text_arr)) return val.text_arr.join(', ').trim();
    return String(val.text || val.name || val.link || '').trim();
  }
  return '';
}

function cellLinkIds(val) {
  if (!val) return [];
  if (typeof val === 'object' && !Array.isArray(val)) {
    if (Array.isArray(val.link_record_ids)) return val.link_record_ids.map(String);
    if (Array.isArray(val.record_ids)) return val.record_ids.map(String);
  }
  if (Array.isArray(val)) {
    const out = [];
    for (const item of val) {
      if (typeof item === 'string') out.push(item);
      else if (item && typeof item === 'object') {
        if (item.id) out.push(String(item.id));
        if (Array.isArray(item.record_ids)) out.push(...item.record_ids.map(String));
        if (Array.isArray(item.link_record_ids)) out.push(...item.link_record_ids.map(String));
      }
    }
    return out;
  }
  return [];
}

function parseDateTimeMs(val) {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number') {
    return val > 1e11 ? Math.round(val) : Math.round(val * 1000);
  }
  const s = String(val).trim();
  if (/^\d{10,13}$/.test(s)) {
    const n = Number(s);
    return n > 1e11 ? n : n * 1000;
  }
  const m = s.match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) {
    const d = new Date(
      Number(m[1]),
      Number(m[2]) - 1,
      Number(m[3]),
      Number(m[4] || 0),
      Number(m[5] || 0),
      Number(m[6] || 0)
    );
    return d.getTime();
  }
  const parsed = Date.parse(s);
  return Number.isNaN(parsed) ? null : parsed;
}

function formatMsLocalHM(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function normalizeTitleKey(str = '') {
  return String(str || '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}_]+/gu, '');
}

function extractCleanWorkSlug(raw = '') {
  const s = String(raw || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (!s) return '';
  const slugMatch = s.match(/(\d{8}_[^/#?\s]+)/);
  if (slugMatch) return slugMatch[1];
  const parts = s.split('/').filter(Boolean);
  if (!parts.length) return '';
  let last = parts[parts.length - 1];
  const subDirRe = /^(?:成片|04_成片|04_发布与成片|09_发布与交付|publish_pack|封面|covers|slides|images|文案)$/i;
  if (subDirRe.test(last)) {
    if (parts.length >= 2) {
      last = parts[parts.length - 2];
    } else {
      return '';
    }
  }
  // 排除把磁盘盘符、子目录名或纯系统目录误当成 slug
  if (/^(?:Users|Desktop|AIHub|Code|Downloads|Volumes)$/i.test(last) || subDirRe.test(last)) return '';
  return last;
}

const BUILTIN_PLATFORM_REGISTRY = [
  {
    key: 'douyin',
    shortKey: 'dy',
    cn: '抖音',
    icon: '🎵',
    publishUrl: 'https://creator.douyin.com/creator-micro/content/upload',
    keywords: ['抖音', 'douyin', 'dy'],
  },
  {
    key: 'weixin',
    shortKey: 'wx',
    cn: '视频号',
    icon: '💚',
    publishUrl: 'https://channels.weixin.qq.com/platform/post/create',
    keywords: ['微信视频号', '视频号', '微信视频', 'sph', 'channels', 'weixin_channels', 'wx'],
  },
  {
    key: 'xiaohongshu',
    shortKey: 'xhs',
    cn: '小红书',
    icon: '📕',
    publishUrl: 'https://creator.xiaohongshu.com/publish/publish?source=official&from=menu&target=video',
    imagePublishUrl: 'https://creator.xiaohongshu.com/publish/publish?source=official&from=menu&target=image',
    keywords: ['小红书', '红书', 'xiaohongshu', 'xhs'],
  },
  {
    key: 'bilibili',
    shortKey: 'bili',
    cn: 'B站',
    icon: '📺',
    publishUrl: 'https://member.bilibili.com/platform/upload/video/frame',
    keywords: ['bilibili', '哔哩哔哩', '哔哩', 'b站', 'bili'],
  },
  {
    key: 'kuaishou',
    shortKey: 'ks',
    cn: '快手',
    icon: '⚡',
    publishUrl: 'https://cp.kuaishou.com/article/publish/video',
    keywords: ['快手', 'kuaishou', 'ks'],
  },
  {
    key: 'weixin_mp',
    shortKey: 'mp',
    cn: '公众号',
    icon: '📰',
    publishUrl: 'https://mp.weixin.qq.com/',
    keywords: ['微信公众号', '公众号', '小绿书', '服务号', '订阅号', 'weixin_mp', 'mp'],
  },
  {
    key: 'zhihu',
    shortKey: 'zhihu',
    cn: '知乎',
    icon: '📘',
    publishUrl: 'https://zhuanlan.zhihu.com/write',
    keywords: ['知乎专栏', '知乎', 'zhihu'],
  },
  {
    key: 'weibo',
    shortKey: 'weibo',
    cn: '微博',
    icon: '🔴',
    publishUrl: 'https://weibo.com/',
    keywords: ['微博', 'weibo'],
  },
  {
    key: 'youtube',
    shortKey: 'yt',
    cn: 'YouTube',
    icon: '▶️',
    publishUrl: 'https://studio.youtube.com/',
    keywords: ['youtube', '油管', 'yt'],
  },
  {
    key: 'toutiao',
    shortKey: 'tt',
    cn: '今日头条',
    icon: '🗞️',
    publishUrl: 'https://mp.toutiao.com/profile_v4/xigua/upload-video',
    keywords: ['今日头条', '头条号', '西瓜视频', 'toutiao', 'tt'],
  },
  {
    key: 'baijiahao',
    shortKey: 'bjh',
    cn: '百家号',
    icon: '🐾',
    publishUrl: 'https://baijiahao.baidu.com/builder/rc/edit?type=videoV2',
    keywords: ['百家号', 'baijiahao', 'bjh'],
  },
  {
    key: 'dewu',
    shortKey: 'dewu',
    cn: '得物',
    icon: '👟',
    publishUrl: 'https://creator.dewu.com/',
    keywords: ['得物', 'dewu'],
  },
];

function isValidHttpUrl(urlStr = '') {
  const s = String(urlStr || '').trim();
  return /^https?:\/\/[^\s]+$/i.test(s);
}

function normalizePlatformCn(plat = '') {
  const raw = String(plat || '').trim();
  const p = raw.toLowerCase();
  if (!p) return '';
  if (p.includes('xiaohongshu') || p === 'xhs' || p.includes('小红书') || p.includes('红书')) return '小红书';
  if (p.includes('douyin') || p === 'dy' || p.includes('抖音')) return '抖音';
  if (p.includes('weixin_mp') || p === 'mp' || p.includes('公众号') || p.includes('小绿书')) return '公众号';
  if (p.includes('weixin') || p === 'wx' || p === 'sph' || p.includes('视频号') || p.includes('微信视频')) return '视频号';
  if (p.includes('bilibili') || p === 'bili' || p.includes('b站') || p.includes('哔哩')) return 'B站';
  if (p.includes('kuaishou') || p === 'ks' || p.includes('快手')) return '快手';
  if (p.includes('zhihu') || p.includes('知乎')) return '知乎';
  if (p.includes('weibo') || p.includes('微博')) return '微博';
  if (p.includes('youtube') || p === 'yt' || p.includes('油管')) return 'YouTube';
  if (p.includes('toutiao') || p === 'tt' || p.includes('头条') || p.includes('西瓜')) return '今日头条';
  if (p.includes('baijiahao') || p === 'bjh' || p.includes('百家号')) return '百家号';
  if (p.includes('dewu') || p.includes('得物')) return '得物';
  return raw;
}

function findBuiltinPlatformDef(probeRaw = '') {
  const raw = String(probeRaw || '').trim();
  if (!raw) return null;
  const low = raw.toLowerCase();
  // 精准匹配 key / shortKey / cn
  for (const def of BUILTIN_PLATFORM_REGISTRY) {
    if (low === def.key || low === def.shortKey || low === def.cn.toLowerCase()) {
      return def;
    }
  }
  // 严格区分「微信私域 / 纯微信」与「视频号 / 公众号」
  const prefix = raw.split(/[·・\-_:\s]/)[0].trim().toLowerCase();
  if (prefix === '微信' || low === '微信' || low.includes('微信私域')) {
    return {
      key: 'wechat_private',
      shortKey: 'wechat_private',
      cn: '微信私域',
      icon: '💬',
      publishUrl: '',
      noWebPublish: true,
      keywords: ['微信私域'],
    };
  }
  // 长词优先匹配（避免短词如 tt / dy / wx 误伤其他英文词）
  for (const def of BUILTIN_PLATFORM_REGISTRY) {
    for (const kw of def.keywords) {
      const kwLow = kw.toLowerCase();
      if (kwLow.length <= 2) {
        if (prefix === kwLow || low === kwLow) return def;
      } else if (low.includes(kwLow)) {
        return def;
      }
    }
  }
  return null;
}

function matchCustomPlatformMapping(customPlatforms = {}, probes = []) {
  if (!customPlatforms || typeof customPlatforms !== 'object') return null;
  const entries = Object.entries(customPlatforms)
    .map(([k, v]) => {
      const key = String(k || '').trim();
      const url = typeof v === 'string' ? v.trim() : String(v?.url || '').trim();
      const label = typeof v === 'object' && v?.name ? String(v.name).trim() : key;
      return { key, keyLow: key.toLowerCase(), url, label };
    })
    .filter((e) => e.key && isValidHttpUrl(e.url));
  if (!entries.length) return null;

  const cleanProbes = probes.map((p) => String(p || '').trim()).filter(Boolean);
  // 第一轮：精确匹配（支持按具体账号名如「小红书·万物有数」或平台名如「小红书」「TikTok」覆盖）
  for (const p of cleanProbes) {
    const pLow = p.toLowerCase();
    const hit = entries.find((e) => e.keyLow === pLow);
    if (hit) return hit;
  }
  // 第二轮：关键词包含匹配（仅对长度 >= 2 的自定义键）
  for (const p of cleanProbes) {
    const pLow = p.toLowerCase();
    const hit = entries.find((e) => e.keyLow.length >= 2 && (pLow.includes(e.keyLow) || e.keyLow.includes(pLow)));
    if (hit) return hit;
  }
  return null;
}

function resolvePlatformTarget({
  platformRaw = '',
  accountName = '',
  z3PublishUrl = '',
  customPlatforms = {},
  contentType = 'video',
} = {}) {
  const platText = String(platformRaw || '').trim();
  const acctText = String(accountName || '').trim();
  const acctPrefix = acctText.includes('·') ? acctText.split('·')[0].trim() : '';

  const builtin = findBuiltinPlatformDef(platText) || findBuiltinPlatformDef(acctPrefix) || findBuiltinPlatformDef(acctText);
  const customHit = matchCustomPlatformMapping(customPlatforms, [
    acctText,
    platText,
    acctPrefix,
    builtin?.cn || '',
    builtin?.key || '',
    builtin?.shortKey || '',
  ]);

  const z3UrlClean = String(z3PublishUrl || '').trim();
  const inferredCn = builtin?.cn || platText || acctPrefix || '未知平台';
  const inferredKey = builtin?.key || (platText || acctPrefix || 'unknown').toLowerCase().replace(/\s+/g, '_');
  const inferredIcon = builtin?.icon || '🌐';

  // 优先级 1：Z3 账号表直接配置的「发布页链接」
  if (isValidHttpUrl(z3UrlClean)) {
    return {
      resolved: true,
      noWebPublish: false,
      source: 'z3_field',
      platformKey: inferredKey,
      shortKey: builtin?.shortKey || inferredKey,
      platformCn: inferredCn,
      icon: inferredIcon,
      publishUrl: z3UrlClean,
    };
  }

  // 优先级 2：用户在插件设置页或中转页保存的 customPlatforms 映射
  if (customHit) {
    return {
      resolved: true,
      noWebPublish: false,
      source: 'custom_config',
      platformKey: builtin?.key || `custom_${customHit.keyLow.replace(/[^\w\u4e00-\u9fa5]+/g, '_')}`,
      shortKey: builtin?.shortKey || customHit.keyLow,
      platformCn: builtin?.cn || customHit.label,
      icon: builtin?.icon || '🧩',
      publishUrl: customHit.url,
    };
  }

  // 优先级 3：内置全平台注册表
  if (builtin) {
    if (builtin.noWebPublish || !builtin.publishUrl) {
      return {
        resolved: false,
        noWebPublish: true,
        source: 'builtin_no_web',
        platformKey: builtin.key,
        shortKey: builtin.shortKey,
        platformCn: builtin.cn,
        icon: builtin.icon,
        publishUrl: '',
        reason: `${builtin.cn}无 PC 网页发布后台`,
      };
    }
    const url =
      contentType === 'image_post' && builtin.imagePublishUrl ? builtin.imagePublishUrl : builtin.publishUrl;
    return {
      resolved: true,
      noWebPublish: false,
      source: 'builtin',
      platformKey: builtin.key,
      shortKey: builtin.shortKey,
      platformCn: builtin.cn,
      icon: builtin.icon,
      publishUrl: url,
    };
  }

  // 未识别的新平台：交由中转页让用户选择模板或填入 URL 并一键记住
  return {
    resolved: false,
    noWebPublish: false,
    source: 'unresolved',
    platformKey: inferredKey,
    shortKey: inferredKey,
    platformCn: inferredCn,
    icon: '❓',
    publishUrl: '',
    reason: `未识别平台「${platText || acctText || '空'}」，请在中转页选择平台或填写发布页链接`,
  };
}

function platformMatches(rowPlatText, targetPlatCn) {
  const a = normalizePlatformCn(rowPlatText);
  const b = normalizePlatformCn(targetPlatCn);
  return Boolean(a && b && a === b);
}

function resolveSingleSelectOptionName(meta, rawVal) {
  const desired = Array.isArray(rawVal) ? String(rawVal[0] || '').trim() : String(rawVal).trim();
  if (!desired) return '';
  const opts = meta?.property?.options || [];
  if (opts.length > 0) {
    const exact = opts.find((o) => o.name === desired);
    const fuzzy =
      exact ||
      opts.find((o) => o.name.includes(desired) || desired.includes(o.name)) ||
      (/定时/.test(desired) && opts.find((o) => /定时|排期|C10/.test(o.name))) ||
      (/已发布|已完成/.test(desired) && opts.find((o) => /已发布|已完成|C21|B21/.test(o.name))) ||
      (/未发布|待发布/.test(desired) && opts.find((o) => /未发布|待发布|C00|B12/.test(o.name)));
    return fuzzy ? fuzzy.name : desired;
  }
  return desired;
}

function resolveMultiSelectOptionNames(meta, rawVal, strictKnownOptionsOnly = false) {
  const arr = Array.isArray(rawVal)
    ? rawVal
    : String(rawVal)
        .split(/[,，\s#]+/)
        .filter(Boolean);
  const cleaned = arr.map((x) => String(x).replace(/^#+/, '').trim()).filter(Boolean);
  const opts = meta?.property?.options || [];
  if (!opts.length) {
    return strictKnownOptionsOnly ? [] : cleaned;
  }
  const byLower = new Map(opts.map((o) => [String(o.name || '').toLowerCase(), o.name]));
  const result = [];
  for (const item of cleaned) {
    const known = byLower.get(item.toLowerCase());
    if (known) {
      if (!result.includes(known)) result.push(known);
    } else if (!strictKnownOptionsOnly) {
      if (!result.includes(item)) result.push(item);
    }
  }
  return result;
}

// 组装飞书 Bitable v1 接口字段格式（适用于个人授权码 pt-... 模式、仅开通 bitable:app 权限的应用及飞书自动化流转模式）
function buildSafeWriteFields(
  fieldsMeta,
  rawEntries,
  { strictKnownOptionsOnly = false, skipSingleSelect = false, skipMultiSelect = false } = {}
) {
  const byName = new Map();
  for (const f of fieldsMeta || []) {
    // 跳过公式(20)、查找引用(19)、按钮(3001)、创建时间(1001)、自动编号(1005) 等只读字段
    if ([19, 20, 1001, 1002, 1003, 1004, 1005, 3001].includes(f.type)) continue;
    byName.set(f.field_name, f);
  }

  const out = {};
  for (const [colName, rawVal] of Object.entries(rawEntries)) {
    if (!colName || rawVal === undefined) continue;
    const meta = byName.get(colName);
    if (!meta) continue;

    if (rawVal === null) {
      if (meta.type === 3 && skipSingleSelect) continue;
      if (meta.type === 4 && skipMultiSelect) continue;
      out[colName] = null;
      continue;
    }

    switch (meta.type) {
      case 1: // Text
      case 13: // Phone
        out[colName] = String(rawVal);
        break;
      case 2: { // Number
        const n = Number(rawVal);
        if (!Number.isNaN(n)) out[colName] = n;
        break;
      }
      case 3: { // SingleSelect (v1 传纯字符串；若开启飞书自动化流转或命中 1254062 动态引用限制则自动跳过)
        if (skipSingleSelect) break;
        const optName = resolveSingleSelectOptionName(meta, rawVal);
        if (optName) out[colName] = optName;
        break;
      }
      case 4: { // MultiSelect
        if (skipMultiSelect) break;
        const multi = resolveMultiSelectOptionNames(meta, rawVal, strictKnownOptionsOnly);
        if (multi.length > 0) out[colName] = multi;
        break;
      }
      case 5: { // DateTime (v1 传毫秒时间戳)
        const ms = parseDateTimeMs(rawVal);
        if (ms !== null) out[colName] = ms;
        break;
      }
      case 7: // Checkbox
        out[colName] = Boolean(rawVal);
        break;
      case 15: { // Url
        const u = typeof rawVal === 'object' ? rawVal.link || rawVal.url || '' : String(rawVal).trim();
        if (u) out[colName] = { link: u, text: typeof rawVal === 'object' && rawVal.text ? rawVal.text : u };
        break;
      }
      case 18:
      case 21: { // SingleLink / DuplexLink (v1 传 ["recXXX"])
        const ids = Array.isArray(rawVal)
          ? rawVal.map((x) => (typeof x === 'object' ? x.id : String(x))).filter(Boolean)
          : [String(rawVal)].filter(Boolean);
        if (ids.length) out[colName] = ids;
        break;
      }
      default:
        out[colName] = rawVal;
    }
  }
  return out;
}

// 组装飞书 Base v3 接口字段格式（兼容飞书「引用选项 dynamic_options_source」全局状态流转列）
function buildSafeV3WriteFields(
  fieldsMeta,
  rawEntries,
  { strictKnownOptionsOnly = false, skipSingleSelect = false, skipMultiSelect = false } = {}
) {
  const byName = new Map();
  for (const f of fieldsMeta || []) {
    if ([19, 20, 1001, 1002, 1003, 1004, 1005, 3001].includes(f.type)) continue;
    byName.set(f.field_name, f);
  }

  const out = {};
  for (const [colName, rawVal] of Object.entries(rawEntries)) {
    if (!colName || rawVal === undefined) continue;
    const meta = byName.get(colName);
    if (!meta) continue;

    if (rawVal === null) {
      if (meta.type === 3 && skipSingleSelect) continue;
      if (meta.type === 4 && skipMultiSelect) continue;
      out[colName] = null;
      continue;
    }

    switch (meta.type) {
      case 1: // Text
      case 13: // Phone
        out[colName] = String(rawVal);
        break;
      case 2: { // Number
        const n = Number(rawVal);
        if (!Number.isNaN(n)) out[colName] = n;
        break;
      }
      case 3: { // SingleSelect (Base v3 传单元素字符串数组 ["C10等待定时发布"])
        if (skipSingleSelect) break;
        const optName = resolveSingleSelectOptionName(meta, rawVal);
        if (optName) out[colName] = [optName];
        break;
      }
      case 4: { // MultiSelect
        if (skipMultiSelect) break;
        const multi = resolveMultiSelectOptionNames(meta, rawVal, strictKnownOptionsOnly);
        if (multi.length > 0) out[colName] = multi;
        break;
      }
      case 5: { // DateTime (Base v3 传本地标准时间字符串 "YYYY-MM-DD HH:mm")
        const ms = parseDateTimeMs(rawVal);
        if (ms !== null) out[colName] = formatMsLocalHM(ms);
        break;
      }
      case 7: // Checkbox
        out[colName] = Boolean(rawVal);
        break;
      case 15: { // Url (Base v3 传纯链接字符串)
        const u = typeof rawVal === 'object' ? rawVal.link || rawVal.url || '' : String(rawVal).trim();
        if (u) out[colName] = u;
        break;
      }
      case 18:
      case 21: { // SingleLink / DuplexLink (Base v3 传 [{"id": "recXXX"}])
        const ids = Array.isArray(rawVal)
          ? rawVal.map((x) => (typeof x === 'object' ? x.id : String(x))).filter(Boolean)
          : [String(rawVal)].filter(Boolean);
        if (ids.length) out[colName] = ids.map((id) => ({ id }));
        break;
      }
      default:
        out[colName] = rawVal;
    }
  }
  return out;
}

function isSingleSelectConvError(err) {
  return err?.feishuCode === 1254062 || /1254062|SingleSelectFieldConvFail/i.test(err?.message || '');
}

function isMultiSelectConvError(err) {
  return err?.feishuCode === 1254063 || /1254063|MultiSelectFieldConvFail/i.test(err?.message || '');
}

// 三级自愈自适应写入引擎：
// 1. 若用户开启 statusSyncMode === 'time_only'，首轮即跳过单选状态列（1 次请求极速写入时间+文案+关联列，状态交由飞书原生自动化流转）。
// 2. 自建应用优先走 Base v3；若应用仅开通 bitable:app 权限（未开 base:record:*）或使用个人授权码 pt-...，无缝降级至 Bitable v1。
// 3. 在 Bitable v1 遇到飞书「引用选项单选列」平台限制 (1254062: SingleSelectFieldConvFail) 或新标签限制 (1254063: MultiSelectFieldConvFail) 时，
//    自动剥离受限单选列 / 过滤未知新词立即重试并缓存表特征，确保发布时间、文案与作品关联 100% 写入成功永不卡壳！
async function smartBatchUpdateRecord(cfg, tableId, recordId, fieldsMeta, rawEntries) {
  const forceSkipSingle = cfg.statusSyncMode === 'time_only';

  if (cfg.authType !== 'personal_token') {
    const v3Fields = buildSafeV3WriteFields(fieldsMeta, rawEntries, {
      strictKnownOptionsOnly: false,
      skipSingleSelect: forceSkipSingle,
    });
    if (Object.keys(v3Fields).length === 0) {
      return { recordId, skippedSingleSelect: forceSkipSingle };
    }
    try {
      await feishuApiRequest(
        cfg,
        'POST',
        `/open-apis/base/v3/bases/${cfg.baseToken}/tables/${tableId}/records/batch_update`,
        { body: { update_records: { [recordId]: v3Fields } } }
      );
      return { recordId, skippedSingleSelect: forceSkipSingle };
    } catch (err) {
      if (err?.feishuCode === 800010409 || /validation_error/i.test(err?.message || '')) {
        const v3Strict = buildSafeV3WriteFields(fieldsMeta, rawEntries, {
          strictKnownOptionsOnly: true,
          skipSingleSelect: forceSkipSingle,
        });
        if (Object.keys(v3Strict).length > 0) {
          try {
            await feishuApiRequest(
              cfg,
              'POST',
              `/open-apis/base/v3/bases/${cfg.baseToken}/tables/${tableId}/records/batch_update`,
              { body: { update_records: { [recordId]: v3Strict } } }
            );
            return { recordId, skippedSingleSelect: forceSkipSingle };
          } catch {
            // 继续向下回退到 v1 自愈链路
          }
        } else {
          return { recordId, skippedSingleSelect: true };
        }
      }
      // 无论 base/v3 因 404 还是未开通 base:record:update 权限报错，均无缝降级到通用的 bitable/v1 自愈链路
    }
  }

  const v1SkipSingle = forceSkipSingle || dynamicSingleSelectTables.has(tableId);
  const v1Fields = buildSafeWriteFields(fieldsMeta, rawEntries, {
    strictKnownOptionsOnly: false,
    skipSingleSelect: v1SkipSingle,
  });
  if (Object.keys(v1Fields).length === 0) {
    return { recordId, skippedSingleSelect: v1SkipSingle };
  }

  try {
    await feishuApiRequest(
      cfg,
      'POST',
      `/open-apis/bitable/v1/apps/${cfg.baseToken}/tables/${tableId}/records/batch_update`,
      { body: { records: [{ record_id: recordId, fields: v1Fields }] } }
    );
    return { recordId, skippedSingleSelect: v1SkipSingle };
  } catch (err) {
    if (isSingleSelectConvError(err) || isMultiSelectConvError(err)) {
      const nextSkipSingle = v1SkipSingle || isSingleSelectConvError(err);
      if (isSingleSelectConvError(err)) {
        dynamicSingleSelectTables.add(tableId);
      }
      const v1Retry = buildSafeWriteFields(fieldsMeta, rawEntries, {
        strictKnownOptionsOnly: true,
        skipSingleSelect: nextSkipSingle,
      });
      if (Object.keys(v1Retry).length === 0) {
        return { recordId, skippedSingleSelect: true };
      }
      try {
        await feishuApiRequest(
          cfg,
          'POST',
          `/open-apis/bitable/v1/apps/${cfg.baseToken}/tables/${tableId}/records/batch_update`,
          { body: { records: [{ record_id: recordId, fields: v1Retry }] } }
        );
        return { recordId, skippedSingleSelect: nextSkipSingle };
      } catch (err2) {
        if (isSingleSelectConvError(err2) || isMultiSelectConvError(err2)) {
          if (isSingleSelectConvError(err2)) dynamicSingleSelectTables.add(tableId);
          const v1CoreOnly = buildSafeWriteFields(fieldsMeta, rawEntries, {
            skipSingleSelect: true,
            skipMultiSelect: true,
          });
          if (Object.keys(v1CoreOnly).length === 0) {
            return { recordId, skippedSingleSelect: true };
          }
          await feishuApiRequest(
            cfg,
            'POST',
            `/open-apis/bitable/v1/apps/${cfg.baseToken}/tables/${tableId}/records/batch_update`,
            { body: { records: [{ record_id: recordId, fields: v1CoreOnly }] } }
          );
          return { recordId, skippedSingleSelect: true };
        }
        throw err2;
      }
    }
    throw err;
  }
}

async function smartBatchCreateRecord(cfg, tableId, fieldsMeta, rawEntries) {
  const forceSkipSingle = cfg.statusSyncMode === 'time_only';

  if (cfg.authType !== 'personal_token') {
    const v3Fields = buildSafeV3WriteFields(fieldsMeta, rawEntries, {
      strictKnownOptionsOnly: false,
      skipSingleSelect: forceSkipSingle,
    });
    if (Object.keys(v3Fields).length > 0) {
      try {
        const created = await feishuApiRequest(
          cfg,
          'POST',
          `/open-apis/base/v3/bases/${cfg.baseToken}/tables/${tableId}/records/batch_create`,
          { body: { create_records: [v3Fields] } }
        );
        return created.record_id_list?.[0] || created.records?.[0]?.record_id || '';
      } catch (err) {
        if (err?.feishuCode === 800010409 || /validation_error/i.test(err?.message || '')) {
          const v3Strict = buildSafeV3WriteFields(fieldsMeta, rawEntries, {
            strictKnownOptionsOnly: true,
            skipSingleSelect: forceSkipSingle,
          });
          if (Object.keys(v3Strict).length > 0) {
            try {
              const created = await feishuApiRequest(
                cfg,
                'POST',
                `/open-apis/base/v3/bases/${cfg.baseToken}/tables/${tableId}/records/batch_create`,
                { body: { create_records: [v3Strict] } }
              );
              return created.record_id_list?.[0] || created.records?.[0]?.record_id || '';
            } catch {
              // 继续向下回退到 v1 自愈链路
            }
          }
        }
      }
    }
  }

  const v1SkipSingle = forceSkipSingle || dynamicSingleSelectTables.has(tableId);
  const v1Fields = buildSafeWriteFields(fieldsMeta, rawEntries, {
    strictKnownOptionsOnly: false,
    skipSingleSelect: v1SkipSingle,
  });
  try {
    const created = await feishuApiRequest(
      cfg,
      'POST',
      `/open-apis/bitable/v1/apps/${cfg.baseToken}/tables/${tableId}/records/batch_create`,
      { body: { records: [{ fields: v1Fields }] } }
    );
    return created.records?.[0]?.record_id || created.record_id_list?.[0] || '';
  } catch (err) {
    if (isSingleSelectConvError(err) || isMultiSelectConvError(err)) {
      const nextSkipSingle = v1SkipSingle || isSingleSelectConvError(err);
      if (isSingleSelectConvError(err)) {
        dynamicSingleSelectTables.add(tableId);
      }
      const v1Retry = buildSafeWriteFields(fieldsMeta, rawEntries, {
        strictKnownOptionsOnly: true,
        skipSingleSelect: nextSkipSingle,
      });
      try {
        const created = await feishuApiRequest(
          cfg,
          'POST',
          `/open-apis/bitable/v1/apps/${cfg.baseToken}/tables/${tableId}/records/batch_create`,
          { body: { records: [{ fields: v1Retry }] } }
        );
        return created.records?.[0]?.record_id || created.record_id_list?.[0] || '';
      } catch (err2) {
        if (isSingleSelectConvError(err2) || isMultiSelectConvError(err2)) {
          if (isSingleSelectConvError(err2)) dynamicSingleSelectTables.add(tableId);
          const v1CoreOnly = buildSafeWriteFields(fieldsMeta, rawEntries, {
            skipSingleSelect: true,
            skipMultiSelect: true,
          });
          const created = await feishuApiRequest(
            cfg,
            'POST',
            `/open-apis/bitable/v1/apps/${cfg.baseToken}/tables/${tableId}/records/batch_create`,
            { body: { records: [{ fields: v1CoreOnly }] } }
          );
          return created.records?.[0]?.record_id || created.record_id_list?.[0] || '';
        }
        throw err2;
      }
    }
    throw err;
  }
}

// ==================== 核心业务 1：匹配账号、拉取待发作品关联池（含云端兜底）与 6h 排期防撞雷达 ====================
const ACCOUNT_BRAND_ALIAS_GROUPS = [
  ['万物有数', '万物皆有数', '数见万象', '万物有数可视化'],
  ['靖蜀黍', '靖蜀黍个人ip', '靖蜀黍·个人ip'],
  ['工程检测科普', '工程检测', '水利检测'],
];

function matchAccountRecord(z3Rows, fmAcc, platCn, accountHint = '') {
  const samePlat = z3Rows.filter((r) => platformMatches(cellText(r.fields[fmAcc.platform]), platCn));
  if (!samePlat.length) return null;

  const cleanHint = String(accountHint || '')
    .replace(/^(?:小红书|抖音|微信视频号|视频号|B站|哔哩哔哩|快手)[·・:：\-\s]*/i, '')
    .replace(/[.。·・\s]+$/g, '')
    .trim()
    .toLowerCase();

  if (cleanHint && cleanHint !== 'auto' && cleanHint !== '创作者账号') {
    const compactHint = cleanHint.replace(/[\s·・.。_-]+/g, '');
    const aliasTokens = new Set([cleanHint, compactHint]);
    for (const grp of ACCOUNT_BRAND_ALIAS_GROUPS) {
      if (grp.some((kw) => compactHint === kw.replace(/[\s·・.。_-]+/g, '') || cleanHint.includes(kw))) {
        for (const kw of grp) aliasTokens.add(kw.toLowerCase());
      }
    }

    // 第一轮：优先精确/直连匹配账号名称或昵称（避免「靖蜀黍」误命中暂停的「靖蜀黍.FLYLOY」）
    const activeFirst = [
      ...samePlat.filter((r) => !cellText(r.fields[fmAcc.status]) || /运营中|启用|正常|Z310/i.test(cellText(r.fields[fmAcc.status]))),
      ...samePlat.filter((r) => cellText(r.fields[fmAcc.status]) && !/运营中|启用|正常|Z310/i.test(cellText(r.fields[fmAcc.status]))),
    ];

    for (const r of activeFirst) {
      const rawName = cellText(r.fields[fmAcc.name]).toLowerCase();
      const rawNick = cellText(r.fields[fmAcc.nickname]).replace(/[.。·・\s]+$/g, '').toLowerCase();
      if (rawNick && (rawNick === cleanHint || rawNick === compactHint)) {
        return r;
      }
      if (rawName && (rawName === String(accountHint || '').replace(/[.。]+$/, '').trim().toLowerCase() || rawName.endsWith(`·${cleanHint}`))) {
        return r;
      }
    }

    // 第二轮：包含品牌/同义词组匹配（如「数见万象 / 万物有数 / 万物皆有数」互通命中「视频号·数见万象」）
    for (const r of activeFirst) {
      const hay = [
        cellText(r.fields[fmAcc.name]),
        cellText(r.fields[fmAcc.nickname]),
        cellText(r.fields[fmAcc.brand]),
      ]
        .join(' ')
        .toLowerCase();
      const hayCompact = hay.replace(/[\s·・.。_-]+/g, '');
      for (const tok of aliasTokens) {
        if (!tok || tok.length < 2) continue;
        const tokCompact = tok.replace(/[\s·・.。_-]+/g, '');
        if (hay.includes(tok) || (tokCompact.length >= 2 && hayCompact.includes(tokCompact))) {
          return r;
        }
      }
    }
  }

  // 优先返回运营中状态的第一个同平台账号
  const active = samePlat.find((r) => {
    const st = cellText(r.fields[fmAcc.status]);
    return !st || /运营中|启用|正常|Z310/i.test(st);
  });
  return active || samePlat[0];
}

function evaluateScheduleConflicts({
  cRows,
  bById,
  fmPub,
  fmWork,
  accountId,
  platCn,
  targetMs,
  excludeBId,
  excludeCId,
  minGapHours = 6,
  nowMs: customNowMs,
}) {
  const gapMs = Math.max(0.5, Number(minGapHours || 6)) * 3600 * 1000;
  const conflicts = [];
  let lastPublished = null;
  let latestSlot = null;
  let nearestSlot = null;
  const futureScheduled = [];
  const nowMs = Number.isFinite(customNowMs) ? customNowMs : Date.now();

  for (const cr of cRows) {
    if (excludeCId && cr.record_id === excludeCId) continue;
    const cf = cr.fields;

    if (accountId) {
      const linkedAccIds = cellLinkIds(cf[fmPub.accountLink]);
      if (linkedAccIds.length > 0 && !linkedAccIds.includes(accountId)) continue;
    } else if (fmPub.platformText && cf[fmPub.platformText]) {
      if (!platformMatches(cellText(cf[fmPub.platformText]), platCn)) continue;
    }

    const bIds = cellLinkIds(cf[fmPub.workLink]);
    if (excludeBId && bIds.includes(excludeBId)) continue;

    const st = cellText(cf[fmPub.status]);
    if (/取消|废弃|未通过|隐藏|C22|C23|C24/.test(st)) continue;
    const notes = fmPub.notes ? cellText(cf[fmPub.notes]) : '';
    if (/防重自动拦截/.test(notes)) continue;

    // 完全基于「真实发布日期」单一时间列对比当前时间（不依赖计划发布时间列，删除计划发布时间列亦零影响）
    const pubMs = parseDateTimeMs(cf[fmPub.publishedAt]);
    if (!pubMs) continue;
    const effMs = pubMs;
    const isFutureSlot = effMs > nowMs;

    const linkedB = bIds[0] && bById.get(bIds[0]);
    const workName =
      (linkedB ? cellText(linkedB.fields[fmWork.title]) : '') ||
      cellText(cf[fmPub.workTitleText]) ||
      '';
    const postTitle = cellText(cf[fmPub.title]) || '';
    // 优先采用与飞书表格一致的短作品名（如 015｜贵阳 / 110｜珠江口三虎），无关联作品名时回退至稿件标题
    const itemTitle = workName || postTitle || '未命名排期';

    const absDiffHours = Math.round((Math.abs(targetMs - effMs) / 3600000) * 10) / 10;
    const recInfo = {
      cRecordId: cr.record_id,
      title: itemTitle,
      postTitle,
      status: st,
      isFuture: isFutureSlot,
      timeMs: effMs,
      timeStr: formatMsLocalHM(effMs),
      diffHours: absDiffHours,
    };

    if (!isFutureSlot && (!lastPublished || effMs > lastPublished.timeMs)) {
      lastPublished = recInfo;
    }
    if (isFutureSlot) {
      futureScheduled.push(recInfo);
    }
    if (!latestSlot || effMs > latestSlot.timeMs) {
      latestSlot = recInfo;
    }
    if (
      !nearestSlot ||
      absDiffHours < nearestSlot.diffHours ||
      (absDiffHours === nearestSlot.diffHours && effMs > nearestSlot.timeMs)
    ) {
      nearestSlot = recInfo;
    }
    if (Math.abs(targetMs - effMs) < gapMs) {
      conflicts.push(recInfo);
    }
  }

  futureScheduled.sort((a, b) => a.timeMs - b.timeMs);
  conflicts.sort((a, b) => a.diffHours - b.diffHours);

  let summary = '';
  if (conflicts.length > 0) {
    const first = conflicts[0];
    summary = `🔴 排期撞车预警：与《${first.title}》(${first.timeStr}) 仅隔 ${first.diffHours}h (<${minGapHours}h)`;
  } else if (nearestSlot && nearestSlot.isFuture) {
    if (latestSlot && latestSlot.cRecordId !== nearestSlot.cRecordId && latestSlot.isFuture) {
      summary = `🟢 排期安全（最近已定时《${nearestSlot.title}》于 ${nearestSlot.timeStr}，间隔 ${nearestSlot.diffHours}h · 最晚已排至《${latestSlot.title}》${latestSlot.timeStr.slice(5)}）`;
    } else {
      summary = `🟢 排期安全（最近已定时《${nearestSlot.title}》于 ${nearestSlot.timeStr}，间隔 ${nearestSlot.diffHours}h）`;
    }
  } else if (futureScheduled.length > 0) {
    const farSched = futureScheduled[futureScheduled.length - 1];
    if (lastPublished) {
      const hrsFromLast = Math.round((Math.abs(targetMs - lastPublished.timeMs) / 3600000) * 10) / 10;
      summary = `🟢 排期安全（最新已定时《${farSched.title}》于 ${farSched.timeStr}；上条《${lastPublished.title}》于 ${lastPublished.timeStr}，间隔 ${hrsFromLast}h）`;
    } else {
      summary = `🟢 排期安全（最新已定时《${farSched.title}》于 ${farSched.timeStr}，间隔 ${farSched.diffHours}h）`;
    }
  } else if (lastPublished) {
    const hrs = Math.round((Math.abs(targetMs - lastPublished.timeMs) / 3600000) * 10) / 10;
    summary = `🟢 排期安全（上条《${lastPublished.title}》于 ${lastPublished.timeStr}，间隔 ${hrs}h）`;
  } else {
    summary = `🟢 排期安全（近 ${minGapHours}h 内无同号冲突排期）`;
  }

  return {
    hasConflict: conflicts.length > 0,
    conflicts,
    lastPublished,
    latestSlot,
    nearestSlot,
    futureScheduled: futureScheduled.slice(0, 5),
    summary,
  };
}

async function fetchBaseTablesSnapshot(cfg, { forceRefresh = false } = {}) {
  const snapKey = `${cfg.baseToken}|${cfg.tables.accounts || ''}|${cfg.tables.works || ''}|${cfg.tables.publishes || ''}`;
  const now = Date.now();
  if (!forceRefresh && memQueryCache.key === snapKey && now - memQueryCache.ts < 20_000 && memQueryCache.data) {
    return memQueryCache.data;
  }
  if (inflightSnapshotPromise && inflightSnapshotKey === snapKey) {
    return inflightSnapshotPromise;
  }

  inflightSnapshotKey = snapKey;
  inflightSnapshotPromise = (async () => {
    try {
      const accKey = `${cfg.baseToken}|${cfg.tables.accounts || ''}`;
      let z3Rows = [];
      if (cfg.tables.accounts) {
        if (memAccountsCache.key === accKey && Date.now() - memAccountsCache.ts < 300_000 && memAccountsCache.rows) {
          z3Rows = memAccountsCache.rows;
        } else {
          z3Rows = await listAllRecords(cfg, cfg.tables.accounts, 200);
          memAccountsCache = { key: accKey, ts: Date.now(), rows: z3Rows };
        }
      }
      const worksKey = `${cfg.baseToken}|${cfg.tables.works || ''}`;
      let bRows = [];
      if (cfg.schemaMode === 'multi_table' && cfg.tables.works) {
        if (!forceRefresh && memWorksCache.key === worksKey && Date.now() - memWorksCache.ts < 20_000 && memWorksCache.rows) {
          bRows = memWorksCache.rows;
        } else {
          bRows = await listAllRecords(cfg, cfg.tables.works, 500);
          memWorksCache = { key: worksKey, ts: Date.now(), rows: bRows };
        }
      }
      const cRows = cfg.tables.publishes ? await listAllRecords(cfg, cfg.tables.publishes, 500) : [];
      const data = { z3Rows, bRows, cRows };
      memQueryCache = { key: snapKey, ts: Date.now(), data };
      return data;
    } finally {
      inflightSnapshotPromise = null;
      inflightSnapshotKey = '';
    }
  })();

  return inflightSnapshotPromise;
}

async function fetchWorksOnlyRows(cfg, { forceRefresh = false } = {}) {
  if (!cfg.tables.works) return [];
  const snapKey = `${cfg.baseToken}|${cfg.tables.accounts || ''}|${cfg.tables.works || ''}|${cfg.tables.publishes || ''}`;
  const worksKey = `${cfg.baseToken}|${cfg.tables.works}`;
  const now = Date.now();
  if (!forceRefresh) {
    if (memQueryCache.key === snapKey && now - memQueryCache.ts < 20_000 && memQueryCache.data?.bRows) {
      return memQueryCache.data.bRows;
    }
    if (memWorksCache.key === worksKey && now - memWorksCache.ts < 20_000 && memWorksCache.rows) {
      return memWorksCache.rows;
    }
  }
  if (inflightSnapshotPromise && inflightSnapshotKey === snapKey) {
    const snap = await inflightSnapshotPromise;
    return snap.bRows || [];
  }
  if (inflightWorksPromise && inflightWorksKey === worksKey) {
    return inflightWorksPromise;
  }
  inflightWorksKey = worksKey;
  inflightWorksPromise = (async () => {
    try {
      const bRows = await listAllRecords(cfg, cfg.tables.works, 500);
      memWorksCache = { key: worksKey, ts: Date.now(), rows: bRows };
      return bRows;
    } finally {
      inflightWorksPromise = null;
      inflightWorksKey = '';
    }
  })();
  return inflightWorksPromise;
}

async function queryFeishuPublishContext(params = {}) {
  const cfg = await loadFeishuConfig();
  if (!cfg.enabled) {
    return { ok: true, configured: false, summary: '尚未配置飞书多维表连接' };
  }

  const platCn = normalizePlatformCn(params.platform || '');
  const accountHint = String(params.account || '').trim();
  const cleanSlug = extractCleanWorkSlug(params.workSlug || params.work || '');
  const titleHint = String(params.title || '').trim();
  let explicitCId = String(params.cRecordId || '').trim();
  const explicitCSerialNo = String(params.cSerialNo || '').trim();
  let explicitBId = String(params.bRecordId || '').trim();
  const targetMs = parseDateTimeMs(params.plannedAt) || Date.now();

  const { z3Rows, bRows, cRows } = await fetchBaseTablesSnapshot(cfg, {
    forceRefresh: Boolean(params.forceRefresh),
  });
  const fmAcc = cfg.fieldMap.accounts;
  const fmWork = cfg.fieldMap.works;
  const fmPub = cfg.fieldMap.publishes;

  // 若从飞书点击「🚀 去发布」带入了发布编号 (如 C00258) 或 cRecordId，直接反解锁死唯一的那条 C 记录及其所属 B 记录与账号！
  let lockedCRow = null;
  if (explicitCId) {
    lockedCRow = cRows.find((cr) => cr.record_id === explicitCId) || null;
  }
  if (!lockedCRow && explicitCSerialNo && fmPub.serialNo) {
    lockedCRow = cRows.find((cr) => cellText(cr.fields[fmPub.serialNo]) === explicitCSerialNo) || null;
    if (lockedCRow) explicitCId = lockedCRow.record_id;
  }
  if (lockedCRow && !explicitBId) {
    explicitBId = cellLinkIds(lockedCRow.fields[fmPub.workLink])[0] || '';
  }

  // 同平台全部可选账号（供用户在多矩阵号时切换）
  const platformAccounts = z3Rows
    .filter((r) => platformMatches(cellText(r.fields[fmAcc.platform]), platCn))
    .map((r) => ({
      recordId: r.record_id,
      name: cellText(r.fields[fmAcc.name]) || cellText(r.fields[fmAcc.nickname]) || r.record_id,
      brand: cellText(r.fields[fmAcc.brand]),
      goldenWindows: cellText(r.fields[fmAcc.goldenWindows]),
      defaultCollection: cellText(r.fields[fmAcc.defaultCollection]),
    }));

  // 若当前未手动指定账号且页面未能读取登录昵称，但当前加载的作品目录 (cleanSlug) 已存在于 B 内容表，自动反推该作品所属品牌的对应平台账号（避免多账号矩阵下误跳到其他品牌账号！）
  let inferredBrandHint = '';
  if (!params.accountRecordId && !lockedCRow && cleanSlug && bRows.length > 0) {
    const slugHitB = bRows.find((r) => extractCleanWorkSlug(cellText(r.fields[fmWork.slug])) === cleanSlug);
    if (slugHitB) {
      inferredBrandHint = cellText(slugHitB.fields[fmWork.brand]);
    }
  }
  const effectiveAccountHint =
    !accountHint || accountHint === 'auto' ? inferredBrandHint || accountHint : accountHint;

  const lockedAccId = lockedCRow ? cellLinkIds(lockedCRow.fields[fmPub.accountLink])[0] || '' : '';
  const matchedAccRow = params.accountRecordId
    ? z3Rows.find((r) => r.record_id === params.accountRecordId) || matchAccountRecord(z3Rows, fmAcc, platCn, effectiveAccountHint)
    : (lockedAccId && z3Rows.find((r) => r.record_id === lockedAccId && platformMatches(cellText(r.fields[fmAcc.platform]), platCn))) ||
      matchAccountRecord(z3Rows, fmAcc, platCn, effectiveAccountHint);

  const accountId = matchedAccRow?.record_id || '';
  const accountName = matchedAccRow
    ? cellText(matchedAccRow.fields[fmAcc.name]) || cellText(matchedAccRow.fields[fmAcc.nickname])
    : accountHint || platCn;
  const accountBrand = matchedAccRow ? cellText(matchedAccRow.fields[fmAcc.brand]) : '';
  const goldenWindows = matchedAccRow ? cellText(matchedAccRow.fields[fmAcc.goldenWindows]) : '';
  const defaultCollection = matchedAccRow ? cellText(matchedAccRow.fields[fmAcc.defaultCollection]) : '';

  const bById = new Map(bRows.map((r) => [r.record_id, r]));

  // 构建该账号下的候选关联作品列表（严格遵守「1账号+1内容=唯一1条有效记录」，自动过滤防重拦截/取消行，优先保留已发/待发主记录）
  const cByBIdForAcc = new Map();
  for (const cr of cRows) {
    const cf = cr.fields;
    if (accountId) {
      const accIds = cellLinkIds(cf[fmPub.accountLink]);
      if (accIds.length > 0 && !accIds.includes(accountId)) continue;
    }
    const bIds = cellLinkIds(cf[fmPub.workLink]);
    if (!bIds[0]) continue;
    const score = scorePublishRecordForPair(cr, fmPub, explicitCId);
    if (score < 0 && cr.record_id !== explicitCId) continue;
    const prev = cByBIdForAcc.get(bIds[0]);
    if (!prev || shouldPreferPublishRecord(prev, cr, fmPub, explicitCId)) {
      cByBIdForAcc.set(bIds[0], cr);
    }
  }

  const candidates = [];
  if (cfg.schemaMode === 'multi_table' && bRows.length > 0) {
    for (const br of bRows) {
      const bf = br.fields;
      const bBrand = cellText(bf[fmWork.brand]);
      if (accountBrand && bBrand && bBrand !== accountBrand) continue;
      const bSt = cellText(bf[fmWork.status]);
      if (/废弃|B22/.test(bSt)) continue;

      const linkedC = cByBIdForAcc.get(br.record_id);
      const cSt = linkedC ? cellText(linkedC.fields[fmPub.status]) : '';
      const publishedMs = linkedC ? parseDateTimeMs(linkedC.fields[fmPub.publishedAt]) : null;
      const isFutureScheduled = Boolean(publishedMs && publishedMs > Date.now());
      const isPendingOnThisPlat =
        !cSt || /未发布|待发布|定时|上传中|C00|C10/.test(cSt) || isFutureScheduled;
      // P1 审片闸门保护：默认仅纳入已审片放行的 B12等待发布至平台 / B21已完成 作品，拦截 B00/B10/B11 未审作品防误发
      const isReadyB = /等待发布|已完成|B12|B21/.test(bSt);
      if (!isPendingOnThisPlat && br.record_id !== explicitBId && linkedC?.record_id !== explicitCId) {
        // 已在本平台发完且已过发布时点的作品放低优先级，仅在显式绑定时保留
        continue;
      }
      if (!isReadyB && br.record_id !== explicitBId && linkedC?.record_id !== explicitCId) continue;

      const label = cellText(bf[fmWork.title]) || cellText(bf[fmWork.slug]) || br.record_id;
      const slug = extractCleanWorkSlug(cellText(bf[fmWork.slug]));
      const snapshotRaw = fmWork.packSnapshot ? cellText(bf[fmWork.packSnapshot]) : '';
      const cSerialNo = linkedC && fmPub.serialNo ? cellText(linkedC.fields[fmPub.serialNo]) : '';
      const rawCLabel = linkedC && fmPub.recordLabel ? cellText(linkedC.fields[fmPub.recordLabel]) : '';
      const fallbackIcon = /C21|已发布/.test(cSt) ? '✅' : '⏳';
      const cDisplayTitle = rawCLabel || `${fallbackIcon}@${accountName}_${label}`;
      const feishuPublishedAt = publishedMs ? formatMsLocalHM(publishedMs) : '';

      candidates.push({
        bRecordId: br.record_id,
        cRecordId: linkedC?.record_id || '',
        cSerialNo,
        cDisplayTitle,
        feishuPublishedAt,
        label,
        slug,
        bStatus: bSt,
        cStatus: isFutureScheduled ? '⏳已定时发布' : cSt || '未建排期行',
        plannedAt: feishuPublishedAt,
        hasCloudPack: Boolean(snapshotRaw && snapshotRaw.startsWith('{')),
        packSnapshot: snapshotRaw,
        fallbackTitle: cellText(bf[fmWork.fallbackTitle]) || label,
        fallbackBody: cellText(bf[fmWork.fallbackBody]),
        defaultCollection,
        priority: /C00|未发布/.test(cSt) ? 3 : isFutureScheduled ? 2.5 : /B12|等待发布/.test(bSt) ? 2 : 1,
      });
    }
  } else {
    // 极简单表模式：直接把发布记录表中的未发布/待发记录作为候选池
    for (const cr of cRows) {
      const cf = cr.fields;
      const cSt = cellText(cf[fmPub.status]);
      const publishedMs = parseDateTimeMs(cf[fmPub.publishedAt]);
      const isFutureScheduled = Boolean(publishedMs && publishedMs > Date.now());
      if (/已发布|取消|废弃|C21|C23/.test(cSt) && !isFutureScheduled && cr.record_id !== explicitCId) continue;
      const label = cellText(cf[fmPub.title]) || cellText(cf[fmPub.workTitleText]) || cr.record_id;
      const rawCLabel = fmPub.recordLabel ? cellText(cf[fmPub.recordLabel]) : '';
      const feishuPublishedAt = publishedMs ? formatMsLocalHM(publishedMs) : '';
      candidates.push({
        bRecordId: '',
        cRecordId: cr.record_id,
        cSerialNo: fmPub.serialNo ? cellText(cf[fmPub.serialNo]) : '',
        cDisplayTitle: rawCLabel || `${/C21|已发布/.test(cSt) ? '✅' : '⏳'}@${accountName}_${label}`,
        feishuPublishedAt,
        label,
        slug: '',
        bStatus: '',
        cStatus: isFutureScheduled ? '⏳已定时发布' : cSt || '待发布',
        plannedAt: feishuPublishedAt,
        hasCloudPack: false,
        packSnapshot: '',
        fallbackTitle: cellText(cf[fmPub.title]),
        fallbackBody: cellText(cf[fmPub.body]),
        defaultCollection,
        priority: 2,
      });
    }
  }

  candidates.sort((a, b) => {
    if (a.priority !== b.priority) return b.priority - a.priority;
    return b.label.localeCompare(a.label, 'zh-CN', { numeric: true });
  });

  // 四级精准自动匹配当前正在操作的作品（绝不依赖某台电脑的本地绝对路径）
  let matchedCandidate = null;
  let matchReason = '';

  if (explicitCId) {
    matchedCandidate = candidates.find((c) => c.cRecordId === explicitCId) || null;
    if (matchedCandidate) matchReason = '飞书排期直连';
  }
  if (!matchedCandidate && explicitBId) {
    matchedCandidate = candidates.find((c) => c.bRecordId === explicitBId) || null;
    if (matchedCandidate) matchReason = '手动指定作品';
  }
  if (!matchedCandidate && cleanSlug) {
    matchedCandidate = candidates.find((c) => c.slug && c.slug === cleanSlug) || null;
    if (matchedCandidate) matchReason = '作品目录名精确匹配';
  }
  if (!matchedCandidate && (titleHint || cleanSlug)) {
    const probeNorm = normalizeTitleKey(titleHint || cleanSlug.replace(/^\d{8}_/, ''));
    if (probeNorm.length >= 2) {
      matchedCandidate =
        candidates.find((c) => {
          const tNorm = normalizeTitleKey(c.fallbackTitle);
          const lNorm = normalizeTitleKey(c.label.replace(/^[0-9？?]+｜/, ''));
          return (
            (tNorm.length >= 4 && (probeNorm.includes(tNorm.slice(0, 8)) || tNorm.includes(probeNorm.slice(0, 8)))) ||
            (lNorm.length >= 2 && probeNorm.includes(lNorm))
          );
        }) || null;
      if (matchedCandidate) matchReason = '标题特征匹配';
    }
  }

  const radar = evaluateScheduleConflicts({
    cRows,
    bById,
    fmPub,
    fmWork,
    accountId,
    platCn,
    targetMs,
    excludeBId: matchedCandidate?.bRecordId || explicitBId || '',
    excludeCId: matchedCandidate?.cRecordId || explicitCId || '',
    minGapHours: cfg.minGapHours,
  });

  return {
    ok: true,
    configured: true,
    schemaMode: cfg.schemaMode,
    accountId,
    accountName,
    accountBrand,
    goldenWindows,
    defaultCollection,
    platformAccounts,
    candidates: candidates.slice(0, 60),
    matchedCandidate,
    matchReason,
    ...radar,
  };
}

// ==================== 单账号单内容唯一性优选器（1账号+1内容严格保留唯一1条主记录） ====================
function scorePublishRecordForPair(cr, fmPub, explicitCId = '') {
  if (!cr) return -999;
  if (explicitCId && cr.record_id === explicitCId) return 1000;
  const cf = cr.fields || {};
  const cSt = cellText(cf[fmPub.status]);
  const pubMs = parseDateTimeMs(cf[fmPub.publishedAt]);
  const notes = fmPub.notes ? cellText(cf[fmPub.notes]) : '';
  if (/防重自动拦截/.test(notes)) return -200;
  if (/取消|废弃|暂不发布|C22|C23|C24/.test(cSt)) return -100;
  if (/C21|已发布|已完成/.test(cSt) || Boolean(pubMs)) return 300;
  if (/C00|C10|未发布|待发布|定时|上传中/.test(cSt)) return 200;
  return cSt ? 150 : 100;
}

function shouldPreferPublishRecord(existingCr, candidateCr, fmPub, explicitCId = '') {
  const existScore = scorePublishRecordForPair(existingCr, fmPub, explicitCId);
  const candScore = scorePublishRecordForPair(candidateCr, fmPub, explicitCId);
  if (candScore !== existScore) return candScore > existScore;
  const existNo = fmPub.serialNo ? cellText(existingCr?.fields?.[fmPub.serialNo]) : '';
  const candNo = fmPub.serialNo ? cellText(candidateCr?.fields?.[fmPub.serialNo]) : '';
  if (existNo && candNo && existNo !== candNo) {
    return candNo.localeCompare(existNo, 'en', { numeric: true }) < 0;
  }
  return false;
}

function findBestExistingPublishRecord(cRows, fmPub, { targetBId = '', accountId = '', platCn = '', titleHint = '' } = {}) {
  let best = null;
  const tNorm = normalizeTitleKey(titleHint || '');
  for (const cr of cRows) {
    const cf = cr.fields || {};
    if (scorePublishRecordForPair(cr, fmPub, '') < 0) continue;
    if (targetBId) {
      const bIds = cellLinkIds(cf[fmPub.workLink]);
      if (!bIds.includes(targetBId)) continue;
      if (accountId) {
        const aIds = cellLinkIds(cf[fmPub.accountLink]);
        if (!aIds.includes(accountId)) continue;
      } else if (platCn && fmPub.platformText) {
        const pTxt = cellText(cf[fmPub.platformText]);
        if (pTxt && !platformMatches(pTxt, platCn)) continue;
      }
    } else {
      if (accountId) {
        const aIds = cellLinkIds(cf[fmPub.accountLink]);
        if (aIds.length > 0 && !aIds.includes(accountId)) continue;
      } else if (platCn && fmPub.platformText) {
        const pTxt = cellText(cf[fmPub.platformText]);
        if (pTxt && !platformMatches(pTxt, platCn)) continue;
      }
      if (!tNorm || tNorm.length < 2) continue;
      const rowTitleNorm = normalizeTitleKey(cellText(cf[fmPub.title]) || cellText(cf[fmPub.workTitleText]));
      if (!rowTitleNorm || rowTitleNorm !== tNorm) continue;
    }
    if (!best || shouldPreferPublishRecord(best, cr, fmPub, '')) {
      best = cr;
    }
  }
  return best;
}

// ==================== 核心业务 2：发布前一键同步排期时间 / 文案到飞书并备份云端快照 ====================
async function syncPrePublishToFeishu(payload = {}) {
  const cfg = await loadFeishuConfig();
  if (!cfg.enabled) {
    throw new Error('尚未配置飞书连接，请先点击「⚙️ 设置飞书」导入配置码或填写应用凭证');
  }

  const platCn = normalizePlatformCn(payload.platform || '');
  const syncLockKey = [
    'sync_pub',
    cfg.baseToken,
    String(payload.cRecordId || payload.cSerialNo || payload.bRecordId || extractCleanWorkSlug(payload.workSlug || payload.work || '') || normalizeTitleKey(payload.title || '')),
    String(payload.accountRecordId || payload.account || platCn),
    payload.force ? '1' : '0',
    payload.createNewWork ? 'new' : 'exist',
  ].join('|');

  return coalesceInflightWrite(syncLockKey, async () => {
    const fmAcc = cfg.fieldMap.accounts;
    const fmWork = cfg.fieldMap.works;
    const fmPub = cfg.fieldMap.publishes;

    const [{ z3Rows, bRows, cRows }, pubFieldsMeta, workFieldsMeta] = await Promise.all([
      fetchBaseTablesSnapshot(cfg, { forceRefresh: false }),
      getTableFieldsMeta(cfg, cfg.tables.publishes),
      cfg.schemaMode === 'multi_table' && cfg.tables.works ? getTableFieldsMeta(cfg, cfg.tables.works) : Promise.resolve([]),
    ]);

    const initCleanSlug = extractCleanWorkSlug(payload.workSlug || payload.work || '');
    let syncBrandHint = '';
    if (!payload.accountRecordId && initCleanSlug && bRows.length > 0) {
      const slugHit = bRows.find((r) => extractCleanWorkSlug(cellText(r.fields[fmWork.slug])) === initCleanSlug);
      if (slugHit) syncBrandHint = cellText(slugHit.fields[fmWork.brand]);
    }
    const effSyncAccHint =
      !payload.account || payload.account === 'auto' ? syncBrandHint || payload.account : payload.account;

    const matchedAccRow = payload.accountRecordId
      ? z3Rows.find((r) => r.record_id === payload.accountRecordId) || matchAccountRecord(z3Rows, fmAcc, platCn, effSyncAccHint)
      : matchAccountRecord(z3Rows, fmAcc, platCn, effSyncAccHint);

    const accountId = matchedAccRow?.record_id || '';
    const accountName = matchedAccRow
      ? cellText(matchedAccRow.fields[fmAcc.name]) || cellText(matchedAccRow.fields[fmAcc.nickname])
      : payload.account || platCn;
    const accountBrand = matchedAccRow ? cellText(matchedAccRow.fields[fmAcc.brand]) : '';

    const nowMs = Date.now();
    const parsedPlanMs = parseDateTimeMs(payload.plannedAt);
    const isScheduled = payload.mode === 'scheduled' || Boolean(parsedPlanMs && parsedPlanMs > nowMs + 5 * 60_000);
    const targetMs = parsedPlanMs || nowMs;
    const timeStr = formatMsLocalHM(targetMs);

    const bById = new Map(bRows.map((r) => [r.record_id, r]));
    let targetBId = payload.createNewWork ? '' : String(payload.bRecordId || '').trim();
    let targetCId = payload.createNewWork ? '' : String(payload.cRecordId || '').trim();
    const cSerialNo = payload.createNewWork ? '' : String(payload.cSerialNo || '').trim();
    const cleanSlug = extractCleanWorkSlug(payload.workSlug || payload.work || '');

    // 0. 优先按飞书「🚀 去发布」带入的 cRecordId 或 发布编号 (cno=C00xxx) 100% 精确锁死该条 C 发布记录行！
    if (!payload.createNewWork && !targetCId && cSerialNo && fmPub.serialNo) {
      const hitByNo = cRows.find((cr) => cellText(cr.fields[fmPub.serialNo]) === cSerialNo);
      if (hitByNo) {
        targetCId = hitByNo.record_id;
      }
    }
    if (!payload.createNewWork && targetCId && !targetBId) {
      const hitC = cRows.find((cr) => cr.record_id === targetCId);
      if (hitC) {
        targetBId = cellLinkIds(hitC.fields[fmPub.workLink])[0] || '';
      }
    }

    // 若未显式传 cRecordId/cSerialNo/bRecordId 且非强制新建，按纯 slug 或作品名称匹配已有 B 记录（绝不擅自新建脏 B 行！）
    if (cfg.schemaMode === 'multi_table' && !targetBId && !payload.createNewWork && cleanSlug) {
      const hitB = bRows.find((r) => {
        const bBrand = cellText(r.fields[fmWork.brand]);
        if (accountBrand && bBrand && bBrand !== accountBrand) return false;
        return extractCleanWorkSlug(cellText(r.fields[fmWork.slug])) === cleanSlug;
      });
      if (hitB) targetBId = hitB.record_id;
    }
    if (cfg.schemaMode === 'multi_table' && !targetBId && !targetCId && !payload.createNewWork) {
      const probeNorm = normalizeTitleKey(payload.workLabel || payload.title || '');
      if (probeNorm.length >= 2) {
        const hitBByTitle = bRows.find((r) => {
          const bBrand = cellText(r.fields[fmWork.brand]);
          if (accountBrand && bBrand && bBrand !== accountBrand) return false;
          const bSt = cellText(r.fields[fmWork.status]);
          if (!/等待发布|已完成|B12|B21/.test(bSt)) return false;
          const lNorm = normalizeTitleKey(cellText(r.fields[fmWork.title]).replace(/^[0-9？?]+｜/, ''));
          const tNorm = normalizeTitleKey(cellText(r.fields[fmWork.fallbackTitle]));
          return (
            (lNorm.length >= 2 && (probeNorm.includes(lNorm) || lNorm.includes(probeNorm))) ||
            (tNorm.length >= 4 && (probeNorm.includes(tNorm.slice(0, 8)) || tNorm.includes(probeNorm.slice(0, 8))))
          );
        });
        if (hitBByTitle) targetBId = hitBByTitle.record_id;
      }
    }

    // 提前反查对应账号下的唯一有效 C 行（跳过防重拦截/已取消行）
    if (!payload.createNewWork && !targetCId && targetBId) {
      const existC = findBestExistingPublishRecord(cRows, fmPub, {
        targetBId,
        accountId,
        platCn,
      });
      if (existC) targetCId = existC.record_id;
    }

    // 严格防脏数据守卫：除非用户在下拉框显式选择了「➕ 作为新作品登记」，否则绝不擅自在内容运营表新建记录！
    if (cfg.schemaMode === 'multi_table' && cfg.tables.works && !payload.createNewWork && !targetCId && !targetBId) {
      throw new Error(
        '未匹配到飞书已有的待发记录：请先在面板上方下拉框选中对应的待发作品（或从飞书点击「🚀 去发布」进入）后再点同步！'
      );
    }

    // 1. 6h 排期防撞校验
    const radar = evaluateScheduleConflicts({
      cRows,
      bById,
      fmPub,
      fmWork,
      accountId,
      platCn,
      targetMs,
      excludeBId: targetBId,
      excludeCId: targetCId,
      minGapHours: cfg.minGapHours,
    });

    if (radar.hasConflict && !payload.force) {
      return {
        ok: true,
        saved: false,
        needsConfirm: true,
        accountName,
        ...radar,
      };
    }

    // 2. 多表模式下：对已有 B 记录顺手备份云端快照（仅当显式勾选 createNewWork 时才新建 B 记录）
    let workLabel = String(payload.workLabel || '').trim();
    if (cfg.schemaMode === 'multi_table' && cfg.tables.works) {
      if (targetBId && bById.has(targetBId)) {
        const existB = bById.get(targetBId);
        workLabel = cellText(existB.fields[fmWork.title]) || workLabel || cleanSlug;
        const bUpdates = {};
        if (payload.packSnapshotJson && fmWork.packSnapshot) {
          const curSnap = cellText(existB.fields[fmWork.packSnapshot]);
          if (curSnap !== payload.packSnapshotJson && payload.packSnapshotJson.length < 45_000) {
            bUpdates[fmWork.packSnapshot] = payload.packSnapshotJson;
          }
        }
        if (cleanSlug && !cellText(existB.fields[fmWork.slug])) {
          bUpdates[fmWork.slug] = cleanSlug;
        }
        if (payload.title && fmWork.fallbackTitle && !cellText(existB.fields[fmWork.fallbackTitle])) {
          bUpdates[fmWork.fallbackTitle] = payload.title;
        }
        if (payload.body && fmWork.fallbackBody && !cellText(existB.fields[fmWork.fallbackBody])) {
          bUpdates[fmWork.fallbackBody] = payload.body.slice(0, 1800);
        }
        if (Object.keys(bUpdates).length > 0) {
          await smartBatchUpdateRecord(cfg, cfg.tables.works, targetBId, workFieldsMeta, bUpdates).catch(() => {});
        }
      } else if (payload.createNewWork) {
        workLabel =
          workLabel ||
          (cleanSlug ? cleanSlug.replace(/^\d{8}_/, '') : '') ||
          (payload.title || '未命名作品').slice(0, 28);
        const rawBCreate = {
          [fmWork.title]: workLabel,
          [fmWork.status]: cfg.statusValues.workReady,
        };
        if (accountBrand && fmWork.brand) rawBCreate[fmWork.brand] = accountBrand;
        if (cleanSlug && fmWork.slug) rawBCreate[fmWork.slug] = cleanSlug;
        if (payload.title && fmWork.fallbackTitle) rawBCreate[fmWork.fallbackTitle] = payload.title;
        if (payload.body && fmWork.fallbackBody) rawBCreate[fmWork.fallbackBody] = payload.body.slice(0, 1800);
        if (payload.packSnapshotJson && fmWork.packSnapshot && payload.packSnapshotJson.length < 45_000) {
          rawBCreate[fmWork.packSnapshot] = payload.packSnapshotJson;
        }
        targetBId = await smartBatchCreateRecord(cfg, cfg.tables.works, workFieldsMeta, rawBCreate);
      }
    } else {
      workLabel = workLabel || (payload.title || '当前作品').slice(0, 28);
    }

    // 3. 回写原有 C 发布记录行：统一将本次发布时间（含定时发布时间或立即发布时间）回填至「真实发布日期」，完全不碰计划发布时间！
    const desiredStatus = isScheduled ? cfg.statusValues.pubScheduled : cfg.statusValues.pubPublished;
    const rawCFields = {
      [fmPub.status]: desiredStatus,
    };
    if (targetBId && fmPub.workLink) rawCFields[fmPub.workLink] = [targetBId];
    if (accountId && fmPub.accountLink) rawCFields[fmPub.accountLink] = [accountId];
    if (fmPub.platformText) rawCFields[fmPub.platformText] = platCn;
    if (fmPub.workTitleText && workLabel) rawCFields[fmPub.workTitleText] = workLabel;
    if (fmPub.publishedAt) rawCFields[fmPub.publishedAt] = targetMs;
    if (payload.title && fmPub.title) rawCFields[fmPub.title] = payload.title;
    if (payload.body && fmPub.body) rawCFields[fmPub.body] = payload.body.slice(0, 2000);
    if (Array.isArray(payload.tags) && payload.tags.length > 0 && fmPub.tags) {
      rawCFields[fmPub.tags] = payload.tags;
    }
    if (payload.postUrl && fmPub.postUrl) rawCFields[fmPub.postUrl] = payload.postUrl;
    if (payload.notes && fmPub.notes) rawCFields[fmPub.notes] = payload.notes;

    // 防重终极防线：若尚未拿到 targetCId，新建前强制拉取一次最新 C 表，确保同一账号同一内容绝不重复建第二条记录！
    let latestCRows = cRows;
    if (!targetCId && cfg.tables.publishes) {
      latestCRows = await listAllRecords(cfg, cfg.tables.publishes, 500);
      const freshExistC = findBestExistingPublishRecord(latestCRows, fmPub, {
        targetBId,
        accountId,
        platCn,
        titleHint: payload.title || workLabel,
      });
      if (freshExistC) {
        targetCId = freshExistC.record_id;
      }
    }

    let cWriteRes = null;
    if (targetCId) {
      cWriteRes = await smartBatchUpdateRecord(cfg, cfg.tables.publishes, targetCId, pubFieldsMeta, rawCFields);
    } else {
      targetCId = await smartBatchCreateRecord(cfg, cfg.tables.publishes, pubFieldsMeta, rawCFields);
    }

    const statusDelegatedToAutomation =
      cfg.statusSyncMode === 'time_only' ||
      Boolean(cWriteRes?.skippedSingleSelect) ||
      dynamicSingleSelectTables.has(cfg.tables.publishes);

    let bAutoClosed = false;
    if (
      !statusDelegatedToAutomation &&
      cfg.schemaMode === 'multi_table' &&
      cfg.tables.works &&
      targetBId &&
      bById.has(targetBId) &&
      /已发布|C21/.test(desiredStatus)
    ) {
      const curB = bById.get(targetBId);
      const curBSt = cellText(curB.fields[fmWork.status]);
      if (/等待发布|B12/.test(curBSt)) {
        const siblingStates = [];
        let matchedExisting = false;
        for (const cr of latestCRows) {
          const bIds = cellLinkIds(cr.fields[fmPub.workLink]);
          if (!bIds.includes(targetBId)) continue;
          if (cr.record_id === targetCId) {
            siblingStates.push(desiredStatus);
            matchedExisting = true;
          } else {
            siblingStates.push(cellText(cr.fields[fmPub.status]));
          }
        }
        if (!matchedExisting) siblingStates.push(desiredStatus);
        const allTerminal =
          siblingStates.length > 0 &&
          siblingStates.every((s) => /已发布|取消|暂不发布|C21|C23/.test(s)) &&
          siblingStates.some((s) => /已发布|C21/.test(s));
        if (allTerminal) {
          await smartBatchUpdateRecord(cfg, cfg.tables.works, targetBId, workFieldsMeta, {
            [fmWork.status]: cfg.statusValues.workCompleted || 'B21已完成',
          })
            .then((res) => {
              bAutoClosed = !res?.skippedSingleSelect;
            })
            .catch(() => {});
        }
      }
    }

    invalidateFeishuMemCache();
    const modeCn = isScheduled ? `定时 ${timeStr.slice(5)}` : `立即发布 (${timeStr.slice(11)})`;
    const closeSuffix = statusDelegatedToAutomation
      ? '（时间与文案已落表，状态交由飞书自动化流转）'
      : bAutoClosed
        ? '（全渠道收口 → B21已完成）'
        : '';
    return {
      ok: true,
      saved: true,
      needsConfirm: false,
      bRecordId: targetBId,
      cRecordId: targetCId,
      bAutoClosed,
      statusDelegatedToAutomation,
      workLabel,
      accountName,
      recordedState: desiredStatus,
      recordedTime: timeStr,
      summary: `✅ 已同步飞书：${accountName}《${workLabel}》→ ${modeCn}${closeSuffix}`,
    };
  });
}

// ==================== Cutcheck 在线审片队列读取 & 按需拉取发布任务与状态 ====================
function formatWorkReviewItem(br, fmWork, cTasksByBId = null) {
  const bf = br.fields || {};
  const title = cellText(bf[fmWork.title]) || cellText(bf[fmWork.slug]) || br.record_id;
  const slug = extractCleanWorkSlug(cellText(bf[fmWork.slug]));
  const status = cellText(bf[fmWork.status]);
  const brand = cellText(bf[fmWork.brand]);
  const approvedMs = fmWork.approvedAt ? parseDateTimeMs(bf[fmWork.approvedAt]) : null;
  const cTasks = cTasksByBId ? cTasksByBId.get(br.record_id) || [] : [];
  const isApproved = /等待发布|已完成|B12|B21/.test(status) || Boolean(approvedMs);
  const priority = /B11|待审核/.test(status) ? 3 : /B10|制作中/.test(status) ? 2 : isApproved ? 1 : 0;
  return {
    bRecordId: br.record_id,
    title,
    slug,
    status: status || (approvedMs ? 'B12等待发布至平台' : '未标状态'),
    brand,
    approvedAt: approvedMs ? formatMsLocalHM(approvedMs) : '',
    isApproved,
    cTasks,
    priority,
  };
}

function buildCTasksMapByBId(z3Rows, cRows, fmAcc, fmPub) {
  const accNameById = new Map();
  for (const ar of z3Rows) {
    accNameById.set(
      ar.record_id,
      cellText(ar.fields[fmAcc.name]) || cellText(ar.fields[fmAcc.nickname]) || ar.record_id
    );
  }

  // 按 (bRecordId, 唯一账号标识) 严格去重，遵循「一个账号一条内容」铁律（自动剔除防重拦截行，同号重复行仅保留最高优主记录）
  const dedupByBId = new Map();
  for (const cr of cRows) {
    const cf = cr.fields || {};
    const bIds = cellLinkIds(cf[fmPub.workLink]);
    if (!bIds.length) continue;
    const notes = fmPub.notes ? cellText(cf[fmPub.notes]) : '';
    if (/防重自动拦截/.test(notes)) continue;

    const accIds = cellLinkIds(cf[fmPub.accountLink]);
    const accountName =
      (accIds[0] && accNameById.get(accIds[0])) ||
      cellText(cf[fmPub.accountText]) ||
      cellText(cf[fmPub.platformText]) ||
      '未指定账号';
    const accKey = accIds[0] || accountName;
    const cSerialNo = fmPub.serialNo ? cellText(cf[fmPub.serialNo]) : '';
    const cStatus = cellText(cf[fmPub.status]) || 'C00未发布';
    const pubMs = parseDateTimeMs(cf[fmPub.publishedAt]);
    const isPublished = /C21|已发布|已完成/.test(cStatus) || Boolean(pubMs);
    const isCancelled = /取消|废弃|暂不发布|C22|C23|C24/.test(cStatus);
    const taskObj = {
      cRecordId: cr.record_id,
      cSerialNo,
      accountName,
      cStatus,
      publishedAt: pubMs ? formatMsLocalHM(pubMs) : '',
      isPublished,
      isCancelled,
    };

    for (const bid of bIds) {
      if (!dedupByBId.has(bid)) dedupByBId.set(bid, new Map());
      const accMap = dedupByBId.get(bid);
      const prevEntry = accMap.get(accKey);
      if (!prevEntry || shouldPreferPublishRecord(prevEntry.cr, cr, fmPub, '')) {
        accMap.set(accKey, { cr, task: taskObj });
      }
    }
  }

  const cTasksByBId = new Map();
  // 待发布任务排在前面，已发布/已取消置灰任务排在后面，一目了然
  for (const [bid, accMap] of dedupByBId.entries()) {
    const list = Array.from(accMap.values()).map((e) => e.task);
    list.sort((a, b) => {
      const doneA = a.isPublished || a.isCancelled ? 1 : 0;
      const doneB = b.isPublished || b.isCancelled ? 1 : 0;
      if (doneA !== doneB) return doneA - doneB;
      return a.accountName.localeCompare(b.accountName, 'zh-CN');
    });
    cTasksByBId.set(bid, list);
  }
  return cTasksByBId;
}

async function queryFeishuReviewQueue(params = {}) {
  const cfg = await loadFeishuConfig();
  if (!cfg.enabled) {
    return { ok: true, configured: false, pendingWorks: [], activeWork: null, summary: '尚未配置飞书多维表连接' };
  }
  if (!cfg.tables.works) {
    return {
      ok: true,
      configured: true,
      pendingWorks: [],
      activeWork: null,
      summary: '当前为单表模式（未绑定 B 内容运营表）',
    };
  }

  const explicitBId = String(params.bRecordId || '').trim();
  const cleanSlug = extractCleanWorkSlug(params.workSlug || params.videoPath || '');
  const projectHint = String(params.project || '').trim();
  const includePublishTasks = Boolean(params.includePublishTasks);

  const fmAcc = cfg.fieldMap.accounts;
  const fmWork = cfg.fieldMap.works;
  const fmPub = cfg.fieldMap.publishes;

  // 100% 纯只读查询（绝不在插件端代建 C 发布记录行，避免与飞书原生自动化并发撞车产生重复行！）
  let bRows = [];
  let cTasksByBId = null;
  if (includePublishTasks) {
    const snap = await fetchBaseTablesSnapshot(cfg, { forceRefresh: Boolean(params.forceRefresh) });
    bRows = snap.bRows;
    cTasksByBId = buildCTasksMapByBId(snap.z3Rows, snap.cRows, fmAcc, fmPub);
  } else {
    bRows = await fetchWorksOnlyRows(cfg, { forceRefresh: Boolean(params.forceRefresh) });
  }

  const allItems = [];
  for (const br of bRows) {
    const item = formatWorkReviewItem(br, fmWork, cTasksByBId);
    if (/废弃|B22/.test(item.status) && item.bRecordId !== explicitBId) continue;
    allItems.push(item);
  }

  // 待审队列：包含所有尚未审片通过的 B11待审核，以及已有本地作品目录的 B10制作中 作品
  const pendingWorks = allItems
    .filter((it) => !it.isApproved && (/B11|待审核/.test(it.status) || (/B10|制作中/.test(it.status) && Boolean(it.slug))))
    .sort((a, b) => {
      if (a.priority !== b.priority) return b.priority - a.priority;
      return (b.slug || b.title).localeCompare(a.slug || a.title, 'zh-CN', { numeric: true });
    });

  let activeWork = null;
  if (explicitBId) {
    activeWork = allItems.find((it) => it.bRecordId === explicitBId) || null;
  }
  if (!activeWork && cleanSlug) {
    activeWork = allItems.find((it) => it.slug && it.slug === cleanSlug) || null;
  }
  if (!activeWork && projectHint) {
    const pNorm = normalizeTitleKey(projectHint.replace(/^\d{8}_/, ''));
    if (pNorm.length >= 2) {
      activeWork =
        allItems.find((it) => {
          const tNorm = normalizeTitleKey(it.title);
          const sNorm = normalizeTitleKey(it.slug.replace(/^\d{8}_/, ''));
          return (tNorm && (tNorm.includes(pNorm) || pNorm.includes(tNorm))) || (sNorm && sNorm === pNorm);
        }) || null;
    }
  }

  return {
    ok: true,
    configured: true,
    tasksIncluded: includePublishTasks,
    activeWork,
    pendingWorks,
    totalPending: pendingWorks.length,
    summary:
      pendingWorks.length > 0
        ? `🎬 当前共 ${pendingWorks.length} 条待审作品`
        : '🎉 当前暂无 B11待审核 作品',
  };
}

async function approveWorkReviewInFeishu(payload = {}) {
  const cfg = await loadFeishuConfig();
  if (!cfg.enabled || !cfg.tables.works) {
    throw new Error('尚未配置飞书 B 内容运营表，请先在插件设置页连接飞书多维表');
  }

  const fmWork = cfg.fieldMap.works;
  const explicitBId = String(payload.bRecordId || '').trim();
  const cleanSlug = extractCleanWorkSlug(payload.workSlug || payload.videoPath || '');
  const projectHint = String(payload.project || '').trim();
  const approveLockKey = `approve_review|${cfg.baseToken}|${explicitBId || cleanSlug || normalizeTitleKey(projectHint)}`;

  return coalesceInflightWrite(approveLockKey, async () => {
    if (explicitBId) {
      const recentHit = recentApprovedWorksMap.get(`${cfg.baseToken}|${explicitBId}`);
      if (recentHit && Date.now() - recentHit.ts < RECENT_APPROVE_TTL_MS) {
        return { ...recentHit.res, alreadyApproved: true };
      }
    }

    const cacheAgeMs = Date.now() - Math.max(memWorksCache.ts || 0, memQueryCache.ts || 0);
    let bRows = await fetchWorksOnlyRows(cfg, { forceRefresh: cacheAgeMs > 2500 });
    const locateTargetBRow = (rows) => {
      let hit = null;
      if (explicitBId) {
        hit = rows.find((r) => r.record_id === explicitBId) || null;
      }
      if (!hit && cleanSlug) {
        hit = rows.find((r) => extractCleanWorkSlug(cellText(r.fields[fmWork.slug])) === cleanSlug) || null;
      }
      if (!hit && projectHint) {
        const pNorm = normalizeTitleKey(projectHint.replace(/^\d{8}_/, ''));
        if (pNorm.length >= 2) {
          hit = rows.find((r) => normalizeTitleKey(cellText(r.fields[fmWork.title])) === pNorm) || null;
        }
      }
      return hit;
    };

    let targetBRow = locateTargetBRow(bRows);
    if (!targetBRow && cacheAgeMs <= 2500) {
      bRows = await fetchWorksOnlyRows(cfg, { forceRefresh: true });
      targetBRow = locateTargetBRow(bRows);
    }
    if (!targetBRow) {
      throw new Error('未在飞书 B 内容运营表中定位到当前作品记录，请先从待审下拉框选择对应作品');
    }

    const targetBId = targetBRow.record_id;
    const recentByBId = recentApprovedWorksMap.get(`${cfg.baseToken}|${targetBId}`);
    if (recentByBId && Date.now() - recentByBId.ts < RECENT_APPROVE_TTL_MS) {
      return { ...recentByBId.res, alreadyApproved: true };
    }

    const workTitle = cellText(targetBRow.fields[fmWork.title]) || cleanSlug || targetBId;
    const workSlug = extractCleanWorkSlug(cellText(targetBRow.fields[fmWork.slug])) || cleanSlug;
    const curReviewState = formatWorkReviewItem(targetBRow, fmWork, null);

    const buildRemainingPending = (rows) =>
      rows
        .filter((br) => br.record_id !== targetBId)
        .map((br) => formatWorkReviewItem(br, fmWork, null))
        .filter((it) => !it.isApproved && (/B11|待审核/.test(it.status) || (/B10|制作中/.test(it.status) && Boolean(it.slug))))
        .sort((a, b) => {
          if (a.priority !== b.priority) return b.priority - a.priority;
          return (b.slug || b.title).localeCompare(a.slug || a.title, 'zh-CN', { numeric: true });
        });

    // 审片幂等防重闸门：若该作品已处于「B12等待发布 / B21已完成」或已填「审片通过时间」，直接零写入幂等返回，绝不二次触发自动化！
    if (curReviewState.isApproved) {
      const idempRes = {
        ok: true,
        approved: true,
        alreadyApproved: true,
        bRecordId: targetBId,
        title: workTitle,
        slug: workSlug,
        newStatus: curReviewState.status || cfg.statusValues?.workReady || 'B12等待发布至平台',
        approvedAtStr: curReviewState.approvedAt || formatMsLocalHM(Date.now()),
        cTasks: [],
        tasksLoaded: false,
        pendingWorks: buildRemainingPending(bRows),
        summary: `✅ 《${workTitle}》已完成审片通过（防重保护生效，未重复触发建单），可点「📥 获取发布任务」查看`,
      };
      recentApprovedWorksMap.set(`${cfg.baseToken}|${targetBId}`, { ts: Date.now(), res: idempRes });
      return idempRes;
    }

    // 优先走缓存表头，仅在尚未发现「审片通过时间」列时才请求一次表结构接口
    let workFieldsMeta = await getTableFieldsMeta(cfg, cfg.tables.works, { forceRefresh: false });
    let approvedCol = fmWork.approvedAt || '审片通过时间';
    if (!workFieldsMeta.some((f) => f.field_name === approvedCol)) {
      workFieldsMeta = await getTableFieldsMeta(cfg, cfg.tables.works, { forceRefresh: true });
    }
    if (!workFieldsMeta.some((f) => f.field_name === approvedCol)) {
      const altCol = workFieldsMeta.find((f) => /审片.*时间|审核.*时间/.test(f.field_name));
      if (altCol) {
        approvedCol = altCol.field_name;
      } else {
        try {
          await feishuApiRequest(cfg, 'POST', `/open-apis/bitable/v1/apps/${cfg.baseToken}/tables/${cfg.tables.works}/fields`, {
            body: {
              field_name: approvedCol,
              type: 5,
              property: { auto_fill: false, date_formatter: 'yyyy-MM-dd HH:mm' },
            },
          });
          workFieldsMeta = await getTableFieldsMeta(cfg, cfg.tables.works, { forceRefresh: true });
        } catch {
          // 若当前 Token 无建列权限则跳过建列
        }
      }
    }

    const nowMs = Date.now();
    const desiredStatus = cfg.statusValues?.workReady || 'B12等待发布至平台';
    const rawBUpdate = {
      [approvedCol]: nowMs,
      [fmWork.status]: desiredStatus,
    };
    await smartBatchUpdateRecord(cfg, cfg.tables.works, targetBId, workFieldsMeta, rawBUpdate);
    invalidateFeishuMemCache();

    const finalRes = {
      ok: true,
      approved: true,
      alreadyApproved: false,
      bRecordId: targetBId,
      title: workTitle,
      slug: workSlug,
      newStatus: desiredStatus,
      approvedAtStr: formatMsLocalHM(nowMs),
      cTasks: [],
      tasksLoaded: false,
      pendingWorks: buildRemainingPending(bRows),
      summary: `✅ 《${workTitle}》已同步审片通过！如需分发可点「📥 获取发布任务」`,
    };
    recentApprovedWorksMap.set(`${cfg.baseToken}|${targetBId}`, { ts: Date.now(), res: finalRes });
    return finalRes;
  });
}

// ==================== 核心业务 3：多端批量发布调度计划查询（B 表一键打开全部未发布平台） ====================
function classifyPublishTaskStatus(cStatus = '', publishedMs = null, nowMs = Date.now()) {
  const st = String(cStatus || '').trim();
  if (/取消|废弃|暂不发布|C23/.test(st)) return 'cancelled';
  if (/未通过|隐藏|限流|C22|C24/.test(st)) return 'abnormal';
  if ((publishedMs && publishedMs > nowMs) || /定时|C10等待定时/.test(st)) return 'scheduled';
  if (/C21|已发布|已完成/.test(st) || Boolean(publishedMs && publishedMs <= nowMs)) return 'published';
  return 'pending';
}

function listAvailablePlatformsForUI(customPlatforms = {}) {
  const list = BUILTIN_PLATFORM_REGISTRY.map((def) => {
    const custom = matchCustomPlatformMapping(customPlatforms, [def.cn, def.key, def.shortKey]);
    return {
      key: def.key,
      shortKey: def.shortKey,
      cn: def.cn,
      icon: def.icon,
      publishUrl: custom ? custom.url : def.publishUrl,
      imagePublishUrl: def.imagePublishUrl || '',
      isCustomOverride: Boolean(custom),
    };
  });
  const knownLower = new Set(
    BUILTIN_PLATFORM_REGISTRY.flatMap((d) => [d.key, d.shortKey, d.cn.toLowerCase(), ...d.keywords.map((k) => k.toLowerCase())])
  );
  for (const [k, v] of Object.entries(customPlatforms || {})) {
    const key = String(k || '').trim();
    const url = typeof v === 'string' ? v.trim() : String(v?.url || '').trim();
    if (!key || !isValidHttpUrl(url)) continue;
    if (knownLower.has(key.toLowerCase())) continue;
    list.push({
      key: `custom_${key.toLowerCase().replace(/[^\w\u4e00-\u9fa5]+/g, '_')}`,
      shortKey: key.toLowerCase(),
      cn: key,
      icon: '🧩',
      publishUrl: url,
      imagePublishUrl: '',
      isCustomOnly: true,
    });
  }
  return list;
}

function buildExplicitFallbackTasks(explicitSites = [], explicitAccounts = [], customPlatforms = {}, contentType = 'video') {
  const out = [];
  const seen = new Set();
  const addRaw = (rawText, isAccount) => {
    const clean = String(rawText || '').trim();
    if (!clean) return;
    if (clean.toLowerCase() === 'all' || clean === '四平台' || clean === '全平台') {
      for (const shortK of ['dy', 'wx', 'xhs', 'bili']) addRaw(shortK, false);
      return;
    }
    const resolved = resolvePlatformTarget({
      platformRaw: isAccount ? '' : clean,
      accountName: isAccount ? clean : '',
      customPlatforms,
      contentType,
    });
    const dedupKey = `${resolved.platformKey}|${isAccount ? clean : resolved.platformCn}`;
    if (seen.has(dedupKey)) return;
    seen.add(dedupKey);
    out.push({
      taskId: `explicit_${out.length + 1}`,
      cRecordId: '',
      cSerialNo: '',
      accountRecordId: '',
      accountName: isAccount ? clean : resolved.platformCn,
      platformRaw: isAccount ? '' : clean,
      platformKey: resolved.platformKey,
      shortKey: resolved.shortKey,
      platformCn: resolved.platformCn,
      icon: resolved.icon,
      publishUrl: resolved.publishUrl,
      urlSource: resolved.source,
      resolved: resolved.resolved,
      noWebPublish: Boolean(resolved.noWebPublish),
      unresolvedReason: resolved.reason || '',
      cStatus: '链接指定',
      category: 'pending',
      publishedAt: '',
      notes: '',
      defaultSelected: resolved.resolved && !resolved.noWebPublish,
      hasPlatformConflict: false,
    });
  };
  for (const a of explicitAccounts) addRaw(a, true);
  for (const s of explicitSites) addRaw(s, false);
  return out;
}

async function queryFeishuBatchPublishPlan(params = {}) {
  const cfg = await loadFeishuConfig();
  const explicitSites = Array.isArray(params.explicitSites)
    ? params.explicitSites.map((s) => String(s || '').trim()).filter(Boolean)
    : String(params.sites || '')
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
  const explicitAccounts = Array.isArray(params.explicitAccounts)
    ? params.explicitAccounts.map((s) => String(s || '').trim()).filter(Boolean)
    : String(params.accounts || '')
        .split(/[,，\n]+/)
        .map((s) => s.trim())
        .filter(Boolean);
  const contentTypeHint = String(params.contentType || 'video').trim() || 'video';
  const availablePlatforms = listAvailablePlatformsForUI(cfg.customPlatforms || {});

  if (!cfg.enabled) {
    const fallbackTasks = buildExplicitFallbackTasks(
      explicitSites,
      explicitAccounts,
      cfg.customPlatforms || {},
      contentTypeHint
    );
    const hasExplicit = fallbackTasks.length > 0;
    const anomalies = [
      {
        code: 'FEISHU_UNCONFIGURED',
        level: hasExplicit ? 'warn' : 'error',
        blocking: !hasExplicit || fallbackTasks.some((t) => !t.resolved),
        title: '尚未配置飞书多维表直连',
        detail: hasExplicit
          ? '已按链接参数列出目标平台；如需自动识别未发布任务与防撞同步，请先在插件设置页配置飞书连接。'
          : '无法从飞书查询该作品的待发布任务，请先在插件设置页连接飞书多维表，或在下方手动勾选要打开的平台。',
      },
    ];
    return {
      ok: true,
      configured: false,
      batchConfirmAlways: Boolean(cfg.batchConfirmAlways),
      batchMaxAutoTabs: cfg.batchMaxAutoTabs || 6,
      work: null,
      tasks: fallbackTasks,
      suggestedBrandAccounts: [],
      availablePlatforms,
      customPlatforms: cfg.customPlatforms || {},
      counts: {
        total: fallbackTasks.length,
        pending: fallbackTasks.length,
        abnormal: 0,
        scheduled: 0,
        published: 0,
        cancelled: 0,
        defaultSelected: fallbackTasks.filter((t) => t.defaultSelected).length,
      },
      anomalies,
      recommendedAction: 'manual_select',
    };
  }

  const explicitBId = String(params.bRecordId || '').trim();
  const cleanSlug = extractCleanWorkSlug(params.workSlug || params.dir || '');
  const projectHint = String(params.project || '').trim();

  const { z3Rows, bRows, cRows } = await fetchBaseTablesSnapshot(cfg, {
    forceRefresh: Boolean(params.forceRefresh),
  });
  const fmAcc = cfg.fieldMap.accounts;
  const fmWork = cfg.fieldMap.works;
  const fmPub = cfg.fieldMap.publishes;

  const z3ById = new Map();
  for (const ar of z3Rows) {
    z3ById.set(ar.record_id, ar);
  }

  // 1. 定位目标作品 (B 表)
  let targetBRow = null;
  if (explicitBId) {
    targetBRow = bRows.find((r) => r.record_id === explicitBId) || null;
  }
  if (!targetBRow && cleanSlug) {
    targetBRow = bRows.find((r) => extractCleanWorkSlug(cellText(r.fields[fmWork.slug])) === cleanSlug) || null;
  }
  if (!targetBRow && projectHint) {
    const pNorm = normalizeTitleKey(projectHint.replace(/^\d{8}_/, ''));
    if (pNorm.length >= 2) {
      targetBRow =
        bRows.find((r) => {
          const tNorm = normalizeTitleKey(cellText(r.fields[fmWork.title]));
          return tNorm && (tNorm === pNorm || tNorm.includes(pNorm) || pNorm.includes(tNorm));
        }) || null;
    }
  }

  const anomalies = [];
  const nowMs = Date.now();

  if (!targetBRow && cfg.schemaMode === 'multi_table' && bRows.length > 0) {
    const fallbackTasks = buildExplicitFallbackTasks(
      explicitSites,
      explicitAccounts,
      cfg.customPlatforms || {},
      contentTypeHint
    );
    anomalies.push({
      code: 'WORK_NOT_FOUND',
      level: 'error',
      blocking: true,
      title: '未在飞书「B 内容运营表」中定位到该作品',
      detail: `未能按 bid(${explicitBId || '空'}) / 目录(${cleanSlug || '空'}) / 选题(${projectHint || '空'}) 匹配到作品记录，请在下方手动选择要打开的平台。`,
    });
    return {
      ok: true,
      configured: true,
      batchConfirmAlways: Boolean(cfg.batchConfirmAlways),
      batchMaxAutoTabs: cfg.batchMaxAutoTabs || 6,
      work: null,
      tasks: fallbackTasks,
      suggestedBrandAccounts: [],
      availablePlatforms,
      customPlatforms: cfg.customPlatforms || {},
      counts: {
        total: fallbackTasks.length,
        pending: fallbackTasks.length,
        abnormal: 0,
        scheduled: 0,
        published: 0,
        cancelled: 0,
        defaultSelected: fallbackTasks.filter((t) => t.defaultSelected).length,
      },
      anomalies,
      recommendedAction: 'manual_select',
    };
  }

  const bf = targetBRow?.fields || {};
  const bRecordId = targetBRow?.record_id || explicitBId;
  const workTitle = cellText(bf[fmWork.title]) || projectHint || cleanSlug || bRecordId || '未命名作品';
  const workSlug = extractCleanWorkSlug(cellText(bf[fmWork.slug])) || cleanSlug;
  const workStatus = cellText(bf[fmWork.status]);
  const workBrand = cellText(bf[fmWork.brand]);
  const snapshotRaw = fmWork.packSnapshot ? cellText(bf[fmWork.packSnapshot]) : '';
  const fallbackTitle = fmWork.fallbackTitle ? cellText(bf[fmWork.fallbackTitle]) : '';
  const fallbackBody = fmWork.fallbackBody ? cellText(bf[fmWork.fallbackBody]) : '';
  const contentTypeRaw = cellText(bf['体裁/内容类型'] || bf['内容类型'] || '');
  const effectiveContentType =
    contentTypeHint === 'image_post' || (/图文/.test(contentTypeRaw) && !/视频/.test(contentTypeRaw))
      ? 'image_post'
      : 'video';

  const workInfo = {
    bRecordId,
    title: workTitle,
    slug: workSlug,
    status: workStatus,
    brand: workBrand,
    contentType: effectiveContentType,
    hasCloudPack: Boolean((snapshotRaw && snapshotRaw.startsWith('{')) || fallbackTitle || fallbackBody),
    hasSnapshotJson: Boolean(snapshotRaw && snapshotRaw.startsWith('{')),
  };

  if (/B22|废弃/.test(workStatus)) {
    anomalies.push({
      code: 'WORK_DISCARDED',
      level: 'error',
      blocking: true,
      title: `该作品状态为「${workStatus}」`,
      detail: '已废弃作品默认不会自动打开任何发布后台；如确需补发，请在下方手动勾选后点击打开。',
    });
  } else if (workStatus && !/B12|B21|等待发布|已完成/.test(workStatus)) {
    anomalies.push({
      code: 'WORK_NOT_APPROVED',
      level: 'warn',
      blocking: true,
      title: `该作品当前处于「${workStatus}」，尚未审片放行`,
      detail: '按运营规则需审片通过进入 B12 后再发布；如确认要提前打开发布页，请在下方手动勾选并点击打开。',
    });
  }

  // 2. 收集该作品关联的全部 C 表记录（遵循 1账号+1内容=唯一1条有效记录 去重）
  const dedupByAcc = new Map();
  for (const cr of cRows) {
    const cf = cr.fields || {};
    const bIds = cellLinkIds(cf[fmPub.workLink]);
    if (bRecordId) {
      if (!bIds.includes(bRecordId)) continue;
    } else if (cfg.schemaMode === 'multi_table') {
      continue;
    }
    const notes = fmPub.notes ? cellText(cf[fmPub.notes]) : '';
    if (/防重自动拦截/.test(notes)) continue;

    const accIds = cellLinkIds(cf[fmPub.accountLink]);
    const accRow = accIds[0] ? z3ById.get(accIds[0]) : null;
    const accName =
      (accRow && (cellText(accRow.fields[fmAcc.name]) || cellText(accRow.fields[fmAcc.nickname]))) ||
      cellText(cf[fmPub.accountText]) ||
      cellText(cf[fmPub.platformText]) ||
      '未指定账号';
    const accKey = accIds[0] || accName;
    const prev = dedupByAcc.get(accKey);
    if (!prev || shouldPreferPublishRecord(prev.cr, cr, fmPub, '')) {
      dedupByAcc.set(accKey, { cr, accRow, accId: accIds[0] || '', accName });
    }
  }

  const tasks = [];
  for (const { cr, accRow, accId, accName } of dedupByAcc.values()) {
    const cf = cr.fields || {};
    const cStatus = cellText(cf[fmPub.status]) || 'C00未发布';
    const cSerialNo = fmPub.serialNo ? cellText(cf[fmPub.serialNo]) : '';
    const pubMs = parseDateTimeMs(cf[fmPub.publishedAt]);
    const notes = fmPub.notes ? cellText(cf[fmPub.notes]) : '';
    const category = classifyPublishTaskStatus(cStatus, pubMs, nowMs);

    const platformRaw =
      (accRow && cellText(accRow.fields[fmAcc.platform])) ||
      (fmPub.platformText ? cellText(cf[fmPub.platformText]) : '') ||
      '';
    const z3PublishUrl = accRow && fmAcc.publishUrl ? cellText(accRow.fields[fmAcc.publishUrl]) : '';
    const resolved = resolvePlatformTarget({
      platformRaw,
      accountName: accName,
      z3PublishUrl,
      customPlatforms: cfg.customPlatforms || {},
      contentType: effectiveContentType,
    });

    tasks.push({
      taskId: cr.record_id,
      cRecordId: cr.record_id,
      cSerialNo,
      bRecordId,
      accountRecordId: accId,
      accountName: accName,
      platformRaw,
      platformKey: resolved.platformKey,
      shortKey: resolved.shortKey,
      platformCn: resolved.platformCn,
      icon: resolved.icon,
      publishUrl: resolved.publishUrl,
      urlSource: resolved.source,
      resolved: resolved.resolved,
      noWebPublish: Boolean(resolved.noWebPublish),
      unresolvedReason: resolved.reason || '',
      cStatus,
      category,
      publishedAt: pubMs ? formatMsLocalHM(pubMs) : '',
      notes,
      defaultSelected: false,
      hasPlatformConflict: false,
    });
  }

  // 若 URL 显式传入了 sites / accounts 且当前 C 表没有对应任务，也支持在无 C 任务时作为补充
  if (tasks.length === 0 && (explicitSites.length > 0 || explicitAccounts.length > 0)) {
    tasks.push(
      ...buildExplicitFallbackTasks(explicitSites, explicitAccounts, cfg.customPlatforms || {}, effectiveContentType)
    );
  }

  // 排序：pending -> abnormal -> scheduled -> published -> cancelled，同类按内置平台顺序排
  const catRank = { pending: 0, abnormal: 1, scheduled: 2, published: 3, cancelled: 4 };
  const platRank = new Map(BUILTIN_PLATFORM_REGISTRY.map((p, idx) => [p.key, idx]));
  tasks.sort((a, b) => {
    const ca = catRank[a.category] ?? 9;
    const cb = catRank[b.category] ?? 9;
    if (ca !== cb) return ca - cb;
    const pa = platRank.has(a.platformKey) ? platRank.get(a.platformKey) : 99;
    const pb = platRank.has(b.platformKey) ? platRank.get(b.platformKey) : 99;
    if (pa !== pb) return pa - pb;
    return a.accountName.localeCompare(b.accountName, 'zh-CN');
  });

  // 计算默认勾选状态与同平台多账号冲突检测
  const pendingTasks = tasks.filter((t) => t.category === 'pending');
  const abnormalTasks = tasks.filter((t) => t.category === 'abnormal');
  const seenPendingPlat = new Map();
  const duplicatePlatNames = new Set();
  const unresolvedPending = [];
  const noWebPending = [];

  for (const t of pendingTasks) {
    if (t.noWebPublish) {
      noWebPending.push(t);
      t.defaultSelected = false;
      continue;
    }
    if (!t.resolved) {
      unresolvedPending.push(t);
      t.defaultSelected = false;
      continue;
    }
    const prevCount = seenPendingPlat.get(t.platformKey) || 0;
    seenPendingPlat.set(t.platformKey, prevCount + 1);
    if (prevCount >= 1) {
      t.hasPlatformConflict = true;
      t.defaultSelected = false;
      duplicatePlatNames.add(t.platformCn);
    } else {
      t.defaultSelected = true;
    }
  }
  // 把同平台多号的第一个也标出提示（但不取消它的默认勾选，方便用户分批先发第一批）
  if (duplicatePlatNames.size > 0) {
    for (const t of pendingTasks) {
      if ((seenPendingPlat.get(t.platformKey) || 0) > 1) {
        t.hasPlatformConflict = true;
      }
    }
  }

  // 品牌下可推荐的运营中账号（用于无 C 任务时快速勾选）
  const suggestedBrandAccounts = [];
  if (workBrand && z3Rows.length > 0) {
    for (const ar of z3Rows) {
      const af = ar.fields || {};
      const br = cellText(af[fmAcc.brand]);
      const st = cellText(af[fmAcc.status]);
      if (br !== workBrand) continue;
      if (st && !/运营中|启用|正常|Z310/i.test(st)) continue;
      const accName = cellText(af[fmAcc.name]) || cellText(af[fmAcc.nickname]) || ar.record_id;
      const platRaw = cellText(af[fmAcc.platform]);
      const z3Url = fmAcc.publishUrl ? cellText(af[fmAcc.publishUrl]) : '';
      const res = resolvePlatformTarget({
        platformRaw: platRaw,
        accountName: accName,
        z3PublishUrl: z3Url,
        customPlatforms: cfg.customPlatforms || {},
        contentType: effectiveContentType,
      });
      if (res.noWebPublish) continue;
      suggestedBrandAccounts.push({
        accountRecordId: ar.record_id,
        accountName: accName,
        platformKey: res.platformKey,
        platformCn: res.platformCn,
        icon: res.icon,
        publishUrl: res.publishUrl,
        resolved: res.resolved,
      });
    }
  }

  const defaultSelectedCount = tasks.filter((t) => t.defaultSelected).length;

  if (unresolvedPending.length > 0) {
    anomalies.push({
      code: 'UNRESOLVED_PLATFORM',
      level: 'error',
      blocking: true,
      title: `有 ${unresolvedPending.length} 个待发布任务未识别到发布页链接`,
      detail: `涉及账号：${unresolvedPending.map((t) => t.accountName).join('、')}。请在下方选择已有平台或输入发布页 URL（可一键记住供后续自动识别）。`,
    });
  }

  if (noWebPending.length > 0) {
    anomalies.push({
      code: 'NO_WEB_PUBLISH_SKIPPED',
      level: 'info',
      blocking: false,
      title: `已自动跳过 ${noWebPending.length} 个非 PC 网页渠道`,
      detail: `账号：${noWebPending.map((t) => t.accountName).join('、')}（无 PC 发布后台）。`,
    });
  }

  if (duplicatePlatNames.size > 0) {
    anomalies.push({
      code: 'DUPLICATE_PLATFORM_ACCOUNTS',
      level: 'warn',
      blocking: true,
      title: `检测到同平台多账号待发（${Array.from(duplicatePlatNames).join('、')}）`,
      detail: '浏览器同一站点共享登录态，同时打开容易串号；已默认勾选每平台第 1 个账号，请确认或分批打开。',
    });
  }

  if (abnormalTasks.length > 0) {
    anomalies.push({
      code: 'ABNORMAL_TASKS_PRESENT',
      level: 'warn',
      blocking: true,
      title: `有 ${abnormalTasks.length} 个任务处于审核未通过 / 发布隐藏状态`,
      detail: `涉及：${abnormalTasks.map((t) => `${t.accountName}(${t.cStatus})`).join('、')}。可在下方按需勾选一并打开处理。`,
    });
  }

  if (defaultSelectedCount === 0) {
    const allPublished = tasks.length > 0 && tasks.every((t) => t.category === 'published' || t.category === 'scheduled' || t.category === 'cancelled');
    anomalies.push({
      code: 'NO_PENDING_TASKS',
      level: allPublished ? 'info' : 'warn',
      blocking: true,
      title: allPublished ? '该作品的所有渠道任务均已发布或已定时' : '暂未找到可直接打开的待发布任务',
      detail: allPublished
        ? '如需补发或重新编辑，可在下方展开历史任务勾选打开。'
        : tasks.length === 0
          ? '当前作品下尚未生成 C 发布记录任务（请确认是否已在飞书点「✅ 审片通过·生成待发」），也可直接在下方手动勾选平台打开。'
          : '请先处理上方未识别平台或手动勾选下方任务后再打开。',
    });
  }

  const maxAutoTabs = cfg.batchMaxAutoTabs || 6;
  if (defaultSelectedCount > maxAutoTabs) {
    anomalies.push({
      code: 'TOO_MANY_TABS',
      level: 'warn',
      blocking: true,
      title: `待打开平台数（${defaultSelectedCount} 个）超过自动打开上限（${maxAutoTabs} 个）`,
      detail: '为防止浏览器瞬间弹出过多标签页卡顿，已暂停自动跳转，请勾选本次要打开的平台。',
    });
  }

  const hasBlockingAnomaly = anomalies.some((a) => a.blocking);
  const recommendedAction =
    !hasBlockingAnomaly && defaultSelectedCount > 0 && !cfg.batchConfirmAlways ? 'auto_open' : 'manual_select';

  return {
    ok: true,
    configured: true,
    batchConfirmAlways: Boolean(cfg.batchConfirmAlways),
    batchMaxAutoTabs: maxAutoTabs,
    work: workInfo,
    tasks,
    suggestedBrandAccounts,
    availablePlatforms,
    customPlatforms: cfg.customPlatforms || {},
    counts: {
      total: tasks.length,
      pending: pendingTasks.length,
      abnormal: abnormalTasks.length,
      scheduled: tasks.filter((t) => t.category === 'scheduled').length,
      published: tasks.filter((t) => t.category === 'published').length,
      cancelled: tasks.filter((t) => t.category === 'cancelled').length,
      defaultSelected: defaultSelectedCount,
    },
    anomalies,
    recommendedAction,
  };
}

async function saveCustomPlatformMapping({ key = '', url = '' } = {}) {
  const cleanKey = String(key || '').trim();
  const cleanUrl = String(url || '').trim();
  if (!cleanKey) throw new Error('平台名称或关键词不能为空');
  if (!isValidHttpUrl(cleanUrl)) throw new Error('发布页链接必须以 http:// 或 https:// 开头');
  const cfg = await loadFeishuConfig();
  const nextPlatforms = { ...(cfg.customPlatforms || {}), [cleanKey]: cleanUrl };
  const saved = await saveFeishuConfig({ ...cfg, customPlatforms: nextPlatforms });
  return { ok: true, key: cleanKey, url: cleanUrl, customPlatforms: saved.customPlatforms };
}

self.PPFFeishuClient = {
  BUILTIN_PLATFORM_REGISTRY,
  loadFeishuConfig,
  saveFeishuConfig,
  exportFeishuConfigCode,
  importFeishuConfigCode,
  discoverAndSaveSchema,
  ensurePackSnapshotColumn,
  queryFeishuPublishContext,
  syncPrePublishToFeishu,
  queryFeishuReviewQueue,
  approveWorkReviewInFeishu,
  queryFeishuBatchPublishPlan,
  saveCustomPlatformMapping,
  resolvePlatformTarget,
  classifyPublishTaskStatus,
  listAvailablePlatformsForUI,
  buildCTasksMapByBId,
  extractCleanWorkSlug,
  buildSafeWriteFields,
  buildSafeV3WriteFields,
  smartBatchUpdateRecord,
  smartBatchCreateRecord,
  matchAccountRecord,
  normalizePlatformCn,
  platformMatches,
  evaluateScheduleConflicts,
};
