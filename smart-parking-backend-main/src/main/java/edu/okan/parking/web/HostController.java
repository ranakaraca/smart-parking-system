package edu.okan.parking.web;

import edu.okan.parking.auth.Auth;
import edu.okan.parking.auth.JwtService;
import edu.okan.parking.config.AppProperties;
import edu.okan.parking.service.SpotService;
import edu.okan.parking.service.SupportService;
import edu.okan.parking.service.VehicleService;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.Map;

/** 5. Host / Admin Management */
@RestController
@RequestMapping("/api/host")
public class HostController {

    private final AppProperties props;
    private final JwtService jwt;
    private final SpotService spots;
    private final VehicleService vehicles;
    private final SupportService support;

    public HostController(AppProperties props, JwtService jwt, SpotService spots,
                          VehicleService vehicles, SupportService support) {
        this.props = props;
        this.jwt = jwt;
        this.spots = spots;
        this.vehicles = vehicles;
        this.support = support;
    }

    public record PinBody(String pin) {}
    /** paidMinutes is optional: 0/absent = host-parked vehicle with no meter (never fined). */
    public record SpotStatusBody(String status, String plate, String car, Integer paidMinutes) {}
    public record PreArrivalBody(String plate, String car, Long entryTimestamp) {}
    public record CameraEntryAssignmentBody(String plate, String car) {}
    public record VehicleBody(String plate) {}
    public record SupportStatusBody(String status) {}

    @PostMapping("/login")
    public Map<String, Object> login(@RequestBody PinBody body) {
        String expected = props.hostPin();
        boolean ok = body.pin() != null && expected != null && MessageDigest.isEqual(
                body.pin().getBytes(StandardCharsets.UTF_8), expected.getBytes(StandardCharsets.UTF_8));
        if (!ok) throw ApiException.unauthorized("Invalid PIN");
        return Map.of("authenticated", true, "role", "host", "token", jwt.issueHostToken());
    }

    @PatchMapping("/spots/{spotId}/status")
    public Map<String, Object> setSpotStatus(@PathVariable String spotId, @RequestBody SpotStatusBody body,
                                             HttpServletRequest req) {
        Auth.host(req);
        String status = body.status() == null ? null : body.status().trim().toLowerCase();
        return spots.hostUpdateStatus(spotId.trim().toUpperCase(), status, body.plate(), body.car(), body.paidMinutes());
    }

    /** Host seeds a car that was already parked, including its manually known entry time. */
    @PostMapping("/spots/{spotId}/pre-arrival")
    public Map<String, Object> registerPreArrival(@PathVariable String spotId, @RequestBody PreArrivalBody body,
                                                  HttpServletRequest req) {
        Auth.host(req);
        return spots.hostRegisterPreArrival(spotId.trim().toUpperCase(), body.plate(), body.car(), body.entryTimestamp());
    }

    /** Host assigns an existing entrance-camera event to a parking cell without logging another read. */
    @PostMapping("/spots/{spotId}/camera-entry")
    public Map<String, Object> assignCameraEntry(@PathVariable String spotId,
                                                 @RequestBody CameraEntryAssignmentBody body,
                                                 HttpServletRequest req) {
        Auth.host(req);
        return spots.hostAssignCameraEntry(spotId.trim().toUpperCase(), body.plate(), body.car());
    }

    @PostMapping("/reset")
    public Map<String, Object> reset(HttpServletRequest req) {
        Auth.host(req);
        return spots.reset();
    }

    @GetMapping("/vehicles")
    public Map<String, Object> listVehicles(HttpServletRequest req) {
        Auth.host(req);
        return vehicles.list();
    }

    @PostMapping("/vehicles")
    @ResponseStatus(HttpStatus.CREATED)
    public Map<String, Object> addVehicle(@RequestBody VehicleBody body, HttpServletRequest req) {
        Auth.host(req);
        return vehicles.add(body.plate());
    }

    @DeleteMapping("/vehicles/{plate}")
    public Map<String, Object> removeVehicle(@PathVariable String plate, HttpServletRequest req) {
        Auth.host(req);
        return vehicles.remove(plate);
    }

    @PatchMapping("/support/{requestId}")
    public Map<String, Object> updateSupport(@PathVariable long requestId, @RequestBody SupportStatusBody body,
                                             HttpServletRequest req) {
        Auth.host(req);
        return support.setStatus(requestId, body.status());
    }
}
