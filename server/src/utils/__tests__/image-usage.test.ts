/**
 * 图片用途反推的测试：用真 SQLite 建最小表，验证
 *   - 文章正文 / 摘要里的图都能认出来，草稿也认（草稿图不能被当成"没人用"）
 *   - 用户头像是最常见的"来路不明"来源，必须能定位到具体是谁
 *   - 没被任何地方引用的图，map 里就不该出现（前端据此显示"未使用"）
 *
 * 这里只关心"标签准不准"，不关心删除决策 —— 删除走 feed-images.ts 的保守逻辑，两者独立。
 */
import { describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import * as schema from "../../db/schema";
import { collectImageUsages, toImageFileName } from "../image-usage";

const IMG_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1.png";
const IMG_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb2.png";
const IMG_C = "ccccccccccccccccccccccccccccccccccccccc3.jpg";
const IMG_UNUSED = "ddddddddddddddddddddddddddddddddddddddd4.png";

function createDb() {
  const sqlite = new Database(":memory:");
  sqlite.run(`CREATE TABLE users (
    id INTEGER PRIMARY KEY,
    username TEXT NOT NULL,
    avatar TEXT DEFAULT '' NOT NULL
  )`);
  sqlite.run(`CREATE TABLE feeds (
    id INTEGER PRIMARY KEY,
    title TEXT,
    content TEXT NOT NULL,
    summary TEXT DEFAULT '' NOT NULL,
    draft INTEGER DEFAULT 1 NOT NULL,
    uid INTEGER NOT NULL
  )`);
  sqlite.run(`CREATE TABLE moments (id INTEGER PRIMARY KEY, content TEXT NOT NULL, uid INTEGER NOT NULL)`);
  sqlite.run(`CREATE TABLE comments (id INTEGER PRIMARY KEY, content TEXT NOT NULL, user_id INTEGER)`);
  sqlite.run(`CREATE TABLE friends (id INTEGER PRIMARY KEY, name TEXT NOT NULL, avatar TEXT NOT NULL)`);
  sqlite.run(`CREATE TABLE info (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
  sqlite.run(`CREATE TABLE cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, type TEXT NOT NULL)`);

  return { sqlite, db: drizzle(sqlite, { schema }) };
}

describe("collectImageUsages", () => {
  it("认出文章正文和摘要里的图，并带上标题与草稿标记", async () => {
    const { sqlite, db } = createDb();
    sqlite.run(
      "INSERT INTO feeds (id, title, content, summary, draft, uid) VALUES (1, '活着的外链', ?, ?, 0, 1)",
      [`正文 ![图](/api/blob/images/${IMG_A})`, `摘要 ![](https://cdn.example.com/images/${IMG_C})`],
    );

    const usages = await collectImageUsages(db as never);

    const a = usages.get(IMG_A);
    expect(a).toHaveLength(1);
    expect(a![0]).toMatchObject({ type: "feed", id: 1, label: "活着的外链", draft: false });

    // 摘要里引用的也算 —— 不然首页卡片上的图会被误标成"没人用"
    const c = usages.get(IMG_C);
    expect(c![0]).toMatchObject({ type: "feed", id: 1 });
  });

  it("草稿里的图被认成草稿，而不是被当成没人用", async () => {
    const { sqlite, db } = createDb();
    sqlite.run(
      "INSERT INTO feeds (id, title, content, summary, draft, uid) VALUES (2, '没发的', ?, '', 1, 1)",
      [`![](/api/blob/images/${IMG_A})`],
    );

    const usages = await collectImageUsages(db as never);
    expect(usages.get(IMG_A)![0]).toMatchObject({ type: "feed", id: 2, draft: true });
  });

  it("把图片定位到具体是谁的头像 —— 这才是图片库里最常见的来路", async () => {
    const { sqlite, db } = createDb();
    sqlite.run("INSERT INTO users (id, username, avatar) VALUES (7, '阿吉', ?)", [`/api/blob/images/${IMG_B}`]);

    const usages = await collectImageUsages(db as never);
    expect(usages.get(IMG_B)).toHaveLength(1);
    expect(usages.get(IMG_B)![0]).toMatchObject({ type: "user_avatar", id: 7, label: "阿吉" });
  });

  it("站点头像、友链头像、评论、时刻也分得清", async () => {
    const { sqlite, db } = createDb();
    sqlite.run("INSERT INTO friends (id, name, avatar) VALUES (3, '友站', ?)", [`https://llx.example.com/images/${IMG_C}`]);
    sqlite.run("INSERT INTO comments (id, content, user_id) VALUES (5, ?, NULL)", [`看图 ${IMG_A}`]);
    sqlite.run("INSERT INTO info (key, value) VALUES ('site.avatar', ?)", [IMG_B]);

    const usages = await collectImageUsages(db as never);

    expect(usages.get(IMG_C)![0]).toMatchObject({ type: "friend_avatar", id: 3, label: "友站" });
    expect(usages.get(IMG_A)![0]).toMatchObject({ type: "comment", id: 5 });
    expect(usages.get(IMG_B)![0]).toMatchObject({ type: "site_avatar" });
  });

  it("没人引用的图不出现在结果里", async () => {
    const { sqlite, db } = createDb();
    sqlite.run("INSERT INTO feeds (id, title, content, summary, draft, uid) VALUES (1, '无关', '没有图片', '', 0, 1)");

    const usages = await collectImageUsages(db as never);
    expect(usages.has(IMG_UNUSED)).toBe(false);
    expect(usages.size).toBe(0);
  });

  it("不带 /api/blob 前缀、只有 sha1 文件名也能认出来", async () => {
    const { sqlite, db } = createDb();
    sqlite.run(
      "INSERT INTO feeds (id, title, content, summary, draft, uid) VALUES (3, '裸文件名', ?, '', 0, 1)",
      [`![](https://s3.example.com/bucket/images/${IMG_A})`],
    );

    const usages = await collectImageUsages(db as never);
    expect(usages.get(IMG_A)![0]).toMatchObject({ type: "feed", id: 3 });
  });

  it("同一张图被多处引用时全部列出", async () => {
    const { sqlite, db } = createDb();
    sqlite.run("INSERT INTO feeds (id, title, content, summary, draft, uid) VALUES (1, 'A', ?, '', 0, 1)", [IMG_A]);
    sqlite.run("INSERT INTO feeds (id, title, content, summary, draft, uid) VALUES (2, 'B', ?, '', 0, 1)", [IMG_A]);

    const usages = await collectImageUsages(db as never);
    expect(usages.get(IMG_A)).toHaveLength(2);
    expect(usages.get(IMG_A)!.map(u => u.id).sort()).toEqual([1, 2]);
  });
});

describe("toImageFileName", () => {
  it("从存储 key 里剥出文件名，并统一成小写", () => {
    expect(toImageFileName("images/ABCDEF0123.png")).toBe("abcdef0123.png");
    expect(toImageFileName("abcdef0123.png")).toBe("abcdef0123.png");
    expect(toImageFileName("/images/2024/abcdef0123.png")).toBe("abcdef0123.png");
  });
});
