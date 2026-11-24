// A loopback port nothing listens on, for a `backfill-pipeline --rebuild` run
// whose target is its config's own DB: the D5 guard probes serve's port, and
// the default 8787 is the production dashboard's on a dev box.
export function closedPort(): number {
  const l = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
  const port = l.port;
  l.stop(true);
  return port;
}
