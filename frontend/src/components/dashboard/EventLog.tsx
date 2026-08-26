import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Badge } from "@/components/ui/badge"
import { cn } from "@/lib/utils"
import type { EventLogEntry } from "@/hooks/useEventLog"

const LEVEL_VARIANT: Record<EventLogEntry["level"], "outline" | "destructive"> = {
  info: "outline",
  warning: "outline",
  critical: "destructive",
}

export function EventLog({ entries }: { entries: EventLogEntry[] }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Event Log</CardTitle>
      </CardHeader>
      <CardContent>
        <ScrollArea className="h-48">
          {entries.length === 0 ? (
            <p className="text-sm text-muted-foreground">No events yet.</p>
          ) : (
            <ul className="flex flex-col gap-2 pr-3">
              {entries.map((entry) => (
                <li key={entry.id} className="flex items-start gap-2 text-xs">
                  <Badge variant={LEVEL_VARIANT[entry.level]} className={cn("mt-0.5 shrink-0")}>
                    {new Date(entry.timestamp).toLocaleTimeString()}
                  </Badge>
                  <span className="text-foreground">{entry.message}</span>
                </li>
              ))}
            </ul>
          )}
        </ScrollArea>
      </CardContent>
    </Card>
  )
}
