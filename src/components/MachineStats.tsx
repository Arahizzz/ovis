import type { Machine } from "../../shared/machines.ts";
import type { SystemReport } from "../../shared/system.ts";
import { useT, type Translate } from "../lib/i18n.ts";
import { pcLoadOn, useSettings } from "../lib/settings.ts";
import { SettingsRow, Toggle } from "./SettingsControls.tsx";
import { useSystemStats } from "../lib/system.ts";
import { formatPercentValue, fullestDisk } from "../lib/systemReport.ts";

export function formatPcLoad(t: Translate, report: SystemReport): string | null {
  const disk = fullestDisk(report.disks);
  const parts = [
    ...(report.cpu_percent !== null ? [t("CPU {value}", { value: formatPercentValue(report.cpu_percent) })] : []),
    ...(report.memory ? [t("Memory {value}", { value: formatPercentValue(report.memory.percent) })] : []),
    ...(disk ? [t("Disk {value}", { value: formatPercentValue(disk.percent) })] : []),
  ];
  return parts.length > 0 ? parts.join(" · ") : null;
}

/**
 * Asks only while `active` (lib/system.ts), and draws nothing for a herdr-core PC (whose server runs
 * on this PC and cannot read that machine's load: server/system-stats.ts) or a PC that cannot say.
 */
export function PcLoadStatus({ machine, active = true }: { machine: Machine | null; active?: boolean }) {
  const t = useT();
  const enabled = active && machine !== null && machine.state === "connected" && machine.kind !== "hc";
  const retryKey = machine ? `${machine.state}:${machine.source_boot_id ?? ""}:${machine.herdr?.version ?? ""}` : "";
  const { report, unavailable } = useSystemStats(machine?.id ?? "local", enabled, retryKey);
  if (!enabled || unavailable || report === null) return null;
  const line = formatPcLoad(t, report);
  if (line === null) return null;
  return <span className="status-bar-item status-bar-text status-bar-load">{line}</span>;
}

export function PcLoadSetting({ machines }: { machines: readonly Machine[] }) {
  const t = useT();
  const { settings, update } = useSettings();
  return <SettingsRow label={t("PC load in the status bar")} description={t("The selected PC's CPU, memory and fullest disk in the status bar, on this device only.")}>
    <Toggle label={t("PC load in the status bar")} checked={pcLoadOn(settings, machines)} onChange={(pcLoad) => update({ pcLoad })} />
  </SettingsRow>;
}
