export type StatsRequester = (options: {
  url: string; method: "GET" | "POST";
  headers?: Record<string, string>; body?: string; throw?: boolean;
}) => Promise<{ status?: number; json?: unknown }>;

const DEFAULT_GATEWAY = "https://i.weread.qq.com/api/agent/gateway";
const API_NAME = "/readdata/detail";
const SKILL_VERSION = "1.0.7";

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>) : {};
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function scalarText(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return stringValue(value);
}

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

export function formatStatsSeconds(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0 分钟";
  if (seconds < 60) return "不足 1 分钟";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.round((seconds % 3600) / 60);
  if (hours > 0) return `${hours} 小时 ${minutes} 分钟`;
  return `${minutes} 分钟`;
}

async function fetchReadData(
  request: StatsRequester, url: string, apiKey: string, mode: "overall" | "annually"
): Promise<Record<string, unknown>> {
  const response = await request({
    url, method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
    body: JSON.stringify({ api_name: API_NAME, skill_version: SKILL_VERSION, mode }),
    throw: false,
  });
  const status = typeof response?.status === "number" ? response.status : 200;
  if (status < 200 || status >= 300) {
    if (status === 401 || status === 403) {
      throw new Error(`微信读书 API Key 无效或已过期（HTTP ${status}）`);
    }
    throw new Error(`微信读书接口请求失败（HTTP ${status}）`);
  }
  const json = asRecord(response?.json);
  const rawCode = json.errcode;
  const errcode = typeof rawCode === "number"
    ? rawCode
    : typeof rawCode === "string" && rawCode.trim() !== "" ? Number(rawCode) : undefined;
  if (errcode !== undefined && Number.isFinite(errcode) && errcode !== 0) {
    const errmsg = stringValue(json.errmsg);
    throw new Error(`微信读书接口错误（${errcode}）${errmsg ? `：${errmsg}` : ""}`);
  }
  return json;
}

export async function fetchWereadReadStats(
  apiKey: string, request: StatsRequester, gateway?: string
): Promise<{
  overall: Record<string, unknown>; annually: Record<string, unknown>; year: number;
}> {
  const url = (gateway ?? "").trim() || DEFAULT_GATEWAY;
  const year = new Date().getFullYear();
  const overall = await fetchReadData(request, url, apiKey, "overall");
  const annually = await fetchReadData(request, url, apiKey, "annually");
  return { overall, annually, year };
}

interface RankEntry { title: string; author?: string; readTime?: number }
interface TimeSlot { label: string; seconds: number }

function rankingFrom(source: Record<string, unknown>): RankEntry[] {
  if (!Array.isArray(source.readLongest)) return [];
  const entries: RankEntry[] = [];
  for (const raw of source.readLongest) {
    const item = asRecord(raw);
    const book = asRecord(item.book);
    const title = stringValue(book.title) ?? stringValue(asRecord(item.albumInfo).name);
    if (!title) continue;
    entries.push({
      title, author: stringValue(book.author), readTime: finiteNumber(item.readTime),
    });
  }
  return entries;
}

function categoriesFrom(source: Record<string, unknown>): string[] {
  if (!Array.isArray(source.preferCategory)) return [];
  const lines: string[] = [];
  for (const raw of source.preferCategory) {
    const item = asRecord(raw);
    const title = stringValue(item.categoryTitle);
    const time = finiteNumber(item.readingTime);
    if (!title || time === undefined) continue;
    const count = finiteNumber(item.readingCount);
    const suffix = count === undefined ? "" : `（${count} 本）`;
    lines.push(`- ${title}：${formatStatsSeconds(time)}${suffix}`);
  }
  return lines;
}

function topTimeSlots(source: Record<string, unknown>): TimeSlot[] {
  if (!Array.isArray(source.preferTime)) return [];
  const slots: Array<{ index: number; seconds: number }> = [];
  const limit = Math.min(source.preferTime.length, 24);
  for (let index = 0; index < limit; index += 1) {
    const seconds = finiteNumber(source.preferTime[index]);
    if (seconds !== undefined && seconds > 0) slots.push({ index, seconds });
  }
  slots.sort((a, b) => b.seconds - a.seconds);
  return slots.slice(0, 3).map(({ index, seconds }) => {
    const start = (6 + index) % 24;
    return { label: `${pad2(start)}:00–${pad2((start + 1) % 24)}:00`, seconds };
  });
}

function readStatLines(source: Record<string, unknown>): string[] {
  if (!Array.isArray(source.readStat)) return [];
  const lines: string[] = [];
  for (const raw of source.readStat) {
    const item = asRecord(raw);
    const stat = scalarText(item.stat);
    const counts = scalarText(item.counts);
    if (stat && counts) lines.push(`- ${stat}：${counts}`);
  }
  return lines;
}

function summaryLines(source: Record<string, unknown>, totalLabel: string): string[] {
  const lines: string[] = [];
  const total = finiteNumber(source.totalReadTime);
  if (total !== undefined) lines.push(`- ${totalLabel}：${formatStatsSeconds(total)}`);
  const days = finiteNumber(source.readDays);
  if (days !== undefined) lines.push(`- 阅读天数：${days} 天`);
  const average = finiteNumber(source.dayAverageReadTime);
  if (average !== undefined) lines.push(`- 日均：${formatStatsSeconds(average)}`);
  return lines;
}

function withBody(heading: string, body: string[]): string {
  return body.length > 0 ? `${heading}\n\n${body.join("\n")}` : heading;
}

function formatUpdatedAt(date: Date): string {
  const valid = Number.isNaN(date.getTime()) ? new Date() : date;
  const day = `${valid.getFullYear()}-${pad2(valid.getMonth() + 1)}-${pad2(valid.getDate())}`;
  return `${day} ${pad2(valid.getHours())}:${pad2(valid.getMinutes())}`;
}

export function renderWereadReadStatsNote(stats: {
  overall: Record<string, unknown>; annually: Record<string, unknown>;
  year: number; updatedAt?: Date;
}): string {
  const safeStats = asRecord(stats);
  const overall = asRecord(safeStats.overall);
  const annually = asRecord(safeStats.annually);
  const rawYear = finiteNumber(safeStats.year);
  const year = rawYear === undefined ? new Date().getFullYear() : rawYear;
  const updatedAt = stats?.updatedAt instanceof Date ? stats.updatedAt : new Date();

  const sections: string[] = ["# 微信读书阅读统计"];
  const cumulative = [...summaryLines(overall, "总阅读时长"), ...readStatLines(overall)];
  sections.push(withBody("## 累计", cumulative));
  const annual = [...summaryLines(annually, "年度时长"), ...readStatLines(annually)];
  sections.push(withBody(`## ${year} 年`, annual));

  const annualRanking = rankingFrom(annually);
  const ranking = annualRanking.length > 0 ? annualRanking : rankingFrom(overall);
  const rankingLines = ranking.map((entry, index) => {
    let line = `${index + 1}. **${entry.title}**`;
    if (entry.author) line += ` — ${entry.author}`;
    if (entry.readTime !== undefined) line += ` · ${formatStatsSeconds(entry.readTime)}`;
    return line;
  });
  const rankingBody = rankingLines.length > 0 ? rankingLines : ["暂无数据"];
  sections.push(withBody("## 年度阅读排行", rankingBody));

  const annualCategories = categoriesFrom(annually);
  const categories = annualCategories.length > 0 ? annualCategories : categoriesFrom(overall);
  sections.push(withBody("## 分类偏好", categories.length > 0 ? categories : ["暂无数据"]));

  const annualSlots = topTimeSlots(annually);
  const slots = annualSlots.length > 0 ? annualSlots : topTimeSlots(overall);
  if (slots.length > 0) {
    const slotLines = slots.map((slot) => `- ${slot.label}：${formatStatsSeconds(slot.seconds)}`);
    sections.push(withBody("## 阅读时段", slotLines));
  }

  const readRate = finiteNumber(annually.readRate) ?? finiteNumber(overall.readRate);
  if (readRate !== undefined) {
    const ratio = `文字阅读 ${readRate}% · 听书 ${100 - readRate}%`;
    sections.push(withBody("## 听读比例", [ratio]));
  }

  const frontmatter = [
    "---",
    'title: "微信读书阅读统计"',
    'source: "weread-stats"',
    `updated: "${formatUpdatedAt(updatedAt)}"`,
    "---",
  ].join("\n");
  return `${frontmatter}\n\n${sections.join("\n\n")}\n`;
}
