"use client";

import { useCallback, useMemo, useRef, useState } from "react";

type PageStatus = "ok" | "error" | "skipped";

type CrawledPage = {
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

type CrawlEvent =
  | { type: "start"; origin: string; maxPages: number; maxDepth: number }
  | { type: "queued"; url: string; depth: number; queueSize: number }
  | { type: "page"; page: CrawledPage; visited: number; queueSize: number }
  | { type: "done"; total: number; durationMs: number }
  | { type: "error"; message: string };

type SortKey = "discovered" | "depth" | "status" | "url";

function formatBytes(n?: number) {
  if (n === undefined) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function statusColor(p: CrawledPage) {
  if (p.status === "error") return "bg-red-100 text-red-800 dark:bg-red-950 dark:text-red-200";
  if (p.statusCode && p.statusCode >= 400)
    return "bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200";
  if (p.statusCode && p.statusCode >= 300)
    return "bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-200";
  return "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200";
}

export default function Home() {
  const [url, setUrl] = useState("");
  const [maxPages, setMaxPages] = useState(100);
  const [maxDepth, setMaxDepth] = useState(3);
  const [concurrency, setConcurrency] = useState(4);
  const [running, setRunning] = useState(false);
  const [pages, setPages] = useState<CrawledPage[]>([]);
  const [queueSize, setQueueSize] = useState(0);
  const [status, setStatus] = useState<string>("");
  const [errorMessage, setErrorMessage] = useState<string>("");
  const [sortKey, setSortKey] = useState<SortKey>("discovered");
  const [sortDir, setSortDir] = useState<"asc" | "desc">("asc");
  const [filterText, setFilterText] = useState("");
  const [onlyErrors, setOnlyErrors] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  const stats = useMemo(() => {
    const total = pages.length;
    const okCount = pages.filter(
      (p) => p.status === "ok" && (!p.statusCode || p.statusCode < 400),
    ).length;
    const errorCount = pages.filter(
      (p) => p.status === "error" || (p.statusCode !== undefined && p.statusCode >= 400),
    ).length;
    const avgMs =
      total > 0
        ? Math.round(pages.reduce((s, p) => s + (p.durationMs ?? 0), 0) / total)
        : 0;
    return { total, okCount, errorCount, avgMs };
  }, [pages]);

  const visiblePages = useMemo(() => {
    const ft = filterText.trim().toLowerCase();
    let list = pages;
    if (ft) {
      list = list.filter(
        (p) =>
          p.url.toLowerCase().includes(ft) || (p.title ?? "").toLowerCase().includes(ft),
      );
    }
    if (onlyErrors) {
      list = list.filter(
        (p) =>
          p.status === "error" || (p.statusCode !== undefined && p.statusCode >= 400),
      );
    }
    const dir = sortDir === "asc" ? 1 : -1;
    const sorted = [...list].sort((a, b) => {
      switch (sortKey) {
        case "depth":
          return (a.depth - b.depth) * dir;
        case "status":
          return ((a.statusCode ?? 0) - (b.statusCode ?? 0)) * dir;
        case "url":
          return a.url.localeCompare(b.url) * dir;
        case "discovered":
        default:
          return (pages.indexOf(a) - pages.indexOf(b)) * dir;
      }
    });
    return sorted;
  }, [pages, filterText, onlyErrors, sortKey, sortDir]);

  const applyEvent = useCallback((ev: CrawlEvent) => {
    if (ev.type === "start") {
      setStatus(
        `クロール開始: ${ev.origin} (最大 ${ev.maxPages}ページ / 深さ${ev.maxDepth})`,
      );
    } else if (ev.type === "queued") {
      setQueueSize(ev.queueSize);
    } else if (ev.type === "page") {
      setPages((prev) => [...prev, ev.page]);
      setQueueSize(ev.queueSize);
      setStatus(`進行中: ${ev.visited} ページ完了 / キュー ${ev.queueSize}`);
    } else if (ev.type === "done") {
      setStatus(`完了: ${ev.total} ページ / ${(ev.durationMs / 1000).toFixed(2)}秒`);
      setQueueSize(0);
    } else if (ev.type === "error") {
      setErrorMessage(ev.message);
    }
  }, []);

  const handleStart = useCallback(async () => {
    if (!url.trim()) return;
    setRunning(true);
    setPages([]);
    setQueueSize(0);
    setStatus("接続中...");
    setErrorMessage("");

    const ac = new AbortController();
    abortRef.current = ac;
    try {
      const res = await fetch("/api/crawl", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ url, maxPages, maxDepth, concurrency }),
        signal: ac.signal,
      });
      if (!res.ok || !res.body) {
        const text = await res.text();
        setErrorMessage(`APIエラー: ${res.status} ${text}`);
        setRunning(false);
        return;
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const blocks = buf.split("\n\n");
        buf = blocks.pop() ?? "";
        for (const block of blocks) {
          const dataLine = block.split("\n").find((l) => l.startsWith("data: "));
          if (!dataLine) continue;
          try {
            const ev = JSON.parse(dataLine.slice(6)) as CrawlEvent;
            applyEvent(ev);
          } catch {
            // ignore malformed chunk
          }
        }
      }
    } catch (e) {
      if ((e as Error).name !== "AbortError") {
        setErrorMessage(`通信エラー: ${(e as Error).message}`);
      }
    } finally {
      setRunning(false);
      abortRef.current = null;
    }
  }, [url, maxPages, maxDepth, concurrency, applyEvent]);

  const handleStop = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  const exportCsv = useCallback(() => {
    const header = [
      "url",
      "status",
      "statusCode",
      "depth",
      "title",
      "contentType",
      "bytes",
      "durationMs",
      "outboundLinks",
      "foundFrom",
      "error",
    ];
    const escape = (v: unknown) => {
      if (v === undefined || v === null) return "";
      const s = String(v).replace(/"/g, '""');
      return `"${s}"`;
    };
    const rows = pages.map((p) =>
      [
        p.url,
        p.status,
        p.statusCode,
        p.depth,
        p.title,
        p.contentType,
        p.bytes,
        p.durationMs,
        p.outboundLinks,
        p.foundFrom,
        p.error,
      ]
        .map(escape)
        .join(","),
    );
    const csv = [header.join(","), ...rows].join("\n");
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `crawl-${new Date().toISOString().replace(/[:.]/g, "-")}.csv`;
    a.click();
    URL.revokeObjectURL(a.href);
  }, [pages]);

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    else {
      setSortKey(key);
      setSortDir("asc");
    }
  };

  return (
    <main className="flex-1 px-4 py-8 sm:px-8">
      <div className="mx-auto max-w-6xl space-y-6">
        <header className="space-y-2">
          <h1 className="text-2xl font-bold sm:text-3xl">Web Map</h1>
          <p className="text-sm text-zinc-600 dark:text-zinc-400">
            指定したサイトの下層ページを再帰的に巡回し、URL一覧・ステータス・タイトルを収集します。
          </p>
        </header>

        <section className="rounded-lg border border-zinc-200 bg-white p-4 shadow-sm dark:border-zinc-800 dark:bg-zinc-900">
          <div className="space-y-4">
            <div>
              <label htmlFor="url" className="block text-sm font-medium">
                開始URL
              </label>
              <input
                id="url"
                type="url"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
                placeholder="https://example.com"
                disabled={running}
                className="mt-1 w-full rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm shadow-sm focus:border-zinc-500 focus:outline-none dark:border-zinc-700 dark:bg-zinc-950"
              />
            </div>
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <NumberField
                label="最大ページ数 (1-1000)"
                value={maxPages}
                min={1}
                max={1000}
                onChange={setMaxPages}
                disabled={running}
              />
              <NumberField
                label="最大深さ (0-10)"
                value={maxDepth}
                min={0}
                max={10}
                onChange={setMaxDepth}
                disabled={running}
              />
              <NumberField
                label="並列数 (1-16)"
                value={concurrency}
                min={1}
                max={16}
                onChange={setConcurrency}
                disabled={running}
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={handleStart}
                disabled={running || !url.trim()}
                className="rounded-md bg-zinc-900 px-4 py-2 text-sm font-medium text-white hover:bg-zinc-700 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-white"
              >
                {running ? "クロール中…" : "クロール開始"}
              </button>
              <button
                type="button"
                onClick={handleStop}
                disabled={!running}
                className="rounded-md border border-zinc-300 px-4 py-2 text-sm font-medium hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
              >
                停止
              </button>
              <button
                type="button"
                onClick={exportCsv}
                disabled={pages.length === 0}
                className="rounded-md border border-zinc-300 px-4 py-2 text-sm font-medium hover:bg-zinc-100 disabled:opacity-50 dark:border-zinc-700 dark:hover:bg-zinc-800"
              >
                CSVエクスポート
              </button>
            </div>
          </div>
        </section>

        {(status || errorMessage) && (
          <section className="space-y-2">
            {status && (
              <div className="rounded-md bg-zinc-100 px-3 py-2 text-sm dark:bg-zinc-900">
                {status}
              </div>
            )}
            {errorMessage && (
              <div className="rounded-md bg-red-100 px-3 py-2 text-sm text-red-800 dark:bg-red-950 dark:text-red-200">
                {errorMessage}
              </div>
            )}
          </section>
        )}

        {pages.length > 0 && (
          <section className="grid grid-cols-2 gap-3 sm:grid-cols-4">
            <Stat label="検出ページ" value={stats.total.toString()} />
            <Stat label="成功" value={stats.okCount.toString()} />
            <Stat label="エラー/4xx" value={stats.errorCount.toString()} />
            <Stat label="平均応答" value={`${stats.avgMs} ms`} />
          </section>
        )}

        {pages.length > 0 && (
          <section className="space-y-3">
            <div className="flex flex-wrap items-center gap-3">
              <input
                type="search"
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
                placeholder="URL / タイトル絞り込み"
                className="min-w-50 flex-1 rounded-md border border-zinc-300 px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-950"
              />
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={onlyErrors}
                  onChange={(e) => setOnlyErrors(e.target.checked)}
                />
                エラーのみ表示
              </label>
              <span className="text-xs text-zinc-500">キュー残: {queueSize}</span>
            </div>

            <div className="overflow-x-auto rounded-lg border border-zinc-200 dark:border-zinc-800">
              <table className="min-w-full divide-y divide-zinc-200 text-sm dark:divide-zinc-800">
                <thead className="bg-zinc-50 dark:bg-zinc-900">
                  <tr>
                    <Th
                      label="#"
                      onClick={() => toggleSort("discovered")}
                      active={sortKey === "discovered"}
                      dir={sortDir}
                    />
                    <Th
                      label="ステータス"
                      onClick={() => toggleSort("status")}
                      active={sortKey === "status"}
                      dir={sortDir}
                    />
                    <Th
                      label="深さ"
                      onClick={() => toggleSort("depth")}
                      active={sortKey === "depth"}
                      dir={sortDir}
                    />
                    <Th
                      label="URL / タイトル"
                      onClick={() => toggleSort("url")}
                      active={sortKey === "url"}
                      dir={sortDir}
                    />
                    <th className="px-3 py-2 text-left font-medium">サイズ</th>
                    <th className="px-3 py-2 text-left font-medium">応答</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-100 dark:divide-zinc-900">
                  {visiblePages.map((p, idx) => (
                    <tr
                      key={`${p.url}-${idx}`}
                      className="hover:bg-zinc-50 dark:hover:bg-zinc-900/50"
                    >
                      <td className="px-3 py-2 text-zinc-500">
                        {pages.indexOf(p) + 1}
                      </td>
                      <td className="px-3 py-2">
                        <span
                          className={`inline-flex rounded px-2 py-0.5 text-xs font-medium ${statusColor(p)}`}
                        >
                          {p.status === "error"
                            ? (p.error?.slice(0, 24) ?? "ERR")
                            : (p.statusCode ?? "—")}
                        </span>
                      </td>
                      <td className="px-3 py-2 text-zinc-500">{p.depth}</td>
                      <td className="px-3 py-2">
                        <a
                          href={p.url}
                          target="_blank"
                          rel="noreferrer noopener"
                          className="block max-w-120 truncate text-blue-600 hover:underline dark:text-blue-400"
                          title={p.url}
                        >
                          {p.url}
                        </a>
                        {p.title && (
                          <div
                            className="max-w-120 truncate text-xs text-zinc-500"
                            title={p.title}
                          >
                            {p.title}
                          </div>
                        )}
                      </td>
                      <td className="px-3 py-2 text-zinc-500">{formatBytes(p.bytes)}</td>
                      <td className="px-3 py-2 text-zinc-500">
                        {p.durationMs !== undefined ? `${p.durationMs} ms` : "—"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </section>
        )}
      </div>
    </main>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-lg border border-zinc-200 bg-white px-4 py-3 dark:border-zinc-800 dark:bg-zinc-900">
      <div className="text-xs text-zinc-500">{label}</div>
      <div className="text-lg font-semibold">{value}</div>
    </div>
  );
}

function NumberField({
  label,
  value,
  min,
  max,
  onChange,
  disabled,
}: {
  label: string;
  value: number;
  min: number;
  max: number;
  onChange: (v: number) => void;
  disabled?: boolean;
}) {
  return (
    <div>
      <label className="block text-sm font-medium">{label}</label>
      <input
        type="number"
        value={value}
        min={min}
        max={max}
        onChange={(e) => onChange(Number(e.target.value))}
        disabled={disabled}
        className="mt-1 w-full rounded-md border border-zinc-300 bg-white px-3 py-2 text-sm dark:border-zinc-700 dark:bg-zinc-950"
      />
    </div>
  );
}

function Th({
  label,
  onClick,
  active,
  dir,
}: {
  label: string;
  onClick: () => void;
  active: boolean;
  dir: "asc" | "desc";
}) {
  return (
    <th className="px-3 py-2 text-left font-medium">
      <button type="button" onClick={onClick} className="inline-flex items-center gap-1">
        <span>{label}</span>
        {active && <span className="text-xs">{dir === "asc" ? "▲" : "▼"}</span>}
      </button>
    </th>
  );
}
