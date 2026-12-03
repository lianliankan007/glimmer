'use strict';

/**
 * 微光 Glimmer 本地服务与接口调试代理（零依赖）
 * - 静态托管当前目录：http://127.0.0.1:8765/#api
 * - 内置转发代理：/__proxy?url=<encodedTargetUrl>
 *   解决浏览器调试内网 HTTP 接口时的 Mixed Content 与 CORS 跨域限制，并支持真实透传 Cookie / Set-Cookie。
 *
 * 运行方式：
 *   node local-server.cjs
 *   PORT=9000 node local-server.cjs
 */

const http = require('node:http');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = __dirname;
const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT) || 8765;

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8'
};

// 转发到目标接口时剥离的浏览器/逐跳请求头
const STRIP_REQ_HEADERS = new Set([
  'host',
  'connection',
  'origin',
  'referer',
  'accept-encoding',
  'content-length',
  'x-glimmer-cookie',
  'x-glimmer-timeout'
]);

// 回传浏览器时剥离的逐跳/编码响应头
const STRIP_RES_HEADERS = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'access-control-allow-origin',
  'access-control-allow-credentials',
  'access-control-allow-headers',
  'access-control-allow-methods',
  'access-control-expose-headers'
]);

function applyCorsHeaders(req, res) {
  const origin = req.headers.origin || '*';
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, PATCH, HEAD, OPTIONS');
  const reqHeaders = req.headers['access-control-request-headers'];
  res.setHeader('Access-Control-Allow-Headers', reqHeaders || '*');
  res.setHeader('Access-Control-Expose-Headers', '*');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  res.setHeader('Access-Control-Max-Age', '600');
}

function handleProxy(req, res, parsedReqUrl) {
  applyCorsHeaders(req, res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  const targetRaw = parsedReqUrl.searchParams.get('url') || '';
  let targetUrl;
  try {
    targetUrl = new URL(targetRaw);
    if (!['http:', 'https:'].includes(targetUrl.protocol)) {
      throw new Error('仅支持 http:// 或 https:// 协议');
    }
  } catch (err) {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ error: `无效的目标地址: ${err.message}` }));
  }

  // 读取请求体
  const chunks = [];
  req.on('data', chunk => chunks.push(chunk));
  req.on('end', () => {
    const bodyBuf = chunks.length ? Buffer.concat(chunks) : null;
    const forwardHeaders = {};

    for (const [k, v] of Object.entries(req.headers)) {
      const lower = k.toLowerCase();
      if (STRIP_REQ_HEADERS.has(lower) || lower.startsWith('sec-')) continue;
      forwardHeaders[k] = v;
    }

    // 还原前端通过 X-Glimmer-Cookie 传递的自定义 Cookie
    if (req.headers['x-glimmer-cookie']) {
      forwardHeaders['cookie'] = req.headers['x-glimmer-cookie'];
    }
    if (bodyBuf && bodyBuf.length > 0) {
      forwardHeaders['content-length'] = String(bodyBuf.length);
    }

    const timeoutMs = Math.min(Math.max(Number(req.headers['x-glimmer-timeout']) || 30000, 1000), 300000);
    const client = targetUrl.protocol === 'https:' ? https : http;

    const proxyReq = client.request(
      targetUrl,
      {
        method: req.method,
        headers: forwardHeaders,
        timeout: timeoutMs,
        rejectUnauthorized: false
      },
      proxyRes => {
        const resHeaders = {};
        const setCookies = [];

        for (const [k, v] of Object.entries(proxyRes.headers)) {
          const lower = k.toLowerCase();
          if (lower === 'set-cookie') {
            if (Array.isArray(v)) setCookies.push(...v);
            else if (v) setCookies.push(String(v));
            continue;
          }
          if (STRIP_RES_HEADERS.has(lower)) continue;
          resHeaders[k] = v;
        }

        if (setCookies.length) {
          resHeaders['x-glimmer-set-cookie'] = JSON.stringify(setCookies);
        }

        applyCorsHeaders(req, res);
        res.writeHead(proxyRes.statusCode || 502, proxyRes.statusMessage || '', resHeaders);
        proxyRes.pipe(res);
      }
    );

    proxyReq.on('timeout', () => {
      proxyReq.destroy(new Error(`上游请求超时 (>${timeoutMs}ms)`));
    });

    proxyReq.on('error', err => {
      if (res.headersSent) return res.end();
      applyCorsHeaders(req, res);
      res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        error: `代理转发失败: ${err.message}`,
        target: targetUrl.href
      }));
    });

    if (bodyBuf && bodyBuf.length > 0 && !['GET', 'HEAD'].includes(req.method)) {
      proxyReq.write(bodyBuf);
    }
    proxyReq.end();
  });
}

function handleStatic(req, res, pathname) {
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    res.writeHead(400);
    return res.end('Bad Request');
  }

  const rel = decoded === '/' ? 'index.html' : decoded.replace(/^\/+/, '');
  const filePath = path.resolve(ROOT, rel);

  if (!filePath.startsWith(ROOT) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Not Found');
  }

  const ext = path.extname(filePath).toLowerCase();
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
  fs.createReadStream(filePath).pipe(res);
}

const server = http.createServer((req, res) => {
  const parsedUrl = new URL(req.url || '/', `http://${HOST}:${PORT}`);

  if (parsedUrl.pathname === '/__proxy/health') {
    applyCorsHeaders(req, res);
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      return res.end();
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    return res.end(JSON.stringify({ ok: true, service: 'glimmer-local-proxy', port: PORT }));
  }

  if (parsedUrl.pathname === '/__proxy') {
    return handleProxy(req, res, parsedUrl);
  }

  handleStatic(req, res, parsedUrl.pathname);
});

server.listen(PORT, HOST, () => {
  console.log(`Glimmer local server & proxy running at http://${HOST}:${PORT}/#api`);
  console.log(`Proxy endpoint: http://${HOST}:${PORT}/__proxy?url=`);
});
