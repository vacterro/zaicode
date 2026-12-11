// POST-FIX subject: rejected/failed/stale/noop never admit a Director delivery.
function classify(ack) {
  if (ack.status === "accepted") return { admitted: true, state: "ADMITTED", reasonCode: null };
  if (ack.status === "duplicate") return { admitted: true, state: "DUPLICATE", reasonCode: null };
  if (ack.status === "noop") return { admitted: false, state: "NOOP", reasonCode: ack.reasonCode ?? null };
  return { admitted: false, state: "REJECTED", reasonCode: ack.reasonCode ?? null };
}
module.exports = { classify };
