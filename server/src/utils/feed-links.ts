/**
 * 从帖子正文里抠出可以体检的外链。
 *
 * 为什么要单独一个提取器：正文是 markdown + 少量 HTML 混排，外链可能写成
 *   - `[文字](https://example.com/a)`
 *   - 引用式 `[1]: https://example.com/a`
 *   - 裸链 `看这个 https://example.com/a 挺好`
 *   - HTML `<a href="https://example.com/a">`
 *   - 图片 `![](https://cdn.example.com/a.png)`
 * 光靠正则扫 `http` 会把代码块里的示例、脚注标记、以及"自己站点的链接"一起抓进来，
 * 后者尤其麻烦：Worker 不能 fetch 自己域名的地址，测了必然报错。
 */

export type FeedLinkKind = "link" | "image";

export interface ExtractedFeedLink {
  url: string;
  host: string;
  kind: FeedLinkKind;
}

export interface ExtractFeedLinksOptions {
  /** 自己站点的域名（含子域）：这些不算外链，也不该拿去检测 */
  selfHosts?: Iterable<string>;
  /** 图片链接要不要一起查（封面/正文图挂掉也算问题，但会显著增加请求量），默认 false */
  includeImages?: boolean;
  /** 单篇最多保留多少个，默认 80 */
  limit?: number;
}

/** 明显不可能（或不该）去请求的协议与地址 */
const UNSUPPORTED_PROTOCOL = /^(mailto|tel|javascript|data|file|ftp|sms|magnet|bitcoin|itms-apps):/i;

/** 不该被探测的地址：本机 / 私网 / 局域网域名（正文内容不可信，别让它当 SSRF 跳板） */
const PRIVATE_HOST_PATTERNS: Array<(host: string) => boolean> = [
  (host) => host === "localhost" || host.endsWith(".localhost"),
  (host) => host === "0.0.0.0" || host === "[::]" || host === "::1" || host === "[::1]",
  (host) => /^127\./.test(host),
  (host) => /^10\./.test(host),
  (host) => /^192\.168\./.test(host),
  (host) => /^169\.254\./.test(host),
  (host) => /^172\.(1[6-9]|2\d|3[01])\./.test(host),
  (host) => host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".lan"),
  (host) => host.endsWith(".home.arpa"),
  // 单标签主机名（`http://nas/...`）在公网没有意义，但在内网就是一台机器
  (host) => !host.includes(".") && !host.includes(":"),
];

function stripTrailingPunctuation(value: string): string {
  let out = value.trim();
  // 中文正文里链接后常紧跟标点，英文正文里常跟句号/逗号/右括号
  const trailing = /[.,;:!?'"`>\]\}）】》，。；：！？、]+$/;
  out = out.replace(trailing, "");
  // 右括号要看成对：`(见 https://a.com/x)` 的 `)` 是外层标点，得裁；
  // `https://en.wikipedia.org/wiki/Foo_(bar)` 的 `)` 属于路径，不能裁。
  while (out.endsWith(")")) {
    const opens = (out.match(/\(/g) || []).length;
    const closes = (out.match(/\)/g) || []).length;
    if (opens >= closes) break;
    out = out.slice(0, -1).replace(trailing, "");
  }
  return out;
}

/** 规范化用于检测的 URL：只留 http(s)，去掉 #hash 与默认端口；不可用的返回 null */
export function normalizeLinkUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/^<|>$/g, "");
  if (!trimmed) return null;
  if (UNSUPPORTED_PROTOCOL.test(trimmed)) return null;
  if (trimmed.startsWith("#") || trimmed.startsWith("//")) return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (!parsed.hostname) return null;

  const host = parsed.hostname.toLowerCase();
  if (isUnfetchableHost(host)) return null;

  parsed.hash = "";
  const port = parsed.port;
  if ((parsed.protocol === "http:" && port === "80") || (parsed.protocol === "https:" && port === "443")) {
    parsed.port = "";
  }

  const url = parsed.toString();
  // `new URL("https://a.com")` 会补成 `https://a.com/`，统一保留，便于去重
  return url.length > 0 ? url : null;
}

/** host 是不是一个"请求不到 / 不该请求"的地址 */
export function isUnfetchableHost(host: string): boolean {
  const value = host.toLowerCase().replace(/\.$/, "");
  if (!value) return true;
  return PRIVATE_HOST_PATTERNS.some((match) => match(value));
}

/** 站点自己的域名（`host` 与其子域都算自己） */
export function isSelfHost(host: string, selfHosts?: Iterable<string>): boolean {
  if (!selfHosts) return false;
  const value = host.toLowerCase().replace(/^www\./, "");
  for (const raw of selfHosts) {
    const candidate = String(raw || "").toLowerCase().trim().replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0];
    if (!candidate) continue;
    if (value === candidate || value.endsWith(`.${candidate}`)) return true;
  }
  return false;
}

/** 双 32 位 FNV-1a：够短（16 hex）、够稳、同步算，用来做 (feed_id, url) 的唯一键 */
export function hashLinkUrl(url: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let index = 0; index < url.length; index += 1) {
    const code = url.charCodeAt(index);
    h1 = (h1 ^ code) >>> 0;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 = (h2 + code) >>> 0;
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, "0")}${h2.toString(16).padStart(8, "0")}`;
}

/**
 * 把代码块 / 行内代码 / 注释里的内容清掉。
 * 代码块里的 `https://...` 大多是示例（文档、curl 片段），拿去体检只会产生噪音。
 */
function stripCodeAndComments(content: string): string {
  return content
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/(^|\n)([ \t]*)(`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:\n[ \t]*\3[^\n]*(?=\n|$)|$)/g, "$1")
    .replace(/`[^`\n]*`/g, "");
}

interface RawCandidate {
  raw: string;
  kind: FeedLinkKind;
}

const MARKDOWN_IMAGE = /!\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;
const MARKDOWN_LINK = /\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+(?:"[^"]*"|'[^']*'|\([^)]*\)))?\s*\)/g;
const MARKDOWN_REFERENCE = /^[ \t]*\[[^\]]+\]:[ \t]*<?([^\s>]+)>?/gm;
const HTML_IMAGE = /<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']/gi;
const HTML_ANCHOR = /<a\b[^>]*\bhref\s*=\s*["']([^"']+)["']/gi;
const BARE_URL = /(?:^|[\s(（\[<"',，。：；])<?(https?:\/\/[^\s<>"'`）\]】》，。；、]+)/gi;

/** 从正文里抠出外链（已规范化、去重、按出现顺序） */
export function extractExternalLinks(
  content: string,
  options: ExtractFeedLinksOptions = {},
): ExtractedFeedLink[] {
  if (!content) return [];

  const { selfHosts, includeImages = false, limit = 80 } = options;
  const text = stripCodeAndComments(content);
  const candidates: RawCandidate[] = [];

  const imageMatches = [...text.matchAll(MARKDOWN_IMAGE)];
  for (const match of imageMatches) {
    candidates.push({ raw: match[1] || "", kind: "image" });
  }
  // 图片语法 `![alt](url)` 里含 `[alt](url)`，不先吃掉会顺带被当成普通链接；
  // 关了图片检测时那就成了"图片被当外链测"，所以要显式排除。
  const textWithoutImages = text.replace(MARKDOWN_IMAGE, " ");
  for (const match of textWithoutImages.matchAll(MARKDOWN_LINK)) {
    candidates.push({ raw: match[1] || "", kind: "link" });
  }
  for (const match of textWithoutImages.matchAll(MARKDOWN_REFERENCE)) {
    candidates.push({ raw: match[1] || "", kind: "link" });
  }
  for (const match of text.matchAll(HTML_IMAGE)) {
    candidates.push({ raw: match[1] || "", kind: "image" });
  }
  for (const match of text.matchAll(HTML_ANCHOR)) {
    candidates.push({ raw: match[1] || "", kind: "link" });
  }
  // 裸链扫描会在图片地址上再命中一次（`![](url)`、`<img src="url">` 里的 url 就是个裸 URL），
  // 所以最终判定要以"这个 URL 曾经以图片身份出现过"为准，否则关了图片检测也照样把图测了。
  for (const match of textWithoutImages.matchAll(BARE_URL)) {
    candidates.push({ raw: stripTrailingPunctuation(match[1] || ""), kind: "link" });
  }

  const imageUrls = new Set<string>();
  for (const candidate of candidates) {
    if (candidate.kind !== "image") continue;
    const url = normalizeLinkUrl(candidate.raw);
    if (url) imageUrls.add(url);
  }

  const seen = new Set<string>();
  const result: ExtractedFeedLink[] = [];

  for (const candidate of candidates) {
    const url = normalizeLinkUrl(candidate.raw);
    if (!url) continue;
    if (seen.has(url)) continue;

    const kind: FeedLinkKind = imageUrls.has(url) ? "image" : candidate.kind;
    if (kind === "image" && !includeImages) continue;

    let host = "";
    try {
      host = new URL(url).hostname.toLowerCase();
    } catch {
      continue;
    }

    if (isSelfHost(host, selfHosts)) continue;

    seen.add(url);
    result.push({ url, host, kind });
    if (result.length >= limit) break;
  }

  return result;
}
