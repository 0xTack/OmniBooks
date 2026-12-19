import { App, normalizePath, TFile } from "obsidian";
import {
  applyMigrationPlan,
  planNoteMigration,
  sha256Hex,
  type ConflictChoice,
  type MigrationPlan,
} from "./noteMigration";

export const MIGRATION_BACKUP_ROOT = ".omnibooks-backup/migrate";

export interface NoteMigrationConfig {
  bookDirs: string[];
  fullVault?: boolean;
  accountNameByDir?: Record<string, string>;
  wereadCaches?: Array<{ folder: string; cachePath: string }>;
}

export interface MigrationReport {
  scanned: number;
  candidates: number;
  updatable: number;
  unchanged: number;
  skipped: number;
  invalid: number;
  conflictFiles: number;
  conflicts: number;
  plans: MigrationPlan[];
  bookDirs: string[];
  fullVault: boolean;
}

export interface MigrationManifestConflict {
  key: string;
  choice: ConflictChoice;
  mergeSupported: boolean;
}

export interface MigrationManifestEntry {
  path: string;
  backupPath: string;
  beforeHash: string;
  afterHash: string;
  additions: string[];
  conflicts: MigrationManifestConflict[];
}

export interface MigrationManifest {
  version: 1;
  createdAt: string;
  bookDirs: string[];
  entries: MigrationManifestEntry[];
}

export interface MigrationExecutionResult {
  ok: boolean;
  backupDir?: string;
  written: number;
  report: MigrationReport;
  errors: string[];
}

export interface MigrationRollbackResult {
  ok: boolean;
  backupDir: string;
  restored: number;
  skipped: Array<{ path: string; reason: string }>;
  errors: string[];
}

export interface MigrationBackupInfo {
  dir: string;
  createdAt: string;
  files: number;
}

export function isMigrationBackupPath(path: string): boolean {
  const p = path.replace(/\\/g, "/");
  return (
    p === ".omnibooks-backup" ||
    p.startsWith(".omnibooks-backup/") ||
    p.includes("/.omnibooks-backup/")
  );
}

function stamp(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(
    d.getHours()
  )}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

async function ensureAdapterDir(app: App, dir: string): Promise<void> {
  const normalized = normalizePath(dir);
  if (!normalized) return;
  let current = "";
  for (const part of normalized.split("/")) {
    current = current ? `${current}/${part}` : part;
    try {
      if (!(await app.vault.adapter.exists(current))) {
        await app.vault.adapter.mkdir(current);
      }
    } catch {
      /* 已存在或并发创建 */
    }
  }
}

async function ensureVaultFolder(app: App, folder: string): Promise<void> {
  const normalized = normalizePath(folder);
  if (!normalized) return;
  let current = "";
  for (const part of normalized.split("/")) {
    current = current ? `${current}/${part}` : part;
    if (!app.vault.getAbstractFileByPath(current)) {
      try {
        await app.vault.createFolder(current);
      } catch {
        await ensureAdapterDir(app, current);
      }
    }
  }
}

async function writeVaultFile(app: App, path: string, text: string): Promise<void> {
  const existing = app.vault.getAbstractFileByPath(path);
  if (existing instanceof TFile) {
    await app.vault.modify(existing, text);
    return;
  }
  const dir = path.split("/").slice(0, -1).join("/");
  if (dir) await ensureVaultFolder(app, dir);
  await app.vault.create(path, text);
}

async function loadBaseMarkdown(
  app: App,
  config: NoteMigrationConfig
): Promise<Map<string, string>> {
  const bases = new Map<string, string>();
  for (const cache of config.wereadCaches ?? []) {
    try {
      if (!(await app.vault.adapter.exists(cache.cachePath))) continue;
      const raw = await app.vault.adapter.read(cache.cachePath);
      const parsed = JSON.parse(raw) as {
        entries?: Array<{ file?: string; markdown?: string }>;
      };
      const folder = normalizePath(cache.folder);
      for (const entry of parsed.entries ?? []) {
        if (!entry.file || typeof entry.markdown !== "string") continue;
        const path = normalizePath(`${folder}/${entry.file}`);
        bases.set(path, entry.markdown);
      }
    } catch {
      /* 缓存损坏则忽略 */
    }
  }
  return bases;
}

export async function buildNoteMigrationReport(
  app: App,
  config: NoteMigrationConfig
): Promise<MigrationReport> {
  const bookDirs = [...new Set(config.bookDirs.map((dir) => normalizePath(dir)).filter(Boolean))];
  const accountNameByDir = new Map<string, string>();
  for (const [dir, name] of Object.entries(config.accountNameByDir ?? {})) {
    accountNameByDir.set(normalizePath(dir), name);
  }
  const bases = await loadBaseMarkdown(app, config);
  const plans: MigrationPlan[] = [];
  let scanned = 0;

  for (const file of app.vault.getMarkdownFiles()) {
    const path = normalizePath(file.path);
    if (isMigrationBackupPath(path)) continue;
    const matchedDir = bookDirs
      .filter((dir) => path.startsWith(`${dir}/`))
      .sort((a, b) => b.length - a.length)[0];
    const inBookDir = Boolean(matchedDir);
    if (!inBookDir && !config.fullVault) continue;
    scanned += 1;
    let text = "";
    try {
      text = await app.vault.read(file);
    } catch {
      plans.push({
        path,
        kind: "generic",
        status: "invalid",
        reason: "读取文件失败",
        additions: [],
        conflicts: [],
        original: "",
      });
      continue;
    }
    const plan = planNoteMigration({
      path,
      text,
      inBookDir,
      fullVault: config.fullVault,
      baseMarkdown: bases.get(path) ?? null,
      accountName: matchedDir ? accountNameByDir.get(matchedDir) : undefined,
    });
    plans.push(plan);
  }

  plans.sort((a, b) => a.path.localeCompare(b.path, "zh-Hans-CN"));
  const updatable = plans.filter((p) => p.status === "update");
  return {
    scanned,
    candidates: plans.filter((p) => p.status !== "skip").length,
    updatable: updatable.length,
    unchanged: plans.filter((p) => p.status === "unchanged").length,
    skipped: plans.filter((p) => p.status === "skip").length,
    invalid: plans.filter((p) => p.status === "invalid").length,
    conflictFiles: updatable.filter((p) => p.conflicts.length > 0).length,
    conflicts: updatable.reduce((sum, p) => sum + p.conflicts.length, 0),
    plans,
    bookDirs,
    fullVault: Boolean(config.fullVault),
  };
}

export async function executeNoteMigration(
  app: App,
  config: NoteMigrationConfig,
  choicesByPath: Record<string, Record<string, ConflictChoice>> = {}
): Promise<MigrationExecutionResult> {
  const report = await buildNoteMigrationReport(app, config);
  const errors: string[] = [];
  const pending: Array<{ plan: MigrationPlan; next: string }> = [];
  for (const plan of report.plans) {
    if (plan.status !== "update") continue;
    const choices = choicesByPath[plan.path] ?? {};
    const next = applyMigrationPlan(plan, choices);
    if (next !== plan.original) pending.push({ plan, next });
  }
  if (pending.length === 0) {
    return { ok: true, written: 0, report, errors };
  }

  const backupDir = `${MIGRATION_BACKUP_ROOT}/${stamp()}`;
  await ensureAdapterDir(app, backupDir);
  const entries: MigrationManifestEntry[] = [];

  for (const item of pending) {
    const { plan, next } = item;
    const choices = choicesByPath[plan.path] ?? {};
    try {
      const backupPath = `${backupDir}/${plan.path}`;
      await ensureAdapterDir(app, backupPath.split("/").slice(0, -1).join("/"));
      await app.vault.adapter.write(backupPath, plan.original);
      const beforeHash = await sha256Hex(plan.original);
      const afterHash = await sha256Hex(next);
      await writeVaultFile(app, plan.path, next);
      entries.push({
        path: plan.path,
        backupPath,
        beforeHash,
        afterHash,
        additions: plan.additions.map((item) => item.key),
        conflicts: plan.conflicts.map((conflict) => ({
          key: conflict.key,
          choice: choices[conflict.key] ?? "keep",
          mergeSupported: conflict.mergeSupported,
        })),
      });
    } catch (error) {
      errors.push(
        `${plan.path}：${error instanceof Error ? error.message : String(error)}`
      );
    }
  }

  const manifest: MigrationManifest = {
    version: 1,
    createdAt: new Date().toISOString(),
    bookDirs: report.bookDirs,
    entries,
  };
  await app.vault.adapter.write(
    `${backupDir}/manifest.json`,
    JSON.stringify(manifest, null, 2)
  );
  return {
    ok: errors.length === 0,
    backupDir: entries.length > 0 ? backupDir : undefined,
    written: entries.length,
    report,
    errors,
  };
}

export async function listNoteMigrationBackups(
  app: App
): Promise<MigrationBackupInfo[]> {
  try {
    const listing = await app.vault.adapter.list(MIGRATION_BACKUP_ROOT);
    const result: MigrationBackupInfo[] = [];
    for (const folder of listing.folders) {
      const manifestPath = `${folder}/manifest.json`;
      try {
        if (!(await app.vault.adapter.exists(manifestPath))) continue;
        const raw = await app.vault.adapter.read(manifestPath);
        const manifest = JSON.parse(raw) as Partial<MigrationManifest>;
        result.push({
          dir: folder,
          createdAt: manifest.createdAt ?? "",
          files: manifest.entries?.length ?? 0,
        });
      } catch {
        /* 忽略损坏的备份 */
      }
    }
    return result.sort((a, b) => (a.dir < b.dir ? 1 : a.dir > b.dir ? -1 : 0));
  } catch {
    return [];
  }
}

export async function rollbackNoteMigration(
  app: App,
  backupDir?: string
): Promise<MigrationRollbackResult> {
  let target = backupDir ? normalizePath(backupDir) : "";
  if (!target) {
    const backups = await listNoteMigrationBackups(app);
    target = backups[0]?.dir ?? "";
  }
  const result: MigrationRollbackResult = {
    ok: true,
    backupDir: target,
    restored: 0,
    skipped: [],
    errors: [],
  };
  if (!target) {
    return { ...result, ok: false, errors: ["没有可回滚的迁移备份"] };
  }
  const manifestPath = `${target}/manifest.json`;
  let manifest: MigrationManifest;
  try {
    manifest = JSON.parse(
      await app.vault.adapter.read(manifestPath)
    ) as MigrationManifest;
  } catch {
    return { ...result, ok: false, errors: ["备份清单丢失或损坏"] };
  }

  for (const entry of manifest.entries ?? []) {
    try {
      const backupFull = entry.backupPath || `${target}/${entry.path}`;
      if (!(await app.vault.adapter.exists(backupFull))) {
        result.skipped.push({ path: entry.path, reason: "备份文件不存在" });
        continue;
      }
      const backup = await app.vault.adapter.read(backupFull);
      if ((await sha256Hex(backup)) !== entry.beforeHash) {
        result.skipped.push({ path: entry.path, reason: "备份校验失败" });
        continue;
      }
      const existing = app.vault.getAbstractFileByPath(entry.path);
      if (existing instanceof TFile) {
        const current = await app.vault.read(existing);
        const currentHash = await sha256Hex(current);
        if (currentHash !== entry.afterHash && currentHash !== entry.beforeHash) {
          result.skipped.push({
            path: entry.path,
            reason: "迁移后又被修改，未覆盖",
          });
          continue;
        }
      }
      await writeVaultFile(app, entry.path, backup);
      const restored =
        existing instanceof TFile
          ? await app.vault.read(
              app.vault.getAbstractFileByPath(entry.path) as TFile
            )
          : await app.vault.adapter.read(entry.path);
      if ((await sha256Hex(restored)) !== entry.beforeHash) {
        result.errors.push(`${entry.path}：回滚后校验不一致`);
        continue;
      }
      result.restored += 1;
    } catch (error) {
      result.errors.push(
        `${entry.path}：${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
  return { ...result, ok: result.errors.length === 0 };
}
