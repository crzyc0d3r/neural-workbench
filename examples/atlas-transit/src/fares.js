// Use integer cents so changing a fare never introduces rounding error.
export function calculateFare(zones) {
  if (!Number.isSafeInteger(zones) || zones < 1 || zones > 6) {
    throw new RangeError('Choose between one and six zones');
  }
  return zones * 275;
}
