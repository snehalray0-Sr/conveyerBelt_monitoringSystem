// Single live-metric tile used in the top status row (current, vibration,
// temperature, rpm). Hovering the info icon reveals the calibrated
// baseline/threshold for that metric — those numbers only ever arrive once,
// on CALIBRATION_LOCKED/HELLO, so this is the one place they're always
// visible without digging through a chart's reference line.
import type { LucideIcon } from "lucide-react"
import { InfoIcon } from "lucide-react"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card"
import { Progress } from "@/components/ui/progress"
import { cn } from "@/lib/utils"

interface StatCardProps {
  label: string
  icon: LucideIcon
  value: number | null
  unit: string
  precision?: number
  baseline: number | null
  threshold: number | null
  /** [OPT-14] `threshold * k_fraction` (currently 0.8) — the firmware's own
   * amber advisory line, when known. Falls back to a 70% heuristic only
   * when the rig hasn't sent one yet (e.g. still uncalibrated). */
  warnThreshold?: number | null
  /** True when this metric's channel is in the [OPT-14] sticky advisory set
   * for the CURRENT window, independent of where `value` itself sits — a
   * spike earlier in the window still counts even if it has since settled. */
  isActiveWarning?: boolean
}

export function StatCard({
  label,
  icon: Icon,
  value,
  unit,
  precision = 1,
  baseline,
  threshold,
  warnThreshold,
  isActiveWarning = false,
}: StatCardProps) {
  const percentOfThreshold = threshold && value != null ? (value / threshold) * 100 : null
  // "Danger" kicks in at the real trip threshold. Warning uses the
  // firmware's own warn_threshold when available, falling back to a 70%
  // heuristic only if one hasn't arrived yet.
  const isDanger = threshold != null && value != null ? value >= threshold : false
  const isWarning =
    !isDanger &&
    (isActiveWarning ||
      (warnThreshold != null && value != null
        ? value >= warnThreshold
        : percentOfThreshold !== null && percentOfThreshold >= 70))

  return (
    <Card className={cn("transition-colors", isDanger && "ring-2 ring-destructive")}>
      <CardHeader className="flex-row items-center justify-between gap-2 space-y-0">
        <CardTitle className="flex items-center gap-1.5 text-muted-foreground">
          <Icon className="size-3.5" />
          {label}
        </CardTitle>
        <HoverCard>
          <HoverCardTrigger asChild>
            <button type="button" className="text-muted-foreground/60 hover:text-foreground" aria-label={`${label} calibration details`}>
              <InfoIcon className="size-3.5" />
            </button>
          </HoverCardTrigger>
          <HoverCardContent className="text-xs">
            <div className="mb-1 font-medium text-foreground">Calibration reference</div>
            <dl className="grid grid-cols-2 gap-x-2 gap-y-1 text-muted-foreground">
              <dt>Baseline</dt>
              <dd className="text-right font-mono text-foreground">
                {baseline != null ? `${baseline.toFixed(precision)} ${unit}` : "—"}
              </dd>
              <dt>Warn threshold</dt>
              <dd className="text-right font-mono text-foreground">
                {warnThreshold != null ? `${warnThreshold.toFixed(precision)} ${unit}` : "—"}
              </dd>
              <dt>Trip threshold</dt>
              <dd className="text-right font-mono text-foreground">
                {threshold != null ? `${threshold.toFixed(precision)} ${unit}` : "—"}
              </dd>
            </dl>
          </HoverCardContent>
        </HoverCard>
      </CardHeader>
      <CardContent>
        <div className="font-mono text-2xl font-medium tabular-nums text-foreground">
          {value != null ? value.toFixed(precision) : "—"}
          <span className="ml-1 text-sm font-normal text-muted-foreground">{unit}</span>
        </div>
        {threshold != null && (
          <Progress
            value={percentOfThreshold != null ? Math.min(percentOfThreshold, 100) : 0}
            className={cn(
              "mt-2",
              // Progress only exposes a track className, so the indicator's
              // fill color is retargeted via an arbitrary child selector.
              isDanger && "[&>[data-slot=progress-indicator]]:bg-destructive",
              isWarning && "[&>[data-slot=progress-indicator]]:bg-amber-500"
            )}
          />
        )}
      </CardContent>
    </Card>
  )
}
