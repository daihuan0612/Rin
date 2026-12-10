/**
 * 图片用途反推：这张图到底被谁用着。
 *
 * 为什么只能反推、不能只靠上传时记录：
 *   R2 对象当初没有"谁传的 / 干什么用"这两个字段，历史图片全是空白。
 *   所以这里换个方向 —— 把全站**会引用图片**的地方扫一遍，收集"这个文件名出现在哪儿"，
 *   老图新图一样能标出来。上传者另外靠上传时写入的对象元数据补（新图才有）。
 *
 * 与删除逻辑的关系（两者故意分开）：
 *   - `isImageStillReferenced`（feed-images.ts）决定"能不能删"，要求保守 —— 宁可少删；
 *   - 本函数决定"在后台显示成什么用途"，要求说清楚 —— 是文章配图还是某人头像。
 *   所以本函数判错最多是"标签不准"，不会导致误删图片。
 */
import { and, like, ne } from "drizzle-orm";
import type { DB } from "../core/hono-types";
import { cache, comments, feeds, friends, info, moments, users } from "../db/schema";

/** 内容寻址文件名：sha1(40 位) + 图片扩展名。正文里出现这段，就说明这张图被它引用了 */
const FILE_NAME_RE = /\b[0-9a-f]{40}\.(?:png|jpe?g|gif|webp|svg|bmp|ico|avif)\b/gi;

export type ImageUsageType =
    | "feed"
    | "moment"
    | "comment"
    | "user_avatar"
    | "site_avatar"
    | "friend_avatar"
    | "other";

export interface ImageUsage {
    type: ImageUsageType;
    /** 引用它的那一行的 id（头像就是那个用户的 id）；说不清时为 null */
    id: number | null;
    /** 直接给人看：文章标题 / 用户名 / 站点 */
    label: string;
    /** 只出现在草稿里（还没发布）。草稿里的图不能被当成"没人用" */
    draft?: boolean;
}

/** 从一段文本里取出所有存储图片文件名（小写，便于和 R2 的 key 对齐） */
function fileNamesIn(text: string | null | undefined): Set<string> {
    const found = new Set<string>();
    if (!text) return found;
    for (const match of text.matchAll(FILE_NAME_RE)) {
        found.add(match[0].toLowerCase());
    }
    return found;
}

/**
 * 扫一遍全站引用，返回「文件名 → 用途列表」。
 *
 * 一次扫描搞定所有图，而不是"每张图查 7 次数据库"：图片库可能有几百张图，
 * 逐张查会把免费版 Workers 的 CPU 预算烧光。这里固定 7 次查询，与图片数量无关。
 */
export async function collectImageUsages(db: DB): Promise<Map<string, ImageUsage[]>> {
    const map = new Map<string, ImageUsage[]>();
    const add = (fileName: string, usage: ImageUsage) => {
        const list = map.get(fileName);
        if (list) list.push(usage);
        else map.set(fileName, [usage]);
    };

    // 文章：正文和摘要都可能插图；草稿也要算，否则草稿里的图会被当成"没人用"
    const feedRows = await db
        .select({
            id: feeds.id,
            title: feeds.title,
            content: feeds.content,
            summary: feeds.summary,
            draft: feeds.draft,
        })
        .from(feeds);
    for (const row of feedRows) {
        const names = new Set([...fileNamesIn(row.content), ...fileNamesIn(row.summary)]);
        for (const name of names) {
            add(name, {
                type: "feed",
                id: row.id,
                label: row.title || `#${row.id}`,
                draft: Boolean(row.draft),
            });
        }
    }

    // 时刻（短内容，通常不带图，带上也不吃亏）
    const momentRows = await db.select({ id: moments.id, content: moments.content }).from(moments);
    for (const row of momentRows) {
        for (const name of fileNamesIn(row.content)) {
            add(name, { type: "moment", id: row.id, label: `#${row.id}` });
        }
    }

    // 评论（正文里能有图 —— 这就是"图不知道从哪来"的另一个出口）
    const commentRows = await db.select({ id: comments.id, content: comments.content }).from(comments);
    for (const row of commentRows) {
        for (const name of fileNamesIn(row.content)) {
            add(name, { type: "comment", id: row.id, label: `#${row.id}` });
        }
    }

    // 用户头像 —— 图片库里"来路不明"的图，绝大多数在这里找到答案
    const userRows = await db
        .select({ id: users.id, username: users.username, avatar: users.avatar })
        .from(users);
    for (const row of userRows) {
        for (const name of fileNamesIn(row.avatar)) {
            add(name, {
                type: "user_avatar",
                id: row.id,
                label: row.username || `#${row.id}`,
            });
        }
    }

    // 友链头像
    const friendRows = await db
        .select({ id: friends.id, name: friends.name, avatar: friends.avatar })
        .from(friends);
    for (const row of friendRows) {
        for (const name of fileNamesIn(row.avatar)) {
            add(name, {
                type: "friend_avatar",
                id: row.id,
                label: row.name || `#${row.id}`,
            });
        }
    }

    // info 表：站点头像、favicon 这类单值配置
    const infoRows = await db.select({ key: info.key, value: info.value }).from(info);
    for (const row of infoRows) {
        for (const name of fileNamesIn(row.value)) {
            add(name, {
                type: /avatar/i.test(row.key) ? "site_avatar" : "other",
                id: null,
                label: row.key,
            });
        }
    }

    // cache 里的站点级配置（site.avatar / site.originFavicon 等）。
    // 只扫 `site.*`：其余 cache 是文章/页面的派生副本，里面的图在 feeds 那步已经算过了，
    // 再扫一遍只多烧 CPU，不多出信息。
    const cacheRows = await db
        .select({ key: cache.key, value: cache.value })
        .from(cache)
        .where(and(ne(cache.type, "cache"), like(cache.key, "site.%")));
    for (const row of cacheRows) {
        for (const name of fileNamesIn(row.value)) {
            add(name, {
                type: /avatar/i.test(row.key) ? "site_avatar" : "other",
                id: null,
                label: row.key,
            });
        }
    }

    return map;
}

/**
 * 把 R2 里的 key（`images/<sha1>.png`）归一成「文件名」，
 * 用来在 `collectImageUsages` 的结果里查。
 */
export function toImageFileName(storageKey: string): string {
    const segments = storageKey.split("/").filter(Boolean);
    return (segments[segments.length - 1] || storageKey).toLowerCase();
}
