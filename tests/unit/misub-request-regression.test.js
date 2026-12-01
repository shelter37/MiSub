import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';

const createAdapter = vi.fn();
const getStorageType = vi.fn();

vi.mock('../../functions/storage-adapter.js', () => ({
    StorageFactory: {
        createAdapter: (...args) => createAdapter(...args),
        getStorageType: (...args) => getStorageType(...args),
        resolveKV: (env) => env?.MISUB_KV || null
    },
    STORAGE_TYPES: { KV: 'kv', D1: 'd1' }
}));

function createStorageAdapter({ settings = {}, subscriptions = [], profiles = [] } = {}) {
    const store = new Map([
        ['worker_settings_v1', settings],
        ['misub_subscriptions_v1', subscriptions],
        ['misub_profiles_v1', profiles]
    ]);

    return {
        store,
        get: vi.fn(async (key) => store.has(key) ? store.get(key) : null),
        put: vi.fn(async (key, value) => {
            store.set(key, value);
            return true;
        }),
        getAllSubscriptions: vi.fn(async () => subscriptions),
        getAllProfiles: vi.fn(async () => profiles),
        getSubscriptionsByIds: vi.fn(async (ids) => subscriptions.filter(item => ids.includes(item.id)))
    };
}

function silenceExpectedRequestLogs() {
    return vi.spyOn(console, 'log').mockImplementation(() => {});
}

describe('handleMisubRequest regression coverage', () => {
    beforeEach(() => {
        vi.resetModules();
        vi.clearAllMocks();
        getStorageType.mockResolvedValue('kv');
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it('uses the real storage adapter for per-subscription protective node cache', async () => {
        const subscriptions = [{
            id: 'sub-a',
            name: '鏈哄満A',
            url: 'https://airport.example/sub',
            enabled: true,
            enableNodeCache: true
        }];
        const adapter = createStorageAdapter({
            settings: { mytoken: 'stable-token', enableFlagEmoji: false, enableTrafficNode: false },
            subscriptions
        });
        createAdapter.mockReturnValue(adapter);
        vi.stubGlobal('fetch', vi.fn(async () => new Response('trojan://pass@example.com:443#HK', { status: 200 })));

        const logSpy = silenceExpectedRequestLogs();
        try {
            const { handleMisubRequest } = await import('../../functions/modules/subscription/main-handler.js');
            const response = await handleMisubRequest({
                request: new Request('https://misub.example/stable-token?target=nodes&refresh=1', {
                    headers: { 'User-Agent': 'ClashMeta' }
                }),
                env: {},
                waitUntil: vi.fn()
            });
            const text = await response.text();

            expect(response.status).toBe(200);
            expect(text).toContain('trojan://pass@example.com:443#');
            expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('[MiSub Request]'));
            expect(logSpy).toHaveBeenCalledWith('[MiSub UA] ClashMeta');
            expect(logSpy).toHaveBeenCalledWith('[MiSub Nodes] Count/Length: 68');
            expect(adapter.put).toHaveBeenCalledWith(
                'node_cache_subscription_sub-a',
                expect.objectContaining({
                    nodes: ['trojan://pass@example.com:443#HK'],
                    nodeCount: 1
                })
            );
        } finally {
            logSpy.mockRestore();
        }
    });

    it.each(['', '&refresh=1'])('serves current subscription filters through aggregate cache (%s)', async (refresh) => {
        const nodes = Array.from({ length: 20 }, (_, index) =>
            `trojan://pass${index}@proxy${index}.example.com:443#${index === 0 ? 'Keep' : `Drop${index}`}`
        );
        const subscriptions = [{ id: 'airport', name: 'Airport', enabled: true, enableNodeCache: true, url: 'https://airport.example/sub' }];
        const adapter = createStorageAdapter({
            settings: {
                mytoken: 'stable-token', enableFlagEmoji: false, enableTrafficNode: false,
                defaultPrefixSettings: { enableSubscriptions: false, enableManualNodes: false }
            },
            subscriptions
        });
        createAdapter.mockReturnValue(adapter);
        vi.stubGlobal('fetch', vi.fn(async () => new Response(nodes.join('\n'), { status: 200 })));
        silenceExpectedRequestLogs();
        const { handleMisubRequest } = await import('../../functions/modules/subscription/main-handler.js');
        const readOutput = async () => {
            const response = await handleMisubRequest({
                request: new Request(`https://misub.example/stable-token?target=nodes${refresh}`, { headers: { 'User-Agent': 'ClashMeta' } }),
                env: {}, waitUntil: vi.fn()
            });
            expect(response.status).toBe(200);
            const text = (await response.text()).trim();
            return text ? text.split('\n') : [];
        };

        expect(await readOutput()).toEqual(nodes);
        subscriptions[0] = { ...subscriptions[0], exclude: 'keep:Keep' };
        expect(await readOutput()).toEqual([nodes[0]]);
        expect(await readOutput()).toEqual([nodes[0]]);
        subscriptions[0] = { ...subscriptions[0], exclude: 'keep:Missing' };
        expect(await readOutput()).toEqual([]);
        expect(await readOutput()).toEqual([]);
    });

    it('normalizes external converter hosts and uses the current base64 subscription as its data source', async () => {
        const subscriptions = [{
            id: 'sub-a',
            name: '鏈哄満A',
            url: 'https://airport.example/sub',
            enabled: true
        }];
        const adapter = createStorageAdapter({
            settings: {
                mytoken: 'stable-token',
                enableFlagEmoji: false,
                enableTrafficNode: false,
                subconverter: { engineMode: 'external', defaultBackend: 'sub.example' }
            },
            subscriptions
        });
        createAdapter.mockReturnValue(adapter);
        vi.stubGlobal('fetch', vi.fn(async () => new Response('trojan://pass@example.com:443#HK', { status: 200 })));

        const logSpy = silenceExpectedRequestLogs();
        try {
            const { handleMisubRequest } = await import('../../functions/modules/subscription/main-handler.js');
            const initialResponse = await handleMisubRequest({
                request: new Request('https://misub.example/stable-token?target=clash&refresh=1', {
                    headers: { 'User-Agent': 'ClashMeta' }
                }),
                env: {},
                waitUntil: vi.fn()
            });
            const redirectUrl = new URL(initialResponse.headers.get('Location'));
            const dataSourceUrl = new URL(redirectUrl.searchParams.get('url'));

            expect(initialResponse.status).toBe(302);
            expect(redirectUrl.origin + redirectUrl.pathname).toBe('https://sub.example/sub');
            expect(redirectUrl.searchParams.get('target')).toBe('clash');
            expect(dataSourceUrl.origin + dataSourceUrl.pathname).toBe('https://misub.example/stable-token');
            expect(dataSourceUrl.searchParams.has('base64')).toBe(true);
            expect(dataSourceUrl.searchParams.get('callback_token')).toBe('external');
            expect(dataSourceUrl.searchParams.has('target')).toBe(false);
            expect(dataSourceUrl.searchParams.has('refresh')).toBe(false);
            expect(redirectUrl.searchParams.get('url')).not.toContain('trojan://pass@example.com');
            expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('[MiSub Request]'));
            expect(logSpy).toHaveBeenCalledWith('[MiSub Nodes] Count/Length: 68');
        } finally {
            logSpy.mockRestore();
        }
    });

    it('uses the current base64 subscription for large external redirects without callback secrets or temporary writes', async () => {
        const subscriptions = [{
            id: 'sub-a',
            name: 'Airport A',
            url: 'https://airport.example/sub',
            enabled: true
        }];
        const adapter = createStorageAdapter({
            settings: {
                mytoken: 'stable-token',
                enableFlagEmoji: false,
                enableTrafficNode: false,
                subconverter: { engineMode: 'external', defaultBackend: 'sub.example' }
            },
            subscriptions
        });
        const kvWrites = new Map();
        const env = {
            MISUB_KV: {
                get: vi.fn(async (key) => kvWrites.get(key) || null),
                put: vi.fn(async (key, value) => {
                    kvWrites.set(key, value);
                }),
                delete: vi.fn(async (key) => {
                    kvWrites.delete(key);
                })
            }
        };
        createAdapter.mockReturnValue(adapter);
        const bigNodeList = Array.from({ length: 90 }, (_, index) => `trojan://pass${index}@example.com:443#HK-${index}`).join('\n');
        vi.stubGlobal('fetch', vi.fn(async () => new Response(bigNodeList, { status: 200 })));

        const logSpy = silenceExpectedRequestLogs();
        try {
            const { handleMisubRequest } = await import('../../functions/modules/subscription/main-handler.js');
            const response = await handleMisubRequest({
                request: new Request('https://misub.example/stable-token?target=clash&refresh=1', {
                    headers: { 'User-Agent': 'ClashMeta' }
                }),
                env,
                waitUntil: vi.fn()
            });
            const redirectUrl = new URL(response.headers.get('Location'));
            const dataSourceUrl = new URL(redirectUrl.searchParams.get('url'));

            expect(response.status).toBe(302);
            expect(redirectUrl.origin + redirectUrl.pathname).toBe('https://sub.example/sub');
            expect(redirectUrl.searchParams.get('target')).toBe('clash');
            expect(dataSourceUrl.origin + dataSourceUrl.pathname).toBe('https://misub.example/stable-token');
            expect(dataSourceUrl.searchParams.has('base64')).toBe(true);
            expect(dataSourceUrl.searchParams.get('callback_token')).toBe('external');
            expect(dataSourceUrl.searchParams.has('target')).toBe(false);
            expect(dataSourceUrl.searchParams.has('refresh')).toBe(false);
            expect(redirectUrl.searchParams.get('url')).not.toContain('trojan://pass0@example.com');
            const externalNodeCacheWrites = [...kvWrites.entries()].filter(([key]) => key.startsWith('tmp_external_nodes:'));
            expect(externalNodeCacheWrites).toHaveLength(0);
            expect(response.headers.get('X-MiSub-Mode')).toBe('external-redirect-v2');
        } finally {
            logSpy.mockRestore();
        }
    });

    it.each([
        ['bare default backend', 'subapi.cmliussss.net', 'https://subapi.cmliussss.net/sub'],
        ['legacy default backend URL', 'https://subapi.cmliussss.net/sub?', 'https://subapi.cmliussss.net/sub'],
        ['FatSheep backend host', 'api.v1.mk', 'https://api.v1.mk/sub'],
        ['FatSheep legacy URL', 'https://api.v1.mk/sub?', 'https://api.v1.mk/sub']
    ])('normalizes %s for external converter redirects', async (_label, backend, expectedEndpoint) => {
        const subscriptions = [{
            id: 'sub-a',
            name: 'Airport A',
            url: 'https://airport.example/sub',
            enabled: true
        }];
        const adapter = createStorageAdapter({
            settings: {
                mytoken: 'stable-token',
                enableFlagEmoji: false,
                enableTrafficNode: false,
                subconverter: { engineMode: 'external', defaultBackend: backend }
            },
            subscriptions
        });
        createAdapter.mockReturnValue(adapter);
        vi.stubGlobal('fetch', vi.fn(async () => new Response('trojan://pass@example.com:443#HK', { status: 200 })));

        const logSpy = silenceExpectedRequestLogs();
        try {
            const { handleMisubRequest } = await import('../../functions/modules/subscription/main-handler.js');
            const response = await handleMisubRequest({
                request: new Request('https://misub.example/stable-token?target=clash&refresh=1', {
                    headers: { 'User-Agent': 'ClashMeta' }
                }),
                env: {},
                waitUntil: vi.fn()
            });
            const redirectUrl = new URL(response.headers.get('Location'));
            const dataSourceUrl = new URL(redirectUrl.searchParams.get('url'));

            expect(response.status).toBe(302);
            expect(redirectUrl.origin + redirectUrl.pathname).toBe(expectedEndpoint);
            expect(redirectUrl.searchParams.get('target')).toBe('clash');
            expect(dataSourceUrl.origin + dataSourceUrl.pathname).toBe('https://misub.example/stable-token');
            expect(dataSourceUrl.searchParams.has('base64')).toBe(true);
            expect(dataSourceUrl.searchParams.get('callback_token')).toBe('external');
            expect(dataSourceUrl.searchParams.has('target')).toBe(false);
            expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('[MiSub Request]'));
            expect(logSpy).toHaveBeenCalledWith('[MiSub Nodes] Count/Length: 51');
        } finally {
            logSpy.mockRestore();
        }
    });

    it('returns current fetch traffic header on the first builtin response', async () => {
        const subscriptions = [{
            id: 'sub-a',
            name: 'Airport A',
            url: 'https://airport.example/sub',
            enabled: true,
            userInfo: null
        }];
        const adapter = createStorageAdapter({
            settings: { mytoken: 'stable-token', enableFlagEmoji: false, enableTrafficNode: false },
            subscriptions
        });
        createAdapter.mockReturnValue(adapter);
        vi.stubGlobal('fetch', vi.fn(async () => new Response('trojan://pass@example.com:443#HK', {
            status: 200,
            headers: {
                'subscription-userinfo': 'upload=10; download=20; total=1000; expire=2000'
            }
        })));

        const waitUntilPromises = [];
        const logSpy = silenceExpectedRequestLogs();
        try {
            const { handleMisubRequest } = await import('../../functions/modules/subscription/main-handler.js');
            const response = await handleMisubRequest({
                request: new Request('https://misub.example/stable-token?target=clash&refresh=1&builtin=true', {
                    headers: { 'User-Agent': 'ClashMeta' }
                }),
                env: {},
                waitUntil: promise => waitUntilPromises.push(promise)
            });
            const text = await response.text();

            expect(response.status).toBe(200);
            expect(text).toContain('proxies:');
            expect(response.headers.get('Subscription-Userinfo')).toBe('upload=10; download=20; total=1000; expire=2000');
            expect(waitUntilPromises.length).toBeGreaterThan(0);
            expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('[MiSub Request]'));
            expect(logSpy).toHaveBeenCalledWith('[MiSub Nodes] Count/Length: 51');
        } finally {
            logSpy.mockRestore();
        }
    });

    it.each([
        ['Shadowrocket', '', 'Shadowrocket/2000', true, 12, '12'],
        ['fallback format', '&target=unknown', 'ClashMeta', true, '12', '12'],
        ['explicit Base64 without traffic data', '&target=base64', 'ClashMeta', false, 12, null],
        ['an invalid stored update interval', '&target=base64', 'ClashMeta', true, '每天', '24']
    ])('returns Base64 download headers for %s', async (_, query, userAgent, hasTraffic, updateInterval, expectedInterval) => {
        const node = 'trojan://pass@example.com:443#HK';
        const traffic = 'upload=10; download=20; total=1000; expire=2000000000';
        createAdapter.mockReturnValue(createStorageAdapter({
            settings: {
                profileToken: 'profiles', UpdateInterval: updateInterval,
                enableFlagEmoji: false, enableTrafficNode: false, enableAccessLog: false,
                defaultPrefixSettings: { enableSubscriptions: false, enableManualNodes: false }
            },
            subscriptions: [{
                id: 'source', enabled: true, url: 'https://airport.example/sub', userInfo: null
            }],
            profiles: [{
                id: 'demo', name: '亲友节点', enabled: true, subscriptions: ['source']
            }]
        }));
        vi.stubGlobal('fetch', vi.fn(async () => new Response(node, {
            headers: hasTraffic ? { 'Subscription-Userinfo': traffic } : {}
        })));
        silenceExpectedRequestLogs();

        const { handleMisubRequest } = await import('../../functions/modules/subscription/main-handler.js');
        const response = await handleMisubRequest({
            request: new Request(`https://misub.example/profiles/demo?refresh=1${query}`, {
                headers: { 'User-Agent': userAgent }
            }),
            env: {},
            waitUntil: vi.fn()
        });

        expect(response.status).toBe(200);
        expect(Buffer.from(await response.text(), 'base64').toString('utf8').trim()).toBe(node);
        expect(response.headers.get('Content-Disposition')).toBe(
            "attachment; filename=\"____\"; filename*=utf-8''%E4%BA%B2%E5%8F%8B%E8%8A%82%E7%82%B9"
        );
        expect(response.headers.get('Subscription-Userinfo')).toBe(hasTraffic ? traffic : null);
        expect(response.headers.get('Profile-Update-Interval')).toBe(expectedInterval);
    });

    it.each([
        ['a missing mode and template', {}, 'GlobalPolicy'],
        ['a legacy template without a mode', { transformConfig: 'custom:local' }, 'LocalPolicy'],
        ['explicit builtin mode', { transformConfigMode: 'builtin' }, null]
    ])('renders the expected Profile template with %s', async (_, templateSettings, expectedPolicy) => {
        const adapter = createStorageAdapter({
            settings: {
                profileToken: 'profiles', transformConfigMode: 'custom_template', transformConfig: 'custom:global',
                enableFlagEmoji: false, enableTrafficNode: false, enableAccessLog: false
            },
            subscriptions: [{ id: 'node', enabled: true, url: 'trojan://pass@example.com:443#HK' }],
            profiles: [{ id: 'demo', name: 'Demo', enabled: true, manualNodes: ['node'], ...templateSettings }]
        });
        adapter.store.set('misub_rule_templates_v1', [
            { id: 'global', content: '[custom]\ncustom_proxy_group=GlobalPolicy`select`.*\nruleset=GlobalPolicy,[]FINAL' },
            { id: 'local', content: '[custom]\ncustom_proxy_group=LocalPolicy`select`.*\nruleset=LocalPolicy,[]FINAL' }
        ]);
        createAdapter.mockReturnValue(adapter);
        silenceExpectedRequestLogs();

        const { handleMisubRequest } = await import('../../functions/modules/subscription/main-handler.js');
        const response = await handleMisubRequest({
            request: new Request('https://misub.example/profiles/demo?target=clash&refresh=1&builtin=true', {
                headers: { 'User-Agent': 'ClashMeta' }
            }),
            env: {},
            waitUntil: vi.fn()
        });
        const body = await response.text();

        expect(response.status).toBe(200);
        for (const policy of ['GlobalPolicy', 'LocalPolicy']) {
            if (policy === expectedPolicy) expect(body).toContain(`MATCH,${policy}`);
            else expect(body).not.toContain(policy);
        }
    });

    it('selects the YAML variant for Mihomo while preserving INI, fallback levels and node-only responses', async () => {
        const ini = '[custom]\ncustom_proxy_group=IniPolicy`select`.*\nruleset=IniPolicy,[]FINAL';
        const mihomoYaml = 'mixed-port: 7799\nproxies: [{ name: dns-out, type: dns }]\nproxy-groups: [{ name: YamlPolicy, type: select, include-all-proxies: true }]\nrules: ["DST-PORT,53,dns-out", "MATCH,YamlPolicy"]';
        const profiles = [
            { id: 'dual', transformConfigMode: 'global' },
            { id: 'ini', transformConfigMode: 'custom_template', transformConfig: 'custom:ini' },
            { id: 'yaml', transformConfigMode: 'custom_template', transformConfig: 'custom:yaml' },
            { id: 'bad', transformConfigMode: 'custom_template', transformConfig: 'custom:bad' },
            { id: 'reference', transformConfigMode: 'builtin' }
        ].map(profile => ({ ...profile, name: 'Demo', enabled: true, manualNodes: ['node'] }));
        const adapter = createStorageAdapter({
            settings: {
                profileToken: 'profiles', transformConfigMode: 'custom_template', transformConfig: 'custom:dual',
                enableFlagEmoji: false, enableTrafficNode: false, enableAccessLog: false
            },
            subscriptions: [{ id: 'node', enabled: true, url: 'trojan://pass@example.com:443#HK' }],
            profiles
        });
        adapter.store.set('misub_rule_templates_v1', [
            { id: 'dual', content: ini, clashYamlContent: mihomoYaml },
            { id: 'ini', content: ini },
            { id: 'yaml', clashYamlContent: mihomoYaml },
            { id: 'bad', content: ini, clashYamlContent: 'proxy-providers: { test: {} }' }
        ]);
        createAdapter.mockReturnValue(adapter);
        silenceExpectedRequestLogs();
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const { handleMisubRequest } = await import('../../functions/modules/subscription/main-handler.js');
        const request = async (profile, target, ua) => {
            const response = await handleMisubRequest({
                request: new Request(`https://misub.example/profiles/${profile}?builtin=1${target}`, {
                    headers: { 'User-Agent': ua }
                }),
                env: {},
                waitUntil: vi.fn()
            });
            expect(response.status).toBe(200);
            return [await response.text(), response.headers];
        };

        const [mihomo, yamlHeaders] = await request('dual', '&target=clash', 'ClashMeta');
        expect(mihomo).toContain('MATCH,YamlPolicy');
        expect(mihomo).toContain('mixed-port: 7799');
        const mihomoProxies = parseYaml(mihomo).proxies;
        expect(mihomoProxies[0]).toMatchObject({ type: 'trojan', server: 'example.com' });
        expect(mihomoProxies.at(-1)).toEqual({ name: 'dns-out', type: 'dns' });
        expect(mihomo).not.toContain('IniPolicy');
        expect(yamlHeaders.get('X-MiSub-Template-Mode')).toBe('local-mihomo-yaml');
        const [stash, iniHeaders] = await request('dual', '&target=clash', 'Stash');
        expect(stash).toContain('MATCH,IniPolicy');
        expect(stash).not.toMatch(/YamlPolicy|dns-out/);
        expect(iniHeaders.get('X-MiSub-Template-Mode')).toBe('local-ini');
        expect((await request('dual', '', 'mihomo/1.19'))[0]).toBe(mihomo);
        expect((await request('dual', '&target=mihomo', 'curl/8.0'))[0]).toBe(mihomo);
        expect((await request('dual', '&target=mihomo', 'Hiddify'))[0]).toBe(mihomo);
        expect((await request('dual', '&target=singbox', 'ClashMeta'))[0]).toContain('IniPolicy');
        expect((await request('ini', '&target=mihomo', 'curl/8.0'))[0]).toContain('MATCH,IniPolicy');
        expect((await request('yaml', '&target=mihomo', 'curl/8.0'))[0]).toBe(mihomo);

        const [fallback, fallbackHeaders] = await request('yaml', '&target=clash&level=std', 'Stash');
        const reference = parseYaml((await request('reference', '&target=clash&level=std', 'Stash'))[0]);
        const fallbackConfig = parseYaml(fallback);
        expect(fallbackConfig.rules).toEqual(reference.rules);
        expect(fallbackConfig['proxy-groups']).toEqual(reference['proxy-groups']);
        expect(fallbackHeaders.get('X-MiSub-Template-Fallback')).toBe('incompatible-target');
        const [invalid, invalidHeaders] = await request('bad', '&target=mihomo', 'curl/8.0');
        expect(invalid).toContain('MATCH,IniPolicy');
        expect(invalidHeaders.get('X-MiSub-Template-Fallback')).toBe('node-source');
        expect(warn).toHaveBeenCalledWith('[RuleTemplates] Mihomo YAML rejected:', 'bad', 'node-source');

        const [nodes, nodesHeaders] = await request('dual', '&target=mihomo&list=true', 'curl/8.0');
        expect(nodes).toContain('server: example.com');
        expect(nodes).not.toMatch(/YamlPolicy|IniPolicy|mixed-port|dns-out/);
        expect(nodesHeaders.get('X-MiSub-Template-Mode')).toBeNull();
        expect((await request('dual', '&target=nodes', 'ClashMeta'))[0]).toContain('trojan://');
    });

    it('does not return stale traffic header when current external pull has zero nodes with protective cache disabled', async () => {
        const subscriptions = [{
            id: 'sub-a',
            name: 'Airport A',
            url: 'https://airport.example/sub',
            enabled: true,
            enableNodeCache: false,
            nodeCount: 86,
            userInfo: { upload: 10, download: 20, total: 1000, expire: 2000 }
        }];
        const adapter = createStorageAdapter({
            settings: { mytoken: 'stable-token', enableFlagEmoji: false, enableTrafficNode: false },
            subscriptions
        });
        createAdapter.mockReturnValue(adapter);
        vi.stubGlobal('fetch', vi.fn(async () => new Response('Forbidden', { status: 403 })));

        const waitUntilPromises = [];
        const logSpy = silenceExpectedRequestLogs();
        try {
            const { handleMisubRequest } = await import('../../functions/modules/subscription/main-handler.js');
            const response = await handleMisubRequest({
                request: new Request('https://misub.example/stable-token?target=nodes&refresh=1', {
                    headers: { 'User-Agent': 'ClashMeta' }
                }),
                env: {},
                waitUntil: promise => waitUntilPromises.push(promise)
            });
            const text = await response.text();

            expect(response.status).toBe(200);
            expect(text.trim()).toBe('');
            expect(response.headers.get('Subscription-Userinfo')).toBeNull();
            expect(waitUntilPromises.length).toBeGreaterThan(0);
            expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('[MiSub Request]'));
            expect(logSpy).toHaveBeenCalledWith('[MiSub Nodes] Count/Length: 0');

            await Promise.all(waitUntilPromises);

            const [updatedSub] = adapter.store.get('misub_subscriptions_v1');
            expect(updatedSub.nodeCount).toBe(0);
            expect(updatedSub.userInfo).toBeNull();
        } finally {
            logSpy.mockRestore();
        }
    });


    it('serves disguise content before token validation for unauthenticated browser subscription visits', async () => {
        const adapter = createStorageAdapter({
            settings: {
                mytoken: 'stable-token',
                enableFlagEmoji: false,
                enableTrafficNode: false,
                disguise: { enabled: true, type: 'notfound' }
            },
            subscriptions: [{
                id: 'sub-a',
                name: 'Airport A',
                url: 'https://airport.example/sub',
                enabled: true
            }]
        });
        createAdapter.mockReturnValue(adapter);
        vi.stubGlobal('fetch', vi.fn(async () => new Response('trojan://pass@example.com:443#HK', { status: 200 })));

        const logSpy = silenceExpectedRequestLogs();
        try {
            const { handleMisubRequest } = await import('../../functions/modules/subscription/main-handler.js');
            const response = await handleMisubRequest({
                request: new Request('https://misub.example/wrong-token?target=nodes', {
                    headers: {
                        'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/125.0 Safari/537.36',
                        Accept: 'text/html'
                    }
                }),
                env: {},
                waitUntil: vi.fn()
            });
            const text = await response.text();

            expect(response.status).toBe(404);
            expect(response.headers.get('Content-Type')).toContain('text/html');
            expect(text).not.toContain('Invalid Token');
            expect(text).not.toContain('trojan://pass@example.com');
            expect(globalThis.fetch).not.toHaveBeenCalled();
        } finally {
            logSpy.mockRestore();
        }
    });

    it.each(['refresh', 'nocache', 'debug'])('bypasses fresh aggregate cache when %s is present', async (paramName) => {
        const subscriptions = [{
            id: 'sub-a',
            name: 'Airport A',
            url: 'https://airport.example/sub',
            enabled: true
        }];
        const adapter = createStorageAdapter({
            settings: { mytoken: 'stable-token', enableFlagEmoji: false, enableTrafficNode: false },
            subscriptions
        });
        adapter.store.set('node_cache_token_stable-token', {
            nodes: 'trojan://cached@example.com:443#Cached\n',
            timestamp: Date.now(),
            nodeCount: 1,
            sources: ['Airport A']
        });
        createAdapter.mockReturnValue(adapter);
        vi.stubGlobal('fetch', vi.fn(async () => new Response('trojan://fresh@example.com:443#Fresh', { status: 200 })));

        const logSpy = silenceExpectedRequestLogs();
        try {
            const { handleMisubRequest } = await import('../../functions/modules/subscription/main-handler.js');
            const response = await handleMisubRequest({
                request: new Request(`https://misub.example/stable-token?target=nodes&${paramName}=1`, {
                    headers: { 'User-Agent': 'ClashMeta' }
                }),
                env: {},
                waitUntil: vi.fn()
            });
            const text = await response.text();

            expect(response.status).toBe(200);
            expect(text).toContain('trojan://fresh@example.com:443#');
            expect(text).not.toContain('trojan://cached@example.com:443#');
            expect(globalThis.fetch).toHaveBeenCalledTimes(1);
        } finally {
            logSpy.mockRestore();
        }
    });

    it('serves the preserved aggregate cache when a forced refresh collapses from many nodes to one', async () => {
        const subscriptions = [{
            id: 'sub-a',
            name: 'Airport A',
            url: 'https://airport.example/sub',
            enabled: true,
            enableNodeCache: false,
            userInfo: { upload: 1, download: 2, total: 1000, expire: 2000 }
        }];
        const adapter = createStorageAdapter({
            settings: { mytoken: 'stable-token', enableFlagEmoji: false, enableTrafficNode: true },
            subscriptions
        });
        const healthyNodes = Array.from({ length: 156 }, (_, index) =>
            `trojan://cached${index}@node${index}.example.com:443#Cached-${index}`
        ).join('\n') + '\n';
        // 本 fork 的 generateCacheKey 会按 emoji 决策追加 variant 后缀（上游无此后缀）。
        // enableFlagEmoji:false → 不保留 emoji → variant 为 emoji0。
        const cacheKey = 'node_cache_token_stable-token__emoji0';
        adapter.store.set(cacheKey, {
            nodes: healthyNodes,
            timestamp: Date.now(),
            nodeCount: 156,
            sources: ['Airport A']
        });
        createAdapter.mockReturnValue(adapter);
        vi.stubGlobal('fetch', vi.fn(async () => new Response(
            'vless://11111111-1111-1111-1111-111111111111@example.com:443#11111111-1111-1111-1111-111111111111',
            { status: 200 }
        )));

        const logSpy = silenceExpectedRequestLogs();
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
        try {
            const { handleMisubRequest } = await import('../../functions/modules/subscription/main-handler.js');
            const response = await handleMisubRequest({
                request: new Request('https://misub.example/stable-token?target=nodes&refresh=1', {
                    headers: { 'User-Agent': 'ClashMeta' }
                }),
                env: {},
                waitUntil: vi.fn()
            });
            const text = await response.text();

            expect(response.status).toBe(200);
            expect(text.split('\n').filter(Boolean)).toHaveLength(156);
            expect(text).toContain('trojan://cached0@node0.example.com:443#Cached-0');
            expect(text).not.toContain('11111111-1111-1111-1111-111111111111');
            expect(adapter.store.get(cacheKey).nodeCount).toBe(156);
            expect(warnSpy).toHaveBeenCalledWith(
                `[Cache] Refusing to overwrite cache ${cacheKey} after suspicious node-count drop (156 -> 2)`
            );
        } finally {
            logSpy.mockRestore();
            warnSpy.mockRestore();
        }
    });

    it('overrides manual node credentials per Profile credential slot in subscription output', async () => {
        const subscriptions = [{
            id: 'n1',
            name: 'N1',
            url: 'vless://BASE-UUID@h.example.com:443?type=ws#N1',
            enabled: true,
            credentialSlot: 'vps1'
        }, {
            // 无凭证槽的手动节点：验证"无槽节点行为完全不变"（向后兼容）
            id: 'n2',
            name: 'N2',
            url: 'vless://PLAIN-UUID@h2.example.com:443?type=ws#N2',
            enabled: true
        }];
        const profiles = [
            { id: 'pa', name: 'PA', enabled: true, subscriptions: [], manualNodes: ['n1', 'n2'] },
            { id: 'pb', name: 'PB', enabled: true, subscriptions: [], manualNodes: ['n1', 'n2'], credentials: { vps1: 'UUID-B' } }
        ];
        const adapter = createStorageAdapter({
            settings: { mytoken: 'stable-token', profileToken: 'profiles', enableFlagEmoji: false, enableTrafficNode: false, enableAccessLog: false },
            subscriptions,
            profiles
        });
        createAdapter.mockReturnValue(adapter);

        const logSpy = silenceExpectedRequestLogs();
        try {
            const { handleMisubRequest } = await import('../../functions/modules/subscription/main-handler.js');

            const responseA = await handleMisubRequest({
                request: new Request('https://misub.example/profiles/pa?target=nodes&refresh=1', {
                    headers: { 'User-Agent': 'ClashMeta' }
                }),
                env: {},
                waitUntil: vi.fn()
            });
            const outputA = await responseA.text();

            const responseB = await handleMisubRequest({
                request: new Request('https://misub.example/profiles/pb?target=nodes&refresh=1', {
                    headers: { 'User-Agent': 'ClashMeta' }
                }),
                env: {},
                waitUntil: vi.fn()
            });
            const outputB = await responseB.text();

            expect(responseA.status).toBe(200);
            expect(responseB.status).toBe(200);
            // profileB 输出里该节点 uuid 被覆盖为 UUID-B
            expect(outputB).toContain('vless://UUID-B@h.example.com:443');
            expect(outputB).not.toContain('BASE-UUID');
            // profileA 未覆盖 → 回落基准
            expect(outputA).toContain('vless://BASE-UUID@h.example.com:443');
            // 无凭证槽的节点在两个 Profile 下都原样不变（向后兼容）
            expect(outputA).toContain('vless://PLAIN-UUID@h2.example.com:443');
            expect(outputB).toContain('vless://PLAIN-UUID@h2.example.com:443');
        } finally {
            logSpy.mockRestore();
        }
    });
});
