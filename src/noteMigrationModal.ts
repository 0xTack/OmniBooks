import { App, Modal, Notice } from "obsidian";
import type { ConflictChoice, MigrationPlan } from "./noteMigration";
import {
  buildNoteMigrationReport,
  executeNoteMigration,
  listNoteMigrationBackups,
  rollbackNoteMigration,
  type MigrationReport,
  type NoteMigrationConfig,
} from "./noteMigrationService";

export interface NoteMigrationModalOptions {
  app: App;
  getConfig: (fullVault: boolean) => NoteMigrationConfig;
  onApplied?: () => void;
}

export class NoteMigrationModal extends Modal {
  private options: NoteMigrationModalOptions;
  private fullVault = false;
  private report: MigrationReport | null = null;
  private choices = new Map<string, Map<string, ConflictChoice>>();
  private busy = false;
  private loading = false;

  constructor(options: NoteMigrationModalOptions) {
    super(options.app);
    this.options = options;
  }

  onOpen(): void {
    this.modalEl.addClass("abs-migrate-modal");
    void this.reload();
  }

  onClose(): void {
    this.contentEl.empty();
  }

  private getChoice(plan: MigrationPlan, key: string): ConflictChoice {
    return this.choices.get(plan.path)?.get(key) ?? "keep";
  }

  private setChoice(plan: MigrationPlan, key: string, choice: ConflictChoice): void {
    const map = this.choices.get(plan.path) ?? new Map<string, ConflictChoice>();
    map.set(key, choice);
    this.choices.set(plan.path, map);
  }

  private async reload(): Promise<void> {
    if (this.loading) return;
    this.loading = true;
    this.render();
    try {
      this.report = await buildNoteMigrationReport(
        this.options.app,
        this.options.getConfig(this.fullVault)
      );
    } catch (error) {
      new Notice(
        `扫描失败：${error instanceof Error ? error.message : String(error)}`
      );
      this.report = null;
    } finally {
      this.loading = false;
      this.render();
    }
  }

  private render(): void {
    const root = this.contentEl;
    root.empty();
    root.createEl("h2", { text: "迁移现有笔记" });

    root.createEl("p", {
      cls: "setting-item-description",
      text: "只补齐缺失的 frontmatter 字段，不覆盖已有字段、不改正文，也不删除任何内容。预览不会写入文件；执行前会自动备份到 .omnibooks-backup/migrate/。",
    });

    const scope = root.createDiv({ cls: "abs-migrate-scope" });
    const toggleLabel = scope.createEl("label");
    const checkbox = toggleLabel.createEl("input", { type: "checkbox" });
    checkbox.checked = this.fullVault;
    checkbox.addEventListener("change", () => {
      this.fullVault = checkbox.checked;
      this.choices.clear();
      void this.reload();
    });
    toggleLabel.appendText(" 全库扫描（默认只扫书库目录；勾选后会扫描库内其他文件夹里的旧 Weread 插件笔记）");

    const report = this.report;
    if (this.loading && !report) {
      root.createEl("p", { text: "正在扫描…" });
      return;
    }
    if (!report) {
      root.createEl("p", { text: "没有扫描结果。" });
      this.renderActions(root);
      return;
    }

    const summary = root.createDiv({ cls: "abs-migrate-summary" });
    for (const line of [
      `扫描范围：${report.fullVault ? "全库" : report.bookDirs.join("、") || "未配置书库目录"}`,
      `已扫描文件：${report.scanned}`,
      `候选笔记：${report.candidates}`,
      `将更新：${report.updatable}`,
      `已是新格式（不变）：${report.unchanged}`,
      `跳过：${report.skipped}`,
      `无法解析：${report.invalid}`,
      `存在冲突：${report.conflictFiles} 篇 / ${report.conflicts} 处`,
    ]) {
      summary.createDiv({ text: line });
    }

    const list = root.createDiv({ cls: "abs-migrate-list" });
    const updatable = report.plans.filter((plan) => plan.status === "update");
    if (updatable.length === 0) {
      list.createEl("p", { text: "没有需要迁移或选择冲突的笔记。" });
    }
    for (const plan of updatable) {
      const card = list.createDiv({ cls: "abs-migrate-file" });
      card.createEl("strong", { text: plan.path });
      card.createSpan({ text: `（${plan.kind}）` });

      if (plan.additions.length > 0) {
        const adds = card.createDiv({ cls: "abs-migrate-additions" });
        adds.createDiv({ text: "将补齐字段：" });
        for (const addition of plan.additions) {
          adds.createDiv({
            text: `  + ${addition.key}: ${addition.display}  ← ${addition.source}`,
          });
        }
      }

      for (const conflict of plan.conflicts) {
        const row = card.createDiv({ cls: "abs-migrate-conflict" });
        row.createDiv({
          text: `${conflict.key} 冲突：本地「${conflict.local}」 ↔ 推断「${conflict.inferred}」（${conflict.reason}）`,
        });
        const select = row.createEl("select");
        const options: Array<[ConflictChoice, string]> = [
          ["keep", "保留本地"],
          ["sync", "用同步内容/推断值"],
          [
            "merge",
            conflict.mergeSupported ? "合并（列表去重合并）" : "合并（该字段等同保留本地）",
          ],
        ];
        for (const [value, label] of options) {
          const option = select.createEl("option", { text: label, value });
          if (this.getChoice(plan, conflict.key) === value) option.selected = true;
        }
        select.addEventListener("change", () => {
          this.setChoice(plan, conflict.key, select.value as ConflictChoice);
        });
      }
    }

    const skipped = report.plans.filter(
      (plan) => plan.status === "invalid" || plan.status === "skip"
    );
    if (skipped.length > 0) {
      const details = root.createEl("details", { cls: "abs-migrate-skipped" });
      details.createEl("summary", {
        text: `未处理 / 无法解析（${skipped.length}）`,
      });
      for (const plan of skipped) {
        details.createDiv({
          text: `${plan.path}：${plan.reason ?? plan.status}`,
        });
      }
    }

    this.renderActions(root);
  }

  private renderActions(root: HTMLElement): void {
    const actions = root.createDiv({ cls: "abs-migrate-actions" });
    const report = this.report;
    const canExecute =
      !this.busy && !this.loading && Boolean(report && report.updatable > 0);
    const execBtn = actions.createEl("button", {
      text: this.busy ? "处理中…" : "执行迁移（先自动备份）",
      cls: "mod-cta",
    });
    execBtn.disabled = !canExecute;
    execBtn.addEventListener("click", () => {
      void this.execute();
    });

    const rollbackBtn = actions.createEl("button", {
      text: "回滚最近一次迁移",
    });
    rollbackBtn.disabled = this.busy || this.loading;
    rollbackBtn.addEventListener("click", () => {
      void this.rollback();
    });

    const refreshBtn = actions.createEl("button", { text: "重新预览" });
    refreshBtn.disabled = this.busy || this.loading;
    refreshBtn.addEventListener("click", () => {
      void this.reload();
    });
  }

  private collectChoices(): Record<string, Record<string, ConflictChoice>> {
    const out: Record<string, Record<string, ConflictChoice>> = {};
    for (const [path, map] of this.choices) {
      out[path] = Object.fromEntries(map);
    }
    return out;
  }

  private async execute(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.render();
    try {
      const config = this.options.getConfig(this.fullVault);
      const result = await executeNoteMigration(
        this.options.app,
        config,
        this.collectChoices()
      );
      if (result.ok) {
        const backup = result.backupDir ? `，已备份到 ${result.backupDir}` : "";
        new Notice(`迁移完成：更新 ${result.written} 篇笔记${backup}`, 8000);
      } else {
        new Notice(
          `迁移部分失败（成功 ${result.written} 篇）：${result.errors[0] ?? "未知错误"}`,
          10000
        );
      }
      this.choices.clear();
    } catch (error) {
      new Notice(
        `迁移失败：${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      this.busy = false;
      this.options.onApplied?.();
      await this.reload();
    }
  }

  private async rollback(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.render();
    try {
      const backups = await listNoteMigrationBackups(this.options.app);
      if (backups.length === 0) {
        new Notice("没有可回滚的迁移备份");
        return;
      }
      const result = await rollbackNoteMigration(this.options.app);
      if (result.ok) {
        const skipped =
          result.skipped.length > 0
            ? `，跳过 ${result.skipped.length} 篇（${result.skipped[0].reason}）`
            : "";
        new Notice(
          `已回滚：恢复 ${result.restored} 篇笔记${skipped}（备份 ${result.backupDir}）`,
          8000
        );
      } else {
        new Notice(
          `回滚失败：${result.errors[0] ?? result.skipped[0]?.reason ?? "未知错误"}`,
          10000
        );
      }
      this.choices.clear();
    } catch (error) {
      new Notice(
        `回滚失败：${error instanceof Error ? error.message : String(error)}`
      );
    } finally {
      this.busy = false;
      this.options.onApplied?.();
      await this.reload();
    }
  }
}
