import { SettingsBadge, SettingsCard, SettingsCardBody, SettingsCardHeader } from "@rin/ui";
import { useCallback, useEffect, useState } from "react";
import { Helmet } from "react-helmet";
import { useTranslation } from "react-i18next";
import ReactLoading from "react-loading";
import { Link } from "wouter";
import type {
  BrokenLinkFeedGroup,
  BrokenLinkItem,
  BrokenLinksResponse,
  BrokenLinksScope,
  FeedLinkHealthStatus,
} from "../api/client";
import { client } from "../app/runtime";
import { Button } from "../components/button";
import { useAlert } from "../components/dialog";
import { useSiteConfig } from "../hooks/useSiteConfig";

/**
 * 默认只看 `broken`（确定失效的）。
 * 403/5xx 那堆"待确认"混进来会让"我要修几条"这个数字完全不可信 ——
 * 那些站点只是在挡机器，人打开是好的。
 */
const SCOPES: BrokenLinksScope[] = ["broken", "problems", "all", "ignored"];

function badgeToneOf(status: FeedLinkHealthStatus): "neutral" | "warning" | "success" {
  if (status === "ok") return "success";
  if (status === "broken" || status === "warning") return "warning";
  return "neutral";
}

/** 链接太长会把一行撑爆，中间截断更利于一眼看出是哪个站 */
function shortenUrl(url: string, max = 72) {
  if (url.length <= max) return url;
  const head = url.slice(0, Math.ceil(max * 0.6));
  const tail = url.slice(-Math.floor(max * 0.3));
  return `${head}…${tail}`;
}

/**
 * 把后端的原始错误翻成人话。
 * 后端只记事实（`timeout` / `fetch failed` / `HTTP 503`），翻译放在这里 ——
 * 让作者看得懂"是超时了"还是"对面彻底没了"，才判断得出要不要去改。
 */
function humanizeError(
  raw: string,
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  if (!raw) return "";
  if (raw === "timeout") return t("broken_links.error_text.timeout");
  if (raw === "invalid url") return t("broken_links.error_text.invalid_url");
  if (raw === "blocked local address") return t("broken_links.error_text.blocked");
  if (raw === "ignored by admin") return t("broken_links.error_text.ignored");
  if (/^HTTP \d{3}$/.test(raw)) return raw;
  if (/fetch failed|network|connection|econn|enotfound|getaddrinfo|tls|ssl/i.test(raw)) {
    return t("broken_links.error_text.network", { raw });
  }
  return raw;
}

function LinkRow({
  link,
  acting,
  onRecheck,
  onToggleIgnore,
}: {
  link: BrokenLinkItem;
  acting: boolean;
  onRecheck: (link: BrokenLinkItem) => void;
  onToggleIgnore: (link: BrokenLinkItem) => void;
}) {
  const { t } = useTranslation();

  return (
    <div className="flex flex-col gap-2 border-t border-black/5 py-3 first:border-t-0 first:pt-0 dark:border-white/5 md:flex-row md:items-center md:justify-between">
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center gap-2">
          <SettingsBadge tone={badgeToneOf(link.status)}>{t(`broken_links.status.${link.status}`)}</SettingsBadge>
          <a
            href={link.url}
            target="_blank"
            rel="noreferrer noopener"
            title={link.url}
            className="break-all text-sm font-medium text-theme hover:underline"
          >
            {shortenUrl(link.url)}
          </a>
        </div>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-neutral-500 dark:text-neutral-400">
          <span>{link.host}</span>
          {link.kind === "image" ? <span>{t("broken_links.kind.image")}</span> : null}
          {link.httpStatus !== null ? <span>{t("broken_links.http_status", { status: link.httpStatus })}</span> : null}
          {link.error ? (
            <span className="text-rose-600 dark:text-rose-300">{humanizeError(link.error, t)}</span>
          ) : null}
          {link.failStreak > 1 ? <span>{t("broken_links.fail_streak", { count: link.failStreak })}</span> : null}
          <span>
            {link.checkedAt
              ? t("broken_links.checked_at", { date: new Date(link.checkedAt).toLocaleString() })
              : t("broken_links.never_checked")}
          </span>
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-2">
        <Button
          secondary
          title={acting ? t("broken_links.rechecking") : t("broken_links.recheck")}
          disabled={acting}
          onClick={() => onRecheck(link)}
        />
        <Button
          secondary
          title={
            link.status === "ignored"
              ? t("broken_links.unignore")
              : t("broken_links.ignore")
          }
          disabled={acting}
          onClick={() => onToggleIgnore(link)}
        />
      </div>
    </div>
  );
}

function FeedGroupCard({
  group,
  actingLinkId,
  onRecheck,
  onToggleIgnore,
}: {
  group: BrokenLinkFeedGroup;
  actingLinkId: number | null;
  onRecheck: (link: BrokenLinkItem) => void;
  onToggleIgnore: (link: BrokenLinkItem) => void;
}) {
  const { t } = useTranslation();
  const label = group.title || t("broken_links.untitled");
  const tone = group.counts.broken > 0 ? "danger" : group.counts.warning > 0 ? "warning" : "default";

  return (
    <SettingsCard tone={tone}>
      <SettingsCardHeader
        title={label}
        description={
          <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <Link href={`/feed/${group.feedId}`} className="text-theme hover:underline">
              {t("broken_links.open_feed")}
            </Link>
            <Link href={`/admin/writing/${group.feedId}`} className="text-theme hover:underline">
              {t("broken_links.edit_feed")}
            </Link>
            {group.draft ? <span>{t("broken_links.is_draft")}</span> : null}
            {!group.listed && !group.draft ? <span>{t("broken_links.is_unlisted")}</span> : null}
            {group.checkedAt ? (
              <span>{t("broken_links.group_checked_at", { date: new Date(group.checkedAt).toLocaleString() })}</span>
            ) : null}
          </span>
        }
        badge={
          <span className="flex flex-wrap gap-2">
            {group.counts.broken > 0 ? (
              <SettingsBadge tone="warning">{t("broken_links.count_broken", { count: group.counts.broken })}</SettingsBadge>
            ) : null}
            {group.counts.warning > 0 ? (
              <SettingsBadge tone="warning">{t("broken_links.count_warning", { count: group.counts.warning })}</SettingsBadge>
            ) : null}
            {group.counts.unchecked > 0 ? (
              <SettingsBadge>{t("broken_links.count_unchecked", { count: group.counts.unchecked })}</SettingsBadge>
            ) : null}
            {group.counts.ignored > 0 ? (
              <SettingsBadge>{t("broken_links.count_ignored", { count: group.counts.ignored })}</SettingsBadge>
            ) : null}
            {group.counts.ok > 0 ? (
              <SettingsBadge tone="success">{t("broken_links.count_ok", { count: group.counts.ok })}</SettingsBadge>
            ) : null}
          </span>
        }
      />
      <SettingsCardBody>
        <div className="space-y-0">
          {group.links.map((link) => (
            <LinkRow
              key={link.id}
              link={link}
              acting={actingLinkId === link.id}
              onRecheck={onRecheck}
              onToggleIgnore={onToggleIgnore}
            />
          ))}
        </div>
      </SettingsCardBody>
    </SettingsCard>
  );
}

export function BrokenLinksPage() {
  const { t } = useTranslation();
  const siteConfig = useSiteConfig();
  const { showAlert, AlertUI } = useAlert();

  const [scope, setScope] = useState<BrokenLinksScope>("broken");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<BrokenLinksResponse | null>(null);
  const [scanning, setScanning] = useState(false);
  const [reindexing, setReindexing] = useState(false);
  const [actingLinkId, setActingLinkId] = useState<number | null>(null);

  const load = useCallback((nextScope: BrokenLinksScope) => {
    setLoading(true);
    setError(null);
    client.brokenLinks
      .report(nextScope)
      .then(({ data: payload, error: requestError }) => {
        if (requestError) {
          setError(requestError.value);
          return;
        }
        if (payload) {
          setData(payload);
        }
      })
      .finally(() => setLoading(false));
  }, []);

  useEffect(() => {
    load(scope);
  }, [load, scope]);

  const handleScan = () => {
    setScanning(true);
    client.brokenLinks
      .scan()
      .then(({ data: result, error: requestError }) => {
        if (requestError) {
          showAlert(requestError.value);
          return;
        }
        if (result) {
          showAlert(
            t("broken_links.scan_result", {
              checked: result.checked,
              broken: result.broken,
              warning: result.warning,
              remaining: result.remaining,
            }),
          );
          if (result.budgetStopped) {
            showAlert(t("broken_links.scan_budget_stopped"));
          }
          load(scope);
        }
      })
      .finally(() => setScanning(false));
  };

  const handleReindex = () => {
    setReindexing(true);

    const totals = { scanned: 0, added: 0, removed: 0 };

    // 后端按批重建（一次 20 篇，免费版 CPU 预算决定的），这里连续点几轮直到它说没有剩余
    const step = async (round: number): Promise<void> => {
      const { data: result, error: requestError } = await client.brokenLinks.reindex();
      if (requestError) {
        showAlert(requestError.value);
        return;
      }
      if (!result) return;

      totals.scanned += result.scanned;
      totals.added += result.added;
      totals.removed += result.removed;

      if (result.remaining > 0 && round < 14) {
        await step(round + 1);
        return;
      }

      if (result.remaining > 0) {
        showAlert(t("broken_links.reindex_partial", { ...totals, remaining: result.remaining }));
        load(scope);
        return;
      }

      showAlert(t("broken_links.reindex_result", totals));
      load(scope);
    };

    step(1).finally(() => setReindexing(false));
  };

  const handleRecheck = (link: BrokenLinkItem) => {
    setActingLinkId(link.id);
    client.brokenLinks
      .recheck(link.id)
      .then(({ data: result, error: requestError }) => {
        if (requestError) {
          showAlert(requestError.value);
          return;
        }
        if (result) {
          setData((previous) => {
            if (!previous) return previous;
            return {
              ...previous,
              groups: previous.groups.map((group) => ({
                ...group,
                links: group.links.map((item) =>
                  item.id === link.id
                    ? {
                        ...item,
                        status: result.status,
                        httpStatus: result.httpStatus,
                        error: result.error,
                        finalUrl: result.finalUrl,
                        checkedAt: new Date().toISOString(),
                      }
                    : item,
                ),
              })),
            };
          });
        }
      })
      .finally(() => setActingLinkId(null));
  };

  const handleToggleIgnore = (link: BrokenLinkItem) => {
    const nextIgnored = link.status !== "ignored";
    setActingLinkId(link.id);
    client.brokenLinks
      .setIgnored(link.id, nextIgnored)
      .then(({ error: requestError }) => {
        if (requestError) {
          showAlert(requestError.value);
          return;
        }
        showAlert(
          t(nextIgnored ? "broken_links.ignore_result" : "broken_links.unignore_result"),
        );
        load(scope);
      })
      .finally(() => setActingLinkId(null));
  };

  const summary = data?.summary;
  const groups = data?.groups ?? [];
  const disabled = data && !data.settings.enable;
  const selfHostsUnknown = data && !data.settings.selfHostsKnown;

  return (
    <div className="flex w-full flex-col gap-4">
      <Helmet>
        <title>{`${t("broken_links.title")} - ${siteConfig.name}`}</title>
      </Helmet>

      <AlertUI />

      <SettingsCard>
        <SettingsCardHeader
          title={t("broken_links.toolbar_title")}
          description={
            disabled
              ? t("broken_links.disabled_hint")
              : t("broken_links.toolbar_description", { batch: data?.settings.batchSize ?? 12 })
          }
        />
        <SettingsCardBody>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              title={scanning ? t("broken_links.scanning") : t("broken_links.scan")}
              disabled={scanning || Boolean(disabled)}
              onClick={handleScan}
            />
            <Button
              secondary
              title={reindexing ? t("broken_links.reindexing") : t("broken_links.reindex")}
              disabled={reindexing || Boolean(disabled)}
              onClick={handleReindex}
            />
            <Button secondary title={t("broken_links.refresh")} disabled={loading} onClick={() => load(scope)} />
          </div>
        </SettingsCardBody>
      </SettingsCard>

      {selfHostsUnknown ? (
        <SettingsCard tone="warning">
          <SettingsCardHeader
            title={t("broken_links.self_host_unknown_title")}
            description={t("broken_links.self_host_unknown_description")}
          />
        </SettingsCard>
      ) : null}

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-6">
        <SettingsCard tone="danger">
          <SettingsCardHeader title={String(summary?.broken ?? 0)} description={t("broken_links.summary.broken")} />
        </SettingsCard>
        <SettingsCard tone="warning">
          <SettingsCardHeader title={String(summary?.warning ?? 0)} description={t("broken_links.summary.warning")} />
        </SettingsCard>
        <SettingsCard>
          <SettingsCardHeader title={String(summary?.unchecked ?? 0)} description={t("broken_links.summary.unchecked")} />
        </SettingsCard>
        <SettingsCard tone="success">
          <SettingsCardHeader title={String(summary?.ok ?? 0)} description={t("broken_links.summary.ok")} />
        </SettingsCard>
        <SettingsCard>
          <SettingsCardHeader title={String(summary?.ignored ?? 0)} description={t("broken_links.summary.ignored")} />
        </SettingsCard>
        <SettingsCard tone="danger">
          <SettingsCardHeader
            title={String(summary?.feedsWithBroken ?? 0)}
            description={t("broken_links.summary.feeds_with_broken")}
          />
        </SettingsCard>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {SCOPES.map((item) => (
          <Button
            key={item}
            secondary={scope !== item}
            title={t(`broken_links.scope.${item}`)}
            onClick={() => setScope(item)}
          />
        ))}
        {data?.generatedAt ? (
          <span className="text-sm text-neutral-500 dark:text-neutral-400">
            {t("broken_links.generated_at", { date: new Date(data.generatedAt).toLocaleString() })}
          </span>
        ) : null}
      </div>

      {loading ? (
        <div className="flex items-center gap-3 py-8 text-sm text-neutral-500 dark:text-neutral-400">
          <ReactLoading width="1.25em" height="1.25em" type="spin" color="#FC466B" />
          <span>{t("broken_links.loading")}</span>
        </div>
      ) : null}

      {error ? (
        <SettingsCard tone="danger">
          <SettingsCardHeader title={t("broken_links.load_failed")} description={error} />
        </SettingsCard>
      ) : null}

      {!loading && !error && groups.length === 0 ? (
        <SettingsCard tone="success">
          <SettingsCardHeader
            title={t(`broken_links.empty_title_${scope}`)}
            description={t(`broken_links.empty_description_${scope}`)}
          />
        </SettingsCard>
      ) : null}

      {!loading && !error ? (
        <div className="space-y-4">
          {groups.map((group) => (
            <FeedGroupCard
              key={group.feedId}
              group={group}
              actingLinkId={actingLinkId}
              onRecheck={handleRecheck}
              onToggleIgnore={handleToggleIgnore}
            />
          ))}
        </div>
      ) : null}
    </div>
  );
}
