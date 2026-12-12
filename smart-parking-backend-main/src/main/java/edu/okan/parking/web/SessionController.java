package edu.okan.parking.web;

import edu.okan.parking.auth.Auth;
import edu.okan.parking.auth.Principal;
import edu.okan.parking.service.FineService;
import edu.okan.parking.service.ParkingService;
import edu.okan.parking.service.UserService;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;

import java.math.BigDecimal;
import java.util.Map;

/** 3. Parking Sessions, Payment, History & Fines */
@RestController
@RequestMapping("/api")
public class SessionController {

    private final ParkingService parking;
    private final FineService fines;
    private final UserService users;

    public SessionController(ParkingService parking, FineService fines, UserService users) {
        this.parking = parking;
        this.fines = fines;
        this.users = users;
    }

    /** entryTimestamp from the client is accepted but ignored — the server clock is the source of truth. */
    public record PayBody(String spotId, String qrId, String plate, Integer paidMinutes, BigDecimal paidAmount,
                          String paymentMethod, Long entryTimestamp) {}

    public record EndBody(String plate, String spotId) {}

    @PostMapping("/parking/sessions/pay")
    @ResponseStatus(HttpStatus.CREATED)
    public Map<String, Object> pay(@RequestBody PayBody body, HttpServletRequest req) {
        Principal p = Auth.customer(req);   // payment is always made by the customer
        String plate = Auth.resolvePlate(p, body.plate(), () -> users.plateOf(p.userId()));
        String defaultMethod = (String) users.profileById(p.userId()).get("paymentMethod");
        return parking.pay(plate,
                new ParkingService.PayInput(body.spotId(), body.qrId(), body.paidMinutes(), body.paidAmount(), body.paymentMethod()),
                defaultMethod);
    }

    @GetMapping("/parking/sessions/active")
    public Map<String, Object> active(@RequestParam(required = false) String plate, HttpServletRequest req) {
        return parking.active(plate(req, plate));
    }

    @PostMapping("/parking/sessions/end")
    public Map<String, Object> end(@RequestBody(required = false) EndBody body, HttpServletRequest req) {
        String plate = plate(req, body == null ? null : body.plate());
        return parking.end(plate, body == null ? null : body.spotId());
    }

    @GetMapping("/parking/history")
    public Map<String, Object> history(@RequestParam(required = false) String plate, HttpServletRequest req) {
        return parking.history(plate(req, plate));
    }

    @GetMapping("/fines")
    public Map<String, Object> fines(@RequestParam(required = false) String plate, HttpServletRequest req) {
        return fines.list(plate(req, plate));
    }

    @PostMapping("/fines/{fineId}/pay")
    public Map<String, Object> payFine(@PathVariable long fineId, HttpServletRequest req) {
        Principal p = Auth.current(req);
        if (p.isHost()) return fines.pay(fineId, null);          // paid at the host desk
        if (!p.isCustomer()) throw ApiException.forbidden("Not allowed");
        return fines.pay(fineId, users.plateOf(p.userId()));
    }

    private String plate(HttpServletRequest req, String requested) {
        Principal p = Auth.current(req);
        return Auth.resolvePlate(p, requested, () -> users.plateOf(p.userId()));
    }
}
