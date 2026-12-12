package edu.okan.parking.domain;

import org.junit.jupiter.api.Test;

import java.util.List;

import static org.junit.jupiter.api.Assertions.*;

class PricingAndVisitsTest {

    @Test
    void priceLevelsFollowOccupancy() {
        assertEquals("low", ParkingRules.priceLevel(0).name());
        assertEquals("low", ParkingRules.priceLevel(29).name());
        assertEquals("normal", ParkingRules.priceLevel(30).name());
        assertEquals("busy", ParkingRules.priceLevel(70).name());
        assertEquals("full", ParkingRules.priceLevel(90).name());
        assertEquals("full", ParkingRules.priceLevel(100).name());
        assertEquals(51, ParkingRules.occupancyPercent(30, 59));   // 50.8 % rounds to 51
        assertEquals(100, ParkingRules.occupancyPercent(0, 0));
    }

    @Test
    void scaledPricesAreRoundedToFive() {
        assertEquals(40, ParkingRules.scaledPrice(50, 0.8));
        assertEquals(70, ParkingRules.scaledPrice(90, 0.8));    // 72
        assertEquals(130, ParkingRules.scaledPrice(160, 0.8));  // 128
        assertEquals(110, ParkingRules.scaledPrice(90, 1.2));   // 108
        assertEquals(375, ParkingRules.scaledPrice(250, 1.5));
        for (var e : ParkingRules.TARIFF.entrySet())             // normal level = original tariff
            assertEquals(e.getValue(), ParkingRules.scaledPrice(e.getValue(), ParkingRules.NORMAL_LEVEL.multiplier()));
    }

    private static Visits.Event ev(long id, String plate, String dir, long minute) {
        return new Visits.Event(id, plate, dir, minute * 60_000L, null);
    }

    @Test
    void pairsEntriesAndExitsAndKeepsUnmatchedReads() {
        List<Visits.Visit> v = Visits.pair(List.of(
                ev(1, "A", "exit", 5),      // A was already inside → exit_only
                ev(2, "A", "entry", 10),
                ev(3, "A", "exit", 70),     // complete, 60 min
                ev(4, "B", "entry", 20),
                ev(5, "B", "entry", 30),    // second entry without exit → first becomes entry_only
                ev(6, "B", "exit", 50),     // complete, 20 min
                ev(7, "C", "entry", 40)));  // still inside → entry_only

        assertEquals(5, v.size());
        assertEquals(List.of("exit_only", "complete", "entry_only", "complete", "entry_only"),
                v.stream().map(Visits.Visit::type).toList());
        Visits.Visit a = v.get(1);
        assertEquals("A", a.plate());
        assertEquals(60L, a.durationMinutes());
        assertEquals(2L, a.entryEventId());
        assertEquals(3L, a.exitEventId());
        Visits.Visit b = v.get(3);
        assertEquals("B", b.plate());
        assertEquals(20L, b.durationMinutes());
        assertEquals("C", v.get(4).plate());
    }
}
