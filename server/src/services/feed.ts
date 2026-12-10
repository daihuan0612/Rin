import { and, asc, count, desc, eq, gt, like, lt, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import type { Variables } from "../core/hono-types";
import { profileAsync } from "../core/server-timing";
import { feeds, visits, visitStats } from "../db/schema";
import { HyperLogLog } from "../utils/hyperloglog";
import { extractImageWithMetadata } from "../utils/image";
import { balanceGlassTags, hasGlass, hasOwner, maskGlassTagged, renderGlass, type GlassViewer } from "../utils/glass";
import { deleteOrphanImagesFromText } from "../utils/feed-images";
import { makeSummary, stripMarkdown } from "../utils/markdown";
import { parsePageParam } from "../utils/pagination";
import { syncFeedAISummaryQueueState } from "./feed-ai-summary";
import {
    isFeedLinkTableMissing,
    rememberSelfHost,
    resolveFeedLinkSettings,
    syncFeedLinks,
    warnMissingFeedLinkTableOnce,
} from "./broken-links";
import { bindTagToPost } from "./tag";
import { clearFeedCache } from "./clear-feed-cache";
export { clearFeedCache } from "./clear-feed-cache";
import { purgeCache } from "../utils/purge-cache";


function parseFeedId(value: string): number | null {
    if (!/^[1-9]\d*$/.test(value)) {
        return null;
    }

    const id = Number(value);
    return Number.isSafeInteger(id) ? id : null;
}

function buildApiUrl(host: string, path: string) {
    return `https://${host}/api${path}`;
}

/** 这次请求算哪一档视角：作者 / 登录用户 / 游客 */
function viewerOf(admin: boolean, uid: number | undefined): GlassViewer {
    if (admin) return 'owner';
    return typeof uid === 'number' ? 'member' : 'guest';
}

/**
 * AI 摘要闸门。
 * 摘要是"整篇正文生成的一句话"，库里存的是纯文本、标记早没了，`maskGlassPlain` 拦不住，
 * 所以按正文里的标记分档给：含 `[owner]` ⇒ 只有作者有；含 `[glass]` ⇒ 游客没有。
 */
function gateAiSummary(content: string, aiSummary: string, admin: boolean, uid: number | undefined): string {
    if (admin) return aiSummary;
    if (hasOwner(content)) return '';
    if (hasGlass(content) && typeof uid !== 'number') return '';
    return aiSummary;
}

/**
 * 带隐藏段的响应**不能进公共缓存**：登录用户拿到的是原文，一旦标成 `public`，
 * CDN 就会把那份原文发给游客。游客才允许 `public`。
 *
 * 2026-10-28：列表（游客档）允许浏览器缓存 `browserMaxAge` 秒，过期后
 * `stale-while-revalidate` 先渲染旧内容再后台刷新，回首页不用再等。
 * ⚠️ 只有**列表**开这个（`browserMaxAge > 0`）；详情页和 adjacent 保持
 * `max-age=0, must-revalidate` —— 详情里带 pv/uv 计数，浏览器一缓存计数就不准了。
 * ⚠️ `stale-while-revalidate` 别开太大：它允许共享缓存继续返回旧副本，
 * 文章改标题/取消 listed 之后要能较快生效，所以只给 5 分钟。
 */
function applyCacheControl(c: any, uid: number | undefined, sMaxAge: number, browserMaxAge = 0) {
    if (typeof uid === 'number') {
        c.header('cache-control', 'private, no-store');
    } else if (browserMaxAge > 0) {
        c.header('cache-control', `public, max-age=${browserMaxAge}, s-maxage=${sMaxAge}, stale-while-revalidate=300`);
    } else {
        c.header('cache-control', `public, max-age=0, must-revalidate, s-maxage=${sMaxAge}`);
    }
}

async function purgeCdnForFeed(env: any, host: string, id: number, alias: string | null) {
    const paths = [buildApiUrl(host, `/feed/${id}`)];
    if (alias) {
        paths.push(buildApiUrl(host, `/feed/${alias}`));
    }
    await purgeCache(env, paths);
}

/**
 * 正文变了就顺手更新"外链体检"的索引（让新链接立刻进检测队列、删掉的链接从报告里消失）。
 *
 * 这里出问题**绝不能影响文章本身存没存上** —— 体检是附加功能，
 * 索引失败最多是这批链接晚一轮被发现，不会丢数据。
 * 同时把本次请求的 host 记成"自己的域名"：Worker fetch 自己的域名必失败，
 * 不记下来的话，正文里指向自己站点的绝对链接会被当成死链。
 *
 * 用 `waitUntil` 而不是 `await`：一篇文章 40 条外链要跑几次 DB 往返，
 * 同步等它做完等于让"点保存"多等几百毫秒 —— 写作体验是核心，体检不该插在这里。
 */
async function indexFeedLinksForHealth(c: any, feedId: number, content: string | undefined) {
    if (content === undefined) return;

    const task = (async () => {
        try {
            const serverConfig = c.get('serverConfig');
            await rememberSelfHost(serverConfig, c.req.header('host'));
            const settings = await resolveFeedLinkSettings(serverConfig);
            await syncFeedLinks(c.get('db'), feedId, content, settings);
        } catch (error) {
            // 升级了代码但没跑迁移时，别每存一篇文章就刷一条红色错误 —— 功能静默缺席即可
            if (isFeedLinkTableMissing(error)) {
                warnMissingFeedLinkTableOnce('post-save indexing');
                return;
            }
            console.error('feed link index failed:', error);
        }
    })();

    try {
        c.executionCtx.waitUntil(task);
    } catch {
        // 没有 executionCtx 的场合（单测、非 Worker 运行时）→ 至少把活儿干完，别变成浮空 Promise
        await task;
    }
}

export function FeedService(): Hono<{
    Bindings: Env;
    Variables: Variables;
}> {
    const app = new Hono<{
        Bindings: Env;
        Variables: Variables;
    }>();

    // GET /feed - List feeds
    app.get('/', async (c) => {
        const db = c.get('db');
        const cache = c.get('cache');
        const admin = c.get('admin');
        const uid = c.get('uid');
        const page = c.req.query('page');
        const limit = c.req.query('limit');
        const type = c.req.query('type');

        if ((type === 'draft' || type === 'unlisted') && !admin) {
            return c.text('Permission denied', 403);
        }

        const page_num = parsePageParam(page, 1, 10_000) - 1;
        const limit_num = parsePageParam(limit, 20, 50);
        const viewer = viewerOf(admin, uid);
        const cacheKey = `feeds_${type}_${page_num}_${limit_num}`;
        const cached = await profileAsync(c, 'feed_list_cache_get', () => cache.get(cacheKey));

        // 缓存里存的是**游客版**（面向所有人公开的那份）；登录用户/作者要按自己视角算，不吃这份缓存
        if (cached && typeof uid !== 'number') {
            // ⚠️ 这是最热的路径（KV 命中就直接返回），缓存头必须在这里也设一遍，
            //    否则游客回首页每次都要等一次 Worker 往返，函数末尾那句 max-age 等于白给
            applyCacheControl(c, uid, 300, 60);
            return c.json(cached);
        }

        const where = type === 'draft'
            ? eq(feeds.draft, 1)
            : type === 'unlisted'
                ? and(eq(feeds.draft, 0), eq(feeds.listed, 0))
                : and(eq(feeds.draft, 0), eq(feeds.listed, 1));

        const size = await profileAsync(c, 'feed_list_count', () => db.select({ count: count() }).from(feeds).where(where));

        if (size[0].count === 0) {
            // 空列表也走同样的缓存策略，别让空首页每次都要等
            applyCacheControl(c, uid, 300, 60);
            return c.json({ size: 0, data: [], hasNext: false });
        }

        const feed_list = (await profileAsync(c, 'feed_list_db', () => db.query.feeds.findMany({
            where: where,
            columns: admin ? undefined : { draft: false, listed: false },
            with: {
                hashtags: {
                    columns: {},
                    with: {
                        hashtag: { columns: { id: true, name: true } }
                    }
                },
                user: { columns: { id: true, username: true, avatar: true } }
            },
            orderBy: [desc(feeds.top), desc(feeds.createdAt), desc(feeds.updatedAt)],
            offset: page_num * limit_num,
            limit: limit_num + 1,
        }))).map(({ content, hashtags, summary, ai_summary, ...other }: any) => {
            // 封面就取正文第一张图 —— 打码的图也照用：卡片封面只截中间一小块，
            // 作者认可这个程度（2026-10-28 明确要求"封面可见无所谓"）
            const avatar = extractImageWithMetadata(content);
            const plainText = stripMarkdown(maskGlassTagged(content, viewer));
            const taggedSummary = maskGlassTagged(summary, viewer);
            return {
                // 打码段用哨兵夹着假字，前端据此套毛玻璃罩子（见 FeedCard）
                summary: balanceGlassTags(taggedSummary.length > 0 ? taggedSummary : makeSummary(plainText, 100)),
                hashtags: hashtags.map(({ hashtag }: any) => hashtag),
                ai_summary: gateAiSummary(content, ai_summary, admin, uid),
                avatar,
                ...other
            };
        });

        let hasNext = false;
        if (feed_list.length === limit_num + 1) {
            feed_list.pop();
            hasNext = true;
        }

        const data = { size: size[0].count, data: feed_list, hasNext };

        if (type === undefined || type === 'normal' || type === '') {
            // 只有游客版可以进公共缓存
            if (typeof uid !== 'number') {
                await profileAsync(c, 'feed_list_cache_set', () => cache.set(cacheKey, data));
            }
        }

        // 列表开浏览器缓存（60s），详情/adjacent 不开
        applyCacheControl(c, uid, 300, 60);

        return c.json(data);
    });

    // GET /feed/timeline
    app.get('/timeline', async (c) => {
        const db = c.get('db');
        const where = and(eq(feeds.draft, 0), eq(feeds.listed, 1));
        const data = await profileAsync(c, 'feed_timeline_db', () => db.query.feeds.findMany({
            where: where,
            columns: { id: true, title: true, createdAt: true },
            orderBy: [desc(feeds.createdAt), desc(feeds.updatedAt)],
        }));
        c.header('cache-control', 'public, max-age=0, must-revalidate, s-maxage=600');
        return c.json(data);
    });

    // POST /feed - Create feed
    app.post('/', async (c) => {
        const db = c.get('db');
        const cache = c.get('cache');
        const serverConfig = c.get('serverConfig');
        const env = c.get('env');
        const admin = c.get('admin');
        const uid = c.get('uid');
        const body = await profileAsync(c, 'feed_create_parse', () => c.req.json());
        const { title, alias, listed, content, summary, draft, tags, createdAt, show_toc, ai_summary_enabled } = body;

        if (!admin) {
            return c.text('Permission denied', 403);
        }

        if (!title) {
            return c.text('Title is required', 400);
        }
        if (!content) {
            return c.text('Content is required', 400);
        }

        const exist = await profileAsync(c, 'feed_create_existing', () => db.query.feeds.findFirst({
            where: eq(feeds.content, content)
        }));

        if (exist) {
            return c.text('Content already exists', 400);
        }

        const date = createdAt ? new Date(createdAt) : new Date();

        if (!uid) {
            return c.text('User ID is required', 400);
        }

        const result = await profileAsync(c, 'feed_create_insert', () => db.insert(feeds).values({
            title,
            content,
            summary,
            ai_summary: "",
            ai_summary_status: "idle",
            ai_summary_error: "",
            uid,
            alias,
            listed: listed ? 1 : 0,
            draft: draft ? 1 : 0,
            show_toc: show_toc ? 1 : 0,
            // 不传 = 默认开启（跟老文章一致）
            ai_summary_enabled: ai_summary_enabled === undefined ? 1 : ai_summary_enabled ? 1 : 0,
            createdAt: date,
            updatedAt: date
        }).returning({ insertedId: feeds.id }));

        await profileAsync(c, 'feed_create_tags', () => bindTagToPost(db, result[0].insertedId, tags));
        await indexFeedLinksForHealth(c, result[0].insertedId, content);
        await profileAsync(c, 'feed_create_ai_queue', () => syncFeedAISummaryQueueState(db, serverConfig, env, result[0].insertedId, {
            draft: Boolean(draft),
            updatedAt: date,
            resetSummary: true,
            aiSummaryEnabled: ai_summary_enabled === undefined ? true : Boolean(ai_summary_enabled),
        }));
        await profileAsync(c, 'feed_create_cache_invalidate', () => cache.deletePrefix('feeds_'));
        await profileAsync(c, 'feed_create_cdn_purge', () => purgeCdnForFeed(env, c.req.header('host') || '', result[0].insertedId, alias || null));

        if (result.length === 0) {
            return c.text('Failed to insert', 500);
        } else {
            return c.json(result[0]);
        }
    });

    // GET /feed/:id
    app.get('/:id', async (c) => {
        const db = c.get('db');
        const cache = c.get('cache');
        const clientConfig = c.get('clientConfig');
        const admin = c.get('admin');
        const uid = c.get('uid');
        const id = c.req.param('id');
        const id_num = parseFeedId(id);
        const cacheKey = id_num === null ? `feed_alias_${id}` : `feed_id_${id_num}`;
        const where = id_num === null ? eq(feeds.alias, id) : eq(feeds.id, id_num);

        const feed = await profileAsync(c, 'feed_detail_cache_db', () => cache.getOrSet(cacheKey, () => db.query.feeds.findFirst({
            where,
            with: {
                hashtags: {
                    columns: {},
                    with: {
                        hashtag: { columns: { id: true, name: true } }
                    }
                },
                user: { columns: { id: true, username: true, avatar: true } }
            }
        })));

        if (!feed) {
            return c.text('Not found', 404);
        }

        if (feed.draft && feed.uid !== uid && !admin) {
            return c.text('Permission denied', 403);
        }

        const { hashtags, ...other } = feed;
        const hashtags_flatten = hashtags.map((f: any) => f.hashtag);

        // update visits using HyperLogLog for efficient UV estimation
        const enableVisit = await profileAsync(c, 'feed_detail_counter_flag', () => clientConfig.getOrDefault('counter.enabled', true));
        let pv = 0;
        let uv = 0;

        if (enableVisit) {
            const ip = c.req.header('cf-connecting-ip') || c.req.header('x-real-ip') || "UNK";
            const visitorKey = `${ip}`;

            const stats = await profileAsync(c, 'feed_detail_stats_lookup', () => db.query.visitStats.findFirst({
                where: eq(visitStats.feedId, feed.id)
            }));

            const hll = new HyperLogLog(stats?.hllData);
            hll.add(visitorKey);
            const newHllData = hll.serialize();

            if (!stats) {
                // 首次访问：并发时两个请求都会走到这里，靠主键冲突让其中一个落空（onConflictDoNothing）
                const inserted = await profileAsync(c, 'feed_detail_stats_insert', () => db.insert(visitStats)
                    .values({ feedId: feed.id, pv: 1, hllData: newHllData })
                    .onConflictDoNothing()
                    .returning({ feedId: visitStats.feedId }));

                if (inserted.length > 0) {
                    pv = 1;
                    uv = Math.round(hll.count());
                } else {
                    // 别人先插进去了：把他刚写进去的 HLL 读回来合并，
                    // 别拿"只含当前访客"的 hllData 整体覆盖，否则会抹掉他的 UV
                    const winner = await profileAsync(c, 'feed_detail_stats_reload', () => db.query.visitStats.findFirst({
                        where: eq(visitStats.feedId, feed.id)
                    }));
                    const merged = new HyperLogLog(winner?.hllData);
                    merged.add(visitorKey);
                    await profileAsync(c, 'feed_detail_stats_update', () => db.update(visitStats)
                        .set({ pv: sql`${visitStats.pv} + 1`, hllData: merged.serialize(), updatedAt: new Date() })
                        .where(eq(visitStats.feedId, feed.id)));
                    const after = await profileAsync(c, 'feed_detail_stats_reread', () => db.query.visitStats.findFirst({
                        where: eq(visitStats.feedId, feed.id)
                    }));
                    pv = after?.pv ?? 1;
                    uv = Math.round(merged.count());
                }
            } else {
                // ⚠️ pv 用 SQL 自增，别用"读出来 +1 再写回"：并发浏览会互相覆盖、少计
                await profileAsync(c, 'feed_detail_stats_update', () => db.update(visitStats)
                    .set({ pv: sql`${visitStats.pv} + 1`, hllData: newHllData, updatedAt: new Date() })
                    .where(eq(visitStats.feedId, feed.id)));

                pv = stats.pv + 1;
                // HLL 仍是"读→合并→写回"，并发下可能丢一次基数更新（只影响 UV 估算，不影响 PV）
                uv = Math.round(hll.count());
            }

            // Keep recording to visits table for backup/history
            await profileAsync(c, 'feed_detail_visit_insert', () => db.insert(visits).values({ feedId: feed.id, ip: ip }));
        }

        // 隐藏段：作者看原文、登录用户看 `[glass]` 原文、游客全打码。
        // ⚠️ 必须写在 `cache.getOrSet`（上面取 feed 那里）之外：缓存里存的是数据库原始行、
        // 所有人共用，只有这里组装给响应的 content 才能按视角区分。
        const viewer = viewerOf(admin, uid);
        const result = {
            ...other,
            content: renderGlass(other.content, viewer),
            // 摘要也要挡：详情页自己不显示摘要，但摘要里可能抄了隐藏段原话，
            // 直接发原文等于给 F12 留了个后门。作者仍拿原文（写作页要用它还原）
            summary: viewer === 'owner'
                ? other.summary
                : balanceGlassTags(maskGlassTagged(other.summary ?? '', viewer)),
            hashtags: hashtags_flatten,
            pv,
            uv,
        };

        // AI 摘要按标记分档（详见 `gateAiSummary`）
        result.ai_summary = gateAiSummary(other.content, other.ai_summary, admin, uid);

        // 登录用户看到的是原文 ⇒ 这份响应绝不能进 CDN；草稿一律不缓存
        if (feed.draft) {
            c.header('cache-control', 'private, no-store');
        } else {
            applyCacheControl(c, uid, 60);
        }

        return c.json(result);
    });

    // GET /feed/adjacent/:id
    app.get("/adjacent/:id", async (c) => {
        const db = c.get('db');
        const cache = c.get('cache');
        const admin = c.get('admin');
        const uid = c.get('uid');
        // 卡片摘要按视角算 ⇒ 缓存键必须带视角，否则游客版会把登录用户的原文顶掉（反之亦然）
        const viewer = viewerOf(admin, uid);
        const id = c.req.param('id');
        let id_num = parseFeedId(id);

        if (id_num === null) {
            const aliasRecord = await profileAsync(c, 'feed_adjacent_alias_lookup', () => db.select({ id: feeds.id }).from(feeds).where(eq(feeds.alias, id)));
            if (aliasRecord.length === 0) {
                return c.text("Not found", 404);
            }
            id_num = aliasRecord[0].id;
        }

        const feed = await profileAsync(c, 'feed_adjacent_current', () => db.query.feeds.findFirst({
            where: eq(feeds.id, id_num),
            columns: { createdAt: true },
        }));

        if (!feed) {
            return c.text("Not found", 404);
        }

        const created_at = feed.createdAt;

        function formatAndCacheData(feed: any, feedDirection: "previous_feed" | "next_feed") {
            if (feed) {
                const hashtags_flatten = feed.hashtags.map((f: any) => f.hashtag);
                const plainText = stripMarkdown(maskGlassTagged(feed.content, viewer));
                const taggedSummary = maskGlassTagged(feed.summary, viewer);
                const summary = balanceGlassTags(taggedSummary.length > 0
                    ? taggedSummary
                    : makeSummary(plainText, 50));
                const cacheKey = `${feed.id}_${feedDirection}_${id_num}_${viewer}`;
                const cacheData = {
                    id: feed.id,
                    title: feed.title,
                    summary: summary,
                    hashtags: hashtags_flatten,
                    createdAt: feed.createdAt,
                    updatedAt: feed.updatedAt,
                };
                cache.set(cacheKey, cacheData);
                return cacheData;
            }
            return null;
        }

        const getPreviousFeed = async () => {
            const previousFeedCached = await profileAsync(c, 'feed_adjacent_prev_cache', () => cache.getBySuffix(`previous_feed_${id_num}_${viewer}`));
            if (previousFeedCached && previousFeedCached.length > 0) {
                return previousFeedCached[0];
            } else {
                const tempPreviousFeed = await profileAsync(c, 'feed_adjacent_prev_db', () => db.query.feeds.findFirst({
                    where: and(and(eq(feeds.draft, 0), eq(feeds.listed, 1)), lt(feeds.createdAt, created_at)),
                    orderBy: [desc(feeds.createdAt)],
                    with: {
                        hashtags: {
                            columns: {},
                            with: { hashtag: { columns: { id: true, name: true } } }
                        },
                        user: { columns: { id: true, username: true, avatar: true } }
                    },
                }));
                return formatAndCacheData(tempPreviousFeed, "previous_feed");
            }
        };

        const getNextFeed = async () => {
            const nextFeedCached = await profileAsync(c, 'feed_adjacent_next_cache', () => cache.getBySuffix(`next_feed_${id_num}_${viewer}`));
            if (nextFeedCached && nextFeedCached.length > 0) {
                return nextFeedCached[0];
            } else {
                const tempNextFeed = await profileAsync(c, 'feed_adjacent_next_db', () => db.query.feeds.findFirst({
                    where: and(and(eq(feeds.draft, 0), eq(feeds.listed, 1)), gt(feeds.createdAt, created_at)),
                    orderBy: [asc(feeds.createdAt)],
                    with: {
                        hashtags: {
                            columns: {},
                            with: { hashtag: { columns: { id: true, name: true } } }
                        },
                        user: { columns: { id: true, username: true, avatar: true } }
                    },
                }));
                return formatAndCacheData(tempNextFeed, "next_feed");
            }
        };

        const [previousFeed, nextFeed] = await Promise.all([getPreviousFeed(), getNextFeed()]);
        // 登录用户/作者拿到的摘要含隐藏段原文 ⇒ 不能标 public，否则 CDN 会把原文发给游客
        applyCacheControl(c, uid, 600);
        return c.json({ previousFeed, nextFeed });
    });

    // POST /feed/:id - Update feed
    app.post('/:id', async (c) => {
        const db = c.get('db');
        const cache = c.get('cache');
        const serverConfig = c.get('serverConfig');
        const env = c.get('env');
        const admin = c.get('admin');
        const uid = c.get('uid');
        const id = c.req.param('id');
        const body = await profileAsync(c, 'feed_update_parse', () => c.req.json());
        const { title, listed, content, summary, alias, draft, top, tags, createdAt, show_toc, ai_summary_enabled } = body;

        const id_num = parseInt(id);
        const feed = await profileAsync(c, 'feed_update_lookup', () => db.query.feeds.findFirst({ where: eq(feeds.id, id_num) }));

        if (!feed) {
            return c.text('Not found', 404);
        }

        if (feed.uid !== uid && !admin) {
            return c.text('Permission denied', 403);
        }

        const contentChanged = content && content !== feed.content;
        const isDraft = draft !== undefined ? draft : (feed.draft === 1);
        const shouldQueueAISummary = (contentChanged && !isDraft) || (!isDraft && feed.draft === 1 && !feed.ai_summary);

        // 单篇 AI 摘要开关：请求里不传就沿用库里的值。
        // 关掉时要把已有摘要一起清掉（否则详情页还挂着旧的），打开时要重新排一次队。
        const aiEnabledNext = ai_summary_enabled === undefined ? feed.ai_summary_enabled === 1 : Boolean(ai_summary_enabled);
        const aiToggledOff = !aiEnabledNext && feed.ai_summary_enabled === 1;
        const aiToggledOn = aiEnabledNext && feed.ai_summary_enabled === 0;
        const aiToggleChanged = aiToggledOff || aiToggledOn;
        const clearAISummary = Boolean(shouldQueueAISummary) || aiToggleChanged;

        const updateTime = new Date();

        await profileAsync(c, 'feed_update_db', () => db.update(feeds).set({
            title,
            content,
            summary,
            ai_summary: clearAISummary ? "" : undefined,
            ai_summary_status: isDraft || aiToggledOff ? "idle" : undefined,
            ai_summary_error: clearAISummary || isDraft ? "" : undefined,
            alias,
            top,
            // ⚠️ 未传就保持原值：以前无条件写 `listed ? 1 : 0`，前端只改标题时会把文章静默下架
            listed: listed === undefined ? undefined : listed ? 1 : 0,
            draft: draft === undefined ? undefined : draft ? 1 : 0,
            show_toc: show_toc === undefined ? undefined : show_toc ? 1 : 0,
            ai_summary_enabled: ai_summary_enabled === undefined ? undefined : ai_summary_enabled ? 1 : 0,
            createdAt: createdAt ? new Date(createdAt) : undefined,
            updatedAt: updateTime
        }).where(eq(feeds.id, id_num)));

        if (tags) {
            await profileAsync(c, 'feed_update_tags', () => bindTagToPost(db, id_num, tags));
        }

        // 只改标题/置顶时正文没变，索引就不必重算
        await indexFeedLinksForHealth(c, id_num, content);

        if (shouldQueueAISummary || isDraft || aiToggleChanged) {
            await profileAsync(c, 'feed_update_ai_queue', () => syncFeedAISummaryQueueState(db, serverConfig, env, id_num, {
                draft: Boolean(isDraft),
                updatedAt: updateTime,
                resetSummary: Boolean(shouldQueueAISummary) || aiToggleChanged,
                aiSummaryEnabled: aiEnabledNext,
            }));
        }

        await profileAsync(c, 'feed_update_cache_invalidate', () => clearFeedCache(cache, id_num, feed.alias, alias || null));
        await profileAsync(c, 'feed_update_cdn_purge', () => purgeCdnForFeed(env, c.req.header('host') || '', id_num, alias || null));
        return c.text('Updated');
    });

    // POST /feed/top/:id
    app.post('/top/:id', async (c) => {
        const db = c.get('db');
        const cache = c.get('cache');
        const env = c.get('env');
        const admin = c.get('admin');
        const uid = c.get('uid');
        const id = c.req.param('id');
        const body = await profileAsync(c, 'feed_top_parse', () => c.req.json());
        const { top } = body;

        const id_num = parseInt(id);
        const feed = await profileAsync(c, 'feed_top_lookup', () => db.query.feeds.findFirst({ where: eq(feeds.id, id_num) }));

        if (!feed) {
            return c.text('Not found', 404);
        }

        if (feed.uid !== uid && !admin) {
            return c.text('Permission denied', 403);
        }

        await profileAsync(c, 'feed_top_db', () => db.update(feeds).set({ top }).where(eq(feeds.id, feed.id)));
        await profileAsync(c, 'feed_top_cache_invalidate', () => clearFeedCache(cache, feed.id, feed.alias, feed.alias));
        await profileAsync(c, 'feed_top_cdn_purge', () => purgeCdnForFeed(env, c.req.header('host') || '', feed.id, feed.alias));
        return c.text('Updated');
    });

    // DELETE /feed/:id
    app.delete('/:id', async (c) => {
        const db = c.get('db');
        const cache = c.get('cache');
        const env = c.get('env');
        const admin = c.get('admin');
        const uid = c.get('uid');
        const id = c.req.param('id');

        const id_num = parseInt(id);
        const feed = await profileAsync(c, 'feed_delete_lookup', () => db.query.feeds.findFirst({ where: eq(feeds.id, id_num) }));

        if (!feed) {
            return c.text('Not found', 404);
        }

        if (feed.uid !== uid && !admin) {
            return c.text('Permission denied', 403);
        }

        await profileAsync(c, 'feed_delete_db', () => db.delete(feeds).where(eq(feeds.id, id_num)));

        // 图片跟着文章走：只有"全站再也没人引用"的那些才删（同一张图可能被别的文章用着）
        // ⚠️ 必须在上面那行**之后**：文章还在库里的时候，「还有人引用吗」永远为真
        await profileAsync(c, 'feed_delete_images', () =>
            deleteOrphanImagesFromText(db, env, `${feed.content}\n${feed.summary ?? ''}`),
        );

        await profileAsync(c, 'feed_delete_cache_invalidate', () => clearFeedCache(cache, id_num, feed.alias, null));
        await profileAsync(c, 'feed_delete_cdn_purge', () => purgeCdnForFeed(env, c.req.header('host') || '', id_num, feed.alias));
        return c.text('Deleted');
    });
    return app;
}

export function SearchService(): Hono<{
    Bindings: Env;
    Variables: Variables;
}> {
    const app = new Hono<{
        Bindings: Env;
        Variables: Variables;
    }>();

    // GET /search/:keyword
    app.get('/:keyword', async (c) => {
        const db = c.get('db');
        const cache = c.get('cache');
        const admin = c.get('admin');
        const uid = c.get('uid');
        const page = c.req.query('page');
        const limit = c.req.query('limit');
        let keyword = c.req.param('keyword') || '';
        try {
            // Hono 可能已经解码过一次；已解码的文本里带裸 `%`（搜「100%」）会让 decodeURI 抛错
            keyword = decodeURI(keyword);
        } catch {
            // 解不开就按原样搜，别把 500 抛给搜索页
        }
        const page_num = parsePageParam(page, 1, 10_000) - 1;
        const limit_num = parsePageParam(limit, 20, 50);

        if (keyword === undefined || keyword.trim().length === 0) {
            return c.json({ size: 0, data: [], hasNext: false });
        }

        /**
         * ⚠️ 缓存里只存**游客版**（已排 draft）的原始行，键上也标了 `guest`。
         * 以前键是 `search_${keyword}` 且不看视角：管理员搜一次（他那版不排 draft），
         * 含草稿的行就进了公共缓存，游客搜同一个词直接吃这份 —— 标题/摘要/别名全是明文，
         * 后面只做 `maskGlassTagged` 打码，不会再把草稿过滤掉。管理员的查询不进缓存。
         */
        const cacheKey = `search_guest_${keyword}`;
        const viewer = viewerOf(admin, uid);
        const searchKeyword = `%${keyword}%`;
        const whereClause = or(
            like(feeds.title, searchKeyword),
            like(feeds.content, searchKeyword),
            like(feeds.summary, searchKeyword),
            like(feeds.alias, searchKeyword)
        );

        const runSearch = () => db.query.feeds.findMany({
            where: admin ? whereClause : and(whereClause, eq(feeds.draft, 0)),
            columns: admin ? undefined : { draft: false, listed: false },
            with: {
                hashtags: {
                    columns: {},
                    with: { hashtag: { columns: { id: true, name: true } } }
                },
                user: { columns: { id: true, username: true, avatar: true } }
            },
            orderBy: [desc(feeds.createdAt), desc(feeds.updatedAt)],
        });

        // 读者与游客拿的是同一批行（都排掉了 draft），打码在上面的 map 里按视角做，
        // 所以读者可以复用游客缓存，管理员必须绕过缓存。
        const rawRows = await profileAsync(c, 'feed_search_db', () =>
            admin ? runSearch() : cache.getOrSet(cacheKey, runSearch),
        );

        const feed_list = (rawRows as any[]).map(({ content, hashtags, summary, ai_summary, ...other }: any) => {
            const plainText = stripMarkdown(maskGlassTagged(content, viewer));
            const taggedSummary = maskGlassTagged(summary, viewer);
            return {
                summary: balanceGlassTags(taggedSummary.length > 0 ? taggedSummary : makeSummary(plainText, 100)),
                hashtags: hashtags.map(({ hashtag }: any) => hashtag),
                // 搜索也是公开出口：按标记分档给 AI 摘要
                ai_summary: gateAiSummary(content, ai_summary, admin, uid),
                ...other
            };
        });

        if (feed_list.length <= page_num * limit_num) {
            return c.json({ size: feed_list.length, data: [], hasNext: false });
        } else if (feed_list.length <= page_num * limit_num + limit_num) {
            return c.json({ size: feed_list.length, data: feed_list.slice(page_num * limit_num), hasNext: false });
        } else {
            return c.json({
                size: feed_list.length,
                data: feed_list.slice(page_num * limit_num, page_num * limit_num + limit_num),
                hasNext: true
            });
        }
    });
    return app;
}
