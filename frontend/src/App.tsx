// ConveyorPulse dashboard — single page, no routing (per the demo scope: one
// rig, one screen). This file only assembles layout; all the interesting
// logic lives in useTelemetrySocket.ts (data) and the components it feeds.
//
// The 3D digital twin (Three.js) intentionally is NOT built yet — its slot
// is reserved below. When it's ready, it can read off the exact same
// useTelemetrySocket() state this file already destructures (latest,
// thresholds, lastTrip, relayOpen, etc.) — no new plumbing needed.
import { TooltipProvider } from "@/components/ui/tooltip"
import { Navbar } from "@/components/dashboard/Navbar"
import { StatusOverview } from "@/components/dashboard/StatusOverview"
import { ChartsPanel } from "@/components/dashboard/ChartsPanel"
import { SidePanel } from "@/components/dashboard/SidePanel"
import { TripBanner } from "@/components/dashboard/TripBanner"
import { DemoControls } from "@/components/dashboard/DemoControls"
import { useTelemetrySocket } from "@/hooks/useTelemetrySocket"
import { useEventLog } from "@/hooks/useEventLog"

function App() {
  const telemetry = useTelemetrySocket()
  const eventLog = useEventLog(telemetry.rigState, telemetry.lastTrip, telemetry.warning)

  return (
    <TooltipProvider>
      <div className="flex min-h-svh flex-col bg-background">
        <Navbar
          node={telemetry.node}
          rigState={telemetry.rigState}
          relayOpen={telemetry.relayOpen}
          connectionStatus={telemetry.connectionStatus}
          isStale={telemetry.isStale}
          loopHz={telemetry.loopHz}
          queueDrops={telemetry.queueDrops}
          warning={telemetry.warning}
          seqGap={telemetry.seqGap}
        />

        <main className="flex flex-1 flex-col gap-4 p-4">
          {telemetry.lastTrip && (
            <TripBanner
              trip={telemetry.lastTrip}
              blackboxReplay={telemetry.blackboxReplay}
              postReplay={telemetry.posttripReplay}
              onDismiss={telemetry.dismissTrip}
            />
          )}

          <StatusOverview
            latest={telemetry.latest}
            baseline={telemetry.baseline}
            thresholds={telemetry.thresholds}
            warnThresholds={telemetry.warnThresholds}
            warning={telemetry.warning}
          />

          {/* Reserved slot for the Three.js digital twin — belt/pulley scene
              color-mapped to temperature, jitter driven by vibration, UV
              scroll speed driven by rpm. Not built yet; see CLAUDE.md. */}

          <div className="grid flex-1 grid-cols-1 gap-4 xl:grid-cols-[2fr_1fr]">
            <ChartsPanel
              history={telemetry.history}
              thresholds={telemetry.thresholds}
              warnThresholds={telemetry.warnThresholds}
              lastTrip={telemetry.lastTrip}
            />
            <SidePanel
              aiSummary={telemetry.aiSummary}
              aiSummaryLoading={telemetry.aiSummaryLoading}
              onGenerateSummary={telemetry.requestAiSummary}
              eventLog={eventLog}
            />
          </div>

          {telemetry.connectionStatus === "mock" && (
            <DemoControls onSimulateTrip={telemetry.simulateTrip} onSimulateWarning={telemetry.simulateWarning} />
          )}
        </main>
      </div>
    </TooltipProvider>
  )
}

export default App
