'use strict';

/**
 * 接口调试核心纯逻辑：
 * - 解析 cURL（Bash 与 Windows CMD / PowerShell）
 * - URL 与 Query Params 双向同步
 * - 生成 cURL (Bash / CMD) 与 Fetch 代码
 * - 构建实际请求快照
 */
const ApiTesterCore = (() => {
  const METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'HEAD', 'OPTIONS'];

  /**
   * 检测 cURL 文本是否为 Windows CMD 风格。
   * Chrome/Edge "Copy as cURL (cmd)" 通常带有 `^` 续行符、`^"`、`^&`、`^^` 或 `curl.exe`。
   * @param {string} raw
   * @returns {'cmd' | 'bash'}
   */
  function detectCurlDialect(raw) {
    const text = String(raw || '');
    if (/\^[ \t]*\r?\n/.test(text)) return 'cmd';
    if (/\^["&|<>%^!]/.test(text)) return 'cmd';
    if (/^\s*curl\.exe\b/i.test(text)) return 'cmd';
    return 'bash';
  }

  /**
   * 解码 Bash ANSI-C 字符串 $'...'
   * @param {string} content
   * @returns {string}
   */
  function decodeAnsiC(content) {
    let out = '';
    for (let i = 0; i < content.length; i++) {
      const ch = content[i];
      if (ch !== '\\' || i + 1 >= content.length) {
        out += ch;
        continue;
      }
      const next = content[++i];
      switch (next) {
        case 'n': out += '\n'; break;
        case 'r': out += '\r'; break;
        case 't': out += '\t'; break;
        case 'b': out += '\b'; break;
        case 'f': out += '\f'; break;
        case 'v': out += '\v'; break;
        case '\\': out += '\\'; break;
        case "'": out += "'"; break;
        case '"': out += '"'; break;
        case 'x': {
          const hex = content.slice(i + 1, i + 3);
          if (/^[0-9a-fA-F]{1,2}$/.test(hex)) {
            out += String.fromCharCode(parseInt(hex, 16));
            i += hex.length;
          } else {
            out += '\\x';
          }
          break;
        }
        case 'u': {
          const hex = content.slice(i + 1, i + 5);
          if (/^[0-9a-fA-F]{4}$/.test(hex)) {
            out += String.fromCharCode(parseInt(hex, 16));
            i += 4;
          } else {
            out += '\\u';
          }
          break;
        }
        default:
          out += '\\' + next;
      }
    }
    return out;
  }

  /**
   * 按 Bash 词法规则分词。
   * @param {string} raw
   * @returns {string[]}
   */
  function tokenizeBash(raw) {
    // 合并反斜杠续行
    const text = String(raw || '').replace(/\\\r?\n/g, '');
    const tokens = [];
    let current = '';
    let hasToken = false;
    let i = 0;

    while (i < text.length) {
      const ch = text[i];

      if (/\s/.test(ch)) {
        if (hasToken) {
          tokens.push(current);
          current = '';
          hasToken = false;
        }
        i++;
        continue;
      }

      // ANSI-C 引用 $'...'
      if (ch === '$' && text[i + 1] === "'") {
        hasToken = true;
        i += 2;
        let buf = '';
        while (i < text.length) {
          if (text[i] === '\\' && i + 1 < text.length) {
            buf += text[i] + text[i + 1];
            i += 2;
            continue;
          }
          if (text[i] === "'") {
            i++;
            break;
          }
          buf += text[i++];
        }
        current += decodeAnsiC(buf);
        continue;
      }

      // 单引号：原样保留，无转义
      if (ch === "'") {
        hasToken = true;
        i++;
        while (i < text.length && text[i] !== "'") {
          current += text[i++];
        }
        if (i < text.length && text[i] === "'") i++;
        continue;
      }

      // 双引号：仅对 \" \\ \$ \` 转义
      if (ch === '"') {
        hasToken = true;
        i++;
        while (i < text.length && text[i] !== '"') {
          if (text[i] === '\\' && i + 1 < text.length && /["\\$`]/.test(text[i + 1])) {
            current += text[i + 1];
            i += 2;
          } else {
            current += text[i++];
          }
        }
        if (i < text.length && text[i] === '"') i++;
        continue;
      }

      // 非引号内的反斜杠转义
      if (ch === '\\' && i + 1 < text.length) {
        hasToken = true;
        current += text[i + 1];
        i += 2;
        continue;
      }

      hasToken = true;
      current += ch;
      i++;
    }

    if (hasToken) tokens.push(current);
    return tokens;
  }

  /**
   * 按 Windows CMD 词法规则分词。
   * 兼容两类常见 Windows cURL 格式：
   * 1. Chrome/Edge "Copy as cURL (cmd)"：参数用 `^"...^"` 包裹，内部双引号为 `^\^"`，特殊字符带 `^` 前缀（如 `^{`、`^&`、`^^`）
   * 2. 标准 CMD / PowerShell / Postman 导出：参数用 `"..."` 包裹，内部双引号为 `\"` 或 `^"`
   * @param {string} raw
   * @returns {string[]}
   */
  function tokenizeCmd(raw) {
    // 合并 CMD 续行：行尾 `^` + 换行。Chrome 导出多行 JSON 时会出现 `^\n\n` 代表实际换行。
    const normalized = String(raw || '')
      .replace(/\r\n/g, '\n')
      .replace(/\^[ \t]*\n\n/g, '\n')
      .replace(/\^[ \t]*\n/g, '');

    const tokens = [];
    let current = '';
    let hasToken = false;
    let i = 0;

    while (i < normalized.length) {
      const ch = normalized[i];

      if (ch === ' ' || ch === '\t' || ch === '\n') {
        if (hasToken) {
          tokens.push(current);
          current = '';
          hasToken = false;
        }
        i++;
        continue;
      }

      // Chrome DevTools Copy as cURL (cmd): ^"...^"
      if (ch === '^' && normalized[i + 1] === '"') {
        hasToken = true;
        i += 2;
        while (i < normalized.length) {
          const c = normalized[i];
          if (c === '^' && normalized[i + 1] === '\\' && normalized[i + 2] === '^' && normalized[i + 3] === '"') {
            current += '"';
            i += 4;
            continue;
          }
          if (c === '\\' && normalized[i + 1] === '^' && normalized[i + 2] === '"') {
            current += '"';
            i += 3;
            continue;
          }
          if (c === '\\' && normalized[i + 1] === '"') {
            current += '"';
            i += 2;
            continue;
          }
          if (c === '^' && normalized[i + 1] === '"') {
            i += 2;
            break;
          }
          if (c === '^' && i + 1 < normalized.length) {
            current += normalized[i + 1];
            i += 2;
            continue;
          }
          current += c;
          i++;
        }
        continue;
      }

      // 标准双引号参数 "..."
      if (ch === '"') {
        hasToken = true;
        i++;
        while (i < normalized.length) {
          const c = normalized[i];
          if (c === '^' && normalized[i + 1] === '\\' && normalized[i + 2] === '^' && normalized[i + 3] === '"') {
            current += '"';
            i += 4;
            continue;
          }
          if (c === '^' && normalized[i + 1] === '"') {
            current += '"';
            i += 2;
            continue;
          }
          if (c === '\\' && normalized[i + 1] === '"') {
            current += '"';
            i += 2;
            continue;
          }
          if (c === '^' && i + 1 < normalized.length && /[\^&|<>%!\\]/.test(normalized[i + 1])) {
            current += normalized[i + 1];
            i += 2;
            continue;
          }
          if (c === '"') {
            i++;
            break;
          }
          current += c;
          i++;
        }
        continue;
      }

      // 引号外 caret 转义
      if (ch === '^' && i + 1 < normalized.length) {
        hasToken = true;
        current += normalized[i + 1];
        i += 2;
        continue;
      }

      hasToken = true;
      current += ch;
      i++;
    }

    if (hasToken) tokens.push(current);
    return tokens;
  }

  /**
   * 解析 Cookie 字符串 `a=1; b=2` 为对象数组。
   * @param {string} cookieStr
   * @returns {Array<{enabled: boolean, key: string, value: string, desc: string}>}
   */
  function parseCookieString(cookieStr) {
    const list = [];
    for (const part of String(cookieStr || '').split(';')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) {
        list.push({ enabled: true, key: trimmed, value: '', desc: '' });
      } else {
        list.push({
          enabled: true,
          key: trimmed.slice(0, eq).trim(),
          value: trimmed.slice(eq + 1).trim(),
          desc: ''
        });
      }
    }
    return list;
  }

  /**
   * 解析 URL 中的 Query 参数，返回去除 query 后的 baseUrl、hash 与 params 数组。
   * @param {string} rawUrl
   */
  function parseQueryParams(rawUrl) {
    const text = String(rawUrl || '').trim();
    if (!text) return { baseUrl: '', hash: '', params: [] };

    const hashIdx = text.indexOf('#');
    const hash = hashIdx >= 0 ? text.slice(hashIdx) : '';
    const withoutHash = hashIdx >= 0 ? text.slice(0, hashIdx) : text;

    const qIdx = withoutHash.indexOf('?');
    if (qIdx === -1) {
      return { baseUrl: withoutHash, hash, params: [] };
    }

    const baseUrl = withoutHash.slice(0, qIdx);
    const queryStr = withoutHash.slice(qIdx + 1);
    const params = [];

    if (queryStr) {
      for (const pair of queryStr.split('&')) {
        if (!pair) continue;
        const eq = pair.indexOf('=');
        const rawKey = eq === -1 ? pair : pair.slice(0, eq);
        const rawVal = eq === -1 ? '' : pair.slice(eq + 1);
        params.push({
          enabled: true,
          key: safeDecodeURIComponent(rawKey),
          value: safeDecodeURIComponent(rawVal),
          desc: ''
        });
      }
    }

    return { baseUrl, hash, params };
  }

  function safeDecodeURIComponent(str) {
    try {
      return decodeURIComponent(String(str).replace(/\+/g, ' '));
    } catch {
      return String(str);
    }
  }

  /**
   * 根据基础 URL 和 params 数组拼接完整 URL。
   * @param {string} rawUrl
   * @param {Array<{enabled?: boolean, key: string, value: string}>} params
   */
  function buildUrlWithParams(rawUrl, params) {
    const { baseUrl, hash } = parseQueryParams(rawUrl);
    if (!baseUrl) return '';
    const active = (params || []).filter(p => p && p.enabled !== false && String(p.key || '').trim() !== '');
    if (!active.length) return baseUrl + hash;
    const query = active
      .map(p => `${encodeURIComponent(p.key)}=${encodeURIComponent(p.value ?? '')}`)
      .join('&');
    return `${baseUrl}?${query}${hash}`;
  }

  /**
   * 从内容与 Content-Type 推断 Body 类型。
   */
  function inferBodyType(contentType, bodyText) {
    const ct = String(contentType || '').toLowerCase();
    if (ct.includes('application/json') || ct.includes('+json')) return 'json';
    if (ct.includes('application/x-www-form-urlencoded')) return 'urlencoded';
    if (ct.includes('multipart/form-data')) return 'form-data';
    if (ct.includes('xml')) return 'xml';

    const trimmed = String(bodyText || '').trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        JSON.parse(trimmed);
        return 'json';
      } catch {
        // 不是合法 JSON，按 text 处理
      }
    }
    if (trimmed.startsWith('<') && trimmed.endsWith('>')) return 'xml';
    return 'text';
  }

  /**
   * 解析 `a=1&b=2` 形式的 urlencoded 表单为键值对数组。
   */
  function parseUrlEncoded(bodyText) {
    const list = [];
    for (const pair of String(bodyText || '').split('&')) {
      if (!pair) continue;
      const eq = pair.indexOf('=');
      if (eq === -1) {
        list.push({ enabled: true, key: safeDecodeURIComponent(pair), value: '', desc: '' });
      } else {
        list.push({
          enabled: true,
          key: safeDecodeURIComponent(pair.slice(0, eq)),
          value: safeDecodeURIComponent(pair.slice(eq + 1)),
          desc: ''
        });
      }
    }
    return list;
  }

  /**
   * 解析 cURL 命令（支持 Bash 与 Windows CMD）。
   * @param {string} rawInput
   * @param {{ dialect?: 'auto' | 'bash' | 'cmd' }} [options]
   */
  function parseCurl(rawInput, options = {}) {
    const trimmed = String(rawInput || '').trim();
    if (!trimmed) {
      throw new Error('请输入 cURL 命令内容');
    }

    const dialect = options.dialect && options.dialect !== 'auto'
      ? options.dialect
      : detectCurlDialect(trimmed);

    const tokens = dialect === 'cmd' ? tokenizeCmd(trimmed) : tokenizeBash(trimmed);
    if (!tokens.length) {
      throw new Error('未能解析出有效的 cURL 参数');
    }

    let index = 0;
    const first = tokens[0].toLowerCase();
    if (first === 'curl' || first === 'curl.exe') {
      index = 1;
    } else {
      throw new Error('输入内容不是以 curl 或 curl.exe 开头的命令');
    }

    let method = '';
    let url = '';
    const headers = [];
    const cookies = [];
    const dataParts = [];
    const formData = [];
    let forceGet = false;
    let isJsonFlag = false;
    let auth = { type: 'none', token: '', username: '', password: '', apiKeyName: '', apiKeyValue: '', apiKeyIn: 'header' };
    let timeoutMs = null;
    let followRedirects = true;

    const readNext = (flag) => {
      if (index + 1 >= tokens.length) {
        throw new Error(`选项 ${flag} 缺少参数值`);
      }
      return tokens[++index];
    };

    const pushHeader = (rawHeader) => {
      const colon = rawHeader.indexOf(':');
      if (colon === -1) return;
      const key = rawHeader.slice(0, colon).trim();
      const value = rawHeader.slice(colon + 1).trim();
      if (!key) return;

      if (key.toLowerCase() === 'cookie') {
        cookies.push(...parseCookieString(value));
        return;
      }

      headers.push({ enabled: true, key, value, desc: '' });
    };

    const pushFormItem = (rawForm) => {
      const eq = rawForm.indexOf('=');
      if (eq === -1) {
        formData.push({ enabled: true, key: rawForm, value: '', type: 'text', desc: '' });
        return;
      }
      const key = rawForm.slice(0, eq);
      const val = rawForm.slice(eq + 1);
      if (val.startsWith('@')) {
        formData.push({ enabled: true, key, value: val.slice(1), type: 'file', desc: '' });
      } else {
        formData.push({ enabled: true, key, value: val, type: 'text', desc: '' });
      }
    };

    for (; index < tokens.length; index++) {
      let token = tokens[index];

      // 拆解 `--flag=value` 形式
      let inlineVal = null;
      if (token.startsWith('--') && token.includes('=')) {
        const eq = token.indexOf('=');
        inlineVal = token.slice(eq + 1);
        token = token.slice(0, eq);
      }

      // 拆解紧凑短参数，如 -XPOST / -H"Key: Val" / -d'{}'
      if (token.length > 2 && token[0] === '-' && token[1] !== '-') {
        const shortFlag = token.slice(0, 2);
        const rest = token.slice(2);
        if (['-X', '-H', '-d', '-F', '-b', '-u', '-A', '-e', '-m'].includes(shortFlag)) {
          token = shortFlag;
          inlineVal = rest;
        } else if (/^-[sSLkiGvI]+$/.test(token)) {
          // 组合布尔短选项，例如 -sSL
          if (token.includes('G')) forceGet = true;
          if (token.includes('I') && !method) method = 'HEAD';
          if (token.includes('L')) followRedirects = true;
          continue;
        }
      }

      const takeVal = (flag) => (inlineVal !== null ? inlineVal : readNext(flag));

      switch (token) {
        case '-X':
        case '--request':
          method = takeVal(token).toUpperCase();
          break;
        case '--url':
          url = takeVal(token);
          break;
        case '-H':
        case '--header':
          pushHeader(takeVal(token));
          break;
        case '-b':
        case '--cookie':
          cookies.push(...parseCookieString(takeVal(token)));
          break;
        case '-A':
        case '--user-agent':
          headers.push({ enabled: true, key: 'User-Agent', value: takeVal(token), desc: '' });
          break;
        case '-e':
        case '--referer':
          headers.push({ enabled: true, key: 'Referer', value: takeVal(token), desc: '' });
          break;
        case '-u':
        case '--user': {
          const cred = takeVal(token);
          const sep = cred.indexOf(':');
          auth = {
            ...auth,
            type: 'basic',
            username: sep === -1 ? cred : cred.slice(0, sep),
            password: sep === -1 ? '' : cred.slice(sep + 1)
          };
          break;
        }
        case '-d':
        case '--data':
        case '--data-raw':
        case '--data-binary':
        case '--data-ascii':
        case '--data-urlencode':
          dataParts.push(takeVal(token));
          break;
        case '--json':
          isJsonFlag = true;
          dataParts.push(takeVal(token));
          break;
        case '-F':
        case '--form':
        case '--form-string':
          pushFormItem(takeVal(token));
          break;
        case '-G':
        case '--get':
          forceGet = true;
          break;
        case '-I':
        case '--head':
          if (!method) method = 'HEAD';
          break;
        case '-L':
        case '--location':
          followRedirects = true;
          break;
        case '-m':
        case '--max-time': {
          const sec = Number(takeVal(token));
          if (Number.isFinite(sec) && sec > 0) timeoutMs = Math.round(sec * 1000);
          break;
        }
        // 常见无参标志，安全忽略
        case '-k':
        case '--insecure':
        case '-i':
        case '--include':
        case '-s':
        case '--silent':
        case '-S':
        case '--show-error':
        case '-v':
        case '--verbose':
        case '--compressed':
        case '--http1.1':
        case '--http2':
        case '-N':
        case '--no-buffer':
        case '--globoff':
        case '-g':
          break;
        // 常见带参但不参与浏览器请求构造的标志，跳过其参数值
        case '-o':
        case '--output':
        case '-x':
        case '--proxy':
        case '--connect-timeout':
        case '--resolve':
        case '--cert':
        case '--key':
        case '--cacert':
        case '--cookie-jar':
        case '-c':
          takeVal(token);
          break;
        default:
          if (!token.startsWith('-') && !url) {
            url = token;
          }
          break;
      }
    }

    if (!url) {
      throw new Error('未在 cURL 命令中找到请求 URL');
    }

    // 处理 --json 默认 Header
    if (isJsonFlag) {
      if (!headers.some(h => h.key.toLowerCase() === 'content-type')) {
        headers.push({ enabled: true, key: 'Content-Type', value: 'application/json', desc: '' });
      }
      if (!headers.some(h => h.key.toLowerCase() === 'accept')) {
        headers.push({ enabled: true, key: 'Accept', value: 'application/json', desc: '' });
      }
    }

    // 推断 Method
    if (!method) {
      if (forceGet) {
        method = 'GET';
      } else if (dataParts.length > 0 || formData.length > 0) {
        method = 'POST';
      } else {
        method = 'GET';
      }
    }

    // 解析 URL query params
    const parsedUrl = parseQueryParams(url);
    const params = [...parsedUrl.params];

    // 决定 Body 类型与内容
    let bodyType = 'none';
    let bodyText = '';
    let urlEncoded = [];

    if (forceGet && dataParts.length > 0) {
      for (const part of dataParts) {
        params.push(...parseUrlEncoded(part));
      }
    } else if (formData.length > 0) {
      bodyType = 'form-data';
    } else if (dataParts.length > 0) {
      const joined = dataParts.join('&');
      const contentTypeHeader = headers.find(h => h.key.toLowerCase() === 'content-type');
      const ct = contentTypeHeader ? contentTypeHeader.value : (isJsonFlag ? 'application/json' : '');
      bodyType = inferBodyType(ct, joined);

      if (bodyType === 'urlencoded') {
        urlEncoded = parseUrlEncoded(joined);
      } else if (bodyType === 'json') {
        try {
          bodyText = JSON.stringify(JSON.parse(joined), null, 2);
        } catch {
          bodyText = joined;
        }
      } else {
        bodyText = joined;
      }
    }

    // 如果未指定 Basic Auth，检查 Authorization Header 是否可提取展示
    if (auth.type === 'none') {
      const authIdx = headers.findIndex(h => h.key.toLowerCase() === 'authorization');
      if (authIdx >= 0) {
        const val = headers[authIdx].value;
        if (/^Bearer\s+/i.test(val)) {
          auth = { ...auth, type: 'bearer', token: val.replace(/^Bearer\s+/i, '').trim() };
          headers.splice(authIdx, 1);
        }
      }
    }

    const finalUrl = buildUrlWithParams(parsedUrl.baseUrl + parsedUrl.hash, params);

    return {
      dialect,
      method: METHODS.includes(method) ? method : 'POST',
      url: finalUrl,
      params,
      headers,
      cookies,
      auth,
      bodyType,
      bodyText,
      formData,
      urlEncoded,
      timeoutMs,
      followRedirects
    };
  }

  /**
   * 构造最终请求快照（整合 Params、Headers、Auth、Cookies、Body）。
   */
  function buildRequestSnapshot(state) {
    const method = String(state.method || 'GET').toUpperCase();
    const params = [...(state.params || [])];
    const headers = (state.headers || [])
      .filter(h => h && h.enabled !== false && String(h.key || '').trim() !== '')
      .map(h => ({ key: h.key.trim(), value: String(h.value ?? '') }));

    const auth = state.auth || { type: 'none' };
    if (auth.type === 'bearer' && auth.token) {
      upsertHeader(headers, 'Authorization', `Bearer ${auth.token}`);
    } else if (auth.type === 'basic' && (auth.username || auth.password)) {
      const encoded = toBase64(`${auth.username || ''}:${auth.password || ''}`);
      upsertHeader(headers, 'Authorization', `Basic ${encoded}`);
    } else if (auth.type === 'apikey' && auth.apiKeyName) {
      if (auth.apiKeyIn === 'query') {
        params.push({ enabled: true, key: auth.apiKeyName, value: auth.apiKeyValue || '' });
      } else {
        upsertHeader(headers, auth.apiKeyName, auth.apiKeyValue || '');
      }
    }

    const url = buildUrlWithParams(state.url || '', params);

    const activeCookies = (state.cookies || [])
      .filter(c => c && c.enabled !== false && String(c.key || '').trim() !== '');
    const cookieHeader = activeCookies.map(c => `${c.key.trim()}=${c.value ?? ''}`).join('; ');

    const bodyType = state.bodyType || 'none';
    let bodyPayload = null;
    let bodyPreview = '';

    if (!['GET', 'HEAD'].includes(method) && bodyType !== 'none') {
      if (bodyType === 'json') {
        bodyPayload = state.bodyText || '';
        bodyPreview = bodyPayload;
        ensureHeader(headers, 'Content-Type', 'application/json');
      } else if (bodyType === 'xml') {
        bodyPayload = state.bodyText || '';
        bodyPreview = bodyPayload;
        ensureHeader(headers, 'Content-Type', 'application/xml');
      } else if (bodyType === 'text') {
        bodyPayload = state.bodyText || '';
        bodyPreview = bodyPayload;
        ensureHeader(headers, 'Content-Type', 'text/plain');
      } else if (bodyType === 'graphql') {
        const gqlObj = { query: state.bodyText || '' };
        if (state.graphqlVariables && state.graphqlVariables.trim()) {
          try {
            gqlObj.variables = JSON.parse(state.graphqlVariables);
          } catch {
            gqlObj.variables = state.graphqlVariables;
          }
        }
        bodyPayload = JSON.stringify(gqlObj);
        bodyPreview = JSON.stringify(gqlObj, null, 2);
        ensureHeader(headers, 'Content-Type', 'application/json');
      } else if (bodyType === 'urlencoded') {
        const active = (state.urlEncoded || []).filter(item => item && item.enabled !== false && String(item.key || '').trim() !== '');
        const sp = new URLSearchParams();
        for (const item of active) sp.append(item.key, item.value ?? '');
        bodyPayload = sp.toString();
        bodyPreview = bodyPayload;
        ensureHeader(headers, 'Content-Type', 'application/x-www-form-urlencoded');
      } else if (bodyType === 'form-data') {
        const active = (state.formData || []).filter(item => item && item.enabled !== false && String(item.key || '').trim() !== '');
        bodyPayload = active;
        bodyPreview = active.map(i => `${i.key}: ${i.type === 'file' ? `[File] ${i.value || ''}` : (i.value ?? '')}`).join('\n');
      } else if (bodyType === 'binary') {
        bodyPayload = state.binaryFile || null;
        bodyPreview = state.binaryFile ? `[Binary] ${state.binaryFile.name} (${state.binaryFile.size} B)` : '';
      }
    }

    return {
      method,
      url,
      headers,
      cookieHeader,
      bodyType,
      bodyPayload,
      bodyPreview
    };
  }

  function upsertHeader(headers, key, value) {
    const idx = headers.findIndex(h => h.key.toLowerCase() === key.toLowerCase());
    if (idx >= 0) headers[idx].value = value;
    else headers.push({ key, value });
  }

  function ensureHeader(headers, key, value) {
    if (!headers.some(h => h.key.toLowerCase() === key.toLowerCase())) {
      headers.push({ key, value });
    }
  }

  function toBase64(str) {
    if (typeof btoa === 'function') {
      const bytes = new TextEncoder().encode(str);
      let bin = '';
      for (const b of bytes) bin += String.fromCharCode(b);
      return btoa(bin);
    }
    return Buffer.from(str, 'utf8').toString('base64');
  }

  function escapeBashSingle(str) {
    return `'${String(str).replace(/'/g, `'\\''`)}'`;
  }

  function escapeCmdDouble(str) {
    return `"${String(str)
      .replace(/\^/g, '^^')
      .replace(/"/g, '^"')
      .replace(/&/g, '^&')
      .replace(/\|/g, '^|')
      .replace(/</g, '^<')
      .replace(/>/g, '^>')
      .replace(/%/g, '^%')
      .replace(/\r?\n/g, '^\n\n')}"`;
  }

  /**
   * 将当前请求状态生成可执行的 cURL (bash / cmd) 或 fetch 代码。
   * @param {object} state
   * @param {'bash' | 'cmd' | 'fetch'} target
   */
  function generateCode(state, target = 'bash') {
    const snap = buildRequestSnapshot(state);
    const url = snap.url || 'https://example.com/api';

    if (target === 'fetch') {
      const hdrs = {};
      for (const h of snap.headers) hdrs[h.key] = h.value;
      if (snap.cookieHeader) hdrs['Cookie'] = snap.cookieHeader;
      const opt = { method: snap.method };
      if (Object.keys(hdrs).length) opt.headers = hdrs;
      if (typeof snap.bodyPayload === 'string' && snap.bodyPayload.length > 0) {
        opt.body = snap.bodyPayload;
      }
      return `fetch(${JSON.stringify(url)}, ${JSON.stringify(opt, null, 2)})\n  .then(res => res.text())\n  .then(console.log);`;
    }

    const isCmd = target === 'cmd';
    const q = isCmd ? escapeCmdDouble : escapeBashSingle;
    const cont = isCmd ? ' ^\n  ' : ' \\\n  ';
    const parts = [`curl -X ${snap.method} ${q(url)}`];

    for (const h of snap.headers) {
      parts.push(`-H ${q(`${h.key}: ${h.value}`)}`);
    }
    if (snap.cookieHeader) {
      parts.push(`-b ${q(snap.cookieHeader)}`);
    }

    if (snap.bodyType === 'form-data' && Array.isArray(snap.bodyPayload)) {
      for (const item of snap.bodyPayload) {
        const val = item.type === 'file' ? `@${item.value || 'file.bin'}` : (item.value ?? '');
        parts.push(`-F ${q(`${item.key}=${val}`)}`);
      }
    } else if (typeof snap.bodyPayload === 'string' && snap.bodyPayload.length > 0) {
      parts.push(`--data-raw ${q(snap.bodyPayload)}`);
    }

    return parts.join(cont);
  }

  /**
   * 格式化字节大小（如 1.18 KB）
   */
  function formatBytes(bytes) {
    const num = Number(bytes) || 0;
    if (num < 1024) return `${num} B`;
    if (num < 1024 * 1024) return `${(num / 1024).toFixed(2)} KB`;
    return `${(num / (1024 * 1024)).toFixed(2)} MB`;
  }

  return {
    METHODS,
    detectCurlDialect,
    tokenizeBash,
    tokenizeCmd,
    parseCurl,
    parseQueryParams,
    buildUrlWithParams,
    parseCookieString,
    buildRequestSnapshot,
    generateCode,
    formatBytes
  };
})();
