// ============================= BACKEND WIRING ==============================
// This panel is UI-complete but talks to a stubbed `requestAiSummary()` from
// useTelemetrySocket.ts (canned text, fake delay) because the `ai_summary`
// wire format isn't finalized yet — see CLAUDE.md "Open items". Once the
// backend defines it (its own `type` value over the WebSocket, or a REST
// endpoint), replace the body of requestAiSummary in that hook; this
// component only depends on { aiSummary, aiSummaryLoading, requestAiSummary }
// and needs no changes itself.
//
// Per CLAUDE.md's demo guidance, this is a manual "Generate" button rather
// than automatic polling by default — the auto-refresh Switch below is an
// opt-in on top of that, not a replacement for it.
// ============================================================================
import { useEffect, useState } from "react"
import { SparklesIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardAction, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Progress } from "@/components/ui/progress"
import { Switch } from "@/components/ui/switch"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"

interface AiSummaryPanelProps {
  summary: { text: string; windowS: number; generatedAt: number } | null
  loading: boolean
  onGenerate: () => void
}

const AUTO_REFRESH_INTERVAL_MS = 30_000

export function AiSummaryPanel({ summary, loading, onGenerate }: AiSummaryPanelProps) {
  const [autoRefresh, setAutoRefresh] = useState(false)

  useEffect(() => {
    if (!autoRefresh) return
    const interval = setInterval(onGenerate, AUTO_REFRESH_INTERVAL_MS)
    return () => clearInterval(interval)
  }, [autoRefresh, onGenerate])

  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between gap-2 space-y-0">
        <CardTitle className="flex items-center gap-1.5">
          <SparklesIcon className="size-4" />
          AI Health Summary
        </CardTitle>
        <CardAction className="flex items-center gap-1.5 text-xs text-muted-foreground">
          Auto (30s)
          <Switch checked={autoRefresh} onCheckedChange={setAutoRefresh} size="sm" />
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {loading ? (
          <div className="flex flex-col gap-2">
            <span className="text-sm text-muted-foreground">Analyzing recent telemetry…</span>
            {/* Indeterminate stand-in: generation time isn't known up front,
                so this just signals "working" rather than real progress. */}
            <Progress value={60} className="animate-pulse" />
          </div>
        ) : summary ? (
          <>
            <p className="text-sm text-foreground">{summary.text}</p>
            <Tooltip>
              <TooltipTrigger asChild>
                <span className="w-fit cursor-default text-xs text-muted-foreground">
                  Window: {summary.windowS}s · {new Date(summary.generatedAt).toLocaleTimeString()}
                </span>
              </TooltipTrigger>
              <TooltipContent>Provisional format — ai_summary isn't finalized on the wire yet.</TooltipContent>
            </Tooltip>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">No summary generated yet.</p>
        )}
        <Button size="sm" onClick={onGenerate} disabled={loading} className="w-fit">
          Generate summary
        </Button>
      </CardContent>
    </Card>
  )
}
