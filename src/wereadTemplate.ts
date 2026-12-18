/**
 * Pure helpers for WeRead note templates, filenames, subfolders and filters.
 * No Obsidian imports; safe to unit test in isolation.
 *
 * Template dialect:
 * - Scalars: `{{key}}` with optional inner spaces; unknown/missing -> "".
 * - Loops: `{% for x in items|popular|tags %}...{% endfor %}` (non-greedy,
 *   spans newlines). `items`/`popular` expose `{{x.chapter}}`, `{{x.text}}`,
 *   `{{x.note}}`, `{{x.time}}`, `{{x.link}}`, `{{x.index}}` (1-based);
 *   `tags` exposes `{{x}}` (the declared loop variable name only).
 * - Unknown loop fields -> "". Empty or unknown collections remove the loop.
 * - Loops do not nest. Any other `{% ... %}` sequence is left untouched.
 * - Remaining `{{...}}` tokens are resolved as scalars, unknown -> "".
 * - Output whitespace/newlines are preserved exactly and never trimmed.
 */

export interface WereadRenderItem {
  chapter: string;
  text: string;
  note: string;
  time: string;
  link: string;
}

export interface WereadTemplateContext {
  bookId: string;
  title: string;
  author: string;
  cover: string;
  status: number;
  progress: number;
  readingTime: string;
  lastRead: string;
  tags: string[];
  highlights: number;
  items: WereadRenderItem[];
  popular: WereadRenderItem[];
}

const LOOP_RE =
  /{%\s*for\s+([A-Za-z_]\w*)\s+in\s+([A-Za-z_]\w*)\s*%}([\s\S]*?){%\s*endfor\s*%}/g;
const SCALAR_RE = /\{\{\s*([^{}]*?)\s*\}\}/g;

function scalarValue(ctx: WereadTemplateContext, key: string): string {
  switch (key) {
    case "bookId":
      return ctx.bookId;
    case "title":
      return ctx.title;
    case "author":
      return ctx.author;
    case "cover":
      return ctx.cover;
    case "status":
      return String(ctx.status);
    case "progress":
      return String(ctx.progress);
    case "readingTime":
      return ctx.readingTime;
    case "lastRead":
      return ctx.lastRead;
    case "highlights":
      return String(ctx.highlights);
    case "tags":
      return ctx.tags.join("、");
    default:
      return "";
  }
}

function itemField(item: WereadRenderItem, field: string, index: number): string {
  switch (field) {
    case "chapter":
      return item.chapter;
    case "text":
      return item.text;
    case "note":
      return item.note;
    case "time":
      return item.time;
    case "link":
      return item.link;
    case "index":
      return String(index);
    default:
      return "";
  }
}

export function renderWereadTemplate(template: string, ctx: WereadTemplateContext): string {
  if (template === "") return "";

  let out = template.replace(
    LOOP_RE,
    (_match: string, varName: string, collection: string, body: string): string => {
      if (collection === "tags") {
        const tagRe = new RegExp(`\\{\\{\\s*${varName}\\s*\\}\\}`, "g");
        return ctx.tags.map((tag) => body.replace(tagRe, () => tag)).join("");
      }
      const source =
        collection === "items"
          ? ctx.items
          : collection === "popular"
            ? ctx.popular
            : undefined;
      if (source === undefined) return "";
      const fieldRe = new RegExp(`\\{\\{\\s*${varName}\\.(\\w+)\\s*\\}\\}`, "g");
      return source
        .map((item, i) =>
          body.replace(fieldRe, (_m: string, field: string) =>
            itemField(item, field, i + 1)
          )
        )
        .join("");
    }
  );

  out = out.replace(SCALAR_RE, (_match: string, rawKey: string) =>
    scalarValue(ctx, rawKey.trim())
  );
  return out;
}

export interface WereadNameTokens {
  title: string;
  shortTitle: string;
  author: string;
  bookId: string;
  category?: string;
}

const ILLEGAL_PATH_CHARS = /[\\/:*?"<>|]/g;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;
const FILENAME_MAX = 120;
const FOLDER_MAX = 60;

function sanitizeFileName(value: string): string {
  const cleaned = value
    .replace(ILLEGAL_PATH_CHARS, "-")
    .replace(/\s+/g, " ")
    .trim();
  return Array.from(cleaned).slice(0, FILENAME_MAX).join("").trim();
}

export function resolveWereadFileName(
  format: string | undefined,
  tokens: WereadNameTokens
): string {
  const tpl = format === undefined || format.trim() === "" ? "{shortTitle}" : format;
  const values: Record<string, string> = {
    title: tokens.title ?? "",
    shortTitle: tokens.shortTitle ?? "",
    author: tokens.author ?? "",
    bookId: tokens.bookId ?? "",
    category: tokens.category ?? "",
  };
  const raw = tpl.replace(/\{(\w+)\}/g, (match: string, key: string): string => {
    const value = values[key];
    return value === undefined ? match : value;
  });
  let clean = sanitizeFileName(raw);
  if (clean === "") clean = sanitizeFileName(tokens.bookId ?? "");
  if (clean === "") return "未命名";
  return clean;
}

function sanitizeFolder(value: string, fallback: string): string {
  const cleaned = value
    .replace(ILLEGAL_PATH_CHARS, "-")
    .replace(CONTROL_CHARS, "-")
    .replace(/\s+/g, " ");
  let segment = cleaned.replace(/^[\s.]+|[\s.]+$/g, "");
  segment = Array.from(segment)
    .slice(0, FOLDER_MAX)
    .join("")
    .replace(/^[\s.]+|[\s.]+$/g, "");
  if (segment === "" || segment === "." || segment === "..") return fallback;
  return segment;
}

export function resolveWereadSubfolder(
  mode: string | undefined,
  tokens: WereadNameTokens
): string {
  const normalized = (mode ?? "").trim();
  if (normalized === "author") {
    return sanitizeFolder(tokens.author ?? "", "未知作者");
  }
  if (normalized === "category") {
    const first = (tokens.category ?? "").split(/[-/]/)[0]?.trim() ?? "";
    return sanitizeFolder(first, "未分类");
  }
  return "";
}

function parseKeywords(list: string | undefined): string[] {
  if (!list) return [];
  return list
    .split(/[\r\n,，]+/)
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
}

function matchesAny(keywords: string[], fields: string[]): boolean {
  return keywords.some((keyword) =>
    fields.some((value) => value.includes(keyword))
  );
}

export function bookMatchesFilters(
  title: string,
  author: string,
  bookId: string,
  blacklist?: string,
  whitelist?: string
): boolean {
  const fields = [title, author, bookId].map((value) => value.toLowerCase());
  const white = parseKeywords(whitelist);
  if (white.length > 0 && !matchesAny(white, fields)) return false;
  const black = parseKeywords(blacklist);
  if (black.length > 0 && matchesAny(black, fields)) return false;
  return true;
}
