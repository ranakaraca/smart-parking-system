package edu.okan.parking.web;

import edu.okan.parking.auth.Auth;
import edu.okan.parking.auth.Principal;
import edu.okan.parking.data.Rows;
import edu.okan.parking.domain.Visits;
import edu.okan.parking.service.CameraService;
import edu.okan.parking.service.PricingService;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.HttpHeaders;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;

import java.util.List;
import java.util.Map;

/** 6. Camera entry/exit log (real-life data for stats) and current pricing. */
@RestController
@RequestMapping("/api")
public class CameraController {

    private static final MediaType CSV = MediaType.parseMediaType("text/csv;charset=UTF-8");

    private final CameraService camera;
    private final PricingService pricing;

    public CameraController(CameraService camera, PricingService pricing) {
        this.camera = camera;
        this.pricing = pricing;
    }

    /**
     * THE camera endpoint: the phone (X-Device-Key) sends every plate it reads, e.g. { "plate": "34ABC123" }.
     * direction is optional — without it the backend decides entry or exit (see CameraService.inferDirection).
     * The host can add reads by hand (source = manual).
     * 201 = stored, 200 = duplicate read (same plate within 2 minutes), nothing new stored.
     */
    @PostMapping("/camera/events")
    public ResponseEntity<Map<String, Object>> log(@RequestBody CameraService.EventInput body, HttpServletRequest req) {
        Principal p = Auth.staff(req);
        CameraService.Logged r = camera.log(body, p.isHost());
        return ResponseEntity.status(r.created() ? HttpStatus.CREATED : HttpStatus.OK).body(r.body());
    }

    /** Host: the raw log, newest first. ?format=csv downloads it. */
    @GetMapping("/camera/events")
    public ResponseEntity<?> list(@RequestParam(required = false) String from, @RequestParam(required = false) String to,
                                  @RequestParam(required = false) String plate,
                                  @RequestParam(required = false) String direction,
                                  @RequestParam(required = false) Integer limit,
                                  @RequestParam(required = false) String format, HttpServletRequest req) {
        Auth.host(req);
        boolean csv = "csv".equalsIgnoreCase(format);
        Integer max = csv && limit == null ? Integer.valueOf(Integer.MAX_VALUE) : limit;   // CSV = everything; null → default 500
        List<Map<String, Object>> events = camera.list(from, to, plate, direction, max);
        if (csv) return csv("camera-events.csv", CameraService.eventsCsv(events));
        return ResponseEntity.ok(Rows.of("count", events.size(), "items", events));
    }

    @DeleteMapping("/camera/events/{id}")
    public Map<String, Object> delete(@PathVariable long id, HttpServletRequest req) {
        Auth.host(req);
        return camera.delete(id);
    }

    /** Host: entry → exit pairs (complete / entry_only / exit_only) with stay duration. ?format=csv downloads it. */
    @GetMapping("/camera/visits")
    public ResponseEntity<?> visits(@RequestParam(required = false) String from, @RequestParam(required = false) String to,
                                    @RequestParam(required = false) String format, HttpServletRequest req) {
        Auth.host(req);
        List<Visits.Visit> visits = camera.visits(from, to);
        if ("csv".equalsIgnoreCase(format)) return csv("camera-visits.csv", CameraService.visitsCsv(visits));
        return ResponseEntity.ok(Rows.of("count", visits.size(),
                "items", visits.stream().map(CameraService::visitJson).toList()));
    }

    /** Host: totals, stay times, traffic per hour and per day (Istanbul time). */
    @GetMapping("/camera/stats")
    public Map<String, Object> stats(@RequestParam(required = false) String from, @RequestParam(required = false) String to,
                                     HttpServletRequest req) {
        Auth.host(req);
        return camera.stats(from, to);
    }

    /** Public: current prices (fixed tariff, or occupancy-based when DYNAMIC_PRICING=true). */
    @GetMapping("/pricing")
    public Map<String, Object> pricing() {
        return pricing.describe();
    }

    private static ResponseEntity<String> csv(String filename, String body) {
        return ResponseEntity.ok()
                .contentType(CSV)
                .header(HttpHeaders.CONTENT_DISPOSITION, "attachment; filename=\"" + filename + "\"")
                .body(body);
    }
}
