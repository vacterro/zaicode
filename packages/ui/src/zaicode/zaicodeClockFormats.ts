/**
 * Date formatters for what redraws with the clock (T-820). Building an Intl
 * formatter costs about 0.1 ms, using a built one about 1 µs, and the header
 * clock asks every second, a smooth second hand on every frame.
 *
 * A formatter keeps the time zone it was built in, so it is built again when
 * the UTC offset moves (DST, or the system zone changed).
 */
const formats = new Map<string, { offset: number; format: Intl.DateTimeFormat }>();

/** `options` should be a constant: its text is the cache key. */
export function zaicodeClockDate(date: Date, options: Intl.DateTimeFormatOptions): string {
  const key = JSON.stringify(options);
  const offset = date.getTimezoneOffset();
  let entry = formats.get(key);
  if (entry?.offset !== offset) {
    entry = { offset, format: new Intl.DateTimeFormat("en-GB", options) };
    formats.set(key, entry);
  }
  return entry.format.format(date);
}

const ZONE_ID_KEPT_MS = 60_000;
let zoneId: { at: number; offset: number; value: string } | undefined;

/** The system zone ("Europe/Tallinn"); two zones can share an offset, so it is read again every minute. */
export function zaicodeClockZoneId(date: Date): string {
  const at = date.getTime();
  const offset = date.getTimezoneOffset();
  if (!zoneId || zoneId.offset !== offset || Math.abs(at - zoneId.at) >= ZONE_ID_KEPT_MS) {
    zoneId = { at, offset, value: Intl.DateTimeFormat().resolvedOptions().timeZone };
  }
  return zoneId.value;
}
