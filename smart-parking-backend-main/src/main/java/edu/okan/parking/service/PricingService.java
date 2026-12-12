package edu.okan.parking.service;

import edu.okan.parking.config.AppProperties;
import edu.okan.parking.data.Rows;
import edu.okan.parking.domain.ParkingRules;
import edu.okan.parking.domain.ParkingRules.PriceLevel;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;

/**
 * Current parking prices. With DYNAMIC_PRICING=false (default) this is always the fixed TARIFF;
 * with true, the TARIFF is scaled by the occupancy level (ParkingRules.PRICE_LEVELS).
 */
@Service
public class PricingService {

    private final JdbcTemplate db;
    private final AppProperties props;

    public PricingService(JdbcTemplate db, AppProperties props) {
        this.db = db;
        this.props = props;
    }

    public record Quote(boolean dynamic, int occupancyPercent, int taken, int usable,
                        PriceLevel level, Map<Integer, Integer> prices) {}

    public Quote current() {
        Map<String, Object> c = db.queryForMap("""
                select count(*) filter (where status in ('occupied','reserved'))      as taken,
                       count(*) filter (where status not in ('disabled','unavailable')) as usable
                  from spots""");
        int taken = ((Number) c.get("taken")).intValue();
        int usable = ((Number) c.get("usable")).intValue();
        int occupancy = ParkingRules.occupancyPercent(taken, usable);
        PriceLevel level = props.dynamicPricing() ? ParkingRules.priceLevel(occupancy) : ParkingRules.NORMAL_LEVEL;

        Map<Integer, Integer> prices = new TreeMap<>();
        ParkingRules.TARIFF.forEach((min, base) -> prices.put(min, ParkingRules.scaledPrice(base, level.multiplier())));
        return new Quote(props.dynamicPricing(), occupancy, taken, usable, level, prices);
    }

    /** GET /api/pricing */
    public Map<String, Object> describe() {
        Quote q = current();
        List<Map<String, Object>> prices = new ArrayList<>();
        q.prices().forEach((min, price) -> prices.add(Rows.of(
                "minutes", min, "price", price, "basePrice", ParkingRules.TARIFF.get(min))));
        List<Map<String, Object>> levels = new ArrayList<>();
        for (PriceLevel l : ParkingRules.PRICE_LEVELS)
            levels.add(Rows.of("name", l.name(), "fromPercent", l.fromPercent(), "multiplier", l.multiplier()));
        return Rows.of(
                "dynamic", q.dynamic(),
                "occupancyPercent", q.occupancyPercent(),
                "takenSpots", q.taken(),
                "usableSpots", q.usable(),
                "level", q.level().name(),
                "multiplier", q.level().multiplier(),
                "prices", prices,
                "penaltyPerHour", ParkingRules.PENALTY_PER_HOUR,
                "levels", levels);
    }
}
