/**
 * 现有书笔记迁移（纯函数）：只读预览计划、逐字段补齐、冲突选择、应用计划。
 * 不整文件覆盖、不改正文；只补齐缺失的 frontmatter 字段。
 */

export type MigrationKind = "weread" | "apple" | "generic";
export type ConflictChoice = "keep" | "sync" | "merge";

export interface MigrationConflict {
  key: string;
  local: string;
  inferred: string;
  reason: string;
  mergeSupported: boolean;
  /** 内部：推断字段的序列化块，用于 sync / merge */
  inferredBlock?: string[];
  /** 内部：本地块解析后的列表值 */
  localList?: string[];
  inferredList?: string[];
}

export interface MigrationAddition {
  key: string;
  display: string;
  source: string;
  block: string[];
}

export interface MigrationPlan {
  path: string;
  kind: MigrationKind;
  status: "update" | "unchanged" | "skip" | "invalid";
  reason?: string;
  additions: MigrationAddition[];
  conflicts: MigrationConflict[];
  /** 原始全文，执行时用它重建，确保正文零改动 */
  original: string;
}

export interface MigrationScanInput {
  path: string;
  text: string;
  inBookDir: boolean;
  fullVault?: boolean;
  baseMarkdown?: string | null;
  accountName?: string;
}

interface FmBlock {
  key: string;
  lines: string[];
  start: number;
  end: number;
}

interface ParsedDoc {
  ok: boolean;
  error?: string;
  frontmatterLines: string[];
  /** 第一个结束 --- 之后的全部原文（保留换行） */
  after: string;
  blocks: FmBlock[];
  blockByKey: Map<string, FmBlock>;
}

const FIELD_RE = /^([^\s#][^:]*?):(?:\s*(.*))?$/;

function parseDoc(text: string): ParsedDoc {
  const normalized = text.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return {
      ok: false,
      error: "没有 frontmatter",
      frontmatterLines: [],
      after: normalized,
      blocks: [],
      blockByKey: new Map(),
    };
  }
  const close = /\n---[ \t]*(?:\n|$)/.exec(normalized.slice(4));
  if (!close) {
    return {
      ok: false,
      error: "frontmatter 缺少结束 ---",
      frontmatterLines: [],
      after: normalized,
      blocks: [],
      blockByKey: new Map(),
    };
  }
  const fmStart = 4;
  const fmEnd = fmStart + close.index;
  const fmText = normalized.slice(fmStart, fmEnd);
  const after = normalized.slice(fmEnd + close[0].length);
  const lines = fmText === "" ? [] : fmText.split("\n");
  const blocks: FmBlock[] = [];
  const blockByKey = new Map<string, FmBlock>();
  let current: FmBlock | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.startsWith(" ") || line.startsWith("\t") || line.startsWith("- ")) {
      if (!current) {
        return {
          ok: false,
          error: `frontmatter 第 ${i + 1} 行没有对应字段`,
          frontmatterLines: lines,
          after,
          blocks: [],
          blockByKey,
        };
      }
      current.lines.push(line);
      current.end = i + 1;
      continue;
    }
    if (line.trim() === "" || line.trimStart().startsWith("#")) {
      if (current) {
        current.lines.push(line);
        current.end = i + 1;
      }
      continue;
    }
    const match = FIELD_RE.exec(line);
    if (!match) {
      return {
        ok: false,
        error: `frontmatter 第 ${i + 1} 行无法解析`,
        frontmatterLines: lines,
        after,
        blocks: [],
        blockByKey,
      };
    }
    const key = match[1].trim();
    if (blockByKey.has(key)) {
      return {
        ok: false,
        error: `frontmatter 字段重复：${key}`,
        frontmatterLines: lines,
        after,
        blocks: [],
        blockByKey,
      };
    }
    current = { key, lines: [line], start: i, end: i + 1 };
    blocks.push(current);
    blockByKey.set(key, current);
  }
  return { ok: true, frontmatterLines: lines, after, blocks, blockByKey };
}

function unquote(raw: string): string {
  const text = raw.trim();
  if (!text) return "";
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'"))
  ) {
    try {
      if (text.startsWith('"')) return String(JSON.parse(text));
    } catch {
      /* 手动去掉引号 */
    }
    return text.slice(1, -1);
  }
  return text;
}

function blockScalar(key: string, block: FmBlock): string {
  const first = block.lines[0].slice(block.lines[0].indexOf(":") + 1);
  return unquote(first);
}

function blockList(block: FmBlock): string[] | null {
  const values: string[] = [];
  const first = block.lines[0].slice(block.lines[0].indexOf(":") + 1).trim();
  if (first.startsWith("[")) {
    try {
      const parsed = JSON.parse(first.replace(/'/g, '"')) as unknown;
      if (Array.isArray(parsed)) return parsed.map((item) => String(item));
    } catch {
      /* 非 JSON 行内数组 */
    }
  }
  let found = false;
  for (const line of block.lines.slice(1)) {
    const m = /^\s*-\s*(.*)$/.exec(line);
    if (!m) {
      if (line.trim() === "" || line.trimStart().startsWith("#")) continue;
      return null;
    }
    found = true;
    values.push(unquote(m[1]));
  }
  return found || first === "[]" ? values : null;
}

function makeBlock(key: string, value: string | number | boolean): string[] {
  if (typeof value === "number" || typeof value === "boolean") {
    return [`${key}: ${String(value)}`];
  }
  return [`${key}: ${JSON.stringify(value)}`];
}

function makeListBlock(key: string, values: string[]): string[] {
  const lines = [`${key}:`];
  for (const value of values) lines.push(`  - ${JSON.stringify(value)}`);
  return lines;
}

function uniq(values: string[]): string[] {
  const out: string[] = [];
  for (const value of values) if (!out.includes(value)) out.push(value);
  return out;
}

function normalizeStatusText(raw: string): string {
  const text = unquote(raw).trim();
  if (!text) return "";
  if (text === "1" || /^(想读|待看|想看)$/.test(text)) return "想读";
  if (text === "2" || /^(在读|阅读中|reading)$/i.test(text)) return "在读";
  if (text === "3" || text === "4" || /^(已读|读完|读过|finished)$/i.test(text)) {
    return "已读";
  }
  return text.toLowerCase();
}

function normalizeCompare(
  key: string,
  raw: string,
  list: string[] | null
): string {
  if (key === "status") return normalizeStatusText(raw);
  if (key === "progress") {
    const text = raw.trim();
    const n = parseFloat(text);
    return Number.isFinite(n) ? String(n) : text;
  }
  if (list) return [...list].map((v) => v.trim()).sort().join("\u0001");
  const text = raw.trim();
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return String(Number(text));
  return text;
}

interface Inferred {
  key: string;
  scalar?: string | number | boolean;
  list?: string[];
  source: string;
}

interface InferredMapItem {
  inferred: Inferred;
  block: string[];
  display: string;
  list: string[] | null;
}

function blockForInferred(item: Inferred): string[] {
  if (item.list) return makeListBlock(item.key, item.list);
  return makeBlock(item.key, item.scalar ?? "");
}

function displayOfLines(lines: string[]): string {
  const first = lines[0].slice(lines[0].indexOf(":") + 1).trim();
  if (first) return unquote(first);
  const list = lines
    .slice(1)
    .map((line) => /^\s*-\s*(.*)$/.exec(line)?.[1] ?? "")
    .map((value) => unquote(value))
    .filter(Boolean);
  return list.join(", ");
}

/** 从一段 markdown 的 frontmatter 提取字段（用于 cache 里的上次生成内容） */
export function frontmatterFieldsOf(
  markdown: string | null | undefined
): Map<string, string> {
  const out = new Map<string, string>();
  if (!markdown) return out;
  const doc = parseDoc(markdown);
  if (!doc.ok) return out;
  for (const block of doc.blocks) {
    out.set(block.key, blockScalar(block.key, block));
  }
  return out;
}

function canonicalFromMarkdown(markdown: string): Map<string, Inferred> {
  const out = new Map<string, Inferred>();
  const doc = parseDoc(markdown);
  if (!doc.ok) return out;
  for (const block of doc.blocks) {
    if (block.key === "position" || block.key === "doc_type") continue;
    const list = blockList(block);
    const first = block.lines[0].slice(block.lines[0].indexOf(":") + 1).trim();
    if (list) {
      if (block.key === "cssclasses" || block.key === "tags") {
        out.set(block.key, { key: block.key, list, source: "上次同步内容" });
      }
      continue;
    }
    if (first === "") continue;
    const scalarText = unquote(first);
    if (block.key === "status" || block.key === "progress") {
      const numeric = Number(scalarText);
      out.set(block.key, {
        key: block.key,
        scalar: Number.isFinite(numeric) && scalarText !== "" ? numeric : scalarText,
        source: "上次同步内容",
      });
    } else if (/^-?\d+(?:\.\d+)?$/.test(scalarText)) {
      out.set(block.key, {
        key: block.key,
        scalar: Number(scalarText),
        source: "上次同步内容",
      });
    } else {
      out.set(block.key, { key: block.key, scalar: scalarText, source: "上次同步内容" });
    }
  }
  return out;
}

export function detectMigrationKind(
  path: string,
  fields: Map<string, string>,
  inBookDir: boolean
): MigrationKind {
  const docType = (fields.get("doc_type") ?? "").toLowerCase();
  const source = (fields.get("source") ?? "").toLowerCase();
  const openUrl = fields.get("open_url") ?? "";
  if (docType.startsWith("weread-") || source === "weread") return "weread";
  if (
    source === "apple" ||
    source === "apple-books" ||
    openUrl.includes("ibooks://") ||
    fields.has("source_file") ||
    fields.has("annotation_count")
  ) {
    return "apple";
  }
  if (inBookDir) return "weread";
  if (/微信读书|weread/i.test(path)) return "weread";
  if (/苹果图书|apple/i.test(path)) return "apple";
  return "generic";
}

export function planNoteMigration(input: MigrationScanInput): MigrationPlan {
  const doc = parseDoc(input.text);
  if (!doc.ok) {
    return {
      path: input.path,
      kind: "generic",
      status: "invalid",
      reason: doc.error,
      additions: [],
      conflicts: [],
      original: input.text,
    };
  }
  const fields = new Map<string, string>();
  for (const block of doc.blocks) {
    fields.set(block.key, blockScalar(block.key, block));
  }

  const signals = [
    "bookId",
    "doc_type",
    "source",
    "open_url",
    "source_file",
    "annotation_count",
    "cover",
    "highlights",
    "progress",
    "status",
    "readingStatus",
    "cssclasses",
  ].filter((key) => fields.has(key) && (fields.get(key) ?? "").trim() !== "");
  if (fields.get("cssclasses")?.includes("omnibooks")) {
    if (!signals.includes("cssclasses")) signals.push("cssclasses");
  }
  const inBookDir = input.inBookDir;
  if (!inBookDir && !input.fullVault) {
    return {
      path: input.path,
      kind: "generic",
      status: "skip",
      reason: "不在书库目录内（可勾选全库扫描）",
      additions: [],
      conflicts: [],
      original: input.text,
    };
  }
  if (!inBookDir) {
    // 全库扫描需要更强的书籍信号，避免把普通笔记当书
    const strong =
      (fields.get("doc_type") ?? "").startsWith("weread-") ||
      (fields.get("cssclasses") ?? "").includes("omnibooks") ||
      signals.length >= 2;
    if (!strong) {
      return {
        path: input.path,
        kind: "generic",
        status: "skip",
        reason: "不像书籍笔记",
        additions: [],
        conflicts: [],
        original: input.text,
      };
    }
  } else if (signals.length === 0) {
    return {
      path: input.path,
      kind: "generic",
      status: "skip",
      reason: "没有书籍字段",
      additions: [],
      conflicts: [],
      original: input.text,
    };
  }

  const kind = detectMigrationKind(input.path, fields, inBookDir);
  const inferred = new Map<string, Inferred>();

  const add = (item: Inferred) => {
    if (!inferred.has(item.key)) inferred.set(item.key, item);
  };

  if (input.baseMarkdown) {
    for (const [key, item] of canonicalFromMarkdown(input.baseMarkdown)) {
      add(item);
    }
  }

  if (kind === "weread") {
    add({ key: "source", scalar: "weread", source: "来源检测" });
    if (!fields.has("bookId") && input.baseMarkdown) {
      const base = frontmatterFieldsOf(input.baseMarkdown);
      if (base.get("bookId")) {
        add({ key: "bookId", scalar: base.get("bookId"), source: "上次同步内容" });
      }
    }
    const oldStatus = fields.get("readingStatus") ?? fields.get("markedStatus");
    if (oldStatus && !fields.has("status")) {
      const normalized = normalizeStatusText(oldStatus);
      const numeric =
        normalized === "想读"
          ? 1
          : normalized === "在读"
            ? 2
            : normalized === "已读"
              ? 3
              : undefined;
      if (numeric !== undefined) {
        add({ key: "status", scalar: numeric, source: "readingStatus / markedStatus" });
      }
    }
    const oldLastRead = fields.get("lastReadDate") ?? fields.get("readingDate");
    if (oldLastRead && !fields.has("lastRead")) {
      add({ key: "lastRead", scalar: unquote(oldLastRead), source: "lastReadDate / readingDate" });
    }
    const noteCount = Number(fields.get("noteCount") ?? NaN);
    const reviewCount = Number(fields.get("reviewCount") ?? NaN);
    if (!fields.has("highlights")) {
      const total =
        (Number.isFinite(noteCount) ? noteCount : 0) +
        (Number.isFinite(reviewCount) ? reviewCount : 0);
      if (total > 0) {
        add({ key: "highlights", scalar: total, source: "noteCount + reviewCount" });
      }
    }
    if (input.accountName && !fields.has("wereadAccount")) {
      add({ key: "wereadAccount", scalar: input.accountName, source: "账号目录" });
    }
    add({ key: "cssclasses", list: ["omnibooks"], source: "OmniBooks 标记" });
  } else if (kind === "apple") {
    add({ key: "source", scalar: "apple", source: "来源检测" });
    const openUrl = fields.get("open_url") ?? "";
    const assetId = /assetid\/([A-Za-z0-9_-]+)/i.exec(openUrl)?.[1];
    if (assetId) {
      add({ key: "bookId", scalar: assetId, source: "open_url" });
    }
    add({ key: "cssclasses", list: ["omnibooks"], source: "OmniBooks 标记" });
  } else if (!fields.has("cssclasses") && input.baseMarkdown) {
    add({ key: "cssclasses", list: ["omnibooks"], source: "上次同步内容" });
  }

  const additions: MigrationAddition[] = [];
  const conflicts: MigrationConflict[] = [];

  for (const [key, item] of inferred) {
    const block = blockForInferred(item);
    const display = item.list ? item.list.join(", ") : String(item.scalar ?? "");
    if (display.trim() === "") continue;
    const existing = doc.blockByKey.get(key);
    if (!existing) {
      additions.push({
        key,
        display,
        source: item.source,
        block,
      });
      continue;
    }
    const localScalar = blockScalar(key, existing);
    const localList = blockList(existing);
    if (
      key === "cssclasses" &&
      localList &&
      item.list &&
      localList.includes("omnibooks")
    ) {
      continue;
    }
    const localDisplay = localList
      ? localList.join(", ")
      : localScalar;
    const inferredDisplay = item.list ? item.list.join(", ") : String(item.scalar ?? "");
    const localNorm = normalizeCompare(
      key,
      localScalar,
      localList
    );
    const inferredNorm = item.list
      ? normalizeCompare(key, "", item.list)
      : normalizeCompare(key, String(item.scalar ?? ""), null);
    if (localNorm === inferredNorm) continue;
    conflicts.push({
      key,
      local: localDisplay,
      inferred: inferredDisplay,
      reason:
        item.source === "上次同步内容"
          ? "本地内容与上次同步生成值不同"
          : `文件内字段与推断值不一致（${item.source}）`,
      mergeSupported: Boolean(localList && item.list),
      inferredBlock: block,
      localList: localList ?? undefined,
      inferredList: item.list ?? undefined,
    });
  }

  const status =
    additions.length > 0 || conflicts.length > 0 ? "update" : "unchanged";
  return {
    path: input.path,
    kind,
    status,
    additions,
    conflicts,
    original: input.text,
  };
}

/** 应用计划：只有 additions 自动补；冲突按 choices 决定，默认保留本地；正文零改动 */
export function applyMigrationPlan(
  plan: MigrationPlan,
  choices: Record<string, ConflictChoice> = {}
): string {
  if (plan.status !== "update") return plan.original;
  const doc = parseDoc(plan.original);
  if (!doc.ok) return plan.original;
  let lines = [...doc.frontmatterLines];

  // 从后往前替换冲突块，保持行号不漂移
  const replaced = plan.conflicts
    .map((conflict) => ({
      conflict,
      block: doc.blockByKey.get(conflict.key),
      choice: choices[conflict.key] ?? "keep",
    }))
    .filter((item) => item.block && item.choice !== "keep")
    .sort((a, b) => (b.block?.start ?? 0) - (a.block?.start ?? 0));

  for (const item of replaced) {
    const block = item.block as FmBlock;
    const conflict = item.conflict;
    if (item.choice === "merge" && conflict.mergeSupported) {
      const merged = uniq([
        ...(conflict.localList ?? []),
        ...(conflict.inferredList ?? []),
      ]);
      lines = [
        ...lines.slice(0, block.start),
        ...makeListBlock(conflict.key, merged),
        ...lines.slice(block.end),
      ];
    } else if (item.choice === "merge") {
      // 标量字段不支持安全合并：保留本地
    } else if (item.choice === "sync") {
      const next = conflict.inferredBlock ?? [];
      lines = [
        ...lines.slice(0, block.start),
        ...next,
        ...lines.slice(block.end),
      ];
    }
  }

  for (const addition of plan.additions) {
    lines.push(...addition.block);
  }

  const fm = lines.join("\n");
  return `---\n${fm}\n---\n${doc.after}`;
}

export async function sha256Hex(text: string): Promise<string> {
  const data = new TextEncoder().encode(text);
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error("当前环境不支持 SHA-256 校验");
  const digest = await subtle.digest("SHA-256", data);
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}
