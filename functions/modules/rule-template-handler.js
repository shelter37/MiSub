import { StorageFactory } from '../storage-adapter.js';
import { createJsonResponse, createErrorResponse, JSON_BODY_LIMITS, readJsonWithLimit } from './utils.js';
import { MihomoTemplateError, parseLocalMihomoTemplate } from './subscription/local-mihomo-template.js';

export const KV_KEY_RULE_TEMPLATES = 'misub_rule_templates_v1';
const MAX_TEMPLATE_COUNT = 50;
const MAX_TEMPLATE_CONTENT_LENGTH = 128 * 1024;

function nowIso() {
    return new Date().toISOString();
}

function sanitizeId(value = '') {
    return String(value || '')
        .trim()
        .replace(/\s+/g, '-')
        .replace(/[^a-zA-Z0-9_-]/g, '-')
        .replace(/-+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 80);
}

function createId() {
    const random = Math.random().toString(36).slice(2, 10);
    return `rule-template-${Date.now().toString(36)}-${random}`;
}

function hasIniShape(content) {
    return /\[(custom|proxy\s*group|rule|ruleset|proxy)\]/i.test(content);
}

function getTemplateContents(item) {
    return {
        content: typeof item.content === 'string' ? item.content.trim() : '',
        // 保留 YAML 原文，尤其是末尾块标量的换行。
        clashYamlContent: typeof item.clashYamlContent === 'string' && item.clashYamlContent.trim()
            ? item.clashYamlContent
            : ''
    };
}

export class RuleTemplateValidationError extends Error {
    constructor(item, index, error) {
        const templateId = sanitizeId(item.id);
        super(`模板 ${templateId || index + 1}：${error.message}${error.line ? `（第 ${error.line} 行，第 ${error.column} 列）` : ''}`);
        this.details = {
            templateId,
            index,
            field: error.field,
            reason: error.code,
            line: error.line,
            column: error.column
        };
    }
}

export function validateCustomRuleTemplates(input) {
    if (!Array.isArray(input)) return;
    for (const [index, item] of input.entries()) {
        if (!item || typeof item !== 'object' || !Object.hasOwn(item, 'clashYamlContent')) continue;
        try {
            if (typeof item.clashYamlContent !== 'string') {
                throw new MihomoTemplateError('invalid-shape', 'clashYamlContent 必须是字符串');
            }
            const { content, clashYamlContent } = getTemplateContents(item);
            if (!clashYamlContent) continue;
            if (index >= MAX_TEMPLATE_COUNT || content.length + clashYamlContent.length > MAX_TEMPLATE_CONTENT_LENGTH) {
                throw new MihomoTemplateError('template-limit', '模板最多 50 条，单条 YAML 与 INI 内容合计最多 128 × 1024 字符');
            }
            if (content && !hasIniShape(content)) {
                throw new MihomoTemplateError('invalid-ini', 'INI 内容缺少有效的段头', 'content');
            }
            parseLocalMihomoTemplate(clashYamlContent);
        } catch (error) {
            if (!(error instanceof MihomoTemplateError)) throw error;
            throw new RuleTemplateValidationError(item, index, error);
        }
    }
}

export function normalizeCustomRuleTemplates(input = []) {
    if (!Array.isArray(input)) return [];
    const seen = new Set();
    const normalized = [];

    for (const item of input.slice(0, MAX_TEMPLATE_COUNT)) {
        if (!item || typeof item !== 'object') continue;

        const { content, clashYamlContent } = getTemplateContents(item);
        const iniContent = hasIniShape(content) ? content : '';
        if ((!iniContent && !clashYamlContent) || content.length + clashYamlContent.length > MAX_TEMPLATE_CONTENT_LENGTH) continue;

        let id = sanitizeId(item.id) || createId();
        while (seen.has(id)) {
            id = `${id.slice(0, 75)}-${Math.random().toString(36).slice(2, 6)}`;
        }
        seen.add(id);

        const name = String(item.name || '').trim().slice(0, 80) || '未命名规则模板';
        const createdAt = item.createdAt && !Number.isNaN(Date.parse(item.createdAt)) ? item.createdAt : nowIso();

        normalized.push({
            id,
            name,
            description: String(item.description || '').trim().slice(0, 300),
            type: 'ini',
            content: iniContent,
            ...(clashYamlContent ? { clashYamlContent } : {}),
            enabled: item.enabled !== false,
            createdAt,
            updatedAt: nowIso()
        });
    }

    return normalized;
}

async function getStorageAdapter(env) {
    const storageType = await StorageFactory.getStorageType(env);
    return StorageFactory.createAdapter(env, storageType);
}

export async function listRuleTemplates(storageAdapter) {
    const raw = await storageAdapter.get(KV_KEY_RULE_TEMPLATES);
    return normalizeCustomRuleTemplates(Array.isArray(raw) ? raw : []);
}

export async function resolveRuleTemplateSource(storageAdapter, templateSource) {
    if (!templateSource || templateSource.kind !== 'custom') return null;
    const templateId = sanitizeId(templateSource.value);
    if (!templateId) return null;

    const templates = await listRuleTemplates(storageAdapter);
    const template = templates.find(item => item.enabled !== false && item.id === templateId);
    return template || null;
}

export async function handleRuleTemplatesRequest(request, env) {
    try {
        const storageAdapter = await getStorageAdapter(env);

        if (request.method === 'GET') {
            const templates = await listRuleTemplates(storageAdapter);
            return createJsonResponse({ success: true, data: templates });
        }

        if (request.method === 'POST') {
            let body;
            try {
                body = await readJsonWithLimit(request, JSON_BODY_LIMITS.normal);
            } catch (e) {
                if (e?.status === 413) {
                    return createJsonResponse({ success: false, message: e.message, error: e.message }, 413);
                }
                return createJsonResponse({ success: false, message: '请求数据格式错误' }, 400);
            }

            const input = body?.templates || body?.data || [];
            validateCustomRuleTemplates(input);
            const templates = normalizeCustomRuleTemplates(input);
            await storageAdapter.put(KV_KEY_RULE_TEMPLATES, templates);
            return createJsonResponse({ success: true, message: '自定义规则模板已保存', data: templates });
        }

        return createErrorResponse('Method Not Allowed', 405);
    } catch (error) {
        if (error instanceof RuleTemplateValidationError) {
            return createJsonResponse({ success: false, message: error.message, details: error.details }, 400);
        }
        console.error('[RuleTemplates] request failed:', error);
        return createJsonResponse({
            success: false,
            message: `自定义规则模板操作失败: ${error.message || '服务器内部错误'}`
        }, 500);
    }
}
