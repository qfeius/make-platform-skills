// Reverse static verification for strict read-only Make Apps.
// Three-state bounded static analysis:
//   - WRITE_FOUND        -> definite business-record write surface -> FAIL (exit 1), CRUD checks retained
//   - UNPROVEN           -> unresolved write candidate on a known boundary -> REVIEW_REQUIRED (exit 2), never auto-PASS
//   - VERIFIED_READ_ONLY -> all covered UI/Service boundaries verified write-free -> read-only mode permitted
import path from 'node:path';
import {
  calls,
  closingIndex,
  codeMask,
  declarations,
  escapePattern,
  identifier,
  skipTypeArguments,
  splitTopLevel,
  stripComments,
  unwrap,
} from './permission-source-expressions.mjs';

const UI_MUTATION_CALL_NAMES = new Set([
  'createRecord',
  'createRecords',
  'createMakeEntityRecord',
  'createEntityRecord',
  'createBusinessRecord',
  'createRecordForApproval',
  'submitCreateRecord',
  'saveRecord',
  'submitRecord',
  'updateRecord',
  'updateRecords',
  'updateMakeEntityRecord',
  'updateEntityRecord',
  'patchRecord',
  'patchEntityRecord',
  'updateRecordCell',
  'updateCell',
  'saveCell',
  'commitCellEdit',
  'updateLookupRelations',
  'deleteRecord',
  'deleteRecords',
  'deleteMakeEntityRecord',
  'deleteEntityRecord',
  'removeRecord',
  'bulkUpdate',
  'batchUpdate',
  'bulkUpdateRecords',
  'batchUpdateRecords',
  'bulkDelete',
  'batchDelete',
  'bulkDeleteRecords',
  'batchDeleteRecords',
  'precheckRecordWritePermission',
  'uploadRecordFile',
  'uploadFiles',
  'deleteRecordFile',
  'deleteFile',
  'submitApproval',
  'startApproval',
  'withdrawApproval',
  'submitTaskAction',
]);

const ALWAYS_RECORD_JSX_WRITE_PROPS = new Set([
  'onCellEditCommit',
  'onSaveRecord',
  'onBulkEdit',
  'onBatchEdit',
  'onBatchDelete',
  'onRowEdit',
  'customEdit',
]);

const GENERIC_JSX_WRITE_PROPS = new Set([
  'onCreate',
  'onEdit',
  'onDelete',
]);

const NON_RECORD_UI_COMPONENT = /^(?:Filter|Preset|Tag|Chip|Badge|Pill|Search|Sort|Group|Column|View|Tab|Notification|Toast|Assistant|Chat|Session|Message|Breadcrumb|Alert|Banner)/i;
const RECORD_TABLE_SURFACE = /(?:CanvasTable|GroupTable|RecordTable|DataTable|MasterDataTable|MasterDataCanvasTable|MasterDataToolbar|RecordToolbar|RecordDetail|DetailDrawer)/i;

const SERVICE_REPO_WRITE_NAMES = new Set([
  'create',
  'update',
  'patch',
  'delete',
  'remove',
  'bulkUpdate',
  'batchUpdate',
  'bulkDelete',
  'batchDelete',
  'updateCell',
  'updateLookupRelations',
  'createRecord',
  'updateRecord',
  'deleteRecord',
  'deleteRecords',
  'upload',
  'uploadFiles',
  'deleteFile',
  'preUpload',
]);

const SERVICE_REPO_RECEIVER = /(?:^|\.)(?:records|recordRepo|recordRepository|recordService|makeRecords|recordAdapter|files|fileRepo|fileRepository|recordFiles|fileAdapter)$/i;
const HTTP_CLIENT_RECEIVER = /(?:^|\.)(?:api|http|axios|client|fetcher|requestClient|serviceApi|gateway)$/i;
const ROUTER_RECEIVER = /(?:^|\.)(?:app|router|server|fastify|hono|apiRouter|v1|routeGroup|subRouter|recordsRouter|entityRouter|entitiesRouter|[A-Za-z_$][\w$]*(?:App|Router|Server))$/;

const MAKE_WRITE_TARGET_RE = /(['"`])(MakeService\.(?:CreateResource|UpdateResource|DeleteResource|PatchResource|UpsertResource|BatchCreateResources?|BatchUpdateResources?|BatchDeleteResources?))\1/g;
const MAKE_READ_TARGET_RE = /^(?:MakeService\.)?(?:GetResource|ListResources|AggregateResources|CountResources)$/;
const MAKE_WRITE_TARGET_VALUE_RE = /^(?:MakeService\.)?(?:CreateResource|UpdateResource|DeleteResource|PatchResource|UpsertResource|BatchCreateResources?|BatchUpdateResources?|BatchDeleteResources?)$/;
const MAKE_WRITE_TARGET_HINT_RE = /(?:CreateResource|UpdateResource|DeleteResource|PatchResource|UpsertResource|BatchCreate|BatchUpdate|BatchDelete)/;

function lineOf(source, index) {
  return source.slice(0, Math.max(0, index)).split('\n').length;
}

function isTypeScriptFile(file) {
  return /\.(?:ts|tsx|mts|cts)$/i.test(file);
}

function scopeAt(mask, at) {
  const scope = [];
  for (let i = 0; i < at; i++) {
    if (mask[i] === '{') scope.push(i);
    else if (mask[i] === '}') scope.pop();
  }
  return scope;
}

const containsScope = (parent, child) => parent.every((brace, index) => child[index] === brace);

function isIdentifier(value) {
  return new RegExp(`^${identifier}$`).test(value);
}

function stripTypeAssertion(expression) {
  let value = unwrap(expression ?? '');
  while (value) {
    const mask = codeMask(value);
    let cut = -1;
    let depth = 0;
    for (let i = 0; i < mask.length; i++) {
      const ch = mask[i];
      if ('([{'.includes(ch)) depth++;
      else if (')]}'.includes(ch)) depth = Math.max(0, depth - 1);
      else if (depth === 0) {
        const rest = mask.slice(i);
        if (/^(?:as|satisfies)\b/.test(rest) && (i === 0 || !/[\w$]/.test(mask[i - 1]))) {
          cut = i;
          break;
        }
      }
    }
    if (cut < 0) break;
    value = unwrap(value.slice(0, cut));
  }
  return value;
}

// Mask compile-time TypeScript `type`, `interface`, and parameter/variable
// `: 'MakeService.X' | ...` annotations while preserving offsets and newlines.
function maskTypeDeclarations(stripped, file) {
  if (!isTypeScriptFile(file)) return stripped;
  const code = codeMask(stripped);
  const chars = stripped.split('');
  const blank = (start, end) => {
    for (let i = start; i < end; i++) {
      if (chars[i] !== '\n' && chars[i] !== '\r') chars[i] = ' ';
    }
  };

  // 1. interface Foo<...> { ... }
  const interfaceDecl = /(?:^|[;\n}])([ \t]*(?:export[ \t]+)?(?:declare[ \t]+)?interface[ \t]+[A-Za-z_$][\w$]*)/g;
  for (const match of code.matchAll(interfaceDecl)) {
    const start = match.index + match[0].length - match[1].length;
    let cursor = match.index + match[0].length;
    while (cursor < code.length && /\s/.test(code[cursor])) cursor++;
    if (code[cursor] === '<') {
      const afterGeneric = skipTypeArguments(stripped, code, cursor);
      if (afterGeneric >= 0) cursor = afterGeneric;
    }
    const openBrace = code.indexOf('{', cursor);
    const semiBefore = code.indexOf(';', cursor);
    if (openBrace >= 0 && (semiBefore < 0 || openBrace < semiBefore)) {
      const closeBrace = closingIndex(stripped, openBrace);
      if (closeBrace >= 0) blank(start, closeBrace + 1);
    }
  }

  // 2. type Foo<...> = ...;
  const typeAliasDecl = /(?:^|[;\n}])([ \t]*(?:export[ \t]+)?(?:declare[ \t]+)?type[ \t]+[A-Za-z_$][\w$]*)/g;
  for (const match of code.matchAll(typeAliasDecl)) {
    const start = match.index + match[0].length - match[1].length;
    let cursor = match.index + match[0].length;
    while (cursor < code.length && /\s/.test(code[cursor])) cursor++;
    if (code[cursor] === '<') {
      const afterGeneric = skipTypeArguments(stripped, code, cursor);
      if (afterGeneric < 0) continue;
      cursor = afterGeneric;
      while (cursor < code.length && /\s/.test(code[cursor])) cursor++;
    }
    if (code[cursor] !== '=' || code[cursor + 1] === '=' || code[cursor + 1] === '>') continue;
    let i = cursor + 1;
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
        // Do NOT treat property access like `NS.readonly` as a type modifier.
        const continuesFromCurrent = /(?:=|=>|\||&|\?|:|,|<)$/.test(currentLine)
          || /(?:^|[^.\w$])(?:extends|infer|keyof|typeof|readonly)$/.test(currentLine);
        const continuesOnNext = /^(?:\||&|\?|:|\bextends\b)/.test(nextNonEmpty);
        if (!continuesFromCurrent && !continuesOnNext) break;
        lineStart = i + 1;
      }
      i++;
    }
    blank(start, i);
  }

  // 3. Function parameter union type annotations containing MakeService.* literals,
  // e.g. `function request(target: 'MakeService.GetResource' | 'MakeService.CreateResource') {}`
  const paramLists = /\b(?:function(?:\s+[A-Za-z_$][\w$]*)?|[A-Za-z_$][\w$]*)\s*(?:<[^>\n]*>\s*)?\(/g;
  for (const match of code.matchAll(paramLists)) {
    const open = match.index + match[0].length - 1;
    // Skip control keywords (`if (`, `while (`, `for (`, `switch (`, `catch (`)
    if (/\b(?:if|while|for|switch|catch|return|throw)\s*\($/.test(match[0])) continue;
    const close = closingIndex(stripped, open);
    if (close < 0) continue;
    // Confirm this parameter list is followed by a function body `{`, arrow `=>`, or return type `: ... {` / `=>`
    const tail = code.slice(close + 1, close + 120);
    if (!/^\s*(?:=>|\{|:\s*[^;]{0,80}(?:=>|\{))/.test(tail)) continue;
    let p = open + 1;
    let depth = 0;
    while (p < close) {
      const ch = code[p];
      if ('([{<'.includes(ch)) depth++;
      else if (')]}'.includes(ch)) depth = Math.max(0, depth - 1);
      else if (ch === '>' && code[p - 1] !== '=') depth = Math.max(0, depth - 1);
      else if (depth === 0 && ch === ':') {
        const typeStart = p;
        let t = p + 1;
        let tDepth = 0;
        while (t < close) {
          const tc = code[t];
          if ('([{<'.includes(tc)) tDepth++;
          else if (')]}'.includes(tc)) tDepth = Math.max(0, tDepth - 1);
          else if (tc === '>' && code[t - 1] !== '=') tDepth = Math.max(0, tDepth - 1);
          else if (tDepth === 0 && (tc === ',' || (tc === '=' && code[t + 1] !== '>'))) break;
          t++;
        }
        blank(typeStart, t);
        p = t;
        continue;
      }
      p++;
    }
  }

  return chars.join('');
}

function buildFileContext(entry) {
  const stripped = stripComments(entry.source);
  const runtimeSource = maskTypeDeclarations(stripped, entry.file);
  const mask = codeMask(stripped);
  const runtimeMask = codeMask(runtimeSource);
  const decls = declarations(stripped);
  const localCollections = new Set();
  for (const decl of decls) {
    if (/^new\s+(?:Map|Set|WeakMap|WeakSet|Headers|URLSearchParams)\b/.test(unwrap(decl.expression))) {
      localCollections.add(decl.name);
    }
  }
  return {
    file: entry.file,
    resolvedFile: path.resolve(entry.file),
    source: entry.source,
    stripped,
    runtimeSource,
    mask,
    runtimeMask,
    decls,
    localCollections,
  };
}

function visibleDeclaration(ctx, name, at) {
  const scope = scopeAt(ctx.mask, at);
  return ctx.decls
    .filter(item => item.name === name && item.end <= at && containsScope(scopeAt(ctx.mask, item.index), scope))
    .at(-1) ?? null;
}

function resolveStringExpression(ctx, rawExpression, at, depth = 0) {
  if (depth > 8) return null;
  const value = stripTypeAssertion(rawExpression ?? '');
  if (!value) return null;
  if (isIdentifier(value)) {
    const decl = visibleDeclaration(ctx, value, at);
    if (!decl) return null;
    return resolveStringExpression(ctx, decl.expression, decl.index, depth + 1);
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
        const hole = inner.slice(i + 2, end).trim();
        const resolvedHole = resolveStringExpression(ctx, hole, at, depth + 1);
        out += resolvedHole ?? ':param';
        i = end;
        continue;
      }
      out += inner[i];
    }
    return out.split('?')[0];
  }
  const parts = splitTopLevel(value, '+');
  if (parts.length > 1) {
    let anyResolved = false;
    const segments = parts.map(part => {
      const resolved = resolveStringExpression(ctx, part, at, depth + 1);
      if (resolved !== null) {
        anyResolved = true;
        return resolved;
      }
      return ':param';
    });
    const joined = segments.join('');
    if (anyResolved && joined.includes('/')) return joined.split('?')[0];
  }
  return null;
}

function resolveObjectExpression(ctx, rawExpression, at, depth = 0) {
  if (depth > 6) return null;
  const value = stripTypeAssertion(rawExpression ?? '');
  if (!value) return null;
  if (value.startsWith('{') && closingIndex(value, 0) === value.length - 1) return value;
  if (isIdentifier(value)) {
    const decl = visibleDeclaration(ctx, value, at);
    if (!decl) return null;
    return resolveObjectExpression(ctx, decl.expression, decl.index, depth + 1);
  }
  return null;
}

function extractObjectProperty(objectExpression, propertyName) {
  const value = unwrap(objectExpression ?? '');
  if (!value.startsWith('{') || closingIndex(value, 0) !== value.length - 1) return null;
  const targetLower = propertyName.toLowerCase();
  for (const entry of splitTopLevel(value.slice(1, -1), ',')) {
    const trimmed = entry.trim();
    if (!trimmed || trimmed.startsWith('...')) continue;
    const pair = splitTopLevel(trimmed, ':');
    if (pair.length >= 2) {
      const key = pair[0].trim().replace(/^['"`]|['"`]$/g, '').toLowerCase();
      if (key === targetLower) return pair.slice(1).join(':').trim();
    } else if (pair.length === 1 && isIdentifier(trimmed) && trimmed.toLowerCase() === targetLower) {
      return trimmed;
    }
  }
  return null;
}

function hasObjectSpread(objectExpression) {
  const value = unwrap(objectExpression ?? '');
  if (!value.startsWith('{') || closingIndex(value, 0) !== value.length - 1) return false;
  return splitTopLevel(value.slice(1, -1), ',').some(entry => entry.trim().startsWith('...'));
}

function normalizePath(routePath) {
  const trimmed = String(routePath ?? '').trim();
  if (!trimmed) return '';
  const withoutOrigin = trimmed.replace(/^https?:\/\/[^/]+/i, '');
  const withoutQuery = withoutOrigin.split('?')[0].replace(/\/{2,}/g, '/');
  return withoutQuery.length > 1 ? withoutQuery.replace(/\/+$/, '') : withoutQuery;
}

function stripAppRoutePrefix(lowerPath) {
  return lowerPath
    .replace(/^\/api\/make\/app(?=\/|$)/, '')
    .replace(/^\/api\/make(?=\/|$)/, '')
    .replace(/^\/make\/app(?=\/|$)/, '')
    .replace(/^\/make(?=\/|$)/, '')
    .replace(/^\/api(?=\/|$)/, '')
    .replace(/^\/app(?=\/|$)/, '') || '/';
}

// Classify a resolved HTTP route path into:
//   'write'     -> definite business-record / approval / record-file write path
//   'read_safe' -> known read-only or non-record path (Auth, IAM, Agent, Preset, Analytics, BPM read)
//   'other'     -> unrelated/custom path
export function classifyBusinessRoute(method, routePath) {
  if (!routePath || typeof routePath !== 'string') return 'other';
  const m = String(method ?? '').toLowerCase();
  const clean = normalizePath(routePath);
  if (!clean.includes('/')) return 'other';
  const lower = clean.toLowerCase();
  const stripped = stripAppRoutePrefix(lower);

  // 1. Anchored non-business-record top-level namespaces (never match entity named `auth` under `/entities/auth/...`)
  if (/^\/agent\/v1(?:\/|$)/.test(stripped)) return 'read_safe';
  if (/^\/(?:auth|oauth)(?:\/|$)/.test(stripped)) return 'read_safe';
  if (/^\/(?:iam\/v1\/)?principal\/permission(?:\/|$)/.test(stripped)) return 'read_safe';
  if (/^\/meta\/v1\/schema(?:\/|$)/.test(stripped)) return 'read_safe';
  if (/^\/preset\/v1\/entity(?:\/|$)/.test(stripped)) return 'read_safe';
  if (/^\/(?:health|config|users|departments|lookup-options|analytics|metrics|stats)(?:\/|$)/.test(stripped)) {
    return 'read_safe';
  }
  if (/^\/files\/download(?:\/|$)/.test(stripped) || /^\/data\/v1\/download(?:\/|$)/.test(stripped)) {
    return 'read_safe';
  }

  // 2. Entity-scoped routes (`/entities/:entityKey/...`)
  const entityMatch = stripped.match(/^\/entities\/[^/]+(\/.*)?$/);
  if (entityMatch) {
    const rest = entityMatch[1] || '';
    if (/^\/preset(?:\/|$)/.test(rest)) return 'read_safe';
    if (/^\/(?:fields|record-groups|bpm-start-config)(?:\/|$)/.test(rest)) return 'read_safe';
    if (!['post', 'put', 'patch', 'delete', 'del'].includes(m)) return 'read_safe';

    if (/^\/bpm-submit(?:\/|$)/.test(rest)) return 'write';
    if (/^\/bpm-files(?:\/|$)/.test(rest)) return 'write';
    if (/^\/record-write-permission(?:\/|$)/.test(rest)) return 'write';
    if (/^\/records\/[^/]+\/bpm-(?:start|withdraw)(?:\/|$)/.test(rest)) return 'write';
    if (/^\/records(?:\/|$)/.test(rest)) {
      if (m === 'post' && /^\/records\/(?:query|search|list|aggregate|stats|groups|count|summary)(?:\/|$)/.test(rest)) {
        return 'read_safe';
      }
      return 'write';
    }
    return 'other';
  }

  // 3. Approval / BPM routes (aligned with make-app-approval/references/workflow-api.md)
  if (/^\/bpm(?:\/|$)/.test(stripped)) {
    if (!['post', 'put', 'patch', 'delete', 'del'].includes(m)) return 'read_safe';
    if (/^\/bpm\/(?:entity-definitions\/query|tasks\/(?:form|lookup-options|query|detail)|process\/(?:form|query|detail)|timeline\/query)(?:\/|$)/.test(stripped)) {
      return 'read_safe';
    }
    if (/^\/bpm\/(?:tasks\/actions|tasks\/[^/]+\/action(?:s)?|tasks\/[^/]+\/[^/]+\/files(?:\/|$)|process-submit(?:\/|$)|process(?:\/(?:start|submit|withdraw|cancel))?$)/.test(stripped)) {
      return 'write';
    }
    return 'other';
  }

  // 4. Standalone business-record / file-upload routes
  if (['post', 'put', 'patch', 'delete', 'del'].includes(m)) {
    if (/^\/records\/(?:query|search|list|aggregate|stats|groups|count|summary)(?:\/|$)/.test(stripped) && m === 'post') {
      return 'read_safe';
    }
    if (/^\/records(?:\/|$)/.test(stripped)) return 'write';
    if (/^\/lookup-relations(?:\/|$)/.test(stripped)) return 'write';
    if (/^\/record-write-permission(?:\/|$)/.test(stripped)) return 'write';
    if (/^\/files\/(?:pre-upload|upload)(?:\/|$)/.test(stripped)) return 'write';
  }

  return 'other';
}

export function isBusinessRecordWritePath(method, routePath) {
  return classifyBusinessRoute(method, routePath) === 'write';
}

function classifyUpstreamMakePath(routePath) {
  const clean = normalizePath(routePath).toLowerCase();
  const stripped = stripAppRoutePrefix(clean);
  if (/^\/agent\/v1(?:\/|$)/.test(stripped)) return 'agent';
  if (/^\/preset\/v1\/entity(?:\/|$)/.test(stripped)) return 'preset';
  if (/^\/(?:iam\/v1\/principal\/permission|meta\/v1\/schema|data\/v1\/(?:aggregate|user|download)|workflow\/v1\/(?:bpm-entity-definitions|bpm-start-config|bpm-timeline))(?:\/|$)/.test(stripped)) {
    return 'read_only_upstream';
  }
  if (/^\/data\/v1\/(?:record|records|file|files|relation|relations|bulk|batch)(?:\/|$)/.test(stripped)) {
    return 'data_record';
  }
  if (/^\/workflow\/v1\/bpm-process-submit(?:\/|$)/.test(stripped)) return 'workflow_submit';
  if (/^\/workflow\/v1\/(?:bpm-process|bpm-task)(?:\/|$)/.test(stripped)) return 'workflow_mixed';
  return 'other';
}

function extractTargetFromOptions(ctx, optionsExpr, at) {
  const obj = resolveObjectExpression(ctx, optionsExpr, at);
  if (!obj) {
    // Check if an unresolved options expression explicitly contains a write-target hint
    const raw = unwrap(optionsExpr ?? '');
    if (MAKE_WRITE_TARGET_HINT_RE.test(raw)) return { state: 'write', value: raw };
    return { state: 'unresolved', value: null };
  }
  const targetExpr = extractObjectProperty(obj, 'target');
  if (targetExpr) {
    const resolved = resolveStringExpression(ctx, targetExpr, at);
    if (resolved) {
      if (MAKE_WRITE_TARGET_VALUE_RE.test(resolved)) return { state: 'write', value: resolved };
      if (MAKE_READ_TARGET_RE.test(resolved)) return { state: 'read', value: resolved };
      return { state: 'unresolved', value: resolved };
    }
    if (MAKE_WRITE_TARGET_HINT_RE.test(targetExpr)) return { state: 'write', value: targetExpr };
    return { state: 'unresolved', value: targetExpr };
  }
  const headersExpr = extractObjectProperty(obj, 'headers');
  if (headersExpr) {
    const headersObj = resolveObjectExpression(ctx, headersExpr, at);
    if (headersObj) {
      const makeTarget = extractObjectProperty(headersObj, 'x-make-target');
      if (makeTarget) {
        const resolved = resolveStringExpression(ctx, makeTarget, at);
        if (resolved) {
          if (MAKE_WRITE_TARGET_VALUE_RE.test(resolved)) return { state: 'write', value: resolved };
          if (MAKE_READ_TARGET_RE.test(resolved)) return { state: 'read', value: resolved };
          return { state: 'unresolved', value: resolved };
        }
        if (MAKE_WRITE_TARGET_HINT_RE.test(makeTarget)) return { state: 'write', value: makeTarget };
        return { state: 'unresolved', value: makeTarget };
      }
      if (hasObjectSpread(headersObj)) return { state: 'unresolved', value: null };
      return { state: 'none', value: null };
    }
    // Check if a local `headers.set('x-make-target', ...)` exists right before this call
    if (isIdentifier(unwrap(headersExpr))) {
      const hdrName = unwrap(headersExpr);
      const before = ctx.runtimeSource.slice(Math.max(0, at - 600), at);
      const setCalls = calls(before, `${escapePattern(hdrName)}\\.set`);
      for (const setCall of setCalls.reverse()) {
        const hdrKey = resolveStringExpression(ctx, setCall.args[0], at)?.toLowerCase();
        if (hdrKey === 'x-make-target') {
          const val = resolveStringExpression(ctx, setCall.args[1], at);
          if (val && MAKE_WRITE_TARGET_VALUE_RE.test(val)) return { state: 'write', value: val };
          if (val && MAKE_READ_TARGET_RE.test(val)) return { state: 'read', value: val };
          return { state: 'unresolved', value: setCall.args[1] };
        }
      }
    }
    return { state: 'unresolved', value: null };
  }
  if (hasObjectSpread(obj)) return { state: 'unresolved', value: null };
  return { state: 'none', value: null };
}

function extractMethodFromOptions(ctx, optionsExpr, at) {
  const obj = resolveObjectExpression(ctx, optionsExpr, at);
  if (!obj) return { state: 'unresolved', value: null };
  const methodExpr = extractObjectProperty(obj, 'method');
  if (!methodExpr) {
    return hasObjectSpread(obj) ? { state: 'unresolved', value: null } : { state: 'default_get', value: 'get' };
  }
  const resolved = resolveStringExpression(ctx, methodExpr, at);
  if (!resolved) return { state: 'unresolved', value: methodExpr };
  return { state: 'resolved', value: resolved.toLowerCase() };
}

function resolveRelativeFile(fromFile, specifier, contexts) {
  if (!specifier.startsWith('.')) return null;
  const raw = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [raw];
  if (/\.(?:js|jsx)$/i.test(raw)) {
    const stem = raw.replace(/\.(?:js|jsx)$/i, '');
    candidates.push(`${stem}.ts`, `${stem}.tsx`, `${stem}.js`, `${stem}.jsx`);
  } else if (/\.mjs$/i.test(raw)) {
    const stem = raw.replace(/\.mjs$/i, '');
    candidates.push(`${stem}.mts`, `${stem}.mjs`);
  } else if (/\.cjs$/i.test(raw)) {
    const stem = raw.replace(/\.cjs$/i, '');
    candidates.push(`${stem}.cts`, `${stem}.cjs`);
  } else {
    for (const suffix of ['.ts', '.tsx', '.js', '.jsx', '.mts', '.mjs', '.cts', '.cjs', '/index.ts', '/index.tsx', '/index.js', '/index.jsx']) {
      candidates.push(raw + suffix);
    }
  }
  for (const candidate of candidates) {
    const found = contexts.find(c => c.resolvedFile === candidate);
    if (found) return found;
  }
  return null;
}

function collectMountedSubRouterPrefixes(contexts) {
  // Maps resolvedFile -> Set<prefix> and local router identifier (per file) -> Set<prefix>
  const byFile = new Map();
  const byFileAndVar = new Map();
  const addPrefix = (targetFile, prefix, varName = null) => {
    if (!byFile.has(targetFile)) byFile.set(targetFile, new Set());
    byFile.get(targetFile).add(prefix);
    if (varName) {
      const key = `${targetFile}::${varName}`;
      if (!byFileAndVar.has(key)) byFileAndVar.set(key, new Set());
      byFileAndVar.get(key).add(prefix);
    }
  };

  for (const ctx of contexts) {
    // Map imported local identifier -> target resolvedFile
    const importedFiles = new Map();
    const importRe = /\bimport\s+([\w$,*{}\s]+?)\s+from\s*(['"])([^'"]+)\2/g;
    for (const match of ctx.stripped.matchAll(importRe)) {
      if (ctx.mask.slice(match.index, match.index + 6) !== 'import') continue;
      if (/^\s*type\b/.test(match[1])) continue;
      const target = resolveRelativeFile(ctx.resolvedFile, match[3], contexts);
      if (!target) continue;
      const clause = match[1].trim();
      const named = clause.match(/\{([^}]+)\}/);
      if (named) {
        for (const item of named[1].split(',')) {
          const clean = item.trim().replace(/^type\s+/, '');
          const parts = clean.split(/\s+as\s+/).map(s => s.trim()).filter(Boolean);
          if (parts.length) importedFiles.set(parts.at(-1), target.resolvedFile);
        }
      }
      const def = clause.replace(/\{[^}]*\}/, '').replace(/,/g, '').trim();
      if (isIdentifier(def)) importedFiles.set(def, target.resolvedFile);
    }

    // Express/Hono: app.use('/prefix', routerOrFactory)
    for (const call of calls(ctx.stripped, `${identifier}(?:\\.${identifier})*\\.use`)) {
      const prefix = resolveStringExpression(ctx, call.args[0], call.index);
      if (!prefix || !prefix.startsWith('/')) continue;
      for (const handlerArg of call.args.slice(1)) {
        const ref = unwrap(handlerArg).match(new RegExp(`^(${identifier})`))?.[1];
        if (!ref) continue;
        if (importedFiles.has(ref)) addPrefix(importedFiles.get(ref), prefix);
        else addPrefix(ctx.resolvedFile, prefix, ref);
      }
    }

    // Fastify: fastify.register(plugin, { prefix: '/records' })
    for (const call of calls(ctx.stripped, `${identifier}(?:\\.${identifier})*\\.register`)) {
      const pluginRef = unwrap(call.args[0] ?? '').match(new RegExp(`^(${identifier})`))?.[1];
      const opts = resolveObjectExpression(ctx, call.args[1], call.index);
      const prefixExpr = opts ? extractObjectProperty(opts, 'prefix') : null;
      const prefix = prefixExpr ? resolveStringExpression(ctx, prefixExpr, call.index) : null;
      if (!pluginRef || !prefix) continue;
      if (importedFiles.has(pluginRef)) addPrefix(importedFiles.get(pluginRef), prefix);
      else addPrefix(ctx.resolvedFile, prefix, pluginRef);
    }
  }
  return { byFile, byFileAndVar };
}

function joinPrefixes(prefix, subPath) {
  const left = normalizePath(prefix);
  const right = normalizePath(subPath);
  if (right === '/') return left || '/';
  return normalizePath(`${left}/${right}`);
}

// Walk exact chained `.post(...)`, `.patch(...)`, `.put(...)`, `.delete(...)`
// right after `router.route(path)` without bleeding across statements.
function walkChainedRouteMethods(stripped, mask, startIndex) {
  const methods = [];
  let cursor = startIndex;
  while (cursor < mask.length) {
    while (cursor < mask.length && /\s/.test(mask[cursor])) cursor++;
    if (mask[cursor] !== '.') break;
    cursor++;
    while (cursor < mask.length && /\s/.test(mask[cursor])) cursor++;
    const nameMatch = mask.slice(cursor).match(new RegExp(`^(${identifier})`));
    if (!nameMatch) break;
    const methodName = nameMatch[1].toLowerCase();
    cursor += nameMatch[0].length;
    while (cursor < mask.length && /\s/.test(mask[cursor])) cursor++;
    if (mask[cursor] === '<') {
      const afterGeneric = skipTypeArguments(stripped, mask, cursor);
      if (afterGeneric < 0) break;
      cursor = afterGeneric;
      while (cursor < mask.length && /\s/.test(mask[cursor])) cursor++;
    }
    if (mask[cursor] !== '(') break;
    const close = closingIndex(stripped, cursor);
    if (close < 0) break;
    methods.push({ name: methodName, index: cursor });
    cursor = close + 1;
  }
  return methods;
}

function collectAliasedMutationImports(ctx) {
  const aliases = new Map();
  const importRe = /\bimport\s+([\w$,*{}\s]+?)\s+from\s*(['"])([^'"]+)\2/g;
  for (const match of ctx.stripped.matchAll(importRe)) {
    if (ctx.mask.slice(match.index, match.index + 6) !== 'import') continue;
    if (/^\s*type\b/.test(match[1])) continue;
    const named = match[1].match(/\{([^}]+)\}/);
    if (!named) continue;
    for (const part of named[1].split(',')) {
      const trimmed = part.trim();
      if (!trimmed || /^type\s+/.test(trimmed)) continue;
      const pieces = trimmed.split(/\s+as\s+/).map(s => s.trim()).filter(Boolean);
      if (pieces.length === 2 && UI_MUTATION_CALL_NAMES.has(pieces[0])) {
        aliases.set(pieces[1], pieces[0]);
      }
    }
  }
  return aliases;
}

export function auditServiceReadOnlySurface(serviceEntries) {
  const contexts = serviceEntries.map(buildFileContext);
  const mounts = collectMountedSubRouterPrefixes(contexts);
  const findings = [];
  const unproven = [];

  for (const ctx of contexts) {
    const { file, resolvedFile, stripped, runtimeSource, mask, runtimeMask, localCollections } = ctx;
    const seen = new Set();
    const recordWrite = (index, kind, detail) => {
      const line = lineOf(stripped, index);
      const key = `W:${line}:${kind}:${detail}`;
      if (seen.has(key)) return;
      seen.add(key);
      findings.push({ file, line, surface: 'service', kind, detail });
    };
    const recordUnproven = (index, kind, detail) => {
      const line = lineOf(stripped, index);
      const key = `U:${line}:${kind}:${detail}`;
      if (seen.has(key)) return;
      seen.add(key);
      unproven.push({ file, line, surface: 'service', kind, detail });
    };

    const filePrefixes = new Set(mounts.byFile.get(resolvedFile) ?? []);
    const verifiedUpstreamTargetSpans = [];

    const checkRoute = (index, method, rawPathExpr, receiverName, argCount) => {
      const resolved = resolveStringExpression(ctx, rawPathExpr, index);
      if (resolved !== null) {
        const cls = classifyBusinessRoute(method, resolved);
        if (cls === 'write') {
          recordWrite(index, 'service_write_route', `${method.toUpperCase()} ${resolved}`);
          return;
        }
        // Check mounted sub-router prefix combinations (for this router var or file)
        const prefixes = new Set([
          ...filePrefixes,
          ...(mounts.byFileAndVar.get(`${resolvedFile}::${receiverName}`) ?? []),
        ]);
        for (const prefix of prefixes) {
          const combined = joinPrefixes(prefix, resolved);
          if (classifyBusinessRoute(method, combined) === 'write') {
            recordWrite(index, 'service_subrouter_write_route', `${method.toUpperCase()} ${combined}`);
            return;
          }
        }
        return;
      }
      // Unresolved route path on an actual route registration (path + handler => argCount >= 2)
      if (argCount >= 2 && ROUTER_RECEIVER.test(receiverName) && !localCollections.has(receiverName)) {
        recordUnproven(index, 'service_route_path_unproven', `${method.toUpperCase()} route on ${receiverName} has unresolved path (${unwrap(rawPathExpr)})`);
      }
    };

    // S1a: Express/Fastify/Hono/Koa shorthand HTTP route registrations
    for (const call of calls(stripped, `${identifier}(?:\\.${identifier})*\\.(?:post|put|patch|delete|del)`)) {
      const parts = call.name.split('.');
      const method = parts.at(-1).toLowerCase();
      const receiver = parts.slice(0, -1).join('.');
      if (localCollections.has(receiver) && call.args.length === 1) continue;
      checkRoute(call.index, method, call.args[0], receiver, call.args.length);
    }

    // S1b: Hono-style `app.on('POST', '/records', handler)` or `app.on(['POST', 'PATCH'], ...)`
    for (const call of calls(stripped, `${identifier}(?:\\.${identifier})*\\.on`)) {
      if (call.args.length < 3) continue;
      const receiver = call.name.split('.').slice(0, -1).join('.');
      const methodArg = unwrap(call.args[0]);
      const methodTokens = [...methodArg.matchAll(/['"`](post|put|patch|delete)['"`]/gi)].map(m => m[1].toLowerCase());
      for (const method of methodTokens) {
        checkRoute(call.index, method, call.args[1], receiver, call.args.length);
      }
    }

    // S1c: Exact chained `router.route(path).post(...)` and Fastify `route({ method, url })`
    for (const call of calls(stripped, `${identifier}(?:\\.${identifier})*\\.route`)) {
      const receiver = call.name.split('.').slice(0, -1).join('.');
      const obj = resolveObjectExpression(ctx, call.args[0], call.index);
      if (obj) {
        const urlExpr = extractObjectProperty(obj, 'url') ?? extractObjectProperty(obj, 'path');
        const methodExpr = extractObjectProperty(obj, 'method');
        if (urlExpr && methodExpr) {
          const methods = [...methodExpr.matchAll(/['"`](post|put|patch|delete)['"`]/gi)].map(m => m[1].toLowerCase());
          for (const method of methods) {
            checkRoute(call.index, method, urlExpr, receiver, 2);
          }
        }
        continue;
      }
      const chained = walkChainedRouteMethods(stripped, mask, call.end);
      for (const item of chained) {
        if (['post', 'put', 'patch', 'delete', 'del'].includes(item.name)) {
          checkRoute(item.index, item.name, call.args[0], receiver, 2);
        }
      }
    }

    // S1d: Declarative route config objects `{ method: 'POST', path|url: '...' }`
    for (const match of runtimeSource.matchAll(/\{[^{}]{0,320}\bmethod\s*:\s*(['"`])(POST|PUT|PATCH|DELETE)\1[^{}]{0,320}\}/gi)) {
      const obj = match[0];
      const urlExpr = extractObjectProperty(obj, 'url') ?? extractObjectProperty(obj, 'path');
      if (!urlExpr) continue;
      const resolvedUrl = resolveStringExpression(ctx, urlExpr, match.index);
      if (resolvedUrl && isBusinessRecordWritePath(match[2], resolvedUrl)) {
        recordWrite(match.index, 'service_write_route', `${match[2].toUpperCase()} ${resolvedUrl}`);
      }
    }

    // S1e: Raw Node HTTP method dispatch (`req.method === 'POST' && req.url === '/records'`)
    for (const match of runtimeSource.matchAll(/\b(?:req|request)\s*\.\s*method\s*===?\s*(['"`])(POST|PUT|PATCH|DELETE)\1/gi)) {
      const method = match[2].toLowerCase();
      const windowEnd = Math.min(runtimeSource.length, match.index + 320);
      const snippet = runtimeSource.slice(Math.max(0, match.index - 80), windowEnd);
      const pathLiterals = [...snippet.matchAll(/(['"`])(\/[^'"`\s]+)\1/g)].map(m => m[2]);
      if (pathLiterals.some(p => isBusinessRecordWritePath(method, p))) {
        const hit = pathLiterals.find(p => isBusinessRecordWritePath(method, p));
        recordWrite(match.index, 'service_raw_http_write_route', `raw HTTP ${method.toUpperCase()} ${hit}`);
      } else if (pathLiterals.length === 0 || !pathLiterals.every(p => classifyBusinessRoute(method, p) === 'read_safe')) {
        // Only flag if this file isn't exclusively handling Agent/Auth proxying
        if (!/createMakeAgentProxyMiddleware|authProxy|\/auth\/|\/oauth\/|\/agent\/v1/.test(snippet)) {
          recordUnproven(match.index, 'service_raw_http_method_unproven', `raw HTTP ${method.toUpperCase()} handler path could not be statically proved read-only`);
        }
      }
    }

    // S2: Call-level upstream Make Gateway / fetch / axios binding
    for (const call of calls(runtimeSource, `(?:${identifier}\\.)*(?:requestJson|fetchRaw|fetch|request|axios|callMakeApi)`)) {
      let urlExpr = call.args[0] ?? '';
      let optsExpr = call.args[1] ?? '';
      // Gateway wrappers commonly take `(context, path, options)`
      if (call.args.length >= 3 && !resolveStringExpression(ctx, urlExpr, call.index) && resolveStringExpression(ctx, call.args[1], call.index) !== null) {
        urlExpr = call.args[1];
        optsExpr = call.args[2];
      } else if (call.args.length >= 3 && isIdentifier(unwrap(call.args[0])) && !unwrap(call.args[0]).startsWith('{')) {
        // e.g. `gateway.fetchRaw(ctx, DATA_PATH, { target: 'MakeService.CreateResource' })`
        const secondIsObj = Boolean(resolveObjectExpression(ctx, call.args[1], call.index));
        if (!secondIsObj) {
          urlExpr = call.args[1];
          optsExpr = call.args[2];
        }
      } else if (resolveObjectExpression(ctx, call.args[0], call.index)) {
        const cfgObj = resolveObjectExpression(ctx, call.args[0], call.index);
        urlExpr = extractObjectProperty(cfgObj, 'url') ?? extractObjectProperty(cfgObj, 'path') ?? '';
        optsExpr = call.args[0];
      }

      const resolvedUrl = resolveStringExpression(ctx, urlExpr, call.index);
      const target = extractTargetFromOptions(ctx, optsExpr, call.index);
      const httpMethod = extractMethodFromOptions(ctx, optsExpr, call.index);
      const receiver = call.name.split('.').slice(0, -1).join('.');

      // Assistant repository calls (`assistant.request(...)`) are dedicated to `/agent/v1`
      if (/(?:^|\.)assistant$/i.test(receiver)) {
        verifiedUpstreamTargetSpans.push([call.index, call.end]);
        continue;
      }

      if (resolvedUrl !== null) {
        const upstreamKind = classifyUpstreamMakePath(resolvedUrl);
        if (upstreamKind === 'agent') {
          verifiedUpstreamTargetSpans.push([call.index, call.end]);
          continue;
        }
        if (upstreamKind === 'preset') {
          if (target.state === 'write' && target.value === 'MakeService.UpdateResource') {
            verifiedUpstreamTargetSpans.push([call.index, call.end]);
            continue;
          }
          if (target.state === 'read' || target.state === 'none') {
            verifiedUpstreamTargetSpans.push([call.index, call.end]);
            continue;
          }
          if (target.state === 'write') {
            recordWrite(call.index, 'service_preset_invalid_write_target', `unexpected write target ${target.value} on ${resolvedUrl}`);
            continue;
          }
          recordUnproven(call.index, 'service_preset_target_unproven', `unresolved target on ${resolvedUrl}`);
          continue;
        }
        if (upstreamKind === 'read_only_upstream') {
          if (target.state === 'write') {
            recordWrite(call.index, 'service_make_write_target', `upstream write target ${target.value} on ${resolvedUrl}`);
          } else {
            verifiedUpstreamTargetSpans.push([call.index, call.end]);
          }
          continue;
        }
        if (upstreamKind === 'workflow_submit') {
          recordWrite(call.index, 'service_workflow_write_call', `Workflow record submission ${resolvedUrl}`);
          continue;
        }
        if (upstreamKind === 'data_record' || upstreamKind === 'workflow_mixed') {
          if (target.state === 'write') {
            recordWrite(call.index, 'service_make_write_target', `upstream write target ${target.value} on ${resolvedUrl}`);
            verifiedUpstreamTargetSpans.push([call.index, call.end]);
          } else if (httpMethod.state === 'resolved' && ['put', 'patch', 'delete'].includes(httpMethod.value)) {
            recordWrite(call.index, 'service_data_write_method', `upstream ${httpMethod.value.toUpperCase()} on ${resolvedUrl}`);
            verifiedUpstreamTargetSpans.push([call.index, call.end]);
          } else if (target.state === 'read') {
            verifiedUpstreamTargetSpans.push([call.index, call.end]);
          } else {
            recordUnproven(call.index, 'service_upstream_target_unproven', `unresolved Make target/method for ${resolvedUrl}`);
          }
          continue;
        }
        // Any business-record HTTP URL called directly
        if (httpMethod.state === 'resolved' && isBusinessRecordWritePath(httpMethod.value, resolvedUrl)) {
          recordWrite(call.index, 'service_write_route', `${httpMethod.value.toUpperCase()} ${resolvedUrl}`);
        }
      } else {
        // Unresolved URL in an upstream gateway/HTTP call:
        if (target.state === 'write') {
          recordWrite(call.index, 'service_make_write_target', `upstream write target ${target.value} with unresolved URL (${unwrap(urlExpr)})`);
          verifiedUpstreamTargetSpans.push([call.index, call.end]);
        } else if (httpMethod.state === 'resolved' && ['put', 'patch', 'delete'].includes(httpMethod.value) && !/authProxy/i.test(file)) {
          recordUnproven(call.index, 'service_upstream_url_unproven', `HTTP ${httpMethod.value.toUpperCase()} call ${call.name}() has unresolved URL`);
        }
      }
    }

    // Track `createMakeAgentProxyMiddleware(...)` call spans so official Agent proxy config is never flagged
    for (const call of calls(runtimeSource, 'createMakeAgentProxyMiddleware')) {
      verifiedUpstreamTargetSpans.push([call.index, call.end]);
    }

    // S2b: Residual standalone `MakeService.(Create|Update|Delete|Batch...)Resource` literals outside proven Agent/Preset calls
    for (const match of runtimeSource.matchAll(MAKE_WRITE_TARGET_RE)) {
      const idx = match.index;
      if (verifiedUpstreamTargetSpans.some(([start, end]) => idx >= start && idx <= end)) continue;
      recordWrite(idx, 'service_make_write_target', `upstream write target ${match[2]}`);
    }

    // S3: Service record/file repository write calls + aliased mutation imports
    const aliases = collectAliasedMutationImports(ctx);
    for (const call of calls(runtimeSource, `${identifier}(?:\\.${identifier})*`)) {
      if (/\b(?:function|async)\s*$/.test(runtimeSource.slice(Math.max(0, call.index - 16), call.index))) continue;
      const parts = call.name.split('.');
      const method = parts.at(-1);
      const receiver = parts.slice(0, -1).join('.');
      if (receiver) {
        if (localCollections.has(receiver)) continue;
        if (SERVICE_REPO_RECEIVER.test(receiver) && SERVICE_REPO_WRITE_NAMES.has(method)) {
          // Guard against single-arg Map/Set `.delete(key)` on variables typed as Map/Set elsewhere
          if (method === 'delete' && call.args.length === 1 && !/record/i.test(call.args[0])) continue;
          recordWrite(call.index, 'service_record_write_call', `record write call ${call.name}()`);
        } else if (UI_MUTATION_CALL_NAMES.has(method) && !localCollections.has(receiver)) {
          recordWrite(call.index, 'service_record_write_call', `record write call ${call.name}()`);
        }
      } else if (UI_MUTATION_CALL_NAMES.has(method) || aliases.has(method)) {
        recordWrite(call.index, 'service_record_write_call', `record write call ${call.name}()`);
      }
    }
  }

  return { findings, unproven };
}

function scanJsxWriteSurfaces(ctx) {
  const { stripped, mask } = ctx;
  const writes = [];
  const unprovens = [];

  for (const match of mask.matchAll(new RegExp(`<(${identifier}(?:\\.${identifier})*)`, 'g'))) {
    const tagName = match[1];
    let index = match.index + match[0].length;
    // Skip TypeScript generic arguments on JSX tags: `<CanvasTable<Order> ... />`
    if (mask[index] === '<') {
      const afterGeneric = skipTypeArguments(stripped, mask, index);
      if (afterGeneric >= 0) index = afterGeneric;
    }
    if (index < mask.length && !/[\s/>]/.test(mask[index])) continue;

    while (index < mask.length && mask[index] !== '>') {
      if (mask[index] === '{') {
        const end = closingIndex(stripped, index);
        if (end < 0) break;
        const spreadInner = stripped.slice(index + 1, end).trim();
        if (spreadInner.startsWith('...')) {
          const spreadExpr = spreadInner.slice(3).trim();
          const spreadObj = resolveObjectExpression(ctx, spreadExpr, index);
          if (spreadObj) {
            const propNames = [
              ...ALWAYS_RECORD_JSX_WRITE_PROPS,
              ...(NON_RECORD_UI_COMPONENT.test(tagName) ? [] : [...GENERIC_JSX_WRITE_PROPS]),
            ];
            for (const prop of propNames) {
              const propVal = extractObjectProperty(spreadObj, prop);
              if (propVal && !['undefined', 'null', 'false'].includes(unwrap(propVal))) {
                writes.push({ index, detail: `<${tagName} {...${spreadExpr}}> contains ${prop}` });
              }
            }
            const editApply = extractObjectProperty(spreadObj, 'editApplyMode');
            if (editApply && /['"`](?:auto|controlled)['"`]/.test(editApply)) {
              writes.push({ index, detail: `<${tagName} {...${spreadExpr}}> enables editApplyMode` });
            }
          } else if (RECORD_TABLE_SURFACE.test(tagName)) {
            unprovens.push({ index, detail: `<${tagName} {...${spreadExpr}}> has unresolved spread props on record surface` });
          }
        }
        index = end + 1;
        continue;
      }

      const attr = mask.slice(index).match(new RegExp(`^(${identifier})\\s*=\\s*`));
      if (attr) {
        const attrName = attr[1];
        const valueStart = index + attr[0].length;
        let valueEnd = valueStart;
        let rawVal = '';
        if (mask[valueStart] === '{') {
          const close = closingIndex(stripped, valueStart);
          if (close < 0) break;
          rawVal = stripped.slice(valueStart + 1, close);
          valueEnd = close + 1;
        } else if (stripped[valueStart] === '"' || stripped[valueStart] === "'") {
          const quote = stripped[valueStart];
          const close = stripped.indexOf(quote, valueStart + 1);
          if (close < 0) break;
          rawVal = stripped.slice(valueStart, close + 1);
          valueEnd = close + 1;
        } else {
          index++;
          continue;
        }

        const expr = unwrap(rawVal);
        const isDisabled = !expr || ['undefined', 'null', 'false'].includes(expr);
        if (!isDisabled) {
          if (ALWAYS_RECORD_JSX_WRITE_PROPS.has(attrName)) {
            writes.push({ index, detail: `<${tagName} ${attrName}={...}>` });
          } else if (GENERIC_JSX_WRITE_PROPS.has(attrName) && !NON_RECORD_UI_COMPONENT.test(tagName)) {
            writes.push({ index, detail: `<${tagName} ${attrName}={...}>` });
          } else if (attrName === 'editApplyMode' && /['"`](?:auto|controlled)['"`]/.test(expr)) {
            writes.push({ index, detail: `<${tagName} editApplyMode=${expr}>` });
          }
        }
        index = valueEnd;
        continue;
      }
      index++;
    }
  }
  return { writes, unprovens };
}

function isTypeOnlyImportClause(importClause) {
  const clause = importClause.trim();
  if (/^type\b/.test(clause)) return true;
  const named = clause.match(/^\{([^}]+)\}$/);
  if (!named) return false;
  const items = named[1].split(',').map(s => s.trim()).filter(Boolean);
  return items.length > 0 && items.every(item => /^type\s+/.test(item));
}

export function auditUiReadOnlySurface(uiEntries) {
  const contexts = uiEntries.map(buildFileContext);
  const findings = [];
  const unproven = [];

  for (const ctx of contexts) {
    const { file, stripped, runtimeSource, mask, localCollections } = ctx;
    const seen = new Set();
    const recordWrite = (index, kind, detail) => {
      const line = lineOf(stripped, index);
      const key = `W:${line}:${kind}:${detail}`;
      if (seen.has(key)) return;
      seen.add(key);
      findings.push({ file, line, surface: 'ui', kind, detail });
    };
    const recordUnproven = (index, kind, detail) => {
      const line = lineOf(stripped, index);
      const key = `U:${line}:${kind}:${detail}`;
      if (seen.has(key)) return;
      seen.add(key);
      unproven.push({ file, line, surface: 'ui', kind, detail });
    };

    const aliases = collectAliasedMutationImports(ctx);

    // U1: Recognized record mutation calls (bare, dotted, generic, or imported under alias)
    const callNames = [...UI_MUTATION_CALL_NAMES, ...aliases.keys()];
    const callNamesPattern = `(?:${identifier}\\.)*(?:${callNames.map(escapePattern).join('|')})`;
    for (const call of calls(runtimeSource, callNamesPattern)) {
      if (/\bfunction\s*$/.test(runtimeSource.slice(Math.max(0, call.index - 16), call.index))) continue;
      const parts = call.name.split('.');
      const receiver = parts.slice(0, -1).join('.');
      if (receiver && localCollections.has(receiver)) continue;
      const tail = parts.at(-1);
      const aliasInfo = aliases.has(tail) ? ` (alias of ${aliases.get(tail)})` : '';
      recordWrite(call.index, 'ui_record_write_call', `record mutation call ${call.name}()${aliasInfo}`);
    }

    // U2a: Shorthand HTTP client mutation calls (`auth.api.post<Order>(...)`, `api.patch(...)`, etc.)
    for (const call of calls(stripped, `(?:${identifier}\\.)*(?:post|put|patch|delete|del)`)) {
      const parts = call.name.split('.');
      const method = parts.at(-1).toLowerCase();
      const receiver = parts.slice(0, -1).join('.');
      if (localCollections.has(receiver)) continue;
      const url = resolveStringExpression(ctx, call.args[0], call.index);
      if (url !== null) {
        const upstreamKind = classifyUpstreamMakePath(url);
        if (upstreamKind === 'data_record' || upstreamKind === 'workflow_submit' || upstreamKind === 'workflow_mixed') {
          const target = extractTargetFromOptions(ctx, call.args[2] ?? call.args[1], call.index);
          if (upstreamKind === 'workflow_submit' || target.state === 'write' || ['put', 'patch', 'delete', 'del'].includes(method)) {
            recordWrite(call.index, 'ui_direct_make_write_call', `${method.toUpperCase()} ${url}`);
          } else if (target.state !== 'read') {
            recordUnproven(call.index, 'ui_direct_make_call_unproven', `${method.toUpperCase()} ${url} has unresolved Make target`);
          }
        } else if (isBusinessRecordWritePath(method, url)) {
          recordWrite(call.index, 'ui_http_write_call', `${method.toUpperCase()} ${url}`);
        }
      } else if (HTTP_CLIENT_RECEIVER.test(receiver)) {
        // Avoid false UNPROVEN on single-arg Map/Set `.delete(key)` if someone named a Map `client`
        if (method === 'delete' && call.args.length === 1 && !/\/|url|path|endpoint/i.test(call.args[0] ?? '')) continue;
        recordUnproven(call.index, 'ui_http_url_unproven', `${call.name}() has unresolved URL (${unwrap(call.args[0] ?? '')})`);
      }
    }

    // U2b: `fetch`, `request`, `axios` calls (supporting local options object & direct Make Data calls)
    for (const call of calls(stripped, `(?:${identifier}\\.)*(?:fetch|request|axios)`)) {
      const arg0Obj = resolveObjectExpression(ctx, call.args[0], call.index);
      const urlExpr = arg0Obj ? (extractObjectProperty(arg0Obj, 'url') ?? extractObjectProperty(arg0Obj, 'path') ?? '') : (call.args[0] ?? '');
      const optsExpr = arg0Obj ? call.args[0] : (call.args[1] ?? '');
      const url = resolveStringExpression(ctx, urlExpr, call.index);
      const method = extractMethodFromOptions(ctx, optsExpr, call.index);
      const target = extractTargetFromOptions(ctx, optsExpr, call.index);

      if (url !== null) {
        const upstreamKind = classifyUpstreamMakePath(url);
        if (upstreamKind === 'data_record' || upstreamKind === 'workflow_submit' || upstreamKind === 'workflow_mixed') {
          if (upstreamKind === 'workflow_submit' || target.state === 'write' || (method.state === 'resolved' && ['put', 'patch', 'delete'].includes(method.value))) {
            recordWrite(call.index, 'ui_direct_make_write_call', `${(method.value ?? 'POST').toUpperCase()} ${url}`);
          } else if (target.state !== 'read') {
            recordUnproven(call.index, 'ui_direct_make_call_unproven', `${call.name}(${url}) has unresolved Make target/options`);
          }
          continue;
        }
        if (method.state === 'resolved' && isBusinessRecordWritePath(method.value, url)) {
          recordWrite(call.index, 'ui_http_write_call', `${method.value.toUpperCase()} ${url}`);
        } else if (method.state === 'unresolved' && isBusinessRecordWritePath('post', url)) {
          recordUnproven(call.index, 'ui_http_method_unproven', `${call.name}(${url}) has unresolved request options/method`);
        }
      } else if (target.state === 'write') {
        recordWrite(call.index, 'ui_direct_make_write_call', `${call.name}() passes write target ${target.value}`);
      } else if (method.state === 'resolved' && ['post', 'put', 'patch', 'delete'].includes(method.value)) {
        recordUnproven(call.index, 'ui_http_url_unproven', `${call.name}() ${method.value.toUpperCase()} has unresolved URL`);
      }
    }

    // U3: Rendered JSX record write props & spreads (supports `<CanvasTable<Order> ...>`)
    const jsx = scanJsxWriteSurfaces(ctx);
    for (const hit of jsx.writes) recordWrite(hit.index, 'ui_jsx_write_prop', hit.detail);
    for (const hit of jsx.unprovens) recordUnproven(hit.index, 'ui_jsx_spread_unproven', hit.detail);

    // U4: CanvasTable editing contract signals (`edit:end`, `editType: 'input'|'custom'`, `customEdit`, `setCellData`/`setRowData`)
    for (const call of calls(stripped, `(?:${identifier}\\.)*(?:on|addEventListener)`)) {
      const evt = resolveStringExpression(ctx, call.args[0], call.index);
      if (evt === 'edit:end') {
        recordWrite(call.index, 'ui_canvas_edit_event', 'CanvasTable edit:end event listener');
      }
    }
    for (const match of runtimeSource.matchAll(/\beditType\s*:\s*(['"`])(input|custom)\1/g)) {
      recordWrite(match.index, 'ui_canvas_edit_column', `CanvasTable editable column editType: '${match[2]}'`);
    }
    for (const match of runtimeSource.matchAll(/\beditApplyMode\s*:\s*(['"`])(auto|controlled)\1/g)) {
      recordWrite(match.index, 'ui_canvas_edit_mode', `CanvasTable editApplyMode: '${match[2]}'`);
    }
    for (const match of runtimeSource.matchAll(/\bcustomEdit\s*(?::\s*[^,\n}]+|\([^)]*\)\s*\{)/g)) {
      if (!/\bcustomEdit\s*:\s*(?:undefined|null|false)\b/.test(match[0])) {
        recordWrite(match.index, 'ui_canvas_custom_edit', 'CanvasTable customEdit handler');
      }
    }
    for (const call of calls(runtimeSource, `(?:${identifier}\\.)*(?:setCellData|setRowData)`)) {
      recordWrite(call.index, 'ui_canvas_cell_write', `CanvasTable ${call.name}() mutation`);
    }

    // U5: Static & dynamic runtime imports of `@qfei-design/make-app-actions`
    const staticActionImports = /\bimport\s+([\w$,*{}\s]+?)\s+from\s*(['"])@qfei-design\/make-app-actions(?:\/[^'"]*)?\2/g;
    for (const match of stripped.matchAll(staticActionImports)) {
      if (mask.slice(match.index, match.index + 6) !== 'import') continue;
      if (isTypeOnlyImportClause(match[1])) continue;
      recordWrite(match.index, 'ui_actions_package_imported', 'runtime import of @qfei-design/make-app-actions');
    }
    for (const call of calls(stripped, 'import')) {
      const spec = resolveStringExpression(ctx, call.args[0], call.index);
      if (spec && /^@qfei-design\/make-app-actions(?:\/|$)/.test(spec)) {
        recordWrite(call.index, 'ui_actions_package_imported', `dynamic import of ${spec}`);
      }
    }
  }

  return { findings, unproven };
}

export function auditReadOnlyWriteSurface(uiEntries, serviceEntries) {
  const ui = auditUiReadOnlySurface(uiEntries);
  const service = auditServiceReadOnlySurface(serviceEntries);
  const findings = [...ui.findings, ...service.findings];
  const unproven = [...ui.unproven, ...service.unproven];
  const status = findings.length > 0
    ? 'WRITE_FOUND'
    : unproven.length > 0
      ? 'UNPROVEN'
      : 'VERIFIED_READ_ONLY';
  return {
    status,
    verifiedReadOnly: status === 'VERIFIED_READ_ONLY',
    uiFindings: ui.findings,
    serviceFindings: service.findings,
    uiUnproven: ui.unproven,
    serviceUnproven: service.unproven,
    findings,
    unproven,
  };
}
