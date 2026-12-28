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
  expressionEnd,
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

const NON_RECORD_UI_COMPONENT = /^(?:Filter|Preset|Tag|Chip|Badge|Pill|Search|Sort|Group|Column|View|Tab|Notification|Toast|Assistant|Chat|Session|Message|Breadcrumb|Alert|Banner|Image|Photo|Avatar|Media|Thumbnail|Preview|UploadPreview|FilePreview|AttachmentPreview)/i;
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

function isSingleQuotedLiteral(value) {
  if (value.length < 2) return false;
  const quote = value[0];
  if ((quote !== "'" && quote !== '"') || value[value.length - 1] !== quote) return false;
  for (let i = 1; i < value.length - 1; i++) {
    if (value[i] === '\\') { i++; continue; }
    if (value[i] === quote) return false;
  }
  return true;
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

// Mask compile-time TypeScript `type`, `interface`, parameter type annotations
// (including arrow function parameters), and variable type annotations containing
// `import(...)` or `MakeService.*` while preserving exact offsets and newlines.
export function maskTypeDeclarations(stripped, file) {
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

  // 3. Function, method, AND arrow parameter type annotations:
  //    - `function request(target: 'MakeService.GetResource' | 'MakeService.CreateResource') {}`
  //    - `const f = (t: 'MakeService.GetResource' | 'MakeService.CreateResource') => {}`
  for (let i = 0; i < code.length; i++) {
    if (code[i] !== '(') continue;
    const before = code.slice(Math.max(0, i - 24), i);
    if (/\b(?:if|while|for|switch|catch|return|throw)\s*$/.test(before)) continue;
    const close = closingIndex(stripped, i);
    if (close < 0) continue;
    const afterClose = code.slice(close + 1, Math.min(code.length, close + 160));
    const isArrowParams = /^\s*(?:=>|:\s*[^;={\n]{1,120}=>)/.test(afterClose);
    const isDeclParams = /\b(?:function(?:\s+[A-Za-z_$][\w$]*)?|[A-Za-z_$][\w$]*)\s*(?:<[^>\n]*>\s*)?$/.test(before)
      && /^\s*(?:\{|:\s*[^;={\n]{1,120}\{)/.test(afterClose);
    if (!isArrowParams && !isDeclParams) continue;
    let p = i + 1;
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

  // 4. Variable type annotations containing `import(...)` or `MakeService.*` literals:
  //    e.g. `const x: import('@qfei-design/make-app-actions').Props = ...`
  for (const match of code.matchAll(new RegExp(`\\b(?:const|let|var)\\s+(${identifier})\\s*:`, 'g'))) {
    const colon = match.index + match[0].length - 1;
    let cursor = colon + 1;
    let depth = 0;
    let foundEq = false;
    while (cursor < code.length) {
      const ch = code[cursor];
      if ('([{<'.includes(ch)) depth++;
      else if (')]}'.includes(ch)) depth = Math.max(0, depth - 1);
      else if (ch === '>' && code[cursor - 1] !== '=') depth = Math.max(0, depth - 1);
      else if (depth === 0 && ch === '=' && code[cursor + 1] !== '>' && code[cursor + 1] !== '=') {
        foundEq = true;
        break;
      } else if (depth === 0 && ch === ';') {
        break;
      }
      cursor++;
    }
    if (foundEq) {
      const rawType = stripped.slice(colon, cursor);
      if (/\bimport\s*\(|MakeService\./.test(rawType)) blank(colon, cursor);
    }
  }

  return chars.join('');
}

function extractParamNames(paramListText) {
  const names = new Set();
  const literalUnions = new Map();
  for (const raw of splitTopLevel(paramListText, ',')) {
    const trimmed = raw.trim().replace(/^\.\.\./, '').replace(/^(?:public|private|protected|readonly)\s+/g, '');
    if (!trimmed) continue;
    const eqIdx = splitTopLevel(trimmed, '=')[0].trim();
    // Handle destructured object/array params `{ a, b: alias }` or simple `name: Type`
    if (eqIdx.startsWith('{') || eqIdx.startsWith('[')) {
      const inner = eqIdx.replace(/:\s*[\s\S]+$/, '');
      for (const idMatch of inner.matchAll(new RegExp(`\\b(${identifier})\\b`, 'g'))) {
        names.add(idMatch[1]);
      }
      continue;
    }
    const colonParts = splitTopLevel(eqIdx, ':');
    const name = colonParts[0].trim().replace(/\?$/, '');
    if (isIdentifier(name)) {
      names.add(name);
      if (colonParts.length >= 2) {
        const typeStr = colonParts.slice(1).join(':').trim();
        const unionParts = splitTopLevel(typeStr, '|').map(s => s.trim()).filter(Boolean);
        if (unionParts.length > 0 && unionParts.every(isSingleQuotedLiteral)) {
          literalUnions.set(name, unionParts.map(s => s.slice(1, -1)));
        }
      }
    }
  }
  return { names, literalUnions };
}

// Skip an optional `: ReturnType` annotation (balanced across `<...>`, `{...}`, `(...)`, `[...]`)
// right after a parameter list `)` and return the index of the function/method body's `{` (or -1).
function findBodyBraceAfterParams(source, mask, afterCloseParen) {
  let cursor = afterCloseParen;
  while (cursor < mask.length && /\s/.test(mask[cursor])) cursor++;
  if (mask[cursor] === '{') return cursor;
  if (mask[cursor] !== ':') return -1;
  cursor++;
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let angleDepth = 0;
  while (cursor < mask.length) {
    const ch = mask[cursor];
    if (ch === '(') parenDepth++;
    else if (ch === ')') { if (--parenDepth < 0) return -1; }
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') { if (--bracketDepth < 0) return -1; }
    else if (ch === '<' && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) angleDepth++;
    else if (ch === '>' && mask[cursor - 1] !== '=' && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0 && angleDepth > 0) angleDepth--;
    else if (ch === '{') {
      if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0 && angleDepth === 0) return cursor;
      braceDepth++;
    } else if (ch === '}') {
      if (braceDepth === 0) return -1;
      braceDepth--;
    } else if (ch === ';' && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0 && angleDepth === 0) {
      return -1;
    }
    cursor++;
  }
  return -1;
}

function isMethodOrFunctionDeclaration(source, mask, call) {
  const before = mask.slice(Math.max(0, call.index - 24), call.index);
  if (/\b(?:function|async)\s+$/.test(before) && !/[=(,:?&|]\s*async\s+$/.test(before)) {
    // e.g. `async fetchRaw(...) {` or `function request(...) {`
    if (findBodyBraceAfterParams(source, mask, call.end) >= 0) return true;
  }
  // Class or object shorthand method: `request(a, b): Promise<Response> {`
  if (!call.name.includes('.') && findBodyBraceAfterParams(source, mask, call.end) >= 0) {
    return true;
  }
  return false;
}

function collectParamScopes(stripped, mask) {
  const scopes = [];
  // 1. Parenthesized parameter lists followed by `=>` or `{` (functions, methods, arrows)
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] !== '(') continue;
    const before = mask.slice(Math.max(0, i - 48), i);
    if (/\b(?:if|while|for|switch|return|throw|new)\s*$/.test(before)) continue;
    const close = closingIndex(stripped, i);
    if (close < 0) continue;
    const tail = mask.slice(close + 1);
    let bodyStart = -1;
    let bodyEnd = -1;
    let fnName = null;
    const fnHeader = before.match(new RegExp(`(?:\\bfunction\\s+)?(${identifier})\\s*(?:<[^>\n]*>\\s*)?$`));
    if (fnHeader && !/^(?:return|throw|await|typeof|void|delete|case|else)$/.test(fnHeader[1])) {
      fnName = fnHeader[1];
    }
    const arrowMatch = tail.match(/^\s*(?::\s*[^;={\n]{1,120})?=>\s*/);
    if (arrowMatch) {
      const afterArrow = close + 1 + arrowMatch[0].length;
      if (mask[afterArrow] === '{') {
        const end = closingIndex(stripped, afterArrow);
        if (end >= 0) { bodyStart = afterArrow; bodyEnd = end + 1; }
      } else {
        bodyStart = afterArrow;
        bodyEnd = expressionEnd(stripped, mask, afterArrow);
      }
    } else if (/\bcatch\s*$/.test(before) || fnName || /\bfunction\s*$/.test(before)) {
      const openBrace = findBodyBraceAfterParams(stripped, mask, close + 1);
      if (openBrace >= 0) {
        const end = closingIndex(stripped, openBrace);
        if (end >= 0) { bodyStart = openBrace; bodyEnd = end + 1; }
      }
    }
    if (bodyStart >= 0 && bodyEnd > bodyStart) {
      const { names, literalUnions } = extractParamNames(stripped.slice(i + 1, close));
      if (names.size > 0 || fnName) {
        scopes.push({ headerStart: i, bodyStart, bodyEnd, params: names, literalUnions, fnName });
      }
    }
  }
  // 2. Single-identifier arrow parameters: `x => ...`
  for (const match of mask.matchAll(new RegExp(`\\b(${identifier})\\s*=>\\s*`, 'g'))) {
    const paramName = match[1];
    const afterArrow = match.index + match[0].length;
    let bodyStart = afterArrow;
    let bodyEnd = -1;
    if (mask[afterArrow] === '{') {
      const end = closingIndex(stripped, afterArrow);
      if (end >= 0) bodyEnd = end + 1;
    } else {
      bodyEnd = expressionEnd(stripped, mask, afterArrow);
    }
    if (bodyEnd > bodyStart) {
      scopes.push({
        headerStart: match.index,
        bodyStart,
        bodyEnd,
        params: new Set([paramName]),
        literalUnions: new Map(),
        fnName: null,
      });
    }
  }
  return scopes;
}

function collectAllDeclarations(source, mask) {
  const results = [];
  for (const match of mask.matchAll(new RegExp(`\\b(const|let|var)\\s+(${identifier})\\b`, 'g'))) {
    let cursor = match.index + match[0].length;
    while (cursor < mask.length && /\s/.test(mask[cursor])) cursor++;
    if (mask[cursor] === ':') {
      cursor++;
      let depth = 0;
      let foundEq = false;
      while (cursor < mask.length) {
        const ch = mask[cursor];
        if ('([{<'.includes(ch)) depth++;
        else if (')]}'.includes(ch)) depth = Math.max(0, depth - 1);
        else if (ch === '>' && mask[cursor - 1] !== '=') depth = Math.max(0, depth - 1);
        else if (depth === 0 && ch === '=' && mask[cursor + 1] !== '>' && mask[cursor + 1] !== '=') {
          foundEq = true;
          break;
        } else if (depth === 0 && ch === ';') {
          break;
        }
        cursor++;
      }
      if (!foundEq) continue;
    }
    if (mask[cursor] !== '=' || mask[cursor + 1] === '=' || mask[cursor + 1] === '>') continue;
    let start = cursor + 1;
    while (start < source.length && /[ \t]/.test(source[start])) start++;
    const end = expressionEnd(source, mask, start);
    results.push({
      kind: match[1],
      name: match[2],
      expression: source.slice(start, end).trim(),
      index: match.index,
      end,
    });
  }
  return results;
}

function buildFileContext(entry) {
  const stripped = stripComments(entry.source);
  const runtimeSource = maskTypeDeclarations(stripped, entry.file);
  const mask = codeMask(stripped);
  const runtimeMask = codeMask(runtimeSource);
  const decls = collectAllDeclarations(stripped, mask);
  const paramScopes = collectParamScopes(stripped, mask);
  return {
    file: entry.file,
    resolvedFile: path.resolve(entry.file),
    source: entry.source,
    stripped,
    runtimeSource,
    mask,
    runtimeMask,
    decls,
    paramScopes,
  };
}

function isVariableReassigned(ctx, name, afterDeclEnd, at) {
  if (afterDeclEnd >= at) return false;
  const slice = ctx.mask.slice(afterDeclEnd, at);
  return new RegExp(`(?<![.\\w$])${escapePattern(name)}\\s*(?:=(?!=|>)|[+?&|*/-]=)`).test(slice);
}

function isShadowedByParamAt(ctx, name, declIndex, at) {
  return ctx.paramScopes.some(scope =>
    scope.headerStart > declIndex
    && scope.bodyStart <= at
    && at < scope.bodyEnd
    && scope.params.has(name));
}

function visibleDeclaration(ctx, name, at) {
  const scope = scopeAt(ctx.mask, at);
  const decl = ctx.decls
    .filter(item => item.name === name && item.end <= at && containsScope(scopeAt(ctx.mask, item.index), scope))
    .at(-1) ?? null;
  if (!decl) return null;
  if (isShadowedByParamAt(ctx, name, decl.index, at)) return null;
  if (decl.kind !== 'const' && isVariableReassigned(ctx, name, decl.end, at)) return null;
  return decl;
}

function paramLiteralUnionAt(ctx, name, at) {
  const match = ctx.paramScopes
    .filter(scope => scope.bodyStart <= at && at < scope.bodyEnd && scope.literalUnions.has(name))
    .at(-1);
  return match ? match.literalUnions.get(name) : null;
}

function isLocalCollectionAt(ctx, name, at) {
  if (!isIdentifier(name)) return false;
  const decl = visibleDeclaration(ctx, name, at);
  if (!decl) return false;
  return /^new\s+(?:Map|Set|WeakMap|WeakSet|Headers|URLSearchParams)\b/.test(unwrap(decl.expression));
}

function resolveStringExpressionWithDecl(ctx, rawExpression, at, depth = 0) {
  if (depth > 8) return { value: null, decl: null };
  const value = stripTypeAssertion(rawExpression ?? '');
  if (!value) return { value: null, decl: null };

  // Split top-level `+` concatenation BEFORE checking outer quotes so
  // `'/api/make/app' + '/entities/order/records'` is not mistaken for one literal.
  const parts = splitTopLevel(value, '+');
  if (parts.length > 1) {
    let anyResolved = false;
    const segments = parts.map(part => {
      const resolved = resolveStringExpressionWithDecl(ctx, part, at, depth + 1).value;
      if (resolved !== null) {
        anyResolved = true;
        return resolved;
      }
      return ':param';
    });
    const joined = segments.join('');
    if (anyResolved && joined.includes('/')) {
      return { value: joined.split('?')[0], decl: null };
    }
    return { value: null, decl: null };
  }

  if (isIdentifier(value)) {
    const decl = visibleDeclaration(ctx, value, at);
    if (!decl) return { value: null, decl: null };
    const inner = resolveStringExpressionWithDecl(ctx, decl.expression, decl.index, depth + 1);
    return { value: inner.value, decl: inner.decl ?? decl };
  }

  if (isSingleQuotedLiteral(value)) {
    return { value: value.slice(1, -1).split('?')[0], decl: null };
  }

  if (value.startsWith('`') && value.endsWith('`')) {
    const inner = value.slice(1, -1);
    // Check if template contains a parameter typed as a safe string literal union (e.g. `/${namespace}${suffix}` where namespace: "auth" | "oauth")
    let out = '';
    const unionHoles = [];
    for (let i = 0; i < inner.length; i++) {
      if (inner[i] === '\\') {
        out += inner.slice(i, i + 2);
        i++;
        continue;
      }
      if (inner[i] === '$' && inner[i + 1] === '{') {
        const end = closingIndex(inner, i + 1);
        if (end < 0) return { value: null, decl: null };
        const hole = inner.slice(i + 2, end).trim();
        const resolvedHole = resolveStringExpressionWithDecl(ctx, hole, at, depth + 1).value;
        if (resolvedHole !== null) {
          out += resolvedHole;
        } else {
          const unionVals = isIdentifier(hole) ? paramLiteralUnionAt(ctx, hole, at) : null;
          if (unionVals) {
            const placeholder = `__UNION_${unionHoles.length}__`;
            unionHoles.push({ placeholder, values: unionVals });
            out += placeholder;
          } else {
            out += ':param';
          }
        }
        i = end;
        continue;
      }
      out += inner[i];
    }
    const base = out.split('?')[0];
    if (unionHoles.length === 1) {
      const { placeholder, values } = unionHoles[0];
      const expanded = values.map(v => base.replace(placeholder, v));
      // If all union branches classify as `read_safe`, return the first representative so it stays read_safe;
      // if any branch is a write path, return that write branch so it fails closed!
      const writeBranch = expanded.find(p => classifyBusinessRoute('post', p) === 'write');
      if (writeBranch) return { value: writeBranch, decl: null };
      if (expanded.every(p => classifyBusinessRoute('post', p) === 'read_safe')) {
        return { value: expanded[0], decl: null };
      }
      return { value: base.replace(placeholder, ':param'), decl: null };
    }
    return { value: base, decl: null };
  }

  // Check explicit `if (!<expr>.startsWith("<prefix>") ...) throw ...` prefix guards in the
  // enclosing function body, including `<expr>.slice("<trim>".length)` (e.g. authenticated Agent transport).
  const sliceMatch = value.match(/^([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\.slice\(\s*(['"])([^'"]+)\2\.length\s*\)$/);
  const guardedTarget = sliceMatch ? sliceMatch[1] : (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$/.test(value) ? value : null);
  if (guardedTarget) {
    const enclosing = ctx.paramScopes
      .filter(scope => scope.bodyStart <= at && at < scope.bodyEnd)
      .at(-1);
    const guardSlice = enclosing ? ctx.stripped.slice(enclosing.bodyStart, at) : ctx.stripped.slice(Math.max(0, at - 800), at);
    const guardMask = codeMask(guardSlice);
    const negStartsWithRe = new RegExp(`!\\s*${escapePattern(guardedTarget)}\\.startsWith\\(\\s*(['"])([^'"]+)\\1\\s*\\)`);
    for (const ifMatch of guardMask.matchAll(/\bif\s*\(/g)) {
      const openParen = ifMatch.index + ifMatch[0].length - 1;
      const closeParen = closingIndex(guardSlice, openParen);
      if (closeParen < 0) continue;
      const condText = guardSlice.slice(openParen + 1, closeParen);
      const gm = condText.match(negStartsWithRe);
      if (!gm) continue;
      // Only valid when the negated startsWith is a top-level OR disjunct (or sole condition) guarding a `throw` or `return`!
      const disjuncts = splitTopLevel(condText, '||');
      if (!disjuncts.some(part => negStartsWithRe.test(unwrap(part)))) continue;
      const afterIf = guardMask.slice(closeParen + 1).trimStart();
      if (!/^(?:throw\b|return\b|\{[^}]{0,120}\b(?:throw|return)\b)/.test(afterIf)) continue;
      let guardedPrefix = gm[2];
      if (sliceMatch && guardedPrefix.startsWith(sliceMatch[3])) {
        guardedPrefix = guardedPrefix.slice(sliceMatch[3].length);
      }
      if (guardedPrefix.startsWith('/')) {
        return { value: `${guardedPrefix}:rest`, decl: null };
      }
    }
  }

  return { value: null, decl: null };
}

function resolveStringExpression(ctx, rawExpression, at, depth = 0) {
  return resolveStringExpressionWithDecl(ctx, rawExpression, at, depth).value;
}

function resolveObjectExpressionWithDecl(ctx, rawExpression, at, depth = 0) {
  if (depth > 6) return { expr: null, decl: null, at };
  const value = stripTypeAssertion(rawExpression ?? '');
  if (!value) return { expr: null, decl: null, at };
  if (value.startsWith('{') && closingIndex(value, 0) === value.length - 1) {
    return { expr: value, decl: null, at };
  }
  if (isIdentifier(value)) {
    const decl = visibleDeclaration(ctx, value, at);
    if (!decl) return { expr: null, decl: null, at };
    const inner = resolveObjectExpressionWithDecl(ctx, decl.expression, decl.index, depth + 1);
    return { expr: inner.expr, decl: inner.decl ?? decl, at: inner.at };
  }
  return { expr: null, decl: null, at };
}

function resolveObjectExpression(ctx, rawExpression, at, depth = 0) {
  return resolveObjectExpressionWithDecl(ctx, rawExpression, at, depth).expr;
}

// Detect mutations to an options/props object between its declaration and use site:
// e.g. `const options = { method: 'GET' }; options.method = 'POST';`
// or `Object.assign(options, { method: 'POST' })`.
function inspectObjectMutations(ctx, varName, afterDeclEnd, at, propName) {
  if (!varName || afterDeclEnd >= at) return { mutated: false };
  const slice = ctx.runtimeSource.slice(afterDeclEnd, at);
  const sliceMask = ctx.runtimeMask.slice(afterDeclEnd, at);
  const escName = escapePattern(varName);
  const targetLower = propName.toLowerCase();
  let lastMutation = null;

  // 1. Property assignments: `options.method = 'POST'` or `options['method'] = 'POST'`
  const propAssignRe = new RegExp(`(?<![.\\w$])${escName}(?:\\s*\\.\\s*(${identifier})|\\s*\\[\\s*([^\\]]+)\\s*\\])\\s*=(?!=|>)`, 'g');
  for (const match of sliceMask.matchAll(propAssignRe)) {
    const rawKey = match[1] ?? resolveStringExpression(ctx, slice.slice(match.index, match.index + match[0].length).match(/\[([^\]]+)\]/)?.[1] ?? '', afterDeclEnd + match.index);
    const rhsStart = match.index + match[0].length;
    const rhsEnd = expressionEnd(slice, sliceMask, rhsStart);
    const rhs = slice.slice(rhsStart, rhsEnd).trim();
    if (!rawKey) {
      // Computed bracket key `options[k] = ...` could overwrite any property
      lastMutation = { state: 'unresolved', expr: rhs, index: match.index };
    } else if (rawKey.toLowerCase() === targetLower) {
      lastMutation = { state: 'found', expr: rhs, index: match.index, at: afterDeclEnd + rhsStart };
    }
  }

  // 2. `Object.assign(options, ...)`
  for (const call of calls(slice, 'Object\\.assign')) {
    if (unwrap(call.args[0] ?? '') !== varName) continue;
    for (const srcArg of call.args.slice(1)) {
      const resolved = extractObjectPropertyResolved(ctx, srcArg, propName, afterDeclEnd + call.index);
      if (resolved.state === 'found') {
        if (!lastMutation || call.index >= lastMutation.index) {
          lastMutation = { state: 'found', expr: resolved.expr, index: call.index, at: afterDeclEnd + call.index };
        }
      } else if (resolved.state === 'unresolved') {
        if (!lastMutation || call.index >= lastMutation.index) {
          lastMutation = { state: 'unresolved', expr: srcArg, index: call.index };
        }
      }
    }
  }

  return lastMutation ? { mutated: true, ...lastMutation } : { mutated: false };
}

// Resolve a property from an object expression following JavaScript left-to-right
// override semantics (later spreads and later properties override earlier ones).
function extractObjectPropertyResolved(ctx, rawObjExpr, propName, at, depth = 0) {
  if (depth > 5) return { state: 'unresolved', expr: null, at };
  const resolved = resolveObjectExpressionWithDecl(ctx, rawObjExpr, at, depth);
  if (!resolved.expr) return { state: 'unresolved', expr: null, at };
  const obj = unwrap(resolved.expr);
  if (!obj.startsWith('{') || closingIndex(obj, 0) !== obj.length - 1) {
    return { state: 'unresolved', expr: null, at };
  }

  const targetLower = propName.toLowerCase();
  let state = 'missing';
  let expr = null;
  let valueAt = resolved.at;

  for (const entry of splitTopLevel(obj.slice(1, -1), ',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('...')) {
      const spreadExpr = trimmed.slice(3).trim();
      const spreadResult = extractObjectPropertyResolved(ctx, spreadExpr, propName, resolved.at, depth + 1);
      if (spreadResult.state === 'found') {
        state = 'found';
        expr = spreadResult.expr;
        valueAt = spreadResult.at;
      } else if (spreadResult.state === 'unresolved') {
        // An unresolved spread appearing after an earlier property can overwrite it!
        state = 'unresolved';
        expr = null;
      }
      continue;
    }
    if (trimmed.startsWith('[')) {
      // Computed property key `[k]: v` can overwrite any property
      state = 'unresolved';
      expr = null;
      continue;
    }
    const pair = splitTopLevel(trimmed, ':');
    if (pair.length >= 2) {
      const key = pair[0].trim().replace(/^['"`]|['"`]$/g, '').toLowerCase();
      if (key === targetLower) {
        state = 'found';
        expr = pair.slice(1).join(':').trim();
        valueAt = resolved.at;
      }
    } else if (pair.length === 1 && isIdentifier(trimmed) && trimmed.toLowerCase() === targetLower) {
      state = 'found';
      expr = trimmed;
      valueAt = resolved.at;
    }
  }

  // If the object came from a local variable, check mutations between declaration and use!
  if (resolved.decl) {
    const mutation = inspectObjectMutations(ctx, resolved.decl.name, resolved.decl.end, at, propName);
    if (mutation.mutated) {
      if (mutation.state === 'found') return { state: 'found', expr: mutation.expr, at: mutation.at };
      return { state: 'unresolved', expr: null, at };
    }
  }

  return { state, expr, at: valueAt };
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
  if (/^\/(?:auth|oauth)(?:\/|$)/.test(stripped)) return 'read_only_upstream';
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

function classifyTargetExpr(ctx, targetExpr, at) {
  const resolved = resolveStringExpressionWithDecl(ctx, targetExpr, at);
  if (resolved.value) {
    if (MAKE_WRITE_TARGET_VALUE_RE.test(resolved.value)) {
      return { state: 'write', value: resolved.value, decl: resolved.decl };
    }
    if (MAKE_READ_TARGET_RE.test(resolved.value)) {
      return { state: 'read', value: resolved.value, decl: resolved.decl };
    }
    return { state: 'unresolved', value: resolved.value, decl: resolved.decl };
  }
  if (MAKE_WRITE_TARGET_HINT_RE.test(targetExpr)) {
    return { state: 'write', value: targetExpr, decl: null };
  }
  return { state: 'unresolved', value: targetExpr, decl: null };
}

function extractTargetFromOptions(ctx, optionsExpr, at) {
  const raw = unwrap(optionsExpr ?? '');
  if (!raw) return { state: 'none', value: null, decl: null };

  const targetProp = extractObjectPropertyResolved(ctx, optionsExpr, 'target', at);
  if (targetProp.state === 'found') {
    return classifyTargetExpr(ctx, targetProp.expr, targetProp.at);
  }
  if (targetProp.state === 'unresolved') {
    if (MAKE_WRITE_TARGET_HINT_RE.test(raw)) return { state: 'write', value: raw, decl: null };
    return { state: 'unresolved', value: null, decl: null };
  }

  const headersProp = extractObjectPropertyResolved(ctx, optionsExpr, 'headers', at);
  if (headersProp.state === 'found') {
    const makeTargetProp = extractObjectPropertyResolved(ctx, headersProp.expr, 'x-make-target', headersProp.at);
    if (makeTargetProp.state === 'found') {
      return classifyTargetExpr(ctx, makeTargetProp.expr, makeTargetProp.at);
    }
    if (makeTargetProp.state === 'missing') {
      return { state: 'none', value: null, decl: null };
    }
    // Check local `headers.set('x-make-target', ...)` right before this call
    const hdrName = unwrap(headersProp.expr);
    if (isIdentifier(hdrName)) {
      const before = ctx.runtimeSource.slice(Math.max(0, at - 600), at);
      const setCalls = calls(before, `${escapePattern(hdrName)}\\.set`);
      for (const setCall of setCalls.reverse()) {
        const hdrKey = resolveStringExpression(ctx, setCall.args[0], at)?.toLowerCase();
        if (hdrKey === 'x-make-target') {
          return classifyTargetExpr(ctx, setCall.args[1], at);
        }
      }
    }
    return { state: 'unresolved', value: null, decl: null };
  }
  if (headersProp.state === 'unresolved') {
    return { state: 'unresolved', value: null, decl: null };
  }
  return { state: 'none', value: null, decl: null };
}

function extractMethodFromOptions(ctx, optionsExpr, at) {
  const raw = unwrap(optionsExpr ?? '');
  if (!raw) return { state: 'default_get', value: 'get' };

  const methodProp = extractObjectPropertyResolved(ctx, optionsExpr, 'method', at);
  if (methodProp.state === 'missing') {
    return { state: 'default_get', value: 'get' };
  }
  if (methodProp.state === 'unresolved') {
    return { state: 'unresolved', value: null };
  }
  const resolved = resolveStringExpression(ctx, methodProp.expr, methodProp.at);
  if (!resolved) return { state: 'unresolved', value: methodProp.expr };
  return { state: 'resolved', value: resolved.toLowerCase() };
}

// Resolve a HTTP method expression that may be a string literal, local const, or array literal of methods.
function resolveMethodList(ctx, methodExpr, at) {
  const value = stripTypeAssertion(methodExpr ?? '');
  if (!value) return { state: 'unresolved', methods: [] };
  if (value.startsWith('[') && closingIndex(value, 0) === value.length - 1) {
    const items = splitTopLevel(value.slice(1, -1), ',').map(s => s.trim()).filter(Boolean);
    if (!items.length) return { state: 'unresolved', methods: [] };
    const methods = [];
    for (const item of items) {
      const resolved = resolveStringExpression(ctx, item, at);
      if (!resolved) return { state: 'unresolved', methods: [] };
      methods.push(resolved.toLowerCase());
    }
    return { state: 'resolved', methods };
  }
  const single = resolveStringExpression(ctx, value, at);
  if (!single) return { state: 'unresolved', methods: [] };
  return { state: 'resolved', methods: [single.toLowerCase()] };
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

// Identify proven Agent-only repository classes whose `.request(...)` method strictly
// prepends `/agent/v1` and delegates only to `gateway.fetchRaw` (e.g. `MakeAppAssistantRepository`).
function collectProvenAgentRepoClasses(contexts) {
  const provenClasses = new Set();
  for (const ctx of contexts) {
    for (const match of ctx.mask.matchAll(new RegExp(`\\bclass\\s+(${identifier})\\b[^{]*\\{`, 'g'))) {
      const className = match[1];
      const openBrace = match.index + match[0].length - 1;
      const closeBrace = closingIndex(ctx.stripped, openBrace);
      if (closeBrace < 0) continue;
      const classBody = ctx.stripped.slice(openBrace + 1, closeBrace);
      const upstreamCalls = calls(classBody, `(?:${identifier}\\.)*(?:fetchRaw|requestJson|fetch|request)`);
      if (!upstreamCalls.length) continue;
      const allAgentPrefixed = upstreamCalls.every(call => {
        const urlArg = call.args.length >= 2 ? unwrap(call.args[1]) : unwrap(call.args[0] ?? '');
        const resolved = resolveStringExpression(ctx, urlArg, openBrace + 1 + call.index);
        return Boolean(resolved && classifyUpstreamMakePath(resolved) === 'agent');
      });
      if (allAgentPrefixed) provenClasses.add(className);
    }
  }
  return provenClasses;
}

function isProvenAgentRepoReceiver(ctx, receiver, at, provenAgentClasses) {
  if (!provenAgentClasses.size || !isIdentifier(receiver)) return false;
  const classPattern = [...provenAgentClasses].map(escapePattern).join('|');
  // 1. Typed parameter: `(assistant: MakeAppAssistantRepository | Pick<MakeAppAssistantRepository, ...>)`
  for (const scope of ctx.paramScopes) {
    if (scope.bodyStart <= at && at < scope.bodyEnd && scope.params.has(receiver)) {
      const paramSlice = ctx.stripped.slice(scope.headerStart, scope.bodyStart);
      if (new RegExp(`\\b${escapePattern(receiver)}\\s*:\\s*(?:Pick<\\s*)?(?:${classPattern})\\b`).test(paramSlice)) {
        return true;
      }
    }
  }
  // 2. Local instantiation: `const assistant = new MakeAppAssistantRepository(...)`
  const decl = visibleDeclaration(ctx, receiver, at);
  if (decl && new RegExp(`^new\\s+(?:${classPattern})\\b`).test(unwrap(decl.expression))) {
    return true;
  }
  return false;
}

function isTransportWrapperDelegation(ctx, call, urlExpr, optsExpr) {
  // Recognize generic transport methods (like `MakeGatewayClient.fetchRaw(ctx, path, options)`)
  // forwarding their own `path` parameter without hardcoding a write method/target.
  const enclosing = ctx.paramScopes
    .filter(scope => scope.bodyStart <= call.index && call.index < scope.bodyEnd && /^(?:fetchRaw|requestJson|callMakeApi|sendRequest)$/.test(scope.fnName ?? ''))
    .at(-1);
  if (!enclosing) return false;
  const urlClean = unwrap(urlExpr ?? '');
  const usesOwnParam = [...enclosing.params].some(p => new RegExp(`\\b${escapePattern(p)}\\b`).test(urlClean));
  if (!usesOwnParam) return false;
  // Ensure the call itself does not hardcode a write target or write HTTP method literal
  const target = extractTargetFromOptions(ctx, optsExpr, call.index);
  const method = extractMethodFromOptions(ctx, optsExpr, call.index);
  if (target.state === 'write') return false;
  if (method.state === 'resolved' && ['post', 'put', 'patch', 'delete'].includes(method.value)) return false;
  return true;
}

function collectMountedSubRouterPrefixes(contexts) {
  // byFile ONLY stores cross-file mounts onto imported child router modules;
  // byFileAndVar stores local router mounts so mounting `r` never bleeds onto `app` in the same file.
  const byFile = new Map();
  const byFileAndVar = new Map();
  const addFilePrefix = (targetFile, prefix) => {
    if (!byFile.has(targetFile)) byFile.set(targetFile, new Set());
    byFile.get(targetFile).add(prefix);
  };
  const addLocalVarPrefix = (targetFile, varName, prefix) => {
    const key = `${targetFile}::${varName}`;
    if (!byFileAndVar.has(key)) byFileAndVar.set(key, new Set());
    byFileAndVar.get(key).add(prefix);
  };

  for (const ctx of contexts) {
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
    for (const call of calls(ctx.stripped, `${identifier}(?:\\??\\.${identifier})*\\.use`)) {
      const prefix = resolveStringExpression(ctx, call.args[0], call.index);
      if (!prefix || !prefix.startsWith('/')) continue;
      for (const handlerArg of call.args.slice(1)) {
        const ref = unwrap(handlerArg).match(new RegExp(`^(${identifier})`))?.[1];
        if (!ref) continue;
        if (importedFiles.has(ref)) addFilePrefix(importedFiles.get(ref), prefix);
        else addLocalVarPrefix(ctx.resolvedFile, ref, prefix);
      }
    }

    // Fastify: fastify.register(plugin, { prefix: '/records' })
    for (const call of calls(ctx.stripped, `${identifier}(?:\\??\\.${identifier})*\\.register`)) {
      const pluginRef = unwrap(call.args[0] ?? '').match(new RegExp(`^(${identifier})`))?.[1];
      const prefixProp = extractObjectPropertyResolved(ctx, call.args[1], 'prefix', call.index);
      const prefix = prefixProp.state === 'found' ? resolveStringExpression(ctx, prefixProp.expr, prefixProp.at) : null;
      if (!pluginRef || !prefix) continue;
      if (importedFiles.has(pluginRef)) addFilePrefix(importedFiles.get(pluginRef), prefix);
      else addLocalVarPrefix(ctx.resolvedFile, pluginRef, prefix);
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
    if (mask[cursor] === '?' && mask[cursor + 1] === '.') cursor += 2;
    else if (mask[cursor] === '.') cursor++;
    else break;
    while (cursor < mask.length && /\s/.test(mask[cursor])) cursor++;
    const nameMatch = mask.slice(cursor).match(new RegExp(`^(${identifier})`));
    if (!nameMatch) break;
    const methodName = nameMatch[1].toLowerCase();
    cursor += nameMatch[0].length;
    while (cursor < mask.length && /\s/.test(mask[cursor])) cursor++;
    if (mask[cursor] === '?' && mask[cursor + 1] === '.') {
      cursor += 2;
      while (cursor < mask.length && /\s/.test(mask[cursor])) cursor++;
    }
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

// Extract the enclosing `if (...)` condition (and its immediate branch body if any)
// for a `req.method === '...'` check so sibling `if` statements never cross-pollinate.
function extractRawHttpBranchSnippet(runtimeSource, runtimeMask, matchIndex) {
  // Walk backwards to see if we are inside an `if (...)` header
  let depth = 0;
  let openParen = -1;
  for (let i = matchIndex; i >= Math.max(0, matchIndex - 200); i--) {
    const ch = runtimeMask[i];
    if (ch === ')') depth++;
    else if (ch === '(') {
      if (depth === 0) {
        if (/\bif\s*$/.test(runtimeMask.slice(Math.max(0, i - 10), i))) {
          openParen = i;
        }
        break;
      }
      depth--;
    } else if (ch === ';' || ch === '{' || ch === '}') {
      break;
    }
  }
  if (openParen >= 0) {
    const closeParen = closingIndex(runtimeSource, openParen);
    if (closeParen >= 0) {
      let bodyEnd = closeParen + 1;
      let cursor = closeParen + 1;
      while (cursor < runtimeMask.length && /\s/.test(runtimeMask[cursor])) cursor++;
      if (runtimeMask[cursor] === '{') {
        const braceClose = closingIndex(runtimeSource, cursor);
        if (braceClose >= 0) bodyEnd = braceClose + 1;
      } else {
        bodyEnd = expressionEnd(runtimeSource, runtimeMask, cursor);
      }
      return runtimeSource.slice(openParen, Math.min(bodyEnd, openParen + 400));
    }
  }
  // Fallback: stay within the same statement bounded by `;` or newline
  let stmtStart = matchIndex;
  while (stmtStart > 0 && runtimeMask[stmtStart - 1] !== ';' && runtimeMask[stmtStart - 1] !== '{' && runtimeMask[stmtStart - 1] !== '}') {
    stmtStart--;
  }
  const stmtEnd = expressionEnd(runtimeSource, runtimeMask, matchIndex);
  return runtimeSource.slice(stmtStart, Math.min(stmtEnd, matchIndex + 320));
}

export function auditServiceReadOnlySurface(serviceEntries) {
  const contexts = serviceEntries.map(buildFileContext);
  const mounts = collectMountedSubRouterPrefixes(contexts);
  const provenAgentClasses = collectProvenAgentRepoClasses(contexts);
  const findings = [];
  const unproven = [];

  for (const ctx of contexts) {
    const { file, resolvedFile, stripped, runtimeSource, mask, runtimeMask } = ctx;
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

    const crossFilePrefixes = new Set(mounts.byFile.get(resolvedFile) ?? []);
    const verifiedSafeSpans = [];
    const presetTargetDecls = new Map(); // decl -> Set<[callStart, callEnd]>

    const checkRoute = (index, method, rawPathExpr, receiverName, argCount) => {
      const resolved = resolveStringExpression(ctx, rawPathExpr, index);
      if (resolved !== null) {
        const cls = classifyBusinessRoute(method, resolved);
        if (cls === 'write') {
          recordWrite(index, 'service_write_route', `${method.toUpperCase()} ${resolved}`);
          return;
        }
        // Only combine cross-file prefixes (for imported sub-router modules) + prefixes explicitly mounted for THIS receiverName
        const prefixes = new Set([
          ...crossFilePrefixes,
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
      if (argCount >= 2 && ROUTER_RECEIVER.test(receiverName) && !isLocalCollectionAt(ctx, receiverName, index)) {
        recordUnproven(index, 'service_route_path_unproven', `${method.toUpperCase()} route on ${receiverName} has unresolved path (${unwrap(rawPathExpr)})`);
      }
    };

    // S1a: Express/Fastify/Hono/Koa shorthand HTTP route registrations
    for (const call of calls(stripped, `${identifier}(?:\\??\\.${identifier})*\\??\\.(?:post|put|patch|delete|del)`)) {
      const parts = call.name.split('.');
      const method = parts.at(-1).toLowerCase();
      const receiver = parts.slice(0, -1).join('.');
      if (isLocalCollectionAt(ctx, receiver, call.index) && call.args.length === 1) continue;
      checkRoute(call.index, method, call.args[0], receiver, call.args.length);
    }

    // S1b: Hono-style `app.on('POST', '/records', handler)` or `app.on(M, ...)` or `app.on(['POST', 'PATCH'], ...)`
    for (const call of calls(stripped, `${identifier}(?:\\??\\.${identifier})*\\??\\.on`)) {
      if (call.args.length < 3) continue;
      const receiver = call.name.split('.').slice(0, -1).join('.');
      const methodRes = resolveMethodList(ctx, call.args[0], call.index);
      if (methodRes.state === 'resolved') {
        for (const method of methodRes.methods) {
          if (['post', 'put', 'patch', 'delete', 'del'].includes(method)) {
            checkRoute(call.index, method, call.args[1], receiver, call.args.length);
          }
        }
      } else if (ROUTER_RECEIVER.test(receiver)) {
        recordUnproven(call.index, 'service_route_method_unproven', `${call.name}() has unresolved HTTP method (${unwrap(call.args[0])})`);
      }
    }

    // S1c: Exact chained `router.route(path).post(...)` and Fastify `route({ method, url })`
    for (const call of calls(stripped, `${identifier}(?:\\??\\.${identifier})*\\??\\.route`)) {
      const receiver = call.name.split('.').slice(0, -1).join('.');
      const arg0Obj = resolveObjectExpression(ctx, call.args[0], call.index);
      if (arg0Obj) {
        const urlProp = extractObjectPropertyResolved(ctx, call.args[0], 'url', call.index);
        const pathProp = urlProp.state === 'missing' ? extractObjectPropertyResolved(ctx, call.args[0], 'path', call.index) : urlProp;
        const methodProp = extractObjectPropertyResolved(ctx, call.args[0], 'method', call.index);
        if (methodProp.state === 'found') {
          const methodRes = resolveMethodList(ctx, methodProp.expr, methodProp.at);
          if (methodRes.state === 'resolved') {
            for (const method of methodRes.methods) {
              if (['post', 'put', 'patch', 'delete', 'del'].includes(method)) {
                if (pathProp.state === 'found') {
                  checkRoute(call.index, method, pathProp.expr, receiver, 2);
                } else if (ROUTER_RECEIVER.test(receiver)) {
                  recordUnproven(call.index, 'service_route_config_unproven', `${call.name}() has unresolved url/path`);
                }
              }
            }
          } else if (ROUTER_RECEIVER.test(receiver)) {
            recordUnproven(call.index, 'service_route_method_unproven', `${call.name}() has unresolved method (${unwrap(methodProp.expr)})`);
          }
        } else if (methodProp.state === 'unresolved' && ROUTER_RECEIVER.test(receiver)) {
          recordUnproven(call.index, 'service_route_config_unproven', `${call.name}() has unresolved route config method`);
        }
        continue;
      }
      const chained = walkChainedRouteMethods(stripped, mask, call.end);
      if (chained.length > 0) {
        for (const item of chained) {
          if (['post', 'put', 'patch', 'delete', 'del'].includes(item.name)) {
            checkRoute(item.index, item.name, call.args[0], receiver, 2);
          }
        }
      } else if (call.args.length === 1 && ROUTER_RECEIVER.test(receiver) && resolveStringExpression(ctx, call.args[0], call.index) === null) {
        recordUnproven(call.index, 'service_route_config_unproven', `${call.name}() has unresolved route config (${unwrap(call.args[0])})`);
      }
    }

    // S1d: Declarative route config objects `{ method: 'POST', path|url: '...' }`
    for (const match of runtimeSource.matchAll(/\{[^{}]{0,320}\bmethod\s*:\s*(['"`])(POST|PUT|PATCH|DELETE)\1[^{}]{0,320}\}/gi)) {
      const obj = match[0];
      const urlProp = extractObjectPropertyResolved(ctx, obj, 'url', match.index);
      const pathProp = urlProp.state === 'missing' ? extractObjectPropertyResolved(ctx, obj, 'path', match.index) : urlProp;
      if (pathProp.state !== 'found') continue;
      const resolvedUrl = resolveStringExpression(ctx, pathProp.expr, match.index);
      if (resolvedUrl && isBusinessRecordWritePath(match[2], resolvedUrl)) {
        recordWrite(match.index, 'service_write_route', `${match[2].toUpperCase()} ${resolvedUrl}`);
      }
    }

    // S1e: Raw Node HTTP method dispatch (`req.method === 'POST' && req.url === '/records'`)
    for (const match of runtimeSource.matchAll(/\b(?:req|request)\s*\.\s*method\s*===?\s*(['"`])(POST|PUT|PATCH|DELETE)\1/gi)) {
      const method = match[2].toLowerCase();
      const snippet = extractRawHttpBranchSnippet(runtimeSource, runtimeMask, match.index);
      const pathLiterals = [...snippet.matchAll(/(['"`])(\/[^'"`\s]+)\1/g)].map(m => m[2]);
      if (pathLiterals.some(p => isBusinessRecordWritePath(method, p))) {
        const hit = pathLiterals.find(p => isBusinessRecordWritePath(method, p));
        recordWrite(match.index, 'service_raw_http_write_route', `raw HTTP ${method.toUpperCase()} ${hit}`);
      } else if (pathLiterals.length === 0 || !pathLiterals.every(p => classifyBusinessRoute(method, p) === 'read_safe')) {
        if (!/createMakeAgentProxyMiddleware|authProxy|\/auth\/|\/oauth\/|\/agent\/v1/.test(snippet)) {
          recordUnproven(match.index, 'service_raw_http_method_unproven', `raw HTTP ${method.toUpperCase()} handler path could not be statically proved read-only`);
        }
      }
    }

    // S2: Call-level upstream Make Gateway / fetch / axios binding
    for (const call of calls(runtimeSource, `(?:${identifier}\\??\\.)*(?:requestJson|fetchRaw|fetch|request|axios|callMakeApi)`)) {
      if (isMethodOrFunctionDeclaration(runtimeSource, runtimeMask, call)) continue;
      const receiver = call.name.split('.').slice(0, -1).join('.');
      let urlExpr = call.args[0] ?? '';
      let optsExpr = call.args[1] ?? '';

      // Support `(context, { method, path, headers }, signal)` (e.g. MakeAppAssistantRepository.request)
      const arg0Obj = resolveObjectExpression(ctx, call.args[0], call.index);
      const arg1Obj = resolveObjectExpression(ctx, call.args[1], call.index);
      if (arg0Obj) {
        const p = extractObjectPropertyResolved(ctx, call.args[0], 'url', call.index);
        const p2 = p.state === 'missing' ? extractObjectPropertyResolved(ctx, call.args[0], 'path', call.index) : p;
        urlExpr = p2.state === 'found' ? p2.expr : '';
        optsExpr = call.args[0];
      } else if (call.args.length >= 2 && arg1Obj && (extractObjectPropertyResolved(ctx, call.args[1], 'path', call.index).state === 'found' || extractObjectPropertyResolved(ctx, call.args[1], 'url', call.index).state === 'found') && resolveStringExpression(ctx, call.args[0], call.index) === null) {
        const p = extractObjectPropertyResolved(ctx, call.args[1], 'url', call.index);
        const p2 = p.state === 'missing' ? extractObjectPropertyResolved(ctx, call.args[1], 'path', call.index) : p;
        urlExpr = p2.state === 'found' ? p2.expr : '';
        optsExpr = call.args[1];
      } else if (call.args.length >= 3 && !arg1Obj && resolveStringExpression(ctx, call.args[0], call.index) === null) {
        // Gateway wrapper signature `(context, path, options)`
        urlExpr = call.args[1];
        optsExpr = call.args[2];
      }

      if (isTransportWrapperDelegation(ctx, call, urlExpr, optsExpr)) {
        continue;
      }

      let resolvedUrl = resolveStringExpression(ctx, urlExpr, call.index);
      // If receiver is provably typed/instantiated from a verified `/agent/v1`-only repository class
      // AND the passed path does not point to `/data/v1`, `/workflow/v1`, `/records`, or `/entities`,
      // resolve its effective upstream path under `/agent/v1`.
      if (isProvenAgentRepoReceiver(ctx, receiver, call.index, provenAgentClasses)) {
        const explicitKind = resolvedUrl ? classifyUpstreamMakePath(resolvedUrl) : 'other';
        const explicitWrite = resolvedUrl ? isBusinessRecordWritePath('post', resolvedUrl) : false;
        if (explicitKind !== 'data_record' && explicitKind !== 'workflow_submit' && explicitKind !== 'workflow_mixed' && !explicitWrite) {
          resolvedUrl = `/agent/v1${resolvedUrl ? (resolvedUrl.startsWith('/') ? resolvedUrl : `/${resolvedUrl}`) : '/:resource'}`;
        }
      }

      const target = extractTargetFromOptions(ctx, optsExpr, call.index);
      const httpMethod = extractMethodFromOptions(ctx, optsExpr, call.index);

      if (resolvedUrl !== null) {
        const upstreamKind = classifyUpstreamMakePath(resolvedUrl);
        if (upstreamKind === 'agent') {
          verifiedSafeSpans.push([call.index, call.end]);
          continue;
        }
        if (upstreamKind === 'preset') {
          if (target.state === 'write' && target.value === 'MakeService.UpdateResource') {
            verifiedSafeSpans.push([call.index, call.end]);
            if (target.decl) {
              if (!presetTargetDecls.has(target.decl)) presetTargetDecls.set(target.decl, []);
              presetTargetDecls.get(target.decl).push([call.index, call.end]);
            }
            continue;
          }
          if (target.state === 'read' || target.state === 'none') {
            verifiedSafeSpans.push([call.index, call.end]);
            continue;
          }
          if (target.state === 'write') {
            recordWrite(call.index, 'service_preset_invalid_write_target', `unexpected write target ${target.value} on ${resolvedUrl}`);
            verifiedSafeSpans.push([call.index, call.end]);
            continue;
          }
          recordUnproven(call.index, 'service_preset_target_unproven', `unresolved target on ${resolvedUrl}`);
          continue;
        }
        if (upstreamKind === 'read_only_upstream') {
          if (target.state === 'write') {
            recordWrite(call.index, 'service_make_write_target', `upstream write target ${target.value} on ${resolvedUrl}`);
            verifiedSafeSpans.push([call.index, call.end]);
          } else {
            verifiedSafeSpans.push([call.index, call.end]);
          }
          continue;
        }
        if (upstreamKind === 'workflow_submit') {
          recordWrite(call.index, 'service_workflow_write_call', `Workflow record submission ${resolvedUrl}`);
          verifiedSafeSpans.push([call.index, call.end]);
          continue;
        }
        if (upstreamKind === 'data_record' || upstreamKind === 'workflow_mixed') {
          if (target.state === 'write') {
            recordWrite(call.index, 'service_make_write_target', `upstream write target ${target.value} on ${resolvedUrl}`);
            verifiedSafeSpans.push([call.index, call.end]);
          } else if (httpMethod.state === 'resolved' && ['put', 'patch', 'delete'].includes(httpMethod.value)) {
            recordWrite(call.index, 'service_data_write_method', `upstream ${httpMethod.value.toUpperCase()} on ${resolvedUrl}`);
            verifiedSafeSpans.push([call.index, call.end]);
          } else if (target.state === 'read' && (httpMethod.state !== 'unresolved')) {
            verifiedSafeSpans.push([call.index, call.end]);
          } else {
            recordUnproven(call.index, 'service_upstream_target_unproven', `unresolved Make target/method for ${resolvedUrl}`);
          }
          continue;
        }
        // Any business-record HTTP URL called directly
        if (httpMethod.state === 'resolved' && isBusinessRecordWritePath(httpMethod.value, resolvedUrl)) {
          recordWrite(call.index, 'service_write_route', `${httpMethod.value.toUpperCase()} ${resolvedUrl}`);
        } else if (httpMethod.state === 'unresolved' && isBusinessRecordWritePath('post', resolvedUrl)) {
          recordUnproven(call.index, 'service_http_method_unproven', `${call.name}(${resolvedUrl}) has unresolved HTTP method/options`);
        }
      } else {
        // Unresolved URL on a known Service HTTP/Gateway call:
        if (target.state === 'write') {
          recordWrite(call.index, 'service_make_write_target', `upstream write target ${target.value} with unresolved URL (${unwrap(urlExpr)})`);
          verifiedSafeSpans.push([call.index, call.end]);
        } else if (httpMethod.state === 'resolved' && ['post', 'put', 'patch', 'delete'].includes(httpMethod.value)) {
          recordUnproven(call.index, 'service_upstream_url_unproven', `HTTP ${httpMethod.value.toUpperCase()} call ${call.name}() has unresolved URL (${unwrap(urlExpr)})`);
        } else if (httpMethod.state === 'unresolved' || target.state === 'unresolved') {
          recordUnproven(call.index, 'service_upstream_call_unproven', `${call.name}() has unresolved URL and request options (${unwrap(urlExpr)})`);
        }
      }
    }

    // Track `createMakeAgentProxyMiddleware(...)` call spans so official Agent proxy config is never flagged
    for (const call of calls(runtimeSource, 'createMakeAgentProxyMiddleware')) {
      verifiedSafeSpans.push([call.index, call.end]);
    }

    // Allow a local `const T = 'MakeService.UpdateResource'` ONLY when EVERY use of `T`
    // in this file lies strictly inside verified Preset calls.
    for (const [decl, callSpans] of presetTargetDecls) {
      const refs = [...runtimeMask.matchAll(new RegExp(`(?<![.\\w$])${escapePattern(decl.name)}(?![\\w$])`, 'g'))];
      const allUsesInPreset = refs.every(ref => {
        const idx = ref.index;
        if (idx >= decl.index && idx <= decl.end) return true;
        return callSpans.some(([s, e]) => idx >= s && idx <= e);
      });
      if (allUsesInPreset) verifiedSafeSpans.push([decl.index, decl.end]);
    }

    // S2b: Residual standalone `MakeService.(Create|Update|Delete|Batch...)Resource` literals
    // outside verified safe calls and already-reported write calls
    for (const match of runtimeSource.matchAll(MAKE_WRITE_TARGET_RE)) {
      const idx = match.index;
      if (verifiedSafeSpans.some(([start, end]) => idx >= start && idx <= end)) continue;
      recordWrite(idx, 'service_make_write_target', `upstream write target ${match[2]}`);
    }

    // S3: Service record/file repository write calls + aliased mutation imports
    const aliases = collectAliasedMutationImports(ctx);
    for (const call of calls(runtimeSource, `${identifier}(?:\\??\\.${identifier})*`)) {
      if (/\b(?:function|async)\s*$/.test(runtimeSource.slice(Math.max(0, call.index - 16), call.index))) continue;
      const parts = call.name.split('.');
      const method = parts.at(-1);
      const receiver = parts.slice(0, -1).join('.');
      if (receiver) {
        if (isLocalCollectionAt(ctx, receiver, call.index)) continue;
        if (SERVICE_REPO_RECEIVER.test(receiver) && SERVICE_REPO_WRITE_NAMES.has(method)) {
          recordWrite(call.index, 'service_record_write_call', `record write call ${call.name}()`);
        } else if (UI_MUTATION_CALL_NAMES.has(method)) {
          recordWrite(call.index, 'service_record_write_call', `record write call ${call.name}()`);
        }
      } else if (UI_MUTATION_CALL_NAMES.has(method) || aliases.has(method)) {
        recordWrite(call.index, 'service_record_write_call', `record write call ${call.name}()`);
      }
    }
  }

  return { findings, unproven };
}

function inspectJsxPropsObject(ctx, rawObjExpr, at, tagName, spreadLabel, writes, unprovens, depth = 0) {
  if (depth > 5) {
    if (RECORD_TABLE_SURFACE.test(tagName)) {
      unprovens.push({ index: at, detail: `<${tagName} {...${spreadLabel}}> exceeds bounded spread depth` });
    }
    return;
  }
  const resolved = resolveObjectExpressionWithDecl(ctx, rawObjExpr, at, depth);
  if (!resolved.expr) {
    if (RECORD_TABLE_SURFACE.test(tagName)) {
      unprovens.push({ index: at, detail: `<${tagName} {...${spreadLabel}}> has unresolved spread props on record surface` });
    }
    return;
  }

  const propNames = [
    ...ALWAYS_RECORD_JSX_WRITE_PROPS,
    ...(NON_RECORD_UI_COMPONENT.test(tagName) ? [] : [...GENERIC_JSX_WRITE_PROPS]),
  ];

  // Check mutations on local props variable before JSX spread
  if (resolved.decl) {
    for (const prop of [...propNames, 'editApplyMode']) {
      const mutation = inspectObjectMutations(ctx, resolved.decl.name, resolved.decl.end, at, prop);
      if (mutation.mutated) {
        if (mutation.state === 'found') {
          const val = unwrap(mutation.expr ?? '');
          if (val && !['undefined', 'null', 'false'].includes(val)) {
            if (prop !== 'editApplyMode' || /['"`](?:auto|controlled)['"`]/.test(val)) {
              writes.push({ index: at, detail: `<${tagName} {...${spreadLabel}}> mutates ${prop}` });
            }
          }
        } else if (RECORD_TABLE_SURFACE.test(tagName)) {
          unprovens.push({ index: at, detail: `<${tagName} {...${spreadLabel}}> mutates props before spread` });
        }
      }
    }
  }

  const obj = unwrap(resolved.expr);
  for (const entry of splitTopLevel(obj.slice(1, -1), ',')) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('...')) {
      const nestedExpr = trimmed.slice(3).trim();
      inspectJsxPropsObject(ctx, nestedExpr, resolved.at, tagName, `${spreadLabel} -> ...${nestedExpr}`, writes, unprovens, depth + 1);
      continue;
    }
    const pair = splitTopLevel(trimmed, ':');
    const key = pair[0].trim().replace(/^['"`]|['"`]$/g, '');
    const val = pair.length >= 2 ? unwrap(pair.slice(1).join(':')) : key;
    if (!val || ['undefined', 'null', 'false'].includes(val)) continue;
    if (propNames.includes(key)) {
      writes.push({ index: at, detail: `<${tagName} {...${spreadLabel}}> contains ${key}` });
    } else if (key === 'editApplyMode' && /['"`](?:auto|controlled)['"`]/.test(val)) {
      writes.push({ index: at, detail: `<${tagName} {...${spreadLabel}}> enables editApplyMode` });
    }
  }
}

function scanJsxWriteSurfaces(ctx) {
  const { stripped, mask } = ctx;
  const writes = [];
  const unprovens = [];

  for (const match of mask.matchAll(new RegExp(`<(${identifier}(?:\\.${identifier})*)`, 'g'))) {
    const tagName = match[1];
    let index = match.index + match[0].length;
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
          inspectJsxPropsObject(ctx, spreadExpr, index, tagName, spreadExpr, writes, unprovens, 0);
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
    const { file, stripped, runtimeSource, mask } = ctx;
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

    // U1: Recognized record mutation calls (bare, dotted, optional-chained, generic, or imported under alias)
    const callNames = [...UI_MUTATION_CALL_NAMES, ...aliases.keys()];
    const callNamesPattern = `(?:${identifier}\\??\\.)*(?:${callNames.map(escapePattern).join('|')})`;
    for (const call of calls(runtimeSource, callNamesPattern)) {
      if (/\bfunction\s*$/.test(runtimeSource.slice(Math.max(0, call.index - 16), call.index))) continue;
      const parts = call.name.split('.');
      const receiver = parts.slice(0, -1).join('.');
      if (receiver && isLocalCollectionAt(ctx, receiver, call.index)) continue;
      const tail = parts.at(-1);
      const aliasInfo = aliases.has(tail) ? ` (alias of ${aliases.get(tail)})` : '';
      recordWrite(call.index, 'ui_record_write_call', `record mutation call ${call.name}()${aliasInfo}`);
    }

    // U2a: Shorthand HTTP client mutation calls (`auth.api.post<Order>(...)`, `auth.api.post?.(...)`, `api.patch(...)`)
    for (const call of calls(stripped, `(?:${identifier}\\??\\.)*(?:post|put|patch|delete|del)`)) {
      const parts = call.name.split('.');
      const method = parts.at(-1).toLowerCase();
      const receiver = parts.slice(0, -1).join('.');
      if (isLocalCollectionAt(ctx, receiver, call.index)) continue;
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
        if (method === 'delete' && call.args.length === 1 && !/\/|url|path|endpoint/i.test(call.args[0] ?? '')) continue;
        recordUnproven(call.index, 'ui_http_url_unproven', `${call.name}() has unresolved URL (${unwrap(call.args[0] ?? '')})`);
      }
    }

    // U2b: `fetch`, `request`, `axios` calls (supporting default GET when options omitted, local options, spreads, mutations, & direct Make Data calls)
    for (const call of calls(stripped, `(?:${identifier}\\??\\.)*(?:fetch|request|axios)`)) {
      if (isMethodOrFunctionDeclaration(stripped, mask, call)) continue;
      const arg0Obj = resolveObjectExpression(ctx, call.args[0], call.index);
      let urlExpr = call.args[0] ?? '';
      let optsExpr = call.args[1] ?? '';
      if (arg0Obj) {
        const uProp = extractObjectPropertyResolved(ctx, call.args[0], 'url', call.index);
        const pProp = uProp.state === 'missing' ? extractObjectPropertyResolved(ctx, call.args[0], 'path', call.index) : uProp;
        urlExpr = pProp.state === 'found' ? pProp.expr : '';
        optsExpr = call.args[0];
      }
      const url = resolveStringExpression(ctx, urlExpr, call.index);
      const method = extractMethodFromOptions(ctx, optsExpr, call.index);
      const target = extractTargetFromOptions(ctx, optsExpr, call.index);

      if (url !== null) {
        const upstreamKind = classifyUpstreamMakePath(url);
        if (upstreamKind === 'data_record' || upstreamKind === 'workflow_submit' || upstreamKind === 'workflow_mixed') {
          if (upstreamKind === 'workflow_submit' || target.state === 'write' || (method.state === 'resolved' && ['put', 'patch', 'delete'].includes(method.value))) {
            recordWrite(call.index, 'ui_direct_make_write_call', `${(method.value ?? 'POST').toUpperCase()} ${url}`);
          } else if (target.state !== 'read' || method.state === 'unresolved') {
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
      } else if (method.state === 'unresolved' && unwrap(optsExpr)) {
        recordUnproven(call.index, 'ui_http_call_unproven', `${call.name}() has unresolved URL and request options`);
      }
    }

    // U3: Rendered JSX record write props & recursive spreads (supports `<CanvasTable<Order> ...>`)
    const jsx = scanJsxWriteSurfaces(ctx);
    for (const hit of jsx.writes) recordWrite(hit.index, 'ui_jsx_write_prop', hit.detail);
    for (const hit of jsx.unprovens) recordUnproven(hit.index, 'ui_jsx_spread_unproven', hit.detail);

    // U4: CanvasTable editing contract signals (`edit:end`, `editType: 'input'|'custom'`, `customEdit`, and dotted instance `setCellData`/`setRowData`)
    for (const call of calls(stripped, `(?:${identifier}\\??\\.)*(?:on|addEventListener)`)) {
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
    // Require a member receiver (`tableRef.current.setRowData(...)`) so React `const [rowData, setRowData] = useState([])` setters are not falsely flagged.
    for (const call of calls(runtimeSource, `(?:${identifier}\\??\\.)+(?:setCellData|setRowData)`)) {
      recordWrite(call.index, 'ui_canvas_cell_write', `CanvasTable ${call.name}() mutation`);
    }

    // U5: Static, side-effect, CommonJS, & dynamic runtime imports of `@qfei-design/make-app-actions`
    const staticActionImports = /\bimport\s+([\w$,*{}\s]+?)\s+from\s*(['"])@qfei-design\/make-app-actions(?:\/[^'"]*)?\2/g;
    for (const match of stripped.matchAll(staticActionImports)) {
      if (mask.slice(match.index, match.index + 6) !== 'import') continue;
      if (isTypeOnlyImportClause(match[1])) continue;
      recordWrite(match.index, 'ui_actions_package_imported', 'runtime import of @qfei-design/make-app-actions');
    }
    // Side-effect import: `import '@qfei-design/make-app-actions'`
    const sideEffectActionImports = /\bimport\s*(['"])@qfei-design\/make-app-actions(?:\/[^'"]*)?\1/g;
    for (const match of stripped.matchAll(sideEffectActionImports)) {
      if (mask.slice(match.index, match.index + 6) !== 'import') continue;
      recordWrite(match.index, 'ui_actions_package_imported', 'side-effect import of @qfei-design/make-app-actions');
    }
    // Dynamic `import(...)` and CommonJS `require(...)` — run on `runtimeSource` so TS `type A = import(...).Props` is excluded!
    for (const call of calls(runtimeSource, '(?:import|require)')) {
      const spec = resolveStringExpression(ctx, call.args[0], call.index);
      if (spec && /^@qfei-design\/make-app-actions(?:\/|$)/.test(spec)) {
        recordWrite(call.index, 'ui_actions_package_imported', `${call.name} of ${spec}`);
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
