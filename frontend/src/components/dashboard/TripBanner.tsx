// Fault banner for EMERGENCY_TRIP. By the time this packet exists the relay
// has ALREADY opened (see telemetry-types.ts) — this UI reports history, it
// never implies the dashboard caused or could reverse the cutoff.
import { useState } from "react"
import { AlertTriangleIcon, ShieldAlertIcon, XIcon } from "lucide-react"
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { BlackboxReplayDialog } from "@/components/dashboard/BlackboxReplayDialog"
import { cn } from "@/lib/utils"
import type { BlackboxReplay, EmergencyTripMessage, PosttripReplay } from "@/lib/telemetry-types"

interface TripBannerProps {
  trip: EmergencyTripMessage
  blackboxReplay: BlackboxReplay | null
  postReplay: PosttripReplay | null
  onDismiss: () => void
}

export function TripBanner({ trip, blackboxReplay, postReplay, onDismiss }: TripBannerProps) {
  const [replayOpen, setReplayOpen] = useState(false)
  // cutoff_verified: false means the relay commanded open but current is
  // still flowing — WELDED CONTACTS, a hardware failure distinct from (and
  // more severe than) a normal trip. Per CLAUDE.md this must read as a
  // visually distinct, more alarming state, not just another red card.
  const weldedContacts = !trip.cutoff_verified

  return (
    <>
      <Alert
        variant="destructive"
        className={cn(weldedContacts && "animate-pulse border-2 border-destructive")}
      >
        {weldedContacts ? <ShieldAlertIcon /> : <AlertTriangleIcon />}
        <AlertTitle>
          {weldedContacts ? "HARDWARE FAILURE — CONTACTS WELDED" : `Emergency trip: ${trip.cause}`}
        </AlertTitle>
        <AlertDescription>
          {weldedContacts ? (
            <>
              Relay commanded open but {trip.confirm_mA.toFixed(1)}mA is still flowing. The contactor did not
              physically disconnect — treat this as a live circuit until manually verified.
            </>
          ) : (
            <>
              Relay opened in {(trip.response_us / 1000).toFixed(2)}ms · confirmed {trip.confirm_mA.toFixed(2)}mA
              post-trip · rotation jitter was {trip.trigger.rpm_cv_pct.toFixed(1)}% CV going in.
              {!postReplay && trip.post_capture_ms > 0 && " Awaiting post-trip decay curve…"}
            </>
          )}
        </AlertDescription>
        <AlertAction className="flex items-center gap-1">
          <Button size="sm" variant="outline" onClick={() => setReplayOpen(true)} disabled={!blackboxReplay}>
            {blackboxReplay ? "View fault replay" : "Loading replay…"}
          </Button>
          <Button size="icon-sm" variant="ghost" onClick={onDismiss} aria-label="Dismiss">
            <XIcon />
          </Button>
        </AlertAction>
      </Alert>
      <BlackboxReplayDialog
        open={replayOpen}
        onOpenChange={setReplayOpen}
        trip={trip}
        replay={blackboxReplay}
        postReplay={postReplay}
      />
    </>
  )
}
