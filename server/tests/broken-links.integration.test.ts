/**
 * 外链体检的 SQL 侧集成测试：真表 + 真 SQL，验证
 *   - 正文改动后索引跟着变，但已测出的结论**不重置**（不然改个错别字就得整篇重测）
 *   - 报告按帖子分组、失效排前面、计数是整篇的真实情况
 *   - 删帖子时链接级联删除（报告里不会留下指不回帖子的孤儿行）
 *   - 5xx 要连累 3 次才升级成 broken，人工忽略的链接不再被探测
 *
 * 探测本身不发真网络请求（fetch 用桩替换，用完立刻还原）：
 * 全局 fetch 的假实现留太久，会把同进程里其它测试带跑偏。
 */
import { afterEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import path from "node:path";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "../src/db/schema";
import {
  buildBrokenLinksReport,
  checkLinksBatch,
  resolveFeedLinkSettings,
  setLinkIgnored,
  syncChangedFeeds,
  syncFeedLinks,
  type ConfigReader,
} from "../src/services/broken-links";

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

function stubFetch(handler: (url: string, method: string) => Response | Promise<Response>) {
  const calls: Array<{ url: string; method: string }> = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input.url;
    const method = init?.method ?? "GET";
    calls.push({ url, method });
    return handler(url, method);
  }) as typeof fetch;
  return calls;
}

function createDb() {
  const sqlite = new Database(":memory:");
  sqlite.run("PRAGMA foreign_keys = ON");

  // 只建功能用得到的最小列；drizzle 查询用到的都在这儿
  sqlite.run(`CREATE TABLE feeds (
    id integer PRIMARY KEY AUTOINCREMENT NOT NULL,
    alias text,
    title text,
    summary text DEFAULT '' NOT NULL,
    ai_summary text DEFAULT '' NOT NULL,
    ai_summary_status text DEFAULT 'idle' NOT NULL,
    ai_summary_error text DEFAULT '' NOT NULL,
    ai_summary_enabled integer DEFAULT 1 NOT NULL,
    content text NOT NULL,
    listed integer DEFAULT 1 NOT NULL,
    draft integer DEFAULT 1 NOT NULL,
    top integer DEFAULT 0 NOT NULL,
    show_toc integer DEFAULT 0 NOT NULL,
    uid integer NOT NULL,
    created_at integer DEFAULT (unixepoch()) NOT NULL,
    updated_at integer DEFAULT (unixepoch()) NOT NULL
  )`);

  // 用 import.meta.dir 定位：从仓库根或 server/ 目录跑 bun test 都能找到迁移文件
  const migrationPath = path.join(import.meta.dir, "..", "sql", "0014.sql");
  const migration = readFileSync(migrationPath, "utf8");
  for (const part of migration.split("--> statement-breakpoint")) {
    const statement = part.trim();
    const hasSql = statement
      .split("\n")
      .filter((line) => line.trim() && !line.trim().startsWith("--"))
      .join("\n")
      .trim();
    // 纯注释分片（开头那段说明）跳过；info 表在这条迁移里只用来写版本号
    if (hasSql && !hasSql.startsWith("UPDATE info")) sqlite.run(statement);
  }

  return { sqlite, db: drizzle(sqlite, { schema }) };
}

function fakeConfig(values: Record<string, unknown> = {}): ConfigReader {
  return {
    async get(key) {
      return values[key] ?? null;
    },
    async set(key, value) {
      values[key] = value;
    },
    async getOrDefault<T>(key: string, defaultValue: T) {
      return (values[key] as T) ?? defaultValue;
    },
  };
}

const SETTINGS = {
  enable: true,
  ua: "Rin-LinkCheck/0.1.0",
  batchSize: 20,
  timeoutMs: 3000,
  includeImages: false,
  selfHosts: ["blog.test"],
};

describe("feed link index", () => {
  it("indexes external links and ignores site-internal ones", async () => {
    const { sqlite, db } = createDb();
    await db.insert(schema.feeds).values({ id: 1, title: "A", content: "x", uid: 1 } as any);

    const content = [
      "[外面](https://other.example.com/a)",
      "[站内](https://blog.test/feed/1)",
      "裸链 https://third.example.com/b",
    ].join("\n");

    const result = await syncFeedLinks(db as any, 1, content, SETTINGS);
    expect(result.added).toBe(2);

    const rows = sqlite.query("SELECT url, status FROM feed_links ORDER BY id").all() as any[];
    expect(rows.map((row) => row.url)).toEqual([
      "https://other.example.com/a",
      "https://third.example.com/b",
    ]);
    expect(rows.every((row) => row.status === "unchecked")).toBe(true);
  });

  it("keeps the previous verdict when only other links change", async () => {
    const { sqlite, db } = createDb();
    await db.insert(schema.feeds).values({ id: 1, title: "A", content: "x", uid: 1 } as any);

    await syncFeedLinks(db as any, 1, "https://stay.example.com/a\nhttps://gone.example.com/b", SETTINGS);
    sqlite.run("UPDATE feed_links SET status = 'ok', checked_at = 1 WHERE url LIKE 'https://stay%'");
    sqlite.run("UPDATE feed_links SET status = 'broken', checked_at = 1 WHERE url LIKE 'https://gone%'");

    const result = await syncFeedLinks(db as any, 1, "https://stay.example.com/a\nhttps://fresh.example.com/c", SETTINGS);
    expect(result.added).toBe(1);
    expect(result.removed).toBe(1);

    const rows = sqlite.query("SELECT url, status FROM feed_links ORDER BY id").all() as any[];
    expect(rows).toEqual([
      { url: "https://stay.example.com/a", status: "ok" },
      { url: "https://fresh.example.com/c", status: "unchecked" },
    ]);
  });

  it("drops every link row when the post itself is deleted", async () => {
    const { sqlite, db } = createDb();
    await db.insert(schema.feeds).values({ id: 1, title: "A", content: "x", uid: 1 } as any);
    await syncFeedLinks(db as any, 1, "https://a.example.com/1\nhttps://a.example.com/2", SETTINGS);

    await db.delete(schema.feeds).where(eq(schema.feeds.id, 1));

    const left = sqlite.query("SELECT count(*) AS n FROM feed_links").get() as any;
    expect(left.n).toBe(0);
  });
});

describe("incremental index watermark", () => {
  it("does not skip posts that share the same updated_at second", async () => {
    const { sqlite, db } = createDb();
    // 三篇在同一秒里创建/更新：`updated_at` 是秒精度，只用时间做水位会漏掉后两篇
    for (const id of [1, 2, 3]) {
      sqlite.run(
        "INSERT INTO feeds (id, title, content, uid, updated_at) VALUES (?, ?, ?, 1, 1700000000)",
        [id, `T${id}`, `https://post${id}.example.com/a`],
      );
    }

    const settings = await resolveFeedLinkSettings(fakeConfig());
    const config = fakeConfig();

    expect((await syncChangedFeeds(db as any, config, settings, 2)).scanned).toBe(2);
    // 关键：同一秒的第三篇也必须被捞到
    expect((await syncChangedFeeds(db as any, config, settings, 2)).scanned).toBe(1);
    expect((await syncChangedFeeds(db as any, config, settings, 2)).scanned).toBe(0);

    const rows = sqlite.query("SELECT count(*) AS n FROM feed_links").get() as any;
    expect(rows.n).toBe(3);
  });
});

describe("broken links report", () => {
  it("groups by post, lists problems first, and counts the whole post", async () => {
    const { sqlite, db } = createDb();
    await db.insert(schema.feeds).values({ id: 1, title: "有死链的", alias: "dead", content: "x", uid: 1, draft: 0, listed: 1 } as any);
    await db.insert(schema.feeds).values({ id: 2, title: "全好的", alias: "fine", content: "x", uid: 1, draft: 0, listed: 1 } as any);

    await syncFeedLinks(db as any, 1, [
      "https://ok.example.com/a",
      "https://dead.example.com/b",
      "https://slow.example.com/c",
    ].join("\n"), SETTINGS);
    await syncFeedLinks(db as any, 2, "https://ok.example.com/z", SETTINGS);

    sqlite.run("UPDATE feed_links SET status = 'ok', http_status = 200 WHERE url LIKE 'https://ok%'");
    sqlite.run("UPDATE feed_links SET status = 'broken', http_status = 404, error = 'HTTP 404' WHERE url LIKE 'https://dead%'");
    sqlite.run("UPDATE feed_links SET status = 'warning', http_status = 403, error = 'HTTP 403' WHERE url LIKE 'https://slow%'");

    const settings = await resolveFeedLinkSettings(fakeConfig());
    const report = await buildBrokenLinksReport(db as any, settings, "problems");

    expect(report.summary.broken).toBe(1);
    expect(report.summary.warning).toBe(1);
    expect(report.summary.ok).toBe(2);
    expect(report.summary.feedsWithBroken).toBe(1);

    expect(report.groups).toHaveLength(1);
    const group = report.groups[0];
    expect(group.feedId).toBe(1);
    expect(group.title).toBe("有死链的");
    // 计数是整篇的真实情况（3 条链接），不是过滤后剩下的 2 条
    expect(group.counts).toEqual({ total: 3, ok: 1, broken: 1, warning: 1, unchecked: 0, ignored: 0 });
    // 失效排在最前
    expect(group.links.map((link) => link.status)).toEqual(["broken", "warning"]);
    expect(group.links[0].url).toBe("https://dead.example.com/b");
  });

  it("also returns clean posts under the all scope", async () => {
    const { sqlite, db } = createDb();
    await db.insert(schema.feeds).values({ id: 1, title: "全好的", content: "x", uid: 1, draft: 0, listed: 1 } as any);
    await syncFeedLinks(db as any, 1, "https://ok.example.com/z", SETTINGS);
    sqlite.run("UPDATE feed_links SET status = 'ok'");

    const settings = await resolveFeedLinkSettings(fakeConfig());
    const problems = await buildBrokenLinksReport(db as any, settings, "problems");
    expect(problems.groups).toHaveLength(0);

    const all = await buildBrokenLinksReport(db as any, settings, "all");
    expect(all.groups).toHaveLength(1);
    expect(all.groups[0].links).toHaveLength(1);
  });

  it("keeps warnings out of the default scope", async () => {
    const { sqlite, db } = createDb();
    await db.insert(schema.feeds).values({ id: 1, title: "只有待确认", content: "x", uid: 1, draft: 0, listed: 1 } as any);
    await syncFeedLinks(db as any, 1, "https://blocked.example.com/a", SETTINGS);
    sqlite.run("UPDATE feed_links SET status = 'warning', http_status = 403, error = 'HTTP 403'");

    const settings = await resolveFeedLinkSettings(fakeConfig());

    // 默认 scope 是 broken：403 这类"站点在挡机器"不该出现在"我要修几条"的清单里
    const byDefault = await buildBrokenLinksReport(db as any, settings);
    expect(byDefault.groups).toHaveLength(0);
    expect(byDefault.summary.warning).toBe(1);

    const problems = await buildBrokenLinksReport(db as any, settings, "problems");
    expect(problems.groups).toHaveLength(1);
  });
});

describe("fail streak and ignore", () => {
  it("upgrades a repeatedly failing 5xx to broken only on the third round", async () => {
    const { sqlite, db } = createDb();
    await db.insert(schema.feeds).values({ id: 1, title: "抖动的站", content: "x", uid: 1, draft: 0, listed: 1 } as any);
    const settings = await resolveFeedLinkSettings(fakeConfig());
    await syncFeedLinks(db as any, 1, "https://flaky.example.com/a", settings);

    stubFetch(() => new Response(null, { status: 503 }));

    const first = await checkLinksBatch(db as any, settings, 1);
    expect(first.warning).toBe(1);
    expect(first.broken).toBe(0);

    await checkLinksBatch(db as any, settings, 1);
    const third = await checkLinksBatch(db as any, settings, 1);

    // 前两轮只是"待确认"，第三轮才升级 —— 抖动不该第一眼就被标红
    expect(third.warning).toBe(0);
    expect(third.broken).toBe(1);

    const row = sqlite.query("SELECT status, fail_streak FROM feed_links").get() as any;
    expect(row.status).toBe("broken");
    expect(row.fail_streak).toBe(3);
  });

  it("never probes an ignored link and keeps it out of the default report", async () => {
    const { sqlite, db } = createDb();
    await db.insert(schema.feeds).values({ id: 1, title: "误报", content: "x", uid: 1, draft: 0, listed: 1 } as any);
    const settings = await resolveFeedLinkSettings(fakeConfig());
    await syncFeedLinks(db as any, 1, "https://false-positive.example.com/a", settings);

    const id = (sqlite.query("SELECT id FROM feed_links").get() as any).id as number;
    expect(await setLinkIgnored(db as any, id, true)).toBe(true);

    const calls = stubFetch(() => new Response(null, { status: 404 }));
    const batch = await checkLinksBatch(db as any, settings, 5);

    // 忽略 = 不再花额度去测它
    expect(calls).toHaveLength(0);
    expect(batch.checked).toBe(0);

    const byDefault = await buildBrokenLinksReport(db as any, settings);
    expect(byDefault.groups).toHaveLength(0);
    expect(byDefault.summary.ignored).toBe(1);

    const ignoredScope = await buildBrokenLinksReport(db as any, settings, "ignored");
    expect(ignoredScope.groups[0].links[0].status).toBe("ignored");

    // 取消忽略 → 回到未检测，下一轮重新排队
    await setLinkIgnored(db as any, id, false);
    const row = sqlite.query("SELECT status, fail_streak FROM feed_links").get() as any;
    expect(row.status).toBe("unchecked");
    expect(row.fail_streak).toBe(0);
  });
});
