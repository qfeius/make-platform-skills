// Bounded navigation evidence: local boolean gates/filters, one imported or
// local function component forwarding a destructured collection prop unchanged,
// and proven context-hook wrappers delegating directly to canUseEntityOperation.
import path from 'node:path';
import { closingIndex, codeMask, declarations, escapePattern as esc, identifier as id, parseCall, requiresGate, splitTopLevel, stripComments, unwrap } from './permission-source-expressions.mjs';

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
  return [...mask.matchAll(new RegExp(`<(${id})\\b`, 'g'))].flatMap(match => {
    const props = new Map();
    let index = match.index + match[0].length, uncertain = false;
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
  return [...mask.matchAll(new RegExp(`\\bfunction\\s+(${id})\\s*\\(`, 'g'))].flatMap(match => {
    const open = match.index + match[0].length - 1, end = closingIndex(source, open);
    const body = /^\s*(?::\s*[\w.<>]+\s*)?\{/.exec(mask.slice(end + 1));
    if (end < 0 || !body) return [];
    const start = end + body[0].length, close = closingIndex(source, start);
    return close < 0 ? [] : [{ name: match[1], index: match.index, params: source.slice(open + 1, end), start, end: close }];
  });
}

function mutated(context, name, start, end) {
  const target = esc(name), assign = String.raw`(?:=(?!=|>)|[+?&|*/-]=|\+\+|--)`;
  return new RegExp(`\\b${target}\\s*(?:${assign}|\\.[\\w$]+\\s*${assign}|\\[[^\\]]*\\]\\s*${assign}|\\.(?:push|unshift|splice|fill|copyWithin)\\s*\\()|\\bObject\\.assign\\s*\\(\\s*${target}\\b`).test(context.mask.slice(start, end));
}

function localDeclaration(context, name, at) {
  const scope = scopeAt(context.mask, at);
  const declaration = context.declarations.filter(item => item.name === name && item.end < at && containsScope(scopeAt(context.mask, item.index), scope)).at(-1);
  if (!declaration || mutated(context, name, declaration.end, at)) return null;
  // A function parameter cannot borrow evidence from an outer const of the same name.
  if (parameterShadow(context, name, declaration.end, at)) return null;
  return declaration;
}

function parameterShadow(context, name, start, at) {
  const binding = new RegExp(`\\b${esc(name)}\\b`);
  if (context.functions.some(fn => fn.index > start && fn.start < at && at < fn.end && binding.test(fn.params))) return true;
  // Do not borrow an outer binding through a callback parameter. This bounded
  // check deliberately leaves more complex callback flow to production tests.
  return [...context.mask.slice(start, at).matchAll(new RegExp(`(${id}|\\([^()]*\\))\\s*=>`, 'g'))]
    .some(match => binding.test(match[1]));
}

function permissionCall(value, item, contextCanUse = []) {
  const call = parseCall(value);
  if (!call) return false;
  if (call.name === 'canUseEntityOperation' && call.args.length === 3) {
    return ['META_ENTITY_READ', '"meta.entity.read"', "'meta.entity.read'"].includes(unwrap(call.args[2]))
      && (!item || [`${item}.entityKey`, `${item}.key`].includes(unwrap(call.args[1])));
  }
  if (call.args.length === 2 && contextCanUse.includes(call.name)) {
    return ['META_ENTITY_READ', '"meta.entity.read"', "'meta.entity.read'"].includes(unwrap(call.args[1]))
      && (!item || [`${item}.entityKey`, `${item}.key`].includes(unwrap(call.args[0])));
  }
  return false;
}

function gateProof(context, expression, at, contextCanUse = []) {
  return requiresGate(expression, atom => {
    if (permissionCall(atom, undefined, contextCanUse)) return true;
    if (!isIdentifier(atom)) return false;
    const declaration = localDeclaration(context, atom, at);
    return Boolean(declaration && requiresGate(declaration.expression, value => permissionCall(value, undefined, contextCanUse)));
  });
}

function collectionProof(context, expression, at, contextCanUse = []) {
  let value = unwrap(expression);
  if (isIdentifier(value)) {
    const declaration = localDeclaration(context, value, at);
    if (!declaration) return false;
    value = unwrap(declaration.expression);
  }
  const filter = parseCall(value);
  if (!filter?.name.endsWith('.filter') || filter.args.filter(Boolean).length !== 1) return false;
  const arrow = splitTopLevel(filter.args[0], '=>'), item = unwrap(arrow[0] ?? '').replace(/:\s*[^,)]+$/, '').trim();
  return arrow.length === 2 && isIdentifier(item) && requiresGate(arrow[1], atom => permissionCall(atom, item, contextCanUse));
}

function resolveRelativeTarget(fromFile, specifier, contexts) {
  if (!specifier.startsWith('.')) return null;
  const raw = path.resolve(path.dirname(fromFile), specifier);
  const base = raw.replace(/\.(?:[cm]?js|jsx)$/i, '');
  const candidatePaths = new Set([
    raw,
    ...[raw, base].flatMap(target => ['.tsx', '.jsx', '.ts', '.js', '/index.tsx', '/index.jsx', '/index.ts', '/index.js'].map(suffix => target + suffix)),
  ]);
  const matches = contexts.filter(candidate => candidatePaths.has(candidate.file));
  return matches.length === 1 ? matches[0] : null;
}

function importedComponent(context, name, contexts) {
  const imports = /\bimport\s*\{([^}]+)\}\s*from\s*(['"])([^'"]+)\2/g;
  for (const match of context.source.matchAll(imports)) {
    if (context.mask.slice(match.index, match.index + 6) !== 'import' || !match[3].startsWith('.')) continue;
    const binding = match[1].split(',').map(part => part.trim().split(/\s+as\s+/)).find(parts => parts.at(-1) === name);
    if (!binding) continue;
    const resolved = resolveRelativeTarget(context.file, match[3], contexts);
    if (!resolved) return null;
    const definition = resolved.functions.find(fn => fn.name === binding[0] && /\bexport\s*$/.test(resolved.mask.slice(0, fn.index)));
    return definition ? { context: resolved, definition } : null;
  }
  return null;
}

function extractBodyReturnExpression(body) {
  const trimmed = unwrap(body);
  if (!trimmed.startsWith('{') || closingIndex(trimmed, 0) !== trimmed.length - 1) return trimmed;
  const inner = trimmed.slice(1, -1).trim();
  const ret = inner.match(/^return\s+([\s\S]+?);?$/);
  return ret ? ret[1].trim() : null;
}

function extractObjectPropertyMethods(objectLiteral) {
  const value = unwrap(objectLiteral);
  if (!value.startsWith('{') || closingIndex(value, 0) !== value.length - 1) return [];
  const methods = [];
  for (const entry of splitTopLevel(value.slice(1, -1), ',')) {
    const trimmed = entry.trim();
    if (!trimmed || trimmed.startsWith('...')) continue;
    // Shorthand method: canUse(entityKey, permissionKey) { return ...; }
    const shorthand = trimmed.match(new RegExp(`^(${id})\\s*\\(`));
    if (shorthand) {
      const openParen = shorthand[0].length - 1;
      const closeParen = closingIndex(trimmed, openParen);
      if (closeParen >= 0) {
        const afterParen = trimmed.slice(closeParen + 1);
        const bodyStartOffset = afterParen.indexOf('{');
        if (bodyStartOffset >= 0) {
          const bodyStart = closeParen + 1 + bodyStartOffset;
          const bodyEnd = closingIndex(trimmed, bodyStart);
          if (bodyEnd === trimmed.length - 1) {
            const params = splitTopLevel(trimmed.slice(openParen + 1, closeParen), ',')
              .map(p => p.split(/[:=]/)[0].trim())
              .filter(Boolean);
            methods.push({ name: shorthand[1], params, body: trimmed.slice(bodyStart, bodyEnd + 1) });
            continue;
          }
        }
      }
    }
    const pair = splitTopLevel(trimmed, ':');
    if (pair.length >= 2 && isIdentifier(pair[0].trim())) {
      const name = pair[0].trim();
      const rhs = unwrap(pair.slice(1).join(':'));
      const arrow = splitTopLevel(rhs, '=>');
      if (arrow.length === 2) {
        const params = splitTopLevel(unwrap(arrow[0]), ',').map(p => p.split(/[:=]/)[0].trim()).filter(Boolean);
        methods.push({ name, params, body: arrow[1].trim() });
      }
    }
  }
  return methods;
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
  // Require an inline object literal without spreads; opaque fallback variables fail closed.
  if (!value.startsWith('{') || closingIndex(value, 0) !== value.length - 1) return false;
  const entries = splitTopLevel(value.slice(1, -1), ',');
  if (entries.some(entry => entry.trim().startsWith('...'))) return false;
  const method = extractObjectPropertyMethods(value).find(item => item.name === methodName);
  if (!method) return true;
  const expression = extractBodyReturnExpression(method.body);
  return expression !== null && unwrap(expression) === 'false';
}

function stripUseMemoTypeArgs(expr) {
  const head = expr.match(/^useMemo\s*</);
  if (!head) return expr;
  let depth = 0;
  for (let i = head[0].length - 1; i < expr.length; i++) {
    if (expr[i] === '<') depth++;
    else if (expr[i] === '>') {
      depth--;
      if (depth === 0) return `useMemo${expr.slice(i + 1)}`;
    }
  }
  return expr;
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
      const returns = [...bodyMask.matchAll(/\breturn\s+/g)];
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

function findProvenContextCanUseHooks(contexts) {
  const hooks = [];
  for (const context of contexts) {
    const providerPattern = new RegExp(`<(${id})\\.Provider\\b`, 'g');
    const providers = new Map();
    for (const match of context.mask.matchAll(providerPattern)) {
      const ctxName = match[1];
      let idx = match.index + match[0].length;
      while (idx < context.mask.length && context.mask[idx] !== '>') {
        const valProp = context.mask.slice(idx).match(/^value\s*=\s*\{/);
        if (valProp) {
          const open = idx + valProp[0].length - 1;
          const end = closingIndex(context.source, open);
          if (end >= 0) {
            const obj = extractProvidedObjectLiteral(context, context.source.slice(open + 1, end), match.index);
            if (obj) {
              const safeMethods = extractObjectPropertyMethods(obj)
                .filter(delegatesDirectlyToCanUseEntityOperation)
                .map(item => item.name);
              if (safeMethods.length) providers.set(ctxName, new Set(safeMethods));
            }
            idx = end + 1;
            continue;
          }
        }
        idx++;
      }
    }
    if (!providers.size) continue;

    // Match exported or local hook returning useContext(Ctx) (with optional ?? fallback)
    const hookDecls = [
      ...context.declarations.map(d => ({
        name: d.name,
        exported: /\bexport\s+$/.test(context.mask.slice(Math.max(0, d.index - 16), d.index)),
        expression: d.expression,
      })),
      ...context.functions.map(fn => ({
        name: fn.name,
        exported: /\bexport\s+$/.test(context.mask.slice(Math.max(0, fn.index - 16), fn.index)),
        expression: `(${fn.params}) => ${context.source.slice(fn.start, fn.end + 1)}`,
      })),
    ];

    for (const hook of hookDecls) {
      const arrow = splitTopLevel(unwrap(hook.expression), '=>');
      if (arrow.length !== 2) continue;
      const bodyExpr = extractBodyReturnExpression(arrow[1]);
      if (!bodyExpr) continue;
      const coalesce = splitTopLevel(bodyExpr, '??');
      const useCtxCall = parseCall(coalesce[0]);
      if (useCtxCall?.name !== 'useContext' || useCtxCall.args.length !== 1) continue;
      const ctxName = unwrap(useCtxCall.args[0]);
      const methods = providers.get(ctxName);
      if (!methods) continue;
      const fallback = coalesce.length === 2 ? unwrap(coalesce[1]) : null;
      for (const methodName of methods) {
        if (fallback && !fallbackMethodIsFalse(fallback, methodName)) continue;
        hooks.push({ file: context.file, hookName: hook.name, methodName, exported: hook.exported });
      }
    }
  }
  return hooks;
}

function resolveContextCanUseCalls(context, contexts, provenHooks, at) {
  const reachable = new Map();
  for (const hook of provenHooks) {
    if (hook.file === context.file) {
      reachable.set(hook.hookName, [...(reachable.get(hook.hookName) ?? []), hook.methodName]);
    }
  }
  const imports = /\bimport\s*\{([^}]+)\}\s*from\s*(['"])([^'"]+)\2/g;
  for (const match of context.source.matchAll(imports)) {
    if (context.mask.slice(match.index, match.index + 6) !== 'import' || !match[3].startsWith('.')) continue;
    const resolved = resolveRelativeTarget(context.file, match[3], contexts);
    if (!resolved) continue;
    for (const part of match[1].split(',')) {
      const pieces = part.trim().split(/\s+as\s+/).map(s => s.trim()).filter(Boolean);
      if (!pieces.length) continue;
      const importedName = pieces[0];
      const localName = pieces.at(-1);
      for (const hook of provenHooks) {
        if (hook.exported && hook.file === resolved.file && hook.hookName === importedName) {
          reachable.set(localName, [...(reachable.get(localName) ?? []), hook.methodName]);
        }
      }
    }
  }
  if (!reachable.size) return [];

  const scope = scopeAt(context.mask, at);
  const callNames = [];
  // 1. const permission = usePermission(); -> permission.canUse
  for (const decl of context.declarations) {
    if (decl.end >= at || !containsScope(scopeAt(context.mask, decl.index), scope)) continue;
    const call = parseCall(decl.expression);
    if (!call || call.args.filter(Boolean).length !== 0 || !reachable.has(call.name)) continue;
    if (mutated(context, decl.name, decl.end, at) || parameterShadow(context, decl.name, decl.end, at)) continue;
    for (const methodName of reachable.get(call.name)) {
      callNames.push(`${decl.name}.${methodName}`);
    }
  }
  // 2. const { canUse } = usePermission(); -> canUse
  const destructPattern = new RegExp(`\\bconst\\s*\\{([^}]+)\\}\\s*=\\s*(${id})\\s*\\(\\s*\\)`, 'g');
  for (const match of context.mask.matchAll(destructPattern)) {
    const declEnd = match.index + match[0].length;
    if (declEnd >= at || !containsScope(scopeAt(context.mask, match.index), scope)) continue;
    const hookName = match[2];
    if (!reachable.has(hookName)) continue;
    const allowedMethods = new Set(reachable.get(hookName));
    for (const part of context.source.slice(match.index + match[0].indexOf('{') + 1, match.index + match[0].indexOf('}')).split(',')) {
      const pieces = part.trim().split(':').map(s => s.trim()).filter(Boolean);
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
  // Only direct component returns and one local JSX slot are supported. Merely
  // constructing a navigation element inside an unused const is not evidence.
  const returns = [...context.mask.matchAll(/\breturn\s+/g)]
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
        const local = context.functions.find(fn => fn.name === tag.name && containsScope(scopeAt(context.mask, fn.index), scopeAt(context.mask, tag.index)));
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
