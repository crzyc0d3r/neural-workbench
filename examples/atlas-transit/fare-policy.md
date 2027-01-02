# Atlas Transit fare policy

A trip crosses one to six zones. Charge 275 cents per zone. Show the rider
550 cents for a two-zone trip even when the ticket machine is offline.

The [journey planner](src/trip.js) calls [calculateFare](src/fares.js).
The [journey tests](tests/trip.test.js) cover a valid trip and an invalid
zone count. A proposed journey cap would change the fare for longer trips.
