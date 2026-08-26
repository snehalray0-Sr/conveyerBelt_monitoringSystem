// Reusable rolling time-series chart for one telemetry metric. Three of
// these (current / vibration / temperature) share the same `history` ring
// buffer so they scroll in lockstep — see ChartsPanel.tsx.
import { useMemo } from "react"
import { Line, LineChart, ReferenceLine, XAxis, YAxis } from "recharts"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { ChartContainer, ChartTooltip, ChartTooltipContent, type ChartConfig } from "@/components/ui/chart"
import type { HistorySample, TripCause } from "@/lib/telemetry-types"

/** Rounds up to a "nice" 1/2/5×10^n value (same idea d3/recharts use
 * internally for auto ticks). Needed because recharts renders the exact
 * domain boundary as a tick label — an unrounded value like
 * 2.8250200000000003 renders far wider than the axis's reserved width and
 * gets clipped off-screen, which is what produced the garbled "300003"-style
 * labels this was chasing. */
function niceCeil(value: number): number {
  if (value <= 0) return 1
  const exponent = Math.floor(Math.log10(value))
  const magnitude = 10 ** exponent
  const residual = value / magnitude
  const niceResidual = residual <= 1 ? 1 : residual <= 2 ? 2 : residual <= 5 ? 5 : 10
  return niceResidual * magnitude
}

interface TelemetryChartProps {
  title: string
  data: HistorySample[]
  dataKey: "current_mA" | "vib_rms_g" | "temperature_c"
  unit: string
  color: string
  /** Static reference line — only ever known once CALIBRATION_LOCKED/HELLO
   * has arrived, per the wire contract, so this is nullable until then. */
  thresholdValue: number | null
  /** [OPT-14] `thresholdValue * k_fraction` (currently 0.8) — the amber
   * advisory line, drawn under the red trip line once known. */
  warnThresholdValue: number | null
  /** When the most recent trip's t_ms falls within the currently visible
   * window, draw it as a vertical annotation labeled with its cause — lets
   * a judge see cause -> effect directly against the live line. */
  tripTMs: number | null
  tripCause: TripCause | null
}

export function TelemetryChart({
  title,
  data,
  dataKey,
  unit,
  color,
  thresholdValue,
  warnThresholdValue,
  tripTMs,
  tripCause,
}: TelemetryChartProps) {
  const chartConfig: ChartConfig = {
    [dataKey]: { label: title, color },
  }

  // Precomputed as a literal number rather than recharts' `domain={[0, (dataMax) => ...]}`
  // callback form — that form misbehaves on this recharts version (produces
  // a wildly wrong axis max), so the max is derived here in plain JS instead,
  // then rounded to a "nice" value (see niceCeil) so the axis's own top tick
  // doesn't render as an ugly, overflow-clipped raw float. Also ensures the
  // threshold line is never clipped off the top of the chart even if live
  // values are currently well below it.
  const yMax = useMemo(() => {
    const dataMax = data.reduce((max, sample) => Math.max(max, sample[dataKey]), 0)
    const withThreshold = thresholdValue != null ? Math.max(dataMax, thresholdValue) : dataMax
    return niceCeil(withThreshold * 1.05)
  }, [data, dataKey, thresholdValue])

  const tripInView = tripTMs != null && data.some((s) => s.t_ms === tripTMs)

  return (
    <Card size="sm">
      <CardHeader>
        <CardTitle>{title}</CardTitle>
      </CardHeader>
      <CardContent>
        <ChartContainer config={chartConfig} className="aspect-auto h-40 w-full">
          <LineChart data={data} margin={{ left: 4, right: 4, top: 4, bottom: 0 }}>
            <XAxis
              dataKey="t_ms"
              // Without an explicit numeric type, recharts treats t_ms as a
              // category axis and emits one tick per sample (many duplicate
              // "1s"/"2s" labels at 250ms spacing) instead of evenly spaced
              // numeric ticks.
              type="number"
              domain={["dataMin", "dataMax"]}
              tickFormatter={(t_ms: number) => `${(t_ms / 1000).toFixed(0)}s`}
              tick={{ fontSize: 10 }}
              tickLine={false}
              axisLine={false}
              minTickGap={40}
            />
            <YAxis
              domain={[0, yMax]}
              // Defensive rounding against float noise in intermediate
              // ticks (e.g. 0.30000000000000004) — same class of bug as the
              // domain boundary above.
              tickFormatter={(v: number) => String(Number(v.toPrecision(4)))}
              tick={{ fontSize: 10 }}
              tickLine={false}
              axisLine={false}
              width={36}
            />
            <ChartTooltip
              content={<ChartTooltipContent labelFormatter={(t) => `${(Number(t) / 1000).toFixed(1)}s`} />}
            />
            {warnThresholdValue != null && (
              <ReferenceLine
                y={warnThresholdValue}
                stroke="var(--warning, #d97706)"
                strokeDasharray="2 3"
                label={{ value: `warn ${warnThresholdValue.toFixed(1)}${unit}`, fontSize: 10, position: "insideBottomRight", dy:20 }}
              />
            )}
            {thresholdValue != null && (
              <ReferenceLine
                y={thresholdValue}
                stroke="var(--destructive)"
                strokeDasharray="4 4"
                label={{ value: `trip ${thresholdValue.toFixed(1)}${unit}`, fontSize: 10, position: "insideTopRight", dy:-20 }}
              />
            )}
            {tripInView && (
              <ReferenceLine
                x={tripTMs!}
                stroke="var(--destructive)"
                label={{ value: tripCause ?? "TRIP", fontSize: 10, position: "top" }}
              />
            )}
            <Line
              dataKey={dataKey}
              type="monotone"
              stroke={`var(--color-${dataKey})`}
              strokeWidth={2}
              dot={false}
              isAnimationActive={false}
            />
          </LineChart>
        </ChartContainer>
      </CardContent>
    </Card>
  )
}
