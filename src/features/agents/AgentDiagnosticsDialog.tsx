/**
 * Agent 环境诊断弹窗：展示脱敏后的 PATH、工具路径/版本、Agent 环境变量，并支持一键复制。
 * 数据来自 `agent_env_diagnostics`；与 Codeg 的 Diagnostics 弹窗对齐。
 */
import { useEffect, useState } from "react";
import clsx from "clsx";
import type { AgentDiagnosticsReport_Serialize, DiagLevel } from "@/bindings";
import { useTx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { Button, Dialog, Icon, Spinner, T, copyText } from "@/ui";
import styles from "./AgentDiagnosticsDialog.module.css";

export function AgentDiagnosticsDialog({
  open,
  onClose,
  agentId,
  agentName,
}: {
  open: boolean;
  onClose: () => void;
  agentId?: string;
  agentName?: string;
}) {
  const tx = useTx();
  const [report, setReport] = useState<AgentDiagnosticsReport_Serialize | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    queueMicrotask(() => {
      if (!alive) return;
      setLoading(true);
      setReport(null);
      setError(null);
      setCopied(false);
      void call(commands.agentEnvDiagnostics(agentId ?? null))
        .then((next) => {
          if (alive) setReport(next);
        })
        .catch((e) => {
          if (alive) setError(e instanceof Error ? e.message : String(e));
        })
        .finally(() => {
          if (alive) setLoading(false);
        });
    });
    return () => {
      alive = false;
    };
  }, [open, agentId]);

  const levelClass = (level: DiagLevel) =>
    level === "ok" ? styles.ok : level === "warn" ? styles.warn : level === "fail" ? styles.fail : styles.info;

  return (
    <Dialog
      open={open}
      onClose={onClose}
      title={agentName ? `${tx("Diagnostics")} · ${agentName}` : tx("Diagnostics")}
      width={680}
      buttons={[{ label: tx("Close"), role: "cancel" }]}
    >
      <div className={styles.body}>
        {loading && (
          <div className={styles.loading}>
            <Spinner size={14} />
            <T>Checking the environment…</T>
          </div>
        )}
        {error && <div className={styles.error}>{error}</div>}
        {report && !loading && (
          <>
            <div className={clsx(styles.verdict, levelClass(report.verdict.level))}>
              <Icon
                name={
                  report.verdict.level === "ok"
                    ? "green-checkmark"
                    : report.verdict.level === "fail"
                      ? "error"
                      : "warning"
                }
                size={14}
              />
              <span>{report.verdict.summary}</span>
            </div>
            {report.sections.map((section) => (
              <section key={section.title} className={styles.section}>
                <h4 className={styles.sectionTitle}>{section.title}</h4>
                <div className={styles.checks}>
                  {section.checks.map((check) => (
                    <div key={`${section.title}-${check.label}`} className={styles.check}>
                      <span className={clsx(styles.dot, levelClass(check.level))} aria-hidden="true" />
                      <span className={styles.label}>{check.label}</span>
                      <span className={styles.value} title={check.value}>
                        {check.value}
                      </span>
                      {check.hint && <span className={styles.hint}>{check.hint}</span>}
                    </div>
                  ))}
                </div>
              </section>
            ))}
            <div className={styles.actions}>
              <Button
                size="small"
                onClick={() => {
                  void copyText(report.plainText).then(() => setCopied(true));
                }}
              >
                <Icon name="copy" size={12} />
                {copied ? <T>Copied</T> : <T>Copy diagnostics</T>}
              </Button>
            </div>
          </>
        )}
      </div>
    </Dialog>
  );
}
