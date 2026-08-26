import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { AiSummaryPanel } from "@/components/dashboard/AiSummaryPanel"
import { EventLog } from "@/components/dashboard/EventLog"
import type { EventLogEntry } from "@/hooks/useEventLog"

interface SidePanelProps {
  aiSummary: { text: string; windowS: number; generatedAt: number } | null
  aiSummaryLoading: boolean
  onGenerateSummary: () => void
  eventLog: EventLogEntry[]
}

export function SidePanel({ aiSummary, aiSummaryLoading, onGenerateSummary, eventLog }: SidePanelProps) {
  return (
    <Tabs defaultValue="ai-summary">
      <TabsList className="w-full">
        <TabsTrigger value="ai-summary">AI Summary</TabsTrigger>
        <TabsTrigger value="event-log">Event Log</TabsTrigger>
      </TabsList>
      <TabsContent value="ai-summary">
        <AiSummaryPanel summary={aiSummary} loading={aiSummaryLoading} onGenerate={onGenerateSummary} />
      </TabsContent>
      <TabsContent value="event-log">
        <EventLog entries={eventLog} />
      </TabsContent>
    </Tabs>
  )
}
