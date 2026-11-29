import { can, isAdminOrAbove } from "./_permissions.js";
import { json, errorJson, getSessionUser, githubGetFile } from "./_lib.js";

const PROFILE_PATH = "data/profile.json";

async function ensureCommentStatusColumn(env) {
  try {
    await env.DB.prepare("SELECT status FROM comments LIMIT 1").first();
  } catch {
    try {
      await env.DB.prepare("ALTER TABLE comments ADD COLUMN status TEXT DEFAULT 'approved'").run();
    } catch {}
  }
}

async function readSiteProfile(request, env) {
  try {
    const file = await githubGetFile(env, PROFILE_PATH);
    if (file?.text) return JSON.parse(file.text);
  } catch {}
  try {
    const res = await env.ASSETS.fetch(new URL(`/${PROFILE_PATH}`, request.url));
    if (res.ok) return await res.json();
  } catch {}
  return {};
}

export async function onRequestGet({ request, env }) {
  if (!env.DB) return errorJson("未绑定 D1 数据库", 500);
  const viewer = await getSessionUser(request, env);
  if (!await can(env, viewer, "comments_read")) return errorJson("当前等级无权查看评论", 403);
  await ensureCommentStatusColumn(env);
  const url = new URL(request.url);
  const postId = String(url.searchParams.get("postId") || "").trim();
  if (!postId) return errorJson("缺少 postId", 400);

  const isAdmin = isAdminOrAbove(viewer);
  const statusClause = isAdmin ? "" : "AND (c.status IS NULL OR c.status = 'approved')";

  let results = [];
  try {
    const res = await env.DB.prepare(
      `SELECT c.id, c.post_id, c.user_id, c.username, c.content, c.created_at,
              COALESCE(c.status, 'approved') AS status,
              u.role AS author_role, u.profile_json AS author_profile_json
       FROM comments c
       LEFT JOIN users u ON c.user_id = u.id
       WHERE c.post_id = ? ${statusClause}
       ORDER BY c.id DESC
       LIMIT 100`
    )
      .bind(postId)
      .all();
    results = res.results || [];
  } catch {
    const res = await env.DB.prepare(
      `SELECT c.id, c.post_id, c.user_id, c.username, c.content, c.created_at,
              u.role AS author_role
       FROM comments c
       LEFT JOIN users u ON c.user_id = u.id
       WHERE c.post_id = ?
       ORDER BY c.id DESC
       LIMIT 100`
    )
      .bind(postId)
      .all();
    results = res.results || [];
  }

  const comments = results.map((row) => {
    let authorProfile = null;
    if (row.author_profile_json) {
      try {
        authorProfile = JSON.parse(row.author_profile_json);
      } catch {
        authorProfile = null;
      }
    }
    return {
      id: row.id,
      post_id: row.post_id,
      user_id: row.user_id,
      username: row.username,
      content: row.content,
      created_at: row.created_at,
      status: row.status || "approved",
      author_role: row.author_role || "user",
      author_profile: authorProfile,
    };
  });

  return json({ comments });
}

export async function onRequestPost({ request, env }) {
  if (!env.DB) return errorJson("未绑定 D1 数据库", 500);
  const user = await getSessionUser(request, env);
  if (!user) return errorJson("请先登录后再发表评论", 401);
  if (!await can(env, user, "comment")) return errorJson("当前等级无权发表评论", 403);
  await ensureCommentStatusColumn(env);

  let body;
  try {
    body = await request.json();
  } catch {
    return errorJson("请求格式无效", 400);
  }

  const postId = String(body.postId || "").trim();
  const content = String(body.content || "").trim();
  if (!postId) return errorJson("缺少 postId", 400);
  if (content.length < 1 || content.length > 1000) {
    return errorJson("评论内容需在 1 到 1000 字之间", 400);
  }

  const siteProfile = await readSiteProfile(request, env);
  const isAdmin = isAdminOrAbove(user);
  if (!isAdmin && siteProfile.commentBlockWords) {
    const blocked = String(siteProfile.commentBlockWords)
      .split(/[,，\n]/)
      .map((w) => w.trim().toLowerCase())
      .filter(Boolean);
    const lowerContent = content.toLowerCase();
    if (blocked.some((word) => lowerContent.includes(word))) {
      return errorJson("评论包含被过滤的敏感词，无法发布", 400);
    }
  }

  const status = !isAdmin && siteProfile.commentModeration === "review" ? "pending" : "approved";
  const nowIso = new Date().toISOString();
  const res = await env.DB.prepare(
    "INSERT INTO comments (post_id, user_id, username, content, created_at, status) VALUES (?, ?, ?, ?, ?, ?)"
  )
    .bind(postId, user.id, user.username, content, nowIso, status)
    .run();

  if (siteProfile.notifyCommentTg && env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_CHAT_ID) {
    try {
      await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          chat_id: env.TELEGRAM_CHAT_ID,
          text: `【新评论${status === "pending" ? "·待审核" : ""}】\n文章：${postId}\n用户：${user.username}\n内容：${content.slice(0, 300)}`,
        }),
      });
    } catch {}
  }

  let authorProfile = null;
  try {
    const userRow = await env.DB.prepare("SELECT profile_json FROM users WHERE id = ?").bind(user.id).first();
    if (userRow?.profile_json) authorProfile = JSON.parse(userRow.profile_json);
  } catch {}

  return json(
    {
      comment: {
        id: res.meta?.last_row_id,
        post_id: postId,
        user_id: user.id,
        username: user.username,
        content,
        created_at: nowIso,
        status,
        author_role: user.role || "user",
        author_profile: authorProfile,
      },
      pendingModeration: status === "pending",
    },
    201
  );
}

export async function onRequestPatch({ request, env }) {
  if (!env.DB) return errorJson("未绑定 D1 数据库", 500);
  const user = await getSessionUser(request, env);
  if (!user || !isAdminOrAbove(user)) return errorJson("仅管理员可审核评论", 403);
  await ensureCommentStatusColumn(env);
  let body;
  try {
    body = await request.json();
  } catch {
    return errorJson("请求格式无效", 400);
  }
  const id = Number(body.id);
  const status = body.status === "pending" ? "pending" : "approved";
  if (!id) return errorJson("缺少评论 id", 400);
  await env.DB.prepare("UPDATE comments SET status = ? WHERE id = ?").bind(status, id).run();
  return json({ ok: true, id, status });
}

export async function onRequestDelete({ request, env }) {
  if (!env.DB) return errorJson("未绑定 D1 数据库", 500);
  const user = await getSessionUser(request, env);
  if (!user) return errorJson("请先登录", 401);

  if (!await can(env, user, "comment_delete_own")) return errorJson("当前等级无权删除评论", 403);
  const url = new URL(request.url);
  const id = Number(url.searchParams.get("id"));
  if (!id) return errorJson("缺少评论 id", 400);

  const comment = await env.DB.prepare(
    "SELECT id, user_id FROM comments WHERE id = ?"
  )
    .bind(id)
    .first();

  if (!comment) return errorJson("评论不存在", 404);
  if (!isAdminOrAbove(user) && comment.user_id !== user.id) {
    return errorJson("无权删除该评论", 403);
  }

  await env.DB.prepare("DELETE FROM comments WHERE id = ?").bind(id).run();
  return json({ ok: true });
}
