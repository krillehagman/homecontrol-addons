const element = (tag, text, className) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
};
const byId = id => document.getElementById(id);
const format = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const stamp = date => format.format(new Date(date));
const percent = fraction => fraction == null ? "—" : (100 * fraction).toFixed(1) + "%";
const duration = seconds => seconds < 60 ? seconds + " s" : seconds < 3600
  ? Math.round(seconds / 60) + " min" : (seconds / 3600).toFixed(1) + " h";
const title = device => device.entities[0]?.label || device.id;
const states = { available: "Available", unavailable: "Unavailable", unknown: "No coverage" };

function likelyCause(cause, dropouts) {
  switch (cause?.kind) {
    case "offlineNow": return "The device was still unavailable at the end of the measured history.";
    case "withBridge": return "Several outages overlapped with outages at the upstream bridge.";
    case "switchedOff": return "This light is marked as cut by a wall switch. It goes unavailable whenever the switch is off.";
    case "bridgeDown": return "When this bridge went offline, the devices behind it went offline with it.";
    case "withOthers": return "Several outages began around the same time as other devices dropped out.";
    case "lowBattery": return "Several outages occurred when the measured battery was low.";
    case "sameHours": return "Most outages started within the same time of day.";
    case "weakSignal": return "The outages were mostly short. Weak signal is one possible cause.";
    default: return dropouts ? "The recorded events do not point to a clear cause." : "No confirmed dropout in the recorded time.";
  }
}

const metrics = data => [
  [data.devices.length, "Devices in view"],
  [data.summary?.confirmedDropouts ?? data.devices.reduce((n, device) => n + (device.finding?.result.dropouts ?? 0), 0), "Confirmed dropouts"],
  [duration(data.coverage.knownSeconds), "Time with coverage"],
];

function showDetail(device) {
  const detail = byId("details");
  const heading = element("h2", title(device));
  heading.id = "device-title";
  const current = device.current.freshness === "stale" ? "Current status unknown · history is stale" :
    (device.current.availability === "unknown" ? "Current status unknown" : states[device.current.availability]);
  detail.replaceChildren(heading, element("p", current, "muted"));
  const result = device.finding?.result;
  const timeline = element("section");
  timeline.append(element("h3", "Availability timeline"));
  const bar = element("div", undefined, "bar");
  bar.setAttribute("aria-hidden", "true");
  for (const item of device.timeline) {
    const segment = element("span", undefined, item.availability);
    segment.style.flexGrow = String(Date.parse(item.to) - Date.parse(item.from));
    bar.append(segment);
  }
  const legend = element("ul", undefined, "legend");
  for (const [key, value] of Object.entries(states)) {
    const li = element("li");
    li.append(element("i", undefined, key), document.createTextNode(value));
    legend.append(li);
  }
  timeline.append(bar, legend, element("p", duration(device.coverage.knownSeconds) + " observed in this window.", "muted"));
  const interruptions = device.timeline.filter(item => item.availability !== "available");
  if (interruptions.length) {
    const evidence = element("details");
    if (interruptions.some(item => item.availability === "unavailable")) evidence.open = true;
    const list = element("ul", undefined, "events");
    for (const item of interruptions) {
      const li = element("li");
      li.append(element("strong", states[item.availability] + " · " + duration((Date.parse(item.to) - Date.parse(item.from)) / 1000)),
        element("small", stamp(item.from) + " – " + stamp(item.to)));
      if (item.evidenceEventIds.length) li.append(element("small", "Recorded events: " + item.evidenceEventIds.join(", ")));
      list.append(li);
    }
    evidence.append(element("summary", "Outages and coverage gaps (" + interruptions.length + ")"), list);
    timeline.append(evidence);
  }
  detail.append(timeline);
  const findings = element("section");
  findings.append(element("h3", "What the evidence suggests"));
  if (result) {
    findings.append(element("p", likelyCause(device.finding.cause ?? result.cause, result.dropouts)), element("p", device.finding.nextStep, "muted"));
    if (device.bridgeDeviceId) findings.append(element("p", "Upstream bridge: " + (device.bridgeLabel || device.bridgeDeviceId), "muted"));
    const withBridge = result.dropouts - (device.finding.countedDropouts ?? result.dropouts);
    if (withBridge > 0) findings.append(element("p", withBridge + (withBridge === 1 ? " outage was" : " outages were") +
      " the bridge going offline, so " + (withBridge === 1 ? "it is" : "they are") + " counted once, under the bridge.", "muted"));
  } else {
    findings.append(element("p", "Not enough data yet. Availability will appear when the recorder has observations in this window."));
  }
  if (askWallSwitch(device)) findings.append(wallSwitchQuestion(device));
  detail.append(findings);

  const compare = element("section");
  compare.append(element("h3", "Before and after a change"));
  const comparison = device.comparison;
  if (comparison?.automatic) compare.append(element("p", "Marked automatically: " + autoText(comparison.automatic) + " · " +
    new Date(comparison.markerAt).toLocaleString(), "muted"));
  if (comparison) {
    if (comparison.status === "compared") {
      for (const [label, side] of [["Before", comparison.before], ["After", comparison.after]]) {
        compare.append(element("p", label + ": " + percent(side.availabilityFraction) + " available · " +
          duration(side.knownSeconds) + " observed"));
      }
    } else {
      compare.append(element("p", "Not enough data yet. " + comparison.reason));
    }
  } else {
    compare.append(element("p", "Choose a change time above to compare observed availability."));
  }
  detail.append(compare);
}

function autoText(marker) {
  switch (marker.kind) {
    case "firmware": return "firmware updated" + (marker.from && marker.to ? " (" + marker.from + " → " + marker.to + ")" : "");
    case "battery": return "battery changed" + (marker.from && marker.to ? " (" + marker.from + " % → " + marker.to + " %)" : "");
    case "readded": return "paired again";
    default: return "changed";
  }
}

function dropoutText(device) {
  const { result, countedDropouts = result.dropouts } = device.finding;
  if (device.switchedOff) return "Cut by a wall switch · " + result.outages.length + (result.outages.length === 1 ? " time off" : " times off") + ", not counted";
  const own = countedDropouts + (countedDropouts === 1 ? " dropout" : " dropouts");
  const withBridge = result.dropouts - countedDropouts;
  const parts = [withBridge > 0 ? (countedDropouts ? own + " · " : "") + withBridge + " with its bridge" : own];
  if (device.behind?.outagesWithThem) parts.push(device.behind.deviceIds.length + " devices behind it");
  return parts.join(" · ");
}

let selected;
// "Is it on a wall switch?" (#166): asked, never applied. "No" is remembered in this browser.
const wallSwitchKey = id => "homecontrol.wallSwitchNo." + id;
function askWallSwitch(device) {
  if (!device.wallSwitch) return false;
  try { return localStorage.getItem(wallSwitchKey(device.id)) !== "1"; } catch { return true; }
}
function wallSwitchQuestion(device) {
  const hour = value => String(value).padStart(2, "0");
  const box = element("div", undefined, "question");
  box.append(element("p", "Is it on a wall switch? It goes offline most days around " + hour(device.wallSwitch.fromHour) + "–" +
    hour(device.wallSwitch.toHour) + " and comes back by itself, while its bridge and the rest of the home stay up."));
  const answer = element("p", undefined, "muted");
  const yes = element("button", "Yes");
  yes.type = "button";
  yes.addEventListener("click", () => {
    answer.textContent = "Add " + device.entities.map(entity => entity.entityId).join(", ") +
      " to the add-on's switched_lights option. Its outages are then shown as switched off, not as dropouts.";
  });
  const no = element("button", "No, don't ask again");
  no.type = "button";
  no.addEventListener("click", () => {
    try { localStorage.setItem(wallSwitchKey(device.id), "1"); } catch {}
    box.replaceChildren(element("p", "Noted. It stays in the ranking as it is.", "muted"));
  });
  box.append(yes, no, answer);
  return box;
}

function render(data) {
  const devices = byId("devices");
  devices.replaceChildren();
  if (!data.devices.some(device => device.id === selected)) selected = data.devices[0]?.id;
  const overview = byId("summary");
  overview.replaceChildren(...metrics(data).map(([value, label]) => {
    const item = element("div", undefined, "metric");
    item.append(element("strong", String(value)), element("span", label));
    return item;
  }));
  overview.hidden = false;
  byId("range").textContent = stamp(data.window.from) + " – " + stamp(data.window.to) + " · local time";
  byId("report").hidden = data.devices.length === 0;
  byId("status").textContent = data.devices.length ? "" : "Not enough data yet. Check the recorder or choose a wider history window.";
  for (const device of data.devices) {
    const behindBridge = device.bridgeDeviceId && data.devices.some(other => other.id === device.bridgeDeviceId);
    const button = element("button", undefined, device.switchedOff ? "device switched" : behindBridge ? "device behind" : "device");
    button.type = "button";
    button.setAttribute("aria-pressed", String(device.id === selected));
    const result = device.finding?.result;
    button.append(element("span", title(device)), element("strong", percent(result?.onlineFraction)),
      element("span", result ? dropoutText(device) + (askWallSwitch(device) ? " · on a wall switch?" : "") : "Not enough data"));
    button.addEventListener("click", () => {
      selected = device.id;
      for (const item of devices.children) item.setAttribute("aria-pressed", String(item === button));
      showDetail(device);
      if (matchMedia("(max-width: 690px)").matches) byId("details").scrollIntoView({ block: "start" });
    });
    if (device.id === selected) showDetail(device);
    devices.append(button);
  }
}

let request;
async function load() {
  request?.abort();
  const controller = new AbortController();
  request = controller;
  byId("status").textContent = "Loading history…";
  const to = Math.floor(Date.now() / 1000) * 1000;
  const from = to - Number(byId("period").value) * 86_400_000;
  const query = new URLSearchParams({ from: new Date(from).toISOString(), to: new Date(to).toISOString() });
  const marker = byId("marker").value;
  if (marker) query.set("markerAt", new Date(marker).toISOString());
  try {
    const response = await fetch(new URL("./v1/availability-report?" + query, import.meta.url), { signal: controller.signal });
    const json = await response.json();
    if (!response.ok) throw new Error(json.error || "Could not load the report.");
    render(json);
  } catch (error) {
    if (controller.signal.aborted) return;
    byId("status").textContent = error.message;
  }
}

byId("controls").addEventListener("submit", event => {
  event.preventDefault();
  void load();
});
void load();
