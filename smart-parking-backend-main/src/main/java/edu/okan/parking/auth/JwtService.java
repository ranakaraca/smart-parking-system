package edu.okan.parking.auth;

import edu.okan.parking.config.AppProperties;
import io.jsonwebtoken.Claims;
import io.jsonwebtoken.JwtException;
import io.jsonwebtoken.Jwts;
import io.jsonwebtoken.security.Keys;
import org.springframework.stereotype.Service;

import javax.crypto.SecretKey;
import java.nio.charset.StandardCharsets;
import java.time.Duration;
import java.time.Instant;
import java.util.Date;
import java.util.Optional;

@Service
public class JwtService {

    private final SecretKey key;
    private final Duration ttl;

    public JwtService(AppProperties props) {
        String secret = props.jwtSecret();
        if (secret == null || secret.getBytes(StandardCharsets.UTF_8).length < 32) {
            throw new IllegalStateException("JWT_SECRET must be set and at least 32 characters long");
        }
        this.key = Keys.hmacShaKeyFor(secret.getBytes(StandardCharsets.UTF_8));
        this.ttl = Duration.ofHours(props.jwtTtlHours() > 0 ? props.jwtTtlHours() : 168);
    }

    public String issueCustomerToken(String userId, String plate) {
        return build(userId, Principal.CUSTOMER, plate);
    }

    public String issueHostToken() {
        return build("host", Principal.HOST, null);
    }

    private String build(String subject, String role, String plate) {
        Instant now = Instant.now();
        var b = Jwts.builder()
                .subject(subject)
                .claim("role", role)
                .issuedAt(Date.from(now))
                .expiration(Date.from(now.plus(ttl)));
        if (plate != null) b.claim("plate", plate);
        return b.signWith(key).compact();
    }

    public Optional<Principal> parse(String token) {
        try {
            Claims c = Jwts.parser().verifyWith(key).build().parseSignedClaims(token).getPayload();
            String role = c.get("role", String.class);
            if (role == null) return Optional.empty();
            return Optional.of(new Principal(role, Principal.CUSTOMER.equals(role) ? c.getSubject() : null,
                    c.get("plate", String.class)));
        } catch (JwtException | IllegalArgumentException e) {
            return Optional.empty();
        }
    }
}
