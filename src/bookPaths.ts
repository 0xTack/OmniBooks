/**
 * 选择书笔记的写入路径：优先沿用已有文件；如果目标文件名已被别的书占用，
 * 就追加 bookId 避免同名书互相覆盖。纯函数，便于单独测试。
 */

export interface BookPathParams {
  /** 输出目录（库内路径） */
  folder: string;
  /** 已清洗过的书名（不含 .md） */
  baseName: string;
  bookId: string;
  /** 当前这本书已存在、可复用的文件路径 */
  existingPath?: string;
  /** 已存在的路径 → 所属 bookId */
  ownerByPath: Map<string, string>;
  /** 该路径当前是否有文件/文件夹 */
  exists: (path: string) => boolean;
}

function sanitizeName(value: string): string {
  return value
    .replace(/[\\/:*?"<>|]/g, "-")
    .replace(/\s+/g, " ")
    .trim();
}

export function chooseBookNotePath(params: BookPathParams): string {
  const folder = params.folder.replace(/\/+$/g, "");
  const baseName = sanitizeName(params.baseName) || sanitizeName(params.bookId) || "未命名";
  const bookId = sanitizeName(params.bookId);

  const available = (candidate: string): boolean => {
    const owner = params.ownerByPath.get(candidate);
    if (owner) return owner === params.bookId;
    return !params.exists(candidate);
  };

  if (params.existingPath && available(params.existingPath)) {
    return params.existingPath;
  }

  const makePath = (suffix: string): string => {
    const room = Math.max(1, 120 - suffix.length);
    const stem = baseName.slice(0, room);
    return `${folder}/${stem}${suffix}.md`;
  };

  const plain = makePath("");
  if (available(plain)) return plain;

  let candidate = makePath(` (${bookId})`);
  let index = 2;
  while (!available(candidate)) {
    candidate = makePath(` (${bookId} ${index})`);
    index += 1;
    if (index > 50) break;
  }
  return candidate;
}
