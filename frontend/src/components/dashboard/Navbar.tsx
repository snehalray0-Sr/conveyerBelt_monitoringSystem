import { AlertTriangleIcon, GaugeIcon, RadioIcon, ShieldIcon, WifiIcon, WifiOffIcon } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Separator } from "@/components/ui/separator"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { cn } from "@/lib/utils"
import type { ConnectionStatus } from "@/hooks/useTelemetrySocket"
import type { RigState, WarningInfo } from "@/lib/telemetry-types"

interface NavbarProps {
  node: string | null
  rigState: RigState
  relayOpen: boolean
  connectionStatus: ConnectionStatus
  isStale: boolean
  loopHz: number
  queueDrops: number
  /** [OPT-14] Report-only advisory tier — badge is amber and never implies
   * a trip. Only shown while `level === "ALERT"`; TRIP-level is already
   * covered by the rigState badge + TripBanner. */
  warning: WarningInfo
  /** seq/queue_drops read together per CLAUDE.md: a gap with queue_drops
   * flat means the link dropped a frame in flight rather than Core 0
   * falling behind. Purely diagnostic. */
  seqGap: boolean
}

const STATE_VARIANT: Record<RigState, "outline" | "secondary" | "destructive"> = {
  BOOT: "outline",
  WAITING_PASS_1: "outline",
  CALIBRATING: "secondary",
  STEADY_STATE: "secondary",
  TRIPPED: "destructive",
}

export function Navbar({
  node,
  rigState,
  relayOpen,
  connectionStatus,
  isStale,
  loopHz,
  queueDrops,
  warning,
  seqGap,
}: NavbarProps) {
  return (
    <header className="flex flex-wrap items-center justify-between gap-3 border-b px-4 py-3">
      <div className="flex items-center gap-2">
        <h1 className="font-heading text-lg font-medium text-foreground">ConveyorPulse</h1>
        <span className="text-sm text-muted-foreground">{node ?? "connecting…"}</span>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <ConnectionBadge status={connectionStatus} isStale={isStale} />

        <Separator orientation="vertical" className="h-4" />

        <Badge variant={STATE_VARIANT[rigState]}>{rigState}</Badge>

        {warning.level === "ALERT" && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Badge variant="outline" className="gap-1 text-amber-600 dark:text-amber-400">
                <AlertTriangleIcon />
                Advisory: {warning.channels.join(", ")}
              </Badge>
            </TooltipTrigger>
            <TooltipContent>
              [OPT-14] A raw sample crossed {Math.round(warning.k_fraction * 100)}% of a trip threshold in the last
              250ms window. Report only — the relay is untouched.
            </TooltipContent>
          </Tooltip>
        )}

        <Tooltip>
          <TooltipTrigger asChild>
            <Badge variant={relayOpen ? "destructive" : "outline"} className="gap-1">
              <ShieldIcon />
              {relayOpen ? "Relay open (cut off)" : "Relay closed"}
            </Badge>
          </TooltipTrigger>
          <TooltipContent>Firmware's own belief about the contactor state (`relay_open`).</TooltipContent>
        </Tooltip>

        <Tooltip>
          <TooltipTrigger asChild>
            <Badge variant="outline" className={cn("gap-1", loopHz === 0 && "text-destructive")}>
              <GaugeIcon />
              {loopHz} Hz
            </Badge>
          </TooltipTrigger>
          <TooltipContent>Core 1 real-time loop heartbeat. Zero or stale means the safety loop died.</TooltipContent>
        </Tooltip>

        {queueDrops > 0 && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Badge variant="outline" className="gap-1 text-amber-600 dark:text-amber-400">
                <RadioIcon />
                {queueDrops} dropped
              </Badge>
            </TooltipTrigger>
            <TooltipContent>Core 0 fell behind the telemetry queue — not a fault, Core 1 is unaffected.</TooltipContent>
          </Tooltip>
        )}

        {seqGap && (
          <Tooltip>
            <TooltipTrigger asChild>
              <Badge variant="outline" className="gap-1 text-amber-600 dark:text-amber-400">
                <RadioIcon />
                seq gap
              </Badge>
            </TooltipTrigger>
            <TooltipContent>
              A packet's seq wasn't lastSeq+1. Paired with "dropped" above: rising together means Core 0 fell
              behind; a gap with queue_drops flat means the link lost a frame in flight.
            </TooltipContent>
          </Tooltip>
        )}
      </div>
    </header>
  )
}

function ConnectionBadge({ status, isStale }: { status: ConnectionStatus; isStale: boolean }) {
  if (isStale) {
    return (
      <Tooltip>
        <TooltipTrigger asChild>
          <Badge variant="destructive" className="gap-1">
            <WifiOffIcon />
            Stale
          </Badge>
        </TooltipTrigger>
        <TooltipContent>No telemetry received recently — link may be down.</TooltipContent>
      </Tooltip>
    )
  }

  const config: Record<ConnectionStatus, { label: string; icon: typeof WifiIcon; variant: "outline" | "secondary" | "destructive" }> = {
    connecting: { label: "Connecting…", icon: WifiIcon, variant: "outline" },
    open: { label: "Live", icon: WifiIcon, variant: "secondary" },
    closed: { label: "Disconnected", icon: WifiOffIcon, variant: "destructive" },
    mock: { label: "Simulated data", icon: WifiIcon, variant: "outline" },
  }
  const { label, icon: Icon, variant } = config[status]

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Badge variant={variant} className="gap-1 hover:cursor-pointer">
          <Icon/>
          {label}
        </Badge>
      </TooltipTrigger>
      <TooltipContent>
        {status === "mock"
          ? "No backend wired up yet — this dashboard is running against a built-in simulator."
          : "Live WebSocket connection to the backend."}
      </TooltipContent>
    </Tooltip>
  )
}
