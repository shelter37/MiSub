import { isMap, LineCounter, parseDocument, visit } from 'yaml';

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

    const nodeSources = [
        ['proxies', value => Array.isArray(value) && value.length === 0],
        ['proxy-providers', value => value instanceof Map && value.size === 0]
    ];
    for (const [field, isEmptyPlaceholder] of nodeSources) {
        if (config.has(field) && !isEmptyPlaceholder(config.get(field))) {
            throw invalidField('node-source', `模板不能定义节点来源：${field}`, field);
        }
    }

    const placeholders = new Set(nodeSources.map(([field]) => document.get(field, true)).filter(Boolean));
    if (placeholders.size > 0) {
        visit(document, {
            Alias(_key, alias) {
                if (placeholders.has(alias.resolve(document))) {
                    throw invalidField('node-source', '其他字段不能引用节点来源的占位值', 'clashYamlContent', alias);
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
    return document;
}

export function renderLocalMihomoTemplate(document, proxies) {
    if (document.delete('proxy-providers') && document.toJS({ mapAsMap: true, maxAliasCount: 100 }).has('proxy-providers')) {
        // 移除空占位不能让被它覆盖的合并键重新定义节点来源。
        document.set('proxy-providers', document.createNode({}));
    }
    document.set('proxies', document.createNode(proxies));
    return document.toString({ lineWidth: 0 });
}
