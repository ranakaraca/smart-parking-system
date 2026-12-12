package edu.okan.parking.web;

import edu.okan.parking.auth.Auth;
import edu.okan.parking.auth.AuthFilter;
import edu.okan.parking.auth.Principal;
import edu.okan.parking.service.ReservationService;
import edu.okan.parking.service.SpotService;
import edu.okan.parking.service.UserService;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;

import java.util.Map;

/** 2. Parking Map, QR Resolution & Reservations */
@RestController
@RequestMapping("/api")
public class ParkingMapController {

    private final SpotService spots;
    private final ReservationService reservations;
    private final UserService users;

    public ParkingMapController(SpotService spots, ReservationService reservations, UserService users) {
        this.spots = spots;
        this.reservations = reservations;
        this.users = users;
    }

    public record ReserveInput(String spotId, String plate) {}

    /** Public. Hosts (Bearer host token) additionally see plates per spot. */
    @GetMapping("/spots")
    public Map<String, Object> spots(HttpServletRequest req) {
        boolean host = req.getAttribute(AuthFilter.ATTR) instanceof Principal p && p.isHost();
        return spots.listSpots(host);
    }

    @GetMapping("/qr/resolve")
    public Map<String, Object> resolve(@RequestParam String code,
                                       @RequestParam(required = false) String plate,
                                       HttpServletRequest req) {
        Principal p = Auth.current(req);
        String resolved = Auth.resolvePlate(p, plate, () -> users.plateOf(p.userId()));
        return spots.resolveQr(code, resolved);
    }

    @PostMapping("/reservations")
    @ResponseStatus(HttpStatus.CREATED)
    public Map<String, Object> reserve(@RequestBody ReserveInput body, HttpServletRequest req) {
        Principal p = Auth.current(req);
        String plate = Auth.resolvePlate(p, body.plate(), () -> users.plateOf(p.userId()));
        return reservations.reserve(body.spotId(), plate);
    }


    @GetMapping("/reservations/current")
    public Map<String, Object> getCurrent(HttpServletRequest req) {
        Principal p = Auth.current(req);

        String plate = Auth.resolvePlate(
                p,
                null,
                () -> users.plateOf(p.userId())
        );

        return reservations.getCurrent(plate);
    }


    @DeleteMapping("/reservations/current")
    public Map<String, Object> cancel(@RequestParam(required = false) String plate,
                                      @RequestBody(required = false) ReserveInput body,
                                      HttpServletRequest req) {
        Principal p = Auth.current(req);
        String requested = plate != null ? plate : body != null ? body.plate() : null;
        String resolved = Auth.resolvePlate(p, requested, () -> users.plateOf(p.userId()));
        return reservations.cancelCurrent(resolved);
    }
}
