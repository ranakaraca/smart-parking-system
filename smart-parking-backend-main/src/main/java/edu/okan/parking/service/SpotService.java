package edu.okan.parking.service;

import edu.okan.parking.data.Rows;
import edu.okan.parking.domain.ParkingRules;
import edu.okan.parking.web.ApiException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.jdbc.core.RowCallbackHandler;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.sql.Timestamp;
import java.time.DateTimeException;
import java.time.Instant;
import java.util.*;

/** Parking map, QR resolution and the host's manual spot controls. */
@Service
public class SpotService {

    private final JdbcTemplate db;

    public SpotService(JdbcTemplate db) {
        this.db = db;
    }

    // ------------------------------------------------------------------ queries shared by services

    public Map<String, Object> getSpot(String spotId) {
        List<Map<String, Object>> r = db.query("select * from spots where id = ?", Rows.SPOT, spotId);
        if (r.isEmpty()) throw ApiException.notFound("Spot " + spotId + " not found");
        return r.get(0);
    }

    /** Row-locks the spot for the rest of the transaction (prevents double booking). */
    public Map<String, Object> lockSpot(String spotId) {
        List<Map<String, Object>> r = db.query("select * from spots where id = ? for update", Rows.SPOT, spotId);
        if (r.isEmpty()) throw ApiException.notFound("Spot " + spotId + " not found");
        return r.get(0);
    }

    public void setStatus(String spotId, String status) {
        db.update("update spots set status = ? where id = ?", status, spotId);
    }

    public Optional<Map<String, Object>> activeSessionByPlate(String plate) {
        return first(db.query("select * from parking_sessions where plate = ? and status = 'Active'", Rows.SESSION, plate));
    }

    public Optional<Map<String, Object>> activeSessionBySpot(String spotId) {
        return first(db.query("select * from parking_sessions where spot_id = ? and status = 'Active'", Rows.SESSION, spotId));
    }

    public Optional<String> activeReservationPlate(String spotId) {
        return first(db.queryForList("select plate from reservations where spot_id = ? and status = 'active'", String.class, spotId));
    }

    public Optional<String> activeReservationSpot(String plate) {
        return first(db.queryForList("select spot_id from reservations where plate = ? and status = 'active'", String.class, plate));
    }

    private static <T> Optional<T> first(List<T> l) {
        return l.isEmpty() ? Optional.empty() : Optional.of(l.get(0));
    }

    // ------------------------------------------------------------------ GET /api/spots

    public Map<String, Object> listSpots(boolean includePlates) {
        List<Map<String, Object>> spots = db.query("select * from spots order by id", Rows.SPOT);

        Map<String, Integer> counts = new LinkedHashMap<>();
        for (String s : List.of("available", "occupied", "disabled", "reserved", "unavailable")) counts.put(s, 0);
        for (Map<String, Object> s : spots) counts.merge((String) s.get("status"), 1, Integer::sum);

        if (includePlates) {   // host view: show who is where
            Map<String, Map<String, Object>> occupant = new HashMap<>();
            db.query("select spot_id, plate, entry_timestamp, paid_minutes from parking_sessions where status = 'Active'",
                    (RowCallbackHandler) rs -> occupant.put(rs.getString("spot_id"), Rows.of(
                            "plate", rs.getString("plate"),
                            "entryTimestamp", Rows.ms(rs.getTimestamp("entry_timestamp")),
                            "paidMinutes", rs.getInt("paid_minutes"))));
            Map<String, String> reserver = new HashMap<>();
            db.query("select spot_id, plate from reservations where status = 'active'",
                    (RowCallbackHandler) rs -> { reserver.put(rs.getString(1), rs.getString(2)); });
            for (Map<String, Object> s : spots) {
                Map<String, Object> parked = occupant.get(s.get("id"));
                s.put("plate", parked == null ? null : parked.get("plate"));
                s.put("entryTimestamp", parked == null ? null : parked.get("entryTimestamp"));
                s.put("paidMinutes", parked == null ? null : parked.get("paidMinutes"));
                s.put("reservedBy", reserver.get(s.get("id")));
            }
        }

        Map<String, Object> summary = Rows.of("total", spots.size());
        summary.putAll(counts);
        return Rows.of("summary", summary, "spots", spots);
    }

    // ------------------------------------------------------------------ GET /api/qr/resolve

    public Map<String, Object> resolveQr(String code, String plate) {
        String spotId = ParkingRules.parseSpotCode(code)
                .orElseThrow(() -> ApiException.badRequest("QR code does not match a parking space (P01–P61)"));
        String qrToken = ParkingRules.extractQrToken(code);
        Map<String, Object> spot = getSpot(spotId);
        String status = (String) spot.get("status");

        String reason = null;
        Optional<Map<String, Object>> parkedElsewhere = activeSessionByPlate(plate)
                .filter(s -> !spotId.equals(s.get("spotId")));
        if (parkedElsewhere.isPresent()) {
            reason = "Vehicle already has an active session at " + parkedElsewhere.get().get("spotId");
        } else {
            switch (status) {
                case "available" -> {
                    Optional<String> ownReservation = activeReservationSpot(plate);
                    if (ownReservation.isPresent())
                        reason = "You have a reservation at " + ownReservation.get() + " — cancel it first or scan that spot";
                }
                case "occupied" -> {
                    boolean mine = activeSessionBySpot(spotId).map(s -> plate.equals(s.get("plate"))).orElse(false);
                    if (!mine) reason = "Spot is occupied";
                }
                case "reserved" -> {
                    boolean mine = activeReservationPlate(spotId).map(plate::equals).orElse(false);
                    if (!mine) reason = "Spot is reserved by another vehicle";
                }
                case "disabled" -> reason = "Accessible space — please contact the host desk";
                default -> reason = "Spot is unavailable";
            }
        }

        Map<String, Object> res = Rows.of(
                "qrId", qrToken != null && qrToken.matches("^[PQ]\\d{2}$") ? qrToken : spotId,
                "spotId", spotId,
                "zone", spot.get("zone"),
                "status", status,
                "solarPowered", spot.get("solarPowered"),
                "canProceed", reason == null);
        if (reason != null) res.put("reason", reason);
        return res;
    }

    // ------------------------------------------------------------------ PATCH /api/host/spots/{id}/status

    @Transactional
    public Map<String, Object> hostUpdateStatus(String spotId, String status, String plateRaw, String car, Integer paidMinutes) {
        if (!ParkingRules.isValidSpotId(spotId)) throw ApiException.badRequest("Invalid spot id");
        Map<String, Object> spot = lockSpot(spotId);
        if (Boolean.TRUE.equals(spot.get("accessible")))
            throw ApiException.forbidden("Accessible spots P37 and P38 cannot be modified");
        if (status == null || !Set.of("available", "occupied", "unavailable").contains(status))
            throw ApiException.badRequest("status must be available, occupied or unavailable");

        Timestamp now = Timestamp.from(Instant.now());
        switch (status) {
            case "occupied" -> {
                String plate = ParkingRules.normalizePlate(plateRaw);
                if (!ParkingRules.isValidPlate(plate)) throw ApiException.badRequest("plate is required when setting occupied");
                Optional<Map<String, Object>> existing = activeSessionByPlate(plate);
                if (existing.isPresent() && !spotId.equals(existing.get().get("spotId")))
                    throw ApiException.conflict("Vehicle " + plate + " is already parked at " + existing.get().get("spotId"));
                closeActive(spotId, now);
                int minutes = paidMinutes == null ? 0 : Math.max(0, paidMinutes);
                db.update("""
                        insert into parking_sessions (spot_id, qr_id, plate, car, source, entry_timestamp,
                                                      paid_minutes, paid_amount, expire_timestamp, status)
                        values (?, ?, ?, ?, 'host', ?, ?, 0, ?, 'Active')""",
                        spotId, spotId, plate, car, now, minutes,
                        new Timestamp(now.getTime() + minutes * 60_000L));
                // a vehicle can't keep a reservation somewhere else once it is parked
                db.update("update reservations set status = 'cancelled', ended_at = ? where plate = ? and status = 'active'", now, plate);
            }
            case "available", "unavailable" -> closeActive(spotId, now);
            default -> { }
        }
        setStatus(spotId, status);
        return Rows.of("spot", getSpot(spotId));
    }

    /**
     * Seeds a vehicle that was already parked before camera logging began.
     * The parking session and its manual entry event are committed together so the next camera
     * read can be inferred as the exit and the visit has a usable start time in reports.
     */
    @Transactional
    public Map<String, Object> hostRegisterPreArrival(String spotId, String plateRaw, String car, Long entryTimestamp) {
        String plate = requireHostParkingTarget(spotId, plateRaw);
        Timestamp now = Timestamp.from(Instant.now());
        Timestamp entry = requireEntryTimestamp(entryTimestamp, now);
        ensurePlateIsNotAlreadyParked(plate);

        closeActive(spotId, now);
        Map<String, Object> session = createUnmeteredHostSession(spotId, plate, car, entry, now);
        Map<String, Object> event = db.queryForObject("""
                insert into camera_events (plate, direction, event_time, source, lot, note, session_id)
                values (?, 'entry', ?, 'manual', ?, ?, null) returning *""",
                Rows.CAMERA_EVENT, plate, entry, "Main parking lot", "Admin entered pre-arrival vehicle");
        setStatus(spotId, "occupied");

        return Rows.of("spot", getSpot(spotId), "session", session, "entryEvent", event);
    }

    /**
     * Associates a plate already read by the entrance camera with its selected cell.
     * This deliberately creates no camera event; it uses the camera's existing entry timestamp.
     */
    @Transactional
    public Map<String, Object> hostAssignCameraEntry(String spotId, String plateRaw, String car) {
        String plate = requireHostParkingTarget(spotId, plateRaw);
        Timestamp now = Timestamp.from(Instant.now());
        ensurePlateIsNotAlreadyParked(plate);

        List<Map<String, Object>> lastEvents = db.query("""
                select * from camera_events where plate = ?
                 order by event_time desc, id desc limit 1""", Rows.CAMERA_EVENT, plate);
        if (lastEvents.isEmpty()
                || !"entry".equals(lastEvents.get(0).get("direction"))
                || !"camera".equals(lastEvents.get(0).get("source"))) {
            throw ApiException.conflict("No unpaired entrance camera read was found for " + plate);
        }

        Timestamp entry = new Timestamp((Long) lastEvents.get(0).get("eventTime"));
        closeActive(spotId, now);
        Map<String, Object> session = createUnmeteredHostSession(spotId, plate, car, entry, now);
        setStatus(spotId, "occupied");

        return Rows.of("spot", getSpot(spotId), "session", session, "cameraEntry", lastEvents.get(0));
    }

    private String requireHostParkingTarget(String spotId, String plateRaw) {
        if (!ParkingRules.isValidSpotId(spotId)) throw ApiException.badRequest("Invalid spot id");
        Map<String, Object> spot = lockSpot(spotId);
        if (Boolean.TRUE.equals(spot.get("accessible")))
            throw ApiException.forbidden("Accessible spots P37 and P38 cannot be modified");
        String plate = ParkingRules.normalizePlate(plateRaw);
        if (!ParkingRules.isValidPlate(plate))
            throw ApiException.badRequest("plate is required when assigning a vehicle to a spot");
        return plate;
    }

    private void ensurePlateIsNotAlreadyParked(String plate) {
        Optional<Map<String, Object>> existing = activeSessionByPlate(plate);
        if (existing.isPresent())
            throw ApiException.conflict("Vehicle " + plate + " is already parked at " + existing.get().get("spotId"));
    }

    private Timestamp requireEntryTimestamp(Long entryTimestamp, Timestamp now) {
        if (entryTimestamp == null) throw ApiException.badRequest("entryTimestamp is required");
        try {
            Instant entry = Instant.ofEpochMilli(entryTimestamp);
            if (entry.isAfter(now.toInstant().plusSeconds(10 * 60L)))
                throw ApiException.badRequest("entryTimestamp cannot be more than 10 minutes in the future");
            return Timestamp.from(entry);
        } catch (DateTimeException error) {
            throw ApiException.badRequest("entryTimestamp is invalid");
        }
    }

    private Map<String, Object> createUnmeteredHostSession(String spotId, String plate, String car,
                                                            Timestamp entry, Timestamp now) {
        Map<String, Object> session = db.queryForObject("""
                insert into parking_sessions (spot_id, qr_id, plate, car, source, entry_timestamp,
                                              paid_minutes, paid_amount, expire_timestamp, status)
                values (?, ?, ?, ?, 'host', ?, 0, 0, ?, 'Active') returning *""",
                Rows.SESSION, spotId, spotId, plate, car, entry, entry);
        db.update("update reservations set status = 'cancelled', ended_at = ? where plate = ? and status = 'active'",
                now, plate);
        return session;
    }

    /** Ends any active session / reservation on a spot without issuing fines (host override). */
    private void closeActive(String spotId, Timestamp now) {
        db.update("update reservations set status = 'cancelled', ended_at = ? where spot_id = ? and status = 'active'", now, spotId);
        db.update("update parking_sessions set status = 'Completed', ended_at = ? where spot_id = ? and status = 'Active'",
                now, spotId);
    }

    // ------------------------------------------------------------------ POST /api/host/reset

    @Transactional
    public Map<String, Object> reset() {
        db.execute("select reset_parking_demo()");
        return Rows.of("reset", true, "spots", db.query("select * from spots order by id", Rows.SPOT));
    }
}
