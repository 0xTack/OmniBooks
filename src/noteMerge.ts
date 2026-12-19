/**
 * 合并「本地改过的书笔记」与「重新生成的同步内容」，保留用户在正文与
 * frontmatter 里新增的内容。纯函数，不依赖 Obsidian API，方便单独测试。
 */

export interface MergeResult {
  text: string;
  /** 是否有内容需要写回 */
  changed: boolean;
  /** 冲突（本地和远端都改了同一段）数量 */
  conflicts: number;
  /** 保留下来的本地新增段落/字段数量 */
  keptLocal: number;
  /** 是否没有上次生成的基准，只能保守合并 */
  fallback: boolean;
}

/** 本插件生成、由同步负责维护的 frontmatter 字段 */
const GENERATED_KEYS = new Set([
  "title",
  "author",
  "translator",
  "bookId",
  "source",
  "format",
  "annotation_count",
  "last_modified_at",
  "source_file",
  "open_url",
  "wereadAccount",
  "status",
  "progress",
  "highlights",
  "lastRead",
  "readingTime",
  "cover",
  "publisher",
  "isbn",
  "publishDate",
  "wereadRating",
  "wereadRatingCount",
  "wereadLink",
  "readingDays",
  "startedRead",
  "finishedRead",
  "cssclasses",
  "tags",
]);

interface DocParts {
  /** frontmatter 原文（不含 --- 行），没有则为 null */
  frontmatter: string | null;
  body: string;
}

function splitDoc(text: string): DocParts {
  const normalized = text.replace(/\r\n/g, "\n");
  const match = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(normalized);
  if (!match) return { frontmatter: null, body: normalized };
  return {
    frontmatter: match[1],
    body: normalized.slice(match[0].length),
  };
}

interface FmBlock {
  key: string | null;
  lines: string[];
}

function parseFrontmatter(frontmatter: string): FmBlock[] {
  const blocks: FmBlock[] = [];
  let current: FmBlock | null = null;
  for (const line of frontmatter.split("\n")) {
    const keyMatch = /^([^\s#][^:]*?):\s*(.*)$/.exec(line);
    if (keyMatch) {
      current = { key: keyMatch[1].trim(), lines: [line] };
      blocks.push(current);
    } else if (current) {
      current.lines.push(line);
    } else {
      blocks.push({ key: null, lines: [line] });
    }
  }
  return blocks;
}

function serializeFrontmatter(blocks: FmBlock[]): string {
  return blocks.map((block) => block.lines.join("\n")).join("\n");
}

/**
 * 合并 frontmatter：远端字段为准，本地新增的非生成字段保留。
 */
function mergeFrontmatter(
  local: string | null,
  remote: string | null
): { value: string | null; kept: number } {
  if (!remote) return { value: local, kept: 0 };
  if (!local) return { value: remote, kept: 0 };

  const remoteBlocks = parseFrontmatter(remote);
  const localBlocks = parseFrontmatter(local);
  const remoteKeys = new Set(
    remoteBlocks.map((block) => block.key).filter((key): key is string => Boolean(key))
  );
  const out: FmBlock[] = remoteBlocks.filter((block) => block.key !== null || block.lines.some((line) => line.trim() !== ""));
  let kept = 0;
  for (const block of localBlocks) {
    if (!block.key) continue;
    if (GENERATED_KEYS.has(block.key)) continue;
    if (remoteKeys.has(block.key)) continue;
    out.push(block);
    kept += 1;
  }
  return { value: serializeFrontmatter(out), kept };
}

interface Block {
  text: string;
}

/** 按空行切块；忽略围栏代码块内部空行 */
function splitBlocks(body: string): Block[] {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const blocks: string[] = [];
  let current: string[] = [];
  let fence: string | null = null;

  const flush = () => {
    const text = current.join("\n").replace(/^\n+|\n+$/g, "");
    if (text.trim() !== "") blocks.push(text);
    current = [];
  };

  for (const line of lines) {
    const fenceMatch = /^\s*(```+|~~~+)/.exec(line);
    if (fenceMatch) {
      const marker = fenceMatch[1];
      if (!fence) fence = marker;
      else if (marker.startsWith(fence[0].repeat(3)) && marker.length >= fence.length) fence = null;
      current.push(line);
      continue;
    }
    if (!fence && line.trim() === "") {
      flush();
      continue;
    }
    current.push(line);
  }
  flush();
  return blocks.map((text) => ({ text }));
}

function serializeBlocks(blocks: Block[]): string {
  return blocks
    .map((block) => block.text)
    .join("\n\n")
    .trim()
    .replace(/^\n+/, "") + "\n";
}

interface LcsResult {
  /** base 下标 → other 下标 */
  baseToOther: Map<number, number>;
  /** other 下标 → base 下标 */
  otherToBase: Map<number, number>;
}

/** LCS 对齐，匹配完全相同的块 */
function lcsMatch(base: string[], other: string[]): LcsResult {
  const n = base.length;
  const m = other.length;
  const dp: Uint32Array[] = [];
  for (let i = 0; i <= n; i += 1) dp.push(new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      if (base[i] === other[j]) dp[i][j] = dp[i + 1][j + 1] + 1;
      else dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const baseToOther = new Map<number, number>();
  const otherToBase = new Map<number, number>();
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (base[i] === other[j]) {
      baseToOther.set(i, j);
      otherToBase.set(j, i);
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return { baseToOther, otherToBase };
}

/**
 * 把 other 中未匹配的块放到它们对应的 base 间隙：
 * gap g 表示位在 base[g] 之前（g 等于之前已匹配的 base 块数量）。
 */
function collectGaps(
  other: string[],
  match: LcsResult
): Map<number, string[]> {
  const gaps = new Map<number, string[]>();
  let lastMatchedBase = -1;
  for (let j = 0; j < other.length; j += 1) {
    const baseIndex = match.otherToBase.get(j);
    if (baseIndex !== undefined) {
      lastMatchedBase = baseIndex;
      continue;
    }
    const gap = lastMatchedBase + 1;
    const list = gaps.get(gap) ?? [];
    list.push(other[j]);
    gaps.set(gap, list);
  }
  return gaps;
}

function mergeBodies(
  baseBody: string,
  localBody: string,
  remoteBody: string
): { body: string; conflicts: number; keptLocal: number } {
  const base = splitBlocks(baseBody).map((b) => b.text);
  const local = splitBlocks(localBody).map((b) => b.text);
  const remote = splitBlocks(remoteBody).map((b) => b.text);

  const localMatch = lcsMatch(base, local);
  const remoteMatch = lcsMatch(base, remote);
  const localGaps = collectGaps(local, localMatch);
  const remoteGaps = collectGaps(remote, remoteMatch);

  const out: Array<{ text: string }> = [];
  let conflicts = 0;
  let keptLocal = 0;

  const emitGap = (gap: number) => {
    const localItems = localGaps.get(gap) ?? [];
    const remoteItems = remoteGaps.get(gap) ?? [];
    for (const item of localItems) {
      out.push({ text: item });
      keptLocal += 1;
    }
    for (const item of remoteItems) {
      if (localItems.includes(item)) continue;
      if (localItems.length > 0) conflicts += 1;
      out.push({ text: item });
    }
  };

  for (let g = 0; g <= base.length; g += 1) {
    emitGap(g);
    if (g === base.length) break;
    const localUnchanged = localMatch.baseToOther.has(g);
    const remoteUnchanged = remoteMatch.baseToOther.has(g);
    if (localUnchanged && remoteUnchanged) {
      out.push({ text: base[g] });
    }
    // 其他情况：
    // - 本地改/删，远端也改/删：两边版本都在 gap 里，按本地在前、远端在后保留
    // - 远端改/删，本地未动：远端版本在 gap 里
    // - 本地改/删，远端未动：本地版本在 gap 里，忽略远端旧版
  }

  // 相邻重复块去重（同一段不要出现两次）
  const deduped: Block[] = [];
  for (const block of out) {
    const prev = deduped[deduped.length - 1];
    if (prev && prev.text === block.text) continue;
    deduped.push(block);
  }

  return { body: serializeBlocks(deduped), conflicts, keptLocal };
}

/** 没有上次生成的基准时：远端内容 + 本地独有的段落追加在后 */
function mergeWithoutBase(localBody: string, remoteBody: string): {
  body: string;
  keptLocal: number;
  conflicts: number;
} {
  const remoteBlocks = splitBlocks(remoteBody).map((b) => b.text);
  const localBlocks = splitBlocks(localBody).map((b) => b.text);
  const counts = new Map<string, number>();
  for (const block of remoteBlocks) counts.set(block, (counts.get(block) ?? 0) + 1);
  const extra: string[] = [];
  for (const block of localBlocks) {
    const left = counts.get(block) ?? 0;
    if (left > 0) {
      counts.set(block, left - 1);
      continue;
    }
    extra.push(block);
  }
  return {
    body: serializeBlocks([...remoteBlocks, ...extra].map((text) => ({ text }))),
    keptLocal: extra.length,
    conflicts: 0,
  };
}

/**
 * 三方合并：
 * - base：上一次本插件生成的 markdown（没有时传 null）
 * - local：磁盘上当前的笔记
 * - remote：本次同步生成的新笔记
 */
export function mergeBookNote(params: {
  base: string | null;
  local: string;
  remote: string;
}): MergeResult {
  const { base, local, remote } = params;

  if (local === remote) {
    return { text: local, changed: false, conflicts: 0, keptLocal: 0, fallback: false };
  }
  if (base !== null && local === base) {
    return { text: remote, changed: true, conflicts: 0, keptLocal: 0, fallback: false };
  }

  const localParts = splitDoc(local);
  const remoteParts = splitDoc(remote);
  const baseParts = base !== null ? splitDoc(base) : null;

  const fm = mergeFrontmatter(localParts.frontmatter, remoteParts.frontmatter);

  let bodyResult: { body: string; conflicts: number; keptLocal: number };
  let fallback = false;
  if (baseParts) {
    bodyResult = mergeBodies(baseParts.body, localParts.body, remoteParts.body);
  } else {
    fallback = true;
    bodyResult = mergeWithoutBase(localParts.body, remoteParts.body);
  }

  const parts: string[] = [];
  if (fm.value !== null) parts.push(`---\n${fm.value}\n---`);
  parts.push(bodyResult.body.replace(/^\n+/, ""));
  const text = parts.join("\n").replace(/\n+$/, "") + "\n";

  return {
    text,
    changed: text !== local,
    conflicts: bodyResult.conflicts,
    keptLocal: bodyResult.keptLocal + fm.kept,
    fallback,
  };
}
