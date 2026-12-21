# Catalog timing control

Use a clean checkout of
[the original revision](https://github.com/risu729/recludat/tree/c5b36b50f0472010c6855ef7e9ccb4902323f38d).
Follow its
[build instructions](https://github.com/risu729/recludat/blob/c5b36b50f0472010c6855ef7e9ccb4902323f38d/README.md#build-and-test)
through `mise install` and `mise run build`. Keep the pinned Pateat reference
and both WASM files. Set `lustret` to the absolute path of this repository. From
the root of that Recludat checkout, run on Linux with Node 26.15.1 and Python 3.

```sh
mise exec -- bash "$lustret/docs/research/fixtures/catalog/reproduce.sh"
```

[The runner](reproduce.sh) builds a temporary local bundle containing Recludat
and Pateat code. The
[upstream license terms](https://github.com/risu729/recludat/blob/c5b36b50f0472010c6855ef7e9ccb4902323f38d/LICENSING.md)
apply to the combined program. Keep it local. The runner removes it on exit.
[Each process](work.mjs) uses only a synthetic fixture. It compares the
serialized metadata against the client result in memory and prints sizes, counts
and timings. [The verifier](verify.py) checks all six pairs. Compare the counts
and order to the [historical results](../../delivery-controls.md#catalog-cost).
Absolute timings depend on the host and its load.
