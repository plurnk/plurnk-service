---
"@plurnk/plurnk-service": patch
---

Drain idle HTTP/1.1 keep-alive connections in `HttpListener.close()` so
persistent clients cannot hang listener shutdown (#1878).
