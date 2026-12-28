// Bounded navigation evidence: local boolean gates/filters, one imported or
// local function component forwarding a destructured collection prop unchanged,
// and strictly proven context-hook wrappers delegating directly to canUseEntityOperation.
import path from 'node:path';
import {
  closingIndex,
  codeMask,
  declarations,
  escapePattern as esc,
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

function mutated(context, name, start, end) {
  const target = esc(name), assign = String.raw`(?:=(?!=|>)|[+?&|*/-]=|\+\+|--)`;
  return new RegExp(`\\b${target}\\s*(?:${assign}|\\.[\\w$]+\\s*${assign}|\\[[^\\]]*\\]\\s*${assign}|\\.(?:push|unshift|splice|fill|copyWithin)\\s*\\()|\\bObject\\.assign\\s*\\(\\s*${target}\\b`).test(context.mask.slice(start, end));
}

function localDeclaration(context, name, at) {
  const scope = scopeAt(context.mask, at);
  const declaration = context.declarations.filter(item => item.name === name && item.end < at && containsScope(scopeAt(context.mask, item.index), scope)).at(-1);
  if (!declaration || mutated(context, name, declaration.end, at)) return null;
  if (parameterShadow(context, name, declaration.end, at)) return null;
  return declaration;
}

function parameterShadow(context, name, start, at) {
  const binding = new RegExp(`\\b${esc(name)}\\b`);
  if (context.functions.some(fn => fn.index >= start && fn.start < at && at < fn.end && binding.test(fn.params))) return true;
  // Also check inline arrow callbacks (including single-param `(usePermission) =>` or `usePermission =>`)
  return [...context.mask.slice(start, at).matchAll(new RegExp(`(${id}|\\([^()]*\\))\\s*=>`, 'g'))]
    .some(match => binding.test(match[1]));
}

function metaEntityReadConstantValid(context, at) {
  // Reject if the consumer locally shadows `META_ENTITY_READ` to a different value.
  const decl = localDeclaration(context, 'META_ENTITY_READ', at);
  if (!decl) return true;
  const val = unwrap(decl.expression);
  return val === "'meta.entity.read'" || val === '"meta.entity.read"';
}

function permissionCall(value, item, contextCanUse = [], metaConstantAllowed = true) {
  const call = parseCall(value);
  if (!call) return false;
  const allowedKeys = metaConstantAllowed
    ? ['META_ENTITY_READ', '"meta.entity.read"', "'meta.entity.read'"]
    : ['"meta.entity.read"', "'meta.entity.read'"];
  if (call.name === 'canUseEntityOperation' && call.args.length === 3) {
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
  return requiresGate(expression, atom => {
    if (permissionCall(atom, undefined, contextCanUse, metaAllowed)) return true;
    if (!isIdentifier(atom)) return false;
    const declaration = localDeclaration(context, atom, at);
    return Boolean(declaration && requiresGate(declaration.expression, value => permissionCall(value, undefined, contextCanUse, metaAllowed)));
  });
}

function collectionProof(context, expression, at, contextCanUse = []) {
  const metaAllowed = metaEntityReadConstantValid(context, at);
  let value = unwrap(expression);
  if (isIdentifier(value)) {
    const declaration = localDeclaration(context, value, at);
    if (!declaration) return false;
    value = unwrap(declaration.expression);
  }
  const filter = parseCall(value);
  if (!filter?.name.endsWith('.filter') || filter.args.filter(Boolean).length !== 1) return false;
  const arrow = splitTopLevel(filter.args[0], '=>'), item = unwrap(arrow[0] ?? '').replace(/:\s*[^,)]+$/, '').trim();
  return arrow.length === 2 && isIdentifier(item) && requiresGate(arrow[1], atom => permissionCall(atom, item, contextCanUse, metaAllowed));
}

function resolveRelativeTarget(fromFile, specifier, contexts) {
  if (!specifier.startsWith('.')) return null;
  const raw = path.resolve(path.dirname(fromFile), specifier);
  // 1. Prefer exact path match first.
  const exact = contexts.filter(candidate => candidate.file === raw);
  if (exact.length === 1) return exact[0];

  // 2. Apply module-kind specific extension resolution (`.js`/`.jsx` -> `.ts`/`.tsx`, `.mjs` -> `.mts`, `.cjs` -> `.cts`).
  let candidates = [];
  if (/\.(?:js|jsx)$/i.test(raw)) {
    const stem = raw.replace(/\.(?:js|jsx)$/i, '');
    candidates = [`${stem}.tsx`, `${stem}.ts`, `${stem}.jsx`, `${stem}.js`];
  } else if (/\.mjs$/i.test(raw)) {
    const stem = raw.replace(/\.mjs$/i, '');
    candidates = [`${stem}.mts`, `${stem}.mjs`];
  } else if (/\.cjs$/i.test(raw)) {
    const stem = raw.replace(/\.cjs$/i, '');
    candidates = [`${stem}.cts`, `${stem}.cjs`];
  } else {
    candidates = ['.tsx', '.jsx', '.ts', '.js', '.mts', '.mjs', '/index.tsx', '/index.jsx', '/index.ts', '/index.js']
      .map(suffix => raw + suffix);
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
    // Shorthand method: `canUse(entityKey, permissionKey) { return ...; }`
    const shorthand = entry.match(new RegExp(`^(${id})\\s*\\(`));
    if (shorthand) {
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
      parsed.push({ name: shorthand[1], kind: 'method', params, body: entry.slice(bodyStart, bodyEnd + 1) });
      continue;
    }
    const pair = splitTopLevel(entry, ':');
    if (pair.length === 1 && isIdentifier(entry)) {
      // Shorthand property `{ canUse }` — opaque value!
      parsed.push({ name: entry, kind: 'opaque', raw: entry });
      continue;
    }
    if (pair.length >= 2) {
      const key = pair[0].trim().replace(/^['"`]|['"`]$/g, '');
      if (!isIdentifier(key)) return null;
      const rhs = unwrap(pair.slice(1).join(':'));
      const arrow = splitTopLevel(rhs, '=>');
      if (arrow.length === 2) {
        const params = splitTopLevel(unwrap(arrow[0]), ',').map(p => p.split(/[:=]/)[0].trim()).filter(Boolean);
        parsed.push({ name: key, kind: 'method', params, body: arrow[1].trim() });
      } else {
        parsed.push({ name: key, kind: 'opaque', raw: rhs });
      }
      continue;
    }
    return null;
  }
  return parsed;
}

function extractObjectPropertyMethods(objectLiteral) {
  const entries = parseInlineObjectEntries(objectLiteral);
  if (!entries) return [];
  const counts = new Map();
  for (const entry of entries) counts.set(entry.name, (counts.get(entry.name) ?? 0) + 1);
  // Reject duplicate property keys (later property can silently overwrite an earlier safe method).
  return entries.filter(entry => entry.kind === 'method' && counts.get(entry.name) === 1);
}

function delegatesDirectlyToCanUseEntityOperation(method) {
  if (method.params.length !== 2 || !method.params.every(isIdentifier)) return false;
  const [entityParam, permissionParam] = method.params;
  const expression = extractBodyReturnExpression(method.body);
  if (!expression) return false;
  return requiresGate(expression, atom => {
    const call = parseCall(atom);
    return call?.name === 'canUseEntityOperation'
      && call.args.length === 3
      && unwrap(call.args[1]) === entityParam
      && unwrap(call.args[2]) === permissionParam;
  });
}

function fallbackMethodIsFalse(fallbackObject, methodName) {
  const value = unwrap(fallbackObject);
  if (value === 'null' || value === 'undefined') return true;
  // Require a spread-free inline object literal; opaque variables fail closed.
  const entries = parseInlineObjectEntries(value);
  if (!entries) return false;
  const matching = entries.filter(item => item.name === methodName);
  // If methodName is absent from a spread-free inline object literal, calling it throws rather than allowing.
  if (matching.length === 0) return true;
  // Duplicate keys or opaque non-method values (`{ canUse: allowAll }` / `{ canUse }`) MUST fail closed!
  if (matching.length !== 1 || matching[0].kind !== 'method') return false;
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

function extractProvidedObjectLiteral(context, valueExpression, at) {
  let expr = unwrap(valueExpression);
  if (isIdentifier(expr)) {
    const decl = localDeclaration(context, expr, at);
    if (!decl) return null;
    expr = unwrap(decl.expression);
  }
  if (expr.startsWith('{') && closingIndex(expr, 0) === expr.length - 1) return expr;
  const memoCall = parseCall(stripUseMemoTypeArgs(expr));
  if (memoCall?.name === 'useMemo' && memoCall.args.length >= 1) {
    const arrow = splitTopLevel(memoCall.args[0], '=>');
    if (arrow.length !== 2) return null;
    const rawBody = arrow[1].trim();
    const body = unwrap(rawBody);
    // Concise arrow returning a parenthesized object literal: `() => ({ ... })`
    if (rawBody.startsWith('(') && body.startsWith('{') && closingIndex(body, 0) === body.length - 1) {
      return body;
    }
    if (body.startsWith('{') && closingIndex(body, 0) === body.length - 1) {
      const bodyMask = codeMask(body);
      // Match `return` even with zero space before `{`, `(`, etc. (e.g. `return{...}` or `return(x)`)
      const returns = [...bodyMask.matchAll(/\breturn(?![\w$])/g)];
      const objectReturns = [];
      let lastReturnEnd = -1;
      for (const ret of returns) {
        if (ret.index < lastReturnEnd) continue;
        const start = ret.index + ret[0].length;
        const expression = splitTopLevel(body.slice(start, -1), ';')[0];
        lastReturnEnd = start + expression.length;
        const returned = unwrap(expression);
        if (returned === 'null' || returned === 'undefined') continue;
        if (returned.startsWith('{') && closingIndex(returned, 0) === returned.length - 1) {
          objectReturns.push(returned);
        } else {
          return null;
        }
      }
      return objectReturns.length === 1 ? objectReturns[0] : null;
    }
  }
  return null;
}

function providerOverridesCanUseEntityOperation(context) {
  // Reject if provider file declares a local `canUseEntityOperation` that does not import the real model.
  return new RegExp(`\\b(?:const|let|var|function)\\s+canUseEntityOperation\\b`).test(context.mask);
}

function contextDefaultValueSafe(context, ctxName, methodName) {
  const decl = context.declarations.find(item => item.name === ctxName);
  if (!decl) return false;
  const call = parseCall(decl.expression);
  if (!call || (call.name !== 'createContext' && call.name !== 'React.createContext')) return false;
  const defaultArg = call.args[0];
  if (!defaultArg || !defaultArg.trim()) return true;
  return fallbackMethodIsFalse(defaultArg, methodName);
}

function findProvenContextCanUseHooks(contexts) {
  const hooks = [];
  for (const context of contexts) {
    if (providerOverridesCanUseEntityOperation(context)) continue;

    // Collect EVERY `<Ctx.Provider ...>` occurrence and intersect safe methods per Context.
    const providerPattern = new RegExp(`<(${id})\\.Provider\\b`, 'g');
    const providers = new Map();
    for (const match of context.mask.matchAll(providerPattern)) {
      const ctxName = match[1];
      let idx = match.index + match[0].length;
      let valueExpr = null;
      let uncertain = false;
      while (idx < context.mask.length && context.mask[idx] !== '>') {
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
      let safeMethods = new Set();
      if (!uncertain && valueExpr !== null) {
        const obj = extractProvidedObjectLiteral(context, valueExpr, match.index);
        if (obj) {
          safeMethods = new Set(
            extractObjectPropertyMethods(obj)
              .filter(delegatesDirectlyToCanUseEntityOperation)
              .map(item => item.name),
          );
        }
      }
      if (!providers.has(ctxName)) {
        providers.set(ctxName, safeMethods);
      } else {
        // Intersect across all Providers for the same Context so an unsafe second Provider fails closed.
        const prev = providers.get(ctxName);
        providers.set(ctxName, new Set([...prev].filter(m => safeMethods.has(m))));
      }
    }
    if (!providers.size) continue;

    const namedExports = exportedNames(context);
    const exportNamesFor = (localName, isInlineExport) => {
      const out = new Set();
      if (isInlineExport) out.add(localName);
      if (namedExports.has(localName)) out.add(localName);
      for (const entry of namedExports) {
        if (entry.startsWith(`${localName}::`)) out.add(entry.slice(localName.length + 2));
      }
      return [...out];
    };

    const hookDecls = [
      ...context.declarations.map(d => ({
        name: d.name,
        inlineExport: /\bexport\s+$/.test(context.mask.slice(Math.max(0, d.index - 16), d.index)),
        expression: d.expression,
      })),
      ...context.functions.filter(fn => fn.kind === 'declaration').map(fn => ({
        name: fn.name,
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
      const publicNames = exportNamesFor(hook.name, hook.inlineExport);
      for (const methodName of methods) {
        if (!contextDefaultValueSafe(context, ctxName, methodName)) continue;
        if (fallback && !fallbackMethodIsFalse(fallback, methodName)) continue;
        hooks.push({
          file: context.file,
          localName: hook.name,
          exportedNames: publicNames,
          methodName,
        });
      }
    }
  }
  return hooks;
}

function resolveContextCanUseCalls(context, contexts, provenHooks, at) {
  const reachable = new Map();
  const addReachable = (localHookName, methodName) => {
    reachable.set(localHookName, [...new Set([...(reachable.get(localHookName) ?? []), methodName])]);
  };
  for (const hook of provenHooks) {
    if (hook.file === context.file) addReachable(hook.localName, hook.methodName);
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
          addReachable(localName, hook.methodName);
        }
      }
    }
  }
  if (!reachable.size) return [];

  const scope = scopeAt(context.mask, at);
  const callNames = [];

  // 1. `const permission = usePermission();` (with optional TS type annotation)
  for (const decl of context.declarations) {
    if (decl.end >= at || !containsScope(scopeAt(context.mask, decl.index), scope)) continue;
    const call = parseCall(decl.expression);
    if (!call || call.args.filter(Boolean).length !== 0 || !reachable.has(call.name)) continue;
    // Reject if the hook identifier itself is shadowed by a function/arrow parameter!
    if (parameterShadow(context, call.name, 0, decl.index)) continue;
    if (mutated(context, decl.name, decl.end, at) || parameterShadow(context, decl.name, decl.end, at)) continue;
    for (const methodName of reachable.get(call.name)) {
      callNames.push(`${decl.name}.${methodName}`);
    }
  }

  // 2. `const { canUse } = usePermission();` — validate full RHS (reject `usePermission().other`)
  const destructPattern = /\bconst\s*\{([^}]+)\}\s*(?::\s*[^=\n]+)?=\s*/g;
  for (const match of context.mask.matchAll(destructPattern)) {
    const rhsStart = match.index + match[0].length;
    if (rhsStart >= at || !containsScope(scopeAt(context.mask, match.index), scope)) continue;
    const rhsRaw = splitTopLevel(context.source.slice(rhsStart, at), ';')[0].split(/\r?\n/)[0].trim();
    const call = parseCall(rhsRaw);
    if (!call || call.args.filter(Boolean).length !== 0 || !reachable.has(call.name)) continue;
    if (parameterShadow(context, call.name, 0, match.index)) continue;
    const declEnd = rhsStart + rhsRaw.length;
    const allowedMethods = new Set(reachable.get(call.name));
    const braceInner = context.source.slice(match.index + match[0].indexOf('{') + 1, match.index + match[0].indexOf('}'));
    for (const part of braceInner.split(',')) {
      const trimmed = part.trim();
      // Reject destructuring defaults (`{ canUse = allow }`) — fail closed.
      if (!trimmed || trimmed.includes('=')) continue;
      const pieces = trimmed.split(':').map(s => s.trim()).filter(Boolean);
      if (pieces.length < 1 || pieces.length > 2 || !pieces.every(isIdentifier)) continue;
      const [prop, alias = prop] = pieces;
      if (!allowedMethods.has(prop)) continue;
      if (mutated(context, alias, declEnd, at) || parameterShadow(context, alias, declEnd, at)) continue;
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
  const returns = [...context.mask.matchAll(/\breturn(?![\w$])/g)]
    .filter(match => definition.start < match.index && match.index < definition.end && scopeAt(context.mask, match.index).at(-1) === definition.start)
    .map(match => {
      const start = match.index + match[0].length;
      const expression = splitTopLevel(context.source.slice(start, definition.end), ';')[0];
      return { start, end: start + expression.length, expression: codeMask(expression) };
    });
  return context.tags.filter(tag => definition.start < tag.index && tag.index < definition.end
    && returns.some(result => (result.start <= tag.index && tag.index < result.end)
      || context.declarations.some(declaration => definition.start < declaration.index && declaration.index < tag.index && tag.index < declaration.end && declaration.end < result.start
        && splitTopLevel(declaration.expression, '=>').length === 1
        && (unwrap(declaration.expression).startsWith('<') || splitTopLevel(declaration.expression, '?').length === 2)
        && scopeAt(context.mask, declaration.index).at(-1) === definition.start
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
    return { file: path.resolve(entry.file), source, mask, declarations: declarations(source), functions: functions(source, mask), tags: tags(source, mask) };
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
