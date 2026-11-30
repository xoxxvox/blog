import { test } from 'node:test';
import assert from 'node:assert/strict';
import { coverUrl, normalizePostCover, normalizeCoverSettings } from '../functions/api/_post-covers.js';

test('legacy articles and settings get compatible defaults without changing content', () => {
  const post = normalizePostCover({ id: 'old', body: '# Keep this', featured: true });
  assert.deepEqual(post, { id: 'old', body: '# Keep this', featured: true, cover: '', coverAlt: '' });
  assert.deepEqual(normalizeCoverSettings({ siteTitle: 'Blog' }), { siteTitle: 'Blog', postCoversEnabled: true, defaultPostCover: '' });
  assert.equal(normalizeCoverSettings({ postCoversEnabled: false }).postCoversEnabled, false);
});

test('uploaded paths and external covers survive save; removed covers stay removed', () => {
  for (const url of ['/api/image?key=images%2Fcover.webp', '/images/a.jpg', './assets/a.png', 'https://cdn.example/a.webp']) {
    assert.equal(coverUrl(url), url);
    assert.equal(normalizePostCover({ cover: url, coverAlt: '  路由器  ' }).coverAlt, '路由器');
  }
  assert.equal(normalizePostCover({ cover: '' }).cover, '');
  assert.equal(normalizeCoverSettings({ defaultPostCover: '' }).defaultPostCover, '');
});

test('invalid cover URLs and malformed setting values are rejected before persistence', () => {
  for (const url of ['javascript:alert(1)', 'data:image/svg+xml,test', 'mailto:a@b.com', '//evil.test/a', '/\\evil.test/a', 'https://u:p@example.com/a', 'https://a.test/\nx', 'a'.repeat(2001)]) {
    assert.throws(() => coverUrl(url));
  }
  assert.throws(() => normalizeCoverSettings({ postCoversEnabled: 'false' }));
  assert.equal(normalizePostCover({ coverAlt: 'a'.repeat(250) }).coverAlt.length, 200);
});

// Exercise the real content endpoint with in-memory D1 and a fake GitHub transport.
import { readFileSync } from 'node:fs';
import { createD1, sessionUser, request } from './d1-fixture.mjs';
import { onRequestPost } from '../functions/api/content.js';
test('content endpoint persists cover metadata to JSON and Markdown, saves settings, and rejects invalid URLs without writes', async () => {
  const DB = createD1();
  DB.sqlite.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
  const cookie = sessionUser(DB, 'admin', 'blog_session');
  const writes = new Map();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options = {}) => {
    if (options.method !== 'PUT') return new Response('{}', { status: 404 });
    const filename = decodeURIComponent(new URL(url).pathname.split('/contents/')[1]);
    writes.set(filename, Buffer.from(JSON.parse(options.body).content, 'base64').toString('utf8'));
    return new Response('{}');
  };
  const env = { DB, GITHUB_TOKEN: 'test', GITHUB_OWNER: 'test', GITHUB_REPO: 'test' };
  const save = body => onRequestPost({ request: request('/api/content', cookie, 'POST', body), env });
  try {
    const post = { id: 'cover-test', title: 'Cover', category: '技术手记', body: '# Content', cover: '/api/image?key=cover.webp', coverAlt: '路由器' };
    assert.equal((await save({ type: 'posts', posts: [post] })).status, 200);
    assert.equal(JSON.parse(writes.get('data/posts.json'))[0].cover, post.cover);
    const markdown = writes.get('data/posts/技术手记/cover-test.md');
    assert.ok(markdown.includes('cover: "/api/image?key=cover.webp"'));
    assert.ok(markdown.includes('coverAlt: "路由器"'));
    assert.ok(markdown.includes('# Content'));
    assert.equal((await save({ type: 'profile', profile: { postCoversEnabled: false, defaultPostCover: 'https://cdn.example/default.jpg' } })).status, 200);
    assert.equal(JSON.parse(writes.get('data/profile.json')).postCoversEnabled, false);
    writes.clear();
    assert.equal((await save({ type: 'posts', posts: [{ ...post, cover: 'javascript:alert(1)' }] })).status, 400);
    assert.equal((await save({ type: 'profile', profile: { defaultPostCover: 'data:image/svg+xml,bad' } })).status, 400);
    assert.equal(writes.size, 0);
  } finally { globalThis.fetch = originalFetch; DB.sqlite.close(); }
});
