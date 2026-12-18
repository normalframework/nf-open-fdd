---
title: BACnet scan RDF namespaces
parent: NF operations
nav_order: 6
---

# BACnet scan RDF namespaces

Open-FDD uses two different RDF base namespaces on purpose. They answer different questions and are not
interchangeable without a dedicated merge step.

## Site model export (`urn:nf:`)

The NF app builds Haystack Turtle from the modeled site (`static/model.js`, `modelToTurtle`). Subjects are
`urn:nf:<NF record uuid>` so the graph is stable across hosts and matches the Model and RDF tab, the `rdf` hook,
and the Python client's `read_turtle()` import. This graph describes **what NF knows about the building**
(points, equipment, BACnet server objects NF exposes, and history references).

## BACnet site scan (`urn:bacnet-site-scan:`)

[`tools/bacnet-scan/bacnet_site_scan.py`](../../tools/bacnet-scan/bacnet_site_scan.py) walks the BACnet/IP wire
with bacpypes3. It emits standard `bacnet:` terms from `BACnetGraph` **plus** derived topology and scan facts under
the `scan:` prefix bound to **`urn:bacnet-site-scan:`** (see `tools/bacnet-scan/scan_namespace.json`). That graph
describes **what devices answered on the LAN during a scan** (routers, networks, object priority, read failures).

The older lab scanner used `urn:bacnet-scan:`; the current tool uses `urn:bacnet-site-scan:` so exports from both
eras are distinguishable ([Port notes](PORT_NOTES.html)).

## Why they are not unified

Unifying would require either rewriting scan subjects into `urn:nf:` (only possible after correlating every BACnet
object with an NF point record) or rewriting the NF model export into BACnet scan terms (losing Haystack semantics).
Neither is trivial and both would break existing consumers of either graph. Validation workflows therefore keep the
graphs separate: model export for rules and SPARQL, site scan for discovery and offline BACnet review.

## Constants

| Constant | Value | Where |
|---|---|---|
| NF model base | `urn:nf:` | `rdfBaseOf()` in `shared/static/model.js` |
| BACnet scan namespace | `urn:bacnet-site-scan:` | `SCAN` in `bacnet_site_scan.py`, `scan_namespace.json` |