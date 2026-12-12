package edu.okan.parking.service;

import edu.okan.parking.data.Rows;
import edu.okan.parking.domain.ParkingRules;
import edu.okan.parking.web.ApiException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.util.List;
import java.util.Map;

/** Admin vehicle registry. */
@Service
public class VehicleService {

    private final JdbcTemplate db;

    public VehicleService(JdbcTemplate db) {
        this.db = db;
    }

    public Map<String, Object> list() {
        List<Map<String, Object>> vehicles = db.query("""
                select v.plate, v.created_at, s.spot_id as parked_at, r.spot_id as reserved_at
                  from vehicles v
                  left join parking_sessions s on s.plate = v.plate and s.status = 'Active'
                  left join reservations     r on r.plate = v.plate and r.status = 'active'
                 order by v.created_at desc""",
                (rs, i) -> {
                    String parked = rs.getString("parked_at");
                    String reserved = rs.getString("reserved_at");
                    String status = parked != null ? "parked" : reserved != null ? "reserved" : "none";
                    return Rows.of("plate", rs.getString("plate"),
                            "createdAt", Rows.iso(rs.getTimestamp("created_at")),
                            "currentStatus", status,
                            "spotId", parked != null ? parked : reserved);
                });
        return Rows.of("vehicles", vehicles);
    }

    public Map<String, Object> add(String plateRaw) {
        String plate = ParkingRules.normalizePlate(plateRaw);
        if (!ParkingRules.isValidPlate(plate)) throw ApiException.badRequest("A valid license plate is required");
        List<Map<String, Object>> r = db.query("""
                insert into vehicles (plate) values (?) on conflict (plate) do nothing
                returning plate, created_at""",
                (rs, i) -> Rows.of("plate", rs.getString("plate"), "createdAt", Rows.iso(rs.getTimestamp("created_at")),
                        "currentStatus", "none"),
                plate);
        if (r.isEmpty()) throw ApiException.conflict("Plate " + plate + " is already registered");
        return Rows.of("vehicle", r.get(0));
    }

    @Transactional
    public Map<String, Object> remove(String plateRaw) {
        String plate = ParkingRules.normalizePlate(plateRaw);
        boolean busy = !db.queryForList("""
                select 1 from parking_sessions where plate = ? and status = 'Active'
                union all
                select 1 from reservations where plate = ? and status = 'active'""", Integer.class, plate, plate).isEmpty();
        if (busy) throw ApiException.conflict("Plate " + plate + " is currently parked or reserved");
        int n = db.update("delete from vehicles where plate = ?", plate);
        if (n == 0) throw ApiException.notFound("Plate " + plate + " is not registered");
        return Rows.of("removed", true, "plate", plate);
    }
}
