package edu.okan.parking.domain;

import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Optional;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Pure business rules with no framework dependencies (easy to unit-test).
 */
public final class ParkingRules {

    private ParkingRules() {}

    public static final int TOTAL_SPOTS = 61;
    public static final int PENALTY_PER_HOUR = 60;          // ₺ per started overdue hour
    public static final int MIN_PASSWORD_LENGTH = 8;

    /** Duration (minutes) → price (₺), matching the frontend tariff. */
    public static final Map<Integer, Integer> TARIFF = Map.of(
            60, 50,
            120, 90,
            240, 160,
            720, 250
    );

    // ---------------------------------------------------------------- dynamic pricing

    /** A price level: applies from fromPercent occupancy upwards; prices = TARIFF × multiplier. */
    public record PriceLevel(String name, int fromPercent, double multiplier) {}

    /**
     * Fewer cars → cheaper, more cars → more expensive (team request, 2026-12-11).
     * Placeholder numbers until the team agrees on its own; "normal" = the original tariff.
     *   0–29 % full → low (×0.8)   30–69 % → normal (×1.0)   70–89 % → busy (×1.2)   90–100 % → full (×1.5)
     */
    public static final List<PriceLevel> PRICE_LEVELS = List.of(
            new PriceLevel("low", 0, 0.8),
            new PriceLevel("normal", 30, 1.0),
            new PriceLevel("busy", 70, 1.2),
            new PriceLevel("full", 90, 1.5));

    public static final PriceLevel NORMAL_LEVEL = PRICE_LEVELS.get(1);

    /** Whole-number percentage of usable spots that are taken (occupied or reserved). */
    public static int occupancyPercent(int taken, int usable) {
        if (usable <= 0) return 100;
        return (int) Math.min(100, Math.max(0, Math.round(taken * 100.0 / usable)));
    }

    public static PriceLevel priceLevel(int occupancyPercent) {
        PriceLevel level = PRICE_LEVELS.get(0);
        for (PriceLevel l : PRICE_LEVELS) if (occupancyPercent >= l.fromPercent()) level = l;
        return level;
    }

    /** basePrice × multiplier, rounded to the nearest ₺5 so prices look normal (72 → 70, 108 → 110). */
    public static int scaledPrice(int basePrice, double multiplier) {
        return (int) (Math.round(basePrice * multiplier / 5.0) * 5);
    }

    // ---------------------------------------------------------------- input normalisation

    public static String normalizeEmail(String email) {
        return email == null ? null : email.trim().toLowerCase(Locale.ROOT);
    }

    /** "34 abc  123 " → "34 ABC 123" (trim, upper-case, collapse inner spaces). */
    public static String normalizePlate(String plate) {
        if (plate == null) return null;
        String p = plate.trim().replaceAll("\\s+", " ").toUpperCase(Locale.ROOT);
        return p.isEmpty() ? null : p;
    }

    public static boolean isValidPlate(String normalizedPlate) {
        return normalizedPlate != null && normalizedPlate.matches("[A-Z0-9 \\-]{2,15}");
    }

    public static boolean isValidPaymentMethod(String m) {
        return "card".equals(m) || "cash".equals(m);
    }

    // ---------------------------------------------------------------- spots & QR

    private static final Pattern SPOT_CODE = Pattern.compile("^([PQ])?0*(\\d{1,2})$");

    /** Formats spot number 6 → "P06". */
    public static String spotId(int n) {
        return String.format("P%02d", n);
    }

    public static boolean isValidSpotId(String id) {
        return id != null && parseSpotCode(id).map(id::equals).orElse(false);
    }

    /**
     * Parses a scanned QR payload into a spot id P01–P61.
     * Accepts "P06", "p6", "Q06", "06", "https://host/path?qr=P06", "https://host/spot/P06".
     */
    public static Optional<String> parseSpotCode(String raw) {
        String token = extractQrToken(raw);
        if (token == null) return Optional.empty();
        Matcher m = SPOT_CODE.matcher(token);
        if (!m.matches()) return Optional.empty();
        int n = Integer.parseInt(m.group(2));
        if (n < 1 || n > TOTAL_SPOTS) return Optional.empty();
        return Optional.of(spotId(n));
    }

    /** Returns the code token from a QR payload (upper-cased), e.g. "Q06". */
    public static String extractQrToken(String raw) {
        if (raw == null) return null;
        String s = raw.trim();
        if (s.isEmpty()) return null;

        if (s.toLowerCase(Locale.ROOT).startsWith("http://") || s.toLowerCase(Locale.ROOT).startsWith("https://")) {
            try {
                URI uri = URI.create(s);
                String query = uri.getRawQuery();
                if (query != null) {
                    for (String pair : query.split("&")) {
                        int eq = pair.indexOf('=');
                        if (eq <= 0) continue;
                        String key = pair.substring(0, eq).toLowerCase(Locale.ROOT);
                        if (key.equals("qr") || key.equals("code") || key.equals("spot")) {
                            s = URLDecoder.decode(pair.substring(eq + 1), StandardCharsets.UTF_8);
                            return s.trim().toUpperCase(Locale.ROOT);
                        }
                    }
                }
                String path = uri.getPath();
                if (path != null && !path.isBlank()) {
                    String[] parts = path.split("/");
                    s = parts[parts.length - 1];
                } else {
                    return null;
                }
            } catch (IllegalArgumentException e) {
                return null;
            }
        }
        return s.trim().toUpperCase(Locale.ROOT);
    }

    // ---------------------------------------------------------------- time & penalties

    /** Whole minutes elapsed between two epoch-ms instants (floored, never negative). */
    public static long elapsedMinutes(long fromMs, long toMs) {
        return Math.max(0, (toMs - fromMs) / 60_000L);
    }

    /** Overdue minutes = elapsed − paid, never negative. */
    public static long overMinutes(long elapsedMinutes, long paidMinutes) {
        return Math.max(0, elapsedMinutes - paidMinutes);
    }

    /** Math.ceil(overMinutes / 60) * PENALTY_PER_HOUR. */
    public static int penaltyFor(long overMinutes) {
        if (overMinutes <= 0) return 0;
        return (int) ((overMinutes + 59) / 60) * PENALTY_PER_HOUR;
    }
}
