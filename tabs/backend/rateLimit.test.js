// Proves the limiter actually enforces HTTP 429, not just that it advertises
// a policy header. Runs in its own process so the tiny limit cannot starve
// the other route suites.
process.env.API_RATE_LIMIT = '3';
process.env.TAB_BACKEND_TOKEN = 'test-internal-token';
process.env.AAD_TENANT_ID = 'test-tenant';
process.env.AAD_CLIENT_ID = 'test-client';

const assert = require('node:assert/strict');
const { before, after, test } = require('node:test');
const fs = require('fs');
const http = require('http');
const path = require('path');

const app = require('./server');

let server;
let base;

// A built asset to serve. build/ is gitignored and absent in CI; remove only
// what this test created.
const buildDir = path.join(__dirname, '../build');
const assetName = `rate-limit-test-${process.pid}.js`;
const assetPath = path.join(buildDir, assetName);
const createdBuildDir = !fs.existsSync(buildDir);

before(async () => {
  fs.mkdirSync(buildDir, { recursive: true });
  fs.writeFileSync(assetPath, '// test asset\n');
  await new Promise(resolve => {
    server = app.listen(0, () => {
      base = `http://127.0.0.1:${server.address().port}`;
      resolve();
    });
  });
});

after(async () => {
  await new Promise(resolve => server.close(resolve));
  fs.rmSync(assetPath, { force: true });
  if (createdBuildDir) fs.rmSync(buildDir, { recursive: true, force: true });
});

const get = route =>
  new Promise((resolve, reject) => {
    const req = http.request(`${base}${route}`, { method: 'GET' }, res => {
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers }));
    });
    req.on('error', reject);
    req.end();
  });

// One page load fetches many scripts, styles and images. Counting them in the
// per-IP budget lets a few people behind one office NAT lock each other out
// of the API (issue 442), so built files are served before the limiter.
test('built static files are served without spending the API budget', async () => {
  for (let i = 0; i < 6; i++) {
    const response = await get(`/${assetName}`);
    assert.equal(response.status, 200);
    assert.equal(response.headers['ratelimit-policy'], undefined);
  }
});

test('returns 429 once the request budget is spent', async () => {
  for (let i = 0; i < 3; i++) {
    const response = await get('/api/reward-name');
    assert.equal(response.status, 200);
  }

  const limited = await get('/api/reward-name');
  assert.equal(limited.status, 429);
  assert.match(limited.headers['ratelimit-policy'], /3;w=900/);
});

// "/" is not a built file (index: false), so it reaches the index.html
// catch-all behind the limiter and carries its policy, whether or not the
// budget is spent by now.
test('GET / is behind the limiter', async () => {
  const response = await get('/');
  assert.match(response.headers['ratelimit-policy'] || '', /3;w=900/);
});
