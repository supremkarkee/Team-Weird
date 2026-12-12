// Public interface of the bookings module (Pair 2). Other modules import only from here.
// Only functions agreed with the consuming pair are published; do not add guesses.

/**
 * Does this vehicle have an active booking?
 *
 * Active means BR-04: CONFIRMED, REASSIGNMENT_REQUIRED, or PENDING_PAYMENT whose
 * expires_at is still in the future (database clock, BR-45).
 *
 * Pass the caller's transaction client as `db` so the check runs inside the same
 * transaction that holds the vehicle row lock (BR-43, T-43). This function does
 * not lock anything itself.
 *
 * STUB (T-93): always resolves to false, because no booking can exist yet.
 * T-22 and T-43 replace it with the real query before T-39 (checkout holds)
 * can create bookings.
 *
 * @param {string} vehicleId UUID of the vehicle
 * @param {{ db?: { query: Function } }} [options] the caller's pool or transaction client
 * @returns {Promise<boolean>}
 */
export async function hasActiveBookingForVehicle(vehicleId, { db } = {}) {
    if (typeof vehicleId !== 'string' || vehicleId.trim() === '') {
        throw new TypeError('vehicleId must be a non-empty string');
    }
    void db; // used by the real query (T-22, T-43) // later iterations
    return false;
}