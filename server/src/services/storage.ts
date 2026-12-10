import { inArray } from "drizzle-orm";
import { Hono } from "hono";
import type { AppContext } from "../core/hono-types";
import { profileAsync } from "../core/server-timing";
import { users } from "../db/schema";
import { getStorageObject, getStoragePublicUrl, putStorageObject, resolveStorageTarget } from "../utils/storage";
import { sweepOrphanImages } from "../utils/feed-images";
import { collectImageUsages, toImageFileName } from "../utils/image-usage";
import { createS3Client, deleteObject as deleteS3Object, listObjects as listS3Objects } from "../utils/s3";

function buf2hex(buffer: ArrayBuffer) {
    return [...new Uint8Array(buffer)]
        .map(x => x.toString(16).padStart(2, '0'))
        .join('');
}

/**
 * 上传白名单（2026-11-07 按交叉审查收紧）。
 *
 * 以前后缀直接取客户端给的 `key`、content-type 也直接用 `file.type`，而入口只判 `uid`，
 * 于是**任何注册读者**都能往本站域塞一个 `x.html` 或带脚本的 `.svg`，
 * 再通过 `/api/blob/<sha1>.html` 同源打开 —— 存储型 XSS，能偷管理员 cookie。
 * 现在只收常见图片格式，其余一律 400；BlobService 那头也补了兜底。
 */
const ALLOWED_IMAGE_EXT = /^(jpe?g|png|gif|webp|avif|ico)$/i;
/** 免费额度下别让一个人把 R2/S3 写满 */
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;

/**
 * 上传用途。前端在发请求时说明白（头像 / 文章配图 / 其它），写进对象元数据，
 * 图片库就能直接标注"这张是干什么的"。
 *
 * 为什么必须记：R2 对象天生不带"谁传的、做什么用"，一旦发生"我图片库里怎么多出来一张图"，
 * 光看文件名（一串 sha1）根本追不出来。记了之后，新图就能一眼看到上传者和用途。
 */
const UPLOAD_PURPOSES = ['avatar', 'feed', 'other'] as const;
type UploadPurpose = (typeof UPLOAD_PURPOSES)[number];

function normalizeUploadPurpose(value: unknown): UploadPurpose {
    return typeof value === 'string' && (UPLOAD_PURPOSES as readonly string[]).includes(value)
        ? (value as UploadPurpose)
        : 'other';
}

export function StorageService(): Hono {
    const app = new Hono();

    // POST /storage - Upload
    app.post('/', async (c: AppContext) => {
        const uid = c.get('uid');
        const env = c.get('env');

        if (!uid) {
            return c.text('Unauthorized', 401);
        }

        const body = await profileAsync(c, 'storage_parse', () => c.req.parseBody());
        const key = typeof body.key === 'string' ? body.key : '';
        const file = body.file as File;

        if (!key) {
            return c.text('key is required', 400);
        }
        if (!file || typeof file.arrayBuffer !== 'function') {
            return c.text('file is required', 400);
        }
        if (file.size > MAX_UPLOAD_BYTES) {
            return c.text('file is too large', 413);
        }

        const suffix = key.includes('.') ? (key.split('.').pop() || '').toLowerCase() : '';
        if (!ALLOWED_IMAGE_EXT.test(suffix)) {
            return c.text('only image files are allowed', 400);
        }
        const declaredType = (file.type || '').toLowerCase();
        if (declaredType && !declaredType.startsWith('image/')) {
            return c.text('only image files are allowed', 400);
        }
        if (declaredType === 'image/svg+xml') {
            return c.text('svg is not allowed', 400);
        }

        const fileBuffer = await profileAsync(c, 'storage_file_buffer', () => file.arrayBuffer());
        const hashArray = await profileAsync(c, 'storage_hash', () => crypto.subtle.digest(
            { name: 'SHA-1' },
            fileBuffer
        ));
        const hash = buf2hex(hashArray);
        const hashkey = `${hash}.${suffix}`;
        // 上传者与用途一起写进对象元数据，供图片库标注
        const purpose = normalizeUploadPurpose(body.purpose);

        try {
            const result = await profileAsync(c, 'storage_put', () => putStorageObject(
                env,
                hashkey,
                file,
                declaredType || 'application/octet-stream',
                new URL(c.req.url).origin,
                { uploader: String(uid), purpose },
            ));
            return c.json({ url: result.url });
        } catch (e: any) {
            console.error(e.message);
            const status = e.message?.includes('is not defined') ? 500 : 400;
            return c.text(e.message, status);
        }
    });

    // GET /storage/list - List all images (admin only)
    app.get('/list', async (c: AppContext) => {
        const uid = c.get('uid');
        const admin = c.get('admin');
        if (!uid || !admin) {
            return c.text('Forbidden', 403);
        }

        const env = c.get('env');
        const db = c.get('db');
        const target = resolveStorageTarget(env);
        const folder = target.folder;
        const baseUrl = new URL(c.req.url).origin;

        try {
            // 一次扫描算出"每张图被谁用着"。固定几次查询，与图片数量无关 ——
            // 免费版 Workers 的 CPU 预算撑不起"每张图各查 7 次库"。
            const usages = await profileAsync(c, 'storage_usages', () => collectImageUsages(db));

            const uploaderIds = new Set<number>();
            const decorate = (obj: {
                key: string;
                size: number;
                uploaded: Date;
                metadata?: Record<string, string>;
            }) => {
                const rawUploader = obj.metadata?.uploader ?? '';
                const uploaderId = Number.parseInt(rawUploader, 10);
                const known = Number.isFinite(uploaderId) && uploaderId > 0;
                if (known) uploaderIds.add(uploaderId);
                return {
                    key: obj.key,
                    fileName: obj.key.replace(folder, ''),
                    size: obj.size,
                    uploaded: obj.uploaded.toISOString(),
                    url: getStoragePublicUrl(env, obj.key, baseUrl),
                    uploaderId: known ? uploaderId : null,
                    purpose: obj.metadata?.purpose ?? '',
                    usage: usages.get(toImageFileName(obj.key)) ?? [],
                };
            };

            const imageExts = ['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.bmp', '.ico'];
            const isImage = (key: string) => imageExts.some(ext => key.toLowerCase().endsWith(ext));

            let objects: Array<{ key: string; size: number; uploaded: Date; metadata?: Record<string, string> }> = [];
            if (env.R2_BUCKET) {
                let cursor: string | undefined;
                do {
                    // include customMetadata：上传时记下的 uploader / purpose 就在这儿
                    const list = await env.R2_BUCKET.list({
                        prefix: folder,
                        cursor,
                        limit: 1000,
                        include: ['customMetadata'],
                    });
                    for (const obj of list.objects) {
                        objects.push({
                            key: obj.key,
                            size: obj.size,
                            uploaded: obj.uploaded,
                            metadata: obj.customMetadata,
                        });
                    }
                    cursor = list.truncated ? list.cursor : undefined;
                } while (cursor);
            } else {
                const client = createS3Client(env);
                const s3Objects = await listS3Objects(client, env, folder);
                objects = s3Objects.map(obj => ({
                    key: obj.key,
                    size: obj.size,
                    uploaded: obj.lastModified,
                }));
            }

            const decorated = objects
                .filter(obj => isImage(obj.key))
                .sort((a, b) => b.uploaded.getTime() - a.uploaded.getTime())
                .map(decorate);

            // 上传者姓名一次查完；没有元数据的老图这里是空集合
            const names = new Map<number, string>();
            if (uploaderIds.size > 0) {
                const rows = await db
                    .select({ id: users.id, username: users.username })
                    .from(users)
                    .where(inArray(users.id, [...uploaderIds]));
                for (const row of rows) names.set(row.id, row.username);
            }

            return c.json({
                items: decorated.map(item => ({
                    key: item.key,
                    fileName: item.fileName,
                    size: item.size,
                    uploaded: item.uploaded,
                    url: item.url,
                    purpose: item.purpose,
                    uploader: item.uploaderId
                        ? { id: item.uploaderId, username: names.get(item.uploaderId) || `#${item.uploaderId}` }
                        : null,
                    usage: item.usage,
                })),
                total: decorated.length,
            });
        } catch (e: any) {
            console.error("Storage list failed:", e.message);
            return c.text(e.message, 500);
        }
    });

    // POST /storage/cleanup - Delete every stored image that nothing references (admin only)
    app.post('/cleanup', async (c: AppContext) => {
        const uid = c.get('uid');
        const admin = c.get('admin');
        if (!uid || !admin) {
            return c.text('Forbidden', 403);
        }

        const env = c.get('env');
        const db = c.get('db');

        try {
            const result = await profileAsync(c, 'storage_cleanup', () => sweepOrphanImages(env, db));
            return c.json(result);
        } catch (e: any) {
            console.error("Storage cleanup failed:", e.message);
            return c.text(e.message, 500);
        }
    });

    // DELETE /storage/:key - Delete an image (admin only)
    app.delete('/:key', async (c: AppContext) => {
        const uid = c.get('uid');
        const admin = c.get('admin');
        if (!uid || !admin) {
            return c.text('Forbidden', 403);
        }

        const env = c.get('env');
        const key = c.req.param('key');

        if (!key) {
            return c.text('Key is required', 400);
        }

        try {
            if (env.R2_BUCKET) {
                await env.R2_BUCKET.delete(key);
            } else {
                const client = createS3Client(env);
                await deleteS3Object(client, env, key);
            }
            return c.json({ success: true });
        } catch (e: any) {
            console.error("Storage delete failed:", e.message);
            return c.text(e.message, 500);
        }
    });

    return app;
}

/**
 * 只有**内容哈希命名**的对象才敢下发 `immutable` 一年。
 * `images/favicon.png` / `images/originFavicon.png` 这类是固定 key，重新上传会原地覆盖，
 * 一年 immutable 会让"换了头像/图标"在自己的浏览器里一年都不生效。
 */
const CONTENT_HASH_KEY_RE = /(^|\/)[0-9a-f]{40}\.[a-z0-9]+$/i;

export function BlobService(): Hono {
    const app = new Hono();

    app.get("/*", async (c: AppContext) => {
        const env = c.get("env");
        const key = c.req.path.replace(/^\/blob\/?/, "");

        if (!key) {
            return c.text("Blob key is required", 400);
        }

        try {
            const response = await profileAsync(c, "blob_fetch", () => getStorageObject(env, decodeURIComponent(key)));

            if (!response) {
                return c.text("Not found", 404);
            }

            /**
             * 2026-10-28：给 blob 补长缓存。
             *
             * 背景（用户："每次回到首页都要在等着加载，而且我的图片是本站的图库"）：
             * 之前这里把存储层的响应头原样透传，R2 对象没带 `Cache-Control`，
             * 浏览器（尤其 iOS Safari）拿不到明确的缓存指令 ⇒ 每次进首页都可能重新拉 1.9MB 的 PNG。
             *
             * blob 的 key 是**内容哈希**（`images/<sha1>.png`），同一个 key 的内容永远不会变，
             * 所以可以放心用 `immutable` + 一年。要换图必然是换一个新 key。
             */
            const headers = new Headers(response.headers);
            if (CONTENT_HASH_KEY_RE.test(key)) {
                headers.set("Cache-Control", "public, max-age=31536000, immutable");
            } else {
                headers.set("Cache-Control", "public, max-age=300");
            }
            // 上传时的 Content-Type 来自客户端，别让浏览器把它当 HTML 执行
            headers.set("X-Content-Type-Options", "nosniff");
            /**
             * 2026-11-07：只有**真图片**允许内联渲染，其余一律当附件下载。
             * `nosniff` 只阻止嗅探，不阻止 `text/html` / `image/svg+xml` 按自己的类型执行 ——
             * 而上传入口只判 uid，等于任何注册读者都能在本站域托管一个会跑脚本的页面。
             */
            const serveType = (headers.get("Content-Type") || "").toLowerCase();
            if (!/^image\/(jpeg|png|gif|webp|avif|x-icon|vnd\.microsoft\.icon)$/.test(serveType)) {
                headers.set("Content-Disposition", "attachment");
            }

            return new Response(response.body, {
                status: response.status,
                headers,
            });
        } catch (error) {
            console.error("Blob fetch failed:", error);
            return c.text("Blob fetch failed", 500);
        }
    });

    return app;
}
