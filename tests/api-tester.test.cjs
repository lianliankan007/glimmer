const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const core = vm.runInNewContext(
  fs.readFileSync(path.join(__dirname, '../api-tester-core.js'), 'utf8') + '\nApiTesterCore;'
);
const plain = v => JSON.parse(JSON.stringify(v));

test('解析 cURL (Bash)：包含 POST、Headers、Cookie、JSON Body 与反斜杠续行', () => {
  const curl = `curl 'http://10.79.7.101:32216/lmdmapi/network/getProxyNetworkByIds?env=uat&debug=1' \\
  -H 'Accept: application/json, text/plain, */*' \\
  -H 'Content-Type: application/json' \\
  -H 'Authorization: Bearer token_abc123' \\
  -b 'sessionId=xyz; theme=light' \\
  --data-raw '[1000117, 1000035, 1000138]' \\
  --insecure`;

  const res = core.parseCurl(curl);
  assert.equal(res.dialect, 'bash');
  assert.equal(res.method, 'POST');
  assert.equal(res.url, 'http://10.79.7.101:32216/lmdmapi/network/getProxyNetworkByIds?env=uat&debug=1');
  assert.deepEqual(plain(res.params.map(p => [p.key, p.value])), [['env', 'uat'], ['debug', '1']]);
  assert.equal(res.bodyType, 'json');
  assert.deepEqual(JSON.parse(res.bodyText), [1000117, 1000035, 1000138]);
  assert.equal(res.auth.type, 'bearer');
  assert.equal(res.auth.token, 'token_abc123');
  assert.deepEqual(plain(res.cookies.map(c => [c.key, c.value])), [['sessionId', 'xyz'], ['theme', 'light']]);
  assert.equal(res.headers.some(h => h.key === 'Content-Type' && h.value === 'application/json'), true);
  // Bearer 已提取到 Auth，不应重复出现在 headers
  assert.equal(res.headers.some(h => h.key.toLowerCase() === 'authorization'), false);
});

test('解析 cURL (Windows CMD)：Chrome DevTools 复制格式（^ 续行、^"、^&、^^）', () => {
  const cmdCurl = `curl ^"http://10.79.7.101:32216/lmdmapi/network/getProxyNetworkByIds?a=1^&b=2^" ^
  -X POST ^
  -H ^"Content-Type: application/json^" ^
  -H ^"X-Custom: foo^^bar^" ^
  -H ^"Cookie: sid=123; uid=456^" ^
  --data-raw ^"^{^\\^"ids^\\^":[1000117,1000035],^\\^"note^\\^":^\\^"a^&b^\\^"^}^"`;

  const res = core.parseCurl(cmdCurl);
  assert.equal(res.dialect, 'cmd');
  assert.equal(res.method, 'POST');
  assert.equal(res.url, 'http://10.79.7.101:32216/lmdmapi/network/getProxyNetworkByIds?a=1&b=2');
  assert.deepEqual(plain(res.params.map(p => [p.key, p.value])), [['a', '1'], ['b', '2']]);
  assert.equal(res.headers.find(h => h.key === 'X-Custom').value, 'foo^bar');
  assert.deepEqual(plain(res.cookies.map(c => [c.key, c.value])), [['sid', '123'], ['uid', '456']]);
  assert.equal(res.bodyType, 'json');
  assert.deepEqual(JSON.parse(res.bodyText), { ids: [1000117, 1000035], note: 'a&b' });
});

test('解析 Windows CMD 简化写法（curl.exe 与 \\" 转义）', () => {
  const cmdCurl = `curl.exe "https://api.example.com/v1/items" -H "Content-Type: application/json" -d "{\\"name\\":\\"glimmer\\",\\"count\\":3}"`;
  const res = core.parseCurl(cmdCurl);
  assert.equal(res.dialect, 'cmd');
  assert.equal(res.method, 'POST');
  assert.equal(res.bodyType, 'json');
  assert.deepEqual(JSON.parse(res.bodyText), { name: 'glimmer', count: 3 });
});

test('解析 Bash ANSI-C 引号与单引号拼接、-G、-u、-F、--json', () => {
  const getCurl = `curl -G 'https://api.example.com/search' --data-urlencode 'q=hello world' -d 'page=2' -u 'admin:secret'`;
  const getRes = core.parseCurl(getCurl);
  assert.equal(getRes.method, 'GET');
  assert.equal(getRes.bodyType, 'none');
  assert.deepEqual(plain(getRes.params.map(p => [p.key, p.value])), [['q', 'hello world'], ['page', '2']]);
  assert.equal(getRes.auth.type, 'basic');
  assert.equal(getRes.auth.username, 'admin');
  assert.equal(getRes.auth.password, 'secret');

  const formCurl = `curl -sSL -F 'title=report' -F 'file=@demo.png' https://api.example.com/upload`;
  const formRes = core.parseCurl(formCurl);
  assert.equal(formRes.method, 'POST');
  assert.equal(formRes.bodyType, 'form-data');
  assert.deepEqual(
    plain(formRes.formData.map(i => [i.key, i.value, i.type])),
    [['title', 'report', 'text'], ['file', 'demo.png', 'file']]
  );

  const jsonFlagCurl = `curl --json $'{\\n  "msg": "it\\'s ok"\\n}' https://api.example.com/echo`;
  const jsonRes = core.parseCurl(jsonFlagCurl);
  assert.equal(jsonRes.method, 'POST');
  assert.equal(jsonRes.bodyType, 'json');
  assert.deepEqual(JSON.parse(jsonRes.bodyText), { msg: "it's ok" });
});

test('URL 与 Query Params 双向同步', () => {
  const parsed = core.parseQueryParams('https://example.com/api?k1=v1&k2=a%20b#sec');
  assert.equal(parsed.baseUrl, 'https://example.com/api');
  assert.equal(parsed.hash, '#sec');
  assert.deepEqual(plain(parsed.params.map(p => [p.key, p.value])), [['k1', 'v1'], ['k2', 'a b']]);

  const rebuilt = core.buildUrlWithParams('https://example.com/api?old=1#sec', [
    { enabled: true, key: 'k1', value: '100' },
    { enabled: false, key: 'skip', value: '0' },
    { enabled: true, key: 'q', value: 'hello world' }
  ]);
  assert.equal(rebuilt, 'https://example.com/api?k1=100&q=hello%20world#sec');
});

test('代码生成：cURL Bash / cURL CMD 可被 parseCurl 往返解析', () => {
  const state = {
    method: 'POST',
    url: 'http://10.79.7.101:32216/lmdmapi/network/getProxyNetworkByIds',
    params: [{ enabled: true, key: 'source', value: 'web' }],
    headers: [{ enabled: true, key: 'Content-Type', value: 'application/json' }],
    cookies: [{ enabled: true, key: 'sid', value: 'abc' }],
    auth: { type: 'bearer', token: 'my-jwt' },
    bodyType: 'json',
    bodyText: '[1000117,1000035]'
  };

  const bash = core.generateCode(state, 'bash');
  const parsedBash = core.parseCurl(bash);
  assert.equal(parsedBash.method, 'POST');
  assert.equal(parsedBash.url, 'http://10.79.7.101:32216/lmdmapi/network/getProxyNetworkByIds?source=web');
  assert.equal(parsedBash.auth.token, 'my-jwt');
  assert.deepEqual(JSON.parse(parsedBash.bodyText), [1000117, 1000035]);

  const cmd = core.generateCode(state, 'cmd');
  const parsedCmd = core.parseCurl(cmd);
  assert.equal(parsedCmd.dialect, 'cmd');
  assert.equal(parsedCmd.method, 'POST');
  assert.equal(parsedCmd.url, 'http://10.79.7.101:32216/lmdmapi/network/getProxyNetworkByIds?source=web');
  assert.equal(parsedCmd.auth.token, 'my-jwt');
  assert.deepEqual(JSON.parse(parsedCmd.bodyText), [1000117, 1000035]);
});

test('无效 cURL 输入给出清晰错误提示', () => {
  assert.throws(() => core.parseCurl(''), /请输入 cURL/);
  assert.throws(() => core.parseCurl('wget https://example.com'), /curl/);
  assert.throws(() => core.parseCurl('curl -X POST'), /URL/);
});
