function invalidClock(message) {
  return Object.assign(new Error(message), { code: 'TEST_CLOCK_INVALID' });
}

function normalizeTime(value) {
  let milliseconds;
  if (value instanceof Date) milliseconds = value.getTime();
  else if (typeof value === 'number') milliseconds = value;
  else if (typeof value === 'string' && value.trim()) {
    milliseconds = Date.parse(value);
  } else {
    throw invalidClock('controllable clock requires a Date, epoch millisecond number or ISO string');
  }
  if (!Number.isFinite(milliseconds) || Number.isNaN(new Date(milliseconds).getTime())) {
    throw invalidClock('controllable clock value is not a valid time');
  }
  return milliseconds;
}

export function createControllableClock(initial = new Date()) {
  let currentMs = normalizeTime(initial);

  const read = () => new Date(currentMs);
  const set = value => {
    currentMs = normalizeTime(value);
    return read();
  };
  const advance = milliseconds => {
    if (!Number.isSafeInteger(milliseconds) || milliseconds < 0) {
      throw invalidClock('advance requires a non-negative safe integer in milliseconds');
    }
    const next = currentMs + milliseconds;
    if (!Number.isSafeInteger(next) || Number.isNaN(new Date(next).getTime())) {
      throw invalidClock('advanced controllable clock is outside the valid Date range');
    }
    currentMs = next;
    return read();
  };

  return Object.freeze({
    clock: read,
    setNow: set,
    read,
    readIso: () => new Date(currentMs).toISOString(),
    set,
    advance
  });
}
