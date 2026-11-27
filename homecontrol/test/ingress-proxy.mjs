// Simulates the Supervisor's peer address and sidebar routing in Docker CI.
import { createServer, request } from "node:http";
const prefix = "/api/hassio_ingress/test-panel";
createServer((req, res) => {
  if (req.url === "/") {
    res.writeHead(200, { "content-type": "text/html" });
    res.end('<iframe title="Home Control reliability" src="' + prefix + '" style="width:100%;height:95vh;border:0"></iframe>');
    return;
  }
  if (req.url !== prefix && !req.url.startsWith(prefix + "/")) return res.writeHead(404).end();
  const upstream = request({
    host: "addon", port: 8099, method: req.method, path: req.url.slice(prefix.length) || "/",
    headers: { "x-ingress-path": prefix },
  }, response => {
    res.writeHead(response.statusCode, response.headers);
    response.pipe(res);
  });
  upstream.on("error", () => res.writeHead(502).end());
  req.pipe(upstream);
}).listen(8910, "0.0.0.0");
