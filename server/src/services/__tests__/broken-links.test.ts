import { afterEach, describe, expect, it } from "bun:test";
import {
  classifyHttpStatus,
  createBudget,
  FEED_LINK_STATUSES,
  probeLink,
  resolveFeedLinkSettings,
  type ConfigReader,
  type FeedLinkSettings,
} from "../broken-links";

const settings: FeedLinkSettings = {
  enable: true,
  ua: "Rin-LinkCheck/0.1.0",
  batchSize: 12,
  timeoutMs: 3000,
  includeImages: false,
  selfHosts: [],
};

const realFetch = globalThis.fetch;

function stubFetch(handler: (url: string, method: string, init?: any) => Response | Promise<Response>) {
  const calls: Array<{ url: string; method: string; init?: any }> = [];
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input.url;
    const method = init?.method ?? "GET";
    calls.push({ url, method, init });
    return handler(url, method, init);
  }) as typeof fetch;
  return calls;
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

function fakeConfig(values: Record<string, unknown>): ConfigReader {
  return {
    async get(key) {
      return values[key];
    },
    async set() {},
    async getOrDefault<T>(key: string, defaultValue: T) {
      return (values[key] as T) ?? defaultValue;
    },
  };
}

describe("FEED_LINK_STATUSES", () => {
  it("covers exactly the states the UI renders", () => {
    expect([...FEED_LINK_STATUSES]).toEqual(["unchecked", "ok", "broken", "warning", "ignored"]);
  });
});

describe("resolveFeedLinkSettings", () => {
  it("falls back to sane defaults", async () => {
    const resolved = await resolveFeedLinkSettings(fakeConfig({}));
    expect(resolved.enable).toBe(true);
    // 默认 12 条/轮：免费版单次调用 50 个 subrequest，每条最多 2 次请求，留足余量
    expect(resolved.batchSize).toBe(12);
    expect(resolved.timeoutMs).toBe(8000);
    expect(resolved.includeImages).toBe(false);
    expect(resolved.selfHosts).toEqual([]);
  });

  it("clamps numbers coming from a text config field", async () => {
    const resolved = await resolveFeedLinkSettings(fakeConfig({
      broken_link_batch_size: "999",
      broken_link_timeout_ms: "10",
    }));
    expect(resolved.batchSize).toBe(20);
    expect(resolved.timeoutMs).toBe(2000);
  });

  it("parses self hosts from a comma list", async () => {
    const resolved = await resolveFeedLinkSettings(fakeConfig({
      broken_link_self_hosts: "blog.example.com, example.org",
    }));
    expect(resolved.selfHosts).toEqual(["blog.example.com", "example.org"]);
  });
});

describe("classifyHttpStatus", () => {
  it("treats 2xx and 3xx as alive", () => {
    expect(classifyHttpStatus(200).status).toBe("ok");
    expect(classifyHttpStatus(204).status).toBe("ok");
    expect(classifyHttpStatus(302).status).toBe("ok");
  });

  it("treats 404/410 as broken", () => {
    expect(classifyHttpStatus(404).status).toBe("broken");
    expect(classifyHttpStatus(410).status).toBe("broken");
  });

  it("treats bot-blocking as a warning that never upgrades", () => {
    for (const status of [401, 403, 405, 406, 415, 429, 451, 999]) {
      const verdict = classifyHttpStatus(status);
      expect(verdict.status).toBe("warning");
      // 站点主动挡机器 ≠ 链接死了，哪怕测一百次也不该升级成 broken
      expect(verdict.upgradeable).toBe(false);
    }
  });

  it("marks 5xx as a warning that may upgrade after repeated failures", () => {
    const verdict = classifyHttpStatus(503);
    expect(verdict.status).toBe("warning");
    expect(verdict.upgradeable).toBe(true);
  });
});

describe("probeLink", () => {
  it("accepts a HEAD 200 without a second request", async () => {
    const calls = stubFetch(() => new Response(null, { status: 200 }));
    const result = await probeLink("https://example.com/a", settings);

    expect(result.status).toBe("ok");
    expect(result.httpStatus).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].method).toBe("HEAD");
  });

  it("never follows redirects and reports the target", async () => {
    const calls = stubFetch(() => new Response(null, { status: 301, headers: { location: "/new-home" } }));
    const result = await probeLink("https://example.com/old", settings);

    // 3xx 已经证明链接还活着；跟过去只会白烧一次 subrequest
    expect(result.status).toBe("ok");
    expect(result.finalUrl).toBe("https://example.com/new-home");
    expect(calls).toHaveLength(1);
    expect(calls[0].init?.redirect).toBe("manual");
  });

  it("retries with GET when HEAD is blocked", async () => {
    const calls = stubFetch((_url, method) =>
      method === "HEAD" ? new Response(null, { status: 405 }) : new Response("ok", { status: 200 }),
    );
    const result = await probeLink("https://example.com/a", settings);

    expect(result.status).toBe("ok");
    expect(calls.map((call) => call.method)).toEqual(["HEAD", "GET"]);
  });

  it("does not burn a GET on a clear 404", async () => {
    const calls = stubFetch(() => new Response(null, { status: 404 }));
    const result = await probeLink("https://example.com/gone", settings);

    expect(result.status).toBe("broken");
    expect(result.httpStatus).toBe(404);
    expect(calls).toHaveLength(1);
  });

  it("does not call network failures dead", async () => {
    stubFetch(() => {
      throw new TypeError("fetch failed");
    });
    const result = await probeLink("https://slow.example.com/a", settings);

    // 中文博客的外链主体是知乎 / B 站 / 公众号，从 CF 边缘超时是常态 ——
    // 判 broken 会成片标红，所以先记"待确认"，连续多次才升级
    expect(result.status).toBe("warning");
    expect(result.upgradeable).toBe(true);
    expect(result.httpStatus).toBeNull();
    expect(result.error).toContain("fetch failed");
  });

  it("reports timeouts by name so the UI can translate them", async () => {
    stubFetch(() => {
      const error = new Error("The operation timed out.");
      error.name = "TimeoutError";
      throw error;
    });
    const result = await probeLink("https://slow.example.com/a", settings);
    expect(result.error).toBe("timeout");
    expect(result.status).toBe("warning");
  });

  it("never requests a private address", async () => {
    const calls = stubFetch(() => new Response(null, { status: 200 }));
    const result = await probeLink("http://127.0.0.1:8080/admin", settings);

    expect(result.status).toBe("broken");
    expect(result.error).toContain("blocked");
    expect(calls).toHaveLength(0);
  });

  it("stops before firing a request once the budget is gone", async () => {
    const calls = stubFetch(() => new Response(null, { status: 200 }));
    const budget = createBudget(0);

    await expect(probeLink("https://example.com/a", settings, budget)).rejects.toThrow(/budget/i);
    expect(calls).toHaveLength(0);
  });

  it("spends at most two subrequests per link", async () => {
    const calls = stubFetch((_url, method) =>
      method === "HEAD" ? new Response(null, { status: 403 }) : new Response(null, { status: 403 }),
    );
    const budget = createBudget(10);
    await probeLink("https://example.com/a", settings, budget);

    expect(calls).toHaveLength(2);
    expect(budget.remaining).toBe(8);
  });
});
