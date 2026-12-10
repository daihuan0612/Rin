import { drizzle } from "drizzle-orm/d1";
import { CacheImpl } from "../utils/cache";

/**
 * wrangler.toml 里的两条 cron 表达式，用途是分开的：
 *   - 内容 cron：友链抓取 + RSS 生成（每个友链 1 次 fetch，很吃 subrequest 额度）
 *   - 外链体检 cron：索引正文 + 探一小批外链
 *
 * 为什么必须拆开：免费版 Workers 每次 invocation 只有 **50 个 subrequest**。
 * 友链 20 个 + RSS 上传 3 次 + 外链探测 24 次混在同一次调用里就会触顶，
 * 而触顶抛出的异常会被探测逻辑误读成"链接连不上"，直接把整站外链标红。
 * 拆成两条表达式 = 两次独立 invocation = 各用各的额度。
 */
const CONTENT_CRON = "*/20 * * * *";
const LINK_HEALTH_CRON = "7,37 * * * *";

export async function handleScheduled(
  controller: ScheduledController | null,
  env: Env,
  ctx: ExecutionContext,
) {
  const schema = await import("../db/schema");
  const db = drizzle(env.DB, { schema });

  const serverConfig = new CacheImpl(db, env, "server.config", "database");
  const clientConfig = new CacheImpl(db, env, "client.config");
  const cache = new CacheImpl(db, env, "cache", undefined, clientConfig);

  /**
   * cron 为空的场合（本地 `--test-scheduled`、某些运行时不带 ScheduledController）
   * 两条都跑 —— 宁可多跑一次，也别让功能在本地看起来"从不工作"。
   */
  const cron = controller?.cron ?? "";
  const runsContent = !cron || cron === CONTENT_CRON;
  const runsLinkHealth = !cron || cron === LINK_HEALTH_CRON;

  if (runsContent) {
    const { friendCrontab } = await import("../services/friends");
    const { rssCrontab } = await import("../services/rss");

    await friendCrontab(env, ctx, db, cache, serverConfig, clientConfig);
    await rssCrontab(env, db);
  }

  if (runsLinkHealth) {
    const { brokenLinkCrontab } = await import("../services/broken-links");

    try {
      await brokenLinkCrontab(db, serverConfig);
    } catch (error) {
      // 外链检测失败不该影响 RSS/友链这些更关键的任务，也不该让整轮 cron 报错
      console.error("broken link crontab failed:", error);
    }
  }
}
