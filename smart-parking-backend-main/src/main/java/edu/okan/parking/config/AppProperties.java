package edu.okan.parking.config;

import org.springframework.boot.context.properties.ConfigurationProperties;

import java.util.List;

/**
 * All values come from environment variables (see .env.example) —
 * nothing environment-specific (IPs, secrets) is hard-coded.
 */
@ConfigurationProperties(prefix = "app")
public record AppProperties(
        String jwtSecret,
        long jwtTtlHours,
        String hostPin,
        String deviceApiKey,
        List<String> corsAllowedOrigins,
        boolean demoMode,
        int reservationTtlMinutes,
        boolean dynamicPricing
) {}
