package edu.okan.parking.domain;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;

/**
 * Turns the raw camera log into visits (entry → exit pairs), per plate, in time order.
 * Reads do not always match up in real life, so unmatched reads are kept, not dropped:
 *  - complete   : an entry followed by an exit
 *  - exit_only  : an exit with no entry before it (car was already inside when collection
 *                 started, or came in by the second road)
 *  - entry_only : an entry with no exit after it (still inside, or left unseen); also used when a
 *                 second entry arrives before any exit
 */
public final class Visits {

    private Visits() {}

    public record Event(long id, String plate, String direction, long timeMs, String lot) {}

    public record Visit(String plate, String type, Long entryMs, Long exitMs, Long durationMinutes,
                        Long entryEventId, Long exitEventId, String lot) {}

    public static List<Visit> pair(List<Event> events) {
        List<Event> sorted = new ArrayList<>(events);
        sorted.sort(Comparator.comparing(Event::plate).thenComparingLong(Event::timeMs).thenComparingLong(Event::id));

        List<Visit> visits = new ArrayList<>();
        Event open = null;   // entry waiting for its exit (same plate)
        for (Event e : sorted) {
            if (open != null && !open.plate().equals(e.plate())) {
                visits.add(entryOnly(open));
                open = null;
            }
            if ("entry".equals(e.direction())) {
                if (open != null) visits.add(entryOnly(open));
                open = e;
            } else if (open != null) {
                long minutes = Math.max(0, (e.timeMs() - open.timeMs()) / 60_000L);
                visits.add(new Visit(e.plate(), "complete", open.timeMs(), e.timeMs(), minutes,
                        open.id(), e.id(), open.lot() != null ? open.lot() : e.lot()));
                open = null;
            } else {
                visits.add(new Visit(e.plate(), "exit_only", null, e.timeMs(), null, null, e.id(), e.lot()));
            }
        }
        if (open != null) visits.add(entryOnly(open));

        visits.sort(Comparator.comparingLong(v -> v.entryMs() != null ? v.entryMs() : v.exitMs()));
        return visits;
    }

    private static Visit entryOnly(Event e) {
        return new Visit(e.plate(), "entry_only", e.timeMs(), null, null, e.id(), null, e.lot());
    }
}
