package edu.okan.parking.service;

import edu.okan.parking.auth.JwtService;
import edu.okan.parking.data.Rows;
import edu.okan.parking.domain.ParkingRules;
import edu.okan.parking.web.ApiException;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.security.crypto.bcrypt.BCryptPasswordEncoder;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

import java.util.List;
import java.util.Map;
import java.util.UUID;

@Service
public class UserService {

    private final JdbcTemplate db;
    private final JwtService jwt;
    private final BCryptPasswordEncoder encoder = new BCryptPasswordEncoder(10);
    /** Used so a login for an unknown e-mail costs the same time as a wrong password. */
    private final String dummyHash = encoder.encode("timing-equaliser");

    public UserService(JdbcTemplate db, JwtService jwt) {
        this.db = db;
        this.jwt = jwt;
    }

    public record ProfileInput(String firstName, String lastName, String email, String plate,
                               String password, String paymentMethod) {}

    // ------------------------------------------------------------------ register

    @Transactional
    public Map<String, Object> register(ProfileInput in) {
        String email = ParkingRules.normalizeEmail(in.email());
        String plate = ParkingRules.normalizePlate(in.plate());
        String paymentMethod = in.paymentMethod() == null ? "card" : in.paymentMethod().trim().toLowerCase();

        requireText(in.firstName(), "firstName");
        requireText(in.lastName(), "lastName");
        if (email == null || !email.matches("^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$")) throw ApiException.badRequest("A valid email is required");
        if (!ParkingRules.isValidPlate(plate)) throw ApiException.badRequest("A valid license plate is required");
        if (in.password() == null || in.password().length() < ParkingRules.MIN_PASSWORD_LENGTH)
            throw ApiException.badRequest("Password must be at least 8 characters");
        if (!ParkingRules.isValidPaymentMethod(paymentMethod)) throw ApiException.badRequest("paymentMethod must be card or cash");

        if (exists("select 1 from users where email = ?", email)) throw ApiException.conflict("Email is already registered");
        if (exists("select 1 from users where plate = ?", plate)) throw ApiException.conflict("This license plate is already linked to an account");

        UUID id = UUID.randomUUID();
        db.update("""
                insert into users (id, first_name, last_name, email, plate, password_hash, payment_method)
                values (?, ?, ?, ?, ?, ?, ?)""",
                id, in.firstName().trim(), in.lastName().trim(), email, plate, encoder.encode(in.password()), paymentMethod);

        // add to vehicle registry (or link an existing admin-registered plate)
        db.update("""
                insert into vehicles (plate, user_id) values (?, ?)
                on conflict (plate) do update set user_id = excluded.user_id""", plate, id);

        Map<String, Object> user = profileById(id.toString());
        return Rows.of("user", user, "token", jwt.issueCustomerToken(id.toString(), plate));
    }

    // ------------------------------------------------------------------ login

    public Map<String, Object> login(String emailRaw, String password) {
        String email = ParkingRules.normalizeEmail(emailRaw);
        List<Map<String, Object>> rows = db.queryForList(
                "select id::text as id, password_hash, plate from users where email = ?", email);
        if (rows.isEmpty()) {
            encoder.matches(password == null ? "" : password, dummyHash);
            throw ApiException.unauthorized("Invalid email or password");
        }
        Map<String, Object> row = rows.get(0);
        if (password == null || !encoder.matches(password, (String) row.get("password_hash"))) {
            throw ApiException.unauthorized("Invalid email or password");
        }
        String id = (String) row.get("id");
        Map<String, Object> user = profileById(id);
        user.remove("id"); // spec's login response has no id
        return Rows.of("user", user, "token", jwt.issueCustomerToken(id, (String) row.get("plate")));
    }

    // ------------------------------------------------------------------ profile

    public Map<String, Object> profileById(String userId) {
        List<Map<String, Object>> rows = db.query("select * from users where id = ?::uuid", Rows.USER, userId);
        if (rows.isEmpty()) throw ApiException.unauthorized("Account no longer exists");
        return rows.get(0);
    }

    /** Current plate of a customer (read fresh — it may have changed since the token was issued). */
    public String plateOf(String userId) {
        List<String> r = db.queryForList("select plate from users where id = ?::uuid", String.class, userId);
        if (r.isEmpty()) throw ApiException.unauthorized("Account no longer exists");
        return r.get(0);
    }

    @Transactional
    public Map<String, Object> updateProfile(String userId, ProfileInput in) {
        Map<String, Object> current = profileById(userId);

        String firstName = in.firstName() != null ? in.firstName().trim() : (String) current.get("firstName");
        String lastName  = in.lastName()  != null ? in.lastName().trim()  : (String) current.get("lastName");
        String email     = in.email()     != null ? ParkingRules.normalizeEmail(in.email()) : (String) current.get("email");
        String plate     = in.plate()     != null ? ParkingRules.normalizePlate(in.plate()) : (String) current.get("plate");
        String method    = in.paymentMethod() != null ? in.paymentMethod().trim().toLowerCase() : (String) current.get("paymentMethod");

        requireText(firstName, "firstName");
        requireText(lastName, "lastName");
        if (email == null || !email.matches("^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$")) throw ApiException.badRequest("A valid email is required");
        if (!ParkingRules.isValidPlate(plate)) throw ApiException.badRequest("A valid license plate is required");
        if (!ParkingRules.isValidPaymentMethod(method)) throw ApiException.badRequest("paymentMethod must be card or cash");

        if (exists("select 1 from users where email = ? and id <> ?::uuid", email, userId))
            throw ApiException.conflict("Email is already used by another account");

        String oldPlate = (String) current.get("plate");
        if (!plate.equals(oldPlate)) {
            if (exists("select 1 from users where plate = ? and id <> ?::uuid", plate, userId))
                throw ApiException.conflict("This license plate is already linked to another account");
            if (exists("select 1 from parking_sessions where plate = ? and status = 'Active'", plate)
                    || exists("select 1 from reservations where plate = ? and status = 'active'", plate))
                throw ApiException.conflict("The new plate is currently parked or has a reservation");

            // move every record to the new plate so history, fines and active parking stay consistent
            db.update("update parking_sessions set plate = ? where plate = ?", plate, oldPlate);
            db.update("update reservations     set plate = ? where plate = ?", plate, oldPlate);
            db.update("update payments         set plate = ? where plate = ?", plate, oldPlate);
            db.update("update fines            set plate = ? where plate = ?", plate, oldPlate);
            db.update("update support_requests set plate = ? where plate = ?", plate, oldPlate);
            db.update("delete from vehicles where plate = ? and (user_id = ?::uuid or user_id is null)", oldPlate, userId);
            db.update("""
                    insert into vehicles (plate, user_id) values (?, ?::uuid)
                    on conflict (plate) do update set user_id = excluded.user_id""", plate, userId);
        }

        db.update("""
                update users set first_name = ?, last_name = ?, email = ?, plate = ?, payment_method = ?
                where id = ?::uuid""", firstName, lastName, email, plate, method, userId);

        return Rows.of("profile", profileById(userId));
    }

    // ------------------------------------------------------------------ helpers

    private boolean exists(String sql, Object... args) {
        return !db.queryForList(sql, Integer.class, args).isEmpty();
    }

    private static void requireText(String v, String field) {
        if (v == null || v.isBlank()) throw ApiException.badRequest(field + " is required");
        if (v.length() > 100) throw ApiException.badRequest(field + " is too long");
    }
}
