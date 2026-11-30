const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const rootDirectory = path.join(__dirname, '..');
const webDirectory = path.join(rootDirectory, 'web');
const html = fs.readFileSync(path.join(webDirectory, 'admin.html'), 'utf8');
const css = fs.readFileSync(path.join(webDirectory, 'admin.css'), 'utf8');
const javascript = fs.readFileSync(path.join(webDirectory, 'admin.js'), 'utf8');
const indexSource = fs.readFileSync(path.join(rootDirectory, 'index.js'), 'utf8');

assert.match(html, /href="\/assets\/admin\.css"/);
assert.match(html, /src="\/assets\/admin\.js"/);
assert.match(html, /src="\/assets\/bot_image\.jpg"/);
assert.equal(html.includes('type="importmap"'), false, 'Admin page must not use an inline importmap blocked by CSP.');

for (const id of [
  'login-screen',
  'login-form',
  'admin-password',
  'login-button',
  'dashboard',
  'connection-banner',
  'qr-image',
  'pair-form',
  'pair-code-card',
  'memory-fill',
  'logout-button'
]) {
  assert.ok(html.includes(`id="${id}"`), `Admin page is missing ${id}.`);
}

assert.match(css, /--cyan:\s*#[0-9a-f]{6}/i);
assert.match(css, /--violet:\s*#[0-9a-f]{6}/i);
assert.match(css, /prefers-reduced-motion/);
assert.equal(/\[data-reveal\]\s*\{\s*opacity:\s*0/.test(css), false, 'Login elements must never default to opacity: 0 in CSS.');

for (const endpoint of ['/api/session', '/api/login', '/api/status', '/api/pair', '/api/refresh', '/api/logout']) {
  assert.ok(javascript.includes(endpoint), `Admin page does not use ${endpoint}.`);
}

for (const vendorAsset of [
  '/assets/vendor/three/three.module.js',
  '/assets/vendor/three/three.core.js',
  '/assets/vendor/gsap/index.js',
  '/assets/vendor/gsap/ScrollTrigger.js',
  '/assets/vendor/lenis/lenis.mjs'
]) {
  assert.ok(indexSource.includes(vendorAsset), `index.js is missing route for ${vendorAsset}.`);
}

console.log('Admin page asset and API wiring tests passed.');
