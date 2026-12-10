# Upstream provenance

This is a local, independent hardened implementation informed by [vitalio-sh/thunderbird-cli v1.3.0](https://github.com/vitalio-sh/thunderbird-cli/tree/1810a005638bc8d1c2ac3d4260099b806725222b), extension v2.3.0. It is not the original npm package or extension, not wire-compatible, and not an upstream endorsement. The upstream MIT license and copyright notice are retained in `LICENSE`.

The HTTP/WebSocket bridge is not included. This project uses a new extension ID and Native Messaging host with a mutually authenticated TLS loopback endpoint. Command routing and account grants are deny-by-default. The CLI cannot perform permanent deletion, moves, mark-as-read updates, or immediate sends. No credentials or mailbox data are included in the project.
