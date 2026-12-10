import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import ReactLoading from "react-loading";
import { client } from "../app/runtime";
import type { StorageImageItem, StorageImageUsage } from "@rin/api";

function ImagePreviewModal({ item, onClose }: { item: StorageImageItem; onClose: () => void }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  const copyUrl = () => {
    navigator.clipboard.writeText(item.url).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={onClose}>
      <div
        className="max-h-[90vh] max-w-[90vw] overflow-hidden rounded-2xl bg-w shadow-2xl"
        onClick={e => e.stopPropagation()}
      >
        <div className="relative flex items-center justify-between border-b border-black/10 p-4 dark:border-white/10">
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium t-primary" title={item.fileName}>{item.fileName}</p>
            <p className="mt-0.5 text-xs t-secondary">
              {new Date(item.uploaded).toLocaleString()} · {formatSize(item.size)}
              {item.uploader ? ` · ${t("images.admin.uploaded_by", { name: item.uploader.username })}` : ""}
            </p>
            <div className="mt-1.5">
              {(() => {
                const badge = summarizeUsage((key, options) => String(t(key, options)), item.usage);
                return (
                  <span className={`inline-flex max-w-full items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium ${badge.className}`}>
                    <i className={`${badge.icon} text-[10px]`} aria-hidden="true" />
                    <span className="truncate">{badge.text}</span>
                  </span>
                );
              })()}
            </div>
            {item.usage.length > 0 ? (
              <ul className="mt-1.5 space-y-0.5">
                {item.usage.slice(0, 6).map((usage, index) => (
                  <li key={`${usage.type}-${usage.id ?? "x"}-${index}`} className="truncate text-[11px] text-neutral-400">
                    {usage.label}
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
          <div className="ml-4 flex items-center gap-2">
            <button
              onClick={copyUrl}
              className="flex items-center gap-1.5 rounded-xl border border-black/10 px-3 py-1.5 text-xs font-medium transition-colors hover:bg-neutral-100 dark:border-white/10 dark:hover:bg-white/5"
            >
              <i className={`${copied ? "ri-check-line text-green-500" : "ri-file-copy-line"}`} />
              {copied ? t("images.admin.copied") : t("images.admin.copy_url")}
            </button>
            <button onClick={onClose} className="rounded-xl p-1.5 transition-colors hover:bg-neutral-100 dark:hover:bg-white/5">
              <i className="ri-close-line text-lg t-primary" />
            </button>
          </div>
        </div>
        <div className="flex items-center justify-center overflow-auto p-4">
          <img src={item.url} alt={item.fileName} className="max-h-[70vh] max-w-full rounded-xl object-contain" />
        </div>
      </div>
    </div>
  );
}

function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * 图片库的筛选口径。
 *
 * 加这一层是因为"图片库里怎么突然多出来一张"没法靠文件名（一串 sha1）判断 ——
 * 只有把"它是谁的头像 / 哪篇文章的配图 / 根本没人用"摆出来，才看得懂。
 */
const STORAGE_SCOPES = ["all", "used", "avatar", "feed", "unused"] as const;
type StorageScope = (typeof STORAGE_SCOPES)[number];

function matchesScope(item: StorageImageItem, scope: StorageScope): boolean {
  switch (scope) {
    case "used":
      return item.usage.length > 0;
    case "unused":
      return item.usage.length === 0;
    case "avatar":
      return item.usage.some(u => u.type === "user_avatar" || u.type === "site_avatar" || u.type === "friend_avatar");
    case "feed":
      return item.usage.some(u => u.type === "feed" || u.type === "moment" || u.type === "comment");
    default:
      return true;
  }
}

type UsageBadge = {
  icon: string;
  text: string;
  className: string;
};

/**
 * 把引用列表压成一条人话标签。
 * 一个人把截图当头像上传，是最常见的"来路不明"来源 —— 所以头像排在最前面认。
 */
function summarizeUsage(
  t: (key: string, options?: Record<string, unknown>) => string,
  usage: StorageImageUsage[],
): UsageBadge {
  if (usage.length === 0) {
    return {
      icon: "ri-question-line",
      text: t("images.admin.usage_unused"),
      className: "bg-amber-50 text-amber-700 dark:bg-amber-500/10 dark:text-amber-300",
    };
  }

  const avatar = usage.find(u => u.type === "user_avatar");
  if (avatar) {
    return {
      icon: "ri-user-line",
      text: t("images.admin.usage_user_avatar", { name: avatar.label }),
      className: "bg-sky-50 text-sky-700 dark:bg-sky-500/10 dark:text-sky-300",
    };
  }

  const siteAvatar = usage.find(u => u.type === "site_avatar");
  if (siteAvatar) {
    return {
      icon: "ri-image-circle-line",
      text: t("images.admin.usage_site_avatar"),
      className: "bg-sky-50 text-sky-700 dark:bg-sky-500/10 dark:text-sky-300",
    };
  }

  const friendAvatar = usage.find(u => u.type === "friend_avatar");
  if (friendAvatar) {
    return {
      icon: "ri-links-line",
      text: t("images.admin.usage_friend_avatar", { name: friendAvatar.label }),
      className: "bg-violet-50 text-violet-700 dark:bg-violet-500/10 dark:text-violet-300",
    };
  }

  const feed = usage.find(u => u.type === "feed");
  if (feed) {
    return {
      icon: "ri-article-line",
      text: feed.draft
        ? t("images.admin.usage_feed_draft", { title: feed.label })
        : t("images.admin.usage_feed", { title: feed.label }),
      className: "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300",
    };
  }

  const moment = usage.find(u => u.type === "moment");
  if (moment) {
    return {
      icon: "ri-chat-quote-line",
      text: t("images.admin.usage_moment"),
      className: "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300",
    };
  }

  return {
    icon: "ri-chat-3-line",
    text: t("images.admin.usage_comment"),
    className: "bg-emerald-50 text-emerald-700 dark:bg-emerald-500/10 dark:text-emerald-300",
  };
}

export function ImagesAdminPage() {
  const { t } = useTranslation();
  const [images, setImages] = useState<StorageImageItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [preview, setPreview] = useState<StorageImageItem | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [cleaning, setCleaning] = useState(false);
  const [scope, setScope] = useState<StorageScope>("all");

  const filtered = useMemo(
    () => images.filter(img => matchesScope(img, scope)),
    [images, scope],
  );

  const unusedCount = useMemo(() => images.filter(img => img.usage.length === 0).length, [images]);

  const showToast = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast(null), 2000);
  };

  const loadImages = useCallback(async () => {
    setLoading(true);
    setError(null);
    const res = await client.storage.list();
    if (res.error) {
      setError(res.error.value);
    } else if (res.data) {
      setImages(res.data.items);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    loadImages();
  }, [loadImages]);

  const handleDelete = async (key: string) => {
    if (!confirm(t("images.admin.confirm_delete"))) return;
    setDeleting(key);
    const res = await client.storage.delete(key);
    if (res.error) {
      alert(res.error.value);
    } else {
      setImages(prev => prev.filter(img => img.key !== key));
      setSelected(prev => { const next = new Set(prev); next.delete(key); return next; });
    }
    setDeleting(null);
  };

  const handleBatchDelete = async () => {
    if (selected.size === 0) return;
    if (!confirm(t("images.admin.confirm_batch_delete", { count: selected.size }))) return;
    for (const key of selected) {
      const res = await client.storage.delete(key);
      if (res.error) {
        alert(`${t("images.admin.delete_failed")}: ${key} - ${res.error.value}`);
      } else {
        setImages(prev => prev.filter(img => img.key !== key));
      }
    }
    setSelected(new Set());
  };

  // 清理：删掉"全站没人引用"的图（文章删了、图没跟着走的那些）
  const handleCleanup = async () => {
    if (!confirm(t("images.admin.cleanup_confirm"))) return;
    setCleaning(true);
    const res = await client.storage.cleanup();
    setCleaning(false);
    if (res.error) {
      alert(res.error.value);
      return;
    }
    const result = res.data;
    if (result) {
      showToast(
        result.deleted > 0
          ? t("images.admin.cleanup_result", { deleted: result.deleted, kept: result.kept, size: formatSize(result.freedBytes) })
          : t("images.admin.cleanup_nothing", { kept: result.kept }),
      );
      if (result.deleted > 0) await loadImages();
    }
  };

  const toggleSelect = (key: string) => {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const selectAll = () => {
    if (selected.size === filtered.length && filtered.length > 0) {
      setSelected(new Set());
    } else {
      setSelected(new Set(filtered.map(img => img.key)));
    }
  };

  if (loading) {
    return (
      <div className="flex items-center justify-center py-20">
        <ReactLoading type="spin" color="var(--theme)" height={32} width={32} />
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex flex-col items-center justify-center py-20">
        <i className="ri-error-warning-line text-4xl text-red-500" />
        <p className="mt-4 text-sm t-secondary">{error}</p>
        <button onClick={loadImages} className="mt-4 rounded-xl bg-theme px-6 py-2 text-sm font-medium text-white transition-colors hover:opacity-80">
          {t("images.admin.retry")}
        </button>
      </div>
    );
  }

  return (
    <div>
      {preview && <ImagePreviewModal item={preview} onClose={() => setPreview(null)} />}

      {toast && (
        <div className="fixed bottom-6 left-1/2 z-50 -translate-x-1/2 rounded-xl bg-neutral-800 px-4 py-2 text-sm text-white shadow-lg dark:bg-neutral-200 dark:text-neutral-800">
          {toast}
        </div>
      )}

      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm t-secondary">
          {t("images.admin.total", { count: images.length })}
          {unusedCount > 0 ? (
            <span className="ml-2 text-amber-600 dark:text-amber-400">
              {t("images.admin.unused_hint", { count: unusedCount })}
            </span>
          ) : null}
        </p>
        <div className="flex items-center gap-3">
          <button
            onClick={handleCleanup}
            disabled={cleaning}
            title={t("images.admin.cleanup_desc")}
            className="flex items-center gap-1.5 rounded-lg border border-black/10 px-3 py-1.5 text-xs font-medium t-primary transition-colors hover:bg-neutral-100 disabled:opacity-50 dark:border-white/10 dark:hover:bg-white/5"
          >
            <i className="ri-brush-line" />
            {cleaning ? t("images.admin.cleanup_running") : t("images.admin.cleanup")}
          </button>
          <button
            onClick={selectAll}
            className="rounded-lg border border-black/10 px-3 py-1.5 text-xs font-medium t-primary transition-colors hover:bg-neutral-100 dark:border-white/10 dark:hover:bg-white/5"
          >
            {selected.size === filtered.length && filtered.length > 0 ? t("images.admin.deselect_all") : t("images.admin.select_all")}
          </button>
          {selected.size > 0 && (
            <button
              onClick={handleBatchDelete}
              className="rounded-lg bg-red-500 px-3 py-1.5 text-xs font-medium text-white transition-colors hover:bg-red-600"
            >
              {t("images.admin.delete_selected", { count: selected.size })}
            </button>
          )}
        </div>
      </div>

      <div className="mb-4 flex flex-wrap items-center gap-2">
        {STORAGE_SCOPES.map(item => {
          const count =
            item === "all"
              ? images.length
              : images.filter(img => matchesScope(img, item)).length;
          const active = scope === item;
          return (
            <button
              key={item}
              onClick={() => setScope(item)}
              className={`flex items-center gap-1 rounded-lg px-3 py-1.5 text-xs font-medium transition-colors ${
                active
                  ? "bg-theme text-white"
                  : "border border-black/10 t-primary hover:bg-neutral-100 dark:border-white/10 dark:hover:bg-white/5"
              }`}
            >
              {t(`images.admin.scope.${item}`)}
              <span className={active ? "text-white/70" : "text-neutral-400"}>{count}</span>
            </button>
          );
        })}
      </div>

      {filtered.length === 0 ? (
        <div className="flex flex-col items-center justify-center py-20">
          <i className="ri-image-line text-5xl text-neutral-300 dark:text-neutral-600" />
          <p className="mt-4 text-sm t-secondary">
            {images.length === 0
              ? t("images.admin.no_images")
              : t("images.admin.no_images_in_scope", { scope: t(`images.admin.scope.${scope}`) })}
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
          {filtered.map(img => (
            <div
              key={img.key}
              className={`group relative overflow-hidden rounded-2xl border ${
                selected.has(img.key)
                  ? "border-theme ring-2 ring-theme/30"
                  : "border-black/10 dark:border-white/10"
              } bg-w`}
            >
              <button
                onClick={() => toggleSelect(img.key)}
                className={`absolute left-2 top-2 z-10 flex h-5 w-5 items-center justify-center rounded-full border-2 transition-colors ${
                  selected.has(img.key)
                    ? "border-theme bg-theme text-white"
                    : "border-white/60 bg-black/30 text-transparent hover:border-white"
                }`}
              >
                {selected.has(img.key) && <i className="ri-check-line text-xs" />}
              </button>

              <button onClick={() => setPreview(img)} className="block w-full">
                <div className="aspect-square overflow-hidden bg-neutral-100 dark:bg-neutral-800">
                  <img
                    src={img.url}
                    alt={img.fileName}
                    className="h-full w-full object-cover transition-transform group-hover:scale-105"
                    loading="lazy"
                  />
                </div>
              </button>

              <div className="p-3">
                <p className="truncate text-xs font-medium t-primary" title={img.fileName}>
                  {img.fileName}
                </p>

                {/* 这张图到底在哪儿用着 —— 没有这一行，文件名只是一串 sha1，看不懂 */}
                <div className="mt-1.5">
                  {(() => {
                    const badge = summarizeUsage((key, options) => String(t(key, options)), img.usage);
                    return (
                      <span
                        className={`inline-flex max-w-full items-center gap-1 rounded-md px-1.5 py-0.5 text-[10px] font-medium ${badge.className}`}
                        title={img.usage.map(u => u.label).join("\n")}
                      >
                        <i className={`${badge.icon} text-[10px]`} aria-hidden="true" />
                        <span className="truncate">{badge.text}</span>
                        {img.usage.length > 1 ? <span className="opacity-70">+{img.usage.length - 1}</span> : null}
                      </span>
                    );
                  })()}
                </div>

                {/* 谁传的：新图有对象元数据，老图（2026-12 之前）一律显示未记录 */}
                <p className="mt-1 truncate text-[10px] text-neutral-400">
                  {img.uploader
                    ? t("images.admin.uploaded_by", { name: img.uploader.username })
                    : t("images.admin.uploader_unknown")}
                </p>

                <div className="mt-2 flex items-center justify-between">
                  <div className="flex flex-col gap-0.5">
                    <span className="text-[11px] text-neutral-400">{formatSize(img.size)}</span>
                    <span className="text-[10px] text-neutral-400">{new Date(img.uploaded).toLocaleDateString()}</span>
                  </div>
                  <div className="flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100">
                    <button
                      onClick={(e) => { e.stopPropagation(); setPreview(img); }}
                      className="rounded-lg p-1.5 text-neutral-500 transition-colors hover:bg-neutral-100 dark:hover:bg-white/10"
                      title={t("images.admin.preview")}
                    >
                      <i className="ri-eye-line text-sm" />
                    </button>
                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        navigator.clipboard.writeText(img.url).then(() => showToast(t("images.admin.copied")));
                      }}
                      className="rounded-lg p-1.5 text-neutral-500 transition-colors hover:bg-neutral-100 dark:hover:bg-white/10"
                      title={t("images.admin.copy_url")}
                    >
                      <i className="ri-file-copy-line text-sm" />
                    </button>
                    <button
                      onClick={(e) => { e.stopPropagation(); handleDelete(img.key); }}
                      disabled={deleting === img.key}
                      className="rounded-lg p-1.5 text-red-500 transition-colors hover:bg-red-50 dark:hover:bg-red-500/10 disabled:opacity-50"
                      title={t("images.admin.delete")}
                    >
                      <i className="ri-delete-bin-line text-sm" />
                    </button>
                  </div>
                </div>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
