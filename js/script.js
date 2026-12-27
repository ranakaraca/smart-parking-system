const svgNS = "http://www.w3.org/2000/svg";
let penaltyPerHour = 60; // Refreshed from the backend tariff endpoint.

const rows = [
    { id: "top-spaces", prefix: "A", count: 27, startX: 174, startY: 264, w: 38, h: 64, stepX: 39.8 },
    { id: "diagonal-spaces", prefix: "B", count: 8, startX: 185, startY: 380, h: 62, stepX: 48.5, angle: -42 },
    { id: "bottom-spaces", prefix: "C", count: 26, startX: 252, startY: 530, w: 36, h: 62, stepX: 38.5 }
];

// Park yerleri ve üzerlerindeki QR kodlar aynı P01 .. P61 kodunu kullanır. / Each parking space and its QR code use the same P01 .. P61 identifier.
function getAllSpotsOrdered() {
    const list = [];
    rows.forEach(row => {
        for (let i = 0; i < row.count; i++) {
            const num = String(i + 1).padStart(2, "0");
            const spotId = `P${String(list.length + 1).padStart(2, "0")}`;
            const qrId = spotId;
            const legacySpotId = `${row.prefix}${num}`;
            const legacyQrId = `Q${String(list.length + 1).padStart(2, "0")}`;
            list.push({ spotId, qrId, legacySpotId, legacyQrId, row, index: i });
        }
    });
    return list;
}

const ALL_SPOTS = getAllSpotsOrdered();
const QR_TO_SPOT = Object.fromEntries(ALL_SPOTS.map(s => [s.qrId, s.spotId]));
const SPOT_TO_QR = Object.fromEntries(ALL_SPOTS.map(s => [s.spotId, s.qrId]));
const LEGACY_SPOT_TO_ID = Object.fromEntries(ALL_SPOTS.map(s => [s.legacySpotId, s.spotId]));
const LEGACY_QR_TO_SPOT = Object.fromEntries(ALL_SPOTS.map(s => [s.legacyQrId, s.spotId]));
const FIXED_ACCESSIBLE_SPOT_IDS = new Set(["P37", "P38"]);


let currentRole = null; // "customer" | "host" / Current role: customer or host
let hostToken = null;
let customerToken = getStoredCustomerToken();
let activeQrId = null;
let activeSpotId = null;
let activePlate = "";
let customerAuthenticated = false;
let pendingQrCode = null;
let qrScanStream = null;
let qrScanAnimationFrame = null;
let qrScanLastFrame = 0;
let selectedDurationMins = 60;
let selectedDurationPrice = 50;
let selectedMapSpotId = null;
let parkingState = {};
let activeSession = null;
let currentReservation = null;
let customerHistory = [];
let customerFines = [];
let customerProfile = { firstName: "", lastName: "", email: "", paymentMethod: "card", plate: "" };
let vehicleRegistry = [];
let supportRequests = [];
let parkingPrices = { 60: 50, 120: 90, 240: 160, 720: 250 };
let exitCheckResult = null;

// Parking, account, session and admin data are loaded from the backend.
console.info("Smart Parking frontend: API integration build 20261212");
async function loadParkingStateFromBackend() {
    try {
        const token = currentRole === "host" ? hostToken : customerToken;
        const data = await getSpots(token);
        if (!Array.isArray(data?.spots) || data.spots.length !== ALL_SPOTS.length) {
            throw new Error("Backend returned an unexpected parking spot list.");
        }

        const nextState = {};
        data.spots.forEach(spot => {
            if (!SPOT_TO_QR[spot.id]) return;
            nextState[spot.id] = {
                qrId: spot.id,
                status: spot.status,
                accessible: Boolean(spot.accessible),
                solarPowered: Boolean(spot.solarPowered),
                updatedAt: spot.updatedAt,
                plate: spot.plate || "",
                entryTimestamp: spot.entryTimestamp ?? null,
                paidMinutes: spot.paidMinutes ?? null,
                reservedBy: spot.reservedBy || ""
            };
        });

        if (Object.keys(nextState).length !== ALL_SPOTS.length) {
            throw new Error("Backend did not return all 61 parking spots.");
        }

        // Host her zaman yalnızca backend'in durumunu görür. / The host always sees only the backend's state.
        const isHost = currentRole === "host";
        if (!isHost && activeSession?.spotId && nextState[activeSession.spotId]?.status === "occupied") {
            // Oturumun kendi "Active" durumu, yerin "occupied" durumunu ezmesin; yoksa araba çizilmez.
            // The session's own "Active" status must not replace the spot's "occupied" status, or the car is not drawn.
            nextState[activeSession.spotId] = {
                ...nextState[activeSession.spotId],
                ...activeSession,
                status: "occupied"
            };
        }
        if (!isHost && currentReservation?.active && currentReservation.spotId && nextState[currentReservation.spotId]) {
            nextState[currentReservation.spotId] = {
                ...nextState[currentReservation.spotId],
                reservedBy: activePlate
            };
        }
        parkingState = nextState;
        renderMap();
        if (selectedMapSpotId) updateDetailPanel(selectedMapSpotId);
        return true;
    } catch (error) {
        console.error("Parking data could not be loaded from backend:", error);
        parkingState = {};
        renderMap();
        document.getElementById("detail-title").textContent = "Parking data unavailable";
        document.getElementById("detail-desc").textContent =
            "Could not load parking statuses from the backend. Please check the API connection and refresh the page.";
        return false;
    }
}

async function refreshCustomerData() {
    if (!customerToken) throw new Error("Customer session is missing. Please sign in again.");

    const [activeResult, reservationResult, finesResult, historyResult, supportResult] = await Promise.all([
        getActiveParking(customerToken),
        getCurrentReservation(customerToken),
        getCustomerFines(customerToken),
        getParkingHistory(customerToken),
        getSupportRequests(customerToken)
    ]);
    activeSession = activeResult?.active ? activeResult.session : null;
    currentReservation = reservationResult?.active ? reservationResult : null;
    customerFines = Array.isArray(finesResult?.fines) ? finesResult.fines : [];
    customerHistory = Array.isArray(historyResult?.items) ? historyResult.items : [];
    supportRequests = Array.isArray(supportResult?.requests) ? supportResult.requests : [];
    await loadParkingStateFromBackend();
    updateCustomerDashboard();
}

async function refreshHostAdminData() {
    if (!hostToken) throw new Error("Host session is missing. Please sign in again.");
    const [vehicleResult, supportResult] = await Promise.all([
        getHostVehicles(hostToken),
        getSupportRequests(hostToken)
    ]);
    vehicleRegistry = Array.isArray(vehicleResult?.vehicles) ? vehicleResult.vehicles : [];
    supportRequests = Array.isArray(supportResult?.requests) ? supportResult.requests : [];
    renderAdminVehicleList();
    renderSupportRequests();
}

async function loadPricingFromBackend() {
    const result = await getPricing();
    const nextPrices = {};
    (result?.prices || []).forEach(item => {
        const minutes = Number(item.minutes);
        const price = Number(item.price);
        if (Number.isFinite(minutes) && Number.isFinite(price)) nextPrices[minutes] = price;
    });
    if (Object.keys(nextPrices).length) parkingPrices = nextPrices;
    if (Number.isFinite(Number(result?.penaltyPerHour))) penaltyPerHour = Number(result.penaltyPerHour);

    document.querySelectorAll(".dur-btn").forEach(button => {
        const price = parkingPrices[Number(button.dataset.minutes)];
        if (price === undefined) return;
        button.dataset.price = String(price);
        const priceElement = button.querySelector("span");
        if (priceElement) priceElement.textContent = formatCurrency(price);
    });
    selectedDurationPrice = parkingPrices[selectedDurationMins] ?? selectedDurationPrice;
    document.getElementById("pay-total-price").textContent = formatCurrency(selectedDurationPrice);
}

async function restoreCustomerSession() {
    if (!customerToken) return false;
    try {
        customerProfile = await getCustomerProfile(customerToken);
        activePlate = (customerProfile.plate || "").trim().toUpperCase();
        customerAuthenticated = true;
        await refreshCustomerData();
        return true;
    } catch (error) {
        if (error.status === 401) {
            storeCustomerToken(null);
            customerAuthenticated = false;
            activePlate = "";
            activeSession = null;
            currentReservation = null;
        }
        throw error;
    }
}

function getTimestampValue(value) {
    if (typeof value === "number") return value;
    const parsed = Date.parse(value || "");
    return Number.isFinite(parsed) ? parsed : 0;
}

function getBottomCurve(index) {
    const t = index / 25;
    const y = 524 - (100 * Math.pow(t, 0.88));
    const angle = -7.5 * (1 - t * 0.45);
    return { y, angle };
}

function getZoneName(spotId) {
    const map = {
        A: "North Row (Building Side)",
        B: "Middle Diagonal Row",
        C: "South Row (Roadside)"
    };
    const spot = ALL_SPOTS.find(item => item.spotId === spotId);
    return map[spot?.row.prefix || spotId[0]] || "General Area";
}

function formatTime(ts) {
    if (!ts) return "—";
    return new Date(ts).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

function getIstanbulDateTimeLocalValue(date = new Date()) {
    const parts = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Europe/Istanbul",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23"
    }).formatToParts(date);
    const part = type => parts.find(item => item.type === type)?.value || "00";
    return `${part("year")}-${part("month")}-${part("day")}T${part("hour")}:${part("minute")}`;
}

function parseIstanbulDateTimeLocal(value) {
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value || "")) return NaN;
    return Date.parse(`${value}:00+03:00`);
}

function resolveQrSpot(rawCode) {
    let code = String(rawCode || "").trim();
    const queryMatch = code.match(/[?&]qr=([^&#]+)/i);
    if (queryMatch) {
        try {
            code = decodeURIComponent(queryMatch[1]);
        } catch {
            code = queryMatch[1];
        }
    } else {
        try {
            const url = new URL(code);
            const pathSpotMatch = url.pathname.match(/\/(?:spot\/)?([PQ]\d{1,3})\/?$/i);
            code = url.searchParams.get("qr") || pathSpotMatch?.[1] || code;
        } catch {
            // QR içeriği düz park yeri kodu da olabilir. / QR payloads may be plain spot IDs rather than URLs.
        }
    }

    code = code.trim().toUpperCase();
    const legacyMatch = code.match(/^Q0*(\d{1,3})$/);
    const legacyCode = legacyMatch
        ? `Q${String(Number(legacyMatch[1])).padStart(2, "0")}`
        : "";
    if (LEGACY_QR_TO_SPOT[legacyCode]) {
        const spotId = LEGACY_QR_TO_SPOT[legacyCode];
        return { spotId, qrId: SPOT_TO_QR[spotId] };
    }

    const spotMatch = code.match(/^P?0*(\d{1,3})$/);
    if (!spotMatch || Number(spotMatch[1]) < 1) return null;
    const qrId = `P${String(Number(spotMatch[1])).padStart(2, "0")}`;
    const spotId = QR_TO_SPOT[qrId];
    return spotId ? { spotId, qrId } : null;
}

function getPaymentMethodLabel(method = customerProfile.paymentMethod) {
    return method === "cash" ? "Cash (pay at the host desk)" : "Credit / Debit Card (demo record only)";
}

function formatDateTime(ts) {
    if (!ts) return "—";
    return new Date(ts).toLocaleString("en-GB", {
        day: "2-digit",
        month: "2-digit",
        year: "numeric",
        hour: "2-digit",
        minute: "2-digit"
    });
}

function getCustomerParking() {
    return activeSession?.spotId ? [activeSession.spotId, activeSession] : null;
}

function getCustomerReservation() {
    return currentReservation?.active && currentReservation.spotId
        ? [currentReservation.spotId, currentReservation]
        : null;
}

function getExpiryTimestamp(info) {
    if (Number(info.paidMinutes) === 0) return null;
    return info.expireTimestamp || (info.entryTimestamp || Date.now()) + (info.paidMinutes || 60) * 60000;
}

function formatRemainingTime(milliseconds) {
    if (milliseconds <= 0) return "Time expired";
    const totalSeconds = Math.ceil(milliseconds / 1000);
    const hours = Math.floor(totalSeconds / 3600);
    const minutes = Math.floor((totalSeconds % 3600) / 60);
    const seconds = totalSeconds % 60;
    if (hours > 0) return `${hours} hr ${minutes} min`;
    return `${minutes} min ${seconds} sec`;
}

function formatCurrency(amount) {
    return `₺${Number(amount).toFixed(2)}`;
}

function createCustomerInfoItem(label, value, warning = false) {
    const item = document.createElement("div");
    item.className = "customer-info-item";
    const labelElement = document.createElement("span");
    labelElement.className = "customer-info-label";
    labelElement.textContent = label;
    const valueElement = document.createElement("strong");
    valueElement.className = `customer-info-value${warning ? " warning" : ""}`;
    valueElement.textContent = value;
    item.append(labelElement, valueElement);
    return item;
}

function renderMap() {
    ALL_SPOTS.forEach(({ spotId, qrId, row, index }) => {
        const container = document.getElementById(row.id);
        if (index === 0) container.innerHTML = "";

        const spotInfo = parkingState[spotId] || { qrId, status: "unavailable" };
        const group = document.createElementNS(svgNS, "g");

        let x = row.startX + index * row.stepX;
        let y = row.startY;
        let rotation = row.angle || 0;
        let openSide = "bottom";

        if (row.id === "bottom-spaces") {
            const curve = getBottomCurve(index);
            y = curve.y;
            rotation = curve.angle;
            openSide = "top";
        }

        const isDiagonalRow = row.id === "diagonal-spaces";
        const angleRadians = rotation * Math.PI / 180;
        const diagonalOffsetX = isDiagonalRow ? -row.h * Math.sin(angleRadians) : 0;
        const diagonalOffsetY = isDiagonalRow ? row.h * Math.cos(angleRadians) : 0;
        const isSelected = selectedMapSpotId === spotId
            || (currentRole !== "host" && activeSession?.spotId === spotId);
        const isSolarPowered = Boolean(spotInfo.solarPowered);
        group.setAttribute(
            "class",
            `parking-slot-group ${spotInfo.status} ${isSelected ? "selected" : ""} ${isSolarPowered ? "solar-powered" : ""}`
        );
        group.setAttribute("data-id", spotId);
        group.setAttribute("data-qr", qrId);

        const centerX = isDiagonalRow
            ? x + row.stepX / 2 + diagonalOffsetX / 2
            : x + row.w / 2;
        const centerY = isDiagonalRow
            ? y + diagonalOffsetY / 2
            : y + row.h / 2;
        if (rotation !== 0 && !isDiagonalRow) {
            group.setAttribute("transform", `rotate(${rotation} ${centerX} ${centerY})`);
        }

        const hitbox = document.createElementNS(svgNS, isDiagonalRow ? "polygon" : "rect");
        if (isDiagonalRow) {
            hitbox.setAttribute("points", [
                `${x},${y}`,
                `${x + row.stepX},${y}`,
                `${x + row.stepX + diagonalOffsetX},${y + diagonalOffsetY}`,
                `${x + diagonalOffsetX},${y + diagonalOffsetY}`
            ].join(" "));
        } else {
            hitbox.setAttribute("x", x);
            hitbox.setAttribute("y", y);
            hitbox.setAttribute("width", row.w);
            hitbox.setAttribute("height", row.h);
            hitbox.setAttribute("rx", "2");
        }
        hitbox.setAttribute("class", "slot-hitbox");
        group.appendChild(hitbox);
// Beyaz park çizgileri (çakışma ve boşluk olmadan tek çizgi) / White parking lines (single lines without overlaps or gaps)
        const lines = document.createElementNS(svgNS, "path");
        const isLastInRow = index === row.count - 1;
        let d = "";

        if (row.id === "diagonal-spaces") {
            d = `M ${x} ${y} L ${x + diagonalOffsetX} ${y + diagonalOffsetY}`;
            if (isLastInRow) {
                d += ` M ${x + row.stepX} ${y} L ${x + row.stepX + diagonalOffsetX} ${y + diagonalOffsetY}`;
            }
        } else if (openSide === "bottom") {
            // Üst sıra: üst kenar + sol çizgi + en sonda sağ çizgi / Top row: top edge, left line, and right line on the final space
            d = `M ${x} ${y + row.h} V ${y} H ${x + row.w}`;
            if (isLastInRow) {
                d += ` V ${y + row.h}`;
            }
        } else {
            // Alt sıra: sol çizgi + en sonda sağ çizgi / Bottom row: left line and right line on the final space
            d = `M ${x} ${y} V ${y + row.h}`;
            if (isLastInRow) {
                d += ` M ${x + row.w} ${y} V ${y + row.h}`;
            }
        }

        lines.setAttribute("d", d);
        lines.setAttribute("stroke", "#ffffff");
        lines.setAttribute("stroke-width", "2.2");
        lines.setAttribute("fill", "none");
        group.appendChild(lines);

        if (isSolarPowered) {
            const solarMarker = document.createElementNS(svgNS, "path");
            solarMarker.setAttribute(
                "d",
                `M ${x + row.w - 11} ${y + 3} L ${x + row.w - 16} ${y + 10} H ${x + row.w - 12} L ${x + row.w - 15} ${y + 16} L ${x + row.w - 8} ${y + 8} H ${x + row.w - 12} Z`
            );
            solarMarker.setAttribute("class", "solar-map-marker");
            group.appendChild(solarMarker);
        }

        if (spotInfo.status === "occupied") {
            const carType = spotInfo.car || "car-dark";
            const useCar = document.createElementNS(svgNS, "use");
            useCar.setAttribute("href", `#${carType}`);
            useCar.setAttribute("x", centerX);
            useCar.setAttribute("y", centerY);
            if (isDiagonalRow) {
                useCar.setAttribute("transform", `rotate(${rotation} ${centerX} ${centerY})`);
            }
            group.appendChild(useCar);
        }

        if (spotInfo.status === "disabled") {
            const text = document.createElementNS(svgNS, "text");
            text.setAttribute("x", centerX);
            text.setAttribute("y", centerY + 6);
            text.setAttribute("text-anchor", "middle");
            text.setAttribute("fill", "#ffffff");
            text.setAttribute("font-size", "16");
            text.textContent = "♿";
            group.appendChild(text);
        }

        group.addEventListener("click", () => handleMapSpotClick(spotId));
        container.appendChild(group);
    });

    updateStatistics();
}

function renderLandscaping() {
    const foliageLayer = document.getElementById("foliage-layer");
    const treeGreens = ["#265c2b", "#337538", "#418c44", "#2d6931", "#529e4c"];

    for (let x = 140; x <= 1380; x += 26) {
        for (let row = 0; row < 3; row++) {
            const cx = x + (Math.sin(x * row) * 10);
            const cy = 175 + row * 26 + (Math.cos(x) * 6);
            const r = 17 + (x % 7);
            const circle = document.createElementNS(svgNS, "circle");
            circle.setAttribute("cx", cx);
            circle.setAttribute("cy", cy);
            circle.setAttribute("r", r);
            circle.setAttribute("fill", treeGreens[(x + row) % treeGreens.length]);
            foliageLayer.appendChild(circle);
        }
    }

    for (let y = 150; y <= 650; y += 28) {
        [18, 95, 132].forEach((baseX, idx) => {
            const circle = document.createElementNS(svgNS, "circle");
            circle.setAttribute("cx", baseX + Math.sin(y + idx) * 8);
            circle.setAttribute("cy", y);
            circle.setAttribute("r", 19 + (y % 6));
            circle.setAttribute("fill", treeGreens[(y + idx) % treeGreens.length]);
            foliageLayer.appendChild(circle);
        });
    }

    const medianBushes = document.getElementById("median-bushes");
    for (let i = 0; i < 42; i++) {
        const t = i / 41;
        const bx = 258 + t * 1120;
        const by = 626 - (116 * Math.pow(t, 0.86));
        const bush = document.createElementNS(svgNS, "circle");
        bush.setAttribute("cx", bx);
        bush.setAttribute("cy", by);
        bush.setAttribute("r", "10.5");
        bush.setAttribute("fill", i % 2 === 0 ? "#3c7a36" : "#4b8f42");
        bush.setAttribute("stroke", "#285424");
        bush.setAttribute("stroke-width", "1.5");
        medianBushes.appendChild(bush);
    }
}

function updateStatistics() {
    const values = Object.values(parkingState);
    document.getElementById("total-spots").textContent = values.length;
    document.getElementById("available-spots").textContent = values.filter(v => v.status === "available").length;
    document.getElementById("occupied-spots").textContent = values.filter(v => v.status === "occupied").length;
    document.getElementById("disabled-spots").textContent = values.filter(v => v.status === "disabled").length;
    document.getElementById("reserved-map-legend").classList.toggle(
        "hidden",
        !values.some(v => v.status === "reserved")
    );
}

// EKRAN REFERANSLARI / SCREEN REFERENCES
const roleScreen = document.getElementById("role-screen");
const qrPaymentScreen = document.getElementById("qr-payment-screen");
const mapScreen = document.getElementById("map-screen");
const exitCheckScreen = document.getElementById("exit-check-screen");
const ledScreen = document.getElementById("led-screen");
const roleBadge = document.getElementById("role-badge");
const switchRoleBtn = document.getElementById("switch-role-btn");

function showOnlyScreen(targetScreen) {
    [roleScreen, qrPaymentScreen, mapScreen, exitCheckScreen, ledScreen].forEach(sec => sec.classList.add("hidden"));
    targetScreen.classList.remove("hidden");
}

function renderCurrentParkingCard() {
    const status = document.getElementById("customer-parking-status");
    const details = document.getElementById("current-parking-details");
    const endButton = document.getElementById("end-current-parking-btn");
    const activeParking = getCustomerParking();

    details.replaceChildren();
    if (!activeParking) {
        status.className = "customer-status-tag";
        status.textContent = "No Active Parking";
        details.className = "customer-empty-state";
        details.textContent = "You have no active parking session.";
        endButton.classList.add("hidden");
        return;
    }

    const [spotId, info] = activeParking;
    const metered = Number(info.paidMinutes) > 0;
    const remaining = metered ? getExpiryTimestamp(info) - Date.now() : null;
    const estimatedPenalty = Number(info.estimatedPenalty || 0);

    status.className = `customer-status-tag ${!metered || remaining > 0 ? "active" : "expired"}`;
    status.textContent = !metered || remaining > 0 ? "Currently Parked" : "Time Expired";
    details.className = "customer-info-grid";
    details.append(
        createCustomerInfoItem("Parking Space", spotId),
        createCustomerInfoItem("License Plate", info.plate || activePlate),
        createCustomerInfoItem("Entry Time", formatTime(info.entryTimestamp || info.paidAt)),
        createCustomerInfoItem("Paid Duration", metered ? `${info.paidMinutes} min` : "No timed payment"),
        createCustomerInfoItem("Time Remaining", metered ? formatRemainingTime(remaining) : "No time limit", metered && remaining <= 0),
        createCustomerInfoItem("Estimated Fine", formatCurrency(estimatedPenalty), estimatedPenalty > 0)
    );
    endButton.classList.remove("hidden");
}

function renderCustomerReservation() {
    const selectedSpot = document.getElementById("reservation-selected-spot");
    const message = document.getElementById("reservation-message");
    const reserveButton = document.getElementById("reserve-spot-btn");
    const cancelButton = document.getElementById("cancel-reservation-btn");
    const selectedInfo = selectedMapSpotId ? parkingState[selectedMapSpotId] : null;
    const ownReservation = getCustomerReservation();

    selectedSpot.textContent = selectedMapSpotId || "None selected";
    cancelButton.disabled = !ownReservation;
    reserveButton.disabled = !selectedInfo || selectedInfo.status !== "available" || Boolean(ownReservation);

    if (ownReservation) {
        message.textContent = `Your reservation for ${ownReservation[0]} is active. Cancel it before making another reservation.`;
    } else if (!selectedMapSpotId) {
        message.textContent = "Select an available space on the map to make a reservation.";
    } else if (selectedInfo && selectedInfo.status === "available") {
        message.textContent = `${selectedMapSpotId} is available for reservation.`;
    } else {
        const statusLabels = {
            occupied: "occupied",
            disabled: "reserved for accessible parking",
            unavailable: "unavailable",
            reserved: "reserved by another user"
        };
        message.textContent = `${selectedMapSpotId} is ${statusLabels[selectedInfo?.status] || "unavailable"}. Select an available space on the map.`;
    }
}

function createCustomerRecordCard(title, badge, description) {
    const card = document.createElement("article");
    card.className = "customer-record-card";
    const heading = document.createElement("div");
    heading.className = "customer-record-heading";
    const titleElement = document.createElement("strong");
    titleElement.textContent = title;
    const badgeElement = document.createElement("span");
    badgeElement.textContent = badge;
    heading.append(titleElement, badgeElement);
    const details = document.createElement("p");
    details.className = "customer-record-meta";
    details.textContent = description;
    card.append(heading, details);
    return card;
}

function renderCustomerFines() {
    const list = document.getElementById("customer-fines-list");
    list.replaceChildren();
    const userFines = customerFines
        .slice()
        .sort((a, b) => getTimestampValue(b.createdAt) - getTimestampValue(a.createdAt));
    const activeParking = getCustomerParking();

    if (activeParking) {
        const [spotId, info] = activeParking;
        const overdueMinutes = Number(info.overdueMinutes || 0);
        if (overdueMinutes > 0) {
            const amount = Number(info.estimatedPenalty || 0);
            list.appendChild(createCustomerRecordCard(
                `${spotId} · Estimated Fine`,
                "Calculated at exit",
                `Overtime: ${overdueMinutes} min. Estimated amount: ${formatCurrency(amount)}. The final amount is recorded when you end parking.`
            ));
        }
    }

    userFines.forEach(fine => {
        const card = createCustomerRecordCard(
            `${fine.spotId} · ${formatCurrency(fine.amount)}`,
            fine.paid ? "Paid" : "Unpaid",
            `${formatDateTime(fine.createdAt)} · Overtime: ${fine.overMinutes} min`
        );
        if (!fine.paid) {
            const payButton = document.createElement("button");
            payButton.type = "button";
            payButton.className = "btn-primary";
            payButton.dataset.payFine = fine.id;
            payButton.textContent = "Pay Fine";
            card.appendChild(payButton);
        }
        list.appendChild(card);
    });

    if (!list.childElementCount) {
        const empty = document.createElement("p");
        empty.className = "customer-empty-state";
        empty.textContent = "There are no fines on your account.";
        list.appendChild(empty);
    }
}

function renderCustomerHistory() {
    const list = document.getElementById("customer-history-list");
    list.replaceChildren();
    const userHistory = customerHistory
        .slice()
        .sort((a, b) => getTimestampValue(b.entryTimestamp) - getTimestampValue(a.entryTimestamp));

    userHistory.forEach(item => {
        const paid = item.paidAmount ? formatCurrency(item.paidAmount) : "—";
        const details = [
            `Entry: ${formatDateTime(item.entryTimestamp)}`,
            `Duration: ${item.paidMinutes || 60} min`,
            `Payment: ${paid}`
        ];
        if (item.endedAt) details.push(`Exit: ${formatDateTime(item.endedAt)}`);
        if (item.overMinutes > 0) details.push(`Overtime: ${item.overMinutes} min`);
        list.appendChild(createCustomerRecordCard(
            `${item.spotId} · ${getZoneName(item.spotId)}`,
            getHistoryStatusLabel(item.status),
            details.join(" · ")
        ));
    });

    if (!list.childElementCount) {
        const empty = document.createElement("p");
        empty.className = "customer-empty-state";
        empty.textContent = "There is no completed parking history yet.";
        list.appendChild(empty);
    }
}

function getSpotStatusLabel(info) {
    const labels = {
        available: "Available",
        occupied: "Occupied",
        reserved: "Reserved",
        disabled: "Accessible Space",
        unavailable: "Unavailable"
    };
    return labels[info?.status] || "Available";
}

function getHistoryStatusLabel(status) {
    const labels = {
        "Aktif": "Active",
        "Tamamlandı": "Completed",
        Active: "Active",
        Completed: "Completed"
    };
    return labels[status] || status || "Parking Session";
}

function getSupportStatusLabel(status) {
    const labels = {
        "Yeni": "New",
        "Tamamlandı": "Completed",
        New: "New",
        Completed: "Completed"
    };
    return labels[status] || status;
}

function renderCustomerSolarSpots() {
    const list = document.getElementById("customer-solar-list");
    list.replaceChildren();
    ALL_SPOTS
        .map(({ spotId }) => spotId)
        .filter(spotId => parkingState[spotId]?.solarPowered)
        .forEach(spotId => {
        const info = parkingState[spotId];
        const station = document.createElement("article");
        station.className = "solar-station";
        const details = document.createElement("div");
        const name = document.createElement("strong");
        name.textContent = `${spotId} · QR ${SPOT_TO_QR[spotId]}`;
        const status = document.createElement("span");
        status.textContent = getSpotStatusLabel(info);
        details.append(name, status);
        const selectButton = document.createElement("button");
        selectButton.type = "button";
        selectButton.className = "chip-btn";
        selectButton.dataset.selectSolarSpot = spotId;
        selectButton.textContent = "Select on Map";
        station.append(details, selectButton);
        list.appendChild(station);
    });
}

function renderAdminVehicleList() {
    const list = document.getElementById("admin-vehicle-list");
    list.replaceChildren();
    const vehicles = vehicleRegistry.slice().sort((a, b) => a.plate.localeCompare(b.plate, "tr"));

    vehicles.forEach(vehicle => {
        const status = vehicle.currentStatus === "parked"
            ? `Parked · ${vehicle.spotId}`
            : vehicle.currentStatus === "reserved"
                ? `Reserved · ${vehicle.spotId}`
                : "Registered";
        const item = document.createElement("article");
        item.className = "admin-vehicle-item";
        const details = document.createElement("div");
        const plate = document.createElement("strong");
        plate.textContent = vehicle.plate;
        const state = document.createElement("span");
        state.textContent = status;
        details.append(plate, state);
        const removeButton = document.createElement("button");
        removeButton.type = "button";
        removeButton.className = "btn-outline";
        removeButton.dataset.removeVehicle = vehicle.plate;
        removeButton.textContent = "Remove Vehicle";
        item.append(details, removeButton);
        list.appendChild(item);
    });

    if (!vehicles.length) {
        const empty = document.createElement("p");
        empty.className = "customer-empty-state";
        empty.textContent = "No vehicles are registered yet.";
        list.appendChild(empty);
    }
}

function renderSupportRequests() {
    const customerList = document.getElementById("customer-support-list");
    customerList.replaceChildren();
    supportRequests
        .filter(request => (request.plate || "").toUpperCase() === activePlate)
        .sort((a, b) => getTimestampValue(b.createdAt) - getTimestampValue(a.createdAt))
        .forEach(request => {
            customerList.appendChild(createCustomerRecordCard(
                `Talep ${request.id}`,
                getSupportStatusLabel(request.status),
                `${formatDateTime(request.createdAt)} · ${request.message}`
            ));
        });

    const adminList = document.getElementById("admin-support-list");
    adminList.replaceChildren();
    supportRequests
        .slice()
        .sort((a, b) => getTimestampValue(b.createdAt) - getTimestampValue(a.createdAt))
        .forEach(request => {
            const card = createCustomerRecordCard(
                `${request.plate} · Talep ${request.id}`,
                getSupportStatusLabel(request.status),
                `${formatDateTime(request.createdAt)} · ${request.message}`
            );
            if (request.status !== "Tamamlandı" && request.status !== "Completed") {
                const resolveButton = document.createElement("button");
                resolveButton.type = "button";
                resolveButton.className = "btn-outline";
                resolveButton.dataset.resolveSupport = request.id;
                resolveButton.textContent = "Mark Completed";
                card.appendChild(resolveButton);
            }
            adminList.appendChild(card);
        });

    if (!supportRequests.length) {
        const empty = document.createElement("p");
        empty.className = "customer-empty-state";
        empty.textContent = "There are no support requests yet.";
        adminList.appendChild(empty);
    }
}

function updateCustomerDashboard() {
    renderCurrentParkingCard();
    renderCustomerReservation();
    renderCustomerFines();
    renderCustomerHistory();
    renderCustomerSolarSpots();
    renderSupportRequests();
    const accountFields = [
        document.getElementById("account-first-name"),
        document.getElementById("account-last-name"),
        document.getElementById("account-email"),
        document.getElementById("account-payment-method"),
        document.getElementById("account-plate-input")
    ];
    if (!accountFields.includes(document.activeElement)) {
        accountFields[0].value = customerProfile.firstName;
        accountFields[1].value = customerProfile.lastName;
        accountFields[2].value = customerProfile.email;
        accountFields[3].value = customerProfile.paymentMethod;
        accountFields[4].value = activePlate;
    }
}

function showCustomerTab(tab) {
    const panelIds = {
        home: "customer-home-panel",
        penalties: "customer-penalties-panel",
        history: "customer-history-panel",
        account: "customer-account-panel"
    };
    Object.entries(panelIds).forEach(([name, id]) => {
        document.getElementById(id).classList.toggle("hidden", name !== tab);
    });

    document.getElementById("parking-section").classList.toggle("hidden", tab !== "home");
    document.querySelectorAll(".customer-nav-btn").forEach(button => {
        const isActive = button.dataset.customerTab === tab;
        button.classList.toggle("active", isActive);
        if (isActive) button.setAttribute("aria-current", "page");
        else button.removeAttribute("aria-current");
    });

    if (tab === "penalties") renderCustomerFines();
    if (tab === "history") renderCustomerHistory();
    if (tab === "account") updateCustomerDashboard();
}

document.getElementById("customer-solar-list").addEventListener("click", event => {
    const selectButton = event.target.closest("[data-select-solar-spot]");
    if (!selectButton) return;
    selectedMapSpotId = selectButton.dataset.selectSolarSpot;
    renderMap();
    updateCustomerDashboard();
    document.getElementById("parking-section").scrollIntoView({ behavior: "smooth", block: "start" });
});

function showCustomerFeedback(message) {
    const feedback = document.getElementById("customer-action-feedback");
    feedback.textContent = message;
    feedback.classList.remove("hidden");
}

function stopQrScanner() {
    if (qrScanAnimationFrame !== null) {
        cancelAnimationFrame(qrScanAnimationFrame);
        qrScanAnimationFrame = null;
    }
    if (qrScanStream) {
        qrScanStream.getTracks().forEach(track => track.stop());
        qrScanStream = null;
    }

    const video = document.getElementById("qr-scanner-video");
    video.pause();
    video.srcObject = null;
    video.classList.add("hidden");
    document.getElementById("start-qr-scan-btn").classList.remove("hidden");
    document.getElementById("stop-qr-scan-btn").classList.add("hidden");
}

function showCustomerRegistration() {
    document.getElementById("customer-signin-box").classList.add("hidden");
    document.getElementById("customer-register-error").classList.add("hidden");
    document.getElementById("customer-register-box").classList.remove("hidden");
    document.getElementById("customer-login-box").classList.add("hidden");
    document.getElementById("register-first-name").value = customerProfile.firstName;
    document.getElementById("register-last-name").value = customerProfile.lastName;
    document.getElementById("register-email").value = customerProfile.email;
    document.getElementById("register-plate").value = customerProfile.plate;
    document.getElementById("register-payment-method").value = customerProfile.paymentMethod;
}

function showCustomerSignIn() {
    document.getElementById("customer-register-box").classList.add("hidden");
    document.getElementById("customer-login-box").classList.add("hidden");
    document.getElementById("customer-signin-box").classList.remove("hidden");
    document.getElementById("customer-signin-error").classList.add("hidden");
    document.getElementById("signin-email").value = customerProfile.email;
    document.getElementById("signin-password").value = "";
}

function showCustomerScanner() {
    customerAuthenticated = true;
    activePlate = customerProfile.plate.trim().toUpperCase();
    const fullName = `${customerProfile.firstName} ${customerProfile.lastName}`.trim();
    document.getElementById("qr-error").classList.add("hidden");
    document.getElementById("customer-scan-account").textContent =
        `Signed in as ${fullName}. License plate ${activePlate} will be used automatically. Scan the QR code attached to your space.`;
    document.getElementById("customer-register-box").classList.add("hidden");
    document.getElementById("customer-signin-box").classList.add("hidden");
    document.getElementById("customer-login-box").classList.remove("hidden");
}

async function continueCustomerSession() {
    showCustomerScanner();
    currentRole = "customer";
    enterMapView("customer");
    if (pendingQrCode) {
        const qrCode = pendingQrCode;
        pendingQrCode = null;
        await handleScannedQr(qrCode);
    }
}

async function startQrScanner() {
    const errorElement = document.getElementById("qr-error");
    errorElement.classList.add("hidden");
    if (typeof window.jsQR !== "function") {
        errorElement.textContent = "The QR scanner could not be loaded. Install the project dependencies and reload.";
        errorElement.classList.remove("hidden");
        return;
    }
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        errorElement.textContent = "Camera scanning is not supported by this browser.";
        errorElement.classList.remove("hidden");
        return;
    }

    try {
        qrScanStream = await navigator.mediaDevices.getUserMedia({
            video: { facingMode: { ideal: "environment" } },
            audio: false
        });
        const video = document.getElementById("qr-scanner-video");
        video.srcObject = qrScanStream;
        await video.play();
        video.classList.remove("hidden");
        document.getElementById("start-qr-scan-btn").classList.add("hidden");
        document.getElementById("stop-qr-scan-btn").classList.remove("hidden");
        qrScanLastFrame = 0;
        qrScanAnimationFrame = requestAnimationFrame(scanQrFrame);
    } catch (error) {
        stopQrScanner();
        errorElement.textContent = error.name === "NotAllowedError"
            ? "Camera access was denied. Allow camera access and try again."
            : `Could not start the camera: ${error.message}`;
        errorElement.classList.remove("hidden");
    }
}

function scanQrFrame(timestamp) {
    if (!qrScanStream) return;
    qrScanAnimationFrame = requestAnimationFrame(scanQrFrame);
    if (timestamp - qrScanLastFrame < 150) return;

    const video = document.getElementById("qr-scanner-video");
    if (!video.videoWidth || !video.videoHeight) return;
    qrScanLastFrame = timestamp;

    const scale = Math.min(1, 640 / video.videoWidth);
    const canvas = document.getElementById("qr-scanner-canvas");
    canvas.width = Math.round(video.videoWidth * scale);
    canvas.height = Math.round(video.videoHeight * scale);
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) {
        stopQrScanner();
        const errorElement = document.getElementById("qr-error");
        errorElement.textContent = "The camera image could not be read.";
        errorElement.classList.remove("hidden");
        return;
    }

    context.drawImage(video, 0, 0, canvas.width, canvas.height);
    const image = context.getImageData(0, 0, canvas.width, canvas.height);
    const code = window.jsQR(image.data, image.width, image.height, { inversionAttempts: "attemptBoth" });
    if (!code) return;

    stopQrScanner();
    handleScannedQr(code.data);
}

// Rol Seçim Kutuları / Role selection cards
document.getElementById("btn-select-customer").addEventListener("click", async () => {
    document.getElementById("btn-select-customer").classList.add("active-choice");
    document.getElementById("btn-select-host").classList.remove("active-choice");
    document.getElementById("host-login-box").classList.add("hidden");
    if (customerToken) {
        try {
            await restoreCustomerSession();
            await continueCustomerSession();
            return;
        } catch (error) {
            customerAuthenticated = false;
            showCustomerSignIn();
            document.getElementById("customer-signin-error").textContent = error.message;
            document.getElementById("customer-signin-error").classList.remove("hidden");
            return;
        }
    }
    customerAuthenticated = false;
    showCustomerSignIn();
});

document.getElementById("btn-select-host").addEventListener("click", () => {
    stopQrScanner();
    document.getElementById("btn-select-host").classList.add("active-choice");
    document.getElementById("btn-select-customer").classList.remove("active-choice");
    document.getElementById("host-login-box").classList.remove("hidden");
    document.getElementById("customer-register-box").classList.add("hidden");
    document.getElementById("customer-signin-box").classList.add("hidden");
    document.getElementById("customer-login-box").classList.add("hidden");
    customerAuthenticated = false;
    document.getElementById("host-pin-input").focus();
});

document.getElementById("register-plate").addEventListener("input", event => {
    event.target.value = event.target.value.toUpperCase();
});

document.getElementById("show-customer-signin-btn").addEventListener("click", showCustomerSignIn);
document.getElementById("show-customer-register-btn").addEventListener("click", showCustomerRegistration);
document.getElementById("customer-register-form").addEventListener("submit", async event => {
    event.preventDefault();
    const firstName = document.getElementById("register-first-name").value.trim();
    const lastName = document.getElementById("register-last-name").value.trim();
    const email = document.getElementById("register-email").value.trim().toLowerCase();
    const plate = document.getElementById("register-plate").value.trim().toUpperCase();
    const password = document.getElementById("register-password").value;
    const passwordConfirm = document.getElementById("register-password-confirm").value;
    const errorElement = document.getElementById("customer-register-error");
    if (!firstName || !lastName || !email || !plate || password.length < 8) {
        errorElement.textContent = "Complete all fields and use a password with at least 8 characters.";
        errorElement.classList.remove("hidden");
        return;
    }
    if (password !== passwordConfirm) {
        errorElement.textContent = "The passwords do not match.";
        errorElement.classList.remove("hidden");
        return;
    }
    const submitButton = event.currentTarget.querySelector('button[type="submit"]');
    submitButton.disabled = true;
    try {
        const result = await customerRegister({
            firstName,
            lastName,
            email,
            plate,
            password,
            paymentMethod: document.getElementById("register-payment-method").value
        });
        storeCustomerToken(result.token);
        customerProfile = result.user;
        activePlate = (customerProfile.plate || "").trim().toUpperCase();
        customerAuthenticated = true;
        currentRole = "customer";
        await refreshCustomerData();
        errorElement.classList.add("hidden");
        await continueCustomerSession();
    } catch (error) {
        errorElement.textContent = `Could not create your account: ${error.message}`;
        errorElement.classList.remove("hidden");
    } finally {
        submitButton.disabled = false;
    }
});

document.getElementById("customer-signin-form").addEventListener("submit", async event => {
    event.preventDefault();
    const email = document.getElementById("signin-email").value.trim().toLowerCase();
    const password = document.getElementById("signin-password").value;
    const errorElement = document.getElementById("customer-signin-error");
    const submitButton = event.currentTarget.querySelector('button[type="submit"]');
    submitButton.disabled = true;
    try {
        const result = await customerLogin(email, password);
        storeCustomerToken(result.token);
        customerProfile = result.user;
        activePlate = (customerProfile.plate || "").trim().toUpperCase();
        customerAuthenticated = true;
        currentRole = "customer";
        await refreshCustomerData();
        errorElement.classList.add("hidden");
        await continueCustomerSession();
    } catch (error) {
        errorElement.textContent = `Could not sign in: ${error.message}`;
        errorElement.classList.remove("hidden");
    } finally {
        submitButton.disabled = false;
    }
});

document.getElementById("start-qr-scan-btn").addEventListener("click", startQrScanner);
document.getElementById("stop-qr-scan-btn").addEventListener("click", stopQrScanner);

document.getElementById("vehicle-admin-form").addEventListener("submit", async event => {
    event.preventDefault();
    const plate = document.getElementById("admin-vehicle-plate").value.trim().toUpperCase();
    const feedback = document.getElementById("vehicle-admin-feedback");
    if (!plate) return;
    const submitButton = event.currentTarget.querySelector('button[type="submit"]');
    submitButton.disabled = true;
    try {
        await addHostVehicle(plate, hostToken);
        await refreshHostAdminData();
        await loadParkingStateFromBackend();
        document.getElementById("admin-vehicle-plate").value = "";
        feedback.textContent = `${plate} was added to the vehicle list.`;
        feedback.classList.remove("error", "hidden");
    } catch (error) {
        feedback.textContent = error.message;
        feedback.classList.add("error");
        feedback.classList.remove("hidden");
    } finally {
        submitButton.disabled = false;
    }
});

document.getElementById("admin-vehicle-list").addEventListener("click", async event => {
    const removeButton = event.target.closest("[data-remove-vehicle]");
    if (!removeButton) return;
    const plate = removeButton.dataset.removeVehicle;
    const feedback = document.getElementById("vehicle-admin-feedback");
    removeButton.disabled = true;
    try {
        await removeHostVehicle(plate, hostToken);
        await refreshHostAdminData();
        feedback.textContent = `${plate} was removed from the vehicle list.`;
        feedback.classList.remove("error", "hidden");
    } catch (error) {
        feedback.textContent = error.message;
        feedback.classList.add("error");
        feedback.classList.remove("hidden");
    } finally {
        removeButton.disabled = false;
    }
});

async function downloadHostCameraCsv(button, downloadFn) {
    const feedback = document.getElementById("camera-export-feedback");
    if (!hostToken) {
        feedback.textContent = "Host session expired. Please sign in again.";
        feedback.classList.add("error");
        feedback.classList.remove("hidden");
        return;
    }

    button.disabled = true;
    feedback.textContent = "Preparing CSV download…";
    feedback.classList.remove("error", "hidden");
    try {
        const filename = await downloadFn(hostToken);
        feedback.textContent = `${filename} downloaded.`;
        feedback.classList.remove("error");
    } catch (error) {
        feedback.textContent = `Could not download the CSV: ${error.message}`;
        feedback.classList.add("error");
    } finally {
        button.disabled = false;
    }
}

document.getElementById("download-camera-events-btn").addEventListener("click", event => {
    downloadHostCameraCsv(event.currentTarget, downloadHostCameraEvents);
});

document.getElementById("download-camera-visits-btn").addEventListener("click", event => {
    downloadHostCameraCsv(event.currentTarget, downloadHostCameraVisits);
});

document.getElementById("customer-support-form").addEventListener("submit", async event => {
    event.preventDefault();
    const message = document.getElementById("support-message").value.trim();
    if (!message || !activePlate) return;
    const submitButton = event.currentTarget.querySelector('button[type="submit"]');
    submitButton.disabled = true;
    try {
        await createSupportRequest(message, customerToken);
        document.getElementById("support-message").value = "";
        await refreshCustomerData();
        showCustomerFeedback("Your support request was sent.");
    } catch (error) {
        showCustomerFeedback(`Could not send the support request: ${error.message}`);
    } finally {
        submitButton.disabled = false;
    }
});

document.getElementById("admin-support-list").addEventListener("click", async event => {
    const resolveButton = event.target.closest("[data-resolve-support]");
    if (!resolveButton) return;
    resolveButton.disabled = true;
    try {
        await updateSupportRequestStatus(resolveButton.dataset.resolveSupport, "Completed", hostToken);
        await refreshHostAdminData();
    } catch (error) {
        alert(`Could not update support request: ${error.message}`);
        resolveButton.disabled = false;
    }
});

// QR Taraması -> Otomatik park yeri eşleşmesi / QR scan -> automatic parking space match
async function handleScannedQr(rawCode) {
    const qrMatch = resolveQrSpot(rawCode);
    const errorElement = document.getElementById("qr-error");
    if (!qrMatch) {
        errorElement.textContent = "QR code not recognized. Scan a parking space code from P01 to P61.";
        errorElement.classList.remove("hidden");
        return;
    }

    const plate = customerProfile.plate.trim().toUpperCase();
    if (!customerAuthenticated || !plate) {
        pendingQrCode = rawCode;
        showCustomerSignIn();
        return;
    }
    try {
        const resolved = await resolveQr(rawCode, customerToken);
        if (!resolved?.canProceed) {
            errorElement.textContent = resolved?.reason || `${qrMatch.spotId} is not available for payment.`;
            errorElement.classList.remove("hidden");
            return;
        }
        errorElement.classList.add("hidden");
        activeQrId = resolved.qrId || qrMatch.qrId;
        activeSpotId = resolved.spotId || qrMatch.spotId;
        activePlate = plate;
        currentRole = "customer";
        await loadPricingFromBackend().catch(error => console.warn("Prices could not be refreshed:", error));
        openQrPaymentScreen();
    } catch (error) {
        errorElement.textContent = error.message;
        errorElement.classList.remove("hidden");
    }
}

function openQrPaymentScreen() {
    const existingSession = activeSession?.spotId === activeSpotId ? activeSession : null;
    const entryTs = existingSession?.entryTimestamp || Date.now();

    document.getElementById("pay-qr-id").textContent = activeQrId;
    document.getElementById("pay-spot-id").textContent = activeSpotId;
    document.getElementById("pay-zone").textContent = getZoneName(activeSpotId);
    document.getElementById("pay-plate").textContent = activePlate;
    document.getElementById("pay-method").textContent = getPaymentMethodLabel();
    document.getElementById("pay-entry-time").textContent = formatTime(entryTs);

    selectedDurationMins = 60;
    selectedDurationPrice = parkingPrices[60] ?? 50;
    document.querySelectorAll(".dur-btn").forEach(button => {
        button.classList.toggle("active", Number(button.dataset.minutes) === selectedDurationMins);
    });
    document.getElementById("pay-total-price").textContent = formatCurrency(selectedDurationPrice);

    document.getElementById("payment-form-view").classList.remove("hidden");
    document.getElementById("payment-success-view").classList.add("hidden");

    roleBadge.classList.remove("hidden");
    roleBadge.classList.remove("host");
    roleBadge.textContent = `QR: ${activeQrId} → ${activeSpotId}`;
    switchRoleBtn.classList.remove("hidden");
    document.getElementById("open-exit-check-btn").classList.add("hidden");

    showOnlyScreen(qrPaymentScreen);
}

// Süre Seçimi / Duration selection
document.querySelectorAll(".dur-btn").forEach(btn => {
    btn.addEventListener("click", () => {
        document.querySelectorAll(".dur-btn").forEach(b => b.classList.remove("active"));
        btn.classList.add("active");
        selectedDurationMins = Number(btn.dataset.minutes);
        selectedDurationPrice = parkingPrices[selectedDurationMins] ?? Number(btn.dataset.price);
        document.getElementById("pay-total-price").textContent = formatCurrency(selectedDurationPrice);
    });
});

document.getElementById("back-from-pay-btn").addEventListener("click", () => {
    if (customerAuthenticated) {
        activeQrId = null;
        activeSpotId = null;
        enterMapView("customer");
    } else {
        document.getElementById("open-exit-check-btn").classList.remove("hidden");
        showOnlyScreen(roleScreen);
    }
});

// Ödemeyi Tamamla -> QR'a Bağlı Park Yerini Otomatik DOLU Yap ve "Ödendi" Göster / Complete payment -> mark the matched space occupied and show payment confirmation
document.getElementById("complete-payment-btn").addEventListener("click", async event => {
    const button = event.currentTarget;
    button.disabled = true;
    try {
        const result = await payForParking({
            spotId: activeSpotId,
            qrId: activeQrId,
            paidMinutes: selectedDurationMins,
            paidAmount: selectedDurationPrice,
            paymentMethod: customerProfile.paymentMethod
        }, customerToken);
        activeSession = result.session;
        selectedMapSpotId = activeSpotId;
        await refreshCustomerData();

        document.getElementById("done-qr-spot").textContent = `${activeQrId} (${activeSpotId})`;
        document.getElementById("done-plate").textContent = activePlate;
        document.getElementById("done-payment-method").textContent = getPaymentMethodLabel();
        document.getElementById("done-duration").textContent = `${selectedDurationMins} min (${selectedDurationMins / 60} hr)`;
        document.getElementById("done-expire-time").textContent = formatTime(result.session.expireTimestamp);

        document.getElementById("payment-form-view").classList.add("hidden");
        document.getElementById("payment-success-view").classList.remove("hidden");
        updateCustomerDashboard();
    } catch (error) {
        if (error.status === 400) {
            await loadPricingFromBackend().catch(() => {});
        }
        showCustomerFeedback(`Payment could not be recorded: ${error.message}`);
    } finally {
        button.disabled = false;
    }
});

document.getElementById("view-map-after-pay-btn").addEventListener("click", () => {
    enterMapView("customer");
});

// Host Girişi / Host sign-in
document.getElementById("host-login-submit").addEventListener("click", async () => {
    const pinInput = document.getElementById("host-pin-input");
    const errorElement = document.getElementById("host-error");
    const pin = pinInput.value.trim();
    if (!pin) {
        errorElement.textContent = "Enter the host PIN.";
        errorElement.classList.remove("hidden");
        return;
    }

    const loginButton = document.getElementById("host-login-submit");
    loginButton.disabled = true;
    try {
        const result = await hostLogin(pin);
        hostToken = result.token;
        errorElement.classList.add("hidden");
        currentRole = "host";
        await loadParkingStateFromBackend();
        await refreshHostAdminData();
        enterMapView("host");
    } catch (error) {
        hostToken = null;
        errorElement.textContent = error.message || "Host login failed. Check the PIN.";
        errorElement.classList.remove("hidden");
    } finally {
        loginButton.disabled = false;
    }
});

function enterMapView(role) {
    showOnlyScreen(mapScreen);
    roleBadge.classList.remove("hidden");
    switchRoleBtn.classList.remove("hidden");

    if (role === "host") {
        mapScreen.classList.remove("customer-view");
        roleBadge.classList.add("host");
        roleBadge.textContent = "Host (Manual Management)";
        document.getElementById("host-summary").classList.remove("hidden");
        document.getElementById("instruction-banner").textContent =
            "Host mode: Select a parking space on the map to manage its status.";
        document.getElementById("instruction-banner").classList.remove("hidden");
        document.getElementById("parking-section").classList.remove("hidden");
        document.getElementById("spot-detail-panel").classList.remove("hidden");
        document.getElementById("vehicle-admin-panel").classList.remove("hidden");
        document.getElementById("customer-dashboard").classList.add("hidden");
        document.getElementById("customer-bottom-nav").classList.add("hidden");
        document.getElementById("open-exit-check-btn").classList.remove("hidden");
        document.getElementById("host-controls").classList.remove("hidden");
        renderAdminVehicleList();
        renderSupportRequests();
    } else {
        mapScreen.classList.add("customer-view");
        roleBadge.classList.remove("host");
        roleBadge.textContent = activeSpotId ? `Active Space: ${activeSpotId} (${activeQrId})` : "Live Parking Map";
        document.getElementById("host-summary").classList.add("hidden");
        document.getElementById("instruction-banner").classList.add("hidden");
        document.getElementById("spot-detail-panel").classList.add("hidden");
        document.getElementById("vehicle-admin-panel").classList.add("hidden");
        document.getElementById("customer-dashboard").classList.remove("hidden");
        document.getElementById("customer-bottom-nav").classList.remove("hidden");
        document.getElementById("open-exit-check-btn").classList.add("hidden");
        document.getElementById("host-controls").classList.add("hidden");
        updateCustomerDashboard();
        showCustomerTab("home");
    }

    renderMap();
    if (selectedMapSpotId) {
        updateDetailPanel(selectedMapSpotId);
    }
}

function handleMapSpotClick(spotId) {
    selectedMapSpotId = spotId;
    document.getElementById("host-plate-form").classList.add("hidden");
    document.getElementById("host-plate-error").classList.add("hidden");
    renderMap();
    updateDetailPanel(spotId);
    if (currentRole === "customer") updateCustomerDashboard();
}

function updateDetailPanel(spotId) {
    const info = parkingState[spotId] || { qrId: SPOT_TO_QR[spotId], status: "available" };
    const statusText = {
        available: "Available",
        occupied: "Occupied",
        reserved: "Reserved",
        disabled: "Accessible Space",
        unavailable: "Unavailable"
    }[info.status] || info.status;
    const isFixedAccessibleSpot = FIXED_ACCESSIBLE_SPOT_IDS.has(spotId);

    document.getElementById("detail-badge").textContent = `${info.qrId} → ${spotId}`;
    document.getElementById("detail-title").textContent = `${spotId} (${getZoneName(spotId)}) · ${statusText}`;
    document.querySelectorAll(".status-btn").forEach(button => {
        button.disabled = isFixedAccessibleSpot;
    });

    if (isFixedAccessibleSpot) {
        const legacySpotId = ALL_SPOTS.find(item => item.spotId === spotId)?.legacySpotId;
        document.getElementById("detail-desc").textContent =
            `${spotId}${legacySpotId ? ` (${legacySpotId})` : ""} is a fixed accessible space and cannot be changed.`;
    } else if (info.status === "occupied") {
        const details = [`License plate: ${info.plate || "—"}`];
        if (info.entryTimestamp) details.push(`Entry: ${formatDateTime(info.entryTimestamp)}`);
        if (info.paidMinutes !== undefined && info.paidMinutes !== null) {
            details.push(Number(info.paidMinutes) > 0 ? `Paid duration: ${info.paidMinutes} min` : "No timed payment");
        }
        document.getElementById("detail-desc").textContent =
            details.join(" · ");
    } else if (info.status === "reserved" && info.reservedBy) {
        document.getElementById("detail-desc").textContent =
            `Reserved for license plate ${info.reservedBy} · QR code: ${info.qrId}.`;
    } else {
        document.getElementById("detail-desc").textContent =
            `QR code: ${info.qrId} · Current status: ${statusText}.`;
    }
}

// Host Manuel Durum Güncelleme / Update a parking space status as host
document.querySelectorAll(".status-btn").forEach(btn => {
    btn.addEventListener("click", async () => {
        if (!selectedMapSpotId) {
            alert("Select a parking space on the map first.");
            return;
        }
        if (!hostToken) {
            alert("Host session expired. Please sign in again.");
            return;
        }
        if (FIXED_ACCESSIBLE_SPOT_IDS.has(selectedMapSpotId)) return;
        const newStatus = btn.dataset.setStatus;
        if (newStatus === "occupied") {
            const plateForm = document.getElementById("host-plate-form");
            document.getElementById("host-plate-prompt").textContent =
                `Assign a vehicle to ${selectedMapSpotId}`;
            document.getElementById("host-plate-input").value =
                parkingState[selectedMapSpotId]?.plate || "";
            document.querySelector('input[name="host-entry-mode"][value="pre-arrival"]').checked = true;
            document.getElementById("host-entry-time").value = getIstanbulDateTimeLocalValue();
            updateHostEntryModeForm();
            document.getElementById("host-plate-error").classList.add("hidden");
            plateForm.classList.remove("hidden");
            document.getElementById("host-plate-input").focus();
            return;
        }

        document.getElementById("host-plate-form").classList.add("hidden");
        btn.disabled = true;
        try {
            await updateHostSpotStatus(selectedMapSpotId, newStatus, hostToken);
            await loadParkingStateFromBackend();
            await refreshHostAdminData();
            updateDetailPanel(selectedMapSpotId);
        } catch (error) {
            alert(`Could not update ${selectedMapSpotId}: ${error.message}`);
        } finally {
            btn.disabled = false;
        }
    });
});

function updateHostEntryModeForm() {
    const mode = document.querySelector('input[name="host-entry-mode"]:checked')?.value;
    const isPreArrival = mode === "pre-arrival";
    document.getElementById("host-entry-time-row").classList.toggle("hidden", !isPreArrival);
    document.getElementById("host-entry-time").required = isPreArrival;
    document.getElementById("host-plate-confirm").textContent = isPreArrival
        ? "Add Vehicle"
        : "Assign to Cell";
}

document.querySelectorAll('input[name="host-entry-mode"]').forEach(input => {
    input.addEventListener("change", updateHostEntryModeForm);
});

document.getElementById("host-plate-form").addEventListener("submit", async event => {
    event.preventDefault();
    const spotId = selectedMapSpotId;
    const plate = document.getElementById("host-plate-input").value.trim().toUpperCase();
    const mode = document.querySelector('input[name="host-entry-mode"]:checked')?.value;
    const error = document.getElementById("host-plate-error");
    if (!spotId || !plate || FIXED_ACCESSIBLE_SPOT_IDS.has(spotId)) {
        error.textContent = "Enter a valid license plate for the selected space.";
        error.classList.remove("hidden");
        return;
    }

    if (!hostToken) {
        error.textContent = "Host session expired. Please sign in again.";
        error.classList.remove("hidden");
        return;
    }

    const duplicateSpot = Object.entries(parkingState).find(([otherSpotId, info]) =>
        otherSpotId !== spotId
        && info.status === "occupied"
        && (info.plate || "").toUpperCase() === plate
    );
    if (duplicateSpot) {
        error.textContent = `${plate} is already marked as parked at ${duplicateSpot[0]}.`;
        error.classList.remove("hidden");
        return;
    }

    const submitButton = document.getElementById("host-plate-confirm");
    submitButton.disabled = true;
    try {
        if (mode === "pre-arrival") {
            const entryTimestamp = parseIstanbulDateTimeLocal(document.getElementById("host-entry-time").value);
            if (!Number.isFinite(entryTimestamp)) {
                throw new Error("Enter a valid entry date and time.");
            }
            await registerHostPreArrival(spotId, plate, entryTimestamp, hostToken);
        } else {
            await assignHostCameraEntry(spotId, plate, hostToken);
        }
        await loadParkingStateFromBackend();
        await refreshHostAdminData();
        document.getElementById("host-plate-form").classList.add("hidden");
        document.getElementById("host-plate-input").value = "";
        error.classList.add("hidden");
        updateDetailPanel(spotId);
    } catch (updateError) {
        error.textContent = updateError.message || "Could not update the parking space.";
        error.classList.remove("hidden");
    } finally {
        submitButton.disabled = false;
    }
});

document.getElementById("host-plate-cancel").addEventListener("click", () => {
    document.getElementById("host-plate-form").classList.add("hidden");
    document.getElementById("host-plate-error").classList.add("hidden");
    document.getElementById("host-plate-input").value = "";
    document.getElementById("host-entry-time").required = false;
});

document.getElementById("reserve-spot-btn").addEventListener("click", async event => {
    if (!selectedMapSpotId || !activePlate) return;
    const current = parkingState[selectedMapSpotId] || { qrId: SPOT_TO_QR[selectedMapSpotId], status: "available" };
    if (current.status !== "available" || getCustomerReservation()) {
        renderCustomerReservation();
        return;
    }

    const button = event.currentTarget;
    button.disabled = true;
    try {
        currentReservation = { ...(await createReservation(selectedMapSpotId, customerToken)), active: true };
        await loadParkingStateFromBackend();
        updateCustomerDashboard();
        showCustomerFeedback(`${selectedMapSpotId} has been reserved for you.`);
    } catch (error) {
        showCustomerFeedback(`Could not reserve ${selectedMapSpotId}: ${error.message}`);
    } finally {
        button.disabled = false;
        renderCustomerReservation();
    }
});

document.getElementById("cancel-reservation-btn").addEventListener("click", async event => {
    const reservation = getCustomerReservation();
    if (!reservation) return;
    const [spotId] = reservation;
    const button = event.currentTarget;
    button.disabled = true;
    try {
        await cancelReservation(customerToken);
        currentReservation = null;
        await loadParkingStateFromBackend();
        updateCustomerDashboard();
        showCustomerFeedback(`The reservation for ${spotId} was cancelled.`);
    } catch (error) {
        showCustomerFeedback(`Could not cancel the reservation: ${error.message}`);
    } finally {
        button.disabled = false;
    }
});

document.getElementById("customer-bottom-nav").querySelectorAll(".customer-nav-btn").forEach(button => {
    button.addEventListener("click", () => showCustomerTab(button.dataset.customerTab));
});

document.getElementById("customer-fines-list").addEventListener("click", async event => {
    const payButton = event.target.closest("[data-pay-fine]");
    if (!payButton) return;
    const fine = customerFines.find(item => String(item.id) === payButton.dataset.payFine);
    if (!fine || fine.paid) return;
    payButton.disabled = true;
    try {
        await payFine(fine.id, customerToken);
        await refreshCustomerData();
    } catch (error) {
        showCustomerFeedback(`Could not pay fine: ${error.message}`);
        payButton.disabled = false;
    }
});

async function finishCustomerParking(event) {
    const activeParking = getCustomerParking();
    if (!activeParking) return;

    const [spotId, info] = activeParking;
    const button = event?.currentTarget || document.getElementById("end-current-parking-btn");
    button.disabled = true;
    try {
        const result = await endParking(customerToken, spotId);
        activeSession = null;
        activeSpotId = null;
        activeQrId = null;
        roleBadge.textContent = "Live Parking Map";
        await refreshCustomerData();
        const fineAmount = Number(result?.fineCreated?.amount || 0);
        showCustomerFeedback(fineAmount > 0
            ? `Parking ended. A fine of ${formatCurrency(fineAmount)} was added to My Fines.`
            : "Parking ended. No additional fine was incurred.");
    } catch (error) {
        showCustomerFeedback(`Could not end parking: ${error.message}`);
    } finally {
        button.disabled = false;
    }
}

document.getElementById("end-current-parking-btn").addEventListener("click", finishCustomerParking);

document.getElementById("customer-account-form").addEventListener("submit", async event => {
    event.preventDefault();
    const updatedPlate = document.getElementById("account-plate-input").value.trim().toUpperCase();
    const updatedEmail = document.getElementById("account-email").value.trim().toLowerCase();
    const feedback = document.getElementById("account-feedback");
    if (!updatedPlate || !updatedEmail) {
        feedback.textContent = "Enter a valid email address and license plate.";
        feedback.classList.add("error");
        feedback.classList.remove("hidden");
        return;
    }
    const submitButton = event.currentTarget.querySelector('button[type="submit"]');
    submitButton.disabled = true;
    feedback.classList.add("hidden");
    try {
        const result = await updateCustomerProfile({
            firstName: document.getElementById("account-first-name").value.trim(),
            lastName: document.getElementById("account-last-name").value.trim(),
            email: updatedEmail,
            plate: updatedPlate,
            paymentMethod: document.getElementById("account-payment-method").value
        }, customerToken);
        customerProfile = result.profile;
        activePlate = (customerProfile.plate || "").trim().toUpperCase();
        await refreshCustomerData();
        feedback.textContent = "Your account details have been updated.";
        feedback.classList.remove("error", "hidden");
        roleBadge.textContent = activeSpotId
            ? `Active Space: ${activeSpotId} (${activeQrId})`
            : "Live Parking Map";
    } catch (error) {
        feedback.textContent = error.message;
        feedback.classList.add("error");
        feedback.classList.remove("hidden");
    } finally {
        submitButton.disabled = false;
    }
});

document.getElementById("customer-logout-btn").addEventListener("click", () => {
    stopQrScanner();
    storeCustomerToken(null);
    currentRole = null;
    hostToken = null;
    customerAuthenticated = false;
    activePlate = "";
    activeSession = null;
    currentReservation = null;
    customerProfile = { firstName: "", lastName: "", email: "", paymentMethod: "card", plate: "" };
    customerHistory = [];
    customerFines = [];
    supportRequests = [];
    activeSpotId = null;
    activeQrId = null;
    selectedMapSpotId = null;
    roleBadge.classList.add("hidden");
    switchRoleBtn.classList.add("hidden");
    document.getElementById("open-exit-check-btn").classList.remove("hidden");
    mapScreen.classList.remove("customer-view");
    document.getElementById("customer-register-box").classList.add("hidden");
    document.getElementById("customer-signin-box").classList.add("hidden");
    document.getElementById("customer-login-box").classList.add("hidden");
    showOnlyScreen(roleScreen);
});

document.getElementById("reset-demo-btn").addEventListener("click", async () => {
    await loadParkingStateFromBackend();
    activeSpotId = null;
    activeQrId = null;
    selectedMapSpotId = null;
    document.getElementById("host-plate-form").classList.add("hidden");
    document.getElementById("host-plate-input").value = "";
    document.getElementById("host-plate-error").classList.add("hidden");
    renderMap();
    document.querySelectorAll(".status-btn").forEach(button => {
        button.disabled = false;
    });
    document.getElementById("detail-title").textContent = "Select a parking space";
    document.getElementById("detail-desc").textContent = "Parking statuses have been reloaded from the backend.";
});

// Rol Değiştir / Switch roles
switchRoleBtn.addEventListener("click", () => {
    stopQrScanner();
    currentRole = null;
    hostToken = null;
    customerAuthenticated = false;
    activeSession = null;
    currentReservation = null;
    activeSpotId = null;
    activeQrId = null;
    selectedMapSpotId = null;
    document.getElementById("host-plate-form").classList.add("hidden");
    roleBadge.classList.add("hidden");
    switchRoleBtn.classList.add("hidden");
    document.getElementById("open-exit-check-btn").classList.remove("hidden");
    mapScreen.classList.remove("customer-view");
    document.getElementById("customer-register-box").classList.add("hidden");
    document.getElementById("customer-signin-box").classList.add("hidden");
    document.getElementById("customer-login-box").classList.add("hidden");
    document.getElementById("host-login-box").classList.add("hidden");
    showOnlyScreen(roleScreen);
});

// Host exit checks use the backend's elapsed-time and fine calculations.
document.getElementById("open-exit-check-btn").addEventListener("click", () => {
    if (!hostToken) {
        document.getElementById("btn-select-host").click();
        document.getElementById("host-error").textContent = "Sign in as host to run an exit check.";
        document.getElementById("host-error").classList.remove("hidden");
        return;
    }
    simulatedStayOverride = null;
    const occupiedEntry = Object.values(parkingState).find(v => v.status === "occupied" && v.plate);
    if (occupiedEntry && !document.getElementById("exit-plate-input").value) {
        document.getElementById("exit-plate-input").value = occupiedEntry.plate;
    }
    exitCheckResult = null;
    document.getElementById("confirm-exit-btn").classList.add("hidden");
    document.getElementById("exit-result-box").classList.add("hidden");
    showOnlyScreen(exitCheckScreen);
});

document.getElementById("close-exit-check-btn").addEventListener("click", () => {
    if (currentRole === "host" || currentRole === "customer") {
        enterMapView(currentRole);
    } else {
        showOnlyScreen(roleScreen);
    }
});

let simulatedStayOverride = null;
document.querySelectorAll(".sim-stay-btn").forEach(btn => {
    btn.addEventListener("click", () => {
        simulatedStayOverride = Number(btn.dataset.mins);
        runExitPenaltyCheck(simulatedStayOverride);
    });
});

document.getElementById("check-exit-btn").addEventListener("click", () => {
    runExitPenaltyCheck(simulatedStayOverride);
});

document.getElementById("confirm-exit-btn").addEventListener("click", async event => {
    if (!exitCheckResult?.plate || !hostToken) return;
    const button = event.currentTarget;
    button.disabled = true;
    try {
        const result = await hostExitLeave(exitCheckResult.plate, hostToken, simulatedStayOverride);
        exitCheckResult = null;
        button.classList.add("hidden");
        const resultBox = document.getElementById("exit-result-box");
        resultBox.replaceChildren();
        const message = document.createElement("p");
        const fineAmount = Number(result?.fineCreated?.amount || 0);
        message.textContent = fineAmount > 0
            ? `Exit confirmed. A fine of ${formatCurrency(fineAmount)} was recorded.`
            : "Exit confirmed. No fine was recorded.";
        resultBox.appendChild(message);
        await Promise.all([loadParkingStateFromBackend(), refreshHostAdminData()]);
    } catch (error) {
        const resultBox = document.getElementById("exit-result-box");
        const message = document.createElement("p");
        message.className = "penalty-alert";
        message.textContent = `Could not confirm exit: ${error.message}`;
        resultBox.appendChild(message);
    } finally {
        button.disabled = false;
    }
});

setInterval(() => {
    if (currentRole !== "customer" || mapScreen.classList.contains("hidden")) return;
    renderCurrentParkingCard();
    const activeTab = document.querySelector(".customer-nav-btn.active")?.dataset.customerTab;
    if (activeTab === "penalties") renderCustomerFines();
}, 1000);

setInterval(async () => {
    if (!currentRole || mapScreen.classList.contains("hidden")) return;
    try {
        if (currentRole === "customer") {
            await refreshCustomerData();
        } else {
            await loadParkingStateFromBackend();
            await refreshHostAdminData();
        }
    } catch (error) {
        console.warn("Backend data refresh failed:", error);
        if (error.status === 401) {
            const expiredRole = currentRole;
            currentRole = null;
            customerAuthenticated = false;
            if (expiredRole === "customer") {
                storeCustomerToken(null);
                activeSession = null;
                currentReservation = null;
            } else {
                hostToken = null;
            }
            showOnlyScreen(roleScreen);
            const roleButton = document.getElementById(expiredRole === "host" ? "btn-select-host" : "btn-select-customer");
            roleButton.click();
            const errorElement = document.getElementById(expiredRole === "host" ? "host-error" : "customer-signin-error");
            errorElement.textContent = "Your session expired. Please sign in again.";
            errorElement.classList.remove("hidden");
        }
    }
}, 15000);

async function runExitPenaltyCheck(overrideMinutes = null) {
    const plateQuery = document.getElementById("exit-plate-input").value.trim().toUpperCase();
    const resultBox = document.getElementById("exit-result-box");
    resultBox.classList.remove("hidden");
    resultBox.replaceChildren();
    exitCheckResult = null;
    document.getElementById("confirm-exit-btn").classList.add("hidden");

    if (!plateQuery) {
        const message = document.createElement("p");
        message.className = "penalty-alert";
        message.textContent = "Enter the license plate scanned at exit.";
        resultBox.appendChild(message);
        return;
    }
    if (!hostToken) {
        const message = document.createElement("p");
        message.className = "penalty-alert";
        message.textContent = "Sign in as host before checking an exit.";
        resultBox.appendChild(message);
        return;
    }

    const checkButton = document.getElementById("check-exit-btn");
    checkButton.disabled = true;
    try {
        const result = await hostExitCheck(plateQuery, hostToken, overrideMinutes);
        exitCheckResult = result;
        const addRow = (label, value, valueClass = "") => {
            const row = document.createElement("div");
            row.className = "receipt-row";
            const labelElement = document.createElement("span");
            labelElement.textContent = label;
            const valueElement = document.createElement("strong");
            valueElement.className = valueClass;
            valueElement.textContent = value;
            row.append(labelElement, valueElement);
            resultBox.appendChild(row);
        };
        addRow("Scanned License Plate", result.plate);
        addRow("Parking Space / QR", `${result.spotId} (${result.qrId})`);
        addRow("Paid Duration", `${result.paidMinutes} min`);
        addRow("Time Parked", `${result.elapsedMinutes} min`);
        const hasPenalty = Boolean(result.hasPenalty);
        const fine = hasPenalty
            ? `FINE APPLIES (${result.overMinutes} min over · ${formatCurrency(result.penaltyAmount)})`
            : "NO FINE (Within Paid Time)";
        addRow("Fine Status", fine, hasPenalty ? "penalty-alert" : "penalty-ok");
        document.getElementById("confirm-exit-btn").classList.remove("hidden");
    } catch (error) {
        const message = document.createElement("p");
        message.className = "penalty-alert";
        message.textContent = error.message;
        resultBox.appendChild(message);
    } finally {
        checkButton.disabled = false;
    }
}

// LED OTOPARK TABELASI / LED PARKING SIGN
const LED_REFRESH_MS = 15000;
const MEDICINE_CAPACITY = 120;
const MEDICINE_STORAGE_KEY = "okan_smart_parking_medicine_occupied";
const ledBackBtn = document.getElementById("led-back-btn");

function getMedicineOccupied() {
    try {
        const value = Number.parseInt(localStorage.getItem(MEDICINE_STORAGE_KEY), 10);
        return Number.isInteger(value) ? Math.min(Math.max(value, 0), MEDICINE_CAPACITY) : 0;
    } catch {
        return 0;
    }
}

// %50 altı yeşil, %50-75 sarı, %75 üstü kırmızı. / Below 50% green, 50-75% yellow, above 75% red.
function getLedLevel(occupied, total) {
    const percent = total ? (occupied / total) * 100 : 0;
    if (percent < 50) return "green";
    return percent <= 75 ? "yellow" : "red";
}

function renderLedRow(key, occupied, total) {
    document.getElementById(`led-${key}`).dataset.level = getLedLevel(occupied, total);
    document.getElementById(`led-${key}-detail`).textContent = `${occupied} / ${total} spaces occupied`;
    document.getElementById(`led-${key}-free`).textContent = total - occupied;
    document.getElementById(`led-${key}-percent`).textContent = `${total ? Math.round((occupied / total) * 100) : 0}%`;
}

async function refreshLedDisplay() {
    renderLedRow("medicine", getMedicineOccupied(), MEDICINE_CAPACITY);
    const live = document.getElementById("led-live");
    try {
        const data = await getSpots();
        if (!Array.isArray(data?.spots) || !data.spots.length) throw new Error("Parking spot list is empty.");
        // Engelli yerleri genel kapasiteye dahil değildir. / Accessible spaces are not part of the general capacity.
        const spots = data.spots.filter(spot => !FIXED_ACCESSIBLE_SPOT_IDS.has(spot.id));
        const free = spots.filter(spot => spot.status === "available").length;
        renderLedRow("engineering", spots.length - free, spots.length);
        live.textContent = "LIVE";
        live.classList.remove("offline");
    } catch (error) {
        console.warn("LED display could not be refreshed:", error);
        document.getElementById("led-engineering-detail").textContent = "Live data unavailable";
        document.getElementById("led-engineering-free").textContent = "—";
        document.getElementById("led-engineering-percent").textContent = "—%";
        live.textContent = "OFFLINE";
        live.classList.add("offline");
    }
}

document.getElementById("btn-open-led").addEventListener("click", () => {
    stopQrScanner();
    document.getElementById("open-exit-check-btn").classList.add("hidden");
    roleBadge.classList.remove("host", "hidden");
    roleBadge.textContent = "LED Parking Sign";
    ledBackBtn.classList.remove("hidden");
    showOnlyScreen(ledScreen);
    refreshLedDisplay();
});

ledBackBtn.addEventListener("click", () => {
    ledBackBtn.classList.add("hidden");
    roleBadge.classList.add("hidden");
    document.getElementById("open-exit-check-btn").classList.remove("hidden");
    showOnlyScreen(roleScreen);
});

document.getElementById("led-medicine-edit").addEventListener("click", () => {
    const answer = window.prompt(`Occupied spaces in Medicine Parking (0-${MEDICINE_CAPACITY})`, getMedicineOccupied());
    if (answer === null) return;
    const value = Number(answer.trim());
    if (!answer.trim() || !Number.isInteger(value) || value < 0 || value > MEDICINE_CAPACITY) {
        window.alert(`Enter a whole number between 0 and ${MEDICINE_CAPACITY}.`);
        return;
    }
    try {
        localStorage.setItem(MEDICINE_STORAGE_KEY, String(value));
    } catch (error) {
        console.warn("Medicine count could not be saved:", error);
    }
    renderLedRow("medicine", value, MEDICINE_CAPACITY);
});

setInterval(() => {
    if (!ledScreen.classList.contains("hidden")) refreshLedDisplay();
}, LED_REFRESH_MS);

// URL'de ?qr=P06 gibi parametre varsa üyelikten sonra o QR akışına geç. / If the URL has a ?qr=P06 parameter, continue with it after membership.
(async function initFromUrlQr() {
    const customerLoginBox = document.getElementById("customer-login-box");
    const customerHomePanel = document.getElementById("customer-home-panel");
    customerHomePanel.insertBefore(customerLoginBox, customerHomePanel.children[1]);
    renderLandscaping();
    await Promise.allSettled([loadParkingStateFromBackend(), loadPricingFromBackend()]);

    const params = new URLSearchParams(window.location.search);
    const qrParam = params.get("qr");
    if (qrParam) {
        pendingQrCode = qrParam;
        document.getElementById("btn-select-customer").click();
    }
})();
