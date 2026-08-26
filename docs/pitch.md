# ConveyorPulse — Pitch (DRAFT)

**SIH 2026 · PS SIH26008 — Belt Joint Rupture & Conveyor Belt Damage in Iron Ore Mining · Ministry of Steel / NMDC**

> One line: *Belt-health prediction read from the drive, not from inside the belt — retrofit to any conveyor already installed.*

---

## 1. The advantages (what we lead with)

### 1.1 Predictive maintenance + AI health summary
Not just "trip when something breaks" — the node and backend together answer *when should you look at this belt*.

- The node self-learns **this** motor's baseline in two belt revolutions (current, vibration, temperature, revolution period). Every threshold is a multiple/offset of that baseline — nothing hardcoded, nothing vendor-tuned.
- Because the baseline is known, **drift** is measurable. A splice that is starting to fail changes drive load and vibration *trend* before it ruptures. That trend is the maintenance signal.
- The backend takes a recent telemetry window plus any fault events and produces a short natural-language health narrative — e.g. *"Vibration RMS up 18% over the last 10 minutes against a flat current draw; consistent with early bearing or splice degradation. Recommend inspection at next shift change."*
- Output is an **advisory**, delivered on its own WebSocket message type. It never touches the trip path and never gates telemetry — the LLM call's latency cannot affect anything real-time.

**Why this beats what's out there:** commercial rip-detection systems tell you a belt *is already torn*. This tells a maintenance crew *which shift to schedule the repair in*, in plain language, without a specialist reading trend charts.

*Status: baseline learning + thresholds are built. AI summary layer is designed, wire format still open (see §5).*

### 1.2 Black box — the seconds before the fault
A circular buffer running at 20 ms resolution holds the last several seconds of current, vibration and temperature. On a trip, it is dumped (chunked) to the dashboard.

- The recorded window is **50× finer than the dashboard's own stream** — the live charts show 250 ms points, the black box shows 20 ms points. The event that actually caused the trip is visible in the black box and invisible in the live view.
- It answers *why*, not just *that*: a slow ramp into overcurrent is a jam or misalignment; a spike with vibration leading it by 40 ms is mechanical (splice, roller, foreign body). Two different repair jobs, distinguishable only at this resolution.
- No walking kilometres of belt to guess. The Hall pulse timestamps every anomaly to a **belt position**, so the dump names the suspect joint rather than the conveyor.
- Purely local — the buffer lives in ESP32 RAM and is filled by Core 1. If WiFi was down at the moment of the fault, the recording still happened.

**Why this beats what's out there:** incumbent systems log an *alarm*. We log the *waveform leading into it*. Aviation solved root-cause attribution this way sixty years ago; conveyor belts still mostly haven't.

*Status: designed and specified in the telemetry contract (`BLACKBOX_DUMP`), not yet implemented in firmware.*

### 1.3 Sub-20 ms local cutoff, self-verified
- Sensor → same MCU → relay. No PLC, no network, no cloud in the decision path. Commercial chains (sensor → controller → PLC → contactor) land in the 100s of ms.
- After tripping, the node **re-reads current through an independently powered sensor** to confirm the contactor actually opened. A near-zero reading proves the cutoff; a non-zero reading means **welded contacts** and raises a distinct, louder alarm.
- That verification step is, as far as we can find, not performed by any of the incumbent rip systems. A safety device that silently failed is worse than no safety device.

### 1.4 Belt-agnostic retrofit — zero belt modification
- Nothing is embedded in, cut into, or vulcanised onto the belt. Only a **passive, unpowered magnet** rides with it. Every sensor is bolted to a stationary point.
- Works on fabric and steel-cord belts, any age, any vendor, no re-splicing, no downtime beyond a drive-end mounting.
- Incumbents need loop-embedded belts or line-scan/X-ray hardware; a retrofit means re-splicing the belt.

### 1.5 Cost band → coverage
Sensor BOM is in the low thousands of rupees per node. Incumbent systems are capex-justified only on high-value trunk conveyors. **The long tail of small and secondary conveyors currently has zero instrumentation** — that is the market that only a price like this can reach.

### 1.6 Open telemetry, no vendor lock-in
A documented JSON contract, an open WebSocket stream, and a 3D digital twin dashboard. Plugs into NMDC's own systems instead of a proprietary vendor portal.

---

## 2. On "250 ms telemetry" — do **not** pitch this

**Short answer: no, it's not a showcase number. Leading with it actively undersells us.**

250 ms = 4 Hz. That is an unremarkable rate — industrial SCADA historians routinely run 100 ms to 1 s. Nobody in the room will be impressed, and worse, a judge who hears "we send data every 250 ms" reasonably concludes *"so your detection latency is 250 ms"* — which is **12× slower than what we actually do**. It converts our strongest number into a weakness.

What 250 ms actually is: a **display/transport decimation rate**. It exists because a human eye and a WiFi link don't need more, not because it's a capability ceiling.

The numbers that *are* showcase numbers:

| Number | What it is | Why it lands |
|---|---|---|
| **< 20 ms** | Fault detected → relay commanded, measured and reported per trip (`response_us`) | The headline. Beats PLC-mediated chains by an order of magnitude |
| **~500 Hz** | Core 1 safety loop rate — every 2 ms, a raw instantaneous value is checked against threshold | This is our real sampling story, not 4 Hz |
| **20 ms** | Black-box recording resolution | The forensic claim |
| **2 revolutions** | Time to auto-calibrate a belt from cold | Zero commissioning engineer |
| **0** | Belt modifications required | The retrofit claim |

**If 250 ms comes up, frame it as a design decision, not a spec:**

> "Safety runs at ~500 Hz on raw instantaneous values. Telemetry is deliberately decimated to 4 Hz and windowed — mean for current and temperature, true RMS for vibration — because averaged values are the right thing to *display* and exactly the wrong thing to *trip on*. The two paths are separate on purpose."

That answer turns a boring number into evidence that we understood the distinction between a control signal and a monitoring signal — which is the thing most student projects get wrong.

---

## 3. Where we differ from what already exists

Rip detection is a crowded category — Continental CONTI RipProtect/MultiProtect, Becker BRS, Flexco Rip Prevent+, Fenner Dunlop Rip Ranger, Roxon, CMU-NREC scanners. Our claim is not "first". It is **different physics, different price band, different failure moment.**

| Dimension | Existing commercial systems | ConveyorPulse |
|---|---|---|
| Sensing basis | Conductive loops vulcanised *inside* the belt, or X-ray / line-scan vision of the surface | Drive-side electro-mechanical signature — current + vibration + revolution phase. Belt untouched |
| When it acts | Mostly **reactive** — a loop must already be severed, or a tear already visible | **Predictive** — degrading splice shifts load & vibration trend before rupture |
| Belt compatibility | Needs loop-embedded or steel-cord belts; retrofit means re-splicing | Any belt, any age, any vendor |
| Commissioning | Vendor engineer sets per-site thresholds; re-tune after belt change | Auto-baselines in 2 revolutions; belt swap re-calibrates on next power-up |
| Cutoff path | Sensor → controller → PLC → contactor; 100s of ms | Sensor → same MCU → relay; sub-20 ms, no PLC/WiFi/cloud |
| Safety-device failure | Welded contactor generally undetected | Post-trip current read verifies the cutoff; distinct alarm state |
| Root cause | An alarm log entry | 20 ms-resolution black box of the seconds before the fault |
| Maintenance guidance | Trend charts, if any; specialist reads them | Plain-language AI health summary with a recommended inspection window |
| Cost / reach | Capex justified only on trunk conveyors | Low-thousands-₹ BOM → the unmonitored long tail |
| Data | Proprietary, vendor-locked dashboards | Open JSON contract + 3D digital twin |

**One line:** incumbents protect *a belt they had to modify*, after damage begins. We predict from the drive on *a belt already installed* — which is what makes it cheap enough to cover an entire plant instead of one conveyor.

---

## 4. Objection handling

**"A 12 V DC motor isn't an industrial conveyor."**
Correct, and deliberate. It is a safe table-top stand-in. The migration path is a current transformer instead of the INA219 and an AC contactor instead of the relay — the sensing and decision logic is unchanged. We say this up front rather than being caught on it.

**"One IR sensor isn't a thermal field."**
Also correct. The twin renders it as an illustrative gradient and the UI labels it as such. We are not claiming multi-point thermography.

**"What if WiFi dies?"**
Then nothing about safety changes. The trip is a fully local Core 1 decision; the inter-core queue send uses a 0 timeout precisely so a stalled network task can never stall the safety loop. The dashboard is advisory — it observes, it never decides.

**"False trips will destroy operator trust."**
Per-motor auto-baselining plus configurable multiplier factors that are echoed on the wire (so they're auditable, not hidden). Advisory alerts require trend confirmation; only hard threshold breaches trip the relay.

**"Why you, when Continental already sells this?"**
We don't compete for the trunk conveyor Continental already protects. We cover the ninety percent of conveyors nobody instrumented because the incumbent product costs more than the conveyor's downtime budget.

---

## 5. Open / to firm up before submission

- `AI_SUMMARY` wire format not yet defined — needs a `type` value, shape, and a WebSocket-vs-REST decision.
- No shared `trip_id` between `EMERGENCY_TRIP` and its `BLACKBOX_DUMP` — currently pairable only by `t_ms` proximity.
- Black-box circular buffer not yet implemented in firmware.
- "Names the failing joint" via Hall-pulse position tagging is currently a design claim, not working code — either build it or soften the language.
- Confirm relay trigger logic level against ESP32's 3.3 V GPIO.
