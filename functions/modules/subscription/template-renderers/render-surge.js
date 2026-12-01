import { urlsToClashProxies } from '../../../utils/url-to-clash.js';
import { normalizeUnifiedTemplateModel } from '../template-model.js';

function buildProxyLine(proxy) {
    const type = String(proxy.type || '').toLowerCase();
    const name = proxy.name || 'Untitled';
    const server = proxy.server;
    const port = proxy.port;
    if (!server || !port) return null;

    if (type === 'trojan') {
        const extras = [`password=${proxy.password || ''}`];
        const sni = proxy.servername ?? proxy.sni;
        if (sni !== undefined) extras.push(`sni=${sni}`);
        if (proxy.network === 'ws') {
            extras.push('ws=true');
            const wsOpts = proxy['ws-opts'] || proxy.wsOpts;
            if (wsOpts?.path) extras.push(`ws-path=${wsOpts.path}`);
            if (wsOpts?.headers?.Host) extras.push(`ws-headers=Host:${wsOpts.headers.Host}`);
        }
        if (proxy['skip-cert-verify'] === true || proxy.skipCertVerify === true) extras.push('skip-cert-verify=true');
        return `${name} = trojan, ${server}, ${port}, ${extras.join(', ')}`;
    }
    if (type === 'ss' || type === 'shadowsocks') {
        const extras = [`encrypt-method=${proxy.cipher || 'aes-128-gcm'}`, `password=${proxy.password || ''}`];
        const plugin = proxy.plugin || '';
        const opts = proxy['plugin-opts'] || proxy.pluginOpts || {};
        if (plugin === 'obfs-local' || proxy.obfs) {
            const obfsMode = opts.mode || proxy.obfs;
            if (obfsMode) extras.push(`obfs=${obfsMode}`);
            const obfsHost = opts.host || proxy['obfs-host'];
            if (obfsHost) extras.push(`obfs-host=${obfsHost}`);
            const obfsUri = opts.uri || proxy['obfs-uri'];
            if (obfsUri) extras.push(`obfs-uri=${obfsUri}`);
        } else if (plugin === 'v2ray-plugin' || opts.mode === 'websocket') {
            extras.push('ws=true');
            if (opts.path) extras.push(`ws-path=${opts.path}`);
            if (opts.host) extras.push(`ws-headers=Host:${opts.host}`);
            if (opts.tls || opts.mode === 'websocket-tls') extras.push('tls=true');
        }
        if (proxy.udp) extras.push('udp-relay=true');
        return `${name} = ss, ${server}, ${port}, ${extras.join(', ')}`;
    }
    if (type === 'vmess') {
        const extras = [`username=${proxy.uuid || ''}`];
        const network = proxy.network || '';
        
        if (network === 'ws' || proxy['ws-opts']) {
            extras.push('ws=true');
            const wsOpts = proxy['ws-opts'] || proxy.wsOpts;
            if (wsOpts?.path) extras.push(`ws-path=${wsOpts.path}`);
            if (wsOpts?.headers?.Host) extras.push(`ws-headers=Host:${wsOpts.headers.Host}`);
        } else if (network === 'grpc') {
            extras.push('transport=grpc');
            const grpcOpts = proxy['grpc-opts'] || proxy.grpcOpts;
            if (grpcOpts?.['grpc-service-name']) extras.push(`grpc-service-name=${grpcOpts['grpc-service-name']}`);
        } else if (network === 'h2') {
            extras.push('transport=h2');
            const h2Opts = proxy['h2-opts'] || proxy.h2Opts;
            if (h2Opts?.path) extras.push(`h2-path=${h2Opts.path}`);
            if (h2Opts?.host) {
                const host = Array.isArray(h2Opts.host) ? h2Opts.host[0] : h2Opts.host;
                extras.push(`h2-host=${host}`);
            }
        }

        if (proxy.alterId === 0 || proxy.alterId === undefined || proxy.alterId === null) extras.push('vmess-aead=true');
        const sni = proxy.servername ?? proxy.sni;
        if (proxy.tls || sni !== undefined) extras.push('tls=true');
        if (sni !== undefined) extras.push(`sni=${sni}`);
        if (proxy['skip-cert-verify'] === true || proxy.skipCertVerify === true) extras.push('skip-cert-verify=true');
        return `${name} = vmess, ${server}, ${port}, ${extras.join(', ')}`;
    }
    if (type === 'vless') return null;
    if (type === 'hysteria2' || type === 'hy2') {
        const extras = [`password=${proxy.password || ''}`];
        const sni = proxy.servername ?? proxy.sni;
        if (sni !== undefined) extras.push(`sni=${sni}`);
        // Surge 用 salamander-password 表达 Hysteria2 Salamander 混淆 (Mac 6.4.4+ / iOS 5.17.0+)
        if (String(proxy.obfs || '').toLowerCase() === 'salamander' && proxy['obfs-password']) {
            // 密码中的逗号不能被解释成 Surge 参数分隔符，与内置输出保持一致。
            const password = proxy['obfs-password'];
            const value = /[,\s"=]/.test(password) ? `"${password.replace(/"/g, '\\"')}"` : password;
            extras.push('salamander-password=' + value);
        }
        return `${name} = hysteria2, ${server}, ${port}, ${extras.join(', ')}`;
    }
    if (type === 'tuic') {
        const extras = [];
        const sni = proxy.servername ?? proxy.sni;
        if (sni !== undefined) extras.push(`sni=${sni}`);
        if (proxy['congestion-control']) extras.push(`congestion-control=${proxy['congestion-control']}`);
        if (proxy['congestion-controller']) extras.push(`congestion-control=${proxy['congestion-controller']}`);
        if (proxy['udp-relay-mode'] === 'native') extras.push(`udp-relay=true`);
        if (proxy.alpn) {
            const alpn = Array.isArray(proxy.alpn) ? proxy.alpn.join(',') : proxy.alpn;
            extras.push(`alpn=${alpn}`);
        }
        if (proxy.uuid) {
            const token = proxy.password ? `${proxy.uuid}:${proxy.password}` : proxy.uuid;
            extras.unshift(`token=${token}`);
        } else if (proxy.password) {
            extras.unshift(`token=${proxy.password}`);
        }
        if (proxy['skip-cert-verify'] === true || proxy.skipCertVerify === true) extras.push('skip-cert-verify=true');
        return `${name} = tuic, ${server}, ${port}, ${extras.join(', ')}`;
    }
    if (type === 'wireguard') {
        const extras = [];
        if (proxy['private-key']) extras.push(`private-key=${proxy['private-key']}`);
        if (proxy['public-key']) extras.push(`peer-public-key=${proxy['public-key']}`);
        if (proxy.reserved) {
            const reserved = Array.isArray(proxy.reserved) ? proxy.reserved.join('/') : proxy.reserved;
            extras.push(`client-id=${reserved}`);
        }
        return `${name} = wireguard, ${server}, ${port}${extras.length ? `, ${extras.join(', ')}` : ''}`;
    }
    if (type === 'http' || type === 'https' || type === 'socks5') {
        const extras = [];
        if (proxy.username) extras.push(`username=${proxy.username}`);
        if (proxy.password) extras.push(`password=${proxy.password}`);
        if (type === 'https') extras.push('tls=true');
        return `${name} = ${type === 'socks5' ? 'socks5' : 'http'}, ${server}, ${port}${extras.length ? `, ${extras.join(', ')}` : ''}`;
    }
    if (type === 'anytls') {
        const extras = [`password=${proxy.password || ''}`];
        const sni = proxy.servername ?? proxy.sni;
        if (sni !== undefined) extras.push(`sni=${sni}`);
        if (proxy.alpn) {
            const alpn = Array.isArray(proxy.alpn) ? proxy.alpn.join(',') : proxy.alpn;
            extras.push(`alpn=${alpn}`);
        }
        if (proxy['skip-cert-verify'] === true) extras.push('skip-cert-verify=true');
        return `${name} = anytls, ${server}, ${port}, ${extras.join(', ')}`;
    }

    return null;
}

function buildProxyGroupLine(group) {
    const type = String(group.type || 'select').toLowerCase();
    const rawMembers = Array.isArray(group.members) ? group.members.filter(Boolean) : [];
    const members = (['url-test', 'fallback', 'load-balance'].includes(type)
        ? rawMembers.filter(member => !['DIRECT', 'REJECT', 'REJECT-DROP', 'PASS'].includes(String(member).toUpperCase()))
        : rawMembers).join(', ');
    // 正则已经展开成成员列表，Surge 的 policy-path 只接受外部文件或 URL。
    const hasFilters = Array.isArray(group.filters) && group.filters.length > 0;
    if (type === 'url-test' || type === 'fallback' || (type === 'load-balance' && hasFilters)) {
        const url = group.options?.url || 'http://www.gstatic.com/generate_204';
        const interval = group.options?.interval || 300;
        const base = `${group.name} = ${type}, ${members}, url=${url}, interval=${interval}`;
        const tolerance = group.options?.tolerance;
        return type !== 'load-balance' && tolerance ? `${base}, tolerance=${tolerance}` : base;
    }
    return `${group.name} = ${type === 'load-balance' ? type : 'select'}, ${members}`;
}

function buildRuleLine(rule) {
    const type = String(rule.type || '').toUpperCase();
    if (!type) return null;
    if (type === 'RULE-SET') return `RULE-SET,${rule.value},${rule.policy}`;
    if (type === 'MATCH' || type === 'FINAL') return `FINAL,${rule.policy}`;
    if (type === 'GEOIP') return `GEOIP,${rule.value || 'CN'},${rule.policy}`;
    return `${type},${rule.value},${rule.policy}`;
}

export function renderSurgeFromTemplateModel(model, options = {}) {
    const normalizedModel = normalizeUnifiedTemplateModel(model);
    const nodeList = typeof options.nodeList === 'string' ? options.nodeList : '';
    const proxyUrls = nodeList
        .split('\n')
        .map(line => line.trim())
        .filter(line => line && !line.startsWith('#'));
    const proxies = Array.isArray(normalizedModel.proxies) && normalizedModel.proxies.length > 0
        ? normalizedModel.proxies
        : urlsToClashProxies(proxyUrls, options);

    const proxyLines = proxies.map(buildProxyLine).filter(Boolean);
    const groupLines = normalizedModel.groups
        .filter(group => Array.isArray(group.members) && group.members.length > 0)
        .map(buildProxyGroupLine)
        .filter(Boolean);
    const ruleLines = normalizedModel.rules.map(buildRuleLine).filter(Boolean);

    return [
        '[General]',
        'loglevel = notify',
        'dns-server = 223.5.5.5, 114.114.114.114',
        'skip-proxy = 127.0.0.1, 192.168.0.0/16, 10.0.0.0/8, 172.16.0.0/12, 100.64.0.0/10, localhost, *.local, elpass.app',
        'external-controller-access = MiSub@0.0.0.0:6170',
        'allow-wifi-access = true',
        'enhanced-mode-interface = any',
        'internet-test-url = http://www.apple.com/library/test/success.html',
        'proxy-test-url = http://www.gstatic.com/generate_204',
        'test-timeout = 5',
        '',
        '[Proxy]',
        ...proxyLines,
        '',
        '[Proxy Group]',
        ...groupLines,
        '',
        '[Rule]',
        ...ruleLines,
        ''
    ].join('\n');
}
