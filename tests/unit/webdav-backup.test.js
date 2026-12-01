import { afterEach, describe, expect, it, vi } from 'vitest';
import { KV_KEY_SETTINGS, KV_KEY_SUBS } from '../../functions/modules/config.js';
import { handleWebdavBackupList, handleWebdavRestore } from '../../functions/modules/webdav-backup-handler.js';

afterEach(() => vi.unstubAllGlobals());

describe('WebDAV remote backup restore', () => {
    it.each([
        ['absolute URL', '/dav/users/demo/', 'https://dav.example'],
        ['absolute path', '/dav/users/demo', ''],
        ['root endpoint', '/', '']
    ])('restores a listed backup without duplicating the endpoint path (%s)', async (_, endpointPath, hrefOrigin) => {
        const base = `https://dav.example${endpointPath}`;
        const folder = `${endpointPath.replace(/\/$/, '')}/MiSub`;
        const diskName = 'misub-backup-2026-08-09%2012-00-00.json';
        const filePath = `${folder}/${diskName}`;
        const subscription = { id: 'restored', name: 'Restored', url: 'https://airport.example/sub', enabled: true };
        const values = new Map([[KV_KEY_SETTINGS, JSON.stringify({
            webdavBackup: { endpoint: base, remotePath: '/MiSub', username: 'demo', password: 'test' }
        })]]);
        const env = {
            MISUB_KV: {
                async get(key) { return values.get(key) ?? null; },
                async put(key, value) { values.set(key, value); },
                async delete(key) { values.delete(key); }
            }
        };
        const fetchMock = vi.fn(async (url, { method }) => {
            if (method === 'PROPFIND' && url === `https://dav.example${folder}`) {
                return new Response(`<d:multistatus xmlns:d="DAV:">
                    <d:response><d:href>${folder}/</d:href></d:response>
                    <d:response><d:href>${hrefOrigin}${filePath}</d:href></d:response>
                    ${endpointPath === '/' ? `<d:response><d:href>https://other.example${filePath}</d:href></d:response>
                    <d:response><d:href>${folder}/misub-backup-%ZZ.json</d:href></d:response>` : ''}
                    ${endpointPath === '/' ? '' : '<d:response><d:href>/dav/users/demother/MiSub/misub-backup-other.json</d:href></d:response>'}
                </d:multistatus>`, { status: 207 });
            }
            if (method === 'GET' && url === `https://dav.example${filePath}`) {
                return Response.json({
                    type: 'misub-backup',
                    version: 1,
                    scope: 'dataOnly',
                    data: { subscriptions: [subscription], profiles: [], ruleTemplates: [] }
                });
            }
            return new Response(null, { status: 404 });
        });
        vi.stubGlobal('fetch', fetchMock);

        const listing = await handleWebdavBackupList(new Request('https://misub.example/api/backup/webdav/list'), env);
        expect(listing.status).toBe(200);
        const { data: files } = await listing.json();
        const filename = 'misub-backup-2026-08-09 12-00-00.json';
        expect(files).toEqual([{ path: `/MiSub/${filename}`, name: filename }]);

        const restore = await handleWebdavRestore(new Request('https://misub.example/api/backup/webdav/restore', {
            method: 'POST',
            body: JSON.stringify({ file: files[0].path })
        }), env);
        expect(restore.status).toBe(200);
        expect(await restore.json()).toMatchObject({ success: true, restored: { subscriptions: 1 } });
        expect(fetchMock).toHaveBeenCalledWith(`https://dav.example${filePath}`, expect.objectContaining({ method: 'GET' }));
        expect(JSON.parse(values.get(KV_KEY_SUBS))).toEqual([subscription]);
    });
});
