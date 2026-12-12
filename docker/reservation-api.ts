// SPDX-License-Identifier: AGPL-3.0-only
// Internal, single-store adapter for v2.4 dashboard writes missing from REST.
import { timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { z } from "zod";

const config = z
  .object({
    LOUEZ_URL: z.url(),
    LOUEZ_ORIGIN: z.url(),
    LOUEZ_STORE: z.string().min(1),
    LOUEZ_USER: z.email(),
    LOUEZ_PASSWORD: z.string().min(16),
    ADAPTER_KEY: z.string().min(40),
    SOURCE_URL: z.url(),
  })
  .parse(process.env);
const headers = {
  "Content-Type": "application/json",
  Origin: config.LOUEZ_ORIGIN,
};
const expected = Buffer.from("Bearer " + config.ADAPTER_KEY);
const id = z.string().regex(/^[\w-]{21}$/);
const cents = z.int().min(0).max(999999999);
const booking = z
  .object({
    customer: z.object({
      email: z.email(),
      firstName: z.string().min(1).max(200),
      lastName: z.string().min(1).max(200),
      phone: z.string().max(50).optional(),
    }),
    startDate: z.iso.datetime(),
    endDate: z.iso.datetime(),
    lines: z
      .array(
        z.object({
          productId: id,
          quantity: z.int().min(1).max(10000),
          amount: cents,
        }),
      )
      .min(1)
      .max(100),
    discount: cents,
    total: cents,
    notes: z.string().max(12000),
  })
  .strict()
  .refine(
    (v) =>
      Date.parse(v.endDate) > Date.parse(v.startDate) &&
      v.lines.reduce((sum, line) => sum + line.quantity * line.amount, 0) -
        v.discount ===
        v.total,
  );
const reschedule = z
  .object({
    reservationId: id,
    startDate: z.iso.datetime(),
    endDate: z.iso.datetime(),
    total: cents,
  })
  .strict()
  .refine((v) => Date.parse(v.startDate) < Date.parse(v.endDate));
const assignment = z
  .object({ reservationItemId: id, unitIds: z.array(id).max(500) })
  .strict();

let session = "";
async function login() {
  const reply = await fetch(
    new URL("/api/auth/sign-in/email", config.LOUEZ_URL),
    {
      method: "POST",
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({
        email: config.LOUEZ_USER,
        password: config.LOUEZ_PASSWORD,
      }),
    },
  );
  if (!reply.ok) throw Error("Login failed");
  session = reply.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  if (!session) throw Error("Missing session");
}
async function rpc(operation: string, input: unknown) {
  if (!session) await login();
  const response = await fetch(
    new URL("/api/rpc/dashboard/reservations/" + operation, config.LOUEZ_URL),
    {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(20000),
      headers: {
        ...headers,
        cookie: session,
        "x-csrf-token": "orpc",
        "louez-store": config.LOUEZ_STORE,
      },
      body: JSON.stringify({ json: input }),
    },
  );
  if (response.status === 401 || response.status === 403) session = "";
  const data = z
    .object({
      json: z.object({
        success: z.boolean().optional(),
        reservationId: id.optional(),
        error: z.string().optional(),
      }),
    })
    .parse(await response.json());
  if (
    response.status >= 500 ||
    response.status === 401 ||
    response.status === 403
  )
    throw Error("Unavailable");
  return data.json;
}

let busy = false;
createServer(async (req, res) => {
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Link", "<" + config.SOURCE_URL + '>; rel="source"');
  function send(status: number, body: unknown) {
    res.writeHead(status).end(JSON.stringify(body));
  }
  if (req.url === "/health" && req.method === "GET")
    return send(200, { source: config.SOURCE_URL });
  const key = Buffer.from(req.headers.authorization ?? "");
  if (key.length !== expected.length || !timingSafeEqual(key, expected))
    return send(401, { error: "Unauthorized" });
  if (
    req.method !== "POST" ||
    req.headers["content-type"] !== "application/json"
  )
    return send(400, { error: "JSON required" });
  if (busy) return send(429, { error: "Busy" });
  busy = true;
  try {
    let text = "";
    for await (const chunk of req.setEncoding("utf8")) {
      text += chunk;
      if (text.length > 65536) return send(413, { error: "Request too large" });
    }
    let input: unknown;
    try {
      input = JSON.parse(text);
    } catch {
      return send(400, { error: "Invalid JSON" });
    }
    if (req.url === "/reschedule") {
      const change = reschedule.safeParse(input);
      if (!change.success) return send(400, { error: "Invalid dates" });
      const { reservationId, startDate, endDate, total } = change.data;
      const result = await rpc("updateReservation", {
        reservationId,
        payload: {
          startDate,
          endDate,
          expectedTotal: total / 100,
          notifyCustomerByEmail: false,
          allowOverbooking: false,
        },
      });
      return result.success
        ? send(200, { changed: true })
        : send(409, { error: "Reschedule refused" });
    }
    if (req.url === "/assign") {
      const units = assignment.safeParse(input);
      if (!units.success) return send(400, { error: "Invalid assignment" });
      const result = await rpc("assignUnitsToItem", units.data);
      return result.success
        ? send(200, { assigned: true })
        : send(409, { error: "Assignment refused" });
    }
    if (req.url !== "/book") return send(404, { error: "Unknown operation" });
    const parsed = booking.safeParse(input);
    if (!parsed.success) return send(400, { error: "Invalid booking" });
    const v = parsed.data;
    // Fixed products use a single price per unit for the entire booking.
    const result = await rpc("createManualReservation", {
      payload: {
        newCustomer: v.customer,
        startDate: v.startDate,
        endDate: v.endDate,
        items: v.lines.map((line) => ({
          productId: line.productId,
          quantity: line.quantity,
          priceOverride: { unitPrice: line.amount / 100 },
        })),
        expectedTotal: v.total / 100,
        discountAmount: v.discount / 100,
        internalNotes: v.notes,
        sendConfirmationEmail: false,
        sendAsQuote: false,
        allowOverbooking: false,
      },
    });
    if (result.reservationId) return send(201, { id: result.reservationId });
    if (result.error === "errors.insufficientCapacity")
      return send(409, { error: "Insufficient stock" });
    return send(422, { error: "Booking refused" });
  } catch {
    // A lost response can follow a committed booking. The caller must reconcile before retrying.
    send(502, { error: "Check booking status" });
  } finally {
    busy = false;
  }
}).listen(3100);
