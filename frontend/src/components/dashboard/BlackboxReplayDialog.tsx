// Renders the reassembled BLACKBOX_DUMP (pre-trip) spliced with the
// [OPT-15] POSTTRIP_DUMP (post-trip) once all of each's chunks have arrived
// (see applyDumpChunk in useTelemetrySocket.ts). Rows are positional per
// `replay.columns`, not keyed objects, so they're mapped into plain objects
// once here rather than threading index-based access through the chart
// components. Per CLAUDE.md, plotting both on the same axes is what proves
// the cutoff: current genuinely decaying to zero and STAYING there, not
// just one `confirm_mA` sample.
import { Line, LineChart, ReferenceLine, XAxis, YAxis } from "recharts"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { ChartContainer, ChartTooltip, ChartTooltipContent, type ChartConfig } from "@/components/ui/chart"
import type { BlackboxReplay, EmergencyTripMessage, PosttripReplay } from "@/lib/telemetry-types"

interface BlackboxReplayDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  trip: EmergencyTripMessage
  replay: BlackboxReplay | null
  postReplay: PosttripReplay | null
}

interface ReplayRow {
  t_ms: number
  current_mA: number
  vib_g: number
  temperature_c: number
}

const MINI_CHARTS: { key: keyof Omit<ReplayRow, "t_ms">; label: string; unit: string; color: string }[] = [
  { key: "current_mA", label: "Current", unit: "mA", color: "var(--chart-1)" },
  { key: "vib_g", label: "Vibration", unit: "g", color: "var(--chart-2)" },
  { key: "temperature_c", label: "Temperature", unit: "°C", color: "var(--chart-3)" },
]

export function BlackboxReplayDialog({ open, onOpenChange, trip, replay, postReplay }: BlackboxReplayDialogProps) {
  const toRows = (r: BlackboxReplay | null): ReplayRow[] =>
    (r?.samples ?? []).map(([t_ms, current_mA, vib_g, temperature_c]) => ({ t_ms, current_mA, vib_g, temperature_c }))
  const rows: ReplayRow[] = [...toRows(replay), ...toRows(postReplay)]
  const tripTMs = replay?.pairedTripTMs ?? postReplay?.pairedTripTMs ?? trip.t_ms

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Fault replay — {trip.cause}</DialogTitle>
          <DialogDescription>
            {toRows(replay).length} pre-trip samples{postReplay ? ` + ${toRows(postReplay).length} post-trip decay samples` : ""}{" "}
            at 20ms intervals, matched to this incident by timestamp proximity — there is no shared trip ID yet (see
            CLAUDE.md open items). {postReplay ? "The step to (and staying at) zero after the marker is the cutoff." : ""}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3">
          {MINI_CHARTS.map(({ key, label, unit, color }) => {
            const config: ChartConfig = { [key]: { label, color } }
            return (
              <div key={key}>
                <div className="mb-1 text-xs font-medium text-muted-foreground">
                  {label} ({unit})
                </div>
                <ChartContainer config={config} className="aspect-auto h-28 w-full">
                  <LineChart data={rows} margin={{ left: 4, right: 4, top: 4, bottom: 0 }}>
                    <XAxis
                      dataKey="t_ms"
                      // See TelemetryChart.tsx — without this, recharts
                      // treats t_ms as a category axis and emits one tick
                      // per sample instead of evenly spaced numeric ticks.
                      type="number"
                      domain={["dataMin", "dataMax"]}
                      tickFormatter={(t_ms: number) => `${(t_ms / 1000).toFixed(1)}s`}
                      tick={{ fontSize: 10 }}
                      tickLine={false}
                      axisLine={false}
                      minTickGap={40}
                    />
                    <YAxis
                      // Rounds off float noise in auto-generated ticks — see
                      // TelemetryChart.tsx's niceCeil comment for why an
                      // unrounded tick value is a real (not cosmetic) bug.
                      tickFormatter={(v: number) => String(Number(v.toPrecision(4)))}
                      tick={{ fontSize: 10 }}
                      tickLine={false}
                      axisLine={false}
                      width={36}
                    />
                    <ChartTooltip
                      content={<ChartTooltipContent labelFormatter={(t) => `${(Number(t) / 1000).toFixed(2)}s`} />}
                    />
                    <ReferenceLine x={tripTMs} stroke="var(--destructive)" label={{ value: "TRIP", fontSize: 10 }} />
                    <Line dataKey={key} type="monotone" stroke={`var(--color-${key})`} strokeWidth={2} dot={false} isAnimationActive={false} />
                  </LineChart>
                </ChartContainer>
              </div>
            )
          })}
        </div>
      </DialogContent>
    </Dialog>
  )
}
