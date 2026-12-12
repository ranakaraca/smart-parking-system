package edu.okan.parking.auth;

import edu.okan.parking.config.AppProperties;
import jakarta.servlet.FilterChain;
import jakarta.servlet.ServletException;
import jakarta.servlet.http.HttpServletRequest;
import jakarta.servlet.http.HttpServletResponse;
import org.springframework.stereotype.Component;
import org.springframework.web.filter.OncePerRequestFilter;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;

/**
 * Reads "Authorization: Bearer <jwt>" or "X-Device-Key: <key>" and stores the
 * caller as a request attribute. Endpoints decide what they require via {@link Auth}.
 */
@Component
public class AuthFilter extends OncePerRequestFilter {

    public static final String ATTR = "auth.principal";

    private final JwtService jwt;
    private final AppProperties props;

    public AuthFilter(JwtService jwt, AppProperties props) {
        this.jwt = jwt;
        this.props = props;
    }

    @Override
    protected void doFilterInternal(HttpServletRequest req, HttpServletResponse res, FilterChain chain)
            throws ServletException, IOException {
        String header = req.getHeader("Authorization");
        if (header != null && header.startsWith("Bearer ")) {
            jwt.parse(header.substring(7).trim()).ifPresent(p -> req.setAttribute(ATTR, p));
        }
        String deviceKey = req.getHeader("X-Device-Key");
        if (deviceKey != null && req.getAttribute(ATTR) == null && constantTimeEquals(deviceKey, props.deviceApiKey())) {
            req.setAttribute(ATTR, new Principal(Principal.DEVICE, null, null));
        }
        chain.doFilter(req, res);
    }

    static boolean constantTimeEquals(String a, String b) {
        if (a == null || b == null || b.isBlank()) return false;
        return MessageDigest.isEqual(a.getBytes(StandardCharsets.UTF_8), b.getBytes(StandardCharsets.UTF_8));
    }
}
