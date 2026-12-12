package edu.okan.parking.service;

import edu.okan.parking.config.AppProperties;
import edu.okan.parking.data.Rows;
import edu.okan.parking.domain.ParkingRules;
import edu.okan.parking.web.ApiException;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.sql.Timestamp;
import java.time.Instant;
import java.util.List;
import java.util.Map;

@Service
public class ReservationService {

    private static final Logger log = LoggerFactory.getLogger(ReservationService.class);

    private final JdbcTemplate db;
    private final SpotService spots;
    private final AppProperties props;

    public ReservationService(JdbcTemplate db, SpotService spots, AppProperties props) {
        this.db = db;
        this.spots = spots;
        this.props = props;
    }

    @Transactional
    public Map<String, Object> reserve(String spotIdRaw, String plate) {
        String spotId = ParkingRules.parseSpotCode(spotIdRaw)
                .orElseThrow(() -> ApiException.badRequest("spotId must be P01–P61"));

        spots.activeReservationSpot(plate).ifPresent(s -> {
            throw ApiException.conflict("You already have an active reservation at " + s);
        });
        spots.activeSessionByPlate(plate).ifPresent(s -> {
            throw ApiException.conflict("Vehicle is already parked at " + s.get("spotId"));
        });

        Map<String, Object> spot = spots.lockSpot(spotId);
        if (!"available".equals(spot.get("status")))
            throw ApiException.conflict("Spot " + spotId + " is not available");

        Timestamp now = Timestamp.from(Instant.now());
        db.update("insert into reservations (spot_id, plate, status, reserved_at) values (?, ?, 'active', ?)",
                spotId, plate, now);
        spots.setStatus(spotId, "reserved");

        Map<String, Object> res = Rows.of("spotId", spotId, "status", "reserved", "reservedBy", plate,
                "reservedAt", Rows.iso(now));
        if (props.reservationTtlMinutes() > 0) {
            res.put("expiresAt", Rows.iso(new Timestamp(now.getTime() + props.reservationTtlMinutes() * 60_000L)));
        }
        return res;
    }

    @Transactional
    public Map<String, Object> cancelCurrent(String plate) {
        String spotId = spots.activeReservationSpot(plate)
                .orElseThrow(() -> ApiException.notFound("No active reservation for this vehicle"));
        spots.lockSpot(spotId);
        db.update("update reservations set status = 'cancelled', ended_at = now() where plate = ? and status = 'active'", plate);
        spots.setStatus(spotId, "available");
        return Rows.of("spotId", spotId, "status", "available");
    }


    public Map<String, Object> getCurrent(String plate) {
        String spotId = spots.activeReservationSpot(plate).orElse(null);

        if (spotId == null) {
            return Rows.of("active", false);
        }

        return Rows.of(
                "active", true,
                "spotId", spotId,
                "status", "reserved"
        );
    }


    /** Optional auto-expiry (RESERVATION_TTL_MINUTES > 0). Runs every minute. */
    @Scheduled(fixedDelay = 60_000, initialDelay = 60_000)
    @Transactional
    public void expireOldReservations() {
        int ttl = props.reservationTtlMinutes();
        if (ttl <= 0) return;
        List<String> expired = db.queryForList("""
                update reservations set status = 'cancelled', ended_at = now()
                where status = 'active' and reserved_at < now() - make_interval(mins => ?::int)
                returning spot_id""", String.class, ttl);
        for (String spotId : expired) {
            db.update("update spots set status = 'available' where id = ? and status = 'reserved'", spotId);
        }
        if (!expired.isEmpty()) log.info("Expired reservations on spots {}", expired);
    }
}
