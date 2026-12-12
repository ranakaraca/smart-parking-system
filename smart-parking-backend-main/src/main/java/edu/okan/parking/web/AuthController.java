package edu.okan.parking.web;

import edu.okan.parking.auth.Auth;
import edu.okan.parking.auth.Principal;
import edu.okan.parking.service.UserService;
import edu.okan.parking.service.UserService.ProfileInput;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.http.HttpStatus;
import org.springframework.web.bind.annotation.*;

import java.util.Map;

/** 1. Auth & Customer Account */
@RestController
@RequestMapping("/api")
public class AuthController {

    private final UserService users;

    public AuthController(UserService users) {
        this.users = users;
    }

    public record LoginInput(String email, String password) {}

    @PostMapping("/auth/register")
    @ResponseStatus(HttpStatus.CREATED)
    public Map<String, Object> register(@RequestBody ProfileInput body) {
        return users.register(body);
    }

    @PostMapping("/auth/login")
    public Map<String, Object> login(@RequestBody LoginInput body) {
        return users.login(body.email(), body.password());
    }

    @GetMapping("/customer/profile")
    public Map<String, Object> profile(HttpServletRequest req) {
        Principal p = Auth.customer(req);
        Map<String, Object> profile = users.profileById(p.userId());
        profile.remove("id");
        return profile;
    }

    @PatchMapping("/customer/profile")
    public Map<String, Object> updateProfile(@RequestBody ProfileInput body, HttpServletRequest req) {
        Principal p = Auth.customer(req);
        return users.updateProfile(p.userId(), body);
    }
}
