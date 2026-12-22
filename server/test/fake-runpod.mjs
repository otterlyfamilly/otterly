// A tiny stand-in for the RunPod v2 API, enough for the e2e test.
import http from 'node:http';

export function fakeRunpod(port) {
  const pods = new Map();
  let n = 0;
  const gpus = [
    { id: 'NVIDIA GeForce RTX 4090', name: 'RTX 4090', memory: 24, price: { secure: 0.69, community: 0.34 }, availability: 'HIGH' },
    { id: 'NVIDIA A100 80GB PCIe', name: 'A100 PCIe', memory: 80, price: { secure: 1.64, community: 1.19 }, availability: 'LOW' },
    { id: 'NVIDIA A100-SXM4-80GB', name: 'A100 SXM', memory: 80, price: { secure: 1.89, community: 1.39 }, availability: 'MEDIUM' },
    { id: 'NVIDIA H100 80GB HBM3', name: 'H100 SXM', memory: 80, price: { secure: 2.99, community: 2.69 }, availability: 'NONE' },
  ];
  const srv = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://x');
    const send = (c, o) => { res.writeHead(c, { 'Content-Type': 'application/json' }); res.end(o === undefined ? '' : JSON.stringify(o)); };
    if (req.headers.authorization !== 'Bearer test-key') return send(401, { message: 'bad key' });
    let body = '';
    for await (const c of req) body += c;
    body = body ? JSON.parse(body) : {};
    if (req.method === 'GET' && url.pathname === '/v2/catalog/gpus') return send(200, { gpus });
    if (req.method === 'GET' && url.pathname === '/v2/pods') return send(200, { pods: [...pods.values()], pagination: { hasNextPage: false } });
    if (req.method === 'POST' && url.pathname === '/v2/pods') {
      const id = `pod${++n}`;
      const pod = { id, name: body.name, status: 'PROVISIONING', gpu: { id: body.gpu.id, count: 1 }, env: body.env, stopAt: body.stopAt, startedAt: null, ports: body.ports, ssh: { proxy: null, direct: null }, cost: 0.69, body };
      pods.set(id, pod);
      return send(201, pod);
    }
    const m = /^\/v2\/pods\/([^/]+)\/action$/.exec(url.pathname);
    if (req.method === 'POST' && m && pods.has(m[1])) {
      const p = pods.get(m[1]);
      if (body.action === 'stop') p.status = 'EXITED';
      if (body.action === 'terminate') { pods.delete(m[1]); return send(204); }
      return send(200, p);
    }
    send(404, { message: 'not found' });
  });
  return new Promise((r) => srv.listen(port, () => r({ srv, pods })));
}
