#!/usr/bin/env node
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  auditReadOnlyWriteSurface,
  auditServiceReadOnlySurface,
  auditUiReadOnlySurface,
  isBusinessRecordWritePath,
} from './readonly-write-surface-audit.mjs';

test('isBusinessRecordWritePath distinguishes business record writes from non-record and read-only routes', () => {
  for (const [method, routePath] of [
    ['POST', '/api/make/app/entities/:entityKey/records'],
    ['POST', '/api/make/app/entities/:entityKey/records/bulk'],
    ['POST', '/api/make/app/entities/:entityKey/records/:recordID/files/:fieldKey'],
    ['POST', '/api/make/app/entities/:entityKey/record-write-permission'],
    ['POST', '/api/make/app/files/pre-upload'],
    ['POST', '/api/make/app/bpm/process-submit'],
    ['PATCH', '/api/make/app/entities/:entityKey/records/:recordID'],
    ['PATCH', '/api/make/app/entities/:entityKey/records/:recordID/cells/:fieldKey'],
    ['PATCH', '/api/make/app/entities/:entityKey/records/:recordID/lookup-relations'],
    ['PUT', '/api/make/app/entities/:entityKey/records/:recordID'],
    ['DELETE', '/api/make/app/entities/:entityKey/records/:recordID'],
    ['DELETE', '/api/make/app/entities/:entityKey/records/:recordID/files/:fieldKey'],
  ]) {
    assert.equal(isBusinessRecordWritePath(method, routePath), true, `${method} ${routePath} must be flagged as write`);
  }

  for (const [method, routePath] of [
    ['GET', '/api/make/app/entities/:entityKey/records'],
    ['GET', '/api/make/app/entities/:entityKey/records/:recordID'],
    ['POST', '/api/make/app/entities/:entityKey/records/query'],
    ['POST', '/api/make/app/entities/:entityKey/records/search'],
    ['POST', '/api/make/app/entities/:entityKey/records/aggregate'],
    ['POST', '/api/make/app/entities/:entityKey/records/groups'],
    ['POST', '/api/make/app/principal/permission'],
    ['POST', '/api/make/iam/v1/principal/permission'],
    ['POST', '/api/make/auth/logout'],
    ['POST', '/api/make/oauth/callback'],
    ['POST', '/api/make/app/agent/v1/session'],
    ['POST', '/api/make/app/agent/v1/session/message'],
    ['PATCH', '/api/make/app/entities/:entityKey/preset'],
    ['POST', '/api/make/app/analytics/summary'],
    ['DELETE', 'record-id-key'],
  ]) {
    assert.equal(isBusinessRecordWritePath(method, routePath), false, `${method} ${routePath} must not be flagged`);
  }
});

test('clean read-only Service with Agent, Preset, Auth, IAM, TS target union, and Map.delete passes', () => {
  const serviceEntries = [
    {
      file: 'apps/service/src/make-client/request.ts',
      source: `
        export type MakeServiceTarget =
          | "MakeService.GetResource"
          | "MakeService.ListResources"
          | "MakeService.CreateResource"
          | "MakeService.UpdateResource"
          | "MakeService.DeleteResource";
        export interface GatewayOptions {
          target?: "MakeService.CreateResource" | "MakeService.GetResource";
        }
        const activeControllers = new Map<string, AbortController>();
        export function cleanup(id: string, headers: Headers) {
          activeControllers.delete(id);
          headers.delete("authorization");
        }
      `,
    },
    {
      file: 'apps/service/src/make-client/records.ts',
      source: `
        export async function listRecords(gateway, context, entityKey) {
          return gateway.requestJson(context, "/data/v1/record", {
            method: "POST",
            target: "MakeService.ListResources",
            body: { entityKey },
          });
        }
        export async function getRecord(gateway, context, entityKey, recordID) {
          return gateway.requestJson(context, "/data/v1/record", {
            method: "POST",
            target: "MakeService.GetResource",
            body: { entityKey, recordID },
          });
        }
      `,
    },
    {
      file: 'apps/service/src/routes/assistant.ts',
      source: `
        import { createMakeAgentProxyMiddleware } from "@qfei-design/make-ai-assistant/server";
        export function mountAssistant(app) {
          app.use("/api/make/app/agent/v1", createMakeAgentProxyMiddleware({
            upstreamTarget: "MakeService.CreateResource",
          }));
        }
      `,
    },
    {
      file: 'apps/service/src/routes/preset.ts',
      source: `
        export function mountPreset(app, gateway) {
          app.patch("/api/make/app/entities/:entityKey/preset", (req, res) =>
            gateway.requestJson(req, "/preset/v1/entity", {
              method: "POST",
              target: "MakeService.UpdateResource",
              body: req.body,
            }),
          );
        }
      `,
    },
    {
      file: 'apps/service/src/app.ts',
      source: `
        export function createApp(app, deps) {
          // Never add app.post("/api/make/app/entities/:entityKey/records") here.
          app.get("/api/make/app/principal/permission", deps.getPermission);
          app.get("/api/make/app/schema", deps.getSchema);
          app.get("/api/make/app/entities/:entityKey/records", deps.listRecords);
          app.get("/api/make/app/entities/:entityKey/records/:recordID", deps.getRecord);
          app.post("/api/make/auth/logout", deps.logout);
        }
      `,
    },
  ];
  assert.deepEqual(auditServiceReadOnlySurface(serviceEntries), []);
});

test('Service write surfaces are rejected across routes, sub-routers, Make Data targets, and Workflow mutations', () => {
  for (const [label, entries] of [
    ['express POST records', [{ file: 'apps/service/src/app.ts', source: `app.post('/api/make/app/entities/:entityKey/records', createHandler);` }]],
    ['express PATCH record', [{ file: 'apps/service/src/app.ts', source: `app.patch('/api/make/app/entities/:entityKey/records/:recordID', updateHandler);` }]],
    ['express DELETE record', [{ file: 'apps/service/src/app.ts', source: `app.delete('/api/make/app/entities/:entityKey/records/:recordID', deleteHandler);` }]],
    ['express POST record file upload', [{ file: 'apps/service/src/app.ts', source: `app.post('/api/make/app/entities/:entityKey/records/:recordID/files/:fieldKey', uploadHandler);` }]],
    ['const-aliased write path', [{ file: 'apps/service/src/app.ts', source: `const RECORDS = '/api/make/app/entities/:entityKey/records'; app.post(RECORDS, createHandler);` }]],
    ['chained router.route().patch()', [{ file: 'apps/service/src/app.ts', source: `router.route('/api/make/app/entities/:entityKey/records/:recordID').patch(updateHandler);` }]],
    ['fastify declarative route', [{ file: 'apps/service/src/app.ts', source: `fastify.route({ method: 'POST', url: '/api/make/app/entities/:entityKey/records', handler });` }]],
    ['declarative route table', [{ file: 'apps/service/src/routes.ts', source: `export const routes = [{ method: 'DELETE', path: '/api/make/app/entities/:entityKey/records/:recordID', handler }];` }]],
    ['mounted /records sub-router', [
      { file: 'apps/service/src/app.ts', source: `app.use('/api/make/app/entities/:entityKey/records', recordsRouter);` },
      { file: 'apps/service/src/routes/records.ts', source: `router.post('/', createRecordHandler);` },
    ]],
    ['Make Data CreateResource', [{ file: 'apps/service/src/make-client/records.ts', source: `gateway.fetchRaw(ctx, '/data/v1/record', { method: 'POST', target: 'MakeService.CreateResource' });` }]],
    ['Make Data short UpdateResource', [{ file: 'apps/service/src/make-client/records.ts', source: `gateway.fetchRaw(ctx, '/data/v1/record', { target: 'UpdateResource' });` }]],
    ['Make Data PUT method', [{ file: 'apps/service/src/make-client/records.ts', source: `fetch(origin + '/data/v1/record', { method: 'PATCH', body });` }]],
    ['decoy /agent/v1 string cannot exempt MakeService.CreateResource', [{ file: 'apps/service/src/make-client/constants.ts', source: `const decoy = '/agent/v1/session'; export const CREATE_TARGET = 'MakeService.CreateResource';` }]],
    ['mixed Agent + Data file cannot exempt MakeService.CreateResource', [{ file: 'apps/service/src/routes/mixed.ts', source: `app.use('/api/make/app/agent/v1', proxy); gateway.fetchRaw(ctx, '/data/v1/record', { target: 'MakeService.CreateResource' });` }]],
    ['Preset file cannot use CreateResource', [{ file: 'apps/service/src/routes/preset.ts', source: `app.patch('/api/make/app/entities/:entityKey/preset', () => gateway.requestJson(ctx, '/preset/v1/entity', { target: 'MakeService.CreateResource' }));` }]],
    ['semicolonless TS type alias cannot swallow following write call', [{ file: 'apps/service/src/make-client/records.ts', source: `type Mode = 'a' | 'b'\nrecords.create(ctx, entityKey, data)` }]],
    ['Workflow bpm-process-submit', [{ file: 'apps/service/src/routes/bpm.ts', source: `gateway.fetchRaw(ctx, '/workflow/v1/bpm-process-submit', { method: 'POST', body });` }]],
    ['service repo write call', [{ file: 'apps/service/src/app.ts', source: `await dependencies.records.update(ctx, entityKey, recordID, data);` }]],
  ]) {
    const findings = auditServiceReadOnlySurface(entries);
    assert.ok(findings.length > 0, `${label}: expected at least one write-surface finding`);
  }
});

test('clean read-only UI with list/detail, Agent POST, Preset PATCH, and Set/URLSearchParams.delete passes', () => {
  const uiEntries = [
    {
      file: 'apps/ui/src/lib/service-api/client.ts',
      source: `
        export const createServiceApi = (auth) => ({
          loadPermission: () => auth.api.get('/app/principal/permission'),
          loadSchema: () => auth.api.get('/app/schema'),
          listRecords: (entityKey) => auth.api.get(\`/app/entities/\${entityKey}/records\`),
          getRecord: (entityKey, id) => auth.api.get(\`/app/entities/\${entityKey}/records/\${id}\`),
          savePreset: (entityKey, body) => auth.api.patch(\`/app/entities/\${entityKey}/preset\`, body),
          askAssistant: (body) => auth.api.post('/app/agent/v1/session/message', body),
          logout: () => auth.api.post('/auth/logout'),
        });
      `,
    },
    {
      file: 'apps/ui/src/pages/ObjectPage.tsx',
      source: `
        import type { ActionBarProps } from '@qfei-design/make-app-actions';
        // Read-only table: do not wire createRecord() or onCellEditCommit={commit}
        export function ObjectPage({ rows, fields }) {
          const params = new URLSearchParams();
          params.delete('record');
          return <RecordTable fields={fields} rows={rows} onCreate={undefined} onEdit={false} />;
        }
      `,
    },
  ];
  assert.deepEqual(auditUiReadOnlySurface(uiEntries), []);
});

test('UI write surfaces are rejected across mutation calls, HTTP requests, JSX props, and make-app-actions imports', () => {
  for (const [label, source] of [
    ['createRecord call', `async function save(v) { return createRecord(v); }`],
    ['api.updateRecord call', `async function save(id, v) { return api.updateRecord(id, v); }`],
    ['client.deleteRecord call', `async function del(id) { return client.deleteRecord(id); }`],
    ['auth.api.post records', `auth.api.post(\`/app/entities/\${encodeURIComponent(entityKey)}/records\`, { data });`],
    ['auth.api.patch record', `auth.api.patch('/app/entities/' + entityKey + '/records/' + id, { data });`],
    ['auth.api.delete record', `auth.api.delete(\`/app/entities/\${entityKey}/records/\${id}\`);`],
    ['fetch POST records', `fetch('/api/make/app/entities/order/records', { method: 'POST', body: JSON.stringify(data) });`],
    ['axios config PATCH lookup-relations', `axios({ method: 'PATCH', url: '/api/make/app/entities/order/records/1/lookup-relations', data });`],
    ['const-aliased UI POST records', `const url = '/api/make/app/entities/order/records/bulk'; api.post(url, body);`],
    ['JSX onCreate prop', `export const Page = () => <Toolbar onCreate={canCreate ? openCreate : undefined} />;`],
    ['JSX onCellEditCommit prop', `export const Page = () => <CanvasTable onCellEditCommit={commit} />;`],
    ['JSX onEdit prop', `export const Page = () => <Detail onEdit={openEdit} />;`],
    ['JSX onDelete prop', `export const Page = () => <Detail onDelete={remove} />;`],
    ['runtime make-app-actions import', `import { RecordSelectionActionBar } from '@qfei-design/make-app-actions';`],
  ]) {
    const findings = auditUiReadOnlySurface([{ file: 'apps/ui/src/pages/ObjectPage.tsx', source }]);
    assert.ok(findings.length > 0, `${label}: expected UI write-surface finding`);
  }
});

test('auditReadOnlyWriteSurface requires BOTH UI and Service to be clean', () => {
  const cleanUi = [{ file: 'apps/ui/src/Page.tsx', source: `export const Page = () => <Table rows={rows} />;` }];
  const cleanService = [{ file: 'apps/service/src/app.ts', source: `app.get('/api/make/app/entities/:entityKey/records', list);` }];
  const dirtyService = [{ file: 'apps/service/src/app.ts', source: `app.delete('/api/make/app/entities/:entityKey/records/:recordID', del);` }];

  assert.equal(auditReadOnlyWriteSurface(cleanUi, cleanService).verifiedReadOnly, true);
  const failed = auditReadOnlyWriteSurface(cleanUi, dirtyService);
  assert.equal(failed.verifiedReadOnly, false);
  assert.equal(failed.uiFindings.length, 0);
  assert.equal(failed.serviceFindings.length, 1);
});
