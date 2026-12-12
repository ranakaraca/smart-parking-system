package edu.okan.parking.web;

import edu.okan.parking.auth.Auth;
import edu.okan.parking.auth.Principal;
import edu.okan.parking.domain.ParkingRules;
import edu.okan.parking.service.ParkingService;
import edu.okan.parking.service.SupportService;
import edu.okan.parking.service.UserService;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;

import java.util.Map;

/** 4. Exit Gate Check & Support Requests */
@RestController
@RequestMapping("/api")
public class ExitSupportController {

    private final ParkingService parking;
    private final SupportService support;
    private final UserService users;

    public ExitSupportController(ParkingService parking, SupportService support, UserService users) {
        this.parking = parking;
        this.support = support;
        this.users = users;
    }

    public record ExitBody(String plate, Integer simulatedMinutes) {}
    public record SupportBody(String plate, String message) {}

    /**
     * Called by the exit-gate phone/camera (X-Device-Key) or the host panel.
     * The plate recognised by the camera is sent here.
     */
    @PostMapping("/exit/check")
    public Map<String, Object> exitCheck(@RequestBody ExitBody body, HttpServletRequest req) {
        Auth.staff(req);
        String plate = ParkingRules.normalizePlate(body.plate());
        if (plate == null) throw ApiException.badRequest("plate is required");
        return parking.exitCheck(plate, body.simulatedMinutes());
    }

    /**
     * Exit camera saw the car leaving: ends the session (creates the fine if overdue) and frees the spot.
     * Response = /exit/check fields + sessionEnded, completedSession, fineCreated, spotStatus.
     */
    @PostMapping("/exit/leave")
    public Map<String, Object> exitLeave(@RequestBody ExitBody body, HttpServletRequest req) {
        Auth.staff(req);
        String plate = ParkingRules.normalizePlate(body.plate());
        if (plate == null) throw ApiException.badRequest("plate is required");
        return parking.exitLeave(plate, body.simulatedMinutes());
    }

    @PostMapping("/support/requests")
    @ResponseStatus(HttpStatus.CREATED)
    public Map<String, Object> create(@RequestBody SupportBody body, HttpServletRequest req) {
        Principal p = Auth.current(req);
        String plate = Auth.resolvePlate(p, body.plate(), () -> users.plateOf(p.userId()));
        return support.create(plate, body.message());
    }

    /** Customers see their own requests; hosts see all (or filter with ?plate=). */
    @GetMapping("/support/requests")
    public Map<String, Object> list(@RequestParam(required = false) String plate, HttpServletRequest req) {
        Principal p = Auth.current(req);
        if (p.isHost()) return support.list(ParkingRules.normalizePlate(plate));
        return support.list(Auth.resolvePlate(p, plate, () -> users.plateOf(p.userId())));
    }
}
