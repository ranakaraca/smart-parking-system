package edu.okan.parking.service;

import edu.okan.parking.web.ApiException;
import org.junit.jupiter.api.Test;

import java.time.Instant;

import static org.junit.jupiter.api.Assertions.*;

class CameraServiceTest {

    private static final Instant T = Instant.parse("2026-12-11T18:57:00Z");   // 21:57 in Istanbul

    @Test
    void parsesPhoneTimestamps() {
        assertEquals(T, CameraService.parseInstant("2026-12-11T18:57:00Z"));
        assertEquals(T, CameraService.parseInstant("2026-12-11T21:57:00+03:00"));
        assertEquals(T, CameraService.parseInstant("2026-12-11T21:57:00"));       // no offset = Istanbul
        assertEquals(T, CameraService.parseInstant("2026-12-11 21:57:00"));
        assertEquals(T, CameraService.parseInstant(T.toEpochMilli()));
        assertEquals(T, CameraService.parseInstant(T.getEpochSecond()));          // seconds also accepted
        assertEquals(T, CameraService.parseInstant(String.valueOf(T.toEpochMilli())));
        assertThrows(ApiException.class, () -> CameraService.parseInstant("yesterday"));
    }

    @Test
    void dateBoundsCoverTheWholeLocalDay() {
        assertEquals(Instant.parse("2026-12-10T21:00:00Z"), CameraService.parseBound("2026-12-11", false));
        assertEquals(Instant.parse("2026-12-11T21:00:00Z"), CameraService.parseBound("2026-12-11", true));
        assertNull(CameraService.parseBound(" ", false));
    }

    @Test
    void acceptsDirectionSynonyms() {
        assertEquals("entry", CameraService.normalizeDirection("IN"));
        assertEquals("exit", CameraService.normalizeDirection(" Exit "));
        assertEquals("exit", CameraService.normalizeDirection("çıkış"));
        assertThrows(ApiException.class, () -> CameraService.normalizeDirection("sideways"));
        assertThrows(ApiException.class, () -> CameraService.normalizeDirection(null));
    }
}
