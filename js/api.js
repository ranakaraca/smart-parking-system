// Use the EC2 API while the static frontend is running locally; use the same-origin
// reverse proxy when the frontend itself is served from EC2. A window override supports other hosts.
const LOCAL_API_HOSTS = new Set(["localhost", "127.0.0.1"]);
const DEFAULT_API_BASE_URL = LOCAL_API_HOSTS.has(window.location.hostname)
    ? "http://63.180.218.113/api"
    : "/api";
const API_BASE_URL = (window.SMART_PARKING_API_BASE_URL || DEFAULT_API_BASE_URL).replace(/\/$/, "");
const CUSTOMER_TOKEN_KEY = "okan_smart_parking_customer_token";

function getStoredCustomerToken() {
    try {
        return localStorage.getItem(CUSTOMER_TOKEN_KEY);
    } catch {
        return null;
    }
}

function storeCustomerToken(token) {
    customerToken = token || null;

    try {
        if (customerToken) {
            localStorage.setItem(CUSTOMER_TOKEN_KEY, customerToken);
        } else {
            localStorage.removeItem(CUSTOMER_TOKEN_KEY);
        }
    } catch (error) {
        console.warn("Customer session could not be stored:", error);
    }
}

async function apiRequest(endpoint, options = {}) {
    const { token, ...fetchOptions } = options;

    const headers = {
        "Content-Type": "application/json",
        ...fetchOptions.headers
    };

    if (token) {
        headers.Authorization = `Bearer ${token}`;
    }

    let response;
    try {
        response = await fetch(`${API_BASE_URL}${endpoint}`, {
            ...fetchOptions,
            headers
        });
    } catch (error) {
        if (window.location.protocol === "https:" && API_BASE_URL.startsWith("http:")) {
            throw new Error("Tarayıcı güvenlik nedeniyle HTTPS sayfasından HTTP API'ye erişimi engelliyor. API için HTTPS adresi yapılandırın.");
        }
        throw new Error(`Backend'e bağlanılamadı: ${error.message || "ağ bağlantısını kontrol edin"}`);
    }

    const data = await response.json().catch(() => null);

    if (!response.ok) {
        const error = new Error(
            data?.message ||
            data?.error ||
            `API request failed: ${response.status}`
        );
        error.status = response.status;
        throw error;
    }

    return data;
}

async function downloadApiFile(endpoint, token, fallbackFilename) {
    const headers = token ? { Authorization: `Bearer ${token}` } : {};
    let response;
    try {
        response = await fetch(`${API_BASE_URL}${endpoint}`, { headers });
    } catch (error) {
        throw new Error(`Backend'e bağlanılamadı: ${error.message || "ağ bağlantısını kontrol edin"}`);
    }

    if (!response.ok) {
        const data = await response.json().catch(() => null);
        throw new Error(data?.message || data?.error || `API request failed: ${response.status}`);
    }

    const disposition = response.headers.get("Content-Disposition") || "";
    const filename = disposition.match(/filename\*?=(?:UTF-8''|\")?([^\";]+)/i)?.[1] || fallbackFilename;
    const blobUrl = URL.createObjectURL(await response.blob());
    const link = document.createElement("a");
    link.href = blobUrl;
    link.download = decodeURIComponent(filename.replace(/"/g, ""));
    document.body.appendChild(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
    return link.download;
}

// SPOTS

async function getSpots(token = null) {
    return apiRequest("/spots", { token });
}

async function resolveQr(code, token) {
    const query = new URLSearchParams({ code });
    return apiRequest(`/qr/resolve?${query}`, { token });
}

async function getPricing() {
    return apiRequest("/pricing");
}

// HOST

async function hostLogin(pin) {
    return apiRequest("/host/login", {
        method: "POST",
        body: JSON.stringify({ pin })
    });
}

async function updateHostSpotStatus(spotId, status, token, details = {}) {
    return apiRequest(`/host/spots/${encodeURIComponent(spotId)}/status`, {
        method: "PATCH",
        token,
        body: JSON.stringify({ status, ...details })
    });
}

async function registerHostPreArrival(spotId, plate, entryTimestamp, token, car = "car-dark") {
    return apiRequest(`/host/spots/${encodeURIComponent(spotId)}/pre-arrival`, {
        method: "POST",
        token,
        body: JSON.stringify({ plate, car, entryTimestamp })
    });
}

async function assignHostCameraEntry(spotId, plate, token, car = "car-dark") {
    return apiRequest(`/host/spots/${encodeURIComponent(spotId)}/camera-entry`, {
        method: "POST",
        token,
        body: JSON.stringify({ plate, car })
    });
}

async function downloadHostCameraEvents(token) {
    return downloadApiFile("/camera/events?format=csv", token, "camera-events.csv");
}

async function downloadHostCameraVisits(token) {
    return downloadApiFile("/camera/visits?format=csv", token, "camera-visits.csv");
}

async function resetHostParking(token) {
    return apiRequest("/host/reset", { method: "POST", token });
}

async function getHostVehicles(token) {
    return apiRequest("/host/vehicles", { token });
}

async function addHostVehicle(plate, token) {
    return apiRequest("/host/vehicles", {
        method: "POST",
        token,
        body: JSON.stringify({ plate })
    });
}

async function removeHostVehicle(plate, token) {
    return apiRequest(`/host/vehicles/${encodeURIComponent(plate)}`, {
        method: "DELETE",
        token
    });
}

async function hostExitCheck(plate, token, simulatedMinutes = null) {
    return apiRequest("/exit/check", {
        method: "POST",
        token,
        body: JSON.stringify({ plate, ...(simulatedMinutes !== null ? { simulatedMinutes } : {}) })
    });
}

async function hostExitLeave(plate, token, simulatedMinutes = null) {
    return apiRequest("/exit/leave", {
        method: "POST",
        token,
        body: JSON.stringify({ plate, ...(simulatedMinutes !== null ? { simulatedMinutes } : {}) })
    });
}

// CUSTOMER AUTHENTICATION

async function customerRegister(profile) {
    return apiRequest("/auth/register", {
        method: "POST",
        body: JSON.stringify(profile)
    });
}

async function customerLogin(email, password) {
    return apiRequest("/auth/login", {
        method: "POST",
        body: JSON.stringify({ email, password })
    });
}

async function getCustomerProfile(token) {
    return apiRequest("/customer/profile", { token });
}

async function updateCustomerProfile(profile, token) {
    return apiRequest("/customer/profile", {
        method: "PATCH",
        token,
        body: JSON.stringify(profile)
    });
}

// RESERVATIONS

async function createReservation(spotId, token) {
    return apiRequest("/reservations", {
        method: "POST",
        token,
        body: JSON.stringify({ spotId })
    });
}

async function getCurrentReservation(token) {
    return apiRequest("/reservations/current", { token });
}

async function cancelReservation(token) {
    return apiRequest("/reservations/current", {
        method: "DELETE",
        token
    });
}

// PARKING SESSIONS

async function payForParking(payload, token) {
    return apiRequest("/parking/sessions/pay", {
        method: "POST",
        token,
        body: JSON.stringify(payload)
    });
}

async function getActiveParking(token) {
    return apiRequest("/parking/sessions/active", { token });
}

async function endParking(token, spotId = null) {
    return apiRequest("/parking/sessions/end", {
        method: "POST",
        token,
        body: JSON.stringify(spotId ? { spotId } : {})
    });
}

async function getParkingHistory(token) {
    return apiRequest("/parking/history", { token });
}

// FINES

async function getCustomerFines(token) {
    return apiRequest("/fines", { token });
}

async function payFine(fineId, token) {
    return apiRequest(`/fines/${encodeURIComponent(fineId)}/pay`, {
        method: "POST",
        token
    });
}

// SUPPORT

async function createSupportRequest(message, token) {
    return apiRequest("/support/requests", {
        method: "POST",
        token,
        body: JSON.stringify({ message })
    });
}

async function getSupportRequests(token) {
    return apiRequest("/support/requests", { token });
}

async function updateSupportRequestStatus(requestId, status, token) {
    return apiRequest(`/host/support/${encodeURIComponent(requestId)}`, {
        method: "PATCH",
        token,
        body: JSON.stringify({ status })
    });
}
