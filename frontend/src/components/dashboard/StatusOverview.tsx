import { ActivityIcon, GaugeIcon, ThermometerIcon, WavesIcon, ZapIcon } from "lucide-react"
import { StatCard } from "@/components/dashboard/StatCard"
import type { Baseline, HistorySample, Thresholds, WarnThresholds, WarningInfo } from "@/lib/telemetry-types"

interface StatusOverviewProps {
  latest: HistorySample | null
  baseline: Baseline | null
  thresholds: Thresholds | null
  warnThresholds: WarnThresholds | null
  warning: WarningInfo
}

/** Top row of live-metric tiles, fed straight from the 250ms TELEMETRY
 * window stats — same numbers driving the charts below, just as
 * at-a-glance current values. */
export function StatusOverview({ latest, baseline, thresholds, warnThresholds, warning }: StatusOverviewProps) {
  const isActive = (channel: WarningInfo["channels"][number]) => warning.channels.includes(channel)

  return (
    <div className="grid grid-cols-2 gap-3 sm:grid-cols-5">
      <StatCard
        label="Current"
        icon={ZapIcon}
        value={latest?.current_mA ?? null}
        unit="mA"
        precision={1}
        baseline={baseline?.current_mA ?? null}
        threshold={thresholds?.current_mA ?? null}
        warnThreshold={warnThresholds?.current_mA ?? null}
        isActiveWarning={isActive("CURRENT")}
      />
      <StatCard
        label="Vibration (RMS)"
        icon={ActivityIcon}
        value={latest?.vib_rms_g ?? null}
        unit="g"
        precision={3}
        baseline={baseline?.vib_g ?? null}
        threshold={thresholds?.vib_g ?? null}
        warnThreshold={warnThresholds?.vib_g ?? null}
        isActiveWarning={isActive("VIBRATION")}
      />
      <StatCard
        label="Temperature"
        icon={ThermometerIcon}
        value={latest?.temperature_c ?? null}
        unit="°C"
        precision={1}
        baseline={baseline?.temperature_c ?? null}
        threshold={thresholds?.temperature_c ?? null}
        warnThreshold={warnThresholds?.temperature_c ?? null}
        isActiveWarning={isActive("TEMPERATURE")}
      />
      <StatCard
        label="Belt speed"
        icon={GaugeIcon}
        value={latest?.rpm ?? null}
        unit="rpm"
        precision={1}
        baseline={baseline?.rpm ?? null}
        threshold={null}
        isActiveWarning={isActive("ROTATION")}
      />
      <StatCard
        label="Rotation jitter"
        icon={WavesIcon}
        value={latest?.rpm_cv_pct ?? null}
        unit="% CV"
        precision={2}
        baseline={null}
        threshold={null}
        isActiveWarning={isActive("ROTATION")}
      />
    </div>
  )
}
