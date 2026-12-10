import { describe, expect, it } from "bun:test";
import { extractExternalLinks, hashLinkUrl, isSelfHost, isUnfetchableHost, normalizeLinkUrl } from "../feed-links";

describe("normalizeLinkUrl", () => {
  it("keeps http(s) links and drops the hash", () => {
    expect(normalizeLinkUrl("https://example.com/a?b=1#section")).toBe("https://example.com/a?b=1");
  });

  it("drops default ports", () => {
    expect(normalizeLinkUrl("https://example.com:443/a")).toBe("https://example.com/a");
  });

  it("rejects non-web protocols and relative paths", () => {
    expect(normalizeLinkUrl("mailto:a@example.com")).toBeNull();
    expect(normalizeLinkUrl("javascript:alert(1)")).toBeNull();
    expect(normalizeLinkUrl("/feed/12")).toBeNull();
    expect(normalizeLinkUrl("#anchor")).toBeNull();
    expect(normalizeLinkUrl("//example.com/a")).toBeNull();
  });

  it("rejects local and private targets", () => {
    expect(normalizeLinkUrl("http://localhost:8080/a")).toBeNull();
    expect(normalizeLinkUrl("http://127.0.0.1/a")).toBeNull();
    expect(normalizeLinkUrl("http://192.168.1.10/a")).toBeNull();
    expect(normalizeLinkUrl("http://nas/a")).toBeNull();
  });
});

describe("isUnfetchableHost", () => {
  it("flags private ranges", () => {
    expect(isUnfetchableHost("10.1.2.3")).toBe(true);
    expect(isUnfetchableHost("172.20.0.1")).toBe(true);
    expect(isUnfetchableHost("169.254.169.254")).toBe(true);
    expect(isUnfetchableHost("printer.local")).toBe(true);
  });

  it("keeps public hosts", () => {
    expect(isUnfetchableHost("example.com")).toBe(false);
    expect(isUnfetchableHost("172.32.0.1")).toBe(false);
  });
});

describe("isSelfHost", () => {
  it("treats subdomains and www as self", () => {
    const selfHosts = ["blog.example.com"];
    expect(isSelfHost("blog.example.com", selfHosts)).toBe(true);
    expect(isSelfHost("www.blog.example.com", selfHosts)).toBe(true);
    expect(isSelfHost("cdn.blog.example.com", selfHosts)).toBe(true);
    expect(isSelfHost("example.org", selfHosts)).toBe(false);
  });

  it("accepts hosts with scheme or trailing slash", () => {
    expect(isSelfHost("example.com", ["https://example.com/"])).toBe(true);
  });
});

describe("hashLinkUrl", () => {
  it("is stable and cheap to compare", () => {
    expect(hashLinkUrl("https://example.com/a")).toBe(hashLinkUrl("https://example.com/a"));
    expect(hashLinkUrl("https://example.com/a")).not.toBe(hashLinkUrl("https://example.com/b"));
    expect(hashLinkUrl("https://example.com/a")).toHaveLength(16);
  });
});

describe("extractExternalLinks", () => {
  it("pulls markdown, autolinks and html anchors", () => {
    const content = [
      "看一下 [这篇](https://example.com/post) 和 https://example.org/bare 。",
      '<a href="https://example.net/html">html</a>',
      "",
      "[ref]: https://example.io/reference",
    ].join("\n");

    const urls = extractExternalLinks(content).map((link) => link.url);

    expect(urls).toContain("https://example.com/post");
    expect(urls).toContain("https://example.org/bare");
    expect(urls).toContain("https://example.net/html");
    expect(urls).toContain("https://example.io/reference");
  });

  it("strips trailing punctuation from bare urls", () => {
    const urls = extractExternalLinks("见 https://example.com/a?x=1）；还有 https://example.com/b.").map((link) => link.url);
    expect(urls).toContain("https://example.com/a?x=1");
    expect(urls).toContain("https://example.com/b");
  });

  it("keeps a balanced closing paren that belongs to the path", () => {
    const urls = extractExternalLinks("https://en.wikipedia.org/wiki/Foo_(bar) 就这样").map((link) => link.url);
    expect(urls[0]).toBe("https://en.wikipedia.org/wiki/Foo_(bar)");
  });

  it("ignores urls inside fenced code blocks and inline code", () => {
    const content = [
      "```bash",
      "curl https://code-only.example.com/api",
      "```",
      "行内 `https://inline-only.example.com` 也不算",
      "真正的链接 https://real.example.com/x",
    ].join("\n");

    const urls = extractExternalLinks(content).map((link) => link.url);
    expect(urls).toEqual(["https://real.example.com/x"]);
  });

  it("skips images by default and keeps them when asked", () => {
    const content = "![cover](https://cdn.example.com/cover.png)\n[文字](https://example.com/a)";

    expect(extractExternalLinks(content).map((link) => link.url)).toEqual(["https://example.com/a"]);

    const withImages = extractExternalLinks(content, { includeImages: true });
    expect(withImages.map((link) => link.url)).toContain("https://cdn.example.com/cover.png");
    expect(withImages.find((link) => link.url === "https://cdn.example.com/cover.png")?.kind).toBe("image");
  });

  it("drops the site's own links", () => {
    const content = "[站内](https://blog.example.com/feed/1)\n[站外](https://other.example.com/x)";
    const urls = extractExternalLinks(content, { selfHosts: ["blog.example.com"] }).map((link) => link.url);
    expect(urls).toEqual(["https://other.example.com/x"]);
  });

  it("deduplicates and respects the limit", () => {
    const content = [
      "https://a.example.com/1",
      "https://a.example.com/1",
      "https://a.example.com/2",
      "https://a.example.com/3",
    ].join("\n");

    expect(extractExternalLinks(content).map((link) => link.url)).toEqual([
      "https://a.example.com/1",
      "https://a.example.com/2",
      "https://a.example.com/3",
    ]);
    expect(extractExternalLinks(content, { limit: 2 })).toHaveLength(2);
  });

  it("returns nothing for empty content", () => {
    expect(extractExternalLinks("")).toEqual([]);
    expect(extractExternalLinks(undefined as unknown as string)).toEqual([]);
  });
});
