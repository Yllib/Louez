# Private reservation API

This optional adapter runs alongside the standalone v2.4.0 image. It calls the signed-in dashboard procedures for manual bookings, date changes and unit assignments. It has no database access. The public REST API stays unchanged.

Build with Node 22 or newer, esbuild and Zod 4 available in the workspace.

```sh
esbuild docker/reservation-api.ts --bundle --platform=node --format=esm --outfile=adapter.mjs
node adapter.mjs
```

Run on a private network, with no published port. Set LOUEZ_URL and LOUEZ_ORIGIN to the internal app URL, LOUEZ_STORE to the store ID, LOUEZ_USER and LOUEZ_PASSWORD to the operator credentials, ADAPTER_KEY to a random 32-byte hex key and SOURCE_URL to the source for the deployed revision. Keep these credentials on the server. The key grants write access to this store. The adapter accepts one write at a time.

POST JSON to port 3100 with the adapter key as a bearer token. The Zod schemas in reservation-api.ts define the request bodies.

* /book creates a confirmed reservation for fixed-price products. Use integer cents for each unit's full rental price, the discount and the expected total. Use an untracked fixed product for a service. The store checks totals and stock under lock. No customer email or overbooking.
* /reschedule moves a booking to new dates with an expected total in cents. The dashboard checks capacity and the total. It sends no email.
* /assign sets the units for one reservation item. An empty array releases the assignment.

Persist the request identity and lock the booking in the calling service before sending. After a timeout or server failure, check the reservation records before attempting another write. A booking may have committed even when the response was lost.
