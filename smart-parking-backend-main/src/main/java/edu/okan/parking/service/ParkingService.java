package edu.okan.parking.service;

import edu.okan.parking.config.AppProperties;
import edu.okan.parking.data.Rows;
import edu.okan.parking.domain.ParkingRules;
import edu.okan.parking.web.ApiException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.math.BigDecimal;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.List;
import java.util.Map;
import java.util.Optional;

/** Parking sessions: pay/extend, active status, end, history and exit-gate checks. */
@Service
public class ParkingService {

    private final JdbcTemplate db;
    private final SpotService spots;
    private final AppProperties props;
    private final PricingService pricing;

    public ParkingService(JdbcTemplate db, SpotService spots, AppProperties props, PricingService pricing) {
        this.db = db;
        this.spots = spots;
        this.props = props;
        this.pricing = pricing;
    }

    public record PayInput(String spotId, String qrId, Integer paidMinutes, BigDecimal paidAmount, String paymentMethod) {}

    // ------------------------------------------------------------------ POST /api/parking/sessions/pay

    @Transactional
    public Map<String, Object> pay(String plate, PayInput in, String defaultPaymentMethod) {
        String spotId = ParkingRules.parseSpotCode(in.spotId())
                .orElseThrow(() -> ApiException.badRequest("spotId must be P01–P61"));
        Integer minutes = in.paidMinutes();
        if (minutes == null || !ParkingRules.TARIFF.containsKey(minutes))
            throw ApiException.badRequest("paidMinutes must be one of " + ParkingRules.TARIFF.keySet());
        int price = pricing.current().prices().get(minutes);   // fixed tariff, or occupancy-based if DYNAMIC_PRICING=true
        if (in.paidAmount() != null && in.paidAmount().compareTo(BigDecimal.valueOf(price)) != 0)
            throw ApiException.badRequest("paidAmount does not match the current price (" + price + " for " + minutes
                    + " min, see GET /api/pricing)");
        String method = in.paymentMethod() != null ? in.paymentMethod().trim().toLowerCase() : defaultPaymentMethod;
        if (!ParkingRules.isValidPaymentMethod(method)) throw ApiException.badRequest("paymentMethod must be card or cash");

        Map<String, Object> spot = spots.lockSpot(spotId);
        String status = (String) spot.get("status");
        Timestamp now = Timestamp.from(Instant.now());
        long sessionId;

        Optional<Map<String, Object>> current = spots.activeSessionByPlate(plate);
        if (current.isPresent()) {
            Map<String, Object> s = current.get();
            if (!spotId.equals(s.get("spotId")))
                throw ApiException.conflict("Vehicle already has an active session at " + s.get("spotId"));
            // extend: expiry is always entry + total paid minutes (overdue time is not forgiven)
            sessionId = (Long) s.get("id");
            db.update("""
                    update parking_sessions
                       set paid_minutes = paid_minutes + ?,
                           paid_amount  = paid_amount + ?,
                           payment_method = ?,
                           expire_timestamp = entry_timestamp + make_interval(mins => paid_minutes + ?::int)
                     where id = ?""", minutes, price, method, minutes, sessionId);
        } else {
            boolean reservedByMe = "reserved".equals(status)
                    && spots.activeReservationPlate(spotId).map(plate::equals).orElse(false);
            if (!"available".equals(status) && !reservedByMe)
                throw ApiException.conflict("Spot " + spotId + " is " + status);
            spots.activeReservationSpot(plate).filter(r -> !r.equals(spotId)).ifPresent(r -> {
                throw ApiException.conflict("You have a reservation at " + r + " — cancel it first");
            });

            String qrId = in.qrId() != null && !in.qrId().isBlank() ? in.qrId().trim().toUpperCase() : spotId;
            sessionId = db.queryForObject("""
                    insert into parking_sessions (spot_id, qr_id, plate, source, entry_timestamp, paid_minutes,
                                                  paid_amount, payment_method, expire_timestamp, status)
                    values (?, ?, ?, 'customer', ?, ?, ?, ?, ?, 'Active') returning id""", Long.class,
                    spotId, qrId, plate, now, minutes, price, method, new Timestamp(now.getTime() + minutes * 60_000L));

            db.update("update reservations set status = 'converted', ended_at = ? where plate = ? and status = 'active'", now, plate);
            spots.setStatus(spotId, "occupied");
        }

        db.update("insert into payments (session_id, plate, minutes, amount, payment_method) values (?, ?, ?, ?, ?)",
                sessionId, plate, minutes, price, method);

        Map<String, Object> session = db.queryForObject("select * from parking_sessions where id = ?", Rows.SESSION, sessionId);
        return Rows.of("session", withLiveFields(session, System.currentTimeMillis()), "spot", spots.getSpot(spotId));
    }

    // ------------------------------------------------------------------ GET /api/parking/sessions/active

    public Map<String, Object> active(String plate) {
        return spots.activeSessionByPlate(plate)
                .map(s -> Rows.of("active", true, "session", withLiveFields(s, System.currentTimeMillis())))
                .orElseGet(() -> Rows.of("active", false, "session", null));
    }

    /** Adds remainingMs / overdueMinutes / estimatedPenalty to a session map. */
    public static Map<String, Object> withLiveFields(Map<String, Object> s, long nowMs) {
        int paid = (Integer) s.get("paidMinutes");
        long expire = (Long) s.get("expireTimestamp");
        long entry = (Long) s.get("entryTimestamp");
        boolean metered = paid > 0;   // host-created sessions without paid time are not fined
        long over = metered ? ParkingRules.overMinutes(ParkingRules.elapsedMinutes(entry, nowMs), paid) : 0;
        s.put("remainingMs", metered ? Math.max(0, expire - nowMs) : null);
        s.put("overdueMinutes", over);
        s.put("estimatedPenalty", ParkingRules.penaltyFor(over));
        return s;
    }

    // ------------------------------------------------------------------ POST /api/parking/sessions/end

    @Transactional
    public Map<String, Object> end(String plate, String spotIdRaw) {
        return end(plate, spotIdRaw, null);
    }

    /** elapsedOverride (from the exit gate) replaces the real elapsed time when computing the fine. */
    private Map<String, Object> end(String plate, String spotIdRaw, Long elapsedOverride) {
        Map<String, Object> s = spots.activeSessionByPlate(plate)
                .orElseThrow(() -> ApiException.notFound("No active parking session for this vehicle"));
        String spotId = (String) s.get("spotId");
        if (spotIdRaw != null && !spotIdRaw.isBlank()
                && !ParkingRules.parseSpotCode(spotIdRaw).map(spotId::equals).orElse(false))
            throw ApiException.conflict("Vehicle is parked at " + spotId + ", not " + spotIdRaw);

        spots.lockSpot(spotId);
        // re-read under the lock in case it was ended concurrently
        s = spots.activeSessionByPlate(plate)
                .orElseThrow(() -> ApiException.notFound("No active parking session for this vehicle"));
        long sessionId = (Long) s.get("id");
        long nowMs = System.currentTimeMillis();
        Timestamp now = new Timestamp(nowMs);
        int paid = (Integer) s.get("paidMinutes");
        long elapsed = elapsedOverride != null
                ? elapsedOverride
                : ParkingRules.elapsedMinutes((Long) s.get("entryTimestamp"), nowMs);
        long over = paid > 0 ? ParkingRules.overMinutes(elapsed, paid) : 0;

        Map<String, Object> fine = null;
        if (over > 0) {
            int amount = ParkingRules.penaltyFor(over);
            fine = db.queryForObject("""
                    insert into fines (session_id, plate, spot_id, over_minutes, amount, paid)
                    values (?, ?, ?, ?, ?, false) returning *""", Rows.FINE, sessionId, plate, spotId, over, amount);
        }

        db.update("update parking_sessions set status = 'Completed', ended_at = ?, over_minutes = ? where id = ?",
                now, over, sessionId);
        spots.setStatus(spotId, "available");

        Map<String, Object> completed = db.queryForObject("select * from parking_sessions where id = ?", Rows.SESSION, sessionId);
        return Rows.of("completedSession", completed, "fineCreated", fine, "spotStatus", "available");
    }

    // ------------------------------------------------------------------ GET /api/parking/history

    public Map<String, Object> history(String plate) {
        List<Map<String, Object>> items = db.query("""
                select * from parking_sessions where plate = ?
                order by entry_timestamp desc limit 200""", Rows.SESSION, plate);
        long nowMs = System.currentTimeMillis();
        for (Map<String, Object> s : items) if ("Active".equals(s.get("status"))) withLiveFields(s, nowMs);
        return Rows.of("items", items);
    }

    // ------------------------------------------------------------------ POST /api/exit/check

    public Map<String, Object> exitCheck(String plate, Integer simulatedMinutes) {
        Map<String, Object> s = spots.activeSessionByPlate(plate)
                .orElseThrow(() -> ApiException.notFound("No active parking session for plate " + plate));
        validateSimulated(simulatedMinutes);
        long elapsed = simulatedMinutes != null
                ? simulatedMinutes
                : ParkingRules.elapsedMinutes((Long) s.get("entryTimestamp"), System.currentTimeMillis());
        return exitFields(plate, s, elapsed, simulatedMinutes != null);
    }

    private static Map<String, Object> exitFields(String plate, Map<String, Object> s, long elapsed, boolean simulated) {
        int paid = (Integer) s.get("paidMinutes");
        long over = paid > 0 ? ParkingRules.overMinutes(elapsed, paid) : 0;
        int penalty = ParkingRules.penaltyFor(over);

        return Rows.of(
                "plate", plate,
                "spotId", s.get("spotId"),
                "qrId", s.get("qrId"),
                "paidMinutes", paid,
                "elapsedMinutes", elapsed,
                "overMinutes", over,
                "hasPenalty", penalty > 0,
                "penaltyAmount", penalty,
                "simulated", simulated);
    }

    /**
     * Camera exit read at atMs: if the plate has an active QR session that started before that moment,
     * end it as of atMs (fine if overdue) and free the spot. Empty when there is nothing to end.
     */
    @Transactional
    public Optional<Map<String, Object>> leaveIfActive(String plate, long atMs) {
        Optional<Map<String, Object>> active = spots.activeSessionByPlate(plate);
        if (active.isEmpty()) return Optional.empty();
        Map<String, Object> s = active.get();
        long entryMs = (Long) s.get("entryTimestamp");
        if (atMs < entryMs - 5 * 60_000L) return Optional.empty();   // an older read, not this visit
        long elapsed = ParkingRules.elapsedMinutes(entryMs, Math.min(atMs, System.currentTimeMillis()));
        Map<String, Object> result = exitFields(plate, s, elapsed, false);
        result.put("sessionEnded", true);
        result.putAll(end(plate, null, elapsed));
        return Optional.of(result);
    }

    private void validateSimulated(Integer simulatedMinutes) {
        if (simulatedMinutes != null && !props.demoMode())
            throw ApiException.badRequest("simulatedMinutes is only allowed in demo mode");
        if (simulatedMinutes != null && simulatedMinutes < 0)
            throw ApiException.badRequest("simulatedMinutes must be >= 0");
    }

    // ------------------------------------------------------------------ POST /api/exit/leave

    /**
     * Exit camera saw the car leaving: same fields as /exit/check, then the session is ended
     * (fine created if overdue) and the spot is freed, so the live map shows it empty.
     */
    @Transactional
    public Map<String, Object> exitLeave(String plate, Integer simulatedMinutes) {
        Map<String, Object> result = exitCheck(plate, simulatedMinutes);
        // same elapsed minutes as the check above, so penaltyAmount and fineCreated always agree
        Map<String, Object> ended = end(plate, null, ((Number) result.get("elapsedMinutes")).longValue());
        result.put("sessionEnded", true);
        result.putAll(ended);   // completedSession, fineCreated, spotStatus
        return result;
    }
}
