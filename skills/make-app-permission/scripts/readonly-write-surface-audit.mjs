// Reverse static proof for strict read-only Make Apps.
// Bounded lexical/structural scan: rejects business-record write surfaces in
// both UI and Service so recordWriteMode: "read-only" can never act as a check
// bypass for writable apps. Non-record surfaces (Auth, IAM, Make Agent chat,
// Entity Preset, Analytics/read queries) are distinguished explicitly.
import { calls, closingIndex, codeMask, declarations, escapePattern, identifier, splitTopLevel, stripComments, unwrap } from './permission-source-expressions.mjs';

const UI_MUTATION_CALL_NAMES = new Set([
  'createRecord',
  'createMakeEntityRecord',
  'createEntityRecord',
  'createBusinessRecord',
  'createRecordForApproval',
  'submitCreateRecord',
  'updateRecord',
  'updateMakeEntityRecord',
  'updateEntityRecord',
  'patchRecord',
  'patchEntityRecord',
  'updateRecordCell',
  'commitCellEdit',
  'updateLookupRelations',
  'deleteRecord',
  'deleteMakeEntityRecord',
  'deleteEntityRecord',
  'removeRecord',
  'bulkUpdateRecords',
  'batchUpdateRecords',
  'bulkDeleteRecords',
  'batchDeleteRecords',
  'precheckRecordWritePermission',
  'uploadRecordFile',
  'deleteRecordFile',
]);

const UI_JSX_WRITE_PROPS = new Set([
  'onCreate',
  'onEdit',
  'onDelete',
  'onBulkEdit',
  'onBatchEdit',
  'onBatchDelete',
  'onCellEditCommit',
  'onRowEdit',
  'onSaveRecord',
]);

const SERVICE_REPO_WRITE_PATTERN = new RegExp(
  String.raw`(?:records|recordRepo|recordRepository|recordService|makeRecords)\.(?:create|update|patch|delete|remove|bulkUpdate|batchUpdate|bulkDelete|batchDelete|updateCell|updateLookupRelations)|(?:files|fileRepo|fileRepository|recordFiles)\.(?:upload|delete|remove|preUpload)|(?:${[...UI_MUTATION_CALL_NAMES].map(escapePattern).join('|')})`,
);

const MAKE_WRITE_TARGET_PATTERN = /(['"`])(MakeService\.(?:CreateResource|UpdateResource|DeleteResource|PatchResource|UpsertResource|BatchCreateResources?|BatchUpdateResources?|BatchDeleteResources?))\1/g;
const SHORT_WRITE_TARGET_PATTERN = /(['"`])(CreateResource|UpdateResource|DeleteResource|PatchResource|UpsertResource|BatchCreateResources?|BatchUpdateResources?|BatchDeleteResources?)\1/g;

function lineOf(source, index) {
  return source.slice(0, Math.max(0, index)).split('\n').length;
}

function isTypeScriptFile(file) {
  return /\.(?:ts|tsx|mts|cts)$/i.test(file);
}

// Mask compile-time TypeScript `type X = ...;` and `interface X { ... }`
// declarations while preserving exact offsets and line breaks.
function maskTypeDeclarations(stripped, file) {
  if (!isTypeScriptFile(file)) return stripped;
  const code = codeMask(stripped);
  const chars = stripped.split('');
  const blank = (start, end) => {
    for (let i = start; i < end; i++) {
      if (chars[i] !== '\n' && chars[i] !== '\r') chars[i] = ' ';
    }
  };

  const interfaceDecl = /(?:^|[;\n}])([ \t]*(?:export[ \t]+)?(?:declare[ \t]+)?interface[ \t]+[A-Za-z_$][\w$]*[^{;\n]*\{)/g;
  for (const match of code.matchAll(interfaceDecl)) {
    const start = match.index + match[0].length - match[1].length;
    const openBrace = match.index + match[0].length - 1;
    const closeBrace = closingIndex(stripped, openBrace);
    if (closeBrace >= 0) blank(start, closeBrace + 1);
  }

  const typeAliasDecl = /(?:^|[;\n}])([ \t]*(?:export[ \t]+)?(?:declare[ \t]+)?type[ \t]+[A-Za-z_$][\w$]*(?:<[^>\n]*>)?[ \t]*=)/g;
  for (const match of code.matchAll(typeAliasDecl)) {
    const start = match.index + match[0].length - match[1].length;
    let i = match.index + match[0].length;
    let depth = 0;
    let lineStart = start;
    while (i < code.length) {
      const ch = code[i];
      if (ch === '(' || ch === '[' || ch === '{') depth++;
      else if (ch === ')' || ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
      else if (depth === 0 && ch === ';') {
        i++;
        break;
      } else if (depth === 0 && ch === '\n') {
        const currentLine = code.slice(lineStart, i).trimEnd();
        const rest = code.slice(i + 1);
        const nextNonEmpty = rest.match(/^[ \t]*(?:\r?\n[ \t]*)*([^\r\n]*)/)?.[1]?.trimStart() ?? '';
        const continuesFromCurrent = /(?:=|=>|\||&|\?|:|,|<|\b(?:extends|infer|keyof|typeof|readonly))$/.test(currentLine);
        const continuesOnNext = /^(?:\||&|\?|:|\bextends\b)/.test(nextNonEmpty);
        if (!continuesFromCurrent && !continuesOnNext) {
          break;
        }
        lineStart = i + 1;
      }
      i++;
    }
    blank(start, i);
  }

  return chars.join('');
}

function normalizeRouteLiteral(rawExpression, localConsts) {
  const value = unwrap(rawExpression ?? '');
  if (!value) return null;
  if (new RegExp(`^${identifier}$`).test(value)) {
    const resolved = localConsts.get(value);
    if (!resolved) return null;
    return normalizeRouteLiteral(resolved, new Map());
  }
  if ((value.startsWith("'") && value.endsWith("'")) || (value.startsWith('"') && value.endsWith('"'))) {
    return value.slice(1, -1).split('?')[0];
  }
  if (value.startsWith('`') && value.endsWith('`')) {
    const inner = value.slice(1, -1);
    let out = '';
    for (let i = 0; i < inner.length; i++) {
      if (inner[i] === '\\') {
        out += inner.slice(i, i + 2);
        i++;
        continue;
      }
      if (inner[i] === '$' && inner[i + 1] === '{') {
        const end = closingIndex(inner, i + 1);
        if (end < 0) return null;
        out += ':param';
        i = end;
        continue;
      }
      out += inner[i];
    }
    return out.split('?')[0];
  }
  // Support simple string concatenation like '/app/entities/' + entityKey + '/records'
  const parts = splitTopLevel(value, '+');
  if (parts.length > 1) {
    const segments = parts.map((part) => {
      const trimmed = unwrap(part);
      if ((trimmed.startsWith("'") && trimmed.endsWith("'")) || (trimmed.startsWith('"') && trimmed.endsWith('"'))) {
        return trimmed.slice(1, -1);
      }
      if (trimmed.startsWith('`') && trimmed.endsWith('`')) {
        return normalizeRouteLiteral(trimmed, new Map()) ?? ':param';
      }
      return ':param';
    });
    const joined = segments.join('');
    if (joined.includes('/')) return joined.split('?')[0];
  }
  return null;
}

function isNonBusinessRecordNamespace(routePath) {
  const lower = routePath.toLowerCase();
  if (/\/agent\/v1(?:\/|$)/.test(lower)) return true;
  if (/\/(?:api\/)?(?:make\/)?(?:auth|oauth)(?:\/|$)/.test(lower)) return true;
  if (/\/principal\/permission(?:\/|$)/.test(lower)) return true;
  if (/\/meta\/v1\/schema(?:\/|$)/.test(lower)) return true;
  if (/\/preset\/v1\/entity(?:\/|$)/.test(lower)) return true;
  if (/\/entities\/[^/]+\/preset(?:\/|$)/.test(lower)) return true;
  if (/\/(?:analytics|metrics|stats|health|config)(?:\/|$)/.test(lower) && !/\/records(?:\/|$)/.test(lower)) {
    return true;
  }
  return false;
}

export function isBusinessRecordWritePath(method, routePath) {
  if (!routePath || typeof routePath !== 'string') return false;
  const normalizedMethod = String(method ?? '').toLowerCase();
  if (!['post', 'put', 'patch', 'delete', 'del'].includes(normalizedMethod)) return false;

  const clean = routePath.trim().replace(/^https?:\/\/[^/]+/i, '').split('?')[0].replace(/\/+$/, '') || '/';
  if (!clean.includes('/')) return false;
  if (isNonBusinessRecordNamespace(clean)) return false;

  const lower = clean.toLowerCase();
  if (normalizedMethod === 'put' || normalizedMethod === 'patch' || normalizedMethod === 'delete' || normalizedMethod === 'del') {
    if (/\/entities\/[^/]+\/records(?:\/|$)/.test(lower)) return true;
    if (/(?:^|\/)records(?:\/|$)/.test(lower)) return true;
    if (/\/lookup-relations(?:\/|$)/.test(lower)) return true;
    if (/\/record-write-permission(?:\/|$)/.test(lower)) return true;
    if (/\/bpm\/(?:process|tasks)(?:\/|$)/.test(lower)) return true;
    return false;
  }

  // POST method
  if (/\/records\/(?:query|search|list|aggregate|stats|groups|count|summary)(?:\/|$)/.test(lower)) {
    return false;
  }
  if (/\/entities\/[^/]+\/records(?:\/(?:bulk|batch|create|update|delete|draft|[^/]+\/files(?:\/[^/]+)?))?$/.test(lower)) {
    return true;
  }
  if (/(?:^|\/)records(?:\/(?:bulk|batch|create|update|delete|draft|[^/]+\/files(?:\/[^/]+)?))?$/.test(lower)) {
    return true;
  }
  if (/\/record-write-permission(?:\/|$)/.test(lower)) return true;
  if (/\/lookup-relations(?:\/|$)/.test(lower)) return true;
  if (/\/files\/(?:pre-upload|upload)(?:\/|$)/.test(lower)) return true;
  if (/\/bpm\/(?:process(?:-submit)?|tasks\/[^/]+\/action)(?:\/|$)/.test(lower)) return true;
  return false;
}

function buildLocalConsts(stripped) {
  const map = new Map();
  for (const decl of declarations(stripped)) {
    map.set(decl.name, decl.expression);
  }
  return map;
}

function extractObjectProperty(objectExpression, propertyName) {
  const value = unwrap(objectExpression ?? '');
  if (!value.startsWith('{') || closingIndex(value, 0) !== value.length - 1) return null;
  for (const entry of splitTopLevel(value.slice(1, -1), ',')) {
    const pair = splitTopLevel(entry, ':');
    if (pair.length >= 2 && pair[0].trim().replace(/^['"]|['"]$/g, '') === propertyName) {
      return pair.slice(1).join(':').trim();
    }
  }
  return null;
}

function extractHttpMethodFromOptions(optionsExpression) {
  const methodExpr = extractObjectProperty(optionsExpression, 'method');
  if (!methodExpr) return null;
  const match = unwrap(methodExpr).match(/^['"`](post|put|patch|delete)['"`]$/i);
  return match ? match[1].toLowerCase() : null;
}

function hasSubRouterRecordMount(serviceEntries) {
  for (const { source } of serviceEntries) {
    const stripped = stripComments(source);
    const localConsts = buildLocalConsts(stripped);
    for (const call of calls(stripped, String.raw`${identifier}(?:\.${identifier})*\.use`)) {
      const mountPath = normalizeRouteLiteral(call.args[0], localConsts);
      if (mountPath && /\/entities\/[^/]+\/records(?:\/|$)|(?:^|\/)records(?:\/|$)/.test(mountPath.toLowerCase())
        && !isNonBusinessRecordNamespace(mountPath)) {
        return true;
      }
    }
  }
  return false;
}

export function auditServiceReadOnlySurface(serviceEntries) {
  const findings = [];
  const subRouterMounted = hasSubRouterRecordMount(serviceEntries);

  for (const { file, source } of serviceEntries) {
    const stripped = stripComments(source);
    const runtimeSource = maskTypeDeclarations(stripped, file);
    const localConsts = buildLocalConsts(stripped);
    const seen = new Set();
    const record = (index, kind, detail) => {
      const line = lineOf(stripped, index);
      const key = `${line}:${kind}:${detail}`;
      if (seen.has(key)) return;
      seen.add(key);
      findings.push({ file, line, surface: 'service', kind, detail });
    };

    const hasDataPath = /['"`][^'"`]*\/data\/v1(?:\/(?:record|records|file|files|relation|relations|bulk|batch))?\b/i.test(runtimeSource);
    const hasWorkflowWritePath = /['"`][^'"`]*\/workflow\/v1\/(?:bpm-process(?:-submit)?|bpm-task)\b/i.test(runtimeSource);
    const hasAgentRouteOrClient = /(?:createMakeAgentProxyMiddleware|assertAgentRequest|MakeAppAssistantRepository|assistant\.request)\b/.test(runtimeSource)
      || /\.(?:use|all|post|get)\s*\(\s*['"`][^'"`]*\/agent\/v1\b/i.test(runtimeSource)
      || /(?:request|requestJson|fetchRaw|fetch)\s*\([^;]{0,200}['"`][^'"`]*\/agent\/v1\b/i.test(runtimeSource);
    const hasPresetRouteOrClient = /\.(?:use|get|patch)\s*\(\s*['"`][^'"`]*\/entities\/[^'"`]+\/preset\b/i.test(runtimeSource)
      || /(?:request|requestJson|fetchRaw|fetch)\s*\([^;]{0,200}['"`][^'"`]*\/preset\/v1\/entity\b/i.test(runtimeSource);
    const hasAgentPath = hasAgentRouteOrClient;
    const hasPresetPath = hasPresetRouteOrClient;
    const hasAuthPath = /['"`][^'"`]*\/(?:api\/)?(?:make\/)?(?:auth|oauth)\b/i.test(runtimeSource);

    // S1: HTTP business-record write routes (Express/Fastify/Hono/Koa shorthand)
    for (const call of calls(stripped, String.raw`${identifier}(?:\.${identifier})*\.(?:post|put|patch|delete|del)`)) {
      const method = call.name.split('.').at(-1).toLowerCase();
      const routePath = normalizeRouteLiteral(call.args[0], localConsts);
      if (routePath && isBusinessRecordWritePath(method, routePath)) {
        record(call.index, 'service_write_route', `${method.toUpperCase()} ${routePath}`);
        continue;
      }
      // Sub-router write route mounted under a /records path (e.g. router.post('/', ...) in a non-Agent/Auth/Preset router)
      if (subRouterMounted && routePath && /^\/(?::[A-Za-z_]\w*|bulk|batch|files\/.*)?$/i.test(routePath)
        && !hasAgentPath && !hasAuthPath && !hasPresetPath
        && /(?:record|entity|bulk|lookup)/i.test(`${file}\n${runtimeSource}`)) {
        record(call.index, 'service_subrouter_write_route', `${method.toUpperCase()} ${routePath} (mounted under business records router)`);
      }
    }

    // S1b: Chained router.route(path).post/put/patch/delete(...)
    for (const call of calls(stripped, String.raw`${identifier}(?:\.${identifier})*\.route`)) {
      const routePath = normalizeRouteLiteral(call.args[0], localConsts);
      if (routePath) {
        const tail = stripped.slice(call.end, call.end + 200);
        for (const methodMatch of tail.matchAll(/\.\s*(post|put|patch|delete|del)\s*\(/gi)) {
          const method = methodMatch[1].toLowerCase();
          if (isBusinessRecordWritePath(method, routePath)) {
            record(call.index, 'service_write_route', `${method.toUpperCase()} ${routePath}`);
          }
        }
      } else if (call.args[0]?.trim().startsWith('{')) {
        // Fastify-style route({ method: 'POST', url: '...' })
        const urlExpr = extractObjectProperty(call.args[0], 'url') ?? extractObjectProperty(call.args[0], 'path');
        const methodExpr = extractObjectProperty(call.args[0], 'method');
        const resolvedUrl = normalizeRouteLiteral(urlExpr, localConsts);
        if (resolvedUrl && methodExpr) {
          for (const m of methodExpr.matchAll(/['"`](post|put|patch|delete)['"`]/gi)) {
            if (isBusinessRecordWritePath(m[1], resolvedUrl)) {
              record(call.index, 'service_write_route', `${m[1].toUpperCase()} ${resolvedUrl}`);
            }
          }
        }
      }
    }

    // S1c: Declarative route config objects ({ method: 'POST', path|url: '/api/make/app/entities/:entityKey/records' })
    for (const match of runtimeSource.matchAll(/\{[^{}]{0,300}\bmethod\s*:\s*(['"`])(POST|PUT|PATCH|DELETE)\1[^{}]{0,300}\}/gi)) {
      const obj = match[0];
      const urlExpr = extractObjectProperty(obj, 'url') ?? extractObjectProperty(obj, 'path');
      const resolvedUrl = normalizeRouteLiteral(urlExpr, localConsts);
      if (resolvedUrl && isBusinessRecordWritePath(match[2], resolvedUrl)) {
        record(match.index, 'service_write_route', `${match[2].toUpperCase()} ${resolvedUrl}`);
      }
    }

    // S2: Upstream Make Data / Workflow write targets
    const strictlyAgentOnly = hasAgentPath && !hasDataPath && !hasWorkflowWritePath;
    const strictlyPresetOnly = hasPresetPath && !hasDataPath && !hasWorkflowWritePath;

    for (const match of runtimeSource.matchAll(MAKE_WRITE_TARGET_PATTERN)) {
      const target = match[2];
      if (strictlyAgentOnly) continue;
      if (strictlyPresetOnly && target === 'MakeService.UpdateResource') continue;
      record(match.index, 'service_make_write_target', `upstream write target ${target}`);
    }

    if (hasDataPath) {
      for (const match of runtimeSource.matchAll(SHORT_WRITE_TARGET_PATTERN)) {
        record(match.index, 'service_data_write_target', `Make Data write target ${match[2]}`);
      }
      for (const match of runtimeSource.matchAll(/\bmethod\s*:\s*(['"`])(PUT|PATCH|DELETE)\1/gi)) {
        record(match.index, 'service_data_write_method', `Make Data write HTTP method ${match[2].toUpperCase()}`);
      }
    }

    if (hasWorkflowWritePath) {
      if (/\/workflow\/v1\/bpm-process-submit\b/i.test(runtimeSource)) {
        const idx = runtimeSource.search(/\/workflow\/v1\/bpm-process-submit\b/i);
        record(idx, 'service_workflow_write_call', 'Workflow record submission /workflow/v1/bpm-process-submit');
      } else if (/(?:CreateResource|UpdateResource|DeleteResource)/i.test(runtimeSource)) {
        const idx = runtimeSource.search(/\/workflow\/v1\/(?:bpm-process|bpm-task)\b/i);
        record(idx, 'service_workflow_write_call', 'Workflow business-record mutation target');
      }
    }

    // S3: Service business-record repository write calls
    for (const call of calls(runtimeSource, SERVICE_REPO_WRITE_PATTERN.source)) {
      if (/\b(?:function|async)\s*$/.test(runtimeSource.slice(Math.max(0, call.index - 16), call.index))) continue;
      record(call.index, 'service_record_write_call', `record write call ${call.name}()`);
    }
  }

  return findings;
}

function scanJsxWriteProps(stripped) {
  const mask = codeMask(stripped);
  const hits = [];
  for (const match of mask.matchAll(new RegExp(`<(${identifier}(?:\\.${identifier})*)\\b`, 'g'))) {
    let index = match.index + match[0].length;
    while (index < mask.length && mask[index] !== '>') {
      if (mask[index] === '{') {
        const end = closingIndex(stripped, index);
        if (end < 0) break;
        index = end + 1;
        continue;
      }
      const attr = mask.slice(index).match(new RegExp(`^(${identifier})\\s*=\\s*\\{`));
      if (attr) {
        const attrName = attr[1];
        const openBrace = index + attr[0].length - 1;
        const closeBrace = closingIndex(stripped, openBrace);
        if (closeBrace < 0) break;
        if (UI_JSX_WRITE_PROPS.has(attrName)) {
          const expr = unwrap(stripped.slice(openBrace + 1, closeBrace));
          if (expr && !['undefined', 'null', 'false'].includes(expr)) {
            hits.push({ index, prop: attrName, tag: match[1] });
          }
        }
        index = closeBrace + 1;
        continue;
      }
      index++;
    }
  }
  return hits;
}

export function auditUiReadOnlySurface(uiEntries) {
  const findings = [];

  for (const { file, source } of uiEntries) {
    const stripped = stripComments(source);
    const runtimeSource = maskTypeDeclarations(stripped, file);
    const code = codeMask(stripped);
    const localConsts = buildLocalConsts(stripped);
    const seen = new Set();
    const record = (index, kind, detail) => {
      const line = lineOf(stripped, index);
      const key = `${line}:${kind}:${detail}`;
      if (seen.has(key)) return;
      seen.add(key);
      findings.push({ file, line, surface: 'ui', kind, detail });
    };

    // U1: Recognized record mutation calls (bare or dotted)
    const callNamesPattern = `(?:${identifier}\\.)*(?:${[...UI_MUTATION_CALL_NAMES].map(escapePattern).join('|')})`;
    for (const call of calls(runtimeSource, callNamesPattern)) {
      if (/\bfunction\s*$/.test(runtimeSource.slice(Math.max(0, call.index - 16), call.index))) continue;
      record(call.index, 'ui_record_write_call', `record mutation call ${call.name}()`);
    }

    // U2: HTTP client write calls targeting business-record write URLs
    for (const call of calls(stripped, String.raw`(?:${identifier}\.)*(?:post|put|patch|delete|del)`)) {
      const method = call.name.split('.').at(-1).toLowerCase();
      const url = normalizeRouteLiteral(call.args[0], localConsts);
      if (url && isBusinessRecordWritePath(method, url)) {
        record(call.index, 'ui_http_write_call', `${method.toUpperCase()} ${url}`);
      }
    }
    for (const call of calls(stripped, String.raw`(?:${identifier}\.)*(?:fetch|request|axios)`)) {
      const arg0 = call.args[0] ?? '';
      const arg1 = call.args[1] ?? '';
      if (arg0.trim().startsWith('{')) {
        const url = normalizeRouteLiteral(extractObjectProperty(arg0, 'url'), localConsts);
        const method = extractHttpMethodFromOptions(arg0);
        if (url && method && isBusinessRecordWritePath(method, url)) {
          record(call.index, 'ui_http_write_call', `${method.toUpperCase()} ${url}`);
        }
      } else {
        const url = normalizeRouteLiteral(arg0, localConsts);
        const method = extractHttpMethodFromOptions(arg1);
        if (url && method && isBusinessRecordWritePath(method, url)) {
          record(call.index, 'ui_http_write_call', `${method.toUpperCase()} ${url}`);
        }
      }
    }

    // U3: Rendered JSX record write props
    for (const hit of scanJsxWriteProps(stripped)) {
      record(hit.index, 'ui_jsx_write_prop', `<${hit.tag} ${hit.prop}={...}>`);
    }

    // U4: Runtime import of @qfei-design/make-app-actions (record write action workflow)
    const actionImports = /\bimport\s+([\w$,*{}\s]+?)\s+from\s*(['"])@qfei-design\/make-app-actions(?:\/[^'"]*)?\2/g;
    for (const match of stripped.matchAll(actionImports)) {
      if (code.slice(match.index, match.index + 6) !== 'import') continue;
      if (/^\s*type\b/.test(match[1])) continue;
      record(match.index, 'ui_actions_package_imported', 'runtime import of @qfei-design/make-app-actions');
    }
  }

  return findings;
}

export function auditReadOnlyWriteSurface(uiEntries, serviceEntries) {
  const uiFindings = auditUiReadOnlySurface(uiEntries);
  const serviceFindings = auditServiceReadOnlySurface(serviceEntries);
  return {
    verifiedReadOnly: uiFindings.length === 0 && serviceFindings.length === 0,
    uiFindings,
    serviceFindings,
    findings: [...uiFindings, ...serviceFindings],
  };
}
