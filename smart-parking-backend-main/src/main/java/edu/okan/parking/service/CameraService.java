package edu.okan.parking.service;

import edu.okan.parking.data.Rows;
import edu.okan.parking.domain.ParkingRules;
import edu.okan.parking.domain.Visits;
import edu.okan.parking.web.ApiException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.sql.Timestamp;
import java.time.*;
import java.time.format.DateTimeFormatter;
import java.time.format.DateTimeParseException;
import java.util.*;

/**
 * Camera entry/exit log (table camera_events): every plate read from the camera phone is stored,
 * with or without a QR parking session, so the team has real-life data for stats and graphs.
 */
@Service
public class CameraService {

    /** Local time for CSV/stat grouping (the lot is in Istanbul). Stored times are UTC. */
    public static final ZoneId LOCAL = ZoneId.of("Europe/Istanbul");
    /** The same plate + direction again within this window is treated as a double read. */
    static final long DUPLICATE_WINDOW_MS = 2 * 60_000L;
    static final int MAX_ROWS = 100_000;
    /** An entry with no exit for longer than this is treated as missed; the next read is a new entry. */
    static final long OPEN_ENTRY_MAX_MS = 24 * 60 * 60_000L;
    private static final DateTimeFormatter LOCAL_FMT = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm:ss");

    private final JdbcTemplate db;
    private final ParkingService parking;

    public CameraService(JdbcTemplate db, ParkingService parking) {
        this.db = db;
        this.parking = parking;
    }

    /** timestamp: ISO-8601 string or epoch milliseconds/seconds; null = now. */
    public record EventInput(String plate, String direction, Object timestamp, String lot, String note) {}

    /** created = false when the read was a duplicate and nothing new was stored. */
    public record Logged(boolean created, Map<String, Object> body) {}

    // ------------------------------------------------------------------ POST /api/camera/events

    @Transactional
    public Logged log(EventInput in, boolean manual) {
        String plate = ParkingRules.normalizePlate(in.plate());
        if (!ParkingRules.isValidPlate(plate)) throw ApiException.badRequest("plate is required (2–15 letters/digits)");
        boolean inferred = in.direction() == null || in.direction().isBlank();
        String direction = inferred ? null : normalizeDirection(in.direction());
        long now = System.currentTimeMillis();
        long at = in.timestamp() == null ? now : parseInstant(in.timestamp()).toEpochMilli();
        if (at > now + 10 * 60_000L) throw ApiException.badRequest("timestamp is in the future — check the phone's clock");
        String lot = clean(in.lot(), 50);
        String note = clean(in.note(), 500);

        // one plate at a time, so two reads of the same car arriving together cannot both be stored
        db.queryForList("select 1 from (select pg_advisory_xact_lock(hashtext(?))) x", Integer.class, plate);

        if (!manual) {
            // double read = same plate again within 2 min (any direction when the server decides it,
            // otherwise a quick second read would be logged as the car leaving)
            List<Map<String, Object>> dup = db.query("""
                    select * from camera_events
                     where plate = ? and (?::text is null or direction = ?) and event_time between ? and ?
                     order by id limit 1""", Rows.CAMERA_EVENT,
                    plate, direction, direction, ts(at - DUPLICATE_WINDOW_MS), ts(at + DUPLICATE_WINDOW_MS));
            if (!dup.isEmpty())
                return new Logged(false, Rows.of("duplicate", true, "directionInferred", inferred,
                        "event", dup.get(0), "parking", null));
        }

        if (inferred) direction = inferDirection(plate, at);

        // an exit also ends the car's QR parking session, if it has one (fine if overdue, spot freed)
        Map<String, Object> parkingResult = "exit".equals(direction)
                ? parking.leaveIfActive(plate, at).orElse(null)
                : null;
        Long sessionId = parkingResult == null ? null
                : (Long) ((Map<?, ?>) parkingResult.get("completedSession")).get("id");

        Map<String, Object> event = db.queryForObject("""
                insert into camera_events (plate, direction, event_time, source, lot, note, session_id)
                values (?, ?, ?, ?, ?, ?, ?) returning *""", Rows.CAMERA_EVENT,
                plate, direction, ts(at), manual ? "manual" : "camera", lot, note, sessionId);
        return new Logged(true, Rows.of("duplicate", false, "directionInferred", inferred,
                "event", event, "parking", parkingResult));
    }

    /**
     * The phone only sends the plate; decide whether the car is coming in or going out:
     *  - its last read (before this one) was an entry less than OPEN_ENTRY_MAX ago → exit
     *  - it has an active QR parking session (so it is inside)                    → exit
     *  - otherwise                                                                 → entry
     * A car that was already inside when collection started has no entry, so its first read
     * counts as an entry; the admin can fix such rows by hand.
     */
    String inferDirection(String plate, long atMs) {
        List<Map<String, Object>> last = db.query("""
                select * from camera_events where plate = ? and event_time <= ?
                 order by event_time desc, id desc limit 1""", Rows.CAMERA_EVENT, plate, ts(atMs));
        if (!last.isEmpty()) {
            Map<String, Object> e = last.get(0);
            if ("entry".equals(e.get("direction")) && atMs - (Long) e.get("eventTime") <= OPEN_ENTRY_MAX_MS)
                return "exit";
        }
        // no open entry: an active QR session (even one started after the last read) still means "inside"
        boolean parkedWithQr = Boolean.TRUE.equals(db.queryForObject("""
                select exists(select 1 from parking_sessions
                               where plate = ? and status = 'Active' and entry_timestamp <= ?)""",
                Boolean.class, plate, ts(atMs + 5 * 60_000L)));
        return parkedWithQr ? "exit" : "entry";
    }

    // ------------------------------------------------------------------ GET /api/camera/events

    public List<Map<String, Object>> list(String from, String to, String plate, String direction, Integer limit) {
        List<Object> args = new ArrayList<>();
        StringBuilder sql = new StringBuilder("select * from camera_events where 1=1");
        Instant f = parseBound(from, false), t = parseBound(to, true);
        if (f != null) { sql.append(" and event_time >= ?"); args.add(Timestamp.from(f)); }
        if (t != null) { sql.append(" and event_time < ?"); args.add(Timestamp.from(t)); }
        String p = ParkingRules.normalizePlate(plate);
        if (p != null) { sql.append(" and plate = ?"); args.add(p); }
        if (direction != null && !direction.isBlank()) { sql.append(" and direction = ?"); args.add(normalizeDirection(direction)); }
        int max = limit == null ? 500 : Math.max(1, Math.min(limit, MAX_ROWS));
        sql.append(" order by event_time desc, id desc limit ").append(max);
        return db.query(sql.toString(), Rows.CAMERA_EVENT, args.toArray());
    }

    // ------------------------------------------------------------------ DELETE /api/camera/events/{id}

    /** Removes a wrong read. Does not re-open a parking session the exit may have ended. */
    public Map<String, Object> delete(long id) {
        List<Map<String, Object>> r = db.query("delete from camera_events where id = ? returning *", Rows.CAMERA_EVENT, id);
        if (r.isEmpty()) throw ApiException.notFound("Camera event not found");
        return Rows.of("deleted", r.get(0));
    }

    // ------------------------------------------------------------------ GET /api/camera/visits

    public List<Visits.Visit> visits(String from, String to) {
        List<Visits.Event> events = new ArrayList<>();
        for (Map<String, Object> e : list(from, to, null, null, MAX_ROWS))
            events.add(new Visits.Event((Long) e.get("id"), (String) e.get("plate"), (String) e.get("direction"),
                    (Long) e.get("eventTime"), (String) e.get("lot")));
        return Visits.pair(events);
    }

    public static Map<String, Object> visitJson(Visits.Visit v) {
        return Rows.of(
                "plate", v.plate(),
                "type", v.type(),
                "entryTime", v.entryMs(),
                "exitTime", v.exitMs(),
                "entryTimeLocal", local(v.entryMs()),
                "exitTimeLocal", local(v.exitMs()),
                "durationMinutes", v.durationMinutes(),
                "lot", v.lot(),
                "entryEventId", v.entryEventId(),
                "exitEventId", v.exitEventId());
    }

    // ------------------------------------------------------------------ GET /api/camera/stats

    public Map<String, Object> stats(String from, String to) {
        List<Map<String, Object>> events = list(from, to, null, null, MAX_ROWS);
        List<Visits.Visit> visits = visits(from, to);

        int entries = 0, exits = 0;
        Set<String> plates = new HashSet<>();
        int[] hourEntries = new int[24], hourExits = new int[24];
        TreeMap<LocalDate, int[]> byDay = new TreeMap<>();              // date → [entries, exits]
        TreeMap<LocalDate, Set<String>> platesByDay = new TreeMap<>();
        for (Map<String, Object> e : events) {
            boolean entry = "entry".equals(e.get("direction"));
            ZonedDateTime z = Instant.ofEpochMilli((Long) e.get("eventTime")).atZone(LOCAL);
            if (entry) { entries++; hourEntries[z.getHour()]++; } else { exits++; hourExits[z.getHour()]++; }
            plates.add((String) e.get("plate"));
            byDay.computeIfAbsent(z.toLocalDate(), d -> new int[2])[entry ? 0 : 1]++;
            platesByDay.computeIfAbsent(z.toLocalDate(), d -> new HashSet<>()).add((String) e.get("plate"));
        }

        Map<String, Integer> types = new LinkedHashMap<>(Map.of("complete", 0, "entry_only", 0, "exit_only", 0));
        List<Long> stays = new ArrayList<>();
        for (Visits.Visit v : visits) {
            types.merge(v.type(), 1, Integer::sum);
            if (v.durationMinutes() != null) stays.add(v.durationMinutes());
        }
        Collections.sort(stays);

        List<Map<String, Object>> hours = new ArrayList<>();
        for (int h = 0; h < 24; h++) hours.add(Rows.of("hour", h, "entries", hourEntries[h], "exits", hourExits[h]));
        List<Map<String, Object>> days = new ArrayList<>();
        byDay.forEach((d, c) -> days.add(Rows.of("date", d.toString(), "entries", c[0], "exits", c[1],
                "uniquePlates", platesByDay.get(d).size())));

        return Rows.of(
                "from", from, "to", to, "timeZone", LOCAL.getId(),
                "events", events.size(), "entries", entries, "exits", exits, "uniquePlates", plates.size(),
                "visits", Rows.of("complete", types.get("complete"), "entryOnly", types.get("entry_only"),
                        "exitOnly", types.get("exit_only")),
                "stayMinutes", stays.isEmpty() ? null : Rows.of(
                        "average", Math.round(stays.stream().mapToLong(Long::longValue).average().orElse(0)),
                        "median", stays.get(stays.size() / 2),
                        "min", stays.get(0),
                        "max", stays.get(stays.size() - 1)),
                "byHour", hours,
                "byDay", days);
    }

    // ------------------------------------------------------------------ CSV (for the industrial engineer / Excel)

    public static String eventsCsv(List<Map<String, Object>> events) {
        StringBuilder sb = new StringBuilder("id,plate,direction,event_time_local,event_time_utc,source,lot,note,session_id,received_at_utc\n");
        for (Map<String, Object> e : events)
            row(sb, e.get("id"), e.get("plate"), e.get("direction"), local((Long) e.get("eventTime")),
                    e.get("eventTimeIso"), e.get("source"), e.get("lot"), e.get("note"), e.get("sessionId"), e.get("receivedAt"));
        return sb.toString();
    }

    public static String visitsCsv(List<Visits.Visit> visits) {
        StringBuilder sb = new StringBuilder("plate,type,entry_time_local,exit_time_local,duration_minutes,lot,entry_event_id,exit_event_id\n");
        for (Visits.Visit v : visits)
            row(sb, v.plate(), v.type(), local(v.entryMs()), local(v.exitMs()), v.durationMinutes(), v.lot(),
                    v.entryEventId(), v.exitEventId());
        return sb.toString();
    }

    private static void row(StringBuilder sb, Object... cells) {
        for (int i = 0; i < cells.length; i++) {
            if (i > 0) sb.append(',');
            String s = cells[i] == null ? "" : cells[i].toString();
            if (!s.isEmpty() && "=+-@".indexOf(s.charAt(0)) >= 0) s = "'" + s;   // no formulas in Excel
            if (s.contains(",") || s.contains("\"") || s.contains("\n") || s.contains("\r"))
                s = "\"" + s.replace("\"", "\"\"") + "\"";
            sb.append(s);
        }
        sb.append('\n');
    }

    // ------------------------------------------------------------------ helpers

    static String normalizeDirection(String raw) {
        String d = raw == null ? "" : raw.trim().toLowerCase(Locale.ROOT);
        return switch (d) {
            case "entry", "in", "enter", "giris", "giriş" -> "entry";
            case "exit", "out", "leave", "cikis", "çıkış" -> "exit";
            default -> throw ApiException.badRequest("direction must be entry or exit");
        };
    }

    /** ISO-8601 (with or without offset; no offset = Istanbul time) or epoch ms / seconds. */
    static Instant parseInstant(Object raw) {
        if (raw instanceof Number n) return fromEpoch(n.longValue());
        String s = raw.toString().trim();
        if (s.matches("\\d{9,13}")) return fromEpoch(Long.parseLong(s));
        String iso = s.replace(' ', 'T');
        try { return OffsetDateTime.parse(iso).toInstant(); } catch (DateTimeParseException ignored) { }
        try { return LocalDateTime.parse(iso).atZone(LOCAL).toInstant(); } catch (DateTimeParseException ignored) { }
        throw ApiException.badRequest("timestamp must be ISO-8601 (e.g. 2026-12-11T21:57:00+03:00) or epoch milliseconds");
    }

    private static Instant fromEpoch(long v) {
        return Instant.ofEpochMilli(v < 100_000_000_000L ? v * 1000 : v);   // small numbers are seconds
    }

    /** Query bound: a date (2026-12-11 = that whole local day) or a date-time. "to" is exclusive. */
    static Instant parseBound(String raw, boolean isEnd) {
        if (raw == null || raw.isBlank()) return null;
        String s = raw.trim();
        if (s.matches("\\d{4}-\\d{2}-\\d{2}")) {
            LocalDate d = LocalDate.parse(s);
            return (isEnd ? d.plusDays(1) : d).atStartOfDay(LOCAL).toInstant();
        }
        return parseInstant(s);
    }

    private static String local(Long ms) {
        return ms == null ? null : LOCAL_FMT.format(Instant.ofEpochMilli(ms).atZone(LOCAL));
    }

    private static Timestamp ts(long ms) { return new Timestamp(ms); }

    private static String clean(String s, int max) {
        if (s == null || s.isBlank()) return null;
        String t = s.trim();
        return t.length() > max ? t.substring(0, max) : t;
    }
}
