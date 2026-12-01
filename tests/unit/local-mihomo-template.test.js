import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { parseLocalMihomoTemplate, renderLocalMihomoTemplate } from '../../functions/modules/subscription/local-mihomo-template.js';
import { handleRuleTemplatesRequest, KV_KEY_RULE_TEMPLATES } from '../../functions/modules/rule-template-handler.js';
import { buildBackupPayload, restoreBackupPayload } from '../../functions/modules/webdav-backup-handler.js';
import { ProcessorService } from '../../functions/services/processor-service.js';

const legacy = { id: 'legacy', type: 'ini', content: '[rule]\nMATCH,DIRECT' };
const dual = { ...legacy, id: 'dual', clashYamlContent: 'rules: ["MATCH,REJECT"]\n' };
const dnsOutbound = 'proxies:\n  - name: dns-out\n    type: dns\n';
const yamlOnly = { id: 'yaml', content: '', clashYamlContent: `${dnsOutbound}dns: { enable: true }\n` };

function createKvEnv(initial = []) {
    const values = new Map([[KV_KEY_RULE_TEMPLATES, JSON.stringify(initial)]]);
    return {
        values,
        env: {
            MISUB_KV: {
                async get(key) { return values.get(key) ?? null; },
                async put(key, value) { values.set(key, value); },
                async delete(key) { values.delete(key); }
            }
        }
    };
}

function saveTemplates(env, templates) {
    return handleRuleTemplatesRequest(new Request('https://misub.example/api/rule_templates', {
        method: 'POST',
        body: JSON.stringify({ templates })
    }), env);
}

describe('local Mihomo YAML template', () => {
    it('injects nodes while retaining rule order, ordered maps and integer precision', () => {
        const template = `
proxies: []
proxy-providers: {}
mixed-port: 7899
geox-url: { geoip: https://assets.example/geoip.dat }
dns:
  nameserver-policy:
    "+.test": 1.1.1.1
    "+.a.test": [8.8.8.8, 1.0.0.1]
  fake-ip-filter-mode: rule
profile: { store-selected: false }
tun: { enable: false }
sniffer: { enable: true }
proxy-groups:
  - name: Proxy
    type: select
    include-all-proxies: true
    empty-fallback: DIRECT
    proxies: [DIRECT]
    default-selected: DIRECT
rule-providers:
  sample:
    type: http
    behavior: classical
    url: https://assets.example/rules.yaml
    size-limit: 9007199254740993
sub-rules:
  test: ["MATCH,DIRECT"]
rules:
  - IP-CIDR,192.0.2.0/24,DIRECT,no-resolve
  - AND,((NETWORK,UDP),(DST-PORT,443)),REJECT
  - SUB-RULE,(DOMAIN,example.test),test
  - MATCH,Proxy
`;
        const proxies = [{ name: 'Node', type: 'trojan', server: 'node.example', port: 443, password: 'example' }];
        const rendered = renderLocalMihomoTemplate(parseLocalMihomoTemplate(template), proxies);
        const original = parse(template, { intAsBigInt: true });
        const parsed = parse(rendered, { intAsBigInt: true });
        expect(parsed).toEqual({ ...original, proxies: [{ ...proxies[0], port: 443n }] });
        expect(Object.keys(parsed.dns['nameserver-policy'])).toEqual(['+.test', '+.a.test']);
    });

    it.each([
        ['proxy mapping instead of a list', 'proxies: {}', 'proxies', 'invalid-shape'],
        ['non-mapping entry', 'proxies: [dns-out]', 'proxies[0]', 'invalid-shape'],
        ['missing type', 'proxies: [{ name: A }]', 'proxies[0].type', 'invalid-shape'],
        ['blank name', 'proxies: [{ name: " ", type: dns }]', 'proxies[0].name', 'invalid-shape'],
        ['duplicate template proxy name', 'proxies: [{ name: A, type: dns }, { name: A, type: direct }]', 'proxies[1].name', 'invalid-shape'],
        ['template proxy named after a group', 'proxies: [{ name: A, type: dns }]\nproxy-groups: [{ name: A, type: select }]', 'proxies[0].name', 'invalid-shape'],
        ['template proxy with reserved name', 'proxies: [{ name: DIRECT, type: dns }]', 'proxies[0].name', 'invalid-shape'],
        ['proxy list inherited by merge', 'defaults: &d { proxies: [{ name: A, type: dns }] }\n<<: *d', 'proxies', 'invalid-shape'],
        ['proxy list defined by alias', 'x: &p [{ name: A, type: dns }]\nproxies: *p', 'proxies', 'invalid-shape'],
        ['direct provider', 'proxy-providers: { test: { type: inline, payload: [] } }', 'proxy-providers', 'node-source'],
        ['provider injected by merge', 'x: &x { proxy-providers: { test: {} } }\n<<: *x', 'proxy-providers', 'node-source'],
        ['use inherited by a group', 'x: &x { use: [external] }\nproxy-groups: [{ <<: *x }]', 'proxy-groups[0].use', 'node-source'],
        ['node placeholder alias', 'proxies: &p []\nextra: *p', 'clashYamlContent', 'node-source'],
        ['duplicate key', 'rules: []\nrules: []', 'clashYamlContent', 'invalid-yaml'],
        ['duplicate key through alias', 'key: &p "proxies"\n? *p\n: []\nproxies: []', 'clashYamlContent', 'invalid-yaml'],
        ['multiple documents', 'rules: []\n---\nrules: []', 'clashYamlContent', 'invalid-yaml'],
        ['cyclic alias', 'x: &x { that: *x }', 'clashYamlContent', 'invalid-shape'],
        ['bad rules', 'rules: [false]', 'rules', 'invalid-shape']
    ])('rejects %s', (_, input, field, code) => {
        expect(() => parseLocalMihomoTemplate(input)).toThrow(expect.objectContaining({ field, code }));
    });

    it('keeps the effective provider mapping empty when an explicit placeholder shadows a merged value', () => {
        const template = 'x: &x { proxy-providers: { test: {} } }\n<<: *x\nproxy-providers: {}';
        const rendered = renderLocalMihomoTemplate(parseLocalMihomoTemplate(template), []);
        expect(parse(rendered, { merge: true })['proxy-providers']).toEqual({});
    });

    it.each([
        ['indented block root with explicit document markers', '---\r\n  mixed-port: 010\r\n  secret: 0123\r\n...\r\n'],
        ['flow root with trailing comma and comment', '{ mixed-port: 010, secret: 0123, } # retained\n'],
        ['existing placeholder', 'mixed-port: 010\nproxies: [] # kept\nsecret: 0123\n'],
        ['aliased key', 'key: &p "proxies"\n? *p\n: []\nmixed-port: 010\nsecret: 0123\n'],
        ['inherited placeholder', 'defaults: &defaults { proxies: [] }\n<<: *defaults\nmixed-port: 010\nsecret: 0123\n']
    ])('keeps exact Mihomo scalar spelling when editing %s', (_, input) => {
        const proxies = [{ name: 'Test', type: 'direct' }];
        const rendered = renderLocalMihomoTemplate(parseLocalMihomoTemplate(input), proxies);
        expect(rendered).toContain('mixed-port: 010');
        expect(rendered).toContain('secret: 0123');
        expect(parse(rendered, { merge: true }).proxies).toEqual(proxies);
    });

    it.each([
        ['indented CRLF block with comment', '  proxies:\r\n    # kept\r\n    - name: dns-out\r\n      type: dns\r\n      routing-mark: 010\r\n', '- name: dns-out\r\n      type: dns\r\n      routing-mark: 010'],
        ['indentless block with entry alias', 'x: &dns { name: dns-out, type: dns, routing-mark: 010 }\nproxies:\n- *dns\n', '- *dns\n'],
        ['flow root and list with trailing comma', '{ proxies: [ {name: dns-out, type: dns, routing-mark: 010}, ], rules: [] }\n', '{name: dns-out, type: dns, routing-mark: 010}, ]']
    ])('adds subscription proxies before template proxies for %s', (_, input, preserved) => {
        const subscription = { name: 'Node', type: 'direct' };
        const template = parseLocalMihomoTemplate(input);
        const rendered = renderLocalMihomoTemplate(template, [subscription]);
        expect(rendered).toContain(preserved);
        expect(parse(rendered).proxies).toEqual([subscription, { name: 'dns-out', type: 'dns', 'routing-mark': 10 }]);
        expect(renderLocalMihomoTemplate(template, [])).toBe(input);
    });

    it('preserves distinct node names and avoids clashes with template proxies, groups and reserved names', async () => {
        const template = {
            ...dual,
            clashYamlContent: `${dnsOutbound}proxy-groups: [{ name: Proxy, type: select, include-all-proxies: true }]\nrules: ["DST-PORT,53,dns-out", "MATCH,Proxy"]\n`
        };
        const result = await ProcessorService.renderOutput({
            targetFormat: 'clash',
            config: {},
            combinedNodeList: ['Node', 'Node', 'Node 2', 'Proxy', 'DIRECT', 'dns-out', 'dns-out 2'].map((name, index) =>
                `trojan://sample@node-${index}.example:443#${encodeURIComponent(name)}`
            ).join('\n'),
            builtinOptions: {
                addFlagEmoji: false,
                searchParams: new URLSearchParams('target=mihomo')
            },
            templateSource: { kind: 'custom', value: dual.id },
            storageAdapter: { async get() { return [template]; } }
        });
        const parsed = parse(result.content);
        expect(parsed.proxies.map(proxy => proxy.name)).toEqual(['Node', 'Node 3', 'Node 2', 'Proxy 2', 'DIRECT 2', 'dns-out 3', 'dns-out 2', 'dns-out']);
        expect(parsed.proxies.at(-1)).toEqual({ name: 'dns-out', type: 'dns' });
        expect(parsed.rules[0]).toBe('DST-PORT,53,dns-out');
    });

    it('persists both variants and round trips them through backup and restore', async () => {
        const { env } = createKvEnv();
        const post = await saveTemplates(env, [legacy, dual, yamlOnly]);
        expect(post.status).toBe(200);
        expect((await post.json()).data).toMatchObject([legacy, dual, yamlOnly]);
        const payload = await buildBackupPayload(env);
        const restored = createKvEnv();
        await restoreBackupPayload(restored.env, payload, { createSnapshot: false });
        const get = await handleRuleTemplatesRequest(new Request('https://misub.example/api/rule_templates'), restored.env);
        expect((await get.json()).data).toMatchObject([legacy, dual, yamlOnly]);
    });

    it('leaves existing data untouched on an invalid save or restore', async () => {
        const { env, values } = createKvEnv([legacy]);
        const invalid = { ...dual, clashYamlContent: 'rules: []\nproxy-providers: { unexpected: {} }' };
        const save = await saveTemplates(env, [yamlOnly, invalid]);
        expect(save.status).toBe(400);
        expect((await save.json()).details).toMatchObject({
            templateId: dual.id,
            index: 1,
            field: 'proxy-providers',
            line: 2
        });
        const backup = await buildBackupPayload(env);
        backup.data.ruleTemplates = [invalid];
        await expect(restoreBackupPayload(env, backup, { createSnapshot: false })).rejects.toThrow('proxy-providers');
        expect(values).toEqual(new Map([[KV_KEY_RULE_TEMPLATES, JSON.stringify([legacy])]]));
    });
});
