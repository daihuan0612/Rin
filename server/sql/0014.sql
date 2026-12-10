-- 外链体检：把每篇帖子里出现的外链拆成独立一行，记录最近一次探测结果。
-- 一张帖子里可以有多个外链，所以单独建表；feed 删掉时这些行跟着走（ON DELETE CASCADE）。

--> statement-breakpoint
CREATE TABLE IF NOT EXISTS feed_links (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    feed_id INTEGER NOT NULL REFERENCES feeds(id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    url_hash TEXT DEFAULT '' NOT NULL,
    host TEXT DEFAULT '' NOT NULL,
    kind TEXT DEFAULT 'link' NOT NULL,
    status TEXT DEFAULT 'unchecked' NOT NULL,
    http_status INTEGER,
    error TEXT DEFAULT '' NOT NULL,
    final_url TEXT DEFAULT '' NOT NULL,
    -- 连续"还没通过"的次数：用来把"真的挂了"和"只是抖一下"分开，
    -- 网络层错误 / 5xx 连累 3 次才会被判成 broken（免费版轮转一轮约 30 小时 ⇒ 约 4 天）
    fail_streak INTEGER DEFAULT 0 NOT NULL,
    checked_at INTEGER,
    created_at INTEGER DEFAULT (unixepoch()) NOT NULL,
    updated_at INTEGER DEFAULT (unixepoch()) NOT NULL
);

--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS feed_links_feed_url_unique ON feed_links (feed_id, url_hash);

--> statement-breakpoint
CREATE INDEX IF NOT EXISTS feed_links_status_checked_index ON feed_links (status, checked_at);

--> statement-breakpoint
CREATE INDEX IF NOT EXISTS feed_links_feed_index ON feed_links (feed_id);

--> statement-breakpoint
UPDATE info SET value = '14' WHERE key = 'migration_version';
