// Demo-only affordance for rehearsing the fault -> cutoff -> replay flow in
// front of judges without waiting on a real fault condition. Only meaningful
// while running against the mock simulator (see useTelemetrySocket.ts) —
// parent gates rendering on `connectionStatus === "mock"`, so this
// disappears on its own once a real backend is wired up.
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import type { TripCause, WarningChannel } from "@/lib/telemetry-types"

interface DemoControlsProps {
  onSimulateTrip: (cause: TripCause, weldedContacts?: boolean) => void
  onSimulateWarning: (channel: WarningChannel) => void
}

const CAUSES: TripCause[] = ["OVERCURRENT", "VIBRATION", "OVERTEMPERATURE", "ROTATION_STALL"]
const WARNING_CHANNELS: WarningChannel[] = ["CURRENT", "VIBRATION", "TEMPERATURE", "ROTATION"]

export function DemoControls({ onSimulateTrip, onSimulateWarning }: DemoControlsProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-muted-foreground">Simulator controls (no backend connected)</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-wrap gap-2">
        {CAUSES.map((cause) => (
          <Button key={cause} size="sm" variant="outline" onClick={() => onSimulateTrip(cause)}>
            Trigger {cause}
          </Button>
        ))}
        <Button size="sm" variant="destructive" onClick={() => onSimulateTrip("OVERCURRENT", true)}>
          Trigger welded-contacts failure
        </Button>
        {WARNING_CHANNELS.map((channel) => (
          <Button
            key={channel}
            size="sm"
            variant="outline"
            className="text-amber-600 dark:text-amber-400"
            onClick={() => onSimulateWarning(channel)}
          >
            Advisory: {channel} (no trip)
          </Button>
        ))}
      </CardContent>
    </Card>
  )
}
