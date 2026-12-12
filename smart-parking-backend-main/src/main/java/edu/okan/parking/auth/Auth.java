package edu.okan.parking.auth;

import edu.okan.parking.domain.ParkingRules;
import edu.okan.parking.web.ApiException;
import jakarta.servlet.http.HttpServletRequest;

/** Small helpers controllers use to enforce who may call an endpoint. */
public final class Auth {

    private Auth() {}

    public static Principal current(HttpServletRequest req) {
        Object p = req.getAttribute(AuthFilter.ATTR);
        if (p instanceof Principal principal) return principal;
        throw ApiException.unauthorized("Missing or invalid token");
    }

    public static Principal customer(HttpServletRequest req) {
        Principal p = current(req);
        if (!p.isCustomer()) throw ApiException.forbidden("Customer login required");
        return p;
    }

    public static Principal host(HttpServletRequest req) {
        Principal p = current(req);
        if (!p.isHost()) throw ApiException.forbidden("Host login required");
        return p;
    }

    public static Principal staff(HttpServletRequest req) {
        Principal p = current(req);
        if (!p.isStaff()) throw ApiException.forbidden("Host or device key required");
        return p;
    }

    /**
     * Resolves which plate a request acts on.
     *  - customers may only act on their own plate (the ?plate= param is optional and must match);
     *  - host / device callers must name the plate explicitly.
     *  The customer's plate is read fresh via the supplier (it can change after the JWT was issued).
     */
    public static String resolvePlate(Principal p, String requestedPlate, java.util.function.Supplier<String> customerPlate) {
        String requested = ParkingRules.normalizePlate(requestedPlate);
        if (p.isCustomer()) {
            String own = customerPlate.get();
            if (requested != null && !requested.equals(own)) {
                throw ApiException.forbidden("You can only access your own vehicle");
            }
            return own;
        }
        if (p.isStaff()) {
            if (requested == null) throw ApiException.badRequest("plate is required");
            return requested;
        }
        throw ApiException.forbidden("Not allowed");
    }
}
