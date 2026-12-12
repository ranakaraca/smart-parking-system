package edu.okan.parking.service;

import edu.okan.parking.data.Rows;
import edu.okan.parking.web.ApiException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

import java.util.List;
import java.util.Map;

@Service
public class SupportService {

    private final JdbcTemplate db;

    public SupportService(JdbcTemplate db) {
        this.db = db;
    }

    public Map<String, Object> create(String plate, String message) {
        if (message == null || message.isBlank()) throw ApiException.badRequest("message is required");
        if (message.length() > 2000) throw ApiException.badRequest("message is too long (max 2000 characters)");
        return db.queryForObject("""
                insert into support_requests (plate, message, status) values (?, ?, 'New') returning *""",
                Rows.SUPPORT, plate, message.trim());
    }

    /** plate == null → all requests (host view). */
    public Map<String, Object> list(String plate) {
        List<Map<String, Object>> requests = plate == null
                ? db.query("select * from support_requests order by created_at desc", Rows.SUPPORT)
                : db.query("select * from support_requests where plate = ? order by created_at desc", Rows.SUPPORT, plate);
        return Rows.of("requests", requests);
    }

    public Map<String, Object> setStatus(long id, String status) {
        if (!"Completed".equals(status) && !"New".equals(status))
            throw ApiException.badRequest("status must be Completed (or New to reopen)");
        List<Map<String, Object>> r = db.query("""
                update support_requests
                   set status = ?, completed_at = case when ? = 'Completed' then now() else null end
                 where id = ? returning *""", Rows.SUPPORT, status, status, id);
        if (r.isEmpty()) throw ApiException.notFound("Support request not found");
        return Rows.of("request", r.get(0));
    }
}
