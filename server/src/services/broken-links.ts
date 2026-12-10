/**
 * 外链体检（broken links）。
 *
 * 目标：不用自己点开、也不用等访客反馈，后台就能知道"哪篇帖子里的哪条外链已经死了"。
 *
 * 数据流：
 *   1. 文章保存时（POST /feed、POST /feed/:id）→ `syncFeedLinks` 把正文里的外链拆进 `feed_links`；
 *   2. 独立 cron 触发（wrangler.toml 里第二条表达式）→ `brokenLinkCrontab` 索引改过的文章 + 探一小批；
 *   3. 后台页面读 `buildBrokenLinksReport` → 按帖子分组，失效的排前面，直接链回帖子。
 *
 * ⚠️ 这个功能跑在 **Cloudflare Workers 免费版**上，两条硬约束决定了下面所有数值：
 *   - 单次 invocation 最多 50 个 subrequest（付费 1000）；
 *   - 单次 invocation 的 CPU 时间很紧（10ms 量级，不含 I/O 等待）。
 *   所以：检测独占一个 cron 触发器（不和友链抓取抢额度）、每轮只探十几条、
 *   跳转一律不跟随（一次跳转就是一次额外 subrequest）、单轮再压一道硬上限。
 *
 * 判定口径（宁漏不误报 —— 误报会让整份报告失去可信度）：
 *   - `404` / `410` / 明确的非法 URL → `broken`（确定失效，可以直接去修）；
 *   - `2xx` / `3xx` → `ok`；
 *   - `401/403/405/406/415/429/451/999` → `warning`（站点在挡机器，人打开是好的，永不升级）；
 *   - `5xx` 与网络层错误（DNS/超时/TLS/连接重置）→ `warning`，**连续 3 次**才升级成 `broken`。
 *     免费版轮转一轮约 30 小时，3 次 ≈ 4 天，等于"抖一下不算死，真挂了四天后才标红"。
 *   - 人工「忽略此条」→ `ignored`，不再检测、不再出现在默认报告里。
 */

import { asc, desc, eq, gt, inArray, sql } from "drizzle-orm";
import { Hono } from "hono";
import type { AppContext, DB } from "../core/hono-types";
import { feeds, feedLinks } from "../db/schema";
import { extractExternalLinks, hashLinkUrl, isUnfetchableHost } from "../utils/feed-links";

export const FEED_LINK_STATUSES = ["unchecked", "ok", "broken", "warning", "ignored"] as const;
export type FeedLinkStatus = (typeof FEED_LINK_STATUSES)[number];

const DEFAULT_UA = "Rin-LinkCheck/0.1.0";

/**
 * 每轮探多少条。免费版 50 subrequest / 次调用，每条链接最多 2 次请求（HEAD + 可能 GET），
 * 12 × 2 = 24，留足余量给同一次调用里的 DB 查询与其它开销。
 */
const DEFAULT_BATCH_SIZE = 12;
const MAX_BATCH_SIZE = 20;
/** 单轮 subrequest 硬上限：真超了就地收手，别等 Cloudflare 抛异常（抛了会被误判成死链） */
const MAX_SUBREQUESTS_PER_RUN = 40;
/** 连续多少次"还没通过"才把 5xx / 网络错误升级成 broken */
const FAIL_STREAK_TO_BREAK = 3;

const DEFAULT_TIMEOUT_MS = 8000;
const MAX_SELF_HOSTS = 8;
const INSERT_CHUNK = 10;
/** 单篇正文里最多登记多少条外链（防一篇超长文章把整轮预算吃光） */
const MAX_LINKS_PER_FEED = 200;
/** 手动"立即检测"的最小间隔，防连点把 cron 的额度一起烧掉 */
const MANUAL_SCAN_COOLDOWN_MS = 60_000;

/** serverConfig 里用到的键 */
export const FEED_LINK_CONFIG_KEYS = {
    enable: "broken_link_enable",
    ua: "broken_link_ua",
    batchSize: "broken_link_batch_size",
    timeoutMs: "broken_link_timeout_ms",
    includeImages: "broken_link_include_images",
    selfHosts: "broken_link_self_hosts",
    watermark: "broken_link_index_watermark",
    reindexCursor: "broken_link_reindex_cursor",
    lastManualScan: "broken_link_last_manual_scan",
} as const;

export interface ConfigReader {
    get(key: string): Promise<unknown>;
    set(key: string, value: unknown): Promise<void>;
    getOrDefault<T>(key: string, defaultValue: T): Promise<T>;
}

export interface FeedLinkSettings {
    enable: boolean;
    ua: string;
    batchSize: number;
    timeoutMs: number;
    includeImages: boolean;
    selfHosts: string[];
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
    const parsed = typeof value === "number" ? value : Number.parseInt(String(value ?? ""), 10);
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, Math.trunc(parsed)));
}

function parseHostList(value: unknown): string[] {
    const raw = Array.isArray(value) ? value.join(",") : String(value ?? "");
    return raw
        .split(/[,\s]+/)
        .map((item) => item.trim().toLowerCase())
        .filter((item) => item.length > 0 && item.includes("."));
}

export async function resolveFeedLinkSettings(config: ConfigReader): Promise<FeedLinkSettings> {
    const enable = await config.getOrDefault(FEED_LINK_CONFIG_KEYS.enable, true);
    const ua = String((await config.getOrDefault(FEED_LINK_CONFIG_KEYS.ua, DEFAULT_UA)) || DEFAULT_UA);
    const batchSize = clampInt(
        await config.getOrDefault(FEED_LINK_CONFIG_KEYS.batchSize, DEFAULT_BATCH_SIZE),
        1,
        MAX_BATCH_SIZE,
        DEFAULT_BATCH_SIZE,
    );
    const timeoutMs = clampInt(
        await config.getOrDefault(FEED_LINK_CONFIG_KEYS.timeoutMs, DEFAULT_TIMEOUT_MS),
        2000,
        20000,
        DEFAULT_TIMEOUT_MS,
    );
    const includeImages = Boolean(await config.getOrDefault(FEED_LINK_CONFIG_KEYS.includeImages, false));
    const selfHosts = parseHostList(await config.getOrDefault(FEED_LINK_CONFIG_KEYS.selfHosts, ""));

    return {
        enable: Boolean(enable),
        ua,
        batchSize,
        timeoutMs,
        includeImages,
        selfHosts,
    };
}

/**
 * 把"自己的域名"登记进配置。
 *
 * 不用让用户手填：写文章、点扫描的请求里就带着 host 头，顺手记下来即可。
 * 不登记的话，正文里指向自己站点的绝对链接会被当成外链去测 ——
 * Worker 不能 fetch 自己的域名，必然报连接失败，白白多出一堆假死链。
 *
 * ⚠️ 只靠这个还不够：管理员部署后一直不开后台时，cron 会先跑起来。
 *    所以 `brokenLinkCrontab` 里还有一道闸 —— 这台机器一个域名都没登记时，只做索引不探测。
 */
export async function rememberSelfHost(config: ConfigReader, host: string | null | undefined): Promise<void> {
    const value = String(host ?? "").toLowerCase().trim().split(":")[0];
    if (!value || !value.includes(".")) return;

    const current = parseHostList(await config.getOrDefault(FEED_LINK_CONFIG_KEYS.selfHosts, ""));
    if (current.includes(value)) return;

    const next = [...current, value].slice(-MAX_SELF_HOSTS);
    await config.set(FEED_LINK_CONFIG_KEYS.selfHosts, next.join(","));
}

/* ========================================================================== */
/* 索引：正文 → feed_links 行                                                  */
/* ========================================================================== */

export interface SyncFeedLinksResult {
    added: number;
    removed: number;
    kept: number;
    /** 正文里的外链超过单篇上限、被舍掉的条数（不静默吞：调用方该打日志） */
    truncated: number;
}

/**
 * 让某篇帖子的外链索引和正文保持一致。
 *
 * 已有链接**保留原来的探测结论**（含 `ignored`）：改个错别字不该让全篇外链重新排一轮队，
 * 也不该把人工"忽略"过的链接重新拉回报告。
 * 正文里已经不存在的链接直接删掉（判死的链接被作者修掉了，报告里就该消失）。
 */
export async function syncFeedLinks(
    db: DB,
    feedId: number,
    content: string,
    settings: FeedLinkSettings,
): Promise<SyncFeedLinksResult> {
    // 多取一条用来判断"是不是被上限截断了"
    const extracted = extractExternalLinks(content ?? "", {
        selfHosts: settings.selfHosts,
        includeImages: settings.includeImages,
        limit: MAX_LINKS_PER_FEED + 1,
    });
    const truncated = extracted.length > MAX_LINKS_PER_FEED ? extracted.length - MAX_LINKS_PER_FEED : 0;
    const accepted = truncated > 0 ? extracted.slice(0, MAX_LINKS_PER_FEED) : extracted;

    const wanted = new Map(
        accepted.map((link) => [hashLinkUrl(link.url), link] as const),
    );

    const existing = await db
        .select({
            id: feedLinks.id,
            urlHash: feedLinks.urlHash,
            url: feedLinks.url,
            host: feedLinks.host,
            kind: feedLinks.kind,
        })
        .from(feedLinks)
        .where(eq(feedLinks.feedId, feedId));

    const existingByHash = new Map(existing.map((row) => [row.urlHash, row] as const));

    const removedIds = existing
        .filter((row) => !wanted.has(row.urlHash))
        .map((row) => row.id);

    if (removedIds.length > 0) {
        await db.delete(feedLinks).where(inArray(feedLinks.id, removedIds));
    }

    // 已存在但展示用的 url/host/kind 变了（例如作者把 http 改成 https）→ 顺手同步
    const toUpdate = [...wanted.entries()]
        .map(([hash, link]) => ({ link, row: existingByHash.get(hash) }))
        .filter((item) => item.row && (item.row.url !== item.link.url || item.row.host !== item.link.host || item.row.kind !== item.link.kind));

    for (const item of toUpdate) {
        if (!item.row) continue;
        await db
            .update(feedLinks)
            .set({ url: item.link.url, host: item.link.host, kind: item.link.kind, updatedAt: new Date() })
            .where(eq(feedLinks.id, item.row.id));
    }

    const toInsert = [...wanted.entries()]
        .filter(([hash]) => !existingByHash.has(hash))
        .map(([hash, link]) => ({
            feedId,
            url: link.url,
            urlHash: hash,
            host: link.host,
            kind: link.kind,
            status: "unchecked" as FeedLinkStatus,
            error: "",
            finalUrl: "",
        }));

    for (let index = 0; index < toInsert.length; index += INSERT_CHUNK) {
        const chunk = toInsert.slice(index, index + INSERT_CHUNK);
        if (chunk.length === 0) continue;
        await db.insert(feedLinks).values(chunk);
    }

    return {
        added: toInsert.length,
        removed: removedIds.length,
        kept: existing.length - removedIds.length,
        truncated,
    };
}

/**
 * 增量索引的水位线。
 *
 * ⚠️ 不能只用时间：`feeds.updated_at` 是**秒**精度（`unixepoch()`），同一秒里连着发/改的几篇
 * 会撞在同一个值上 —— 只存 `max(updated_at)` 再 `>` 比较，同一秒里排在后面的那几篇永远捞不到
 * （等于永久漏检）。所以存成 `"<秒>:<id>"` 复合游标，比较时是 `(updated_at, id)` 的字典序：
 * `updated_at > s OR (updated_at = s AND id > i)` —— 不重不漏。
 */
interface IndexWatermark {
    seconds: number;
    id: number;
}

function unixSeconds(value: Date | number): number {
    const ms = typeof value === "number" ? value : new Date(value).getTime();
    return Math.floor(ms / 1000);
}

function parseWatermark(raw: unknown): IndexWatermark | null {
    const text = String(raw ?? "").trim();
    if (!text) return null;
    const [secondsText, idText] = text.split(":");
    const seconds = Number.parseInt(secondsText ?? "", 10);
    if (!Number.isFinite(seconds) || seconds <= 0) return null;
    const id = Number.parseInt(idText ?? "", 10);
    return { seconds, id: Number.isFinite(id) && id > 0 ? id : 0 };
}

function formatWatermark(seconds: number, id: number): string {
    return `${seconds}:${id}`;
}

/**
 * 增量索引：只处理"上次索引之后被改过"的文章。
 *
 * 全量扫每轮读全表正文太重，而免费版的 CPU 预算更紧 —— 所以每轮只吃一小撮（默认 10 篇）。
 */
export async function syncChangedFeeds(
    db: DB,
    config: ConfigReader,
    settings: FeedLinkSettings,
    limit = 10,
): Promise<{ scanned: number; added: number; removed: number; truncated: number }> {
    const watermark = parseWatermark(await config.getOrDefault(FEED_LINK_CONFIG_KEYS.watermark, ""));

    const whereClause = watermark
        ? sql`(${feeds.updatedAt} > ${watermark.seconds} OR (${feeds.updatedAt} = ${watermark.seconds} AND ${feeds.id} > ${watermark.id}))`
        : sql`1 = 1`;

    const rows = await db
        .select({ id: feeds.id, content: feeds.content, updatedAt: feeds.updatedAt })
        .from(feeds)
        .where(whereClause)
        .orderBy(asc(feeds.updatedAt), asc(feeds.id))
        .limit(limit);

    let added = 0;
    let removed = 0;
    let truncated = 0;

    for (const row of rows) {
        const result = await syncFeedLinks(db, row.id, row.content, settings);
        added += result.added;
        removed += result.removed;
        truncated += result.truncated;
    }

    const last = rows[rows.length - 1];
    if (last) {
        await config.set(
            FEED_LINK_CONFIG_KEYS.watermark,
            formatWatermark(unixSeconds(last.updatedAt), last.id),
        );
    }

    return { scanned: rows.length, added, removed, truncated };
}

/**
 * 全量重建索引（不动已有链接的检测结论）。
 *
 * 分批做：每轮只处理 `limit` 篇（按 feed id 递增），游标记在配置里；扫完最后一篇才推进水位线。
 */
export async function rebuildFeedLinkIndex(
    db: DB,
    config: ConfigReader,
    settings: FeedLinkSettings,
    limit = 20,
): Promise<{ scanned: number; added: number; removed: number; remaining: number }> {
    const rawCursor = Number(await config.getOrDefault(FEED_LINK_CONFIG_KEYS.reindexCursor, 0)) || 0;

    const rows = await db
        .select({ id: feeds.id, content: feeds.content })
        .from(feeds)
        .where(rawCursor > 0 ? gt(feeds.id, rawCursor) : sql`1 = 1`)
        .orderBy(asc(feeds.id))
        .limit(limit);

    let added = 0;
    let removed = 0;

    for (const row of rows) {
        const result = await syncFeedLinks(db, row.id, row.content, settings);
        added += result.added;
        removed += result.removed;
    }

    const nextCursor = rows.length > 0 ? rows[rows.length - 1].id : 0;
    const remainingRows = await db
        .select({ total: sql<number>`count(*)` })
        .from(feeds)
        .where(nextCursor > 0 ? gt(feeds.id, nextCursor) : sql`1 = 0`);
    const remaining = Number(remainingRows[0]?.total ?? 0);

    if (remaining === 0) {
        await config.set(FEED_LINK_CONFIG_KEYS.reindexCursor, 0);
        // 全量扫完 ⇒ 水位线直接推到"当前最新一篇"，之后只有更新的文章才会被增量索引
        const latest = await db
            .select({ id: feeds.id, updatedAt: feeds.updatedAt })
            .from(feeds)
            .orderBy(desc(feeds.updatedAt), desc(feeds.id))
            .limit(1);
        const newest = latest[0];
        await config.set(
            FEED_LINK_CONFIG_KEYS.watermark,
            newest ? formatWatermark(unixSeconds(newest.updatedAt), newest.id) : "",
        );
    } else {
        await config.set(FEED_LINK_CONFIG_KEYS.reindexCursor, nextCursor);
    }

    return { scanned: rows.length, added, removed, remaining };
}

/* ========================================================================== */
/* 迁移未执行时的安静降级                                                      */
/* ========================================================================== */

let missingTableWarned = false;

/**
 * `feed_links` 表还没建出来（用户升级了代码但没跑 `bun run db:migrate`）。
 *
 * 这种情况**必须安静**：文章保存、cron 都还会照常跑，只是体检功能暂时不工作。
 * 每存一篇文章刷一条 `SQLiteError: no such table` 的红色日志，只会让人以为站坏了。
 */
export function isFeedLinkTableMissing(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error ?? "");
    return /no such table:?\s*feed_links/i.test(message);
}

export function warnMissingFeedLinkTableOnce(context: string): void {
    if (missingTableWarned) return;
    missingTableWarned = true;
    console.warn(
        `[link-health] skipped ${context}: table "feed_links" does not exist yet. ` +
        `Run \`bun run db:migrate\` to enable broken-link checking.`,
    );
}

/* ========================================================================== */
/* 探测                                                                       */
/* ========================================================================== */

export interface ProbeResult {
    status: FeedLinkStatus;
    httpStatus: number | null;
    error: string;
    finalUrl: string;
    /** 这次的失败"可能只是抖一下"：联网层错误或 5xx。连续几次才升级成 broken */
    upgradeable: boolean;
}

/** 单轮 subrequest 预算（跨多次探测共享），超了就本机收手 */
export interface RequestBudget {
    remaining: number;
}

export function createBudget(limit = MAX_SUBREQUESTS_PER_RUN): RequestBudget {
    return { remaining: limit };
}

class BudgetExhausted extends Error {
    constructor() {
        super("subrequest budget exhausted");
        this.name = "BudgetExhausted";
    }
}

/**
 * HTTP 状态 → 体检结论。只有 404/410 才算"确定死了"，其它一律先去待确认。
 * （403/429 是站点在挡机器，人打开是好的；5xx 可能是重启中 —— 都不该直接判死。）
 */
export function classifyHttpStatus(httpStatus: number): ProbeResult {
    if (httpStatus >= 200 && httpStatus < 400) {
        return { status: "ok", httpStatus, error: "", finalUrl: "", upgradeable: false };
    }
    if (httpStatus === 404 || httpStatus === 410) {
        return { status: "broken", httpStatus, error: `HTTP ${httpStatus}`, finalUrl: "", upgradeable: false };
    }
    // 只有真正的 5xx 才允许"连续几次后升级" —— 999（LinkedIn 那类反爬码）虽然数值大，
    // 语义是"我不想给你看"，不能因为叠了 500 的判断就被当成服务器故障。
    if (httpStatus >= 500 && httpStatus < 600) {
        return { status: "warning", httpStatus, error: `HTTP ${httpStatus}`, finalUrl: "", upgradeable: true };
    }
    return { status: "warning", httpStatus, error: `HTTP ${httpStatus}`, finalUrl: "", upgradeable: false };
}

function formatNetworkError(error: unknown): string {
    if (error instanceof Error) {
        if (error.name === "TimeoutError" || error.name === "AbortError") return "timeout";
        return error.message.slice(0, 140);
    }
    return String(error).slice(0, 140);
}

async function requestOnce(
    url: string,
    method: "HEAD" | "GET",
    settings: FeedLinkSettings,
    budget: RequestBudget,
): Promise<Response> {
    if (budget.remaining <= 0) {
        throw new BudgetExhausted();
    }
    budget.remaining -= 1;

    const response = await fetch(url, {
        method,
        /**
         * 绝不跟随跳转：每次跳转都是一次额外 subrequest，免费版一轮的额度会被几条短链吃光；
         * 副作用是 SSRF 也关上了一扇门（跳转目标不会被自动请求）。
         * 3xx 本身就是"链接还活着"的证据，够用了。
         */
        redirect: "manual",
        headers: {
            "user-agent": settings.ua,
            accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
        },
        signal: AbortSignal.timeout(settings.timeoutMs),
    });
    // 我们只要状态码，正文一律丢掉（GET 不读 body 就不会把整页拉下来）
    try {
        await response.body?.cancel();
    } catch {
        // 已经消费/已关闭，忽略
    }
    return response;
}

/** 3xx 的 Location 解析成绝对地址，用于展示"它跳到哪去了" */
function resolveLocation(base: string, location: string | null): string {
    if (!location) return "";
    try {
        return new URL(location, base).toString();
    } catch {
        return "";
    }
}

/**
 * 探测单条链接。
 *
 * 先 HEAD（便宜），HEAD 非 2xx/3xx 时用 GET 复核一次 —— 很多老站点 / 反爬站点
 * 对 HEAD 返回 405 或 403，GET 完全正常，只看 HEAD 会误判。
 */
export async function probeLink(
    url: string,
    settings: FeedLinkSettings,
    budget: RequestBudget = createBudget(),
): Promise<ProbeResult> {
    let host = "";
    try {
        host = new URL(url).hostname.toLowerCase();
    } catch {
        return { status: "broken", httpStatus: null, error: "invalid url", finalUrl: "", upgradeable: false };
    }

    if (isUnfetchableHost(host)) {
        return { status: "broken", httpStatus: null, error: "blocked local address", finalUrl: "", upgradeable: false };
    }

    try {
        const headResponse = await requestOnce(url, "HEAD", settings, budget);

        if (headResponse.status >= 200 && headResponse.status < 400) {
            return {
                status: "ok",
                httpStatus: headResponse.status,
                error: "",
                finalUrl: resolveLocation(url, headResponse.headers.get("location")),
                upgradeable: false,
            };
        }

        // HEAD 不靠谱（禁 HEAD / 反爬 403 / 5xx）→ 换 GET 再问一次，GET 更接近人真实打开。
        // 但 404/410 这种明确答复不用再问第二遍：省一次 subrequest，结论也不会变。
        if (headResponse.status === 404 || headResponse.status === 410) {
            return classifyHttpStatus(headResponse.status);
        }

        const getResponse = await requestOnce(url, "GET", settings, budget);
        const verdict = classifyHttpStatus(getResponse.status);
        return {
            ...verdict,
            finalUrl: resolveLocation(url, getResponse.headers.get("location")),
        };
    } catch (error) {
        if (error instanceof BudgetExhausted) throw error;

        // 网络层错误（DNS / 超时 / TLS / 连接重置）**不判死**：中文博客的外链主体是知乎、
        // B 站、公众号，从 Cloudflare 边缘访问超时或被挡是常态，判 broken 会成片标红。
        return {
            status: "warning",
            httpStatus: null,
            error: formatNetworkError(error),
            finalUrl: "",
            upgradeable: true,
        };
    }
}

/* ========================================================================== */
/* 批量检测                                                                   */
/* ========================================================================== */

export interface CheckBatchResult {
    checked: number;
    ok: number;
    broken: number;
    warning: number;
    remaining: number;
    /** 本轮因为 subrequest 预算耗尽提前收手（不是出错，下轮继续） */
    budgetStopped: boolean;
}

async function countByStatus(db: DB, status: FeedLinkStatus): Promise<number> {
    const rows = await db
        .select({ total: sql<number>`count(*)` })
        .from(feedLinks)
        .where(eq(feedLinks.status, status));
    return Number(rows[0]?.total ?? 0);
}

/**
 * 探一批链接。
 *
 * 顺序 = `checked_at` 最旧优先（NULL 即从未测过，排最前）。
 * 刚测完的链接 `checked_at` 变新，自动排到队尾 —— 天然轮转，不会出现"几条常红的链接把队列堵死"。
 *
 * `fail_streak` 在这里累计：5xx / 网络错误连续 3 次才把 `warning` 升级成 `broken`。
 */
export async function checkLinksBatch(
    db: DB,
    settings: FeedLinkSettings,
    limit?: number,
    budget: RequestBudget = createBudget(),
): Promise<CheckBatchResult> {
    const take = limit && limit > 0 ? Math.min(limit, MAX_BATCH_SIZE) : settings.batchSize;

    const candidates = await db
        .select({ id: feedLinks.id, url: feedLinks.url, failStreak: feedLinks.failStreak })
        .from(feedLinks)
        .where(sql`${feedLinks.status} <> 'ignored'`)
        .orderBy(
            sql`(checked_at IS NOT NULL) asc`,
            sql`coalesce(checked_at, 0) asc`,
            asc(feedLinks.id),
        )
        .limit(take);

    const result: CheckBatchResult = { checked: 0, ok: 0, broken: 0, warning: 0, remaining: 0, budgetStopped: false };

    for (let index = 0; index < candidates.length; index += 4) {
        const chunk = candidates.slice(index, index + 4);
        try {
            await Promise.all(chunk.map(async (row) => {
                const probe = await probeLink(row.url, settings, budget);

                const nextStreak = probe.status === "ok" ? 0 : (row.failStreak ?? 0) + 1;
                const status: FeedLinkStatus = probe.upgradeable && nextStreak >= FAIL_STREAK_TO_BREAK
                    ? "broken"
                    : probe.status;

                await db
                    .update(feedLinks)
                    .set({
                        status,
                        httpStatus: probe.httpStatus,
                        error: probe.error,
                        finalUrl: probe.finalUrl,
                        failStreak: nextStreak,
                        checkedAt: new Date(),
                        updatedAt: new Date(),
                    })
                    .where(eq(feedLinks.id, row.id));

                result.checked += 1;
                if (status === "ok") result.ok += 1;
                else if (status === "broken") result.broken += 1;
                else result.warning += 1;
            }));
        } catch (error) {
            if (error instanceof BudgetExhausted) {
                result.budgetStopped = true;
                break;
            }
            throw error;
        }
    }

    result.remaining = await countByStatus(db, "unchecked");
    return result;
}

/** 手动重测单条链接（后台列表里点"重新检测"） */
export async function recheckLink(
    db: DB,
    settings: FeedLinkSettings,
    linkId: number,
    budget: RequestBudget = createBudget(),
): Promise<ProbeResult | null> {
    const rows = await db
        .select({ id: feedLinks.id, url: feedLinks.url, failStreak: feedLinks.failStreak })
        .from(feedLinks)
        .where(eq(feedLinks.id, linkId))
        .limit(1);

    const row = rows[0];
    if (!row) return null;

    const probe = await probeLink(row.url, settings, budget);
    const nextStreak = probe.status === "ok" ? 0 : (row.failStreak ?? 0) + 1;
    const status: FeedLinkStatus = probe.upgradeable && nextStreak >= FAIL_STREAK_TO_BREAK
        ? "broken"
        : probe.status;

    await db
        .update(feedLinks)
        .set({
            status,
            httpStatus: probe.httpStatus,
            error: probe.error,
            finalUrl: probe.finalUrl,
            failStreak: nextStreak,
            checkedAt: new Date(),
            updatedAt: new Date(),
        })
        .where(eq(feedLinks.id, row.id));

    return { ...probe, status };
}

/** 人工忽略 / 取消忽略一条链接 */
export async function setLinkIgnored(
    db: DB,
    linkId: number,
    ignored: boolean,
): Promise<boolean> {
    const rows = await db
        .select({ id: feedLinks.id, status: feedLinks.status })
        .from(feedLinks)
        .where(eq(feedLinks.id, linkId))
        .limit(1);

    if (!rows[0]) return false;

    await db
        .update(feedLinks)
        .set({
            status: ignored ? "ignored" : "unchecked",
            // 忽略期间不累计失败次数；取消忽略回 unchecked，下一轮重新测
            failStreak: 0,
            error: ignored ? "ignored by admin" : "",
            updatedAt: new Date(),
        })
        .where(eq(feedLinks.id, linkId));

    return true;
}

/* ========================================================================== */
/* 报告                                                                       */
/* ========================================================================== */

export interface FeedLinkReportItem {
    id: number;
    url: string;
    host: string;
    kind: string;
    status: FeedLinkStatus;
    httpStatus: number | null;
    error: string;
    finalUrl: string;
    failStreak: number;
    checkedAt: string | null;
}

export interface FeedLinkReportGroup {
    feedId: number;
    title: string | null;
    alias: string | null;
    draft: boolean;
    listed: boolean;
    counts: { total: number; ok: number; broken: number; warning: number; unchecked: number; ignored: number };
    links: FeedLinkReportItem[];
    checkedAt: string | null;
}

export interface BrokenLinksReport {
    generatedAt: string;
    settings: { enable: boolean; batchSize: number; timeoutMs: number; includeImages: boolean; selfHostsKnown: boolean };
    summary: {
        total: number;
        ok: number;
        broken: number;
        warning: number;
        unchecked: number;
        ignored: number;
        feeds: number;
        feedsWithBroken: number;
    };
    groups: FeedLinkReportGroup[];
}

export type BrokenLinksScope = "broken" | "problems" | "all" | "ignored";

function normalizeScope(value: string | null | undefined): BrokenLinksScope {
    if (value === "problems" || value === "all" || value === "ignored") return value;
    // 默认只看"确定失效的"：待确认那堆（403/5xx）混进来会让人误判问题规模
    return "broken";
}

function emptyCounts() {
    return { total: 0, ok: 0, broken: 0, warning: 0, unchecked: 0, ignored: 0 };
}

/**
 * 组装后台报告：按帖子分组，失效的排在前面。
 *
 * 默认只给 `broken`（确定失效）。`warning` 单独一档、点开才看 —— 403/5xx 不等于链接死了，
 * 混排会让"要修几条"这个数字不可信。
 */
export async function buildBrokenLinksReport(
    db: DB,
    settings: FeedLinkSettings,
    scopeInput?: string | null,
): Promise<BrokenLinksReport> {
    const scope = normalizeScope(scopeInput);

    const allLinks = await db
        .select({
            id: feedLinks.id,
            feedId: feedLinks.feedId,
            url: feedLinks.url,
            host: feedLinks.host,
            kind: feedLinks.kind,
            status: feedLinks.status,
            httpStatus: feedLinks.httpStatus,
            error: feedLinks.error,
            finalUrl: feedLinks.finalUrl,
            failStreak: feedLinks.failStreak,
            checkedAt: feedLinks.checkedAt,
        })
        .from(feedLinks);

    const summary = { total: 0, ok: 0, broken: 0, warning: 0, unchecked: 0, ignored: 0, feeds: 0, feedsWithBroken: 0 };
    const filtered: typeof allLinks = [];

    for (const link of allLinks) {
        summary.total += 1;
        const status = link.status as FeedLinkStatus;
        if (status === "ok") summary.ok += 1;
        else if (status === "broken") summary.broken += 1;
        else if (status === "warning") summary.warning += 1;
        else if (status === "ignored") summary.ignored += 1;
        else summary.unchecked += 1;

        if (scope === "all") filtered.push(link);
        else if (scope === "ignored" && status === "ignored") filtered.push(link);
        else if (scope === "problems" && (status === "broken" || status === "warning")) filtered.push(link);
        else if (scope === "broken" && status === "broken") filtered.push(link);
    }

    // 兜个上限：链接上千条时后台一次性塞给前端既慢也没人翻到底
    const MAX_REPORT_LINKS = 600;
    const trimmed = filtered.length > MAX_REPORT_LINKS ? filtered.slice(0, MAX_REPORT_LINKS) : filtered;
    const feedIds = [...new Set(trimmed.map((link) => link.feedId))];

    const feedRows = feedIds.length > 0
        ? await db
            .select({
                id: feeds.id,
                title: feeds.title,
                alias: feeds.alias,
                draft: feeds.draft,
                listed: feeds.listed,
            })
            .from(feeds)
            .where(inArray(feeds.id, feedIds))
        : [];

    const feedById = new Map(feedRows.map((row) => [row.id, row] as const));

    // 分组统计用**整篇帖子**的真实情况：scope 只影响列出哪些链接，
    // 不能让它把"这篇一共 5 条链接、其中 4 条正常"说成"只有 1 条"。
    const countsByFeed = new Map<number, FeedLinkReportGroup["counts"]>();
    for (const link of allLinks) {
        let counts = countsByFeed.get(link.feedId);
        if (!counts) {
            counts = emptyCounts();
            countsByFeed.set(link.feedId, counts);
        }
        counts.total += 1;
        const status = link.status as FeedLinkStatus;
        if (status === "ok") counts.ok += 1;
        else if (status === "broken") counts.broken += 1;
        else if (status === "warning") counts.warning += 1;
        else if (status === "ignored") counts.ignored += 1;
        else counts.unchecked += 1;
    }

    const groupMap = new Map<number, FeedLinkReportGroup>();
    for (const link of trimmed) {
        const feed = feedById.get(link.feedId);
        if (!feed) continue;

        let group = groupMap.get(link.feedId);
        if (!group) {
            group = {
                feedId: feed.id,
                title: feed.title,
                alias: feed.alias,
                draft: feed.draft === 1,
                listed: feed.listed === 1,
                counts: countsByFeed.get(link.feedId) ?? emptyCounts(),
                links: [],
                checkedAt: null,
            };
            groupMap.set(link.feedId, group);
        }

        const status = link.status as FeedLinkStatus;
        const checkedAt = link.checkedAt ? new Date(link.checkedAt).toISOString() : null;
        if (checkedAt && (!group.checkedAt || checkedAt > group.checkedAt)) {
            group.checkedAt = checkedAt;
        }

        group.links.push({
            id: link.id,
            url: link.url,
            host: link.host,
            kind: link.kind,
            status,
            httpStatus: link.httpStatus,
            error: link.error,
            finalUrl: link.finalUrl,
            failStreak: link.failStreak,
            checkedAt,
        });
    }

    const severity = { broken: 0, warning: 1, unchecked: 2, ignored: 3, ok: 4 } as const;
    const groups = [...groupMap.values()];
    for (const group of groups) {
        group.links.sort((left, right) => severity[left.status] - severity[right.status]);
    }
    groups.sort((left, right) => {
        if (left.counts.broken !== right.counts.broken) return right.counts.broken - left.counts.broken;
        if (left.counts.warning !== right.counts.warning) return right.counts.warning - left.counts.warning;
        return left.feedId - right.feedId;
    });

    summary.feeds = new Set(allLinks.map((link) => link.feedId)).size;
    summary.feedsWithBroken = new Set(allLinks.filter((link) => link.status === "broken").map((link) => link.feedId)).size;

    return {
        generatedAt: new Date().toISOString(),
        settings: {
            enable: settings.enable,
            batchSize: settings.batchSize,
            timeoutMs: settings.timeoutMs,
            includeImages: settings.includeImages,
            selfHostsKnown: settings.selfHosts.length > 0,
        },
        summary,
        groups,
    };
}

/* ========================================================================== */
/* 路由（挂在 /api/config/broken-links 下面）                                  */
/* ========================================================================== */

export function registerBrokenLinkRoutes(app: Hono): void {
    // GET /config/broken-links?scope=broken|problems|all|ignored
    app.get("/broken-links", async (c: AppContext) => {
        if (!c.get("admin")) {
            return c.text("Unauthorized", 401);
        }

        const db = c.get("db");
        const serverConfig = c.get("serverConfig");
        await rememberSelfHost(serverConfig, c.req.header("host"));

        // 这是管理员的实时快照，别让任何中间层缓存它（否则"重测"之后看到的还是旧结果）
        c.header("cache-control", "no-store");

        const settings = await resolveFeedLinkSettings(serverConfig);
        return c.json(await buildBrokenLinksReport(db, settings, c.req.query("scope")));
    });

    // POST /config/broken-links/scan —— 先把改过的文章索引进去，再探一批
    app.post("/broken-links/scan", async (c: AppContext) => {
        if (!c.get("admin")) {
            return c.text("Unauthorized", 401);
        }

        const db = c.get("db");
        const serverConfig = c.get("serverConfig");
        await rememberSelfHost(serverConfig, c.req.header("host"));

        // 连点保护：每次手动扫描都会占用一次 invocation 的 subrequest 额度
        const lastScan = Number(await serverConfig.getOrDefault(FEED_LINK_CONFIG_KEYS.lastManualScan, 0)) || 0;
        if (Date.now() - lastScan < MANUAL_SCAN_COOLDOWN_MS) {
            c.header("retry-after", "60");
            return c.json({ error: "too frequent", retryAfterMs: MANUAL_SCAN_COOLDOWN_MS - (Date.now() - lastScan) }, 429);
        }
        await serverConfig.set(FEED_LINK_CONFIG_KEYS.lastManualScan, Date.now());

        const settings = await resolveFeedLinkSettings(serverConfig);

        let body: { limit?: number } = {};
        if (c.req.header("content-type")?.includes("application/json")) {
            try {
                body = await c.req.json();
            } catch {
                body = {};
            }
        }

        const indexed = await syncChangedFeeds(db, serverConfig, settings);
        const checked = await checkLinksBatch(db, settings, body.limit);
        return c.json({ indexed, ...checked });
    });

    // POST /config/broken-links/reindex —— 全量重建索引（正文里外链改动多时用）
    app.post("/broken-links/reindex", async (c: AppContext) => {
        if (!c.get("admin")) {
            return c.text("Unauthorized", 401);
        }

        const db = c.get("db");
        const serverConfig = c.get("serverConfig");
        await rememberSelfHost(serverConfig, c.req.header("host"));

        const settings = await resolveFeedLinkSettings(serverConfig);
        return c.json(await rebuildFeedLinkIndex(db, serverConfig, settings));
    });

    // POST /config/broken-links/links/:id/check —— 单条重测
    app.post("/broken-links/links/:id/check", async (c: AppContext) => {
        if (!c.get("admin")) {
            return c.text("Unauthorized", 401);
        }

        const id = Number(c.req.param("id"));
        if (!Number.isInteger(id) || id <= 0) {
            return c.text("Invalid link id", 400);
        }

        const db = c.get("db");
        const serverConfig = c.get("serverConfig");
        await rememberSelfHost(serverConfig, c.req.header("host"));

        const settings = await resolveFeedLinkSettings(serverConfig);
        const result = await recheckLink(db, settings, id);
        if (!result) {
            return c.text("Link not found", 404);
        }
        return c.json(result);
    });

    // POST /config/broken-links/links/:id/ignore —— 人工忽略（{ ignored: false } 取消）
    app.post("/broken-links/links/:id/ignore", async (c: AppContext) => {
        if (!c.get("admin")) {
            return c.text("Unauthorized", 401);
        }

        const id = Number(c.req.param("id"));
        if (!Number.isInteger(id) || id <= 0) {
            return c.text("Invalid link id", 400);
        }

        let ignored = true;
        if (c.req.header("content-type")?.includes("application/json")) {
            try {
                const body = await c.req.json() as { ignored?: boolean };
                if (body && body.ignored === false) ignored = false;
            } catch {
                ignored = true;
            }
        }

        const ok = await setLinkIgnored(c.get("db"), id, ignored);
        if (!ok) {
            return c.text("Link not found", 404);
        }
        return c.json({ success: true, ignored });
    });
}

/* ========================================================================== */
/* cron                                                                       */
/* ========================================================================== */

export interface BrokenLinkCronResult {
    indexed: number;
    checked: number;
    broken: number;
    warning: number;
    budgetStopped: boolean;
}

/**
 * 每轮 cron 做两件事：把改过的文章重新索引（几乎不花请求），再探一小批链接。
 *
 * 两道安全闸：
 *   1. `broken_link_enable = false` → 整体不跑；
 *   2. **一个自己的域名都没登记过 → 只索引不探测**。否则正文里指向本站的绝对链接会被当成外链，
 *      而 Worker fetch 自己的域名必然失败，第一批结果就会冒出一堆假死链。
 *      管理员打开一次后台（或保存一篇文章）就会自动登记，之后才真正开始探测。
 */
export async function brokenLinkCrontab(
    db: DB,
    config: ConfigReader,
): Promise<BrokenLinkCronResult | null> {
    const settings = await resolveFeedLinkSettings(config);
    if (!settings.enable) {
        console.info("broken link crontab disabled");
        return null;
    }

    let indexed: Awaited<ReturnType<typeof syncChangedFeeds>>;
    try {
        indexed = await syncChangedFeeds(db, config, settings);
    } catch (error) {
        if (isFeedLinkTableMissing(error)) {
            warnMissingFeedLinkTableOnce("cron indexing");
            return null;
        }
        throw error;
    }

    if (settings.selfHosts.length === 0) {
        console.info(
            `broken link crontab: indexed ${indexed.scanned} feeds, skipped probing ` +
            `(no self host registered yet — open /admin/broken-links once to register it)`,
        );
        return { indexed: indexed.scanned, checked: 0, broken: 0, warning: 0, budgetStopped: false };
    }

    const checked = await checkLinksBatch(db, settings);

    console.info(
        `broken link crontab done. indexed: ${indexed.scanned} (added ${indexed.added}, truncated ${indexed.truncated}), ` +
        `checked: ${checked.checked}, broken: ${checked.broken}, warning: ${checked.warning}, ` +
        `remaining unchecked: ${checked.remaining}${checked.budgetStopped ? " (stopped on subrequest budget)" : ""}`,
    );

    return {
        indexed: indexed.scanned,
        checked: checked.checked,
        broken: checked.broken,
        warning: checked.warning,
        budgetStopped: checked.budgetStopped,
    };
}
