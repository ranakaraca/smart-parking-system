const svgNS = "http://www.w3.org/2000/svg";
const HOST_PIN = "1234";
const STORAGE_KEY = "okan_smart_parking_qr_v2";
const HISTORY_STORAGE_KEY = `${STORAGE_KEY}_history`;
const FINES_STORAGE_KEY = `${STORAGE_KEY}_fines`;
const PROFILE_STORAGE_KEY = `${STORAGE_KEY}_profile`;
const ACCOUNTS_STORAGE_KEY = `${STORAGE_KEY}_accounts`;
const VEHICLES_STORAGE_KEY = `${STORAGE_KEY}_vehicles`;
const SUPPORT_STORAGE_KEY = `${STORAGE_KEY}_support`;
const PENALTY_PER_HOUR = 60; // Süre aşımı ceza ücreti (saat başı ₺60) / Overstay fine per hour (₺60)
const PASSWORD_HASH_ITERATIONS = 120000;
const TEST_ACCOUNT_PASSWORD = "12345678";
const TEST_ACCOUNT = {
    firstName: "Test",
    lastName: "Account",
    email: "test@example.com",
    plate: "34 TST 123",
    paymentMethod: "card",
    passwordSalt: "00112233445566778899aabbccddeeff",
    passwordHash: "23b8e77d3286f365a7c119d157d39d7c9003b439e726a9a8797d6d251edb1c5b"
};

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
const SOLAR_SPOT_IDS = new Set(["P24", "P25", "P26", "P27"]);
const FIXED_ACCESSIBLE_SPOT_IDS = new Set(["P37", "P38"]);

const defaultOccupied = {
    "P01": { car: "car-dark", plate: "34 ABC 101", paidMinutes: 120 },
    "P05": { car: "car-white", plate: "34 DEF 202", paidMinutes: 60 },
    "P28": { car: "car-dark", plate: "34 GHI 303", paidMinutes: 180 },
    "P31": { car: "car-white", plate: "34 JKL 404", paidMinutes: 60 }
};

const defaultUnavailable = ["P36"];

let currentRole = null; // "customer" | "host" / Current role: customer or host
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
let parkingState = loadParkingState();
let customerHistory = loadStoredArray(HISTORY_STORAGE_KEY, "History");
let customerFines = loadStoredArray(FINES_STORAGE_KEY, "Fine");
let customerAccounts = loadStoredArray(ACCOUNTS_STORAGE_KEY, "Accounts")
    .filter(account =>
        account
        && typeof account.email === "string"
        && typeof account.firstName === "string"
        && typeof account.lastName === "string"
        && typeof account.plate === "string"
        && /^[a-f0-9]{32}$/i.test(account.passwordSalt || "")
        && /^[a-f0-9]{64}$/i.test(account.passwordHash || "")
    )
    .map(account => ({ ...account, email: account.email.trim().toLowerCase() }));
const testAccountIndex = customerAccounts.findIndex(account => account.email === TEST_ACCOUNT.email);
if (testAccountIndex >= 0) {
    customerAccounts[testAccountIndex] = TEST_ACCOUNT;
} else {
    customerAccounts.push(TEST_ACCOUNT);
}
let customerProfile = loadCustomerProfile();
let vehicleRegistry = loadStoredArray(VEHICLES_STORAGE_KEY, "Vehicle")
    .filter(vehicle => vehicle && typeof vehicle.plate === "string")
    .map(vehicle => ({ ...vehicle, plate: vehicle.plate.trim().toUpperCase() }));
let supportRequests = loadStoredArray(SUPPORT_STORAGE_KEY, "Support")
    .filter(request => request && typeof request.message === "string" && typeof request.plate === "string");

function buildDefaultState() {
    const nowMs = Date.now();
    const state = {};
    ALL_SPOTS.forEach(({ spotId, qrId }) => {
        if (defaultOccupied[spotId]) {
            const info = defaultOccupied[spotId];
            state[spotId] = {
                qrId,
                status: "occupied",
                car: info.car,
                plate: info.plate,
                entryTimestamp: nowMs - 35 * 60 * 1000, // 35 dk önce girmiş varsayılan kayıt / Default session entered 35 minutes ago
                paidMinutes: info.paidMinutes,
                paidAmount: 50,
                paidAt: nowMs - 30 * 60 * 1000
            };
        } else if (FIXED_ACCESSIBLE_SPOT_IDS.has(spotId)) {
            state[spotId] = { qrId, status: "disabled" };
        } else if (defaultUnavailable.includes(spotId)) {
            state[spotId] = { qrId, status: "unavailable" };
        } else {
            state[spotId] = { qrId, status: "available" };
        }
    });
    return state;
}

function loadParkingState() {
    try {
        const saved = localStorage.getItem(STORAGE_KEY);
        if (saved) {
            const parsed = JSON.parse(saved);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
                console.warn("Storage could not be read: parking data has an invalid format.");
                return buildDefaultState();
            }
            const state = buildDefaultState();
            Object.entries(parsed).forEach(([savedSpotId, info]) => {
                const spotId = LEGACY_SPOT_TO_ID[savedSpotId] || savedSpotId;
                if (!SPOT_TO_QR[spotId] || !info || typeof info !== "object") return;
                state[spotId] = {
                    ...state[spotId],
                    ...info,
                    qrId: SPOT_TO_QR[spotId]
                };
                if (state[spotId].status === "disabled" && !FIXED_ACCESSIBLE_SPOT_IDS.has(spotId)) {
                    state[spotId].status = "available";
                }
            });
            FIXED_ACCESSIBLE_SPOT_IDS.forEach(spotId => {
                state[spotId] = { qrId: SPOT_TO_QR[spotId], status: "disabled" };
            });
            return state;
        }
    } catch (e) {
        console.warn("Storage could not be read:", e);
    }
    return buildDefaultState();
}

function saveParkingState() {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(parkingState));
    } catch (e) {
        console.warn("Storage could not be saved:", e);
    }
}

function loadStoredArray(key, label) {
    try {
        const saved = localStorage.getItem(key);
        if (!saved) return [];
        const value = JSON.parse(saved);
        if (Array.isArray(value)) {
            return value.map(item => {
                if (!item || typeof item !== "object" || !item.spotId) return item;
                const spotId = LEGACY_SPOT_TO_ID[item.spotId] || item.spotId;
                if (!SPOT_TO_QR[spotId]) return item;
                return { ...item, spotId, qrId: SPOT_TO_QR[spotId] };
            });
        }
        console.warn(`${label} data could not be read: expected a list.`);
    } catch (e) {
        console.warn(`${label} data could not be read:`, e);
    }
    return [];
}

function saveStoredValue(key, value, label) {
    try {
        localStorage.setItem(key, JSON.stringify(value));
        return true;
    } catch (e) {
        console.warn(`${label} data could not be saved:`, e);
        return false;
    }
}

function loadCustomerProfile() {
    try {
        const saved = localStorage.getItem(PROFILE_STORAGE_KEY);
        if (saved) {
            const profile = JSON.parse(saved);
            if (profile && typeof profile === "object") {
                return {
                    firstName: typeof profile.firstName === "string" ? profile.firstName : "",
                    lastName: typeof profile.lastName === "string" ? profile.lastName : "",
                    email: typeof profile.email === "string" ? profile.email.trim().toLowerCase() : "",
                    paymentMethod: profile.paymentMethod === "cash" ? "cash" : "card",
                    plate: typeof profile.plate === "string" ? profile.plate.trim().toUpperCase() : ""
                };
            }
        }
    } catch (e) {
        console.warn("Account details could not be read:", e);
    }
    return { firstName: "", lastName: "", email: "", paymentMethod: "card", plate: "" };
}

function saveCustomerProfile() {
    saveStoredValue(PROFILE_STORAGE_KEY, customerProfile, "Account details");
    const accountIndex = customerAccounts.findIndex(account => account.email === customerProfile.email);
    if (accountIndex >= 0) {
        customerAccounts[accountIndex] = { ...customerAccounts[accountIndex], ...customerProfile };
        saveCustomerAccounts();
    }
}

function saveCustomerAccounts() {
    return saveStoredValue(ACCOUNTS_STORAGE_KEY, customerAccounts, "Accounts");
}

function createPasswordSalt() {
    if (!window.crypto || !window.crypto.getRandomValues) {
        throw new Error("Secure password storage is not available in this browser.");
    }
    return Array.from(window.crypto.getRandomValues(new Uint8Array(16)))
        .map(value => value.toString(16).padStart(2, "0"))
        .join("");
}

async function hashCustomerPassword(password, saltHex) {
    if (!window.crypto || !window.crypto.subtle) {
        throw new Error("Secure password storage is not available in this browser.");
    }
    const salt = new Uint8Array(saltHex.match(/.{2}/g).map(byte => parseInt(byte, 16)));
    const key = await window.crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(password),
        "PBKDF2",
        false,
        ["deriveBits"]
    );
    const bits = await window.crypto.subtle.deriveBits({
        name: "PBKDF2",
        salt,
        iterations: PASSWORD_HASH_ITERATIONS,
        hash: "SHA-256"
    }, key, 256);
    return Array.from(new Uint8Array(bits))
        .map(value => value.toString(16).padStart(2, "0"))
        .join("");
}

function saveCustomerHistory() {
    saveStoredValue(HISTORY_STORAGE_KEY, customerHistory, "History");
}

function saveCustomerFines() {
    saveStoredValue(FINES_STORAGE_KEY, customerFines, "Fine");
}

function saveVehicleRegistry() {
    saveStoredValue(VEHICLES_STORAGE_KEY, vehicleRegistry, "Vehicle");
}

function saveSupportRequests() {
    saveStoredValue(SUPPORT_STORAGE_KEY, supportRequests, "Support");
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
            code = url.searchParams.get("qr") || code;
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
    return method === "cash" ? "Cash (pay at the host desk)" : "Credit / Debit Card";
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
    if (!activePlate) return null;
    const activeSpot = activeSpotId ? parkingState[activeSpotId] : null;
    if (activeSpot?.status === "occupied" && (activeSpot.plate || "").toUpperCase() === activePlate) {
        return [activeSpotId, activeSpot];
    }
    return Object.entries(parkingState).find(([, info]) =>
        info.status === "occupied" && (info.plate || "").toUpperCase() === activePlate
    ) || null;
}

function getCustomerReservation() {
    if (!activePlate) return null;
    return Object.entries(parkingState).find(([, info]) =>
        info.status === "reserved" && (info.reservedBy || "").toUpperCase() === activePlate
    ) || null;
}

function getExpiryTimestamp(info) {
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

        const spotInfo = parkingState[spotId] || { qrId, status: "available" };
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
        const isSelected = selectedMapSpotId === spotId || activeSpotId === spotId;
        const isSolarPowered = SOLAR_SPOT_IDS.has(spotId);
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
const roleBadge = document.getElementById("role-badge");
const switchRoleBtn = document.getElementById("switch-role-btn");

function showOnlyScreen(targetScreen) {
    [roleScreen, qrPaymentScreen, mapScreen, exitCheckScreen].forEach(sec => sec.classList.add("hidden"));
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
    const remaining = getExpiryTimestamp(info) - Date.now();
    const overdueMinutes = remaining < 0 ? Math.ceil(Math.abs(remaining) / 60000) : 0;
    const estimatedPenalty = overdueMinutes > 0
        ? Math.ceil(overdueMinutes / 60) * PENALTY_PER_HOUR
        : 0;

    status.className = `customer-status-tag ${remaining > 0 ? "active" : "expired"}`;
    status.textContent = remaining > 0 ? "Currently Parked" : "Time Expired";
    details.className = "customer-info-grid";
    details.append(
        createCustomerInfoItem("Parking Space", spotId),
        createCustomerInfoItem("License Plate", info.plate || activePlate),
        createCustomerInfoItem("Entry Time", formatTime(info.entryTimestamp || info.paidAt)),
        createCustomerInfoItem("Paid Duration", `${info.paidMinutes || 60} min`),
        createCustomerInfoItem("Time Remaining", formatRemainingTime(remaining), remaining <= 0),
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
        .filter(fine => (fine.plate || "").toUpperCase() === activePlate)
        .sort((a, b) => b.createdAt - a.createdAt);
    const activeParking = getCustomerParking();

    if (activeParking) {
        const [spotId, info] = activeParking;
        const overdueMinutes = Math.ceil((Date.now() - getExpiryTimestamp(info)) / 60000);
        if (overdueMinutes > 0) {
            const amount = Math.ceil(overdueMinutes / 60) * PENALTY_PER_HOUR;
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
        .filter(item => (item.plate || "").toUpperCase() === activePlate)
        .sort((a, b) => (b.paidAt || b.entryTimestamp || 0) - (a.paidAt || a.entryTimestamp || 0));

    userHistory.forEach(item => {
        const paid = item.paidAmount ? formatCurrency(item.paidAmount) : "—";
        const details = [
            `Entry: ${formatDateTime(item.entryTimestamp)}`,
            `Duration: ${item.paidMinutes || 60} min`,
            `Payment: ${paid}`
        ];
        if (item.endedAt) details.push(`Exit: ${formatDateTime(item.endedAt)}`);
        if (item.penaltyAmount > 0) details.push(`Fine: ${formatCurrency(item.penaltyAmount)}`);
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
    SOLAR_SPOT_IDS.forEach(spotId => {
        const info = parkingState[spotId] || { status: "available" };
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
        const activeSpot = Object.entries(parkingState).find(([, info]) =>
            info.status === "occupied" && (info.plate || "").toUpperCase() === vehicle.plate
        );
        const reservedSpot = Object.entries(parkingState).find(([, info]) =>
            info.status === "reserved" && (info.reservedBy || "").toUpperCase() === vehicle.plate
        );
        const status = activeSpot
            ? `Parked · ${activeSpot[0]}`
            : reservedSpot
                ? `Reserved · ${reservedSpot[0]}`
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
        .sort((a, b) => b.createdAt - a.createdAt)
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
        .sort((a, b) => b.createdAt - a.createdAt)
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

function continueCustomerSession() {
    showCustomerScanner();
    currentRole = "customer";
    enterMapView("customer");
    if (pendingQrCode) {
        const qrCode = pendingQrCode;
        pendingQrCode = null;
        handleScannedQr(qrCode);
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
document.getElementById("btn-select-customer").addEventListener("click", () => {
    document.getElementById("btn-select-customer").classList.add("active-choice");
    document.getElementById("btn-select-host").classList.remove("active-choice");
    document.getElementById("host-login-box").classList.add("hidden");
    customerAuthenticated = false;
    if (customerAccounts.length) {
        showCustomerSignIn();
    } else {
        showCustomerRegistration();
    }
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
document.getElementById("test-account-login-btn").addEventListener("click", () => {
    document.getElementById("signin-email").value = TEST_ACCOUNT.email;
    document.getElementById("signin-password").value = TEST_ACCOUNT_PASSWORD;
    document.getElementById("customer-signin-form").requestSubmit();
});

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
    if (customerAccounts.some(account => account.email === email)) {
        errorElement.textContent = "An account with this email already exists. Sign in instead.";
        errorElement.classList.remove("hidden");
        return;
    }

    const submitButton = event.currentTarget.querySelector('button[type="submit"]');
    submitButton.disabled = true;
    try {
        const passwordSalt = createPasswordSalt();
        const passwordHash = await hashCustomerPassword(password, passwordSalt);
        customerProfile = {
            firstName,
            lastName,
            email,
            plate,
            paymentMethod: document.getElementById("register-payment-method").value
        };
        customerAccounts.push({ ...customerProfile, passwordSalt, passwordHash });
        if (!saveCustomerAccounts()) {
            customerAccounts.pop();
            throw new Error("Account data could not be saved on this device. Check your browser storage settings and try again.");
        }
        saveCustomerProfile();
        errorElement.classList.add("hidden");
        continueCustomerSession();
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
    const account = customerAccounts.find(item => item.email === email);
    if (!account) {
        errorElement.textContent = "Email or password is incorrect.";
        errorElement.classList.remove("hidden");
        return;
    }

    const submitButton = event.currentTarget.querySelector('button[type="submit"]');
    submitButton.disabled = true;
    try {
        const passwordHash = await hashCustomerPassword(password, account.passwordSalt);
        if (passwordHash !== account.passwordHash) {
            errorElement.textContent = "Email or password is incorrect.";
            errorElement.classList.remove("hidden");
            return;
        }

        customerProfile = {
            firstName: account.firstName,
            lastName: account.lastName,
            email: account.email,
            paymentMethod: account.paymentMethod === "cash" ? "cash" : "card",
            plate: (account.plate || "").trim().toUpperCase()
        };
        saveCustomerProfile();
        errorElement.classList.add("hidden");
        continueCustomerSession();
    } catch (error) {
        errorElement.textContent = `Could not sign in: ${error.message}`;
        errorElement.classList.remove("hidden");
    } finally {
        submitButton.disabled = false;
    }
});

document.getElementById("start-qr-scan-btn").addEventListener("click", startQrScanner);
document.getElementById("stop-qr-scan-btn").addEventListener("click", stopQrScanner);

document.getElementById("vehicle-admin-form").addEventListener("submit", event => {
    event.preventDefault();
    const plate = document.getElementById("admin-vehicle-plate").value.trim().toUpperCase();
    const feedback = document.getElementById("vehicle-admin-feedback");
    if (!plate) return;
    if (vehicleRegistry.some(vehicle => vehicle.plate === plate)) {
        feedback.textContent = `${plate} is already registered.`;
        feedback.classList.add("error");
        feedback.classList.remove("hidden");
        return;
    }

    vehicleRegistry.unshift({ plate, createdAt: Date.now() });
    saveVehicleRegistry();
    renderAdminVehicleList();
    document.getElementById("admin-vehicle-plate").value = "";
    feedback.textContent = `${plate} was added to the vehicle list.`;
    feedback.classList.remove("error", "hidden");
});

document.getElementById("admin-vehicle-list").addEventListener("click", event => {
    const removeButton = event.target.closest("[data-remove-vehicle]");
    if (!removeButton) return;
    const plate = removeButton.dataset.removeVehicle;
    const isInUse = Object.values(parkingState).some(info =>
        (info.status === "occupied" && (info.plate || "").toUpperCase() === plate)
        || (info.status === "reserved" && (info.reservedBy || "").toUpperCase() === plate)
    );
    const feedback = document.getElementById("vehicle-admin-feedback");
    if (isInUse) {
        feedback.textContent = `${plate} cannot be removed while it is parked or reserved.`;
        feedback.classList.add("error");
        feedback.classList.remove("hidden");
        return;
    }

    vehicleRegistry = vehicleRegistry.filter(vehicle => vehicle.plate !== plate);
    saveVehicleRegistry();
    renderAdminVehicleList();
    feedback.textContent = `${plate} was removed from the vehicle list.`;
    feedback.classList.remove("error", "hidden");
});

document.getElementById("customer-support-form").addEventListener("submit", event => {
    event.preventDefault();
    const message = document.getElementById("support-message").value.trim();
    if (!message || !activePlate) return;
    supportRequests.unshift({
        id: `D${Date.now()}`,
        plate: activePlate,
        message,
        createdAt: Date.now(),
        status: "New"
    });
    saveSupportRequests();
    document.getElementById("support-message").value = "";
    renderSupportRequests();
});

document.getElementById("admin-support-list").addEventListener("click", event => {
    const resolveButton = event.target.closest("[data-resolve-support]");
    if (!resolveButton) return;
    const request = supportRequests.find(item => item.id === resolveButton.dataset.resolveSupport);
    if (!request) return;
    request.status = "Completed";
    saveSupportRequests();
    renderSupportRequests();
});

// QR Taraması -> Otomatik park yeri eşleşmesi / QR scan -> automatic parking space match
function handleScannedQr(rawCode) {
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
        if (customerAccounts.length) showCustomerSignIn();
        else showCustomerRegistration();
        return;
    }
    const currentVehicleSpot = Object.entries(parkingState).find(([, info]) =>
        info.status === "occupied" && (info.plate || "").toUpperCase() === plate
    );
    if (currentVehicleSpot && currentVehicleSpot[0] !== qrMatch.spotId) {
        errorElement.textContent =
            `${plate} already has an active parking session at ${currentVehicleSpot[0]}. End that session first.`;
        errorElement.classList.remove("hidden");
        return;
    }

    const spotInfo = parkingState[qrMatch.spotId] || { status: "available" };
    const isOwnOccupiedSpot = spotInfo.status === "occupied" && (spotInfo.plate || "").toUpperCase() === plate;
    const isOwnReservation = spotInfo.status === "reserved" && (spotInfo.reservedBy || "").toUpperCase() === plate;
    if (spotInfo.status !== "available" && !isOwnOccupiedSpot && !isOwnReservation) {
        errorElement.textContent =
            `${qrMatch.spotId} is currently ${getSpotStatusLabel(spotInfo).toLowerCase()} and is not available for payment.`;
        errorElement.classList.remove("hidden");
        return;
    }

    errorElement.classList.add("hidden");
    activeQrId = qrMatch.qrId;
    activeSpotId = qrMatch.spotId;
    activePlate = plate;
    currentRole = "customer";

    openQrPaymentScreen();
}

function openQrPaymentScreen() {
    const entryTs = parkingState[activeSpotId]?.entryTimestamp || Date.now();
    if (!parkingState[activeSpotId]?.entryTimestamp) {
        parkingState[activeSpotId] = {
            ...(parkingState[activeSpotId] || {}),
            qrId: activeQrId,
            status: parkingState[activeSpotId]?.status || "available",
            entryTimestamp: entryTs,
            plate: activePlate
        };
        saveParkingState();
    }

    document.getElementById("pay-qr-id").textContent = activeQrId;
    document.getElementById("pay-spot-id").textContent = activeSpotId;
    document.getElementById("pay-zone").textContent = getZoneName(activeSpotId);
    document.getElementById("pay-plate").textContent = activePlate;
    document.getElementById("pay-method").textContent = getPaymentMethodLabel();
    document.getElementById("pay-entry-time").textContent = formatTime(entryTs);

    selectedDurationMins = 60;
    selectedDurationPrice = 50;
    document.querySelectorAll(".dur-btn").forEach((b, idx) => b.classList.toggle("active", idx === 0));
    document.getElementById("pay-total-price").textContent = formatCurrency(50);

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
        selectedDurationPrice = Number(btn.dataset.price);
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
document.getElementById("complete-payment-btn").addEventListener("click", () => {
    const nowMs = Date.now();
    const existing = parkingState[activeSpotId] || {};
    const entryTs = existing.entryTimestamp || nowMs;
    const expireTs = nowMs + selectedDurationMins * 60 * 1000;

    parkingState[activeSpotId] = {
        qrId: activeQrId,
        status: "occupied",
        car: existing.car || "car-white",
        plate: activePlate,
        entryTimestamp: entryTs,
        paidMinutes: selectedDurationMins,
        paidAmount: selectedDurationPrice,
        paymentMethod: customerProfile.paymentMethod,
        paidAt: nowMs,
        expireTimestamp: expireTs,
        sessionId: existing.sessionId || `${activeSpotId}-${nowMs}`
    };
    const session = {
        sessionId: parkingState[activeSpotId].sessionId,
        spotId: activeSpotId,
        qrId: activeQrId,
        plate: activePlate,
        entryTimestamp: entryTs,
        paidAt: nowMs,
        paidMinutes: selectedDurationMins,
        paidAmount: selectedDurationPrice,
        paymentMethod: customerProfile.paymentMethod,
        status: "Active"
    };
    const historyIndex = customerHistory.findIndex(item => item.sessionId === session.sessionId);
    if (historyIndex >= 0) customerHistory[historyIndex] = { ...customerHistory[historyIndex], ...session };
    else customerHistory.unshift(session);
    saveParkingState();
    saveCustomerHistory();
    selectedMapSpotId = activeSpotId;

    document.getElementById("done-qr-spot").textContent = `${activeQrId} (${activeSpotId})`;
    document.getElementById("done-plate").textContent = activePlate;
    document.getElementById("done-payment-method").textContent = getPaymentMethodLabel();
    document.getElementById("done-duration").textContent = `${selectedDurationMins} min (${selectedDurationMins / 60} hr)`;
    document.getElementById("done-expire-time").textContent = formatTime(expireTs);

    document.getElementById("payment-form-view").classList.add("hidden");
    document.getElementById("payment-success-view").classList.remove("hidden");
    updateCustomerDashboard();
});

document.getElementById("view-map-after-pay-btn").addEventListener("click", () => {
    enterMapView("customer");
});

// Host Girişi / Host sign-in
document.getElementById("host-login-submit").addEventListener("click", () => {
    const pin = document.getElementById("host-pin-input").value.trim();
    if (pin === HOST_PIN) {
        document.getElementById("host-error").classList.add("hidden");
        currentRole = "host";
        enterMapView("host");
    } else {
        document.getElementById("host-error").classList.remove("hidden");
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
        document.getElementById("detail-desc").textContent =
            `License plate: ${info.plate || "—"} | Entry: ${formatTime(info.entryTimestamp)} | Paid duration: ${info.paidMinutes || 60} min`;
    } else {
        document.getElementById("detail-desc").textContent =
            `QR code: ${info.qrId} · Current status: ${statusText}.`;
    }
}

// Host Manuel Durum Güncelleme / Update a parking space status as host
document.querySelectorAll(".status-btn").forEach(btn => {
    btn.addEventListener("click", () => {
        if (!selectedMapSpotId) {
            alert("Select a parking space on the map first.");
            return;
        }
        if (FIXED_ACCESSIBLE_SPOT_IDS.has(selectedMapSpotId)) return;
        const newStatus = btn.dataset.setStatus;
        const current = parkingState[selectedMapSpotId] || {};
        if (newStatus === "occupied") {
            const plateForm = document.getElementById("host-plate-form");
            document.getElementById("host-plate-prompt").textContent =
                `Enter the vehicle license plate for ${selectedMapSpotId}`;
            document.getElementById("host-plate-confirm").textContent =
                `Set ${selectedMapSpotId} as Occupied`;
            document.getElementById("host-plate-input").value =
                current.status === "occupied" ? (current.plate || "") : "";
            document.getElementById("host-plate-error").classList.add("hidden");
            plateForm.classList.remove("hidden");
            document.getElementById("host-plate-input").focus();
            return;
        }

        parkingState[selectedMapSpotId] = {
            qrId: SPOT_TO_QR[selectedMapSpotId],
            status: newStatus,
            car: null,
            plate: null,
            entryTimestamp: null,
            paidMinutes: null,
            paidAmount: null,
            paidAt: null,
            expireTimestamp: null,
            sessionId: null,
            reservedBy: null,
            reservedAt: null
        };
        saveParkingState();
        renderMap();
        updateDetailPanel(selectedMapSpotId);
        if (currentRole === "customer") updateCustomerDashboard();
    });
});

document.getElementById("host-plate-form").addEventListener("submit", event => {
    event.preventDefault();
    const spotId = selectedMapSpotId;
    const plate = document.getElementById("host-plate-input").value.trim().toUpperCase();
    const error = document.getElementById("host-plate-error");
    if (!spotId || !plate || FIXED_ACCESSIBLE_SPOT_IDS.has(spotId)) {
        error.textContent = "Enter a valid license plate for the selected space.";
        error.classList.remove("hidden");
        return;
    }

    const current = parkingState[spotId] || {};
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

    const sameActiveVehicle = current.status === "occupied" && (current.plate || "").toUpperCase() === plate;
    parkingState[spotId] = {
        ...current,
        qrId: SPOT_TO_QR[spotId],
        status: "occupied",
        car: current.car || "car-dark",
        plate,
        entryTimestamp: sameActiveVehicle ? current.entryTimestamp : Date.now(),
        paidMinutes: sameActiveVehicle ? (current.paidMinutes || 60) : 60,
        paidAmount: sameActiveVehicle ? current.paidAmount : null,
        paidAt: sameActiveVehicle ? current.paidAt : null,
        expireTimestamp: sameActiveVehicle ? current.expireTimestamp : null,
        reservedBy: null,
        reservedAt: null
    };
    saveParkingState();
    document.getElementById("host-plate-form").classList.add("hidden");
    document.getElementById("host-plate-input").value = "";
    error.classList.add("hidden");
    renderMap();
    updateDetailPanel(spotId);
});

document.getElementById("host-plate-cancel").addEventListener("click", () => {
    document.getElementById("host-plate-form").classList.add("hidden");
    document.getElementById("host-plate-error").classList.add("hidden");
    document.getElementById("host-plate-input").value = "";
});

document.getElementById("reserve-spot-btn").addEventListener("click", () => {
    if (!selectedMapSpotId || !activePlate) return;
    const current = parkingState[selectedMapSpotId] || { qrId: SPOT_TO_QR[selectedMapSpotId], status: "available" };
    if (current.status !== "available" || getCustomerReservation()) {
        renderCustomerReservation();
        return;
    }

    parkingState[selectedMapSpotId] = {
        qrId: SPOT_TO_QR[selectedMapSpotId],
        status: "reserved",
        reservedBy: activePlate,
        reservedAt: Date.now()
    };
    saveParkingState();
    renderMap();
    updateCustomerDashboard();
    showCustomerFeedback(`${selectedMapSpotId} has been reserved for you.`);
});

document.getElementById("cancel-reservation-btn").addEventListener("click", () => {
    const reservation = getCustomerReservation();
    if (!reservation) return;
    const [spotId] = reservation;
    parkingState[spotId] = { qrId: SPOT_TO_QR[spotId], status: "available" };
    saveParkingState();
    renderMap();
    updateCustomerDashboard();
    showCustomerFeedback(`The reservation for ${spotId} was cancelled.`);
});

document.getElementById("customer-bottom-nav").querySelectorAll(".customer-nav-btn").forEach(button => {
    button.addEventListener("click", () => showCustomerTab(button.dataset.customerTab));
});

document.getElementById("customer-fines-list").addEventListener("click", event => {
    const payButton = event.target.closest("[data-pay-fine]");
    if (!payButton) return;
    const fine = customerFines.find(item => item.id === payButton.dataset.payFine);
    if (!fine || fine.paid) return;
    fine.paid = true;
    fine.paidAt = Date.now();
    saveCustomerFines();
    renderCustomerFines();
});

function finishCustomerParking() {
    const activeParking = getCustomerParking();
    if (!activeParking) return;

    const [spotId, info] = activeParking;
    const endedAt = Date.now();
    const overMinutes = Math.max(0, Math.ceil((endedAt - getExpiryTimestamp(info)) / 60000));
    const penaltyAmount = overMinutes > 0
        ? Math.ceil(overMinutes / 60) * PENALTY_PER_HOUR
        : 0;
    const sessionId = info.sessionId || `${spotId}-${info.paidAt || info.entryTimestamp || endedAt}`;
    const previousSession = customerHistory.find(item => item.sessionId === sessionId) || {};
    const completedSession = {
        ...previousSession,
        sessionId,
        spotId,
        qrId: info.qrId || SPOT_TO_QR[spotId],
        plate: activePlate,
        entryTimestamp: info.entryTimestamp,
        paidAt: info.paidAt,
        paidMinutes: info.paidMinutes || 60,
        paidAmount: info.paidAmount || 0,
        endedAt,
        status: "Completed",
        overMinutes,
        penaltyAmount
    };
    customerHistory = [
        completedSession,
        ...customerHistory.filter(item => item.sessionId !== sessionId)
    ];

    if (penaltyAmount > 0 && !customerFines.some(fine => fine.sessionId === sessionId)) {
        customerFines.unshift({
            id: `${sessionId}-fine`,
            sessionId,
            spotId,
            plate: activePlate,
            amount: penaltyAmount,
            overMinutes,
            createdAt: endedAt,
            paid: false
        });
    }

    parkingState[spotId] = { qrId: SPOT_TO_QR[spotId], status: "available" };
    saveParkingState();
    saveCustomerHistory();
    saveCustomerFines();
    activeSpotId = null;
    activeQrId = null;
    roleBadge.textContent = "Live Parking Map";
    renderMap();
    updateCustomerDashboard();
    showCustomerFeedback(
        penaltyAmount > 0
            ? `Parking ended. A fine of ${formatCurrency(penaltyAmount)} was added to My Fines.`
            : "Parking ended. No additional fine was incurred."
    );
}

document.getElementById("end-current-parking-btn").addEventListener("click", finishCustomerParking);

document.getElementById("customer-account-form").addEventListener("submit", event => {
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
    if (customerAccounts.some(account =>
        account.email === updatedEmail && account.email !== customerProfile.email
    )) {
        feedback.textContent = "An account with this email already exists.";
        feedback.classList.add("error");
        feedback.classList.remove("hidden");
        return;
    }

    const previousEmail = customerProfile.email;
    const accountIndex = customerAccounts.findIndex(account => account.email === previousEmail);
    if (accountIndex >= 0) {
        customerAccounts[accountIndex] = { ...customerAccounts[accountIndex], email: updatedEmail };
        saveCustomerAccounts();
    }
    const previousPlate = activePlate;
    activePlate = updatedPlate;
    customerProfile.firstName = document.getElementById("account-first-name").value.trim();
    customerProfile.lastName = document.getElementById("account-last-name").value.trim();
    customerProfile.email = updatedEmail;
    customerProfile.paymentMethod = document.getElementById("account-payment-method").value;
    customerProfile.plate = updatedPlate;
    Object.values(parkingState).forEach(info => {
        if ((info.plate || "").toUpperCase() === previousPlate) info.plate = updatedPlate;
        if ((info.reservedBy || "").toUpperCase() === previousPlate) info.reservedBy = updatedPlate;
    });
    customerHistory.forEach(item => {
        if ((item.plate || "").toUpperCase() === previousPlate) item.plate = updatedPlate;
    });
    customerFines.forEach(fine => {
        if ((fine.plate || "").toUpperCase() === previousPlate) fine.plate = updatedPlate;
    });

    saveCustomerProfile();
    saveParkingState();
    saveCustomerHistory();
    saveCustomerFines();
    document.getElementById("account-plate-input").value = updatedPlate;
    feedback.textContent = "Your account details have been updated.";
    feedback.classList.remove("error", "hidden");
    roleBadge.textContent = activeSpotId
        ? `Active Space: ${activeSpotId} (${activeQrId})`
        : "Live Parking Map";
    renderMap();
    updateCustomerDashboard();
});

document.getElementById("customer-logout-btn").addEventListener("click", () => {
    stopQrScanner();
    currentRole = null;
    customerAuthenticated = false;
    activePlate = "";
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

document.getElementById("reset-demo-btn").addEventListener("click", () => {
    parkingState = buildDefaultState();
    saveParkingState();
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
    document.getElementById("detail-desc").textContent = "The map has been reset to its default state.";
});

// Rol Değiştir / Switch roles
switchRoleBtn.addEventListener("click", () => {
    stopQrScanner();
    currentRole = null;
    customerAuthenticated = false;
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

// ÇIKIŞTA PLAKA OKUMA & SÜRE / CEZA KONTROLÜ / READ EXIT PLATE & CHECK DURATION / FINES
document.getElementById("open-exit-check-btn").addEventListener("click", () => {
    // Kayıtlı ilk dolu aracın plakasını kolaylık için öner / Suggest the first occupied vehicle's plate for convenience
    const occupiedEntry = Object.values(parkingState).find(v => v.status === "occupied" && v.plate);
    if (occupiedEntry && !document.getElementById("exit-plate-input").value) {
        document.getElementById("exit-plate-input").value = occupiedEntry.plate;
    }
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
    simulatedStayOverride = null;
});

setInterval(() => {
    if (currentRole !== "customer" || mapScreen.classList.contains("hidden")) return;
    renderCurrentParkingCard();
    const activeTab = document.querySelector(".customer-nav-btn.active")?.dataset.customerTab;
    if (activeTab === "penalties") renderCustomerFines();
}, 1000);

function runExitPenaltyCheck(overrideMinutes = null) {
    const plateQuery = document.getElementById("exit-plate-input").value.trim().toUpperCase();
    const resultBox = document.getElementById("exit-result-box");
    resultBox.classList.remove("hidden");

    if (!plateQuery) {
        resultBox.innerHTML = `<p class="penalty-alert">Enter the license plate scanned at exit.</p>`;
        return;
    }

    const foundEntry = Object.entries(parkingState).find(
        ([, info]) => info.status === "occupied" && (info.plate || "").toUpperCase() === plateQuery
    );

    if (!foundEntry) {
        resultBox.innerHTML = `
            <div class="receipt-row"><span>License Plate</span><strong>${plateQuery}</strong></div>
            <p class="penalty-alert">No active parking session was found for this license plate.</p>
        `;
        return;
    }

    const [spotId, info] = foundEntry;
    const paidMinutes = info.paidMinutes || 60;
    const elapsedMinutes = overrideMinutes !== null
        ? overrideMinutes
        : Math.max(1, Math.round((Date.now() - (info.entryTimestamp || Date.now())) / 60000));

    const overMinutes = elapsedMinutes - paidMinutes;
    const hasPenalty = overMinutes > 0;
    const penaltyAmount = hasPenalty ? Math.ceil(overMinutes / 60) * PENALTY_PER_HOUR : 0;

    resultBox.innerHTML = `
        <div class="receipt-row"><span>Scanned License Plate</span><strong>${plateQuery}</strong></div>
        <div class="receipt-row"><span>Parking Space / QR</span><strong>${spotId} (${info.qrId})</strong></div>
        <div class="receipt-row"><span>Paid Duration</span><strong>${paidMinutes} min</strong></div>
        <div class="receipt-row"><span>Time Parked</span><strong>${elapsedMinutes} min</strong></div>
        <div class="receipt-row">
            <span>Fine Status</span>
            <strong class="${hasPenalty ? "penalty-alert" : "penalty-ok"}">
                ${hasPenalty
                    ? `FINE APPLIES (${overMinutes} min over · ${formatCurrency(penaltyAmount)})`
                    : "NO FINE (Within Paid Time)"}
            </strong>
        </div>
    `;
}

// URL'de ?qr=P06 gibi parametre varsa üyelikten sonra o QR akışına geç. / If the URL has a ?qr=P06 parameter, continue with it after membership.
(function initFromUrlQr() {
    const customerLoginBox = document.getElementById("customer-login-box");
    const customerHomePanel = document.getElementById("customer-home-panel");
    customerHomePanel.insertBefore(customerLoginBox, customerHomePanel.children[1]);
    renderLandscaping();
    renderMap();

    const params = new URLSearchParams(window.location.search);
    const qrParam = params.get("qr");
    if (qrParam) {
        pendingQrCode = qrParam;
        document.getElementById("btn-select-customer").click();
    }
})();