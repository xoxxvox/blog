import { isSuperAdmin } from "./_permissions.js";
import { normalizePostCover, normalizeCoverSettings } from "./_post-covers.js";
import { json, errorJson, getSessionUser, githubGetFile, githubPutFile, githubDeleteFile } from "./_lib.js";

const POSTS_PATH = "data/posts.json";
const PROFILE_PATH = "data/profile.json";
const CATEGORY_ALIAS = {
  "网络自动化": "科学网络",
  "软件推荐": "小众软件",
  "网站推荐": "网站优选",
};

function normalizeCategory(category) {
  const raw = String(category || "").trim();
  return CATEGORY_ALIAS[raw] || raw || "技术手记";
}

function getPostMarkdownPath(post) {
  const cat = normalizeCategory(post?.category).replace(/[\\/:*?"<>|]/g, "-");
  const safeId = String(post?.id || "untitled").replace(/[^a-zA-Z0-9_-]/g, "-");
  return `data/posts/${cat}/${safeId}.md`;
}

function formatPostMarkdown(post) {
  const esc = (v) => JSON.stringify(String(v ?? ""));
  const lines = [
    "---",
    `id: ${esc(post.id || "")}`,
    `title: ${esc(post.title || "")}`,
    `category: ${esc(normalizeCategory(post.category))}`,
    `date: ${esc(post.date || "")}`,
    `readTime: ${esc(post.readTime || "")}`,
    `featured: ${Boolean(post.featured)}`,
    `excerpt: ${esc(post.excerpt || "")}`,
    `cover: ${esc(post.cover || "")}`,
    `coverAlt: ${esc(post.coverAlt || "")}`,
    "---",
    "",
    String(post.body || ""),
    "",
  ];
  return lines.join("\n");
}

export async function onRequestGet({ request, env }) {
  function readError(error, path) {
    const missing = ['GITHUB_TOKEN', 'GITHUB_OWNER', 'GITHUB_REPO'].filter(key => !env[key]);
    if (missing.length) return { code: 'missing_config', message: `博客 API 缺少环境变量：${missing.join('、')}` };
    if (error?.status === 401) return { code: 'github_unauthorized', message: 'GitHub 令牌无效或已过期，请更新博客 API 的 GITHUB_TOKEN' };
    if (error?.status === 403 || error?.status === 429) return { code: 'github_forbidden', message: `GitHub 拒绝读取（HTTP ${error.status}），请检查令牌权限、仓库授权或 API 限额` };
    if (error?.code === 'missing_file') return { code: 'missing_file', message: `GitHub 未找到 ${path}，请检查 GITHUB_OWNER、GITHUB_REPO、GITHUB_BRANCH、文件路径和令牌的仓库访问权限` };
    if (error instanceof SyntaxError || error?.code === 'invalid_content') return { code: 'invalid_content', message: `GitHub 的 ${path} 内容格式无效` };
    return { code: 'github_unavailable', message: `GitHub 暂时无法读取 ${path}，请稍后同步重试` };
  }
  async function readContent(path) {
    let failure;
    try {
      const file = await githubGetFile(env, path);
      if (!file) throw Object.assign(new Error('missing file'), { code: 'missing_file' });
      const value = JSON.parse(file.text);
      if (path === POSTS_PATH ? !Array.isArray(value) : !value || typeof value !== 'object' || Array.isArray(value)) {
        throw Object.assign(new Error('invalid content'), { code: 'invalid_content' });
      }
      return { value, live: true };
    } catch (error) { failure = readError(error, path); }
    try {
      const response = await env.ASSETS.fetch(new URL(`/${path}`, request.url));
      if (response.ok) return { value: await response.json(), live: false, error: failure };
    } catch {}
    return { value: null, live: false, error: failure };
  }
  const [user, posts, profile] = await Promise.all([
    getSessionUser(request, env),
    readContent(POSTS_PATH),
    readContent(PROFILE_PATH),
  ]);
  let safeProfile = profile.value;
  if (!user && safeProfile && Array.isArray(safeProfile.contacts)) {
    safeProfile = {
      ...safeProfile,
      contacts: safeProfile.contacts.map((c) => ({
        label: c?.label || "",
        modalTitle: c?.modalTitle || "",
        fieldLabel: c?.fieldLabel || "",
        requiresLogin: true,
      })),
    };
  }
  return json(
    {
      posts: posts.value, profile: safeProfile, source: posts.live && profile.live ? "github" : "fallback",
      ...(isSuperAdmin(user) ? { contentStatus: {
        posts: { source: posts.live ? 'github' : 'fallback', error: posts.error || null },
        profile: { source: profile.live ? 'github' : 'fallback', error: profile.error || null },
      } } : {}),
    },
    200,
    { "Cache-Control": "private, no-store", Vary: "Cookie" }
  );
}

export async function onRequestPost({ request, env }) {
  const user = await getSessionUser(request, env);
  if (!user) return errorJson("请先登录", 401);
  if (!isSuperAdmin(user)) return errorJson("仅后台最高权限管理员可执行此操作", 403);

  let body;
  try {
    body = await request.json();
  } catch {
    return errorJson("请求格式无效", 400);
  }

  try {
    if (body.type === "posts") {
      if (!Array.isArray(body.posts)) {
        return errorJson("posts 必须是数组", 400);
      }
      let nextPosts;
      try {
        nextPosts = body.posts.map((p) => normalizePostCover({ ...p, category: normalizeCategory(p.category) }));
      } catch (err) { return errorJson(err.message || '配图数据无效', 400); }

      let prevPosts = [];
      try {
        const prevFile = await githubGetFile(env, POSTS_PATH);
        if (prevFile?.text) {
          const parsed = JSON.parse(prevFile.text);
          if (Array.isArray(parsed)) prevPosts = parsed;
        }
      } catch {}

      await githubPutFile(
        env,
        POSTS_PATH,
        JSON.stringify(nextPosts, null, 2),
        `chore(blog): update posts by ${user.username}`
      );

      const prevMap = new Map(prevPosts.map((p) => [getPostMarkdownPath(p), p]));
      const nextPaths = new Set();

      for (const post of nextPosts) {
        const mdPath = getPostMarkdownPath(post);
        nextPaths.add(mdPath);
        const mdText = formatPostMarkdown(post);
        const prevPost = prevMap.get(mdPath);
        if (!prevPost || formatPostMarkdown(prevPost) !== mdText) {
          await githubPutFile(
            env,
            mdPath,
            mdText,
            `docs(${normalizeCategory(post.category)}): update ${post.id || "post"} by ${user.username}`
          );
        }
      }

      for (const oldPath of prevMap.keys()) {
        if (!nextPaths.has(oldPath)) {
          await githubDeleteFile(
            env,
            oldPath,
            `docs(blog): remove ${oldPath} by ${user.username}`
          );
        }
      }

      return json({ ok: true, posts: nextPosts });
    }

    if (body.type === "profile") {
      if (!body.profile || typeof body.profile !== "object") {
        return errorJson("profile 数据无效", 400);
      }
      let profile;
      try { profile = normalizeCoverSettings(body.profile); }
      catch (err) { return errorJson(err.message || '配图设置无效', 400); }
      await githubPutFile(
        env,
        PROFILE_PATH,
        JSON.stringify(profile, null, 2),
        `chore(blog): update profile by ${user.username}`
      );
      return json({ ok: true, profile });
    }

    return errorJson("未知的保存类型", 400);
  } catch (err) {
    return errorJson(err.message || "保存到 GitHub 失败", 500);
  }
}
