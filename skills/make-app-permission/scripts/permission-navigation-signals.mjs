// Bounded navigation evidence: local boolean gates/filters, one imported or
// local function component forwarding a destructured collection prop unchanged,
// and strictly proven context-hook wrappers delegating directly to canUseEntityOperation.
import path from 'node:path';
import {
  closingIndex,
  codeMask,
  declarations,
  escapePattern as esc,
  expressionEnd,
  identifier as id,
  parseCall,
  requiresGate,
  skipTypeArguments,
  splitTopLevel,
  stripComments,
  unwrap,
} from './permission-source-expressions.mjs';

const collectionProps = new Set(['objects', 'entities', 'items', 'menuItems', 'navigationItems']);
const isNavigation = name => /Navigation|Sidebar|SideBar|Menu/.test(name);
const isIdentifier = value => new RegExp(`^${id}$`).test(value);
const isMemberOrIdentifier = value => new RegExp(`^${id}(?:\\.${id})*$`).test(value);
const scopeAt = (mask, at) => {
  const scope = [];
  for (let i = 0; i < at; i++) {
    if (mask[i] === '{') scope.push(i);
    else if (mask[i] === '}') scope.pop();
  }
  return scope;
};
const containsScope = (parent, child) => parent.every((brace, index) => child[index] === brace);

function tags(source, mask) {
  return [...mask.matchAll(new RegExp(`<(${id})`, 'g'))].flatMap(match => {
    const props = new Map();
    let index = match.index + match[0].length, uncertain = false;
    if (mask[index] === '<') {
      const afterGeneric = skipTypeArguments(source, mask, index);
      if (afterGeneric >= 0) index = afterGeneric;
    }
    if (index < mask.length && !/[\s/>]/.test(mask[index])) return [];
    while (index < mask.length && mask[index] !== '>') {
      if (mask[index] === '{') {
        const end = closingIndex(source, index);
        if (end < 0) return [];
        uncertain = true; index = end + 1; continue;
      }
      const prop = mask.slice(index).match(new RegExp(`^(${id})\\s*=\\s*\\{`));
      if (!prop) { index++; continue; }
      const open = index + prop[0].length - 1, end = closingIndex(source, open);
      if (end < 0) return [];
      if (props.has(prop[1])) uncertain = true;
      props.set(prop[1], source.slice(open + 1, end).trim()); index = end + 1;
    }
    return [{ name: match[1], index: match.index, props, uncertain }];
  });
}

function extractDestructuredBindingNames(patternText, names) {
  const trimmed = patternText.trim().replace(/^\.\.\./, '').trim();
  if (!trimmed) return;
  if (trimmed.startsWith('{')) {
    const close = closingIndex(trimmed, 0);
    if (close < 0) return;
    for (const entry of splitTopLevel(trimmed.slice(1, close), ',')) {
      const item = entry.trim();
      if (!item) continue;
      if (item.startsWith('...')) {
        const rest = item.slice(3).trim();
        if (isIdentifier(rest)) names.add(rest);
        continue;
      }
      const lhs = splitTopLevel(item, '=')[0].trim();
      const colonParts = splitTopLevel(lhs, ':');
      if (colonParts.length >= 2) {
        extractDestructuredBindingNames(colonParts.slice(1).join(':').trim(), names);
      } else if (isIdentifier(lhs)) {
        names.add(lhs);
      }
    }
    return;
  }
  if (trimmed.startsWith('[')) {
    const close = closingIndex(trimmed, 0);
    if (close < 0) return;
    for (const entry of splitTopLevel(trimmed.slice(1, close), ',')) {
      const item = entry.trim();
      if (!item) continue;
      const lhs = splitTopLevel(item.replace(/^\.\.\./, ''), '=')[0].trim();
      extractDestructuredBindingNames(lhs, names);
    }
    return;
  }
  const beforeDefault = splitTopLevel(trimmed, '=')[0].trim();
  const baseName = splitTopLevel(beforeDefault, ':')[0].trim().replace(/\?$/, '');
  if (isIdentifier(baseName)) names.add(baseName);
}

function extractBindingNames(paramListText) {
  const names = new Set();
  for (const raw of splitTopLevel(paramListText, ',')) {
    const trimmed = raw.trim().replace(/^\.\.\./, '');
    if (!trimmed) continue;
    const beforeDefault = splitTopLevel(trimmed, '=')[0].trim();
    if (beforeDefault.startsWith('{') || beforeDefault.startsWith('[')) {
      extractDestructuredBindingNames(beforeDefault, names);
      continue;
    }
    const name = splitTopLevel(beforeDefault, ':')[0].trim().replace(/\?$/, '');
    if (isIdentifier(name)) names.add(name);
  }
  return names;
}

// Collect ALL lexical binding scopes (functions, methods, arrows, AND `catch` blocks),
// tagging `isFunction` separately so `catch` bindings shadow variables without hijacking `return` ownership.
function collectFunctionScopes(source, mask) {
  const scopes = [];
  for (let i = 0; i < mask.length; i++) {
    if (mask[i] !== '(') continue;
    const before = mask.slice(Math.max(0, i - 32), i);
    if (/\b(?:if|while|for|switch|return|throw|new)\s*$/.test(before)) continue;
    const close = closingIndex(source, i);
    if (close < 0) continue;
    const tail = mask.slice(close + 1);
    const arrowMatch = tail.match(/^\s*(?::\s*[^;={\n]{1,120})?=>\s*/);
    if (arrowMatch) {
      const afterArrow = close + 1 + arrowMatch[0].length;
      if (mask[afterArrow] === '{') {
        const end = closingIndex(source, afterArrow);
        if (end >= 0) {
          scopes.push({ headerStart: i, bodyStart: afterArrow, bodyEnd: end, isBlock: true, isFunction: true, params: extractBindingNames(source.slice(i + 1, close)) });
        }
      } else {
        const end = expressionEnd(source, mask, afterArrow);
        scopes.push({ headerStart: i, bodyStart: afterArrow, bodyEnd: end, isBlock: false, isFunction: true, params: extractBindingNames(source.slice(i + 1, close)) });
      }
      continue;
    }
    const isCatch = /\bcatch\s*$/.test(before);
    const isFuncOrMethod = isCatch
      || /\bfunction(?:\s+[A-Za-z_$][\w$]*)?\s*(?:<[^>\n]*>\s*)?$/.test(before)
      || /(?:^|[{,;\n])\s*(?:async\s+)?[A-Za-z_$][\w$]*\s*$/.test(before);
    if (isFuncOrMethod) {
      const braceMatch = tail.match(/^\s*(?::\s*[^;={\n]{1,120})?\{/);
      if (braceMatch) {
        const openBrace = close + 1 + braceMatch[0].length - 1;
        const end = closingIndex(source, openBrace);
        if (end >= 0) {
          scopes.push({ headerStart: i, bodyStart: openBrace, bodyEnd: end, isBlock: true, isFunction: !isCatch, params: extractBindingNames(source.slice(i + 1, close)) });
        }
      }
    }
  }
  for (const match of mask.matchAll(new RegExp(`\\b(${id})\\s*=>\\s*`, 'g'))) {
    const afterArrow = match.index + match[0].length;
    if (mask[afterArrow] === '{') {
      const end = closingIndex(source, afterArrow);
      if (end >= 0) {
        scopes.push({ headerStart: match.index, bodyStart: afterArrow, bodyEnd: end, isBlock: true, isFunction: true, params: new Set([match[1]]) });
      }
    } else {
      const end = expressionEnd(source, mask, afterArrow);
      scopes.push({ headerStart: match.index, bodyStart: afterArrow, bodyEnd: end, isBlock: false, isFunction: true, params: new Set([match[1]]) });
    }
  }
  return scopes;
}

function functions(source, mask) {
  const results = [];
  // 1. Traditional function declarations: `function Name(...) { ... }`
  for (const match of mask.matchAll(new RegExp(`\\bfunction\\s+(${id})\\s*\\(`, 'g'))) {
    const open = match.index + match[0].length - 1, end = closingIndex(source, open);
    const body = /^\s*(?::\s*[^={\n]+)?\{/.exec(mask.slice(end + 1));
    if (end < 0 || !body) continue;
    const start = end + body[0].length, close = closingIndex(source, start);
    if (close >= 0) {
      results.push({ name: match[1], index: match.index, params: source.slice(open + 1, end), start, end: close, kind: 'declaration' });
    }
  }
  // 2. Block-bodied arrow function declarations: `const Name = (...) => { ... }`
  for (const decl of declarations(source)) {
    const rhs = unwrap(decl.expression);
    const arrow = splitTopLevel(rhs, '=>');
    if (arrow.length !== 2) continue;
    const rawBody = arrow[1].trim();
    if (!rawBody.startsWith('{')) continue;
    const rhsStart = source.indexOf(decl.expression, decl.index);
    if (rhsStart < 0) continue;
    const bodyOffset = decl.expression.indexOf(rawBody);
    if (bodyOffset < 0) continue;
    const start = rhsStart + bodyOffset;
    const close = closingIndex(source, start);
    if (close < 0) continue;
    const rawParams = arrow[0].trim();
    let params = rawParams;
    if (rawParams.startsWith('(')) {
      const pEnd = closingIndex(rawParams, 0);
      if (pEnd >= 0) params = rawParams.slice(1, pEnd);
    }
    results.push({ name: decl.name, index: decl.index, params, start, end: close, kind: 'arrow' });
  }
  return results;
}

function innermostBlockFunctionStart(context, at) {
  let best = null;
  for (const fn of context.allFunctionScopes) {
    if (!fn.isFunction || !fn.isBlock) continue;
    if (fn.bodyStart < at && at < fn.bodyEnd) {
      if (!best || fn.bodyStart > best.bodyStart) best = fn;
    }
  }
  return best ? best.bodyStart : -1;
}

function mutated(context, name, start, end) {
  const target = esc(name), assign = String.raw`(?:=(?!=|>)|[+?&|*/-]=|\+\+|--)`;
  return new RegExp(`\\b${target}\\s*(?:${assign}|\\.[\\w$]+\\s*${assign}|\\[[^\\]]*\\]\\s*${assign}|\\.(?:push|unshift|splice|fill|copyWithin)\\s*\\()|\\bObject\\.assign\\s*\\(\\s*${target}\\b`).test(context.mask.slice(start, end));
}

function localDeclaration(context, name, at) {
  const scope = scopeAt(context.mask, at);
  const declaration = context.declarations.filter(item => item.name === name && item.end < at && containsScope(scopeAt(context.mask, item.index), scope)).at(-1);
  if (!declaration || mutated(context, name, declaration.end, at)) return null;
  if (parameterShadow(context, name, declaration.index, at)) return null;
  return declaration;
}

function hasAnyLocalBindingAt(context, name, at, ignoreDeclIndex = -1) {
  const scope = scopeAt(context.mask, at);
  // 1. Direct declarations: `const|let|var|function name`
  for (const m of context.mask.matchAll(new RegExp(`\\b(?:const|let|var|function)\\s+(${esc(name)})\\b`, 'g'))) {
    if (m.index === ignoreDeclIndex || m.index >= at) continue;
    if (containsScope(scopeAt(context.mask, m.index), scope)) return true;
  }
  // 2. Destructured declarations: `const|let|var { hook: usePermission } = props` / `[a, b] = ...`
  for (const m of context.mask.matchAll(/\b(?:const|let|var)\s*([{[ ])/g)) {
    if (m.index === ignoreDeclIndex || m.index >= at) continue;
    if (!containsScope(scopeAt(context.mask, m.index), scope)) continue;
    let open = m.index + m[0].length - 1;
    while (open < context.mask.length && /\s/.test(context.mask[open])) open++;
    if (context.mask[open] !== '{' && context.mask[open] !== '[') continue;
    const close = closingIndex(context.source, open);
    if (close < 0 || close >= at) continue;
    const bound = new Set();
    extractDestructuredBindingNames(context.source.slice(open, close + 1), bound);
    if (bound.has(name)) return true;
  }
  return false;
}

function parameterShadow(context, name, start, at) {
  // Only count function/arrow scopes whose body actually encloses `at` (and began at or after `start`).
  return context.allFunctionScopes.some(fn =>
    fn.headerStart >= start
    && fn.bodyStart <= at
    && at < fn.bodyEnd
    && fn.params.has(name));
}

function metaEntityReadConstantValid(context, at) {
  if (parameterShadow(context, 'META_ENTITY_READ', 0, at)) return false;
  const scope = scopeAt(context.mask, at);
  // Reject if `META_ENTITY_READ` is declared via let/var or destructured binding (e.g. `const { key: META_ENTITY_READ } = props`)
  for (const m of context.mask.matchAll(/\b(?:let|var)\s+META_ENTITY_READ\b/g)) {
    if (m.index < at && containsScope(scopeAt(context.mask, m.index), scope)) return false;
  }
  const decl = localDeclaration(context, 'META_ENTITY_READ', at);
  if (hasAnyLocalBindingAt(context, 'META_ENTITY_READ', at, decl ? decl.index : -1)) return false;
  if (!decl) return true;
  const val = unwrap(decl.expression);
  return val === "'meta.entity.read'" || val === '"meta.entity.read"';
}

function canUseEntityOperationValidAt(context, at) {
  if (parameterShadow(context, 'canUseEntityOperation', 0, at)) return false;
  // Reject destructured local shadowing (`const { fn: canUseEntityOperation } = props`)
  for (const m of context.mask.matchAll(/\b(?:const|let|var)\s*([{[ ])/g)) {
    if (m.index >= at || !containsScope(scopeAt(context.mask, m.index), scopeAt(context.mask, at))) continue;
    let open = m.index + m[0].length - 1;
    while (open < context.mask.length && /\s/.test(context.mask[open])) open++;
    if (context.mask[open] !== '{' && context.mask[open] !== '[') continue;
    const close = closingIndex(context.source, open);
    if (close < 0 || close >= at) continue;
    const bound = new Set();
    extractDestructuredBindingNames(context.source.slice(open, close + 1), bound);
    if (bound.has('canUseEntityOperation')) return false;
  }
  return true;
}

function permissionCall(value, item, contextCanUse = [], metaConstantAllowed = true, directCanUseAllowed = true) {
  const call = parseCall(value);
  if (!call) return false;
  const allowedKeys = metaConstantAllowed
    ? ['META_ENTITY_READ', '"meta.entity.read"', "'meta.entity.read'"]
    : ['"meta.entity.read"', "'meta.entity.read'"];
  if (directCanUseAllowed && call.name === 'canUseEntityOperation' && call.args.length === 3) {
    return allowedKeys.includes(unwrap(call.args[2]))
      && (!item || [`${item}.entityKey`, `${item}.key`].includes(unwrap(call.args[1])));
  }
  if (call.args.length === 2 && contextCanUse.includes(call.name)) {
    return allowedKeys.includes(unwrap(call.args[1]))
      && (!item || [`${item}.entityKey`, `${item}.key`].includes(unwrap(call.args[0])));
  }
  return false;
}

function gateProof(context, expression, at, contextCanUse = []) {
  const metaAllowed = metaEntityReadConstantValid(context, at);
  const directAllowed = canUseEntityOperationValidAt(context, at);
  return requiresGate(expression, atom => {
    if (permissionCall(atom, undefined, contextCanUse, metaAllowed, directAllowed)) return true;
    if (!isIdentifier(atom)) return false;
    const declaration = localDeclaration(context, atom, at);
    return Boolean(declaration && requiresGate(declaration.expression, value => permissionCall(value, undefined, contextCanUse, metaAllowed, directAllowed)));
  });
}

function collectionProof(context, expression, at, contextCanUse = []) {
  const metaAllowed = metaEntityReadConstantValid(context, at);
  const directAllowed = canUseEntityOperationValidAt(context, at);
  let value = unwrap(expression);
  if (isIdentifier(value)) {
    const declaration = localDeclaration(context, value, at);
    if (!declaration) return false;
    value = unwrap(declaration.expression);
  }
  const filter = parseCall(value);
  if (!filter?.name.endsWith('.filter') || filter.args.filter(Boolean).length !== 1) return false;
  const arrow = splitTopLevel(filter.args[0], '=>'), item = unwrap(arrow[0] ?? '').replace(/:\s*[^,)]+$/, '').trim();
  return arrow.length === 2 && isIdentifier(item) && requiresGate(arrow[1], atom => permissionCall(atom, item, contextCanUse, metaAllowed, directAllowed));
}

function resolveRelativeTarget(fromFile, specifier, contexts) {
  if (!specifier.startsWith('.')) return null;
  const raw = path.resolve(path.dirname(fromFile), specifier);
  // Apply module-kind specific extension resolution, failing closed when ambiguous
  // (e.g. if both `Foo.js` and `Foo.tsx` coexist in the same directory).
  let candidates = [];
  if (/\.(?:js|jsx)$/i.test(raw)) {
    const stem = raw.replace(/\.(?:js|jsx)$/i, '');
    candidates = [...new Set([raw, `${stem}.tsx`, `${stem}.ts`, `${stem}.jsx`, `${stem}.js`])];
  } else if (/\.mjs$/i.test(raw)) {
    const stem = raw.replace(/\.mjs$/i, '');
    candidates = [...new Set([raw, `${stem}.mts`, `${stem}.mjs`])];
  } else if (/\.cjs$/i.test(raw)) {
    const stem = raw.replace(/\.cjs$/i, '');
    candidates = [...new Set([raw, `${stem}.cts`, `${stem}.cjs`])];
  } else {
    candidates = [raw, ...['.tsx', '.jsx', '.ts', '.js', '.mts', '.mjs', '/index.tsx', '/index.jsx', '/index.ts', '/index.js']
      .map(suffix => raw + suffix)];
  }
  const matched = contexts.filter(candidate => candidates.includes(candidate.file));
  return matched.length === 1 ? matched[0] : null;
}

function exportedNames(context) {
  const names = new Set();
  for (const match of context.mask.matchAll(/\bexport\s*\{([^}]+)\}(?!\s*from\b)/g)) {
    for (const part of context.source.slice(match.index + match[0].indexOf('{') + 1, match.index + match[0].indexOf('}')).split(',')) {
      const pieces = part.trim().split(/\s+as\s+/).map(s => s.trim()).filter(Boolean);
      if (pieces.length === 1 && isIdentifier(pieces[0])) names.add(pieces[0]);
      else if (pieces.length === 2 && isIdentifier(pieces[0]) && isIdentifier(pieces[1])) {
        names.add(`${pieces[0]}::${pieces[1]}`);
      }
    }
  }
  return names;
}

function publicExportNames(context, localName, inlineExport) {
  const namedExports = exportedNames(context);
  const out = new Set();
  if (inlineExport) out.add(localName);
  if (namedExports.has(localName)) out.add(localName);
  for (const entry of namedExports) {
    if (entry.startsWith(`${localName}::`)) out.add(entry.slice(localName.length + 2));
  }
  return [...out];
}

function importedComponent(context, name, contexts) {
  const imports = /\bimport\s*\{([^}]+)\}\s*from\s*(['"])([^'"]+)\2/g;
  for (const match of context.source.matchAll(imports)) {
    if (context.mask.slice(match.index, match.index + 6) !== 'import' || !match[3].startsWith('.')) continue;
    const binding = match[1].split(',').map(part => part.trim().split(/\s+as\s+/)).find(parts => parts.at(-1) === name);
    if (!binding) continue;
    const resolved = resolveRelativeTarget(context.file, match[3], contexts);
    if (!resolved) return null;
    const definition = resolved.functions.find(fn => fn.kind === 'declaration' && fn.name === binding[0] && /\bexport\s*$/.test(resolved.mask.slice(0, fn.index)));
    return definition ? { context: resolved, definition } : null;
  }
  return null;
}

function extractBodyReturnExpression(body) {
  const trimmed = unwrap(body);
  if (!trimmed.startsWith('{') || closingIndex(trimmed, 0) !== trimmed.length - 1) return trimmed;
  const inner = trimmed.slice(1, -1).trim();
  const ret = inner.match(/^return(?![\w$])\s*([\s\S]+?);?$/);
  return ret ? ret[1].trim() : null;
}

function parseInlineObjectEntries(objectLiteral) {
  const value = unwrap(objectLiteral);
  if (!value.startsWith('{') || closingIndex(value, 0) !== value.length - 1) return null;
  const rawEntries = splitTopLevel(value.slice(1, -1), ',').map(e => e.trim()).filter(Boolean);
  const parsed = [];
  for (const entry of rawEntries) {
    // Spreads or computed keys can overwrite or introduce arbitrary methods -> fail closed.
    if (entry.startsWith('...') || entry.startsWith('[')) return null;
    // Shorthand method: `[async] canUse(entityKey, permissionKey) { return ...; }`
    const shorthand = entry.match(new RegExp(`^(?:(async)\\s+)?(${id})\\s*\\(`));
    if (shorthand) {
      const isAsync = Boolean(shorthand[1]);
      const openParen = shorthand[0].length - 1;
      const closeParen = closingIndex(entry, openParen);
      if (closeParen < 0) return null;
      const afterParen = entry.slice(closeParen + 1);
      const bodyStartOffset = afterParen.indexOf('{');
      if (bodyStartOffset < 0) return null;
      const bodyStart = closeParen + 1 + bodyStartOffset;
      const bodyEnd = closingIndex(entry, bodyStart);
      if (bodyEnd !== entry.length - 1) return null;
      const params = splitTopLevel(entry.slice(openParen + 1, closeParen), ',')
        .map(p => p.split(/[:=]/)[0].trim())
        .filter(Boolean);
      parsed.push({ name: shorthand[2], kind: 'method', async: isAsync, params, body: entry.slice(bodyStart, bodyEnd + 1) });
      continue;
    }
    const pair = splitTopLevel(entry, ':');
    if (pair.length === 1 && isIdentifier(entry)) {
      parsed.push({ name: entry, kind: 'opaque', raw: entry });
      continue;
    }
    if (pair.length >= 2) {
      const key = pair[0].trim().replace(/^['"`]|['"`]$/g, '');
      if (!isIdentifier(key)) return null;
      const rhs = unwrap(pair.slice(1).join(':'));
      const arrow = splitTopLevel(rhs, '=>');
      if (arrow.length === 2) {
        let lhs = arrow[0].trim();
        let isAsync = false;
        if (/^async\b/.test(lhs)) {
          isAsync = true;
          lhs = lhs.replace(/^async\s+/, '').trim();
        }
        const params = splitTopLevel(unwrap(lhs), ',').map(p => p.split(/[:=]/)[0].trim()).filter(Boolean);
        parsed.push({ name: key, kind: 'method', async: isAsync, params, body: arrow[1].trim() });
      } else {
        parsed.push({ name: key, kind: 'opaque', raw: rhs });
      }
      continue;
    }
    return null;
  }
  return parsed;
}

function delegatesDirectlyToCanUseEntityOperation(method, allEntries, memoDeps, context, providerAt) {
  if (method.async) return false;
  if (method.params.length !== 2 || !method.params.every(isIdentifier)) return false;
  if (parameterShadow(context, 'canUseEntityOperation', 0, providerAt)) return false;
  if (hasAnyLocalBindingAt(context, 'canUseEntityOperation', providerAt)) return false;
  const [entityParam, permissionParam] = method.params;
  const expression = extractBodyReturnExpression(method.body);
  if (!expression) return false;

  // Bind the 1st argument (`access`) to the Provider's actual access state:
  // 1. If the provided object exposes an `access` property, the 1st argument MUST match it.
  // 2. If built inside `useMemo(..., [deps])`, the 1st argument (or its root object) MUST appear in `deps`.
  const exposedAccessEntry = allEntries.find(e => e.name === 'access' && e.kind === 'opaque');
  const exposedAccessExpr = exposedAccessEntry ? unwrap(exposedAccessEntry.raw) : null;

  return requiresGate(expression, atom => {
    const call = parseCall(atom);
    if (call?.name !== 'canUseEntityOperation' || call.args.length !== 3) return false;
    if (unwrap(call.args[1]) !== entityParam || unwrap(call.args[2]) !== permissionParam) return false;
    const accessArg = unwrap(call.args[0]);
    if (!isMemberOrIdentifier(accessArg)) return false;
    if (exposedAccessExpr && accessArg !== exposedAccessExpr) return false;
    if (memoDeps !== null) {
      const rootId = accessArg.split('.')[0];
      if (!memoDeps.includes(accessArg) && !memoDeps.includes(rootId)) return false;
    }
    return true;
  });
}

function fallbackMethodIsFalse(fallbackObject, methodName, allowNullish = false) {
  const value = unwrap(fallbackObject);
  if (value === 'null' || value === 'undefined') return allowNullish;
  // Require a spread-free inline object literal with an explicit synchronous `methodName` returning `false`.
  const entries = parseInlineObjectEntries(value);
  if (!entries) return false;
  const matching = entries.filter(item => item.name === methodName);
  if (matching.length !== 1 || matching[0].kind !== 'method' || matching[0].async) return false;
  const expression = extractBodyReturnExpression(matching[0].body);
  return expression !== null && unwrap(expression) === 'false';
}

function stripUseMemoTypeArgs(expr) {
  const head = expr.match(/^useMemo\s*</);
  if (!head) return expr;
  const mask = codeMask(expr);
  const afterGeneric = skipTypeArguments(expr, mask, head[0].length - 1);
  if (afterGeneric < 0) return expr;
  return `useMemo${expr.slice(afterGeneric)}`;
}

function extractMemoDeps(depsArg) {
  const trimmed = unwrap(depsArg ?? '');
  if (!trimmed.startsWith('[') || closingIndex(trimmed, 0) !== trimmed.length - 1) return [];
  return splitTopLevel(trimmed.slice(1, -1), ',').map(s => unwrap(s)).filter(Boolean);
}

function extractFactoryReturnedObjectLiteral(context, factoryExpr, at) {
  let rawFactory = unwrap(factoryExpr);
  if (isIdentifier(rawFactory)) {
    const decl = localDeclaration(context, rawFactory, at);
    if (decl) {
      rawFactory = unwrap(decl.expression);
    } else {
      const fn = context.functions.find(f => f.kind === 'declaration' && f.name === rawFactory && containsScope(scopeAt(context.mask, f.index), scopeAt(context.mask, at)));
      if (!fn) return null;
      rawFactory = `(${fn.params}) => ${context.source.slice(fn.start, fn.end + 1)}`;
    }
  }
  const arrow = splitTopLevel(rawFactory, '=>');
  if (arrow.length !== 2) return null;
  const rawBody = arrow[1].trim();
  const body = unwrap(rawBody);
  if (rawBody.startsWith('(') && body.startsWith('{') && closingIndex(body, 0) === body.length - 1) {
    return body;
  }
  if (body.startsWith('{') && closingIndex(body, 0) === body.length - 1) {
    const bodyMask = codeMask(body);
    const returns = [...bodyMask.matchAll(/\breturn(?![\w$])/g)];
    const objectReturns = [];
    let lastReturnEnd = -1;
    for (const ret of returns) {
      if (ret.index < lastReturnEnd) continue;
      const start = ret.index + ret[0].length;
      const expr = splitTopLevel(body.slice(start, -1), ';')[0];
      lastReturnEnd = start + expr.length;
      const returned = unwrap(expr);
      if (returned === 'null' || returned === 'undefined') continue;
      if (returned.startsWith('{') && closingIndex(returned, 0) === returned.length - 1) {
        objectReturns.push(returned);
      } else {
        return null;
      }
    }
    return objectReturns.length === 1 ? objectReturns[0] : null;
  }
  return null;
}

function extractProvidedObjectInfo(context, valueExpression, at) {
  let expr = unwrap(valueExpression);
  let exprAt = at;
  if (isIdentifier(expr)) {
    const decl = localDeclaration(context, expr, at);
    if (!decl) return null;
    expr = unwrap(decl.expression);
    exprAt = decl.index;
  }
  if (expr.startsWith('{') && closingIndex(expr, 0) === expr.length - 1) {
    return { objectLiteral: expr, memoDeps: null };
  }
  const memoCall = parseCall(stripUseMemoTypeArgs(expr));
  if (memoCall?.name === 'useMemo' && memoCall.args.length >= 2) {
    const objectLiteral = extractFactoryReturnedObjectLiteral(context, memoCall.args[0], exprAt);
    if (!objectLiteral) return null;
    return { objectLiteral, memoDeps: extractMemoDeps(memoCall.args[1]) };
  }
  return null;
}

function providerOverridesCanUseEntityOperation(context) {
  return /\b(?:const|let|var|function)\s+canUseEntityOperation\b/.test(context.mask);
}

function contextDefaultValueSafe(context, ctxName, methodName) {
  const decl = context.declarations.find(item => item.name === ctxName);
  if (!decl) return false;
  const call = parseCall(decl.expression);
  if (!call || (call.name !== 'createContext' && call.name !== 'React.createContext')) return false;
  const defaultArg = call.args[0];
  if (!defaultArg || !defaultArg.trim()) return true;
  return fallbackMethodIsFalse(defaultArg, methodName, true);
}

function evaluateProviderTagSafeMethods(context, ctxName, tagStart, tagContentEnd) {
  let idx = tagStart;
  let valueExpr = null;
  let uncertain = false;
  while (idx < tagContentEnd) {
    if (context.mask[idx] === '{') {
      const end = closingIndex(context.source, idx);
      if (end < 0) { uncertain = true; break; }
      uncertain = true;
      idx = end + 1;
      continue;
    }
    const valProp = context.mask.slice(idx).match(/^value\s*=\s*\{/);
    if (valProp) {
      const open = idx + valProp[0].length - 1;
      const end = closingIndex(context.source, open);
      if (end < 0) { uncertain = true; break; }
      if (valueExpr !== null) uncertain = true;
      valueExpr = context.source.slice(open + 1, end);
      idx = end + 1;
      continue;
    }
    idx++;
  }
  if (uncertain || valueExpr === null || providerOverridesCanUseEntityOperation(context)) {
    return new Set();
  }
  const info = extractProvidedObjectInfo(context, valueExpr, tagStart);
  if (!info) return new Set();
  const entries = parseInlineObjectEntries(info.objectLiteral);
  if (!entries) return new Set();
  const counts = new Map();
  for (const entry of entries) counts.set(entry.name, (counts.get(entry.name) ?? 0) + 1);
  return new Set(
    entries
      .filter(entry => entry.kind === 'method' && counts.get(entry.name) === 1
        && delegatesDirectlyToCanUseEntityOperation(entry, entries, info.memoDeps, context, tagStart))
      .map(entry => entry.name),
  );
}

function collectProviderTagsForName(context, localCtxName) {
  const results = [];
  const pattern = new RegExp(`<${esc(localCtxName)}\\.Provider\\b`, 'g');
  for (const match of context.mask.matchAll(pattern)) {
    const start = match.index + match[0].length;
    let end = start;
    while (end < context.mask.length && context.mask[end] !== '>') {
      if (context.mask[end] === '{') {
        const close = closingIndex(context.source, end);
        if (close < 0) break;
        end = close + 1;
        continue;
      }
      end++;
    }
    results.push(evaluateProviderTagSafeMethods(context, localCtxName, start, end));
  }
  return results;
}

function collectExternalProviderMethodSets(providerContext, ctxPublicNames, contexts) {
  if (!ctxPublicNames.length) return [];
  const sets = [];
  const namedImports = /\bimport\s*\{([^}]+)\}\s*from\s*(['"])([^'"]+)\2/g;
  const nsImports = /\bimport\s*\*\s*as\s+([A-Za-z_$][\w$]*)\s+from\s*(['"])([^'"]+)\2/g;
  for (const other of contexts) {
    if (other.file === providerContext.file) continue;
    for (const match of other.source.matchAll(namedImports)) {
      if (other.mask.slice(match.index, match.index + 6) !== 'import' || !match[3].startsWith('.')) continue;
      const resolved = resolveRelativeTarget(other.file, match[3], contexts);
      if (!resolved || resolved.file !== providerContext.file) continue;
      for (const part of match[1].split(',')) {
        const clean = part.trim();
        if (!clean || /^type\s+/.test(clean)) continue;
        const pieces = clean.split(/\s+as\s+/).map(s => s.trim()).filter(Boolean);
        if (pieces.length && ctxPublicNames.includes(pieces[0])) {
          sets.push(...collectProviderTagsForName(other, pieces.at(-1)));
        }
      }
    }
    for (const match of other.source.matchAll(nsImports)) {
      if (other.mask.slice(match.index, match.index + 6) !== 'import' || !match[2].startsWith('.')) continue;
      const resolved = resolveRelativeTarget(other.file, match[2], contexts);
      if (!resolved || resolved.file !== providerContext.file) continue;
      for (const pub of ctxPublicNames) {
        sets.push(...collectProviderTagsForName(other, `${match[1]}.${pub}`));
      }
    }
  }
  return sets;
}

function findProvenContextCanUseHooks(contexts) {
  const hooks = [];
  for (const context of contexts) {
    if (providerOverridesCanUseEntityOperation(context)) continue;

    // Identify all `createContext(...)` declarations in this file and intersect ALL Providers
    // across both this file and any other file importing an exported Context.
    const providers = new Map();
    for (const decl of context.declarations) {
      const call = parseCall(decl.expression);
      if (!call || (call.name !== 'createContext' && call.name !== 'React.createContext')) continue;
      const ctxName = decl.name;
      const inlineExport = /\bexport\s+$/.test(context.mask.slice(Math.max(0, decl.index - 16), decl.index));
      const ctxPublicNames = publicExportNames(context, ctxName, inlineExport);
      const allProviderSets = [
        ...collectProviderTagsForName(context, ctxName),
        ...collectExternalProviderMethodSets(context, ctxPublicNames, contexts),
      ];
      if (!allProviderSets.length) continue;
      let intersection = new Set(allProviderSets[0]);
      for (const nextSet of allProviderSets.slice(1)) {
        intersection = new Set([...intersection].filter(m => nextSet.has(m)));
      }
      if (intersection.size > 0) providers.set(ctxName, intersection);
    }
    if (!providers.size) continue;

    const hookDecls = [
      ...context.declarations.map(d => ({
        name: d.name,
        declIndex: d.index,
        inlineExport: /\bexport\s+$/.test(context.mask.slice(Math.max(0, d.index - 16), d.index)),
        expression: d.expression,
      })),
      ...context.functions.filter(fn => fn.kind === 'declaration').map(fn => ({
        name: fn.name,
        declIndex: fn.index,
        inlineExport: /\bexport\s+$/.test(context.mask.slice(Math.max(0, fn.index - 16), fn.index)),
        expression: `(${fn.params}) => ${context.source.slice(fn.start, fn.end + 1)}`,
      })),
    ];

    for (const hook of hookDecls) {
      const arrow = splitTopLevel(unwrap(hook.expression), '=>');
      if (arrow.length !== 2) continue;
      const bodyExpr = extractBodyReturnExpression(arrow[1]);
      if (!bodyExpr) continue;
      const coalesce = splitTopLevel(bodyExpr, '??');
      // Reject multi-branch coalescing (`useContext(Ctx) ?? a ?? b`) — fail closed.
      if (coalesce.length > 2) continue;
      const useCtxCall = parseCall(coalesce[0]);
      if (!useCtxCall || (useCtxCall.name !== 'useContext' && useCtxCall.name !== 'React.useContext') || useCtxCall.args.length !== 1) continue;
      const ctxName = unwrap(useCtxCall.args[0]);
      const methods = providers.get(ctxName);
      if (!methods || !methods.size) continue;
      const fallback = coalesce.length === 2 ? unwrap(coalesce[1]) : null;
      const publicNames = publicExportNames(context, hook.name, hook.inlineExport);
      for (const methodName of methods) {
        if (!contextDefaultValueSafe(context, ctxName, methodName)) continue;
        // An explicit object fallback after `??` must explicitly define `methodName` returning `false` (no `{}` or async).
        if (fallback && !fallbackMethodIsFalse(fallback, methodName, false)) continue;
        hooks.push({
          file: context.file,
          localName: hook.name,
          declIndex: hook.declIndex,
          exportedNames: publicNames,
          methodName,
        });
      }
    }
  }
  return hooks;
}

function resolveContextCanUseCalls(context, contexts, provenHooks, at) {
  // localHookName -> { methods: Set<string>, ownDeclIndex: number (-1 if imported) }
  const reachable = new Map();
  const addReachable = (localHookName, methodName, ownDeclIndex) => {
    if (!reachable.has(localHookName)) {
      reachable.set(localHookName, { methods: new Set(), ownDeclIndex });
    }
    reachable.get(localHookName).methods.add(methodName);
  };
  for (const hook of provenHooks) {
    if (hook.file === context.file) addReachable(hook.localName, hook.methodName, hook.declIndex);
  }
  const imports = /\bimport\s*\{([^}]+)\}\s*from\s*(['"])([^'"]+)\2/g;
  for (const match of context.source.matchAll(imports)) {
    if (context.mask.slice(match.index, match.index + 6) !== 'import' || !match[3].startsWith('.')) continue;
    const resolved = resolveRelativeTarget(context.file, match[3], contexts);
    if (!resolved) continue;
    for (const part of match[1].split(',')) {
      const clean = part.trim();
      if (!clean || /^type\s+/.test(clean)) continue;
      const pieces = clean.split(/\s+as\s+/).map(s => s.trim()).filter(Boolean);
      if (!pieces.length) continue;
      const importedName = pieces[0];
      const localName = pieces.at(-1);
      for (const hook of provenHooks) {
        if (hook.file === resolved.file && hook.exportedNames.includes(importedName)) {
          addReachable(localName, hook.methodName, -1);
        }
      }
    }
  }
  if (!reachable.size) return [];

  const scope = scopeAt(context.mask, at);
  const callNames = [];

  const hookIsUnshadowed = (hookName, useIndex) => {
    const entry = reachable.get(hookName);
    if (!entry) return false;
    if (parameterShadow(context, hookName, 0, useIndex)) return false;
    if (hasAnyLocalBindingAt(context, hookName, useIndex, entry.ownDeclIndex)) return false;
    return true;
  };

  // 1. `const permission = usePermission();` (with optional TS type annotation)
  for (const decl of context.declarations) {
    if (decl.end >= at || !containsScope(scopeAt(context.mask, decl.index), scope)) continue;
    const call = parseCall(decl.expression);
    if (!call || call.args.filter(Boolean).length !== 0 || !hookIsUnshadowed(call.name, decl.index)) continue;
    if (mutated(context, decl.name, decl.end, at) || parameterShadow(context, decl.name, decl.index, at)) continue;
    for (const methodName of reachable.get(call.name).methods) {
      callNames.push(`${decl.name}.${methodName}`);
    }
  }

  // 2. `const { canUse } = usePermission();` — use ASI-aware expressionEnd so multiline `.other` is rejected!
  const destructPattern = /\bconst\s*\{([^}]+)\}\s*(?::\s*[^=\n]+)?=\s*/g;
  for (const match of context.mask.matchAll(destructPattern)) {
    const rhsStart = match.index + match[0].length;
    if (rhsStart >= at || !containsScope(scopeAt(context.mask, match.index), scope)) continue;
    const rhsEnd = Math.min(at, expressionEnd(context.source, context.mask, rhsStart));
    const rhsRaw = context.source.slice(rhsStart, rhsEnd).trim();
    const call = parseCall(rhsRaw);
    if (!call || call.args.filter(Boolean).length !== 0 || !hookIsUnshadowed(call.name, match.index)) continue;
    const allowedMethods = reachable.get(call.name).methods;
    const braceInner = context.source.slice(match.index + match[0].indexOf('{') + 1, match.index + match[0].indexOf('}'));
    for (const part of braceInner.split(',')) {
      const trimmed = part.trim();
      if (!trimmed || trimmed.includes('=')) continue;
      const pieces = trimmed.split(':').map(s => s.trim()).filter(Boolean);
      if (pieces.length < 1 || pieces.length > 2 || !pieces.every(isIdentifier)) continue;
      const [prop, alias = prop] = pieces;
      if (!allowedMethods.has(prop)) continue;
      if (mutated(context, alias, rhsEnd, at) || parameterShadow(context, alias, match.index, at)) continue;
      callNames.push(alias);
    }
  }
  return [...new Set(callNames)];
}

function forwardedProps(context, definition) {
  const params = definition.params.trim();
  if (!params.startsWith('{')) return [];
  const end = closingIndex(params, 0);
  if (end < 0 || !/^\s*(?::\s*[\w.<>]+)?\s*$/.test(params.slice(end + 1))) return [];
  const navigation = renderedNavigation(context, definition);
  if (!navigation.length || navigation.some(tag => tag.uncertain)) return [];
  const bindings = splitTopLevel(params.slice(1, end), ',').map(part => part.split(':').map(value => value.trim()));
  return bindings.filter(parts => parts.length <= 2 && parts.every(isIdentifier)).flatMap(([prop, alias = prop]) => {
    if (mutated(context, alias, definition.start, definition.end)) return [];
    return navigation.every(tag => !parameterShadow(context, alias, definition.start, tag.index)
      && [...tag.props].some(([key, value]) => collectionProps.has(key) && value === alias)) ? [prop] : [];
  });
}

function renderedTags(context, definition) {
  // Include ALL returns belonging to `definition` (including returns inside `if`/`else`/`switch`
  // blocks), while excluding returns inside nested inner functions/callbacks.
  const returns = [...context.mask.matchAll(/\breturn(?![\w$])/g)]
    .filter(match => definition.start < match.index
      && match.index < definition.end
      && innermostBlockFunctionStart(context, match.index) === definition.start)
    .map(match => {
      let start = match.index + match[0].length;
      while (start < definition.end && /[ \t]/.test(context.source[start])) start++;
      const end = Math.min(definition.end, expressionEnd(context.source, context.mask, start));
      const expression = context.source.slice(start, end);
      return { start, end, returnIndex: match.index, expression: codeMask(expression) };
    });
  return context.tags.filter(tag => definition.start < tag.index && tag.index < definition.end
    && returns.some(result => (result.start <= tag.index && tag.index < result.end)
      || context.declarations.some(declaration => definition.start < declaration.index
        && declaration.index < tag.index
        && tag.index < declaration.end
        && declaration.end < result.returnIndex
        && splitTopLevel(declaration.expression, '=>').length === 1
        && (unwrap(declaration.expression).startsWith('<') || splitTopLevel(declaration.expression, '?').length === 2)
        && innermostBlockFunctionStart(context, declaration.index) === definition.start
        && containsScope(scopeAt(context.mask, declaration.index), scopeAt(context.mask, result.returnIndex))
        && (new RegExp(`\\{\\s*${esc(declaration.name)}\\s*\\}`).test(result.expression)
          || unwrap(result.expression) === declaration.name))));
}

function renderedNavigation(context, definition) {
  return renderedTags(context, definition).filter(tag => isNavigation(tag.name)
    && (tag.uncertain || [...tag.props.keys()].some(prop => collectionProps.has(prop))));
}

export function navigationGate(entries) {
  const contexts = entries.map(entry => {
    const source = stripComments(entry.source), mask = codeMask(source);
    return {
      file: path.resolve(entry.file),
      source,
      mask,
      declarations: declarations(source),
      functions: functions(source, mask),
      allFunctionScopes: collectFunctionScopes(source, mask),
      tags: tags(source, mask),
    };
  });
  const provenHooks = findProvenContextCanUseHooks(contexts);
  return contexts.some(context => {
    const surfaces = new Map();
    for (const tag of context.tags) {
      const owner = context.functions.filter(fn => fn.start < tag.index && tag.index < fn.end).at(-1);
      if (owner && !renderedTags(context, owner).includes(tag)) continue;
      const contextCanUse = resolveContextCanUseCalls(context, contexts, provenHooks, tag.index);
      let proof;
      if (isNavigation(tag.name)) {
        if (!tag.uncertain && ![...tag.props.keys()].some(prop => collectionProps.has(prop) || ['visible', 'enabled'].includes(prop))) continue;
        proof = !tag.uncertain && (['visible', 'enabled'].some(prop => tag.props.has(prop) && gateProof(context, tag.props.get(prop), tag.index, contextCanUse))
          || [...tag.props].some(([prop, value]) => collectionProps.has(prop) && collectionProof(context, value, tag.index, contextCanUse)));
      } else {
        const local = context.functions.find(fn => fn.kind === 'declaration' && fn.name === tag.name && containsScope(scopeAt(context.mask, fn.index), scopeAt(context.mask, tag.index)));
        const target = local ? { context, definition: local } : importedComponent(context, tag.name, contexts);
        if (!target || !renderedNavigation(target.context, target.definition).length) continue;
        proof = !tag.uncertain && forwardedProps(target.context, target.definition).some(prop => tag.props.has(prop) && collectionProof(context, tag.props.get(prop), tag.index, contextCanUse));
      }
      const key = owner?.start ?? -1;
      surfaces.set(key, [...(surfaces.get(key) ?? []), proof]);
    }
    return [...surfaces.values()].some(proofs => proofs.length && proofs.every(Boolean));
  });
}
