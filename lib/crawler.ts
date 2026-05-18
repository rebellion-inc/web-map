import * as cheerio from "cheerio";

export type PageStatus = "ok" | "error" | "skipped";

export type CrawledPage = {
  url: string;
  status: PageStatus;
  statusCode?: number;
  title?: string;
  contentType?: string;
  depth: number;
  bytes?: number;
  durationMs?: number;
  outboundLinks?: number;
  error?: string;
  foundFrom?: string;
};

export type CrawlEvent =
  | { type: "start"; origin: string; maxPages: number; maxDepth: number }
  | { type: "queued"; url: string; depth: number; queueSize: number }
  | { type: "page"; page: CrawledPage; visited: number; queueSize: number }
  | { type: "done"; total: number; durationMs: number }
  | { type: "error"; message: string };

export type CrawlOptions = {
  startUrl: string;
  maxPages?: number;
  maxDepth?: number;
  concurrency?: number;
  timeoutMs?: number;
  userAgent?: string;
  signal?: AbortSignal;
};

const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (compatible; WebMapCrawler/0.1; +https://example.local/bot)";

function normalizeUrl(raw: string, base?: string): string | null {
  try {
    const u = new URL(raw, base);
    u.hash = "";
    if ((u.protocol === "http:" && u.port === "80") || (u.protocol === "https:" && u.port === "443")) {
      u.port = "";
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.pathname === "") u.pathname = "/";
    return u.toString();
  } catch {
    return null;
  }
}

function sameOrigin(a: string, b: string): boolean {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    return ua.origin === ub.origin;
  } catch {
    return false;
  }
}

export async function* crawl(opts: CrawlOptions): AsyncGenerator<CrawlEvent> {
  const maxPages = Math.min(Math.max(opts.maxPages ?? 100, 1), 1000);
  const maxDepth = Math.min(Math.max(opts.maxDepth ?? 3, 0), 10);
  const concurrency = Math.min(Math.max(opts.concurrency ?? 4, 1), 16);
  const timeoutMs = Math.min(Math.max(opts.timeoutMs ?? 10_000, 1000), 30_000);
  const userAgent = opts.userAgent ?? DEFAULT_USER_AGENT;

  const startedAt = Date.now();
  const start = normalizeUrl(opts.startUrl);
  if (!start) {
    yield { type: "error", message: "開始URLが不正です" };
    return;
  }

  yield { type: "start", origin: new URL(start).origin, maxPages, maxDepth };

  const visited = new Set<string>();
  const queue: Array<{ url: string; depth: number; foundFrom?: string }> = [
    { url: start, depth: 0 },
  ];
  visited.add(start);
  yield { type: "queued", url: start, depth: 0, queueSize: queue.length };

  let processed = 0;

  async function fetchPage(item: { url: string; depth: number; foundFrom?: string }): Promise<{
    page: CrawledPage;
    discovered: Array<{ url: string; depth: number; foundFrom: string }>;
  }> {
    const t0 = Date.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const linkedSignal = opts.signal
      ? AbortSignal.any([controller.signal, opts.signal])
      : controller.signal;

    try {
      const res = await fetch(item.url, {
        redirect: "follow",
        signal: linkedSignal,
        headers: {
          "user-agent": userAgent,
          accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5",
        },
      });
      const contentType = res.headers.get("content-type") ?? "";
      const isHtml = contentType.includes("text/html") || contentType.includes("xhtml");
      let title: string | undefined;
      let bytes = 0;
      const discovered: Array<{ url: string; depth: number; foundFrom: string }> = [];

      if (isHtml && res.ok) {
        const text = await res.text();
        bytes = text.length;
        const $ = cheerio.load(text);
        title = $("title").first().text().trim() || undefined;

        if (item.depth < maxDepth) {
          const links = new Set<string>();
          $("a[href]").each((_, el) => {
            const href = $(el).attr("href");
            if (!href) return;
            const norm = normalizeUrl(href, item.url);
            if (!norm) return;
            if (!sameOrigin(norm, start!)) return;
            links.add(norm);
          });
          for (const link of links) {
            discovered.push({ url: link, depth: item.depth + 1, foundFrom: item.url });
          }
        }
        return {
          page: {
            url: item.url,
            status: "ok",
            statusCode: res.status,
            title,
            contentType,
            depth: item.depth,
            bytes,
            durationMs: Date.now() - t0,
            outboundLinks: discovered.length,
            foundFrom: item.foundFrom,
          },
          discovered,
        };
      }

      try {
        const buf = await res.arrayBuffer();
        bytes = buf.byteLength;
      } catch {}

      return {
        page: {
          url: item.url,
          status: res.ok ? "ok" : "error",
          statusCode: res.status,
          contentType,
          depth: item.depth,
          bytes,
          durationMs: Date.now() - t0,
          foundFrom: item.foundFrom,
        },
        discovered: [],
      };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return {
        page: {
          url: item.url,
          status: "error",
          depth: item.depth,
          durationMs: Date.now() - t0,
          error: msg,
          foundFrom: item.foundFrom,
        },
        discovered: [],
      };
    } finally {
      clearTimeout(timer);
    }
  }

  type PendingItem = { url: string; depth: number; foundFrom?: string };
  const inFlight = new Map<Promise<unknown>, PendingItem>();

  async function spawnUntilFull() {
    while (
      queue.length > 0 &&
      inFlight.size < concurrency &&
      processed + inFlight.size < maxPages
    ) {
      const next = queue.shift()!;
      const p = fetchPage(next).then((result) => ({ result, item: next }));
      inFlight.set(p as unknown as Promise<unknown>, next);
    }
  }

  await spawnUntilFull();

  while (inFlight.size > 0) {
    if (opts.signal?.aborted) {
      yield { type: "error", message: "中断されました" };
      return;
    }
    const finished = (await Promise.race(inFlight.keys())) as {
      result: Awaited<ReturnType<typeof fetchPage>>;
      item: PendingItem;
    };
    for (const [k, v] of inFlight) {
      if (v === finished.item) {
        inFlight.delete(k);
        break;
      }
    }
    processed++;
    yield {
      type: "page",
      page: finished.result.page,
      visited: processed,
      queueSize: queue.length + inFlight.size,
    };
    for (const d of finished.result.discovered) {
      if (visited.has(d.url)) continue;
      if (visited.size >= maxPages) break;
      visited.add(d.url);
      queue.push(d);
      yield {
        type: "queued",
        url: d.url,
        depth: d.depth,
        queueSize: queue.length + inFlight.size,
      };
    }
    await spawnUntilFull();
  }

  yield { type: "done", total: processed, durationMs: Date.now() - startedAt };
}
