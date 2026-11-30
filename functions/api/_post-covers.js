// Covers are stored as URLs; uploaded files continue to use /api/upload.
export function coverUrl(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  if (raw.length > 2000 || /[\u0000-\u0020\\]/.test(raw)) throw new Error('配图地址无效，请使用 HTTP/HTTPS 或站内图片路径');
  const url = new URL(raw, 'https://blog.invalid/');
  if (!['http:', 'https:'].includes(url.protocol) || raw.startsWith('//') || url.username || url.password) {
    throw new Error('配图地址无效，请使用 HTTP/HTTPS 或站内图片路径');
  }
  return raw;
}

export function normalizePostCover(post) {
  return { ...post, cover: coverUrl(post.cover), coverAlt: String(post.coverAlt ?? '').trim().slice(0, 200) };
}

export function normalizeCoverSettings(profile) {
  if (profile.postCoversEnabled !== undefined && typeof profile.postCoversEnabled !== 'boolean') {
    throw new Error('配图显示开关必须为布尔值');
  }
  return { ...profile, postCoversEnabled: profile.postCoversEnabled !== false, defaultPostCover: coverUrl(profile.defaultPostCover) };
}
