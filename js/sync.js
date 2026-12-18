/* GitHub 传输层：把私有仓库当作行程数据库（Contents API）。
 * 文件布局：trips/<id>.json。更新必须带文件当前 sha，不匹配即冲突（409/422）。
 */

const CFG_KEY = 'trip-planner-cloud-cfg';
export const DEFAULT_REPO = 'Lemonade68/trip-data';

export class CloudError extends Error {
  constructor(kind, message, status) {
    super(message);
    this.kind = kind; // network | auth | notfound | conflict | rate | other
    this.status = status || 0;
  }
}

export function loadCloudConfig() {
  try {
    const o = JSON.parse(localStorage.getItem(CFG_KEY) || 'null');
    if (o && o.repo && o.token && o.enabled !== false) {
      return {
        repo: String(o.repo).trim(),
        token: String(o.token).trim(),
        nickname: String(o.nickname || '').trim(),
        enabled: true,
      };
    }
  } catch {
    // ignore corrupted config
  }
  return null;
}

export function readRawCloudConfig() {
  try {
    return JSON.parse(localStorage.getItem(CFG_KEY) || 'null');
  } catch {
    return null;
  }
}

export function saveCloudConfig(cfg) {
  localStorage.setItem(
    CFG_KEY,
    JSON.stringify({
      repo: String(cfg.repo || '').trim(),
      token: String(cfg.token || '').trim(),
      nickname: String(cfg.nickname || '').trim(),
      enabled: cfg.enabled !== false,
    })
  );
}

export function clearCloudConfig() {
  localStorage.removeItem(CFG_KEY);
}

export function utf8ToB64(str) {
  const bytes = new TextEncoder().encode(str);
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

export function b64ToUtf8(b64) {
  const bin = atob(String(b64).replace(/\s/g, ''));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder('utf-8').decode(bytes);
}

async function gh(cfg, method, path, body) {
  let res;
  try {
    res = await fetch(`https://api.github.com/repos/${cfg.repo}${path}`, {
      method,
      headers: Object.assign(
        {
          Authorization: `Bearer ${cfg.token}`,
          Accept: 'application/vnd.github+json',
        },
        body ? { 'Content-Type': 'application/json' } : {}
      ),
      body: body ? JSON.stringify(body) : undefined,
      // 每次向服务器确认（命中 ETag 时返回 304，不占用请求额度）
      cache: 'no-cache',
    });
  } catch (err) {
    throw new CloudError('network', '网络不可用或无法连接 GitHub', 0);
  }
  if (res.ok) return res;
  let detail = '';
  try {
    const d = await res.json();
    detail = d && d.message ? d.message : '';
  } catch {
    // ignore
  }
  if (res.status === 401) throw new CloudError('auth', `Token 无效或已过期（${detail}）`, 401);
  if (res.status === 403 || res.status === 429) {
    const remaining = res.headers.get('x-ratelimit-remaining');
    if (remaining === '0' || /rate limit/i.test(detail)) {
      throw new CloudError('rate', '请求太频繁，已触发 GitHub 频率限制，请稍后再试', res.status);
    }
    throw new CloudError('auth', `没有权限（${detail || '请检查 Token 是否有 Contents 读写权限'}）`, res.status);
  }
  if (res.status === 404) {
    const msg =
      !detail || detail === 'Not Found'
        ? '未找到仓库或文件（请核对 GitHub 地址栏中的真实用户名/仓库名，以及 Token 是否勾选该仓库）'
        : detail;
    throw new CloudError('notfound', msg, 404);
  }
  if (res.status === 409 || res.status === 422) throw new CloudError('conflict', detail || '版本冲突', res.status);
  throw new CloudError('other', `GitHub 返回 ${res.status}：${detail}`, res.status);
}

function encPath(path) {
  return path.split('/').map(encodeURIComponent).join('/');
}

/** 读取文件。不存在返回 null；存在返回 { sha, json } */
export async function cloudGetFile(cfg, path, ref) {
  try {
    const res = await gh(cfg, 'GET', `/contents/${encPath(path)}${ref ? `?ref=${encodeURIComponent(ref)}` : ''}`);
    const data = await res.json();
    if (Array.isArray(data) || !data.content) {
      throw new CloudError('other', '读取到的不是文件', 0);
    }
    return { sha: data.sha, json: JSON.parse(b64ToUtf8(data.content)) };
  } catch (err) {
    if (err instanceof CloudError && err.kind === 'notfound' && err.status === 404 && !ref) {
      // 区分“仓库/授权错误”和“文件不存在”：文件不存在时 message 为 Not Found
      return null;
    }
    throw err;
  }
}

/** 创建或更新文件。sha 为空表示新建。返回新的 sha */
export async function cloudPutFile(cfg, path, obj, sha, message) {
  const body = {
    message: message || 'update',
    content: utf8ToB64(JSON.stringify(obj, null, 2) + '\n'),
  };
  if (sha) body.sha = sha;
  const res = await gh(cfg, 'PUT', `/contents/${encPath(path)}`, body);
  const data = await res.json();
  return data.content.sha;
}

export async function cloudDeleteFile(cfg, path, sha, message) {
  await gh(cfg, 'DELETE', `/contents/${encPath(path)}`, { message: message || 'delete', sha });
}

/** 列出目录下的文件名；目录不存在返回 [] */
export async function cloudListDir(cfg, dir) {
  try {
    const res = await gh(cfg, 'GET', `/contents/${encPath(dir)}`);
    const data = await res.json();
    return Array.isArray(data) ? data.filter((x) => x.type === 'file').map((x) => x.name) : [];
  } catch (err) {
    if (err instanceof CloudError && err.kind === 'notfound') return [];
    throw err;
  }
}

/** 某文件的最近提交记录 */
export async function cloudHistory(cfg, path, n) {
  const res = await gh(cfg, 'GET', `/commits?path=${encodeURIComponent(path)}&per_page=${n || 15}`);
  const list = await res.json();
  return list.map((c) => ({
    sha: c.sha,
    message: (c.commit && c.commit.message) || '',
    date: (c.commit && c.commit.author && c.commit.author.date) || '',
  }));
}

/** 测试连接：返回 { ok, private, message } */
export async function cloudTest(cfg) {
  const res = await gh(cfg, 'GET', '');
  const data = await res.json();
  return { ok: true, private: data.private !== false, fullName: data.full_name || cfg.repo };
}
