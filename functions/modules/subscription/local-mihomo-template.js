import { isAlias, isMap, isScalar, isSeq, LineCounter, parseDocument, stringify, visit } from 'yaml';

const MIHOMO_RESERVED_PROXY_NAMES = ['DIRECT', 'REJECT', 'REJECT-DROP', 'COMPATIBLE', 'PASS', 'PASS-RULE', 'GLOBAL'];

export class MihomoTemplateError extends Error {
    constructor(code, message, field = 'clashYamlContent', position = {}) {
        super(message);
        this.code = code;
        this.field = field;
        this.line = position.line;
        this.column = position.col;
    }
}

function isAcyclic(value, visiting = new Set(), visited = new Set()) {
    if (!(value instanceof Map) && !Array.isArray(value)) return true;
    if (visiting.has(value)) return false;
    if (visited.has(value)) return true;
    visiting.add(value);
    const children = value instanceof Map ? [...value.keys(), ...value.values()] : value;
    if (!children.every(child => isAcyclic(child, visiting, visited))) return false;
    visiting.delete(value);
    visited.add(value);
    return true;
}

export function parseLocalMihomoTemplate(content) {
    const lineCounter = new LineCounter();
    const document = parseDocument(content, { intAsBigInt: true, merge: true, lineCounter });
    const parseError = document.errors[0] || document.warnings[0];
    if (parseError) {
        // 解析器原始错误可能包含用户配置中的私钥或请求头。
        throw new MihomoTemplateError(
            'invalid-yaml',
            `无法解析单份 YAML 文档（${parseError.code}）`,
            'clashYamlContent',
            parseError.linePos?.[0]
        );
    }

    const invalidField = (code, message, field, node = document.get(field, true)) =>
        new MihomoTemplateError(code, message, field, lineCounter.linePos(node?.range?.[0] ?? 0));

    if (!isMap(document.contents)) {
        throw invalidField('invalid-shape', 'YAML 顶层必须是映射', 'clashYamlContent');
    }

    let config;
    try {
        // 只用解析后的值校验；保留原始文档用于下发，避免改变规则和映射顺序。
        config = document.toJS({ mapAsMap: true, maxAliasCount: 100 });
    } catch {
        throw invalidField('invalid-yaml', 'YAML 别名或合并键无法解析', 'clashYamlContent');
    }

    if (!isAcyclic(config) || [...config.keys()].some(key => typeof key !== 'string')) {
        throw invalidField('invalid-shape', 'YAML 顶层键必须是字符串，且文档不能包含循环别名', 'clashYamlContent');
    }

    const rootValues = new Map();
    for (const { key, value } of document.contents.items) {
        const resolved = isAlias(key) ? key.resolve(document) : key;
        if (!isScalar(resolved) || typeof resolved.value !== 'string') continue;
        if (rootValues.has(resolved.value)) {
            throw invalidField('invalid-yaml', 'YAML 顶层键不能重复（包括别名解析后）', 'clashYamlContent', key);
        }
        rootValues.set(resolved.value, value);
    }

    const providers = config.get('proxy-providers');
    if (config.has('proxy-providers') && !(providers instanceof Map && providers.size === 0)) {
        throw invalidField('node-source', '模板不能定义节点来源：proxy-providers', 'proxy-providers');
    }

    const proxyList = rootValues.get('proxies');
    const templateProxies = config.has('proxies') ? config.get('proxies') : [];
    if (!Array.isArray(templateProxies)) {
        throw invalidField('invalid-shape', 'proxies 必须是出站对象数组', 'proxies', proxyList);
    }
    const hasTemplateProxies = templateProxies.length > 0;
    if (hasTemplateProxies && !isSeq(proxyList)) {
        throw invalidField('invalid-shape', '非空 proxies 必须直接写在顶层，不能用别名或合并键定义整个列表', 'proxies', proxyList);
    }
    if (proxyList?.anchor) {
        visit(document, {
            Alias(_key, alias) {
                if (alias.resolve(document) === proxyList) {
                    throw invalidField('node-source', '其他字段不能引用整个 proxies 列表', 'clashYamlContent', alias);
                }
            }
        });
    }

    const groups = config.get('proxy-groups');
    if (config.has('proxy-groups') && (!Array.isArray(groups) || groups.some(group => !(group instanceof Map)))) {
        throw invalidField('invalid-shape', 'proxy-groups 必须是策略组对象数组', 'proxy-groups');
    }
    for (const [index, group] of (groups ?? []).entries()) {
        if (group.has('use') && !(Array.isArray(group.get('use')) && group.get('use').length === 0)) {
            throw invalidField('node-source', '策略组不能通过 use 引用节点 provider', `proxy-groups[${index}].use`, document.get('proxy-groups', true));
        }
    }

    const rules = config.get('rules');
    if (config.has('rules') && (!Array.isArray(rules) || rules.some(rule => typeof rule !== 'string'))) {
        throw invalidField('invalid-shape', 'rules 必须是规则字符串数组', 'rules');
    }
    const reservedProxyNames = new Set(MIHOMO_RESERVED_PROXY_NAMES);
    for (const group of groups ?? []) {
        const name = group.get('name');
        if (typeof name === 'string') reservedProxyNames.add(name);
    }
    for (const [index, proxy] of templateProxies.entries()) {
        const field = `proxies[${index}]`;
        const node = proxyList.items[index];
        if (!(proxy instanceof Map)) {
            throw invalidField('invalid-shape', 'proxies 的条目必须是出站对象', field, node);
        }
        for (const key of ['name', 'type']) {
            const value = proxy.get(key);
            if (typeof value !== 'string' || !value.trim()) {
                throw invalidField('invalid-shape', `出站的 ${key} 必须是非空字符串`, `${field}.${key}`, node);
            }
        }
        const name = proxy.get('name');
        if (reservedProxyNames.has(name)) {
            throw invalidField('invalid-shape', '出站名称不能重复，也不能与策略组或 Mihomo 保留名称相同', `${field}.name`, node);
        }
        reservedProxyNames.add(name);
    }
    return { content, document, proxyList, hasTemplateProxies, reservedProxyNames };
}

function insertYamlBlock(content, start, value) {
    const lineStart = content.lastIndexOf('\n', start - 1) + 1;
    const indent = content.slice(lineStart, start).match(/ *$/)[0];
    const newline = content.includes('\r\n') ? '\r\n' : '\n';
    const block = stringify(value, { lineWidth: 0 }).trimEnd().replaceAll('\n', newline + indent);
    return content.slice(0, start) + block + newline + indent + content.slice(start);
}

export function renderLocalMihomoTemplate({ content, document, proxyList, hasTemplateProxies }, proxies) {
    // 只改节点所在的源码范围。Mihomo 对八进制数和字符串保留原始写法有不同的规则。
    if (proxyList) {
        const [start, end] = proxyList.range;
        if (hasTemplateProxies) {
            if (proxies.length === 0) return content;
            if (!proxyList.flow) return insertYamlBlock(content, start, proxies);

            // 显式转义字符串中的换行，避免改变原有行内列表的缩进。
            const entries = stringify(proxies, {
                collectionStyle: 'flow',
                lineWidth: 0,
                defaultStringType: 'QUOTE_DOUBLE',
                defaultKeyType: 'PLAIN',
                doubleQuotedAsJSON: true
            }).trimEnd().slice(1, -1).trim();
            return content.slice(0, start + 1) + ` ${entries},` + content.slice(start + 1);
        }
        const entries = stringify(proxies, { collectionStyle: 'flow', lineWidth: 0 }).trimEnd();
        return content.slice(0, start) + entries + content.slice(end);
    }

    const root = document.contents;
    const [start] = root.range;
    if (root.flow) {
        const entries = stringify(proxies, { collectionStyle: 'flow', lineWidth: 0 }).trimEnd();
        const separator = root.items.length ? ', ' : ' ';
        return content.slice(0, start + 1) + `proxies: ${entries}${separator}` + content.slice(start + 1);
    }

    return insertYamlBlock(content, start, { proxies });
}
