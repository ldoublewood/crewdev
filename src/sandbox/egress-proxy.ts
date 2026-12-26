import { PACKAGE_HOSTS } from './types.js';

/**
 * Docker 沙箱的联网代理，运行在单独的容器里。沙箱所在的网络没有外网出口，只能经过它。
 * 只支持 HTTPS 的 CONNECT，只放行白名单，并拒绝解析到内网的域名。
 * 写成字符串是为了直接复制进容器，不需要单独构建镜像。
 */
export const EGRESS_PROXY_SOURCE = `
import { createServer } from 'node:http';
import { lookup } from 'node:dns/promises';
import { connect, BlockList } from 'node:net';

const allowed = new Set(${JSON.stringify(PACKAGE_HOSTS)});
const internal = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['224.0.0.0', 3]]) internal.addSubnet(net, bits);

const server = createServer((_request, response) => response.writeHead(403).end('blocked'));
server.on('connect', async (request, client, head) => {
  client.on('error', () => client.destroy());
  const refuse = () => client.end('HTTP/1.1 403 Forbidden\\r\\n\\r\\n');
  const [host, port] = request.url.split(':');
  if (port !== '443' || !allowed.has(host.toLowerCase())) return refuse();
  try {
    // 先解析再检查，并连接检查过的那个地址，防止两次解析结果不同。
    const { address } = await lookup(host, { family: 4 });
    if (internal.check(address)) return refuse();
    const upstream = connect(443, address, () => {
      client.write('HTTP/1.1 200 Connection Established\\r\\n\\r\\n');
      upstream.write(head);
      upstream.pipe(client).pipe(upstream);
    });
    upstream.on('error', () => client.destroy());
    client.on('close', () => upstream.destroy());
  } catch {
    refuse();
  }
});
server.listen(3128);
`;
