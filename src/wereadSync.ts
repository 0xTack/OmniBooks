import { App, normalizePath, requestUrl } from "obsidian";
import { mergeBookNote } from "./noteMerge";
import { chooseBookNotePath } from "./bookPaths";
import { fetchAllMineReviewPages, type ReviewPage } from "./wereadReviews";
import { callWereadV1, type WereadCookie } from "./wereadV1";
import {
  bookMatchesFilters,
  renderWereadTemplate,
  resolveWereadFileName,
  resolveWereadSubfolder,
  type WereadRenderItem,
  type WereadTemplateContext,
} from "./wereadTemplate";

export const WEREAD_GATEWAY = "https://i.weread.qq.com/api/agent/gateway";
export const WEREAD_SKILL_VERSION = "1.0.7";
const SKILL_VERSION = WEREAD_SKILL_VERSION;
const REQUEST_TIMEOUT = 12_000;
/** getprogress 确认「暂无阅读时长」后，多久内不再重复请求 */
const READING_TIME_EMPTY_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface WereadSyncReport {
  books: number;
  written: number;
  unchanged: number;
  failed: Array<{ title: string; error: string }>;
  outputDir: string;
  /** 接口整体不可用，本次用本地快照兜底 */
  offline?: boolean;
  /** 从本地快照补回的文件数 */
  restored?: number;
  /** 重试次数 */
  retries?: number;
  /** 本次备份的文件数 */
  backedUp?: number;
  /** 备份根目录（有备份时才有） */
  backupDir?: string;
  /** 保留了本地修改（合并写入）的笔记数 */
  merged?: number;
  /** 与本地修改冲突、两边都保留的段落数 */
  conflicts?: number;
  /** 保留未删的旧 Weread 插件模板笔记数量 */
  keptLegacy?: number;
  /** 走了 V1 Cookie 兜底的接口调用次数 */
  v1Fallbacks?: number;
  /** 被黑/白名单过滤掉的书数 */
  skippedByFilter?: number;
  /** 没有同步基准、只能保守合并的笔记数 */
  fallbackMerged?: number;
  /** 想法条数没拉全（接口返回总数多于实际拿到）的书数 */
  truncatedReviews?: number;
  /** 本次新增或改动的笔记（用于每日笔记） */
  updated?: Array<{ title: string; file: string; highlights: number }>;
}

export type WereadBackupMode = "off" | "sync" | "daily" | "changed";

export interface WereadSyncOptions {
  /** 自定义接口地址；留空用默认。接口失效时可填镜像或代理。 */
  gateway?: string;
  /** 本地快照路径（库内相对路径） */
  cachePath?: string;
  /** 备份方式：关闭 / 每次同步前 / 每天首次 / 只备份被改写的旧版本 */
  backupMode?: WereadBackupMode;
  /** 备份根目录（库内相对路径） */
  backupDir?: string;
  /** 保留最近多少份备份 */
  backupKeep?: number;
  onProgress?: (message: string) => void;
  /** 已处理（写入 / 未变 / 缓存恢复）的书籍累计数量 */
  onBook?: (total: number) => void;
  onLog?: (line: string) => void;
  /** API Key 失效时尝试重新获取（例如用 Weread 插件的 Cookie 换新 Key） */
  refreshKey?: () => Promise<string | null>;
  /** 拿到新 Key 后回调（用于保存设置） */
  onKeyRefreshed?: (key: string) => void | Promise<void>;
  /** V2 失败时用微信读书网页 Cookie 走 V1 接口兜底 */
  getCookies?: () => Promise<WereadCookie[]> | WereadCookie[];
  /** 同步热门划线（最多 20 条） */
  popularHighlights?: boolean;
  /** 自定义 Markdown 模板；留空用内置排版 */
  template?: string;
  /** 主题：default 原样｜quote 划线正文用引用块 */
  theme?: "default" | "quote";
  /** 文件名格式，默认 {shortTitle} */
  fileNameFormat?: string;
  /** 子目录分组：none | author | category */
  subfolderMode?: "none" | "author" | "category";
  /** 书名/作者/ID 黑名单关键词（换行或逗号分隔） */
  blacklist?: string;
  /** 白名单关键词（非空时只同步匹配的书） */
  whitelist?: string;
  /** 账号名，写入 frontmatter wereadAccount */
  accountName?: string;
  /** V1 兜底返回登录失效时，尝试刷新 Cookie 后重试一次 */
  refreshCookies?: () => Promise<boolean>;
}

interface WereadCacheInfo {
  publisher?: string;
  isbn?: string;
  publishDate?: string;
  rating?: number;
  ratingCount?: number;
  link?: string;
  readingDays?: number;
  startedRead?: string;
  finishedRead?: string;
  /** 最近一次补全元数据的时间戳 */
  metaAt?: number;
}

interface WereadCacheEntry {
  bookId: string;
  file: string;
  markdown: string;
  /** getprogress 确认暂无阅读时长的时间戳，用于避免每次同步重复请求 */
  readingTimeEmptyAt?: number;
  /** 通过 /book/info 与 /book/readinfo 补全的额外信息 */
  info?: WereadCacheInfo;
}

interface WereadCache {
  savedAt: number;
  entries: WereadCacheEntry[];
}

class FatalGatewayError extends Error {}
/** 鉴权失败（API Key 无效 / 过期），可尝试自动换新 Key 后重试 */
class AuthGatewayError extends FatalGatewayError {}
/** 接口繁忙 / 限流，可退避后重试 */
class BusyGatewayError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}


interface WereadBookEntry {
  bookId: string;
  bookType?: number;
  noteCount?: number;
  reviewCount?: number;
  markedStatus?: number;
  readingProgress?: number;
  sort?: number;
  book?: {
    title?: string;
    author?: string;
    translator?: string;
    cover?: string;
    categories?: Array<{ title?: string }>;
    publisher?: string;
    isbn?: string;
    publishTime?: string | number;
    newRating?: number;
    newRatingCount?: number;
    readerLink?: string;
    deepLink?: string;
    type?: number;
  };
}

interface WereadBookmark {
  chapterUid?: number;
  chapterIdx?: number;
  range?: string;
  markText?: string;
  createTime?: number;
  bookmarkId?: string;
}

interface WereadChapter {
  title?: string;
  chapterUid?: number;
  chapterIdx?: number;
}

interface WereadReview {
  reviewId?: string;
  review?: {
    reviewId?: string;
    abstract?: string;
    content?: string;
    chapterUid?: number;
    chapterIdx?: number;
    chapterName?: string;
    chapterTitle?: string;
    range?: string;
    createTime?: number;
  };
}

interface RenderedItem {
  chapterUid: number;
  chapterIdx: number;
  rangeStart: number;
  time: number;
  text: string;
  note: string;
  range: string;
  chapterName?: string;
}

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function withTimeout<T>(promise: Promise<T>, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = window.setTimeout(
      () => reject(new Error(`请求超时：${label}`)),
      REQUEST_TIMEOUT
    );
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        window.clearTimeout(timer);
        reject(error);
      }
    );
  });
}

function gatewayCandidates(gateway?: string): string[] {
  const custom = (gateway ?? "").trim();
  return custom && custom !== WEREAD_GATEWAY ? [custom, WEREAD_GATEWAY] : [WEREAD_GATEWAY];
}

async function callGateway(
  apiKey: string,
  apiName: string,
  params: Record<string, unknown>,
  options: { gateway?: string; onRetry?: (attempt: number, reason: string) => void }
): Promise<Record<string, unknown>> {
  let lastError: Error | null = null;
  let attemptNo = 0;

  for (const gateway of gatewayCandidates(options.gateway)) {
    let attempt = 0;
    let maxAttempts = 2;
    while (attempt < maxAttempts) {
      attempt += 1;
      attemptNo += 1;
      try {
        const response = await withTimeout(
          requestUrl({
            url: gateway,
            method: "POST",
            headers: {
              Authorization: `Bearer ${apiKey}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify({
              api_name: apiName,
              skill_version: SKILL_VERSION,
              ...params,
            }),
            throw: false,
          }),
          apiName
        );

        const status = Number((response as { status?: number }).status ?? 200);
        if (status === 401 || status === 403) {
          throw new AuthGatewayError("API Key 无效或已过期，请重新扫码或从 Weread 导入");
        }
        if (status === 429 || status === 499 || status >= 500) {
          throw new BusyGatewayError(`接口繁忙（HTTP ${status}）`, status);
        }
        if (status >= 400) {
          throw new FatalGatewayError(`接口拒绝请求（HTTP ${status}）`);
        }

        const json = response.json as Record<string, unknown> | undefined;
        if (!json) throw new Error(`微信读书接口无返回：${apiName}`);
        const errcode = json.errcode as number | undefined;
        if (errcode === -2013) {
          throw new AuthGatewayError("API Key 无效或已过期，请重新扫码或从 Weread 导入");
        }
        if (errcode && errcode !== 0) {
          throw new FatalGatewayError(
            `微信读书接口错误：${(json.errmsg as string) ?? errcode}`
          );
        }
        return json;
      } catch (error) {
        const failure =
          error instanceof Error ? error : new Error(String(error));
        lastError = failure;
        if (failure instanceof FatalGatewayError) break;
        if (failure instanceof BusyGatewayError && failure.status === 499) {
          maxAttempts = 3; // 限流多给一次退避重试
        }
        if (attempt >= maxAttempts) break;
        options.onRetry?.(attemptNo, failure.message);
        const delay =
          failure instanceof BusyGatewayError && failure.status === 499
            ? 1500 * 2 ** (attempt - 1)
            : 700 * attempt;
        await wait(delay);
      }
    }
  }

  throw lastError ?? new Error("微信读书接口不可用");
}

function parseRange(range: string | undefined): { start: number; end: number } {
  const match = /^(\d+)-(\d+)$/.exec(range ?? "");
  if (!match) return { start: 0, end: 0 };
  return { start: Number(match[1]), end: Number(match[2]) };
}

function pad2(value: number): string {
  return value.toString().padStart(2, "0");
}

function formatMinuteTime(seconds: number): string {
  if (!seconds) return "";
  const date = new Date(seconds * 1000);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function formatTime(seconds: number): string {
  if (!seconds) return "";
  const date = new Date(seconds * 1000);
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(
    date.getHours()
  )}:${pad2(date.getMinutes())}`;
}

function shortTitle(title: string): string {
  const withoutParens = title
    .replace(/[（(][^）)]*[）)]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return withoutParens || title;
}

function sanitizeFileName(title: string): string {
  return title
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

function yaml(value: string): string {
  return JSON.stringify(value);
}

function decodeEntities(value: string): string {
  return value
    .replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ");
}

function deepLink(bookId: string, chapterUid: number, range: string): string {
  const { start, end } = parseRange(range);
  return `weread://bestbookmark?bookId=${encodeURIComponent(
    bookId
  )}&chapterUid=${chapterUid}&rangeStart=${start}&rangeEnd=${end}`;
}

function formatReadingTime(seconds: number): string {
  if (!seconds || seconds <= 0) return "";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.round((seconds % 3600) / 60);
  if (hours > 0) return `${hours}小时${minutes}分钟`;
  return `${minutes}分钟`;
}

interface RenderBookMeta {
  publisher?: string;
  isbn?: string;
  publishDate?: string;
  rating?: number;
  ratingCount?: number;
  link?: string;
  readingDays?: number;
  startedRead?: string;
  finishedRead?: string;
}

interface RenderBookOptions {
  accountName?: string;
  theme?: "default" | "quote";
  popular?: Array<{ text: string; count?: number }>;
  template?: string;
  meta?: RenderBookMeta;
}

function renderBook(
  bookId: string,
  entry: WereadBookEntry,
  chapters: WereadChapter[],
  items: RenderedItem[],
  readingTime: string,
  options: RenderBookOptions = {}
): string {
  const title = decodeEntities(entry.book?.title?.trim() || bookId);
  const author = decodeEntities(entry.book?.author?.trim() || "");
  const cover = entry.book?.cover || "";
  const progress = Number(entry.readingProgress ?? 0);
  const status = entry.markedStatus ?? (progress >= 100 ? 3 : progress > 0 ? 2 : 1);

  const chapterTitle = new Map<number, string>();
  for (const chapter of chapters) {
    if (chapter.chapterUid === undefined) continue;
    chapterTitle.set(chapter.chapterUid, chapter.title ?? "");
  }

  const grouped = new Map<number, RenderedItem[]>();
  for (const item of items) {
    const list = grouped.get(item.chapterUid) ?? [];
    list.push(item);
    grouped.set(item.chapterUid, list);
  }

  const ordered = [...grouped.entries()].sort((a, b) => {
    const left = a[1][0]?.chapterIdx ?? 0;
    const right = b[1][0]?.chapterIdx ?? 0;
    return left - right;
  });

  const tags = new Set<string>();
  if (author) tags.add(author);
  for (const category of entry.book?.categories ?? []) {
    if (category.title) tags.add(category.title);
  }
  tags.add(title);

  const lastRead = Number(entry.sort ?? 0);
  const lines: string[] = [];
  lines.push("---");
  lines.push(`title: ${yaml(title)}`);
  if (author) lines.push(`author: ${yaml(author)}`);
  const translator = entry.book?.translator?.trim() || "";
  if (translator) lines.push(`translator: ${yaml(translator)}`);
  const meta = options.meta ?? {};
  if (meta.publisher) lines.push(`publisher: ${yaml(meta.publisher)}`);
  if (meta.isbn) lines.push(`isbn: ${yaml(meta.isbn)}`);
  if (meta.publishDate) lines.push(`publishDate: ${yaml(meta.publishDate)}`);
  if (meta.rating && meta.rating > 0) {
    lines.push(`wereadRating: ${meta.rating}`);
  }
  if (meta.ratingCount && meta.ratingCount > 0) {
    lines.push(`wereadRatingCount: ${meta.ratingCount}`);
  }
  if (meta.link) lines.push(`wereadLink: ${yaml(meta.link)}`);
  if (meta.readingDays && meta.readingDays > 0) {
    lines.push(`readingDays: ${meta.readingDays}`);
  }
  if (meta.startedRead) lines.push(`startedRead: ${yaml(meta.startedRead)}`);
  if (meta.finishedRead) lines.push(`finishedRead: ${yaml(meta.finishedRead)}`);
  lines.push(`bookId: ${yaml(bookId)}`);
  lines.push(`source: "weread"`);
  if (options.accountName) lines.push(`wereadAccount: ${yaml(options.accountName)}`);
  lines.push(`status: ${status}`);
  lines.push(`progress: ${Math.max(0, Math.min(100, Math.round(progress)))}`);
  lines.push(`highlights: ${items.length}`);
  if (lastRead) lines.push(`lastRead: ${yaml(formatMinuteTime(lastRead))}`);
  if (readingTime) lines.push(`readingTime: ${yaml(readingTime)}`);
  if (cover) lines.push(`cover: ${yaml(cover)}`);
  lines.push("cssclasses:");
  lines.push("  - omnibooks");
  lines.push("tags:");
  for (const tag of tags) lines.push(`  - ${yaml(tag)}`);
  lines.push("---");
  lines.push("");

  const templateItems: WereadRenderItem[] = [];
  const quoteTheme = options.theme === "quote";

  for (const [chapterUid, chapterItems] of ordered) {
    chapterItems.sort((a, b) => a.rangeStart - b.rangeStart);
    const heading =
      chapterTitle.get(chapterUid) ||
      chapterItems[0]?.chapterName ||
      (chapterUid === 0 ? "整本书评" : chapterItems[0]?.range || "未分章");
    lines.push(`## ${heading}`);
    lines.push("");

    for (const item of chapterItems) {
      const time = formatTime(item.time);
      const linkUrl = item.range ? deepLink(bookId, chapterUid, item.range) : "";
      const link = time && linkUrl
        ? `[${time}](<${linkUrl}>)`
        : "";
      if (link) lines.push(link);
      if (item.text) {
        if (quoteTheme) {
          for (const line of item.text.split("\n")) {
            lines.push(line.trim() ? `> ${line}` : ">");
          }
        } else {
          lines.push(...item.text.split("\n"));
        }
      }
      if (link || item.text) lines.push("");
      if (item.note) {
        lines.push("> [!absnote]");
        for (const line of item.note.split("\n")) lines.push(`> ${line}`);
        lines.push("");
      }
      templateItems.push({
        chapter: heading,
        text: item.text,
        note: item.note,
        time,
        link: linkUrl,
      });
    }
  }

  const popular = (options.popular ?? []).filter((item) => item.text.trim());
  if (popular.length > 0) {
    lines.push("## 热门划线");
    lines.push("");
    for (const item of popular) {
      const count =
        item.count && item.count > 0 ? `（${item.count} 人划线）` : "";
      lines.push(`- ${item.text.replace(/\n+/g, " ").trim()}${count}`);
    }
    lines.push("");
  }

  const body = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim() + "\n";

  if (options.template && options.template.trim()) {
    const ctx: WereadTemplateContext = {
      bookId,
      title,
      author,
      cover,
      status,
      progress: Math.max(0, Math.min(100, Math.round(progress))),
      readingTime,
      lastRead: lastRead ? formatMinuteTime(lastRead) : "",
      tags: [...tags],
      highlights: items.length,
      items: templateItems,
      popular: popular.map((item) => ({
        chapter: "",
        text: item.text,
        note: item.count ? `${item.count} 人划线` : "",
        time: "",
        link: "",
      })),
    };
    const rendered = renderWereadTemplate(options.template, ctx).replace(/\n+$/, "");
    return rendered ? `${rendered}\n` : "";
  }

  return body;
}

async function ensureFolder(app: App, folder: string): Promise<void> {
  const normalized = normalizePath(folder);
  if (!normalized) return;
  let current = "";
  for (const part of normalized.split("/")) {
    current = current ? `${current}/${part}` : part;
    if (!app.vault.getAbstractFileByPath(current)) {
      try {
        await app.vault.createFolder(current);
      } catch {
        /* 已存在 */
      }
    }
  }
}

async function ensureAdapterFolder(app: App, filePath: string): Promise<void> {
  const normalized = normalizePath(filePath);
  const folder = normalized.split("/").slice(0, -1).join("/");
  if (!folder) return;
  await ensureAdapterPath(app, folder);
}

async function ensureAdapterPath(app: App, folder: string): Promise<void> {
  const normalized = normalizePath(folder);
  if (!normalized) return;
  let current = "";
  for (const part of normalized.split("/")) {
    current = current ? `${current}/${part}` : part;
    try {
      if (!(await app.vault.adapter.exists(current))) {
        await app.vault.adapter.mkdir(current);
      }
    } catch {
      /* 目录已存在或不可创建 */
    }
  }
}

function backupStamp(): string {
  const date = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(
    date.getDate()
  )}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

async function pruneBackups(
  app: App,
  root: string,
  keep: number,
  log: (line: string) => void
): Promise<void> {
  try {
    const listing = await app.vault.adapter.list(root);
    const folders = [...listing.folders].sort();
    const remove = Math.max(0, folders.length - keep);
    for (const folder of folders.slice(0, remove)) {
      try {
        await app.vault.adapter.rmdir(folder, true);
        log(`backup pruned: ${folder}`);
      } catch {
        /* 忽略单个失败 */
      }
    }
  } catch {
    /* 没有旧备份 */
  }
}

async function readCache(app: App, cachePath: string): Promise<WereadCache | null> {
  if (!cachePath) return null;
  try {
    const raw = await app.vault.adapter.read(normalizePath(cachePath));
    const parsed = JSON.parse(raw) as WereadCache;
    if (!Array.isArray(parsed.entries)) return null;
    return parsed;
  } catch {
    return null;
  }
}

async function writeCache(
  app: App,
  cachePath: string,
  entries: WereadCacheEntry[]
): Promise<void> {
  if (!cachePath) return;
  try {
    await ensureAdapterFolder(app, cachePath);
    const cache: WereadCache = { savedAt: Date.now(), entries };
    await app.vault.adapter.write(normalizePath(cachePath), JSON.stringify(cache));
  } catch {
    /* 快照失败不影响同步结果 */
  }
}

/** 接口不可用时，用快照把缺失的笔记补回来；已有文件不动 */
async function restoreCache(
  app: App,
  folder: string,
  cache: WereadCache,
  log: (line: string) => void
): Promise<number> {
  let restored = 0;
  for (const entry of cache.entries) {
    const filePath = `${folder}/${entry.file}`;
    if (app.vault.getAbstractFileByPath(filePath)) continue;
    try {
      await app.vault.create(filePath, entry.markdown);
      restored += 1;
    } catch (error) {
      log(
        `cache restore failed: ${entry.file} ${
          error instanceof Error ? error.message : String(error)
        }`
      );
    }
  }
  return restored;
}

export async function syncWeread(
  app: App,
  apiKey: string,
  outputDir: string,
  options: WereadSyncOptions = {}
): Promise<WereadSyncReport> {
  const log = (line: string) => options.onLog?.(line);
  log("sync begin");
  const report: WereadSyncReport = {
    books: 0,
    written: 0,
    unchanged: 0,
    failed: [],
    outputDir,
    retries: 0,
  };

  if (!apiKey) throw new Error("未配置微信读书 API Key");

  const gatewayOptions = {
    gateway: options.gateway,
    onRetry: (attempt: number, reason: string) => {
      report.retries = (report.retries ?? 0) + 1;
      log(`retry ${attempt}: ${reason}`);
    },
  };

  // API Key 失效时自动换新 Key 并重试；最多换 2 次，避免死循环。
  // V2 失败时若本机有微信读书网页 Cookie，则走 V1 接口兜底。
  let activeKey = apiKey;
  let refreshAttempts = 0;
  const loadV1Cookies = async (): Promise<WereadCookie[]> => {
    if (!options.getCookies) return [];
    try {
      const list = await options.getCookies();
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  };
  const callV1 = async (
    apiName: string,
    params: Record<string, unknown>
  ): Promise<Record<string, unknown> | null> => {
    let cookies = await loadV1Cookies();
    if (cookies.length === 0) return null;
    const attempt = async (): Promise<Record<string, unknown> | null> => {
      try {
        return await callWereadV1(cookies, apiName, params, async (req) => {
          const response = await requestUrl({
            url: req.url,
            method: req.method,
            headers: req.headers,
            body: req.body,
            throw: req.throw ?? false,
          });
          return { status: response.status, json: response.json as unknown };
        });
      } catch {
        return null;
      }
    };
    let v1 = await attempt();
    if (!v1 && options.refreshCookies) {
      try {
        if (await options.refreshCookies()) {
          cookies = await loadV1Cookies();
          if (cookies.length > 0) v1 = await attempt();
        }
      } catch {
        /* 刷新失败则返回 null */
      }
    }
    if (v1) {
      report.v1Fallbacks = (report.v1Fallbacks ?? 0) + 1;
      log(`v1 fallback: ${apiName}`);
    }
    return v1;
  };

  const callApi = async (
    apiName: string,
    params: Record<string, unknown>,
    forceV1 = false
  ): Promise<Record<string, unknown>> => {
    if (forceV1) {
      const forced = await callV1(apiName, params);
      if (forced) return forced;
    }
    try {
      return await callGateway(activeKey, apiName, params, gatewayOptions);
    } catch (error) {
      let finalError = error;
      if (
        error instanceof AuthGatewayError &&
        options.refreshKey &&
        refreshAttempts < 2
      ) {
        refreshAttempts += 1;
        let fresh: string | null = null;
        try {
          fresh = await options.refreshKey();
        } catch {
          fresh = null;
        }
        if (fresh && fresh !== activeKey) {
          activeKey = fresh;
          await options.onKeyRefreshed?.(fresh);
          log(`api key refreshed (attempt ${refreshAttempts})`);
          try {
            return await callGateway(activeKey, apiName, params, gatewayOptions);
          } catch (retryError) {
            finalError = retryError;
          }
        }
      }

      const v1 = await callV1(apiName, params);
      if (v1) return v1;
      throw finalError;
    }
  };

  const cachePath = options.cachePath ?? "";
  const cache = await readCache(app, cachePath);
  const cacheById = new Map(
    (cache?.entries ?? []).map((entry) => [entry.bookId, entry])
  );
  const folder = normalizePath(outputDir || "微信读书");

  const backupMode = options.backupMode ?? "off";
  const backupRoot = normalizePath(
    options.backupDir || ".omnibooks-backup/weread"
  );
  const backupKeep = Math.max(
    1,
    Math.min(20, Math.round(options.backupKeep ?? 5))
  );
  let backupSession = "";
  let backedUp = 0;

  const startBackup = async (): Promise<void> => {
    if (backupSession) return;
    backupSession = `${backupRoot}/${backupStamp()}`;
    await ensureAdapterPath(app, backupSession);
    report.backupDir = backupRoot;
  };

  const backupFile = async (
    relative: string,
    content: string
  ): Promise<void> => {
    await startBackup();
    const target = `${backupSession}/${relative}`;
    await ensureAdapterPath(app, target.split("/").slice(0, -1).join("/"));
    await app.vault.adapter.write(target, content);
    backedUp += 1;
  };

  const snapshot = async (): Promise<void> => {
    const files = app.vault
      .getMarkdownFiles()
      .filter((file) => file.path.startsWith(`${folder}/`));
    for (const file of files) {
      try {
        await backupFile(
          file.path.slice(folder.length + 1),
          await app.vault.read(file)
        );
      } catch {
        /* 忽略单个失败 */
      }
    }
    log(`backup snapshot: ${files.length} files`);
  };

  if (backupMode === "sync") {
    await snapshot();
  } else if (backupMode === "daily") {
    const today = backupStamp().slice(0, 10);
    let hasToday = false;
    try {
      const listing = await app.vault.adapter.list(backupRoot);
      hasToday = listing.folders.some((path) =>
        (path.split("/").pop() ?? "").startsWith(today)
      );
    } catch {
      hasToday = false;
    }
    if (!hasToday) await snapshot();
  }

  log("fetching notebooks");
  const entries: WereadBookEntry[] = [];
  try {
    let lastSort: number | undefined;
    for (let page = 0; page < 20; page++) {
      const params: Record<string, unknown> = { count: 200 };
      if (lastSort !== undefined) params.lastSort = lastSort;
      const result = (await callApi("/user/notebooks", params)) as {
        books?: WereadBookEntry[];
        hasMore?: number;
      };
      const pageBooks = result.books ?? [];
      entries.push(...pageBooks);
      if (result.hasMore !== 1 || pageBooks.length === 0) break;
      lastSort = Number(pageBooks[pageBooks.length - 1]?.sort ?? 0) || undefined;
      if (!lastSort) break;
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`notebooks failed: ${message}`);
    // Key 失效且自动换 Key 失败：直接报鉴权错误，不要假装离线成功
    if (error instanceof AuthGatewayError) throw error;
    // 兜底：接口不可用时用上次快照，至少保证书架不空、笔记不丢
    if (cache && cache.entries.length > 0) {
      await ensureFolder(app, folder);
      const restored = await restoreCache(app, folder, cache, log);
      report.books = cache.entries.length;
      report.written = restored;
      report.unchanged = cache.entries.length - restored;
      report.restored = restored;
      report.offline = true;
      log(
        `offline fallback: ${cache.entries.length} books, restored ${restored}`
      );
      return report;
    }
    throw error;
  }

  log(`notebooks done: ${entries.length}`);
  // 拉完整书架（不只是有笔记的书）
  let shelfBooks: Array<{
    bookId: string;
    title?: string;
    author?: string;
    cover?: string;
    deepLink?: string;
    readerLink?: string;
    finishReading?: number;
    readUpdateTime?: number;
    updateTime?: number;
  }> = [];
  let shelfOk = true;
  try {
    const shelf = (await callApi("/shelf/sync", { synckey: 0 })) as {
      books?: Array<{
        bookId: string;
        title?: string;
        author?: string;
        cover?: string;
        deepLink?: string;
        readerLink?: string;
        finishReading?: number;
        readUpdateTime?: number;
        updateTime?: number;
      }>;
      archive?: Array<{
        bookId: string;
        title?: string;
        author?: string;
        cover?: string;
        deepLink?: string;
        readerLink?: string;
        finishReading?: number;
        readUpdateTime?: number;
        updateTime?: number;
      }>;
    };
    shelfBooks = [...(shelf.books ?? []), ...(shelf.archive ?? [])];
    log(`shelf done: books=${(shelf.books ?? []).length}, archive=${(shelf.archive ?? []).length}`);
  } catch (error) {
    shelfBooks = [];
    shelfOk = false;
    log(
      `shelf failed: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  const notebookById = new Map(entries.map((entry) => [entry.bookId, entry]));

  log(`shelf books: ${shelfBooks.length}, notebooks: ${entries.length}`);

  let books: WereadBookEntry[] =
    shelfBooks.length > 0
      ? shelfBooks.map((shelfBook) => {
          const notebook = notebookById.get(shelfBook.bookId);
          if (notebook) return notebook;
          return {
            bookId: shelfBook.bookId,
            noteCount: 0,
            reviewCount: 0,
            markedStatus: shelfBook.finishReading
              ? 3
              : shelfBook.readUpdateTime
                ? 2
                : 1,
            readingProgress: 0,
            sort: shelfBook.readUpdateTime ?? shelfBook.updateTime ?? 0,
            book: {
              title: shelfBook.title,
              author: shelfBook.author,
              cover: shelfBook.cover,
              deepLink: shelfBook.deepLink,
              readerLink: shelfBook.readerLink,
            },
          } satisfies WereadBookEntry;
        })
      : entries.filter(
          (entry) => (entry.noteCount ?? 0) > 0 || (entry.reviewCount ?? 0) > 0
        );

  if (options.blacklist || options.whitelist) {
    const before = books.length;
    books = books.filter((entry) =>
      bookMatchesFilters(
        entry.book?.title?.trim() || entry.bookId,
        entry.book?.author?.trim() || "",
        entry.bookId,
        options.blacklist,
        options.whitelist
      )
    );
    report.skippedByFilter = before - books.length;
    if (report.skippedByFilter > 0) {
      log(`filtered by blacklist/whitelist: ${report.skippedByFilter}`);
    }
  }

  report.books = books.length;
  log(`books to sync: ${books.length}`);

  await ensureFolder(app, folder);


  // 用 bookId 匹配已有笔记，避免因为书名变化产生重复文件
  const existingByBookId = new Map<
    string,
    Array<{ path: string; generated: boolean; readingTime: string; lastRead: string; highlights: number }>
  >();
  for (const file of app.vault.getMarkdownFiles()) {
    if (!file.path.startsWith(`${folder}/`)) continue;
    const text = await app.vault.read(file);
    const frontmatter = /^---\n([\s\S]*?)\n---/.exec(text)?.[1] ?? "";
    const bookId = /^bookId:\s*"?([^"\n]+)"?/m.exec(frontmatter)?.[1]?.trim();
    if (!bookId) continue;
    const generated =
      /^source:\s*"?weread"?/m.test(frontmatter) ||
      /^doc_type:\s*"?weread-/m.test(frontmatter);
    const readingTime = /^readingTime:\s*"?([^"\n]+)"?/m.exec(frontmatter)?.[1]?.trim() ?? "";
    const lastRead = /^lastRead:\s*"?([^"\n]+)"?/m.exec(frontmatter)?.[1]?.trim() ?? "";
    const highlights = Number(/^highlights:\s*(\d+)/m.exec(frontmatter)?.[1] ?? 0);
    const list = existingByBookId.get(bookId) ?? [];
    list.push({ path: file.path, generated, readingTime, lastRead, highlights });
    existingByBookId.set(bookId, list);
  }
  // 已有路径归属：同名书不能写到别人的文件里
  const generatedPathByBookId = new Map<string, string>();
  const ownerByPath = new Map<string, string>();
  for (const [bookId, list] of existingByBookId) {
    const generated = list.find((item) => item.generated);
    if (generated) generatedPathByBookId.set(bookId, generated.path);
    for (const item of list) ownerByPath.set(item.path, bookId);
  }

  /** 关键子目录只需确保存在一次 */
  const ensuredFolders = new Set<string>();
  /** 本次成功处理的 bookId → 文件路径 */
  const syncedPathByBookId = new Map<string, string>();
  const nextCacheEntries: WereadCacheEntry[] = [];
  let index = 0;
  let progressFetches = 0;
  let progressSkipped = 0;
  for (const entry of books) {
    index += 1;
    const title = entry.book?.title?.trim() || entry.bookId;
    const fullTitle = decodeEntities(title);
    const author = decodeEntities(entry.book?.author?.trim() || "");
    const category = (entry.book?.categories ?? [])
      .map((item) => (item.title ?? "").trim())
      .filter(Boolean)
      .join("/");
    const nameTokens = {
      title: fullTitle,
      shortTitle: shortTitle(fullTitle),
      author,
      bookId: entry.bookId,
      category,
    };
    const subfolder = resolveWereadSubfolder(options.subfolderMode, nameTokens);
    const noteFolder = subfolder ? normalizePath(`${folder}/${subfolder}`) : folder;
    if (subfolder && !ensuredFolders.has(noteFolder)) {
      await ensureFolder(app, noteFolder);
      ensuredFolders.add(noteFolder);
    }
    options.onProgress?.(`${index}/${books.length} ${title}`);
    if (index % 10 === 0 || index === books.length) {
      log(`progress ${index}/${books.length}: ${title}`);
    }

    try {
      const hasNotes = (entry.noteCount ?? 0) > 0 || (entry.reviewCount ?? 0) > 0;
      // 公众号文章（book.type === 3）接口与普通书不同，优先走 V1 Cookie 接口
      const isArticle = (entry.bookType ?? entry.book?.type ?? 0) === 3;

      let chapters: WereadChapter[] = [];
      let bookmarks: WereadBookmark[] = [];
      let reviews: WereadReview[] = [];

      if (hasNotes) {
        const marksResult = (await callApi(
          "/book/bookmarklist",
          {
            bookId: entry.bookId,
            synckey: 0,
          },
          isArticle
        )) as {
          updated?: WereadBookmark[];
          chapters?: WereadChapter[];
        };

        const reviewsResult = await fetchAllMineReviewPages<WereadReview>(
          async (synckey, count) =>
            (await callApi(
              "/review/list/mine",
              {
                bookid: entry.bookId,
                synckey,
                count,
              },
              isArticle
            )) as ReviewPage<WereadReview>
        );

        chapters = marksResult.chapters ?? [];
        bookmarks = marksResult.updated ?? [];
        reviews = reviewsResult.reviews;
        if (reviewsResult.truncated) {
          report.truncatedReviews = (report.truncatedReviews ?? 0) + 1;
          log(
            `reviews truncated: ${title} got ${reviewsResult.reviews.length} of total`
          );
        }
      }

      const reviewItems = reviews
        .map((item) => item.review)
        .filter((review): review is NonNullable<typeof review> => Boolean(review));

      const chapterIdxByUid = new Map<number, number>();
      for (const chapter of chapters) {
        if (chapter.chapterUid !== undefined && chapter.chapterIdx !== undefined) {
          chapterIdxByUid.set(chapter.chapterUid, chapter.chapterIdx);
        }
      }

      const items: RenderedItem[] = [];
      const seen = new Set<string>();

      for (const review of reviewItems) {
        const abstract = (review.abstract ?? "").trim();
        const content = (review.content ?? "").trim();
        if (!abstract && !content) continue;
        const chapterUid = Number(review.chapterUid ?? 0);
        const range = review.range ?? "";
        const key = abstract
          ? `${chapterUid}:${range}`
          : `${chapterUid}:${range}:${review.createTime ?? ""}:${content.slice(0, 24)}`;
        if (seen.has(key)) continue;
        seen.add(key);
        items.push({
          chapterUid,
          chapterIdx: Number(
            review.chapterIdx ??
              chapterIdxByUid.get(chapterUid) ??
              (chapterUid ? 0 : 999)
          ),
          rangeStart: parseRange(range).start,
          time: Number(review.createTime ?? 0),
          text: abstract,
          note: content,
          range,
          chapterName:
            (review.chapterName ?? review.chapterTitle ?? "").trim() || undefined,
        });
      }

      for (const bookmark of bookmarks) {
        const text = (bookmark.markText ?? "").trim();
        if (!text) continue;
        const chapterUid = Number(bookmark.chapterUid ?? 0);
        const range = bookmark.range ?? "";
        const key = `${chapterUid}:${range}`;
        if (seen.has(key)) continue;
        seen.add(key);
        items.push({
          chapterUid,
          chapterIdx: Number(
            bookmark.chapterIdx ?? chapterIdxByUid.get(chapterUid) ?? 0
          ),
          rangeStart: parseRange(range).start,
          time: Number(bookmark.createTime ?? 0),
          text,
          note: "",
          range,
        });
      }

      // 阅读时长 / 额外信息：有笔记的书补全 /book/info 与 /book/readinfo，
      // 结果写入缓存，之后只有最近阅读变化时才重新拉取，避免频繁打接口。
      const cachedEntry = cacheById.get(entry.bookId);
      const existingMetaList = existingByBookId.get(entry.bookId) ?? [];
      const existingMeta =
        existingMetaList.find(
          (item) => item.path === generatedPathByBookId.get(entry.bookId)
        ) ?? existingMetaList[0];
      const previousReadingTime =
        existingMetaList.find((item) => item.readingTime)?.readingTime ?? "";
      const lastReadValue = Number(entry.sort ?? 0)
        ? formatMinuteTime(Number(entry.sort ?? 0))
        : "";
      const hasReadingSignal =
        Boolean(lastReadValue) ||
        Number(entry.readingProgress ?? 0) > 0 ||
        (entry.noteCount ?? 0) > 0 ||
        (entry.reviewCount ?? 0) > 0;
      const lastReadChanged =
        (existingMeta?.lastRead ?? "") !== lastReadValue;

      const hasExistingNotes = existingMetaList.some((item) => item.highlights > 0);
      const richBook = hasNotes || hasExistingNotes;
      const cachedInfo = cachedEntry?.info ? { ...cachedEntry.info } : {};
      let readingTimeFromReadInfo = "";
      if (richBook && (!cachedInfo.metaAt || lastReadChanged)) {
        cachedInfo.metaAt = Date.now();
        try {
          const readInfo = (await callApi(
            "/book/readinfo",
            { bookId: entry.bookId },
            isArticle
          )) as {
            readingTime?: number;
            readingBookDate?: number;
            finishedDate?: number;
            totalReadDay?: number;
            readDetail?: { totalReadDay?: number };
          };
          if (Number(readInfo.readingTime ?? 0) > 0) {
            readingTimeFromReadInfo = formatReadingTime(Number(readInfo.readingTime));
          }
          const days = Number(
            readInfo.totalReadDay ?? readInfo.readDetail?.totalReadDay ?? 0
          );
          if (days > 0) cachedInfo.readingDays = days;
          if (Number(readInfo.readingBookDate ?? 0) > 0) {
            cachedInfo.startedRead = formatMinuteTime(
              Number(readInfo.readingBookDate)
            ).slice(0, 10);
          }
          if (Number(readInfo.finishedDate ?? 0) > 0) {
            cachedInfo.finishedRead = formatMinuteTime(
              Number(readInfo.finishedDate)
            ).slice(0, 10);
          }
        } catch {
          /* 读不到阅读明细时继续用 progress */
        }
        try {
          const info = (await callApi(
            "/book/info",
            { bookId: entry.bookId },
            isArticle
          )) as {
            publisher?: string;
            isbn?: string;
            publishTime?: string | number;
            newRating?: number;
            newRatingCount?: number;
            readerLink?: string;
            deepLink?: string;
          };
          if (info.publisher?.trim()) cachedInfo.publisher = info.publisher.trim();
          if (info.isbn?.trim()) cachedInfo.isbn = info.isbn.trim();
          const pubRaw = info.publishTime;
          const pubDate =
            typeof pubRaw === "number" && pubRaw > 0
              ? formatMinuteTime(pubRaw).slice(0, 10)
              : String(pubRaw ?? "").trim();
          if (pubDate) cachedInfo.publishDate = pubDate;
          if (Number(info.newRating ?? 0) > 0) cachedInfo.rating = Number(info.newRating);
          if (Number(info.newRatingCount ?? 0) > 0) {
            cachedInfo.ratingCount = Number(info.newRatingCount);
          }
          const link = info.readerLink?.trim() || info.deepLink?.trim();
          if (link) cachedInfo.link = link;
        } catch {
          /* 元数据失败忽略 */
        }
      }

      let readingTime = readingTimeFromReadInfo || previousReadingTime;
      let readingTimeEmptyAt = cachedEntry?.readingTimeEmptyAt;
      if (readingTime) readingTimeEmptyAt = undefined;
      const emptyStillFresh =
        !readingTime &&
        !lastReadChanged &&
        Number(readingTimeEmptyAt ?? 0) > 0 &&
        Date.now() - Number(readingTimeEmptyAt ?? 0) < READING_TIME_EMPTY_TTL_MS;
      if (readingTimeFromReadInfo) {
        /* 已从 /book/readinfo 拿到最新值，不再请求 getprogress */
      } else if (hasReadingSignal && !lastReadChanged && emptyStillFresh) {
        progressSkipped += 1;
      } else if (hasReadingSignal && (!readingTime || lastReadChanged)) {
        progressFetches += 1;
        try {
          const progress = (await callApi(
            "/book/getprogress",
            { bookId: entry.bookId },
            isArticle
          )) as { book?: { readingTime?: number } };
          const latest = formatReadingTime(Number(progress.book?.readingTime ?? 0));
          if (latest) {
            readingTime = latest;
            readingTimeEmptyAt = undefined;
          } else {
            readingTime = previousReadingTime;
            readingTimeEmptyAt = Date.now();
          }
        } catch {
          readingTime = previousReadingTime;
        }
      }

      const rawRating = Number(entry.book?.newRating ?? 0);
      const publishRaw = entry.book?.publishTime;
      const publishDate =
        typeof publishRaw === "number" && publishRaw > 0
          ? formatMinuteTime(publishRaw).slice(0, 10)
          : String(publishRaw ?? "").trim();
      let popular: Array<{ text: string; count?: number }> = [];
      if (options.popularHighlights && richBook) {
        try {
          const pop = (await callApi("/book/bestbookmarks", {
            bookId: entry.bookId,
            chapterUid: 0,
            synckey: 0,
          })) as { items?: Array<{ markText?: string; totalCount?: number }> };
          popular = (pop.items ?? [])
            .map((it) => ({
              text: (it.markText ?? "").trim(),
              count: Number(it.totalCount ?? 0),
            }))
            .filter((it) => Boolean(it.text))
            .slice(0, 20);
        } catch {
          popular = [];
        }
      }

      const markdown = renderBook(entry.bookId, entry, chapters, items, readingTime, {
        accountName: options.accountName,
        theme: options.theme,
        popular,
        template: options.template,
        meta: {
          publisher:
            cachedInfo.publisher || entry.book?.publisher?.trim() || undefined,
          isbn: cachedInfo.isbn || entry.book?.isbn?.trim() || undefined,
          publishDate: cachedInfo.publishDate || publishDate || undefined,
          rating:
            cachedInfo.rating && cachedInfo.rating > 0
              ? cachedInfo.rating
              : Number.isFinite(rawRating) && rawRating > 0
                ? rawRating
                : undefined,
          ratingCount:
            cachedInfo.ratingCount && cachedInfo.ratingCount > 0
              ? cachedInfo.ratingCount
              : Number(entry.book?.newRatingCount ?? 0) > 0
                ? Number(entry.book?.newRatingCount)
                : undefined,
          link:
            cachedInfo.link ||
            entry.book?.readerLink?.trim() ||
            entry.book?.deepLink?.trim() ||
            undefined,
          readingDays: cachedInfo.readingDays,
          startedRead: cachedInfo.startedRead,
          finishedRead: cachedInfo.finishedRead,
        },
      });
      const filePath = chooseBookNotePath({
        folder: noteFolder,
        baseName: resolveWereadFileName(options.fileNameFormat, nameTokens),
        bookId: entry.bookId,
        existingPath: generatedPathByBookId.get(entry.bookId),
        ownerByPath,
        exists: (path) => Boolean(app.vault.getAbstractFileByPath(path)),
      });
      ownerByPath.set(filePath, entry.bookId);
      nextCacheEntries.push({
        bookId: entry.bookId,
        file: filePath.slice(folder.length + 1),
        markdown,
        ...(readingTimeEmptyAt ? { readingTimeEmptyAt } : {}),
        ...(cachedInfo.metaAt ? { info: cachedInfo } : {}),
      });
      const existing = app.vault.getAbstractFileByPath(filePath);

      if (existing) {
        let old = "";
        let readOk = true;
        try {
          old = await app.vault.read(existing as never);
        } catch {
          readOk = false; // 文件被外部动过 / 索引过期，按「需要重写」处理
        }
        let nextText = markdown;
        if (readOk) {
          // 本地改过的内容不整篇覆盖：按上次生成的版本做三方合并
          const baseMarkdown = cacheById.get(entry.bookId)?.markdown ?? null;
          const merged = mergeBookNote({ base: baseMarkdown, local: old, remote: markdown });
          if (!merged.changed) {
            report.unchanged += 1;
            syncedPathByBookId.set(entry.bookId, filePath);
            options.onBook?.(report.written + report.unchanged + (report.restored ?? 0));
            continue;
          }
          nextText = merged.text;
          if (merged.keptLocal > 0 || merged.conflicts > 0) {
            report.merged = (report.merged ?? 0) + 1;
            report.conflicts = (report.conflicts ?? 0) + merged.conflicts;
            if (merged.fallback) {
              report.fallbackMerged = (report.fallbackMerged ?? 0) + 1;
            }
            log(
              `merged local edits: ${title} kept=${merged.keptLocal} conflicts=${merged.conflicts}${
                merged.fallback ? " (no base, conservative)" : ""
              }`
            );
          }
        }
        if (backupMode === "changed") {
          try {
            await backupFile(filePath.slice(folder.length + 1), old);
          } catch {
            /* 备份失败不阻塞同步 */
          }
        }
        try {
          await app.vault.modify(existing as never, nextText);
        } catch {
          await app.vault.create(filePath, nextText);
        }
      } else {
        await app.vault.create(filePath, markdown);
      }

      const updatedList = report.updated ?? [];
      const relPath = filePath.replace(/\.md$/i, "");
      if (!updatedList.some((item) => item.file === relPath)) {
        updatedList.push({ title: fullTitle, file: relPath, highlights: items.length });
        report.updated = updatedList;
      }
      syncedPathByBookId.set(entry.bookId, filePath);
      report.written += 1;
      options.onBook?.(report.written + report.unchanged + (report.restored ?? 0));
    } catch (error) {
      const cached = cacheById.get(entry.bookId);
      if (cached) {
        const cachedPath = `${folder}/${cached.file}`;
        if (!app.vault.getAbstractFileByPath(cachedPath)) {
          try {
            await app.vault.create(cachedPath, cached.markdown);
            report.restored = (report.restored ?? 0) + 1;
            log(`restored from cache: ${title}`);
            options.onBook?.(report.written + report.unchanged + (report.restored ?? 0));
            continue;
          } catch {
            /* 落回失败列表 */
          }
        }
      }
      report.failed.push({
        title,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // 只有书架完整时才做清理，避免一次请求失败误删笔记
  if (shelfOk) {
    // 只清理「同一本书本次已成功同步到的路径之外」的旧副本；
    // 旧副本内容必须和上次生成的完全一致（用户改过就保留）。
    for (const [bookId, candidates] of existingByBookId) {
      const targetPath = syncedPathByBookId.get(bookId);
      if (!targetPath) continue; // 本次没成功同步这本书，不动任何文件
      const cachedMarkdown = cacheById.get(bookId)?.markdown;
      if (!cachedMarkdown) continue;
      for (const candidate of candidates) {
        if (!candidate.generated) continue;
        if (candidate.path === targetPath) continue;
        const file = app.vault.getAbstractFileByPath(candidate.path);
        if (!file) continue;
        let text = "";
        try {
          text = await app.vault.read(file as never);
        } catch {
          continue;
        }
        // 用户改过这份副本 → 保留
        if (text !== cachedMarkdown) {
          log(`kept modified old copy: ${candidate.path}`);
          continue;
        }
        if (backupMode === "changed") {
          try {
            await backupFile(candidate.path.slice(folder.length + 1), text);
          } catch {
            /* 备份失败不阻塞 */
          }
        }
        try {
          await app.vault.delete(file);
        } catch {
          /* 忽略删除失败 */
        }
      }
    }

    // 旧的 Weread 插件模板笔记（doc_type: weread-*）不再自动删除，只记录数量
    let legacyKept = 0;
    for (const file of app.vault.getMarkdownFiles()) {
      if (!file.path.endsWith(".md")) continue;
      if (file.path.startsWith(`${folder}/`)) continue;
      let text = "";
      try {
        text = await app.vault.read(file);
      } catch {
        continue;
      }
      if (!/^doc_type:\s*"?weread-/m.test(text)) continue;
      const bookId = /^bookId:\s*"?([^"\n]+)"?/m.exec(text)?.[1]?.trim();
      if (!bookId) continue;
      if (!syncedPathByBookId.has(bookId)) continue;
      legacyKept += 1;
    }
    if (legacyKept > 0) {
      report.keptLegacy = legacyKept;
      log(`kept legacy weread plugin notes: ${legacyKept}`);
    }
  }

  // 合并快照：本次成功的覆盖旧快照，失败的保留旧内容；书架失败时不写，避免丢条目
  if (shelfOk) {
    const currentIds = new Set(books.map((book) => book.bookId));
    const merged = new Map<string, WereadCacheEntry>();
    for (const [bookId, entry] of cacheById) {
      if (currentIds.has(bookId)) merged.set(bookId, entry);
    }
    for (const entry of nextCacheEntries) merged.set(entry.bookId, entry);
    if (merged.size > 0) {
      await writeCache(app, cachePath, [...merged.values()]);
    }
  }

  if (backedUp > 0) {
    report.backedUp = backedUp;
    await pruneBackups(app, backupRoot, backupKeep, log);
  }

  log(
    `reading time: fetched=${progressFetches}, skippedCachedEmpty=${progressSkipped}`
  );
  log(`done: written=${report.written}, unchanged=${report.unchanged}, failed=${report.failed.length}`);
  return report;
}
