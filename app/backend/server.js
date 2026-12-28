const http = require('http');
const os = require('os');
const client = require('prom-client');

client.collectDefaultMetrics();

const requestsTotal = new client.Counter({
  name: 'http_requests_total',
  help: 'Total HTTP requests',
  labelNames: ['method', 'route', 'status'],
});

const items = [
  { id: 1, name: 'first' },
  { id: 2, name: 'second' },
];

const port = Number(process.env.PORT || 3000);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const path = url.pathname;

  if (req.method === 'GET' && path === '/health') {
    requestsTotal.inc({ method: 'GET', route: '/health', status: 200 });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ status: 'ok', uptime: process.uptime() }));
  }

  if (req.method === 'GET' && path === '/metrics') {
    res.writeHead(200, { 'Content-Type': client.register.contentType });
    return res.end(await client.register.metrics());
  }

  if (req.method === 'GET' && path === '/api/items') {
    requestsTotal.inc({ method: 'GET', route: '/api/items', status: 200 });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ items, host: os.hostname() }));
  }

  if (req.method === 'POST' && path === '/api/items') {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => {
      try {
        const parsed = JSON.parse(body || '{}');
        const item = { id: items.length + 1, name: String(parsed.name || 'item') };
        items.push(item);
        requestsTotal.inc({ method: 'POST', route: '/api/items', status: 201 });
        res.writeHead(201, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(item));
      } catch {
        requestsTotal.inc({ method: 'POST', route: '/api/items', status: 400 });
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid JSON' }));
      }
    });
    return;
  }

  requestsTotal.inc({ method: req.method, route: '404', status: 404 });
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: 'Not Found' }));
});

server.listen(port, () => {
  console.log(`Backend listening on :${port}`);
});