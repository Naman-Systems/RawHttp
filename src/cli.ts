import { Command } from 'commander';
import { createHttpServer } from './http/server';
import { createDefaultRouter } from './http/router';
import { createProxy } from './proxy/reverseProxy';
import { DnsResolver } from './dns/resolver';

const program = new Command();

program
  .name('basics-raw-http')
  .description('Raw HTTP server and reverse proxy on TCP sockets with custom DNS resolver')
  .version('1.0.0');

// Shared options for both modes
const sharedOptions = (cmd: Command): Command =>
  cmd
    .option('-p, --listen-port <port>', 'Port to listen on', '8080')
    .option('--dns-server <ip>', 'DNS server IP address', '8.8.8.8')
    .option('--dns-port <port>', 'DNS server port', '53')
    .option('--cache-ttl-override <seconds>', 'Override DNS response TTL (for demo purposes)');

// ── server mode ──────────────────────────────────────────────────────────────
sharedOptions(
  program
    .command('server')
    .description('Start standalone HTTP server with demo routes (/, /echo, /headers)'),
).action((opts) => {
  const port = parseInt(opts.listenPort, 10);
  if (isNaN(port)) {
    process.stderr.write(`Invalid port: ${opts.listenPort}\n`);
    process.exit(1);
  }

  const router = createDefaultRouter();
  const server = createHttpServer(router, { port });

  server.listen(port, () => {
    process.stdout.write(`HTTP server listening on port ${port}\n`);
    process.stdout.write(`  GET  http://localhost:${port}/\n`);
    process.stdout.write(`  GET  http://localhost:${port}/headers\n`);
    process.stdout.write(`  POST http://localhost:${port}/echo  (echo request body)\n`);
  });
});

// ── proxy mode ───────────────────────────────────────────────────────────────
sharedOptions(
  program
    .command('proxy')
    .description('Start reverse proxy forwarding requests to an upstream host')
    .requiredOption('--upstream-host <hostname>', 'Upstream hostname to proxy to')
    .option('--upstream-port <port>', 'Upstream port', '80'),
).action((opts) => {
  const listenPort = parseInt(opts.listenPort, 10);
  const upstreamPort = parseInt(opts.upstreamPort, 10);
  const dnsPort = parseInt(opts.dnsPort, 10);
  const ttlOverride = opts.cacheTtlOverride ? parseInt(opts.cacheTtlOverride, 10) : undefined;

  if (isNaN(listenPort) || isNaN(upstreamPort) || isNaN(dnsPort)) {
    process.stderr.write('Invalid port number\n');
    process.exit(1);
  }

  const resolver = new DnsResolver({
    dnsServer: opts.dnsServer,
    dnsPort,
    timeoutMs: 3000,
    ttlOverride,
  });

  const proxy = createProxy({
    upstreamHost: opts.upstreamHost,
    upstreamPort,
    resolver,
  });

  proxy.listen(listenPort, () => {
    process.stdout.write(`Reverse proxy listening on port ${listenPort}\n`);
    process.stdout.write(`  Upstream: ${opts.upstreamHost}:${upstreamPort}\n`);
    process.stdout.write(`  DNS:      ${opts.dnsServer}:${dnsPort}\n`);
    if (ttlOverride !== undefined) {
      process.stdout.write(`  TTL override: ${ttlOverride}s\n`);
    }
  });
});

program.parse(process.argv);
