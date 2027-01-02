import { calculateFare } from './fares.js';

export function planJourney(zones) {
  return { zones, fareCents: calculateFare(zones) };
}
