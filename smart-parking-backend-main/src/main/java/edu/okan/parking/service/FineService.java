package edu.okan.parking.service;

import edu.okan.parking.data.Rows;
import edu.okan.parking.web.ApiException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.util.List;
import java.util.Map;

@Service
public class FineService {

    private final JdbcTemplate db;
    private final SpotService spots;

    public FineService(JdbcTemplate db, SpotService spots) {
        this.db = db;
        this.spots = spots;
    }

    public Map<String, Object> list(String plate) {
        List<Map<String, Object>> fines = db.query(
                "select * from fines where plate = ? order by created_at desc", Rows.FINE, plate);

        Map<String, Object> estimated = spots.activeSessionByPlate(plate)
                .map(s -> ParkingService.withLiveFields(s, System.currentTimeMillis()))
                .filter(s -> ((Number) s.get("estimatedPenalty")).intValue() > 0)
                .map(s -> Rows.of("spotId", s.get("spotId"),
                        "overdueMinutes", s.get("overdueMinutes"),
                        "amount", s.get("estimatedPenalty")))
                .orElse(null);

        long unpaidTotal = fines.stream().filter(f -> !(Boolean) f.get("paid"))
                .mapToLong(f -> ((Number) f.get("amount")).longValue()).sum();

        return Rows.of("fines", fines, "unpaidTotal", unpaidTotal, "estimatedActiveFine", estimated);
    }

    /** ownerPlate == null means a host is paying it at the desk. */
    @Transactional
    public Map<String, Object> pay(long fineId, String ownerPlate) {
        List<Map<String, Object>> r = db.query("select * from fines where id = ? for update", Rows.FINE, fineId);
        if (r.isEmpty()) throw ApiException.notFound("Fine not found");
        Map<String, Object> fine = r.get(0);
        if (ownerPlate != null && !ownerPlate.equals(fine.get("plate"))) throw ApiException.notFound("Fine not found");
        if (Boolean.TRUE.equals(fine.get("paid"))) throw ApiException.conflict("Fine is already paid");

        Map<String, Object> paid = db.queryForObject(
                "update fines set paid = true, paid_at = now() where id = ? returning *", Rows.FINE, fineId);
        return Rows.of("fine", paid);
    }
}
