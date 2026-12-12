package edu.okan.parking.data;

import org.springframework.jdbc.core.RowMapper;

import java.math.BigDecimal;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * Row → JSON-ready map converters. Keys are camelCase to match the API contract.
 * Session times (entry/expire/ended) are epoch milliseconds (the frontend does
 * arithmetic on them); other timestamps are ISO-8601 strings.
 */
public final class Rows {

    private Rows() {}

    /** Ordered map that allows null values: J.of("a", 1, "b", null). */
    public static Map<String, Object> of(Object... kv) {
        Map<String, Object> m = new LinkedHashMap<>();
        for (int i = 0; i + 1 < kv.length; i += 2) m.put((String) kv[i], kv[i + 1]);
        return m;
    }

    public static Long ms(Timestamp t) { return t == null ? null : t.toInstant().toEpochMilli(); }
    public static String iso(Timestamp t) { return t == null ? null : t.toInstant().toString(); }
    public static Number money(BigDecimal d) {
        if (d == null) return null;
        // explicit boxing: a plain ternary would promote the long to double (50 → 50.0)
        if (d.stripTrailingZeros().scale() <= 0) return Long.valueOf(d.longValue());
        return Double.valueOf(d.doubleValue());
    }
    private static Integer intOrNull(ResultSet rs, String col) throws SQLException {
        int v = rs.getInt(col);
        return rs.wasNull() ? null : v;
    }

    public static final RowMapper<Map<String, Object>> USER = (rs, i) -> of(
            "id", rs.getString("id"),
            "firstName", rs.getString("first_name"),
            "lastName", rs.getString("last_name"),
            "email", rs.getString("email"),
            "plate", rs.getString("plate"),
            "paymentMethod", rs.getString("payment_method"));

    public static final RowMapper<Map<String, Object>> SPOT = (rs, i) -> of(
            "id", rs.getString("id"),
            "zone", rs.getString("zone"),
            "status", rs.getString("status"),
            "accessible", rs.getBoolean("accessible"),
            "solarPowered", rs.getBoolean("solar_powered"),
            "updatedAt", iso(rs.getTimestamp("updated_at")));

    public static final RowMapper<Map<String, Object>> SESSION = (rs, i) -> of(
            "id", rs.getLong("id"),
            "spotId", rs.getString("spot_id"),
            "qrId", rs.getString("qr_id"),
            "plate", rs.getString("plate"),
            "car", rs.getString("car"),
            "source", rs.getString("source"),
            "entryTimestamp", ms(rs.getTimestamp("entry_timestamp")),
            "paidMinutes", rs.getInt("paid_minutes"),
            "paidAmount", money(rs.getBigDecimal("paid_amount")),
            "paymentMethod", rs.getString("payment_method"),
            "expireTimestamp", ms(rs.getTimestamp("expire_timestamp")),
            "status", rs.getString("status"),
            "endedAt", ms(rs.getTimestamp("ended_at")),
            "overMinutes", intOrNull(rs, "over_minutes"));

    public static final RowMapper<Map<String, Object>> FINE = (rs, i) -> of(
            "id", rs.getLong("id"),
            "sessionId", rs.getObject("session_id") == null ? null : rs.getLong("session_id"),
            "plate", rs.getString("plate"),
            "spotId", rs.getString("spot_id"),
            "overMinutes", rs.getInt("over_minutes"),
            "amount", money(rs.getBigDecimal("amount")),
            "paid", rs.getBoolean("paid"),
            "paidAt", iso(rs.getTimestamp("paid_at")),
            "createdAt", iso(rs.getTimestamp("created_at")));

    /** Camera entry/exit log. eventTime is epoch ms (like session times) plus an ISO copy for humans. */
    public static final RowMapper<Map<String, Object>> CAMERA_EVENT = (rs, i) -> of(
            "id", rs.getLong("id"),
            "plate", rs.getString("plate"),
            "direction", rs.getString("direction"),
            "eventTime", ms(rs.getTimestamp("event_time")),
            "eventTimeIso", iso(rs.getTimestamp("event_time")),
            "receivedAt", iso(rs.getTimestamp("received_at")),
            "source", rs.getString("source"),
            "lot", rs.getString("lot"),
            "note", rs.getString("note"),
            "sessionId", rs.getObject("session_id") == null ? null : rs.getLong("session_id"));

    public static final RowMapper<Map<String, Object>> SUPPORT = (rs, i) -> of(
            "id", rs.getLong("id"),
            "plate", rs.getString("plate"),
            "message", rs.getString("message"),
            "createdAt", iso(rs.getTimestamp("created_at")),
            "status", rs.getString("status"),
            "completedAt", iso(rs.getTimestamp("completed_at")));
}
