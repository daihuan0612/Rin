-- 0014 的回滚脚本（**不放在 server/sql/ 根目录**：CLI 会按文件名里的数字当迁移版本号执行，
-- 放在根目录会被误当成一条正式迁移重复跑）
--
-- 什么时候用：0014 在真实 D1 上执行到一半失败、`migration_version` 还是 13，
-- 但 `feed_links` 表已经建出来一半的时候。执行顺序：
--
--   bunx wrangler d1 execute <DB_NAME> --remote --file ./server/sql/down/0014-rollback.sql -y
--   bun run db:migrate
--
-- 这个功能只新增了一张表，外部没有任何别的东西引用它，
-- 所以回滚 = 丢掉这张表 + 版本号退回 13，对 feeds / comments / visits 等主数据零影响。

--> statement-breakpoint
DROP INDEX IF EXISTS feed_links_feed_url_unique;

--> statement-breakpoint
DROP INDEX IF EXISTS feed_links_status_checked_index;

--> statement-breakpoint
DROP INDEX IF EXISTS feed_links_feed_index;

--> statement-breakpoint
DROP TABLE IF EXISTS feed_links;

--> statement-breakpoint
UPDATE info SET value = '13' WHERE key = 'migration_version';
