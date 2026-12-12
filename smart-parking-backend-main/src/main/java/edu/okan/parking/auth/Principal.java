package edu.okan.parking.auth;

/**
 * Who is calling.
 *  - role "customer": userId + plate from the JWT
 *  - role "host":     host/admin panel (PIN login)
 *  - role "device":   gate camera / phone sending plate data (X-Device-Key header)
 */
public record Principal(String role, String userId, String plate) {
    public static final String CUSTOMER = "customer";
    public static final String HOST = "host";
    public static final String DEVICE = "device";

    public boolean isCustomer() { return CUSTOMER.equals(role); }
    public boolean isHost()     { return HOST.equals(role); }
    public boolean isDevice()   { return DEVICE.equals(role); }
    /** Host or device = trusted staff/system caller that may act on any plate. */
    public boolean isStaff()    { return isHost() || isDevice(); }
}
