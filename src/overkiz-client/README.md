# overkiz-client (modified copy)

Copy of the sources of [overkiz-client](https://github.com/dubocr/overkiz-client) 1.0.23 by Romain Duboc,
distributed under the Apache License 2.0 (see `LICENSE` at the root of this repository).

Changes compared to the original:

- `ApiClient.ts`: a failed login is forgotten, so that the next request logs in again
- `ApiClient.ts`: requests time out after 60 seconds, and the login lockdown is capped to 4 hours
- `ApiClient.ts`: the mDNS socket is closed after each gateway lookup, and its errors are handled
- `Client.ts`: polling and refresh tasks keep running when the session is rejected, until a new event
  listener is registered. The delay between attempts is capped to 5 minutes
- `Client.ts`: errors of the refresh triggered by an event are handled
- Imports adapted to ES modules, test script removed
