const BUTTON_CLASS = "gcal-add-event-btn";
const LOG_PREFIX = "[gcal-ext]";

function log(...args) {
  // eslint-disable-next-line no-console
  console.log(LOG_PREFIX, ...args);
}

function startScanner() {
  log("content script loaded", { href: location.href });

  const scheduleScan = debounce(() => {
    try {
      scanForTravelCards();
    } catch (e) {
      // eslint-disable-next-line no-console
      console.warn(LOG_PREFIX, "scan error", e);
    }
  }, 250);

  scheduleScan();
  const obs = new MutationObserver(() => scheduleScan());
  obs.observe(document.documentElement, { childList: true, subtree: true });
  setInterval(() => scheduleScan(), 2000);
}

function scanForTravelCards() {
  if (location.hostname === "amtrak.com" || location.hostname.endsWith(".amtrak.com")) {
    scanForAmtrakReservations();
    return;
  }

  const cards = findCandidateCards();
  if (cards.length) log("found cards", cards.length);

  cards.forEach(card => {
    if (card.querySelector("." + BUTTON_CLASS)) return;

    const summaryRow =
      card.querySelector(".AmH9I .a8DSAf") ||
      card.querySelector(".t0") ||
      card.querySelector(".t1")?.parentElement ||
      card;

    summaryRow.appendChild(
      createAddButton(() => handleAddToCalendar(card))
    );
  });

  // Emails without Gmail smart cards (raw Amtrak receipt only)
  scanForAmtrakReceipts();

  // United confirmation / flight.ics → ICS-style calendar events
  scanForUnitedFlights();

  // Hotel cancellation deadline → all-day reminder event
  scanForHotelCancellationDeadlines();
}

function createAddButton(onClick, label) {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.textContent = label || "Add to Calendar";
  btn.className = BUTTON_CLASS;
  btn.setAttribute("aria-label", "Add to Google Calendar");
  Object.assign(btn.style, {
    marginLeft: "12px",
    padding: "4px 8px",
    fontSize: "12px",
    cursor: "pointer",
    borderRadius: "6px",
    border: "1px solid #1a73e8",
    background: "#1a73e8",
    color: "#fff",
    verticalAlign: "middle"
  });
  btn.addEventListener("click", e => {
    e.preventDefault();
    e.stopPropagation();
    onClick();
  });
  return btn;
}

const AMTRAK_STATIONS = {
  NWK: "Newark NJ",
  WAS: "Washington DC"
};
const AMTRAK_CALENDAR_ID =
  "5e553e24f750dcbd1b518804803f7124a93c85f0a584b47dfd635a5c35a623c3@group.calendar.google.com";

function scanForAmtrakReservations() {
  const reservations = document.querySelectorAll("app-found-trip-details");
  for (const reservation of reservations) {
    for (const segment of reservation.querySelectorAll("app-found-trip-journey-details .train-segment")) {
      if (segment.querySelector("." + BUTTON_CLASS)) continue;

      const readEvent = () => parseAmtrakReservationSegment(segment, reservation);
      if (!readEvent()) continue;

      // Outside the accordion toggle and its hidden panel.
      segment.appendChild(createAddButton(() => {
        const event = readEvent();
        if (event) openGoogleCalendarEvent(event);
      }));
    }
  }
}

function parseAmtrakReservationSegment(segment, reservation) {
  const header = segment.querySelector("button[aria-controls]");
  const panelId = header?.getAttribute("aria-controls");
  const panel = panelId && document.getElementById(panelId);
  if (!panel || !segment.contains(panel)) return null;

  const [fromCode, toCode] = Array.from(
    header.querySelectorAll(".station-code"), station => station.textContent.trim()
  );
  const date = normalizeSpaces(header.querySelector(".date")?.textContent || "");
  const clocks = Array.from(panel.querySelectorAll(".big-time-text"), time => {
    const match = normalizeSpaces(time.textContent).match(/^(\d{1,2}:\d{2})\s*([ap])m?$/i);
    return match && `${match[1]} ${match[2].toUpperCase()}M`;
  });
  if (!fromCode || !toCode || clocks.length !== 2 || clocks.some(clock => !clock)) {
    return null;
  }

  const year = inferAmtrakReservationYear(date);
  if (!year) return null;
  const start = parseDateTime(`${date}, ${clocks[0]}`, year);
  const end = parseDateTime(`${date}, ${clocks[1]}`, year);
  if (!start || !end) return null;
  if (end <= start) end.setDate(end.getDate() + 1);

  const from = AMTRAK_STATIONS[fromCode] || fromCode;
  const to = AMTRAK_STATIONS[toCode] || toCode;
  const train = normalizeSpaces(panel.querySelector("h4.train-info")?.textContent || "");
  const number = normalizeSpaces(reservation.querySelector(".reservation")?.textContent || "")
    .match(/^Reservation(?: number)?\s*[:#-]?\s*([A-Z0-9]+)$/i)?.[1];
  return {
    title: `${from} to ${to}`,
    amtrak: true,
    train,
    start,
    end,
    location: `${from} → ${to}`,
    details: [
      `When: ${formatSmartWhenLine(start, end)}`,
      `Departs: ${from} • Departs at ${clocks[0]}`,
      `Arrives: ${to} • Arrives at ${clocks[1]}`,
      number && `Reservation number: ${number}`
    ].filter(Boolean).join("\n")
  };
}

function inferAmtrakReservationYear(date) {
  const explicitYear = extractYear(date);
  if (explicitYear) return explicitYear;

  // The trip header omits the year, but includes the weekday.
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const weekday = date.match(/^([A-Za-z]{3}),/)?.[1];
  if (!weekday) return null;

  const today = new Date();
  const currentYear = today.getFullYear();
  let closest = null;
  for (let year = currentYear - 6; year <= currentYear + 6; year++) {
    const candidate = parseDateTime(date, year);
    if (!candidate || days[candidate.getDay()] !== weekday) continue;
    if (!closest || Math.abs(candidate - today) < Math.abs(closest - today)) {
      closest = candidate;
    }
  }
  return closest?.getFullYear();
}

function scanForAmtrakReceipts() {
  // Skip if this thread already has a smart card (button lives there)
  if (document.querySelector("div.mNKakd[data-card-id]")) return;

  const bodies = document.querySelectorAll(".a3s");
  bodies.forEach(body => {
    if (!isAmtrakReceiptBody(body)) return;

    const host = findReceiptButtonHost(body);
    if (!host || host.querySelector("." + BUTTON_CLASS)) return;

    const trips = parseAmtrakReceiptTrips(body);
    if (!trips.length) {
      log("amtrak receipt found but no trips parsed");
      return;
    }

    log("found amtrak receipt trips", trips.length);

    trips.forEach((trip, i) => {
      const label =
        trips.length > 1 ? `Add to Calendar (${i + 1})` : "Add to Calendar";
      host.appendChild(
        createAddButton(() => openGoogleCalendarEvent(trip), label)
      );
    });
  });
}

function isAmtrakReceiptBody(body) {
  const text = body.textContent || "";
  return (
    /Reservation Number/i.test(text) &&
    /Depart\s+\d{1,2}:\d{2}\s*(?:AM|PM)/i.test(text) &&
    (/SALES RECEIPT/i.test(text) || /amtrak/i.test(text))
  );
}

function findReceiptButtonHost(body) {
  const main = body.closest("[role='main']") || document;
  const subject = main.querySelector("h2.hP");
  if (subject?.parentElement) return subject.parentElement;

  return (
    body.querySelector("[class*='ReceiptsBody']") ||
    body.querySelector("[class*='container']") ||
    body
  );
}

function parseAmtrakReceiptTrips(body) {
  const text = normalizeSpaces(body.innerText || body.textContent || "");
  const trips = [];

  // Prefer structured receipt fields over whole-body regex
  const fromToEl = body.querySelector("[class*='ResFromAndTo']");
  const trainInfoEls = Array.from(
    body.querySelectorAll("[class*='ChangeSummaryTrainInfo']")
  );
  const departEls = Array.from(
    body.querySelectorAll("[class*='ChangeSummaryDepart']")
  );

  const fallbackRoute = fromToEl
    ? parseRouteTitle(fromToEl.textContent)
    : null;

  const resEl = body.querySelector("[class*='ResNumber']");
  const reservation =
    (resEl?.textContent || "").replace(/^Reservation Number\s*-\s*/i, "").trim() ||
    (text.match(/Reservation Number\s*-\s*([A-Z0-9]+)/i) || [])[1] ||
    "";

  // Pair each depart line with its train-info sibling when possible
  const segments = [];
  if (departEls.length) {
    departEls.forEach((depEl, i) => {
      const depText = normalizeSpaces(depEl.textContent || "");
      const depMatch = depText.match(
        /Depart\s+(\d{1,2}:\d{2}\s*(?:AM|PM)),\s*(.+)$/i
      );
      if (!depMatch) return;

      const localTrainInfo = depEl.parentElement?.querySelectorAll("[class*='ChangeSummaryTrainInfo']");
      const trainEl = localTrainInfo?.length === 1
        ? localTrainInfo[0]
        : trainInfoEls.length === departEls.length ? trainInfoEls[i] : null;
      const route =
        (trainEl && parseTrainInfoRoute(trainEl.textContent)) ||
        fallbackRoute;

      segments.push({
        time: depMatch[1].replace(/\s+/g, " ").trim(),
        date: depMatch[2].replace(/\s+/g, " ").trim(),
        route,
        train: (trainEl && extractTrainNumber(trainEl.textContent, true)) || route?.train
      });
    });
  }

  // Fallback: regex on full body if DOM pairing failed
  if (!segments.length) {
    const departRe =
      /Depart\s+(\d{1,2}:\d{2}\s*(?:AM|PM)),\s*([^,\n]+,\s*[A-Za-z]+\s+\d{1,2},\s*20\d{2})/gi;
    let m;
    while ((m = departRe.exec(text)) !== null) {
      segments.push({
        time: m[1].replace(/\s+/g, " ").trim(),
        date: m[2].replace(/\s+/g, " ").trim(),
        route: fallbackRoute
      });
    }
  }

  if (segments.length === 1 && !segments[0].train) {
    segments[0].train = extractTrainNumber(text);
  }

  for (const seg of segments) {
    const start = parseDateTime(`${seg.date}, ${seg.time}`);
    if (!start) continue;

    // Receipts usually omit arrival; default ~3h for regional trips
    const end = new Date(start.getTime() + 3 * 60 * 60 * 1000);

    const route = seg.route;
    const fromShort = route ? shortCity(route.from) : "";
    const toShort = route ? shortCity(route.to) : "";
    const title =
      fromShort && toShort ? `${fromShort} to ${toShort}` : "Amtrak trip";

    const whenLine = formatSmartWhenLine(start, end);
    const depTimeLabel = formatClock(start);
    const arrTimeLabel = formatClock(end);

    const details = [
      whenLine ? `When: ${whenLine}` : null,
      fromShort
        ? `Departs: ${fromShort} • Departs at ${depTimeLabel}`
        : null,
      toShort ? `Arrives: ${toShort} • Arrives at ${arrTimeLabel}` : null,
      reservation ? `Reservation number: ${reservation}` : null
    ]
      .filter(Boolean)
      .join("\n");

    trips.push({
      title,
      amtrak: true,
      start,
      end,
      location: fromShort && toShort ? `${fromShort} → ${toShort}` : "",
      details,
      whenLine,
      train: seg.train
    });
  }

  return trips;
}

function extractTrainNumber(text, trainField = false) {
  const cleaned = normalizeSpaces(text || "");
  const numbers = new Set(
    Array.from(cleaned.matchAll(/\btrain\s*(?:(?:number|no\.?)\s*)?[:,#-]?\s*(\d{1,4})\b/gi),
      match => match[1])
  );
  if (trainField) {
    const number = cleaned.match(/^(\d{1,4})(?=\s|:|$)/)?.[1];
    if (number) numbers.add(number);
  }
  if (numbers.size === 1) return [...numbers][0];
  return null;
}

/** "153: Newark, NJ - Penn Station to Washington, DC - Union Station (One-Way)" */
function parseTrainInfoRoute(raw) {
  const cleaned = normalizeSpaces(raw || "");
  const m = cleaned.match(
    /(?:TRAIN\s+)?(\d+)\s*:\s*(.+?)\s+to\s+(.+)$/i
  );
  if (!m) return parseRouteTitle(cleaned);
  return {
    train: m[1],
    from: cleanStation(m[2]),
    to: cleanStation(m[3]),
    index: -1
  };
}

function parseRouteTitle(raw) {
  const cleaned = normalizeSpaces(raw || "");
  // "Newark, NJ - Penn Station to Washington, DC - Union Station (One-Way)"
  const m = cleaned.match(/^(.+?)\s+to\s+(.+)$/i);
  if (!m) return null;
  return {
    train: null,
    from: cleanStation(m[1]),
    to: cleanStation(m[2]),
    index: -1
  };
}

function cleanStation(s) {
  return normalizeSpaces(s)
    .replace(/\s*\([^)]*\)\s*$/, "")
    .replace(/\s*-\s*/g, " - ")
    .trim();
}

/** "Newark, NJ - Penn Station" → "Newark NJ" (smart-card style) */
function shortCity(station) {
  if (!station) return "";
  const m = station.match(/^([^,]+),\s*([A-Z]{2})\b/i);
  if (m) return `${m[1].trim()} ${m[2].toUpperCase()}`;
  return station.split(" - ")[0].replace(/,/g, "").trim();
}

function formatClock(date) {
  let h = date.getHours();
  const m = String(date.getMinutes()).padStart(2, "0");
  const ampm = h >= 12 ? "PM" : "AM";
  h = h % 12;
  if (h === 0) h = 12;
  return `${h}:${m} ${ampm}`;
}

function formatSmartWhenLine(start, end) {
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec"
  ];
  const day = `${days[start.getDay()]}, ${months[start.getMonth()]} ${start.getDate()}`;
  return `${day} • ${formatClock(start)} - ${formatClock(end)}`;
}

function normalizeSpaces(s) {
  return String(s)
    .replace(/\u202f/g, " ")
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function findCandidateCards() {
  const cards = new Set();

  document
    .querySelectorAll("div.mNKakd[data-card-id]")
    .forEach(el => cards.add(el));

  const departureLabels = Array.from(document.querySelectorAll(".vL")).filter(
    el => el.textContent && el.textContent.trim() === "Departure time"
  );
  for (const label of departureLabels) {
    const card =
      label.closest(".qQ") ||
      label.closest(".yK") ||
      label.closest("[role='button']") ||
      label.closest("div");
    if (card) cards.add(card);
  }

  if (cards.size === 0) {
    document
      .querySelectorAll(".nH.qY .qQ.yK, .qQ.yK, .qQ")
      .forEach(el => cards.add(el));
  }

  return Array.from(cards);
}

/** Gmail nests card header (.mNKakd) and details in sibling blocks under .DC5CAd */
function getCardRoot(card) {
  return card.closest(".DC5CAd") || card;
}

function isHotelCard(card) {
  const root = getCardRoot(card);
  const labels = root.querySelectorAll(".vfbmuc");
  for (const el of labels) {
    const text = el.textContent?.trim() || "";
    if (/check-?in/i.test(text) || /check-?out/i.test(text)) return true;
  }
  return false;
}

async function handleAddToCalendar(card) {
  if (!isHotelCard(card) && isUnitedThread(card)) {
    try {
      const events = await getUnitedEventsForThread(card);
      const match = matchUnitedEventToCard(events, card) || events[0];
      if (match) {
        openGoogleCalendarEvent(match);
        return;
      }
    } catch (e) {
      log("united parse failed", e);
    }
  }

  const title = extractTitle(card);
  const inferredYear = inferYearFromEmailContext(card);
  const details = extractDetails(card);
  const event = { title, details };

  let start;
  let end;
  let location;

  if (isHotelCard(card)) {
    const stay = extractHotelStay(card, inferredYear);
    if (!stay) {
      log("hotel parse failed", { title });
      alert("Could not parse check-in/check-out from this hotel card.");
      return;
    }
    start = stay.start;
    end = stay.end;
    location = stay.location;
  } else {
    const smartWhen = extractSmartCardWhen(card);

    const departureText =
      smartWhen?.startText || getFieldValue(card, "Departure time") || "";
    const arrivalText =
      smartWhen?.endText || getFieldValue(card, "Arrival time") || "";

    start = parseDateTime(departureText, inferredYear);
    end = parseDateTime(arrivalText, inferredYear);

    if (!start || !end) {
      log("parse failed", { departureText, arrivalText, title });
      alert("Could not parse start/end times from this card.");
      return;
    }

    // Same-date header with a later arrival clock (e.g. 9:25 PM → 12:26 AM),
    // or Dec 31 → Jan 1 parsed with the departure year.
    if (end.getTime() <= start.getTime()) {
      end = rollEndAfterStart(start, end);
    }

    const titleCities = parseTitleCities(title);
    const depCity =
      extractSmartCardDepartsCity(card) ||
      getFieldValue(card, "Departs") ||
      titleCities?.from;
    const arrCity =
      extractSmartCardArrivesCity(card) ||
      getFieldValue(card, "Arrives") ||
      titleCities?.to;
    location = [depCity, arrCity].filter(Boolean).join(" → ");

    Object.assign(event, extractEmailTrainInfo(card, depCity, arrCity, departureText));
    if (event.amtrak && depCity && arrCity) {
      const from = shortCity(depCity);
      const to = shortCity(arrCity);
      event.title = `${from} to ${to}`;
      location = `${from} → ${to}`;
    }
  }

  openGoogleCalendarEvent({ ...event, start, end, location });
}

function extractHotelStay(card, inferredYear) {
  const root = getCardRoot(card);

  const checkInBlock = root.querySelector(".Yh56qf");
  const checkOutBlock = root.querySelector(".AR2uPc");

  const checkInDate =
    checkInBlock?.querySelector(".HKlhdd")?.textContent?.trim() || "";
  const checkOutDate =
    checkOutBlock?.querySelector(".HKlhdd")?.textContent?.trim() || "";

  const checkInLabel =
    checkInBlock?.querySelector(".vfbmuc")?.textContent?.trim() || "";
  const checkOutLabel =
    checkOutBlock?.querySelector(".vfbmuc")?.textContent?.trim() || "";

  const checkInTime = extractTimeFromLabel(checkInLabel);
  const checkOutTime = extractTimeFromLabel(checkOutLabel);

  // Fallback: date range in header "Fri, Jan 22 - Sun, Jan 24"
  const dateRange = extractSmartCardDateRange(card);
  const startDate = checkInDate || dateRange?.startDate || "";
  const endDate = checkOutDate || dateRange?.endDate || "";

  if (!startDate || !endDate) return null;

  const start = parseDateTime(
    checkInTime ? `${startDate}, ${checkInTime}` : startDate,
    inferredYear
  );
  const end = parseDateTime(
    checkOutTime ? `${endDate}, ${checkOutTime}` : endDate,
    inferredYear
  );

  if (!start || !end) return null;

  return {
    start,
    end,
    location: extractHotelAddress(card)
  };
}

function extractTimeFromLabel(label) {
  if (!label) return null;
  const normalized = label.replace(/\u202f/g, " ").replace(/\u00a0/g, " ");
  const m = normalized.match(/(\d{1,2}:\d{2}\s*(?:AM|PM))/i);
  return m ? m[1].replace(/\s+/g, " ").trim() : null;
}

function extractSmartCardDateRange(card) {
  const line = card.querySelector(".s7IPpf");
  const raw = line?.textContent?.trim();
  if (!raw) return null;

  const normalized = raw.replace(/\u202f/g, " ").replace(/\u00a0/g, " ");
  // "Fri, Jan 22 - Sun, Jan 24" (hotel) — not the train "•" format
  if (normalized.includes("•")) return null;

  const m = normalized.match(
    /^(.+?)\s*-\s*(.+)$/
  );
  if (!m) return null;

  return {
    startDate: m[1].trim(),
    endDate: m[2].trim()
  };
}

function extractHotelAddress(card) {
  const root = getCardRoot(card);

  const ariaEl = root.querySelector("[aria-label^='Address']");
  if (ariaEl) {
    const label = ariaEl.getAttribute("aria-label") || "";
    const addr = label.replace(/^Address,\s*/i, "").trim();
    if (addr) return addr;
  }

  const addressRows = root.querySelectorAll(".oRwJhe");
  for (const row of addressRows) {
    if (row.textContent?.trim() === "Address") {
      const value = row.parentElement?.querySelector(".OIzUn");
      if (value?.textContent?.trim()) return value.textContent.trim();
    }
  }

  return null;
}

function extractAriaField(card, prefix) {
  const root = getCardRoot(card);
  const el = root.querySelector(`[aria-label^='${prefix}']`);
  if (!el) return null;
  const label = el.getAttribute("aria-label") || "";
  const value = label.replace(new RegExp(`^${prefix},\\s*`, "i"), "").trim();
  return value || null;
}

function extractTitle(card) {
  const smartTitle = card.querySelector(".b4qJse");
  if (smartTitle?.textContent?.trim()) {
    return smartTitle.textContent.trim();
  }

  const t1 = card.querySelector(".t1");
  if (t1?.textContent?.trim()) return t1.textContent.trim();

  const t2 = card.querySelector(".t2");
  return (t2?.textContent?.trim()) || "Trip";
}

function extractDetails(card) {
  if (isHotelCard(card)) {
    return extractHotelDetails(card);
  }
  return extractTravelDetails(card);
}

function extractHotelDetails(card) {
  const root = getCardRoot(card);
  const lines = [];

  const whenLine = card.querySelector(".s7IPpf");
  if (whenLine?.textContent?.trim()) {
    lines.push(`Stay: ${whenLine.textContent.trim()}`);
  }

  const checkIn = root.querySelector(".Yh56qf .vfbmuc")?.textContent?.trim();
  const checkInDate = root.querySelector(".Yh56qf .HKlhdd")?.textContent?.trim();
  if (checkIn || checkInDate) {
    lines.push(`Check-in: ${[checkInDate, checkIn].filter(Boolean).join(" • ")}`);
  }

  const checkOut = root.querySelector(".AR2uPc .vfbmuc")?.textContent?.trim();
  const checkOutDate = root.querySelector(".AR2uPc .HKlhdd")?.textContent?.trim();
  if (checkOut || checkOutDate) {
    lines.push(`Check-out: ${[checkOutDate, checkOut].filter(Boolean).join(" • ")}`);
  }

  const address = extractHotelAddress(card);
  if (address) lines.push(`Address: ${address}`);

  const conf = extractAriaField(card, "Confirmation number");
  if (conf) lines.push(`Confirmation number: ${conf}`);

  const phone = extractAriaField(card, "Phone");
  if (phone) lines.push(`Phone: ${phone}`);

  return lines.join("\n");
}

function parseTitleCities(title) {
  const cleaned = normalizeSpaces(title || "");
  const m = cleaned.match(/^(.+?)\s+to\s+(.+)$/i);
  if (!m) return null;
  return { from: m[1].trim(), to: m[2].trim() };
}

function extractWhenLineText(card) {
  const root = getCardRoot(card);
  const el = card.querySelector(".s7IPpf") || root.querySelector(".s7IPpf");
  return el?.textContent?.trim() || "";
}

function clocksFromWhenLine(raw) {
  if (!raw) return { depClock: null, arrClock: null };
  const times = Array.from(String(raw).matchAll(/(\d{1,2}:\d{2}\s*(?:AM|PM))/gi)).map(
    m => m[0]
  );
  return {
    depClock: times[0] || null,
    arrClock: times[1] || null
  };
}

function extractReservationNumber(card) {
  const fromCard = extractAriaField(card, "Reservation number");
  if (fromCard) return fromCard;

  const scopes = [
    card.closest(".eJPjde"),
    card.closest("[role='main']"),
    document.querySelector("[role='main']")
  ].filter(Boolean);

  for (const root of scopes) {
    const el = root.querySelector("[aria-label^='Reservation number']");
    if (!el) continue;
    const label = el.getAttribute("aria-label") || "";
    const value = label.replace(/^Reservation number,\s*/i, "").trim();
    if (value) return value;
  }

  const main =
    card.closest("[role='main']") ||
    document.querySelector("[role='main']") ||
    document.body;
  const bodyText = main.querySelector?.(".a3s")?.textContent || main.textContent || "";
  const m = bodyText.match(/Reservation Number\s*[-:]?\s*([A-Z0-9]+)/i);
  return m ? m[1] : null;
}

function extractTravelDetails(card) {
  const whenRaw = extractWhenLineText(card);
  const titleCities = parseTitleCities(extractTitle(card));
  const clocks = clocksFromWhenLine(whenRaw);

  const depCity = extractSmartCardDepartsCity(card) || titleCities?.from || null;
  const arrCity = extractSmartCardArrivesCity(card) || titleCities?.to || null;

  const depTime =
    extractSmartCardDepartsTime(card) ||
    (clocks.depClock ? `Departs at ${clocks.depClock}` : null);
  const arrTime =
    extractSmartCardArrivesTime(card) ||
    (clocks.arrClock ? `Arrives at ${clocks.arrClock}` : null);

  const resNum = extractReservationNumber(card);

  const smartLines = [];
  if (whenRaw) {
    smartLines.push(`When: ${whenRaw}`);
  }
  if (depCity || depTime) {
    smartLines.push(`Departs: ${[depCity, depTime].filter(Boolean).join(" • ")}`);
  }
  if (arrCity || arrTime) {
    smartLines.push(`Arrives: ${[arrCity, arrTime].filter(Boolean).join(" • ")}`);
  }
  if (resNum) smartLines.push(`Reservation number: ${resNum}`);

  if (smartLines.length) return smartLines.join("\n");

  const fields = [
    "Departure time",
    "Arrival time",
    "Duration",
    "Departs",
    "Arrives",
    "Confirmation number",
    "Passenger",
    "Class"
  ];

  const lines = [];
  fields.forEach(label => {
    const value = getFieldValue(card, label);
    if (value) lines.push(`${label}: ${value}`);
  });
  return lines.join("\n");
}

function extractEmailTrainInfo(card, from, to, departure) {
  const root = getCardRoot(card);
  const trainField =
    extractAriaField(card, "Train number") ||
    extractAriaField(card, "Train,") ||
    getFieldValue(card, "Train number") ||
    getFieldValue(card, "Train");
  const cardTrain = extractTrainNumber(trainField, true) || extractTrainNumber(root.textContent);
  const thread = getThreadRoot(card);
  let amtrak = /\bamtrak\b/i.test(root.textContent || "") ||
    Boolean(thread.querySelector('[email$="@amtrak.com"], [email$=".amtrak.com"]'));
  if (amtrak && cardTrain) return { amtrak, train: cardTrain };

  const location = from && to ? `${shortCity(from)} → ${shortCity(to)}`.toLowerCase() : "";
  const trains = new Set();
  for (const body of thread.querySelectorAll(".a3s")) {
    if (!isAmtrakReceiptBody(body)) continue;
    for (const trip of parseAmtrakReceiptTrips(body)) {
      if (!location || trip.location.toLowerCase() !== location) continue;
      const start = parseDateTime(departure, trip.start.getFullYear());
      if (start?.getTime() !== trip.start.getTime()) continue;
      amtrak = true;
      if (trip.train) trains.add(trip.train);
    }
  }
  return { amtrak, train: cardTrain || (trains.size === 1 ? [...trains][0] : null) };
}

function getFieldValue(card, labelText) {
  const root = getCardRoot(card);
  const labels = Array.from(root.querySelectorAll(".vL"));
  for (const label of labels) {
    if (label.textContent.trim() === labelText) {
      const valueEl = label.parentElement.querySelector(".vU");
      if (valueEl) return valueEl.textContent.trim();
    }
  }
  return null;
}

function parseDateTime(text, defaultYear) {
  if (!text) return null;
  const cleaned = text
    .replace(/\u202f/g, " ")
    .replace(/\u00a0/g, " ")
    .trim();

  if (/\d{4}/.test(cleaned)) {
    const d = new Date(cleaned);
    return isNaN(d.getTime()) ? null : d;
  }

  const year =
    typeof defaultYear === "number" && defaultYear >= 1970 && defaultYear <= 2100
      ? defaultYear
      : new Date().getFullYear();

  const d = new Date(`${cleaned}, ${year}`);
  return isNaN(d.getTime()) ? null : d;
}

function inferYearFromEmailContext(card) {
  const root =
    card.closest("[role='main']") ||
    card.closest(".nH") ||
    document.querySelector("[role='main']") ||
    document.body;

  const subject = root.querySelector("h2.hP")?.textContent || "";
  const yFromSubject = extractYear(subject);
  if (yFromSubject) return yFromSubject;

  const bodyText = root.querySelector(".a3s")?.textContent || "";
  const yFromBody = extractYear(bodyText);
  if (yFromBody) return yFromBody;

  return null;
}

function extractYear(text) {
  if (!text) return null;

  // Prefer trip-style dates: "December 20, 2026" or "12/20/2026"
  const monthDayYear = text.match(
    /(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},\s*(20\d{2})/i
  );
  if (monthDayYear) return Number(monthDayYear[1]);

  const slash = text.match(/\b\d{1,2}\/\d{1,2}\/(20\d{2})\b/);
  if (slash) return Number(slash[1]);

  const m = text.match(/\b(20\d{2})\b/);
  return m ? Number(m[1]) : null;
}

function formatForGCal(date) {
  const pad = n => String(n).padStart(2, "0");
  return (
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}` +
    `T${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`
  );
}

function formatForGCalAllDay(date) {
  const pad = n => String(n).padStart(2, "0");
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
}

function openGoogleCalendarEvent({
  title,
  start,
  end,
  location,
  details,
  allDay,
  dateStamp,
  timeZone,
  amtrak,
  train
}) {
  const url = new URL("https://calendar.google.com/calendar/render");
  url.searchParams.set("action", "TEMPLATE");
  url.searchParams.set("text", amtrak ? `j / (amtrak) ${title}` : title);

  if (dateStamp) {
    url.searchParams.set("dates", dateStamp);
  } else if (allDay) {
    // All-day events use exclusive end date (next day)
    const endExclusive = new Date(end.getTime());
    endExclusive.setDate(endExclusive.getDate() + 1);
    url.searchParams.set(
      "dates",
      `${formatForGCalAllDay(start)}/${formatForGCalAllDay(endExclusive)}`
    );
  } else {
    url.searchParams.set(
      "dates",
      `${formatForGCal(start)}/${formatForGCal(end)}`
    );
  }

  if (amtrak) {
    url.searchParams.set("src", AMTRAK_CALENDAR_ID);
    const stations = Object.values(AMTRAK_STATIONS);
    const route = location?.split(" → ");
    if (route?.length === 2 && route.every(station => stations.includes(station))) {
      timeZone = "America/New_York";
    }
  }
  if (timeZone) url.searchParams.set("ctz", timeZone);
  if (location) url.searchParams.set("location", location);
  const description = [
    amtrak ? details?.replace(/[\u00a0\u202f]/g, " ") : details,
    train && `Train: ${train}`
  ].filter(Boolean).join("\n");
  if (description) url.searchParams.set("details", description);

  chrome.runtime.sendMessage({
    type: "open-calendar-event",
    query: url.search
  }).catch(error => console.warn(LOG_PREFIX, "Could not request calendar tab", error));
}

function getThreadRoot(el) {
  return (
    el?.closest?.("[role='main']") ||
    document.querySelector("[role='main']") ||
    document.body
  );
}

function isUnitedThread(el) {
  const root = getThreadRoot(el);
  const text = `${root.querySelector("h2.hP")?.textContent || ""} ${
    root.textContent || ""
  }`;
  return (
    /united\.com/i.test(text) ||
    /united airlines/i.test(text) ||
    /mileageplus/i.test(text) ||
    /flight\.ics/i.test(text)
  );
}

function scanForUnitedFlights() {
  if (document.querySelector("div.mNKakd[data-card-id]")) return;

  const bodies = document.querySelectorAll(".a3s");
  bodies.forEach(body => {
    if (!isUnitedThread(body)) return;

    const host = findReceiptButtonHost(body);
    if (!host || host.querySelector("." + BUTTON_CLASS + "[data-united-flight]")) {
      return;
    }

    const placeholder = createAddButton(async () => {
      const events = await getUnitedEventsForThread(body);
      if (!events.length) {
        alert("Could not parse this United flight.");
        return;
      }
      openGoogleCalendarEvent(events[0]);
    });
    placeholder.setAttribute("data-united-flight", "1");
    host.appendChild(placeholder);

    getUnitedEventsForThread(body)
      .then(events => {
        if (!events.length) {
          placeholder.remove();
          return;
        }
        if (events.length === 1) return;
        placeholder.remove();
        events.forEach((event, i) => {
          const flight = (event.title.match(/Flight\s+([A-Z0-9]+\s+\d+)/i) || [])[1];
          const label = flight
            ? `Add to Calendar (${flight})`
            : `Add to Calendar (${i + 1})`;
          const btn = createAddButton(() => openGoogleCalendarEvent(event), label);
          btn.setAttribute("data-united-flight", "1");
          host.appendChild(btn);
        });
      })
      .catch(e => {
        log("united scan failed", e);
      });
  });
}

const unitedEventCache = new Map();

async function getUnitedEventsForThread(el) {
  const root = getThreadRoot(el);
  const cacheKey =
    root.querySelector("h2.hP")?.textContent ||
    root.querySelector(".a3s")?.innerText?.slice(0, 200) ||
    "united";
  if (unitedEventCache.has(cacheKey)) return unitedEventCache.get(cacheKey);

  const pending = (async () => {
    const fromIcs = await loadUnitedEventsFromIcs(root);
    if (fromIcs.length) return fromIcs;
    return parseUnitedEventsFromEmail(root);
  })();

  unitedEventCache.set(cacheKey, pending);
  try {
    const events = await pending;
    if (events.length) {
      unitedEventCache.set(cacheKey, Promise.resolve(events));
    } else {
      unitedEventCache.delete(cacheKey);
    }
    return events;
  } catch (e) {
    unitedEventCache.delete(cacheKey);
    throw e;
  }
}

function findIcsUrls(root) {
  const urls = [];
  const seen = new Set();

  const add = href => {
    if (!href || seen.has(href)) return;
    seen.add(href);
    urls.push(href);
  };

  root.querySelectorAll("[download_url]").forEach(el => {
    const raw = el.getAttribute("download_url") || "";
    if (!/\.ics\b|text\/calendar|application\/ics/i.test(raw)) return;
    const m = raw.match(/https?:\/\/\S+/);
    if (m) add(m[0]);
  });

  root.querySelectorAll("a[href]").forEach(a => {
    const href = a.href || "";
    const label = `${a.textContent || ""} ${a.getAttribute("download") || ""}`;
    if (/\.ics\b/i.test(label) || (/\.ics\b/i.test(href) && href.includes("view=att"))) {
      add(href);
    }
    if (/view=att/i.test(href) && /\.ics\b/i.test(label)) add(href);
  });

  root.querySelectorAll(".aV3, .aZo").forEach(el => {
    if (!/\.ics\b/i.test(el.textContent || "")) return;
    const a = el.closest("a[href]") || el.parentElement?.querySelector("a[href]");
    if (a?.href) add(a.href);
    const chip = el.closest("[download_url]");
    const raw = chip?.getAttribute("download_url") || "";
    const m = raw.match(/https?:\/\/\S+/);
    if (m) add(m[0]);
  });

  return urls;
}

async function loadUnitedEventsFromIcs(root) {
  const urls = findIcsUrls(root);
  for (const url of urls) {
    try {
      const res = await fetch(url, { credentials: "include" });
      const text = await res.text();
      if (!/BEGIN:VCALENDAR/i.test(text)) continue;
      const events = parseIcsEvents(text);
      if (events.length) {
        log("parsed united ics events", events.length);
        return events;
      }
    } catch (e) {
      log("ics fetch failed", url, e);
    }
  }
  return [];
}

function unfoldIcs(text) {
  return String(text || "")
    .replace(/\r\n/g, "\n")
    .replace(/\n[ \t]/g, "");
}

function unescapeIcs(value) {
  return String(value || "")
    .replace(/\\n/gi, "\n")
    .replace(/\\,/g, ",")
    .replace(/\\;/g, ";")
    .replace(/\\\\/g, "\\");
}

function icsProperty(block, name) {
  const re = new RegExp(`^${name}(;[^:]*)?:(.*)$`, "mi");
  const m = block.match(re);
  if (!m) return null;
  return {
    params: m[1] || "",
    value: unescapeIcs(m[2] || "").trim()
  };
}

function parseIcsDateValue(prop) {
  if (!prop) return null;
  const tz =
    (prop.params.match(/TZID=([^;]+)/i) || [])[1]?.replace(/^"|"$/g, "") || null;
  const raw = prop.value.replace(/\s+/g, "");
  const utc = /Z$/i.test(raw);
  const m = raw.match(
    /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?)?Z?$/
  );
  if (!m) return null;
  const stamp = raw.toUpperCase().replace(/Z$/, utc ? "Z" : "");
  const date = utc
    ? new Date(
        Date.UTC(
          Number(m[1]),
          Number(m[2]) - 1,
          Number(m[3]),
          Number(m[4] || 0),
          Number(m[5] || 0),
          Number(m[6] || 0)
        )
      )
    : new Date(
        Number(m[1]),
        Number(m[2]) - 1,
        Number(m[3]),
        Number(m[4] || 0),
        Number(m[5] || 0),
        Number(m[6] || 0)
      );
  return { stamp, tz, utc, date };
}

function parseIcsEvents(text) {
  const unfolded = unfoldIcs(text);
  const chunks = unfolded.split(/BEGIN:VEVENT/i);
  const events = [];
  for (const chunk of chunks.slice(1)) {
    const block = chunk.split(/END:VEVENT/i)[0];
    const summary = icsProperty(block, "SUMMARY")?.value;
    const location = icsProperty(block, "LOCATION")?.value || "";
    const details = icsProperty(block, "DESCRIPTION")?.value || "";
    const start = parseIcsDateValue(icsProperty(block, "DTSTART"));
    const end = parseIcsDateValue(icsProperty(block, "DTEND"));
    if (!summary || !start || !end) continue;
    events.push({
      title: summary,
      location,
      details,
      start: start.date,
      end: end.date,
      dateStamp: `${start.stamp}/${end.stamp}`,
      timeZone: start.utc ? null : start.tz
    });
  }
  return events;
}

function matchUnitedEventToCard(events, card) {
  if (!events?.length) return null;
  if (events.length === 1) return events[0];
  const title = extractTitle(card) || "";
  const when = extractWhenLineText(card) || "";
  const hay = normalizeSpaces(`${title} ${when}`).toLowerCase();
  return (
    events.find(event => {
      const codes = (event.title.match(/\b[A-Z]{3}\b/g) || []).map(c =>
        c.toLowerCase()
      );
      const cities = parseTitleCities(title);
      if (cities?.from && event.title.toLowerCase().includes(cities.from.toLowerCase())) {
        return true;
      }
      return codes.some(code => hay.includes(code));
    }) || events[0]
  );
}

function parseUnitedEventsFromEmail(root) {
  const bodies = Array.from(root.querySelectorAll(".a3s"));
  const html = bodies.map(b => b.innerHTML || "").join("\n");
  const text = normalizeSpaces(
    bodies.map(b => b.innerText || b.textContent || "").join("\n") ||
      root.innerText ||
      ""
  );
  if (!text) return [];

  const confirmation =
    (text.match(/Confirmation(?:\s+number)?\s*[:#]?\s*([A-Z0-9]{5,8})/i) ||
      [])[1] ||
    (text.match(/\birPNR=([A-Z0-9]{5,8})/i) || [])[1] ||
    "";

  const manageUrl = extractUnitedManageUrl(root, html);
  const checkInUrl = extractUnitedCheckInUrl(html, text, confirmation);
  const travelers = extractUnitedTravelers(text);
  const fareClass =
    (text.match(/Fare(?:\s+class)?\s*[:.]?\s*([A-Za-z][A-Za-z ]{0,40}?)(?:\s+Meal|\s+Travelers|$)/i) ||
      [])[1]?.trim() || "Economy";
  const meal =
    (text.match(/Meal\s*[:.]?\s*(.+?)(?:\s+Travelers|\s+This information|$)/i) ||
      [])[1]?.trim() || "Check with operating airline";

  const flights = extractUnitedFlightSegments(text, html);
  if (!flights.length) return [];

  return flights.map(flight =>
    buildUnitedCalendarEvent({
      ...flight,
      confirmation,
      manageUrl,
      checkInUrl,
      travelers,
      fareClass,
      meal
    })
  );
}

function extractUnitedManageUrl(root, html) {
  const anchors = Array.from(root.querySelectorAll("a[href]"));
  const fromA = anchors
    .map(a => a.href)
    .find(href => /manageRes|tripDetails|view.?trip/i.test(href || ""));
  if (fromA) return fromA.replace(/^https:\/\/www\.google\.com\/url\?q=/, "").split("&")[0];
  const m = String(html || "").match(
    /https?:\/\/(?:www\.)?united\.com\/[^"'\\\s]+manageRes[^"'\\\s]*/i
  );
  return m ? decodeHtml(m[0]) : "";
}

function extractUnitedCheckInUrl(html, text, confirmation) {
  const m = `${html} ${text}`.match(
    /https?:\/\/(?:www\.)?united\.com\/travel\/checkin\/[^"'\\\s]+/i
  );
  if (m) return decodeHtml(m[0]);
  const lastName = (extractUnitedTravelers(text).split(/\s+/).pop() || "").replace(
    /[^A-Za-z]/g,
    ""
  );
  if (!confirmation) return "";
  const url = new URL("https://www.united.com/travel/checkin/quickstart.aspx");
  url.searchParams.set("irPNR", confirmation);
  if (lastName) url.searchParams.set("LastName", lastName.toUpperCase());
  url.searchParams.set("LangCode", "en-us");
  return url.toString();
}

function extractUnitedTravelers(text) {
  const m = text.match(/Travelers?\s*[:.]?\s*([A-Z][A-Z '.-]+)/i);
  return m ? normalizeSpaces(m[1]).toUpperCase() : "";
}

function decodeHtml(s) {
  return String(s || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)));
}

function extractUnitedFlightSegments(text, html) {
  const combined = normalizeSpaces(`${text} ${decodeHtml(html || "")}`);
  const segments = [];

  const detailed = [
    ...combined.matchAll(
      /Flight\s*:\s*([A-Z]{2})\s*(\d{1,4})\s+([A-Za-z][A-Za-z0-9 ./-]*?)\s+Depart\s*:\s*([A-Z]{3})\s*-\s*(.+?)\s+on\s+(.+?)\s+at\s+(\d{1,2}:\d{2}\s*(?:AM|PM)?)\s+Arrive\s*:\s*([A-Z]{3})\s*-\s*(.+?)\s+on\s+(.+?)\s+at\s+(\d{1,2}:\d{2}\s*(?:AM|PM)?)/gi
    )
  ];
  for (const m of detailed) {
    segments.push({
      marketingCarrier: m[1].toUpperCase(),
      flightNumber: m[2],
      airlineName: normalizeSpaces(m[3]),
      fromCode: m[4].toUpperCase(),
      fromCity: cleanUnitedCity(m[5]),
      departWhen: m[6],
      departClock: m[7],
      toCode: m[8].toUpperCase(),
      toCity: cleanUnitedCity(m[9]),
      arriveWhen: m[10],
      arriveClock: m[11]
    });
  }
  if (segments.length) return segments;

  const titleStyle = [
    ...combined.matchAll(
      /United Airlines Flight\s+([A-Z]{2})\s*(\d{1,4})\s+([A-Z]{3})\s+to\s+([A-Z]{3})\s+at\s+(\d{1,2}:\d{2}\s*(?:AM|PM)?)\s*-\s*(\d{1,2}:\d{2}\s*(?:AM|PM)?)/gi
    )
  ];
  for (const m of titleStyle) {
    const loc = combined.match(
      new RegExp(
        `Departing\\s+(.+?)\\s+\\(${m[3]}\\s*-\\s*([^)]+)\\)`,
        "i"
      )
    );
    segments.push({
      marketingCarrier: m[1].toUpperCase(),
      flightNumber: m[2],
      airlineName: inferUnitedAirlineName(combined, m[1]),
      fromCode: m[3].toUpperCase(),
      fromCity: loc ? loc[1] : m[3].toUpperCase(),
      fromAirport: loc ? loc[2] : "",
      departClock: m[5],
      toCode: m[4].toUpperCase(),
      toCity: "",
      arriveClock: m[6],
      departWhen: combined.match(
        /(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat),?\s+[A-Za-z]{3}\s+\d{1,2},?\s+20\d{2}/
      )?.[0]
    });
  }
  if (segments.length) return segments;

  const loose = [
    ...combined.matchAll(
      /\b([A-Z]{2})\s*(\d{2,4})\b(?:\s+(?:operated by|[-–])\s+([^,]+?))?\s+.*?([A-Z]{3}).{0,40}?to.{0,40}?([A-Z]{3})/gi
    )
  ];
  for (const m of loose) {
    if (!/OS|UA|LH|LX|SN|AC|NH|NZ|TK|TP|SK|LO|AV|CM|OU|MS/.test(m[1]) &&
        !/united|austrian|lufthansa|swiss/i.test(combined)) {
      continue;
    }
    const times = [
      ...combined.matchAll(/(\d{1,2}:\d{2}\s*(?:AM|PM))/gi)
    ].map(x => x[1]);
    const date =
      combined.match(
        /(?:Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday),?\s+(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2},?\s+20\d{2}/i
      )?.[0] ||
      combined.match(
        /(?:Sun|Mon|Tue|Wed|Thu|Fri|Sat),?\s+[A-Za-z]{3}\s+\d{1,2},?\s+20\d{2}/
      )?.[0];
    segments.push({
      marketingCarrier: m[1].toUpperCase(),
      flightNumber: m[2],
      airlineName: normalizeSpaces(m[3] || inferUnitedAirlineName(combined, m[1])),
      fromCode: m[4].toUpperCase(),
      toCode: m[5].toUpperCase(),
      fromCity: cityFromIataHint(combined, m[4]),
      toCity: cityFromIataHint(combined, m[5]),
      departWhen: date,
      arriveWhen: date,
      departClock: times[0],
      arriveClock: times[1]
    });
  }

  const uniq = [];
  const seen = new Set();
  for (const seg of segments) {
    const key = `${seg.marketingCarrier}${seg.flightNumber}|${seg.fromCode}|${seg.toCode}|${seg.departClock}`;
    if (seen.has(key)) continue;
    seen.add(key);
    uniq.push(seg);
  }
  return uniq;
}

function inferUnitedAirlineName(text, carrier) {
  if (/austrian/i.test(text) || carrier === "OS") return "Austrian Airlines";
  if (/lufthansa/i.test(text) || carrier === "LH") return "Lufthansa";
  if (/swiss/i.test(text) || carrier === "LX") return "SWISS";
  return "United Airlines";
}

function cleanUnitedCity(raw) {
  return normalizeSpaces(raw || "")
    .replace(/\s+on\s+(Sun|Mon|Tue|Wed|Thu|Fri|Sat).*$/i, "")
    .replace(/\s+\(.*$/, "");
}

function cityFromIataHint(text, code) {
  const re = new RegExp(
    `([A-Za-z .'-]+?,\\s*[A-Z]{2})\\s*\\(${code}(?:\\s*-\\s*[^)]+)?\\)|${code}\\s*-\\s*([A-Za-z .'-]+)`,
    "i"
  );
  const m = text.match(re);
  return normalizeSpaces(m?.[1] || m?.[2] || "");
}

function formatUnitedClock(clock, date) {
  const raw = normalizeSpaces(clock || "");
  const m = raw.match(/(\d{1,2}):(\d{2})\s*([AP]M)?/i);
  if (m) {
    let hour = Number(m[1]);
    const min = m[2];
    let ap = (m[3] || "").toUpperCase();
    if (!ap && date) ap = date.getHours() >= 12 ? "PM" : "AM";
    if (!ap) ap = hour >= 12 ? "PM" : "AM";
    if (hour <= 12 && ap && date) {
      hour = date.getHours();
    }
    if (hour > 12) {
      return `${hour}:${min} ${ap || (hour >= 12 ? "PM" : "AM")}`;
    }
    if (hour === 12) return `12:${min} ${ap || "PM"}`;
    // Keep United's 24h+AM/PM style when we know the 24h hour
    if (date) {
      const h24 = date.getHours();
      return `${h24}:${min} ${h24 >= 12 ? "PM" : "AM"}`;
    }
    return `${hour}:${min} ${ap}`;
  }
  if (date) {
    const h = date.getHours();
    const min = String(date.getMinutes()).padStart(2, "0");
    return `${h}:${min} ${h >= 12 ? "PM" : "AM"}`;
  }
  return raw;
}

function formatUnitedDescDate(date) {
  if (!date || isNaN(date.getTime())) return "";
  const days = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec"
  ];
  return `${days[date.getDay()]}, ${months[date.getMonth()]} ${String(
    date.getDate()
  ).padStart(2, "0")} ${date.getFullYear()}`;
}

function parseUnitedWhen(dateText, clock, yearHint) {
  const datePart = normalizeSpaces(dateText || "");
  const timePart = normalizeSpaces(clock || "");
  if (!datePart && !timePart) return null;
  let time = timePart;
  const hm = time.match(/(\d{1,2}):(\d{2})(?:\s*([AP]M))?/i);
  if (hm && Number(hm[1]) > 12) {
    time = `${hm[1]}:${hm[2]}`;
  }
  return (
    parseDateTime(datePart && time ? `${datePart} ${time}` : datePart || time, yearHint) ||
    parseDateTime(time ? `${datePart}, ${time}` : datePart, yearHint)
  );
}

function buildUnitedCalendarEvent(flight) {
  const yearHint =
    extractYear(flight.departWhen || "") || extractYear(flight.arriveWhen || "") || null;
  const start =
    parseUnitedWhen(flight.departWhen, flight.departClock, yearHint) ||
    parseUnitedWhen(flight.arriveWhen, flight.departClock, yearHint);
  const end =
    parseUnitedWhen(flight.arriveWhen || flight.departWhen, flight.arriveClock, yearHint) ||
    (start ? new Date(start.getTime() + 2 * 60 * 60 * 1000) : null);

  if (start && end && end.getTime() <= start.getTime()) {
    end.setTime(end.getTime() + 24 * 60 * 60 * 1000);
  }

  const depClock = formatUnitedClock(flight.departClock, start);
  const arrClock = formatUnitedClock(flight.arriveClock, end);
  const flightId = `${flight.marketingCarrier} ${flight.flightNumber}`;
  const airline = flight.airlineName || "United Airlines";
  const fromCity = flight.fromCity || flight.fromCode;
  const toCity = flight.toCity || flight.toCode;
  const fromAirport = flight.fromAirport ? ` - ${flight.fromAirport}` : "";
  const location = flight.location
    ? flight.location
    : `Departing ${fromCity}${flight.fromCode ? ` (${flight.fromCode}${fromAirport})` : ""}`;

  const depDateLabel =
    formatUnitedDescDate(start) || normalizeSpaces(flight.departWhen || "");
  const arrDateLabel =
    formatUnitedDescDate(end) || normalizeSpaces(flight.arriveWhen || depDateLabel);

  const details = [
    "United Airlines Flight Information calendar attachment. Drag and drop the file to your calendar.",
    "",
    flight.confirmation ? `Confirmation number: ${flight.confirmation}` : null,
    flight.manageUrl ? "View trip details" : null,
    flight.manageUrl || null,
    "",
    `Flight: ${flightId} ${airline}`,
    `Depart: ${flight.fromCode}${fromCity && fromCity !== flight.fromCode ? ` - ${fromCity}` : ""} on ${depDateLabel} at ${depClock}`,
    `Arrive: ${flight.toCode}${toCity && toCity !== flight.toCode ? ` - ${toCity}` : ""} on ${arrDateLabel} at ${arrClock}`,
    `Fare class: ${flight.fareClass || "Economy"}`,
    `Meal: ${flight.meal || "Check with operating airline"}`,
    flight.travelers ? `Travelers: ${flight.travelers}` : null,
    "",
    "This information is subject to change. Sign in to your MileagePlus account at united.com to view your up-to-date itinerary.",
    "",
    "_______________________________",
    "Check in with United beginning 24 hours before your flight:",
    flight.checkInUrl || ""
  ]
    .filter(line => line !== null)
    .join("\n");

  return {
    title: `United Airlines Flight ${flightId} ${flight.fromCode} to ${flight.toCode} at ${depClock} - ${arrClock} (local time)`,
    location,
    details,
    start,
    end,
    dateStamp:
      start && end ? `${formatForGCal(start)}/${formatForGCal(end)}` : null
  };
}

/**
 * Hilton (and similar) confirmation emails include:
 * "If you wish to cancel, please do by 11:59 p.m. on Nov-24-2026, ..."
 * Place an Add to Calendar button near that text for an all-day deadline event.
 */
function scanForHotelCancellationDeadlines() {
  const bodies = document.querySelectorAll(".a3s");
  bodies.forEach(body => {
    if (body.querySelector("." + BUTTON_CLASS + "[data-cancel-deadline]")) return;

    const deadline = parseHotelCancellationDeadline(body);
    if (!deadline) return;

    const host = findCancellationDeadlineHost(body, deadline.matchText);
    if (!host || host.querySelector("." + BUTTON_CLASS + "[data-cancel-deadline]")) {
      return;
    }

    log("found hotel cancellation deadline", deadline);

    const btn = createAddButton(() => {
      openGoogleCalendarEvent({
        title: `DEADLINE TO CANCEL HOTEL - ${deadline.confirmation}`,
        start: deadline.date,
        end: deadline.date,
        allDay: true,
        details: [
          `Cancel by: ${deadline.timeLabel}`,
          deadline.confirmation
            ? `Confirmation number: ${deadline.confirmation}`
            : null,
          deadline.rawLine || null
        ]
          .filter(Boolean)
          .join("\n")
      });
    }, "Add Cancel Deadline");
    btn.setAttribute("data-cancel-deadline", "1");
    btn.style.marginLeft = "8px";
    btn.style.marginTop = "4px";
    btn.style.display = "inline-block";

    host.appendChild(btn);
  });
}

function parseHotelCancellationDeadline(body) {
  const text = normalizeSpaces(body.innerText || body.textContent || "");

  // "If you wish to cancel, please do by 11:59 p.m. on Nov-24-2026" (Hilton)
  const m = text.match(
    /If you wish to cancel[^.]*?\bdo by\s+(\d{1,2}:\d{2}\s*[ap]\.?m\.?)\s+on\s+([A-Za-z]{3,9}-\d{1,2}-\d{4})/i
  );
  if (!m) return null;

  const timeLabel = normalizeSpaces(m[1]).replace(/\./g, "");
  const dateRaw = m[2]; // Nov-24-2026
  const deadlineDate = parseHiltonDeadlineDate(dateRaw);
  if (!deadlineDate) return null;

  // Reminder fires the day before the stated cancel-by date
  const date = new Date(deadlineDate.getTime());
  date.setDate(date.getDate() - 1);

  const confirmation =
    extractConfirmationFromBody(body) ||
    extractConfirmationFromNearbyCard(body) ||
    "UNKNOWN";

  // Reconstruct a readable match snippet for host lookup
  const matchText = `do by ${m[1]} on ${m[2]}`;

  return {
    date,
    timeLabel: normalizeClockLabel(timeLabel),
    confirmation,
    matchText,
    rawLine: normalizeSpaces(m[0])
  };
}

function parseHiltonDeadlineDate(raw) {
  // "Nov-24-2026" or "November-24-2026"
  const cleaned = String(raw || "").replace(/-/g, " ").trim();
  const d = new Date(cleaned);
  return isNaN(d.getTime()) ? null : d;
}

function normalizeClockLabel(timeLabel) {
  const cleaned = normalizeSpaces(timeLabel)
    .replace(/\./g, "")
    .replace(/\s+/g, " ");
  const m = cleaned.match(/(\d{1,2}):(\d{2})\s*([ap]m)/i);
  if (!m) return cleaned.toUpperCase();
  return `${Number(m[1])}:${m[2]} ${m[3].toUpperCase()}`;
}

function extractConfirmationFromBody(body) {
  const text = normalizeSpaces(body.innerText || body.textContent || "");
  const patterns = [
    /Confirmation\s*#\s*([A-Z0-9]+)/i,
    /Confirmation\s*(?:number|no\.?|#)\s*[:.]?\s*([A-Z0-9]+)/i
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m?.[1]) return m[1];
  }

  // Hilton often wraps the number in a tel: link next to "Confirmation #"
  const confLabel = Array.from(body.querySelectorAll("p, td, span, strong")).find(
    el => /Confirmation\s*#/i.test(el.textContent || "")
  );
  if (confLabel) {
    const tel = confLabel.querySelector('a[href^="tel:"]');
    if (tel) {
      const num = (tel.textContent || "").replace(/\D/g, "");
      if (num) return num;
    }
    const m = normalizeSpaces(confLabel.textContent || "").match(
      /Confirmation\s*#\s*([A-Z0-9]+)/i
    );
    if (m?.[1]) return m[1];
  }

  return null;
}

function extractConfirmationFromNearbyCard(body) {
  const main = body.closest("[role='main']") || document;
  const card = main.querySelector("div.mNKakd[data-card-id]");
  if (!card) return null;
  return extractAriaField(card, "Confirmation number");
}

function findCancellationDeadlineHost(body, matchText) {
  // Prefer the <li> (or other block) that contains the cancel-by sentence
  const candidates = body.querySelectorAll("li, p, td, span, div");
  let best = null;
  let bestLen = Infinity;

  const needle = normalizeSpaces(matchText).toLowerCase();
  for (const el of candidates) {
    const t = normalizeSpaces(el.textContent || "").toLowerCase();
    if (!t.includes(needle)) continue;
    // Prefer the tightest element that still contains the phrase
    if (t.length < bestLen) {
      best = el;
      bestLen = t.length;
    }
  }

  if (best) return best;

  // Fallback: Rate Rules / Cancellation Policy heading area
  const headings = Array.from(body.querySelectorAll("h1, h2, h3, p, td"));
  for (const h of headings) {
    if (/cancellation policy/i.test(h.textContent || "")) {
      return h.parentElement || h;
    }
  }

  return body;
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", startScanner);
} else {
  startScanner();
}

function debounce(fn, waitMs) {
  let t = null;
  return (...args) => {
    if (t) clearTimeout(t);
    t = setTimeout(() => fn(...args), waitMs);
  };
}

function extractSmartCardWhen(card) {
  const root = getCardRoot(card);
  const line = card.querySelector(".s7IPpf") || root.querySelector(".s7IPpf");
  const raw = line?.textContent?.trim();
  const fromHeader = raw ? parseSmartWhenLine(raw) : null;
  if (fromHeader) return fromHeader;

  return extractSmartCardWhenFromExpanded(card);
}

/**
 * Same-day: "Sat, Dec 26 • 5:55 AM - 9:01 AM"
 * Overnight / multi-day: "Sun, Dec 27 • 9:25 PM - Mon, Dec 28 • 12:26 AM"
 */
function parseSmartWhenLine(raw) {
  const normalized = normalizeSpaces(raw);
  if (!normalized.includes("•")) return null;

  const overnight = normalized.match(
    /^(.+?)\s*•\s*(\d{1,2}:\d{2}\s*(?:AM|PM))\s*-\s*(.+?)\s*•\s*(\d{1,2}:\d{2}\s*(?:AM|PM))$/i
  );
  if (overnight) {
    return {
      startText: `${overnight[1]}, ${overnight[2]}`,
      endText: `${overnight[3]}, ${overnight[4]}`
    };
  }

  const sameDay = normalized.match(
    /^(.+?)\s*•\s*(\d{1,2}:\d{2}\s*(?:AM|PM))\s*-\s*(\d{1,2}:\d{2}\s*(?:AM|PM))$/i
  );
  if (!sameDay) return null;

  return {
    startText: `${sameDay[1]}, ${sameDay[2]}`,
    endText: `${sameDay[1]}, ${sameDay[3]}`
  };
}

/** Expanded card: "Departs at 9:25 PM" / "Arrives at 12:26 AM" plus dates from the when line. */
function extractSmartCardWhenFromExpanded(card) {
  const root = getCardRoot(card);
  const line = (card.querySelector(".s7IPpf") || root.querySelector(".s7IPpf"))
    ?.textContent;
  const depTime = extractTimeFromLabel(extractSmartCardDepartsTime(card) || "");
  const arrTime = extractTimeFromLabel(extractSmartCardArrivesTime(card) || "");
  if (!line || !depTime || !arrTime) return null;

  const dates = Array.from(
    normalizeSpaces(line).matchAll(/[A-Za-z]{3},\s+[A-Za-z]{3}\s+\d{1,2}/g)
  ).map(m => m[0]);
  if (!dates.length) return null;

  return {
    startText: `${dates[0]}, ${depTime}`,
    endText: `${dates[1] || dates[0]}, ${arrTime}`
  };
}

function rollEndAfterStart(start, end) {
  const rolled = new Date(end.getTime());
  const crossesNewYear =
    start.getMonth() === 11 && rolled.getMonth() === 0;
  if (crossesNewYear) {
    rolled.setFullYear(start.getFullYear() + 1);
    return rolled;
  }
  return new Date(end.getTime() + 24 * 60 * 60 * 1000);
}

function extractSmartCardDepartsCity(card) {
  const root = getCardRoot(card);
  const cities = root.querySelectorAll(".ZZQPvb .vfbmuc");
  const first = cities?.[0]?.textContent?.trim() || "";
  if (/check-?in/i.test(first)) return null;
  return first || null;
}

function extractSmartCardArrivesCity(card) {
  const root = getCardRoot(card);
  const cities = root.querySelectorAll(".ZZQPvb .vfbmuc");
  const second = cities?.[1]?.textContent?.trim() || "";
  if (/check-?out/i.test(second)) return null;
  return second || null;
}

function extractSmartCardDepartsTime(card) {
  const root = getCardRoot(card);
  return root.querySelector(".ZZQPvb .HKlhdd")?.textContent?.trim() || null;
}

function extractSmartCardArrivesTime(card) {
  const root = getCardRoot(card);
  const els = root.querySelectorAll(".ZZQPvb .HKlhdd");
  return els?.[1]?.textContent?.trim() || null;
}
