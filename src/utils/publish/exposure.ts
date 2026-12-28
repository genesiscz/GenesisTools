import type { ShareServerConfig } from "../genesis-tools/publish/store";

export const TUNNEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function listenOrigin(host: string, port: number): string {
    const authority = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    return `http://${authority}:${port}`;
}

export function proxySnippet(input: {
    proxy: "apache" | "nginx" | "caddy" | "other";
    server: ShareServerConfig;
}): string {
    const { server, proxy } = input;
    const { host, port } = server.listen;
    const backend = listenOrigin(host, port);
    const origin = new URL(server.publicOrigin);
    const { hostname } = origin;
    // A Caddy site without a scheme is HTTPS, so an HTTP origin keeps its scheme; `host` keeps a custom port.
    const caddySite = origin.protocol === "https:" ? origin.host : origin.origin;
    // Caddy reads a site on port 80 as plain HTTP, which would send the shared files without TLS.
    const httpsOnPort80 = origin.protocol === "https:" && origin.port === "80";

    switch (proxy) {
        case "apache":
            return `# In the VirtualHost for ${hostname}
ProxyPreserveHost On
ProxyPass "/" "${backend}/"
ProxyPassReverse "/" "${backend}/"`;
        case "nginx":
            return `# In the server block for ${hostname}
location / {
    client_max_body_size 64m;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_pass ${backend};
}`;
        case "caddy":
            if (httpsOnPort80) {
                return `# Caddy cannot serve HTTPS on port 80. Set publicOrigin to an https origin with another port, then run the setup again.`;
            }

            return `${caddySite} {
    reverse_proxy ${backend}
}`;
        default:
            return `Proxy ${server.publicOrigin} to ${backend} and preserve the Host header.`;
    }
}
