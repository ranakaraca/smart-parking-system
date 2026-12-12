package edu.okan.parking.domain;

import org.junit.jupiter.api.Test;

import java.util.Optional;

import static org.junit.jupiter.api.Assertions.*;

class ParkingRulesTest {

    @Test
    void parsesQrPayloads() {
        assertEquals(Optional.of("P06"), ParkingRules.parseSpotCode("P06"));
        assertEquals(Optional.of("P06"), ParkingRules.parseSpotCode("Q06"));
        assertEquals(Optional.of("P06"), ParkingRules.parseSpotCode("p6"));
        assertEquals(Optional.of("P06"), ParkingRules.parseSpotCode("https://ranakaraca.github.io/smart-parking-system/?qr=P06"));
        assertEquals(Optional.of("P61"), ParkingRules.parseSpotCode("https://example.com/spot/P61"));
        assertTrue(ParkingRules.parseSpotCode("P62").isEmpty());
        assertTrue(ParkingRules.parseSpotCode("P00").isEmpty());
        assertTrue(ParkingRules.parseSpotCode("hello").isEmpty());
        assertTrue(ParkingRules.parseSpotCode(null).isEmpty());
    }

    @Test
    void normalisesInput() {
        assertEquals("34 ABC 123", ParkingRules.normalizePlate("  34 abc   123 "));
        assertEquals("a@b.com", ParkingRules.normalizeEmail("  A@B.com "));
    }

    @Test
    void penaltiesMatchExitCheckExamples() {
        // 45 min, 60 paid → no fine; 60 → exact limit; 95 → 35 over → 60; 180 → 120 over → 120
        assertEquals(0, ParkingRules.penaltyFor(ParkingRules.overMinutes(45, 60)));
        assertEquals(0, ParkingRules.penaltyFor(ParkingRules.overMinutes(60, 60)));
        assertEquals(60, ParkingRules.penaltyFor(ParkingRules.overMinutes(95, 60)));
        assertEquals(120, ParkingRules.penaltyFor(ParkingRules.overMinutes(180, 60)));
        assertEquals(180, ParkingRules.penaltyFor(121));   // 2h01m over → 3 started hours
    }
}
